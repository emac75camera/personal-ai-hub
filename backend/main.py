from __future__ import annotations

import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend import coordinator
from backend.coordinator_api import build_router

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.getenv("AI_HUB_DATA_DIR", ROOT / "data")).expanduser()
DATA_DIR.mkdir(parents=True, exist_ok=True)
DB_PATH = DATA_DIR / "state.db"

app = FastAPI(
    title="Personal AI Hub",
    version="0.3.0",
    description="Local-first coordinator API. Provider execution is intentionally not enabled yet.",
)


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


@contextmanager
def connect():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def initialize() -> None:
    with connect() as conn:
        conn.executescript("""
        CREATE TABLE IF NOT EXISTS tasks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'awaiting_execution',
            done INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            details TEXT
        );
        CREATE TABLE IF NOT EXISTS activity (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            message TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS artifacts (
            id TEXT PRIMARY KEY,
            task_id TEXT,
            title TEXT NOT NULL,
            content TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE SET NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(content, category UNINDEXED);
        CREATE TABLE IF NOT EXISTS task_steps (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            step_key TEXT NOT NULL,
            title TEXT NOT NULL,
            role TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'queued',
            position INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(task_id, step_key),
            FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS step_dependencies (
            step_id TEXT NOT NULL,
            depends_on_step_id TEXT NOT NULL,
            PRIMARY KEY(step_id, depends_on_step_id),
            FOREIGN KEY(step_id) REFERENCES task_steps(id) ON DELETE CASCADE,
            FOREIGN KEY(depends_on_step_id) REFERENCES task_steps(id) ON DELETE CASCADE,
            CHECK(step_id <> depends_on_step_id)
        );
        """)


@app.on_event("startup")
def startup() -> None:
    initialize()
    with connect() as conn:
        coordinator.initialize(conn)
        recovered = coordinator.recover_interrupted(conn)
        if recovered:
            log(conn, f"Recovered {recovered} interrupted coordinator step(s).")


app.include_router(build_router(DB_PATH))


def log(conn: sqlite3.Connection, message: str) -> None:
    conn.execute("INSERT INTO activity(message, created_at) VALUES (?, ?)", (message, now()))


def task_dict(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "title": row["title"],
        "status": row["status"],
        "done": bool(row["done"]),
        "created": row["created_at"],
        "updated": row["updated_at"],
        "details": row["details"],
    }


class TaskCreate(BaseModel):
    title: str = Field(min_length=1, max_length=180)


class TaskUpdate(BaseModel):
    done: Optional[bool] = None
    title: Optional[str] = Field(default=None, min_length=1, max_length=180)


class PlanStepInput(BaseModel):
    key: str = Field(min_length=1, max_length=40, pattern=r"^[a-zA-Z0-9_-]+$")
    title: str = Field(min_length=1, max_length=180)
    role: str = Field(min_length=1, max_length=60)
    description: str = Field(default="", max_length=4000)
    depends_on: list[str] = Field(default_factory=list)
    max_attempts: int = Field(default=3, ge=1, le=5)
    max_review_rounds: int = Field(default=2, ge=0, le=3)


class PlanCreate(BaseModel):
    summary: str = Field(min_length=1, max_length=4000)
    steps: list[PlanStepInput] = Field(min_length=1, max_length=30)


class StepUpdate(BaseModel):
    status: str = Field(pattern=r"^(running|reviewing|completed|failed|queued)$")


class MemoryEntry(BaseModel):
    content: str = Field(min_length=1, max_length=12000)
    category: str = Field(default="note", max_length=80)


@app.get("/api/health")
def health() -> dict:
    with connect() as conn:
        task_count = conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0]
    return {
        "ok": True,
        "service": "personal-ai-hub",
        "version": "0.3.0",
        "storage": "sqlite",
        "database": str(DB_PATH),
        "task_count": task_count,
        "internet_access": "available to backend process; no provider configured",
        "execution": "durable orchestration primitives; no provider configured",
    }


@app.get("/api/tasks")
def list_tasks() -> list[dict]:
    with connect() as conn:
        rows = conn.execute("SELECT * FROM tasks ORDER BY created_at DESC").fetchall()
    return [task_dict(row) for row in rows]


@app.post("/api/tasks", status_code=201)
def create_task(payload: TaskCreate) -> dict:
    title = payload.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Task title cannot be blank.")
    task_id = str(uuid.uuid4())
    timestamp = now()
    # The coordinator records and classifies intake. It does not pretend to execute
    # work until a provider/tool runner has been deliberately added.
    with connect() as conn:
        conn.execute(
            """INSERT INTO tasks(id, title, status, done, created_at, updated_at, details)
               VALUES (?, ?, 'awaiting_execution', 0, ?, ?, ?)""",
            (task_id, title, timestamp, timestamp,
             "Received by local coordinator. Execution adapter is not configured yet."),
        )
        log(conn, f"Task received: {title}")
        row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
    return task_dict(row)


