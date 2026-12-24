"""Durable SQLite primitives for the Personal AI Hub Coordinator.

This module owns orchestration state only. It does not call model providers or
execute arbitrary tools. Specialist adapters must honor the persisted
idempotency_key because a process can crash after an external side effect but
before its result is committed.
"""
from __future__ import annotations

import json
import sqlite3
import uuid
from datetime import datetime, timezone
from typing import Any


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


def audit(conn: sqlite3.Connection, task_id: str, event: str,
          step_id: str | None = None, detail: str | None = None) -> None:
    conn.execute(
        "INSERT INTO coordinator_audit(task_id, step_id, event, detail, created_at) "
        "VALUES (?, ?, ?, ?, ?)",
        (task_id, step_id, event, detail, utcnow()),
    )


def initialize(conn: sqlite3.Connection) -> None:
    """Create coordinator tables and add forward-compatible step columns."""
    columns = {row["name"] for row in conn.execute("PRAGMA table_info(task_steps)")}
    additions = {
        "attempts": "INTEGER NOT NULL DEFAULT 0",
        "max_attempts": "INTEGER NOT NULL DEFAULT 3",
        "review_round": "INTEGER NOT NULL DEFAULT 0",
        "max_review_rounds": "INTEGER NOT NULL DEFAULT 2",
        "idempotency_key": "TEXT",
        "input_json": "TEXT",
        "output_json": "TEXT",
        "error": "TEXT",
        "approval_id": "TEXT",
        "resume_same_attempt": "INTEGER NOT NULL DEFAULT 0",
    }
    for name, declaration in additions.items():
        if name not in columns:
            conn.execute(f"ALTER TABLE task_steps ADD COLUMN {name} {declaration}")

    conn.executescript("""
    CREATE TABLE IF NOT EXISTS coordinator_approvals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        action TEXT NOT NULL,
        details_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decision_note TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY(step_id) REFERENCES task_steps(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_approvals_status
        ON coordinator_approvals(status, created_at);
    CREATE TABLE IF NOT EXISTS coordinator_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        step_id TEXT,
        event TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_coordinator_audit_task
        ON coordinator_audit(task_id, id);
    CREATE TRIGGER IF NOT EXISTS coordinator_audit_no_update
    BEFORE UPDATE ON coordinator_audit BEGIN
        SELECT RAISE(ABORT, 'coordinator audit is append-only');
    END;
    CREATE TRIGGER IF NOT EXISTS coordinator_audit_no_delete
    BEFORE DELETE ON coordinator_audit BEGIN
        SELECT RAISE(ABORT, 'coordinator audit is append-only');
    END;
    """)


def ready_steps(conn: sqlite3.Connection, task_id: str) -> list[dict[str, Any]]:
    rows = conn.execute("""
        SELECT s.* FROM task_steps s
        WHERE s.task_id = ? AND s.status = 'queued'
          AND NOT EXISTS (
            SELECT 1 FROM step_dependencies dep
            JOIN task_steps prerequisite ON prerequisite.id = dep.depends_on_step_id
            WHERE dep.step_id = s.id AND prerequisite.status <> 'completed'
          )
        ORDER BY s.position, s.created_at
    """, (task_id,)).fetchall()
    return [dict(row) for row in rows]


