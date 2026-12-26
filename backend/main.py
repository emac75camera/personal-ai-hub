from __future__ import annotations

import json
import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from backend.calculator import (
    MAX_EXPRESSION_LENGTH,
    CalculatorError,
    calculate,
    extract_calculator_expression,
)
from backend.widgets import (
    ARTIFACT_KIND_TEXT,
    ARTIFACT_KIND_WIDGET_HTML,
    MAX_WIDGET_BYTES,
    SANDBOX_ATTRIBUTE,
    STARTER_HOURGLASS_HTML,
    STARTER_HOURGLASS_ID,
    STARTER_HOURGLASS_TITLE,
    SUPPORTED_ARTIFACT_KINDS,
    WIDGET_CSP,
    WIDGET_LIMITATIONS,
    extract_widget_html,
    validate_widget_html,
    wrap_widget_srcdoc,
)
from backend.ollama_provider import (
    DEFAULT_OLLAMA_BASE_URL,
    ROLE_LABELS,
    ROLE_PROMPTS,
    InvalidConfigError,
    ProviderError,
    check_ollama,
    run_ollama_chat,
    validate_loopback_url,
)

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.getenv("AI_HUB_DATA_DIR", ROOT / "data")).expanduser()
DATA_DIR.mkdir(parents=True, exist_ok=True)
DB_PATH = DATA_DIR / "state.db"

APP_VERSION = "0.5.0"
MAX_TASK_LENGTH = 8000
DEFAULT_MODEL_ENV = os.getenv("OLLAMA_MODEL", "").strip()
DEFAULT_BASE_URL_ENV = os.getenv("OLLAMA_BASE_URL", DEFAULT_OLLAMA_BASE_URL).strip() or DEFAULT_OLLAMA_BASE_URL

