"""HTTP endpoints for durable Coordinator state transitions."""
from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from backend import coordinator


def build_router(db_path: Path) -> APIRouter:
    router = APIRouter(prefix="/api", tags=["coordinator"])

    @contextmanager
    def connect():
        conn = sqlite3.connect(db_path, timeout=10)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA busy_timeout=5000")
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    class StepOutput(BaseModel):
        output: dict[str, Any] = Field(default_factory=dict)
        require_review: bool = False

    class StepFailure(BaseModel):
        error: str = Field(min_length=1, max_length=4000)
        retryable: bool = True

    class ReviewDecision(BaseModel):
        approved: bool
        critique: str | None = Field(default=None, max_length=4000)

    class ApprovalRequest(BaseModel):
        action: str = Field(min_length=1, max_length=120)
        details: dict[str, Any] = Field(default_factory=dict)

    class ApprovalDecision(BaseModel):
        approved: bool
        note: str | None = Field(default=None, max_length=4000)

    @router.get("/tasks/{task_id}/ready-steps")
    def list_ready_steps(task_id: str):
        with connect() as conn:
            if conn.execute("SELECT 1 FROM tasks WHERE id = ?", (task_id,)).fetchone() is None:
                raise HTTPException(404, "Task not found.")
            return {"task_id": task_id, "steps": coordinator.ready_steps(conn, task_id)}

    @router.post("/tasks/{task_id}/claim-next")
    def claim_next(task_id: str):
        try:
            with connect() as conn:
                if conn.execute("SELECT 1 FROM tasks WHERE id = ?", (task_id,)).fetchone() is None:
                    raise HTTPException(404, "Task not found.")
                claimed = coordinator.claim_next_step(conn, task_id)
                return {"claimed": claimed}
        except sqlite3.OperationalError as exc:
            raise HTTPException(409, "Coordinator database is busy; retry shortly.") from exc

    @router.post("/steps/{step_id}/complete")
    def complete(step_id: str, payload: StepOutput):
        try:
            with connect() as conn:
                return coordinator.complete_step(conn, step_id, payload.output, payload.require_review)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc

    @router.post("/steps/{step_id}/fail")
    def fail(step_id: str, payload: StepFailure):
        try:
            with connect() as conn:
                return coordinator.fail_step(conn, step_id, payload.error, payload.retryable)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc

    @router.post("/steps/{step_id}/request-approval", status_code=201)
    def request_approval(step_id: str, payload: ApprovalRequest):
        try:
            with connect() as conn:
                return coordinator.request_approval(conn, step_id, payload.action, payload.details)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc

    @router.post("/steps/{step_id}/review")
    def review(step_id: str, payload: ReviewDecision):
        try:
            with connect() as conn:
                return coordinator.submit_review(conn, step_id, payload.approved, payload.critique)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc

    @router.get("/approvals")
    def list_approvals(status: str = "pending"):
        if status not in {"pending", "approved", "rejected", "all"}:
            raise HTTPException(422, "status must be pending, approved, rejected, or all")
        with connect() as conn:
            query = "SELECT * FROM coordinator_approvals"
            params: tuple = ()
            if status != "all":
                query += " WHERE status = ?"
                params = (status,)
            query += " ORDER BY created_at DESC LIMIT 100"
            rows = conn.execute(query, params).fetchall()
            return [dict(row) for row in rows]

    @router.post("/approvals/{approval_id}/resolve")
    def resolve(approval_id: str, payload: ApprovalDecision):
        try:
            with connect() as conn:
                return coordinator.resolve_approval(
                    conn, approval_id, payload.approved, payload.note
                )
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc

    @router.get("/tasks/{task_id}/audit")
    def audit_log(task_id: str, limit: int = 100):
        if not 1 <= limit <= 500:
            raise HTTPException(422, "limit must be between 1 and 500")
        with connect() as conn:
            if conn.execute("SELECT 1 FROM tasks WHERE id = ?", (task_id,)).fetchone() is None:
                raise HTTPException(404, "Task not found.")
            rows = conn.execute(
                "SELECT id, step_id, event, detail, created_at FROM coordinator_audit "
                "WHERE task_id = ? ORDER BY id DESC LIMIT ?",
                (task_id, limit),
            ).fetchall()
            return [dict(row) for row in rows]

    return router