def claim_next_step(conn: sqlite3.Connection, task_id: str) -> dict[str, Any] | None:
    """Atomically claim one ready step and persist its attempt/idempotency key."""
    owns_transaction = not conn.in_transaction
    if owns_transaction:
        conn.execute("BEGIN IMMEDIATE")
    else:
        conn.execute("SAVEPOINT coordinator_claim")
    row = conn.execute("""
        SELECT s.* FROM task_steps s
        WHERE s.task_id = ? AND s.status = 'queued'
          AND s.attempts < s.max_attempts
          AND NOT EXISTS (
            SELECT 1 FROM step_dependencies dep
            JOIN task_steps prerequisite ON prerequisite.id = dep.depends_on_step_id
            WHERE dep.step_id = s.id AND prerequisite.status <> 'completed'
          )
        ORDER BY s.position, s.created_at LIMIT 1
    """, (task_id,)).fetchone()
    if row is None:
        if owns_transaction:
            conn.commit()
        else:
            conn.execute("RELEASE SAVEPOINT coordinator_claim")
        return None
    resume_same = bool(row["resume_same_attempt"])
    attempt = row["attempts"] if resume_same else row["attempts"] + 1
    key = row["idempotency_key"] if resume_same else f"{task_id}:{row['step_key']}:{attempt}"
    timestamp = utcnow()
    conn.execute("""
        UPDATE task_steps
        SET status = 'running', attempts = ?, idempotency_key = ?,
            resume_same_attempt = 0, error = NULL, updated_at = ?
        WHERE id = ? AND status = 'queued'
    """, (attempt, key, timestamp, row["id"]))
    audit(conn, task_id, "step_claimed", row["id"],
          json.dumps({"attempt": attempt, "idempotency_key": key}))
    conn.execute("UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ?",
                 (timestamp, task_id))
    if owns_transaction:
        conn.commit()
    else:
        conn.execute("RELEASE SAVEPOINT coordinator_claim")
    claimed = conn.execute("SELECT * FROM task_steps WHERE id = ?", (row["id"],)).fetchone()
    return dict(claimed)


def complete_step(conn: sqlite3.Connection, step_id: str,
                  output: dict[str, Any], require_review: bool = False) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM task_steps WHERE id = ?", (step_id,)).fetchone()
    if row is None:
        raise ValueError("Step not found")
    if row["status"] != "running":
        raise ValueError(f"Only running steps can complete (current: {row['status']})")
    encoded = json.dumps(output, ensure_ascii=False)
    next_status = "reviewing" if require_review else "completed"
    conn.execute("""
        UPDATE task_steps SET status = ?, output_json = ?, error = NULL,
        updated_at = ? WHERE id = ?
    """, (next_status, encoded, utcnow(), step_id))
    audit(conn, row["task_id"], "step_submitted_for_review" if require_review else "step_completed", step_id, encoded[:4000])
    refresh_task_status(conn, row["task_id"])
    return dict(conn.execute("SELECT * FROM task_steps WHERE id = ?", (step_id,)).fetchone())


def fail_step(conn: sqlite3.Connection, step_id: str, error: str,
              retryable: bool = True) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM task_steps WHERE id = ?", (step_id,)).fetchone()
    if row is None:
        raise ValueError("Step not found")
    if row["status"] != "running":
        raise ValueError(f"Only running steps can fail (current: {row['status']})")
    retry = retryable and row["attempts"] < row["max_attempts"]
    status = "queued" if retry else "failed"
    conn.execute("UPDATE task_steps SET status = ?, error = ?, updated_at = ? WHERE id = ?",
                 (status, error[:4000], utcnow(), step_id))
    audit(conn, row["task_id"], "step_retry_scheduled" if retry else "step_failed",
          step_id, error[:4000])
    refresh_task_status(conn, row["task_id"])
    return dict(conn.execute("SELECT * FROM task_steps WHERE id = ?", (step_id,)).fetchone())


def submit_review(conn: sqlite3.Connection, step_id: str, approved: bool,
                  critique: str | None = None) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM task_steps WHERE id = ?", (step_id,)).fetchone()
    if row is None:
        raise ValueError("Step not found")
    if row["status"] != "reviewing":
        raise ValueError("Only reviewing steps can receive a review decision")
    if approved:
        status = "completed"
        event = "review_approved"
        error = None
    elif row["review_round"] < row["max_review_rounds"]:
        status = "queued"
        event = "review_requested_revision"
        error = (critique or "Reviewer requested changes")[:4000]
        conn.execute("UPDATE task_steps SET review_round = review_round + 1 WHERE id = ?",
                     (step_id,))
    else:
        status = "failed"
        event = "review_round_limit_reached"
        error = (critique or "Review round limit reached")[:4000]
    conn.execute("UPDATE task_steps SET status = ?, error = ?, updated_at = ? WHERE id = ?",
                 (status, error, utcnow(), step_id))
    audit(conn, row["task_id"], event, step_id, error)
    refresh_task_status(conn, row["task_id"])
    return dict(conn.execute("SELECT * FROM task_steps WHERE id = ?", (step_id,)).fetchone())