app = FastAPI(
    title="Personal AI Hub",
    version=APP_VERSION,
    description=(
        "Local-first coordinator API with manual task execution via local Ollama "
        "a deterministic bounded arithmetic calculator, and sandboxed HTML widget previews. No paid APIs, no shell "
        "execution, and no autonomous external actions."
    ),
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


def _ensure_column(conn: sqlite3.Connection, table: str, column: str, definition: str) -> None:
    existing = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    if column not in existing:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def initialize() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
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
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(content, category UNINDEXED);
        """)
        # Safe additive migrations for existing v0.2.0 / v0.3.0 state.db files.
        _ensure_column(conn, "tasks", "role", "TEXT NOT NULL DEFAULT 'coordinator'")
        _ensure_column(conn, "tasks", "output", "TEXT")
        _ensure_column(conn, "tasks", "model", "TEXT")
        _ensure_column(conn, "tasks", "error", "TEXT")
        _ensure_column(conn, "tasks", "run_count", "INTEGER NOT NULL DEFAULT 0")
        _ensure_column(conn, "tasks", "last_run_at", "TEXT")
        # Safe additive migrations for standardized artifacts & widgets (v0.5.0).
        _ensure_column(conn, "artifacts", "kind", "TEXT NOT NULL DEFAULT 'text'")
        _ensure_column(conn, "artifacts", "mime_type", "TEXT NOT NULL DEFAULT 'text/plain'")
        _ensure_column(conn, "artifacts", "validation_json", "TEXT")
        _ensure_column(conn, "artifacts", "source", "TEXT NOT NULL DEFAULT 'task'")
        # Seed built-in 120s hourglass starter widget once (never overwrites user state).
        starter_validation = json.dumps(validate_widget_html(STARTER_HOURGLASS_HTML))
        conn.execute(
            """INSERT OR IGNORE INTO artifacts
               (id, task_id, title, content, kind, mime_type, validation_json, source, created_at)
               VALUES (?, NULL, ?, ?, ?, 'text/html', ?, 'starter', ?)""",
            (
                STARTER_HOURGLASS_ID,
                STARTER_HOURGLASS_TITLE,
                STARTER_HOURGLASS_HTML,
                ARTIFACT_KIND_WIDGET_HTML,
                starter_validation,
                now(),
            ),
        )


@app.on_event("startup")
def startup() -> None:
    initialize()


def log(conn: sqlite3.Connection, message: str) -> None:
    conn.execute("INSERT INTO activity(message, created_at) VALUES (?, ?)", (message, now()))


def get_setting(conn: sqlite3.Connection, key: str, default: str = "") -> str:
    row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return row["value"] if row is not None else default


def set_setting(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        """INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at""",
        (key, value, now()),
    )


def load_provider_config(conn: sqlite3.Connection) -> dict:
    base_url = get_setting(conn, "ollama_base_url", DEFAULT_BASE_URL_ENV)
    model = get_setting(conn, "ollama_model", DEFAULT_MODEL_ENV)
    default_role = get_setting(conn, "default_role", "coordinator")
    if default_role not in ROLE_PROMPTS:
        default_role = "coordinator"
    return {
        "provider": "ollama",
        "ollama_base_url": base_url,
        "ollama_model": model,
        "default_role": default_role,
        "roles": [{"id": key, "label": label} for key, label in ROLE_LABELS.items()],
    }


def task_dict(row: sqlite3.Row) -> dict:
    keys = set(row.keys())
    return {
        "id": row["id"],
        "title": row["title"],
        "status": row["status"],
        "done": bool(row["done"]),
        "created": row["created_at"],
        "updated": row["updated_at"],
        "details": row["details"],
        "role": row["role"] if "role" in keys and row["role"] else "coordinator",
        "output": row["output"] if "output" in keys else None,
        "model": row["model"] if "model" in keys else None,
        "error": row["error"] if "error" in keys else None,
        "run_count": int(row["run_count"]) if "run_count" in keys and row["run_count"] is not None else 0,
        "last_run_at": row["last_run_at"] if "last_run_at" in keys else None,
    }


def artifact_dict(row: sqlite3.Row) -> dict:
    keys = set(row.keys())
    validation = None
    if "validation_json" in keys and row["validation_json"]:
        try:
            validation = json.loads(row["validation_json"])
        except (TypeError, ValueError):
            validation = None
    return {
        "id": row["id"],
        "task_id": row["task_id"],
        "title": row["title"],
        "content": row["content"],
        "kind": row["kind"] if "kind" in keys and row["kind"] else ARTIFACT_KIND_TEXT,
        "mime_type": row["mime_type"] if "mime_type" in keys and row["mime_type"] else "text/plain",
        "source": row["source"] if "source" in keys and row["source"] else "task",
        "validation": validation,
        "created_at": row["created_at"],
    }


def fetch_relevant_memory(conn: sqlite3.Connection, task_title: str, limit: int = 3) -> list[str]:
    words = [w for w in "".join(ch if ch.isalnum() else " " for ch in task_title).split() if len(w) >= 4]
    if not words:
        return []
    query = " OR ".join(words[:6])
    try:
        rows = conn.execute(
            "SELECT content FROM memory_fts WHERE memory_fts MATCH ? LIMIT ?",
            (query, limit),
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    return [row["content"][:800] for row in rows if row["content"]]


class TaskCreate(BaseModel):
    title: str = Field(min_length=1, max_length=MAX_TASK_LENGTH)
    role: Optional[str] = Field(default=None, max_length=40)


class TaskUpdate(BaseModel):
    done: Optional[bool] = None
    title: Optional[str] = Field(default=None, min_length=1, max_length=MAX_TASK_LENGTH)
    role: Optional[str] = Field(default=None, max_length=40)


class TaskRunRequest(BaseModel):
    model: Optional[str] = Field(default=None, max_length=120)
    role: Optional[str] = Field(default=None, max_length=40)
    use_memory: bool = True


class CalcRequest(BaseModel):
    expression: str = Field(min_length=1, max_length=MAX_EXPRESSION_LENGTH)


class ProviderSettingsUpdate(BaseModel):
    ollama_base_url: Optional[str] = Field(default=None, max_length=240)
    ollama_model: Optional[str] = Field(default=None, max_length=120)
    default_role: Optional[str] = Field(default=None, max_length=40)


class WidgetCreate(BaseModel):
    title: str = Field(min_length=1, max_length=160)
    html: str = Field(min_length=1, max_length=MAX_WIDGET_BYTES)


class MemoryEntry(BaseModel):
    content: str = Field(min_length=1, max_length=12000)
    category: str = Field(default="note", max_length=80)


@app.get("/api/health")
def health() -> dict:
    with connect() as conn:
        task_count = conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0]
        config = load_provider_config(conn)

    provider_status = check_ollama(config["ollama_base_url"], config["ollama_model"]).to_dict()
    provider_status["checked_at"] = now()
    if provider_status["model_ready"]:
        internet_note = "local-only loopback Ollama ready; no paid APIs configured"
    elif provider_status["reachable"]:
        internet_note = "local Ollama reachable; model selection needed"
    else:
        internet_note = "local Ollama offline; manual task storage and calculator still available"

    return {
        "ok": True,
        "service": "personal-ai-hub",
        "version": APP_VERSION,
        "storage": "sqlite",
        "database": str(DB_PATH),
        "task_count": task_count,
        "max_task_length": MAX_TASK_LENGTH,
        "calculator": {
            "enabled": True,
            "mode": "deterministic-bounded-ast",
            "max_expression_length": MAX_EXPRESSION_LENGTH,
        },
        "widgets": {
            "enabled": True,
            "sandbox_attr": SANDBOX_ATTRIBUTE,
            "csp_policy": WIDGET_CSP,
            "max_bytes": MAX_WIDGET_BYTES,
            "limitations": WIDGET_LIMITATIONS,
        },
        "internet_access": internet_note,
        "execution": "manual-local-ollama",
        "provider": provider_status,
    }


@app.post("/api/calc")
def calc_endpoint(payload: CalcRequest) -> dict:
    try:
        return calculate(payload.expression)
    except CalculatorError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/provider/status")
def provider_status() -> dict:
    with connect() as conn:
        config = load_provider_config(conn)
    status = check_ollama(config["ollama_base_url"], config["ollama_model"]).to_dict()
    status["checked_at"] = now()
    return {
        "settings": config,
        "status": status,
    }


@app.get("/api/provider/settings")
def get_provider_settings() -> dict:
    with connect() as conn:
        return load_provider_config(conn)


@app.put("/api/provider/settings")
def update_provider_settings(payload: ProviderSettingsUpdate) -> dict:
    with connect() as conn:
        if payload.ollama_base_url is not None:
            try:
                normalized = validate_loopback_url(payload.ollama_base_url)
            except InvalidConfigError as exc:
                raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
            set_setting(conn, "ollama_base_url", normalized)
            log(conn, f"Updated Ollama URL to {normalized}")

        if payload.ollama_model is not None:
            model = payload.ollama_model.strip()
            set_setting(conn, "ollama_model", model)
            log(conn, f"Selected Ollama model: {model or '(none)'}")

        if payload.default_role is not None:
            role = payload.default_role.strip()
            if role not in ROLE_PROMPTS:
                raise HTTPException(status_code=422, detail=f"Unknown role '{role}'.")
            set_setting(conn, "default_role", role)
            log(conn, f"Updated default role to {ROLE_LABELS[role]}")

        config = load_provider_config(conn)

    status = check_ollama(config["ollama_base_url"], config["ollama_model"]).to_dict()
    status["checked_at"] = now()
    return {"settings": config, "status": status}


@app.get("/api/tasks")
def list_tasks() -> list[dict]:
    with connect() as conn:
        rows = conn.execute("SELECT * FROM tasks ORDER BY created_at DESC").fetchall()
    return [task_dict(row) for row in rows]


@app.post("/api/tasks", status_code=201)
def create_task(payload: TaskCreate) -> dict:
    title = payload.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Task prompt cannot be blank.")
    task_id = str(uuid.uuid4())
    timestamp = now()
    with connect() as conn:
        config = load_provider_config(conn)
        role = (payload.role or config["default_role"]).strip()
        if role not in ROLE_PROMPTS:
            raise HTTPException(status_code=422, detail=f"Unknown role '{role}'.")
        conn.execute(
            """INSERT INTO tasks(id, title, status, done, created_at, updated_at, details, role)
               VALUES (?, ?, 'awaiting_execution', 0, ?, ?, ?, ?)""",
            (
                task_id,
                title,
                timestamp,
                timestamp,
                f"Queued for manual run via local Ollama ({ROLE_LABELS[role]} role).",
                role,
            ),
        )
        short_title = title.replace("\n", " ")[:120]
        log(conn, f"Task received ({ROLE_LABELS[role]}): {short_title}")
        row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
    return task_dict(row)


@app.patch("/api/tasks/{task_id}")
def update_task(task_id: str, payload: TaskUpdate) -> dict:
    with connect() as conn:
        row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Task not found.")
        title = payload.title.strip() if payload.title is not None else row["title"]
        if not title:
            raise HTTPException(status_code=422, detail="Task prompt cannot be blank.")
        done = int(payload.done) if payload.done is not None else row["done"]
        role = row["role"] if "role" in row.keys() and row["role"] else "coordinator"
        if payload.role is not None:
            candidate = payload.role.strip()
            if candidate not in ROLE_PROMPTS:
                raise HTTPException(status_code=422, detail=f"Unknown role '{candidate}'.")
            role = candidate
        conn.execute(
            "UPDATE tasks SET title = ?, done = ?, role = ?, updated_at = ? WHERE id = ?",
            (title, done, role, now(), task_id),
        )
        short_title = title.replace("\n", " ")[:120]
        if payload.done is not None:
            log(conn, ("Completed: " if done else "Reopened: ") + short_title)
        if payload.title is not None:
            log(conn, "Updated task: " + short_title)
        if payload.role is not None:
            log(conn, f"Changed role to {ROLE_LABELS[role]}: {short_title}")
        updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
    return task_dict(updated)


@app.post("/api/tasks/{task_id}/run")
def run_task(task_id: str, payload: Optional[TaskRunRequest] = None):
    req = payload or TaskRunRequest()
    with connect() as conn:
        row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Task not found.")
        config = load_provider_config(conn)
        base_url = config["ollama_base_url"]
        model = (req.model if req.model is not None else config["ollama_model"]).strip()
        role = (req.role if req.role is not None else (row["role"] or config["default_role"])).strip()
        if role not in ROLE_PROMPTS:
            raise HTTPException(status_code=422, detail=f"Unknown role '{role}'.")
        context_notes = fetch_relevant_memory(conn, row["title"]) if req.use_memory else []
        title = row["title"]
        prior_runs = int(row["run_count"]) if row["run_count"] is not None else 0

    run_started = now()
    short_title = title.replace("\n", " ")[:120]

    # Deterministic bounded arithmetic shortcut for explicit `calc:` / `=` prompts
    # or pure arithmetic expressions. Never sends those to the LLM.
    calc_expr = extract_calculator_expression(title)
    if calc_expr is not None:
        try:
            calc = calculate(calc_expr)
        except CalculatorError as exc:
            failed_at = now()
            err_msg = f"Calculator error: {exc}"
            with connect() as conn:
                conn.execute(
                    """UPDATE tasks
                       SET status = 'failed', role = ?, model = 'deterministic-calculator',
                           error = ?, run_count = ?, last_run_at = ?, updated_at = ?, details = ?
                       WHERE id = ?""",
                    (
                        role,
                        err_msg,
                        prior_runs + 1,
                        failed_at,
                        failed_at,
                        f"Calculator rejected expression ({failed_at[:19].replace('T', ' ')} UTC): {exc}",
                        task_id,
                    ),
                )
                log(conn, f"Calculator error: {short_title} — {exc}")
                updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
            return JSONResponse(
                status_code=400,
                content={
                    "detail": err_msg,
                    "error_code": "calculator_error",
                    "task": task_dict(updated),
                },
            )

        finished_at = now()
        artifact_id = str(uuid.uuid4())
        output_text = (
            f"Result: {calc['result']}\n\n"
            f"Expression: {calc['expression']}\n"
            "Evaluated deterministically with the bounded AST calculator (no LLM used)."
        )
        with connect() as conn:
            conn.execute(
                """UPDATE tasks
                   SET status = 'completed', role = ?, output = ?, model = 'deterministic-calculator',
                       error = NULL, run_count = ?, last_run_at = ?, updated_at = ?, details = ?
                   WHERE id = ?""",
                (
                    role,
                    output_text,
                    prior_runs + 1,
                    finished_at,
                    finished_at,
                    f"Calculated deterministically: {calc['expression']} = {calc['result']}",
                    task_id,
                ),
            )
            conn.execute(
                """INSERT INTO artifacts(id, task_id, title, content, created_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (
                    artifact_id,
                    task_id,
                    f"Calculator · {calc['expression'][:80]}",
                    output_text,
                    finished_at,
                ),
            )
            log(conn, f"Calculated: {calc['expression']} = {calc['result']}")
            updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()

        return {
            "task": task_dict(updated),
            "artifact_id": artifact_id,
            "provider": "calculator",
            "model": "deterministic-calculator",
            "started_at": run_started,
            "finished_at": finished_at,
            "memory_notes_used": 0,
        }

    try:
        result = run_ollama_chat(
            base_url=base_url,
            model=model,
            task_title=title,
            role=role,
            context_notes=context_notes,
        )
    except ProviderError as exc:
        failed_at = now()
        with connect() as conn:
            conn.execute(
                """UPDATE tasks
                   SET status = 'failed', role = ?, model = ?, error = ?,
                       run_count = ?, last_run_at = ?, updated_at = ?,
                       details = ?
                   WHERE id = ?""",
                (
                    role,
                    model or None,
                    exc.message,
                    prior_runs + 1,
                    failed_at,
                    failed_at,
                    f"Last run failed ({failed_at[:19].replace('T', ' ')} UTC): {exc.message}",
                    task_id,
                ),
            )
            log(conn, f"Run failed ({model or 'no model'}): {short_title} — {exc.message}")
            updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "detail": exc.message,
                "error_code": exc.code,
                "task": task_dict(updated),
            },
        )

    finished_at = now()
    artifact_id = str(uuid.uuid4())
    output_text = result["output"]
    model_used = result["model"]

    artifact_kind = ARTIFACT_KIND_TEXT
    artifact_mime = "text/plain"
    artifact_content = output_text
    widget_validation = None
    widget_note = None

    extracted_html = extract_widget_html(output_text) if role == "widget" else (
        extract_widget_html(output_text) if "```html" in output_text.lower() or "```htm" in output_text.lower() else None
    )
    if extracted_html is not None:
        validation = validate_widget_html(extracted_html)
        widget_validation = validation
        if validation["ok"]:
            artifact_kind = ARTIFACT_KIND_WIDGET_HTML
            artifact_mime = "text/html"
            artifact_content = extracted_html
        else:
            widget_note = "Model returned HTML, but validation rejected it: " + "; ".join(validation["errors"])
    elif role == "widget":
        widget_note = (
            "The model did not return self-contained HTML/CSS/JS. "
            "Try a stronger local model such as qwen3:8b, or paste widget HTML manually in the Widgets view."
        )

    with connect() as conn:
        details_text = f"Executed via local Ollama ({model_used}) using {ROLE_LABELS[role]} role."
        if artifact_kind == ARTIFACT_KIND_WIDGET_HTML:
            details_text += " Sandboxed widget artifact saved (click Preview in Widgets to run)."
        elif widget_note:
            details_text += f" {widget_note}"

        conn.execute(
            """UPDATE tasks
               SET status = 'completed', role = ?, output = ?, model = ?, error = NULL,
                   run_count = ?, last_run_at = ?, updated_at = ?,
                   details = ?
               WHERE id = ?""",
            (
                role,
                output_text,
                model_used,
                prior_runs + 1,
                finished_at,
                finished_at,
                details_text,
                task_id,
            ),
        )
        conn.execute(
            """INSERT INTO artifacts(id, task_id, title, content, kind, mime_type, validation_json, source, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'task', ?)""",
            (
                artifact_id,
                task_id,
                f"{'Widget · ' if artifact_kind == ARTIFACT_KIND_WIDGET_HTML else ROLE_LABELS[role] + ' output · '}{short_title[:80]}",
                artifact_content,
                artifact_kind,
                artifact_mime,
                json.dumps(widget_validation) if widget_validation is not None else None,
                finished_at,
            ),
        )
        log(
            conn,
            f"Executed via Ollama ({model_used}, {ROLE_LABELS[role]}): {short_title}"
            + (" [widget saved]" if artifact_kind == ARTIFACT_KIND_WIDGET_HTML else ""),
        )
        updated = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()

    return {
        "task": task_dict(updated),
        "artifact_id": artifact_id,
        "artifact_kind": artifact_kind,
        "widget_validation": widget_validation,
        "note": widget_note,
        "provider": "ollama",
        "model": model_used,
        "started_at": run_started,
        "finished_at": finished_at,
        "memory_notes_used": len(context_notes),
    }