@app.patch("/api/tasks/{task_id}")
def update_task(task_id: str, payload: TaskUpdate) -> dict:
    with connect() as conn:
        row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Task not found.")
        title = payload.title.strip() if payload.title is not None else row["title"]
        done = int(payload.done) if payload.done is not None else row["done"]
        conn.execute(
            "UPDATE tasks SET title = ?, done = ?, updated_at = ? WHERE id = ?",
            (title, done, now(), task_id),
        )
        if payload.done is not None:
            log(conn, ("Completed: " if done else "Reopened: ") + title)
        if payload.title is not None:
            log(conn, "Renamed task: " + title)
        updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
    return task_dict(updated)


@app.delete("/api/tasks/{task_id}", status_code=204)
def delete_task(task_id: str) -> None:
    with connect() as conn:
        row = conn.execute("SELECT title FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Task not found.")
        conn.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
        log(conn, "Deleted task: " + row["title"])


@app.post("/api/tasks/{task_id}/plan", status_code=201)
def create_task_plan(task_id: str, payload: PlanCreate) -> dict:
    """Save a proposed task breakdown. This endpoint does not execute any agent."""
    keys = [step.key for step in payload.steps]
    if len(keys) != len(set(keys)):
        raise HTTPException(status_code=422, detail="Plan step keys must be unique.")
    known = set(keys)
    for step in payload.steps:
        if len(step.depends_on) != len(set(step.depends_on)):
            raise HTTPException(status_code=422, detail=f"Duplicate dependencies in step '{step.key}'.")
        unknown = set(step.depends_on) - known
        if unknown:
            raise HTTPException(status_code=422, detail=f"Unknown dependencies in step '{step.key}': {', '.join(sorted(unknown))}.")
        if step.key in step.depends_on:
            raise HTTPException(status_code=422, detail=f"Step '{step.key}' cannot depend on itself.")

    # Reject dependency cycles before writing anything.
    graph = {step.key: step.depends_on for step in payload.steps}
    visiting: set[str] = set()
    visited: set[str] = set()

    def visit(key: str) -> None:
        if key in visiting:
            raise HTTPException(status_code=422, detail="Plan dependencies contain a cycle.")
        if key in visited:
            return
        visiting.add(key)
        for dependency in graph[key]:
            visit(dependency)
        visiting.remove(key)
        visited.add(key)

    for key in keys:
        visit(key)

    timestamp = now()
    ids = {key: str(uuid.uuid4()) for key in keys}
    with connect() as conn:
        task = conn.execute("SELECT id, status FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if task is None:
            raise HTTPException(status_code=404, detail="Task not found.")
        existing = conn.execute("SELECT COUNT(*) FROM task_steps WHERE task_id = ?", (task_id,)).fetchone()[0]
        if existing:
            raise HTTPException(status_code=409, detail="This task already has a plan.")
        if task["status"] not in ("awaiting_execution", "planned"):
            raise HTTPException(status_code=409, detail="A plan can only be added before execution starts.")
        for position, step in enumerate(payload.steps):
            conn.execute(
                """INSERT INTO task_steps
                   (id, task_id, step_key, title, role, description, status, position,
                 attempts, max_attempts, review_round, max_review_rounds, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, 0, ?, 0, ?, ?, ?)""",
                (ids[step.key], task_id, step.key, step.title.strip(), step.role.strip(),
                 step.description.strip(), position, step.max_attempts, step.max_review_rounds,
                 timestamp, timestamp),
            )
        for step in payload.steps:
            for dependency in step.depends_on:
                conn.execute(
                    "INSERT INTO step_dependencies(step_id, depends_on_step_id) VALUES (?, ?)",
                    (ids[step.key], ids[dependency]),
                )
        conn.execute(
            "UPDATE tasks SET status = 'planned', details = ?, updated_at = ? WHERE id = ?",
            (payload.summary.strip(), timestamp, task_id),
        )
        log(conn, f"Plan created for task: {task_id} ({len(payload.steps)} steps)")
        coordinator.audit(conn, task_id, "plan_created", detail=json.dumps({
            "summary": payload.summary.strip(), "step_count": len(payload.steps)
        }))
    return get_task_steps(task_id)


@app.get("/api/tasks/{task_id}/steps")
def get_task_steps(task_id: str) -> dict:
    with connect() as conn:
        task = conn.execute("SELECT id FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if task is None:
            raise HTTPException(status_code=404, detail="Task not found.")
        rows = conn.execute(
            """SELECT s.*,
                      GROUP_CONCAT(d.step_key, ',') AS dependency_keys
               FROM task_steps s
               LEFT JOIN step_dependencies x ON x.step_id = s.id
               LEFT JOIN task_steps d ON d.id = x.depends_on_step_id
               WHERE s.task_id = ?
               GROUP BY s.id
               ORDER BY s.position""",
            (task_id,),
        ).fetchall()
    return {
        "task_id": task_id,
        "steps": [
            {
                "id": row["id"], "key": row["step_key"], "title": row["title"],
                "role": row["role"], "description": row["description"],
                "status": row["status"],
                "depends_on": row["dependency_keys"].split(",") if row["dependency_keys"] else [],
            }
            for row in rows
        ],
    }


@app.patch("/api/steps/{step_id}")
def update_step(step_id: str, payload: StepUpdate) -> dict:
    allowed = {
        "queued": {"running"},
        "running": {"reviewing", "failed"},
        "reviewing": {"completed", "failed"},
        "failed": {"queued"},
        "completed": set(),
    }
    timestamp = now()
    with connect() as conn:
        step = conn.execute("SELECT * FROM task_steps WHERE id = ?", (step_id,)).fetchone()
        if step is None:
            raise HTTPException(status_code=404, detail="Step not found.")
        old_status = step["status"]
        new_status = payload.status
        if new_status not in allowed.get(old_status, set()):
            raise HTTPException(status_code=409, detail=f"Invalid step transition: {old_status} -> {new_status}.")
        if new_status == "running":
            unfinished = conn.execute(
                """SELECT d.step_key FROM step_dependencies x
                   JOIN task_steps d ON d.id = x.depends_on_step_id
                   WHERE x.step_id = ? AND d.status <> 'completed'""",
                (step_id,),
            ).fetchall()
            if unfinished:
                names = ", ".join(row["step_key"] for row in unfinished)
                raise HTTPException(status_code=409, detail=f"Dependencies must be completed first: {names}.")
        conn.execute(
            "UPDATE task_steps SET status = ?, updated_at = ? WHERE id = ?",
            (new_status, timestamp, step_id),
        )
        states = [row["status"] for row in conn.execute(
            "SELECT status FROM task_steps WHERE task_id = ?", (step["task_id"],)
        ).fetchall()]
        if states and all(status == "completed" for status in states):
            parent_status, done = "completed", 1
        elif "failed" in states:
            parent_status, done = "failed", 0
        elif "running" in states:
            parent_status, done = "running", 0
        elif "reviewing" in states:
            parent_status, done = "reviewing", 0
        else:
            parent_status, done = "planned", 0
        conn.execute(
            "UPDATE tasks SET status = ?, done = ?, updated_at = ? WHERE id = ?",
            (parent_status, done, timestamp, step["task_id"]),
        )
        log(conn, f"Step '{step['step_key']}' changed: {old_status} -> {new_status}")
        coordinator.audit(conn, step["task_id"], "manual_step_transition", step_id,
                          json.dumps({"from": old_status, "to": new_status}))
        updated = conn.execute("SELECT * FROM task_steps WHERE id = ?", (step_id,)).fetchone()
    return {
        "id": updated["id"], "task_id": updated["task_id"], "key": updated["step_key"],
        "title": updated["title"], "role": updated["role"], "status": updated["status"],
    }


@app.get("/api/activity")
def list_activity() -> list[dict]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT message, created_at FROM activity ORDER BY id DESC LIMIT 100"
        ).fetchall()
    return [{"message": row["message"], "at": row["created_at"]} for row in rows]


@app.delete("/api/activity", status_code=204)
def clear_activity() -> None:
    with connect() as conn:
        conn.execute("DELETE FROM activity")


@app.post("/api/memory", status_code=201)
def add_memory(payload: MemoryEntry) -> dict:
    with connect() as conn:
        cursor = conn.execute(
            "INSERT INTO memory_fts(content, category) VALUES (?, ?)",
            (payload.content.strip(), payload.category.strip() or "note"),
        )
        log(conn, "Saved a local memory entry.")
        return {"id": cursor.lastrowid, "category": payload.category, "content": payload.content}


@app.get("/api/memory/search")
def search_memory(q: str) -> list[dict]:
    if not q.strip():
        return []
    # FTS syntax errors are reported as a clean client error rather than crashing.
    try:
        with connect() as conn:
            rows = conn.execute(
                "SELECT rowid, content, category FROM memory_fts WHERE memory_fts MATCH ? LIMIT 20",
                (q,),
            ).fetchall()
    except sqlite3.OperationalError as exc:
        raise HTTPException(status_code=400, detail="Invalid memory search query.") from exc
    return [{"id": row["rowid"], "content": row["content"], "category": row["category"]} for row in rows]


@app.get("/api/artifacts")
def list_artifacts() -> list[dict]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, task_id, title, content, created_at FROM artifacts ORDER BY created_at DESC LIMIT 100"
        ).fetchall()
    return [dict(row) for row in rows]


# Serve the existing PWA from the same origin as the API. This avoids CORS for
# the normal local setup and keeps the browser from needing a second server.
@app.get("/", include_in_schema=False)
def dashboard() -> FileResponse:
    return FileResponse(ROOT / "index.html")


@app.get("/{asset_name}", include_in_schema=False)
def static_asset(asset_name: str) -> FileResponse:
    allowed = {"styles.css", "app.js", "manifest.webmanifest", "sw.js", "icon.svg"}
    if asset_name not in allowed:
        raise HTTPException(status_code=404, detail="Not found.")
    path = ROOT / asset_name
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Not found.")
    return FileResponse(path)