def request_approval(conn: sqlite3.Connection, step_id: str, action: str,
                     details: dict[str, Any]) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM task_steps WHERE id = ?", (step_id,)).fetchone()
    if row is None:
        raise ValueError("Step not found")
    if row["status"] not in ("queued", "running", "reviewing"):
        raise ValueError(f"Cannot request approval from step status {row['status']}")
    approval_id = str(uuid.uuid4())
    timestamp = utcnow()
    conn.execute("""
        INSERT INTO coordinator_approvals
        (id, task_id, step_id, action, details_json, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)
    """, (approval_id, row["task_id"], step_id, action[:120],
          json.dumps(details, ensure_ascii=False), timestamp))
    conn.execute("""
        UPDATE task_steps SET status = 'awaiting_approval', approval_id = ?, updated_at = ?
        WHERE id = ?
    """, (approval_id, timestamp, step_id))
    conn.execute("UPDATE tasks SET status = 'awaiting_approval', updated_at = ? WHERE id = ?",
                 (timestamp, row["task_id"]))
    audit(conn, row["task_id"], "approval_requested", step_id,
          json.dumps({"approval_id": approval_id, "action": action}))
    return dict(conn.execute("SELECT * FROM coordinator_approvals WHERE id = ?",
                             (approval_id,)).fetchone())


def resolve_approval(conn: sqlite3.Connection, approval_id: str, approved: bool,
                     note: str | None = None) -> dict[str, Any]:
    approval = conn.execute("SELECT * FROM coordinator_approvals WHERE id = ?",
                            (approval_id,)).fetchone()
    if approval is None:
        raise ValueError("Approval not found")
    if approval["status"] != "pending":
        raise ValueError("Approval has already been resolved")
    status = "approved" if approved else "rejected"
    step_status = "queued" if approved else "failed"
    timestamp = utcnow()
    conn.execute("""
        UPDATE coordinator_approvals SET status = ?, decision_note = ?, resolved_at = ?
        WHERE id = ?
    """, (status, note, timestamp, approval_id))
    conn.execute("""
        UPDATE task_steps SET status = ?, approval_id = NULL, error = ?, updated_at = ?
        WHERE id = ?
    """, (step_status, None if approved else (note or "Human approval rejected"),
          timestamp, approval["step_id"]))
    audit(conn, approval["task_id"], "approval_" + status, approval["step_id"], note)
    refresh_task_status(conn, approval["task_id"])
    return dict(conn.execute("SELECT * FROM coordinator_approvals WHERE id = ?",
                             (approval_id,)).fetchone())


def recover_interrupted(conn: sqlite3.Connection) -> int:
    """Requeue claimed work after restart; adapters must deduplicate by idempotency key."""
    rows = conn.execute("SELECT id, task_id, step_key, idempotency_key FROM task_steps "
                        "WHERE status = 'running'").fetchall()
    for row in rows:
        conn.execute("UPDATE task_steps SET status = 'queued', resume_same_attempt = 1, updated_at = ? WHERE id = ?",
                     (utcnow(), row["id"]))
        audit(conn, row["task_id"], "recovered_interrupted_step", row["id"],
              row["idempotency_key"])
    return len(rows)


def refresh_task_status(conn: sqlite3.Connection, task_id: str) -> str:
    states = [r["status"] for r in conn.execute(
        "SELECT status FROM task_steps WHERE task_id = ?", (task_id,)).fetchall()]
    if not states:
        status = "planned"
    elif all(s == "completed" for s in states):
        status = "completed"
    elif "awaiting_approval" in states:
        status = "awaiting_approval"
    elif "failed" in states:
        status = "failed"
    elif "running" in states or "reviewing" in states:
        status = "running"
    else:
        status = "planned"
    conn.execute("UPDATE tasks SET status = ?, done = ?, updated_at = ? WHERE id = ?",
                 (status, int(status == "completed"), utcnow(), task_id))
    return status
