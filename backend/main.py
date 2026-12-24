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

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.getenv("AI_HUB_DATA_DIR", ROOT / "data")).expanduser()
DATA_DIR.mkdir(parents=True, exist_ok=True)
DB_PATH = DATA_DIR / "state.db"

app = FastAPI(
    title="Personal AI Hub",
    version="0.2.0",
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
        """)


@app.on_event("startup")
def startup() -> None:
    initialize()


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
        "version": "0.2.0",
        "storage": "sqlite",
        "database": str(DB_PATH),
        "task_count": task_count,
        "internet_access": "available to backend process; no provider configured",
        "execution": "intake-only",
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