@app.delete("/api/tasks/{task_id}", status_code=204)
def delete_task(task_id: str) -> None:
    with connect() as conn:
        row = conn.execute("SELECT title FROM tasks WHERE id = ?", (task_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Task not found.")
        conn.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
        log(conn, "Deleted task: " + row["title"].replace("\n", " ")[:120])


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
def list_artifacts(kind: Optional[str] = Query(default=None, max_length=40)) -> list[dict]:
    if kind is not None and kind not in SUPPORTED_ARTIFACT_KINDS:
        raise HTTPException(status_code=400, detail=f"Unsupported artifact kind '{kind}'.")
    with connect() as conn:
        if kind is not None:
            rows = conn.execute(
                """SELECT id, task_id, title, content, kind, mime_type, validation_json, source, created_at
                   FROM artifacts WHERE kind = ? ORDER BY created_at DESC LIMIT 100""",
                (kind,),
            ).fetchall()
        else:
            rows = conn.execute(
                """SELECT id, task_id, title, content, kind, mime_type, validation_json, source, created_at
                   FROM artifacts ORDER BY created_at DESC LIMIT 100"""
            ).fetchall()
    return [artifact_dict(row) for row in rows]


@app.get("/api/artifacts/{artifact_id}")
def get_artifact(artifact_id: str) -> dict:
    with connect() as conn:
        row = conn.execute(
            """SELECT id, task_id, title, content, kind, mime_type, validation_json, source, created_at
               FROM artifacts WHERE id = ?""",
            (artifact_id,),
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Artifact not found.")
    return artifact_dict(row)


@app.post("/api/widgets", status_code=201)
def create_widget(payload: WidgetCreate) -> dict:
    title = payload.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Widget title cannot be blank.")
    extracted = extract_widget_html(payload.html)
    html_text = extracted if extracted is not None else payload.html.strip()
    validation = validate_widget_html(html_text)
    if not validation["ok"]:
        raise HTTPException(status_code=400, detail="; ".join(validation["errors"]))

    artifact_id = str(uuid.uuid4())
    created_at = now()
    with connect() as conn:
        conn.execute(
            """INSERT INTO artifacts(id, task_id, title, content, kind, mime_type, validation_json, source, created_at)
               VALUES (?, NULL, ?, ?, ?, 'text/html', ?, 'manual', ?)""",
            (
                artifact_id,
                title,
                html_text,
                ARTIFACT_KIND_WIDGET_HTML,
                json.dumps(validation),
                created_at,
            ),
        )
        log(conn, f"Saved manual widget: {title[:80]}")
        row = conn.execute(
            """SELECT id, task_id, title, content, kind, mime_type, validation_json, source, created_at
               FROM artifacts WHERE id = ?""",
            (artifact_id,),
        ).fetchone()
    return artifact_dict(row)


@app.post("/api/artifacts/{artifact_id}/preview")
def preview_artifact(artifact_id: str) -> dict:
    with connect() as conn:
        row = conn.execute(
            """SELECT id, task_id, title, content, kind, mime_type, validation_json, source, created_at
               FROM artifacts WHERE id = ?""",
            (artifact_id,),
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Artifact not found.")
    kind = row["kind"] if "kind" in row.keys() and row["kind"] else ARTIFACT_KIND_TEXT
    if kind != ARTIFACT_KIND_WIDGET_HTML:
        raise HTTPException(status_code=400, detail="Only widget_html artifacts can be previewed in the sandbox.")
    validation = validate_widget_html(row["content"])
    if not validation["ok"]:
        raise HTTPException(status_code=400, detail="; ".join(validation["errors"]))
    return {
        "id": row["id"],
        "title": row["title"],
        "kind": kind,
        "sandbox": SANDBOX_ATTRIBUTE,
        "csp": WIDGET_CSP,
        "srcdoc": wrap_widget_srcdoc(row["content"]),
        "validation": validation,
    }


@app.delete("/api/artifacts/{artifact_id}", status_code=204)
def delete_artifact(artifact_id: str) -> None:
    with connect() as conn:
        row = conn.execute("SELECT title, kind FROM artifacts WHERE id = ?", (artifact_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Artifact not found.")
        conn.execute("DELETE FROM artifacts WHERE id = ?", (artifact_id,))
        log(conn, f"Deleted {row['kind'] or 'artifact'}: {row['title'][:80]}")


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
