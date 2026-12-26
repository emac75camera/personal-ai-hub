# Personal AI Hub (v0.5.0 · Local Ollama + Calculator + Sandboxed Widgets)

A local-first personal AI command center backed by **FastAPI + SQLite + local Ollama**, with a **deterministic bounded arithmetic calculator** and an **isolated widget preview stage**. No paid APIs, no API keys, no remote deployment, no shell execution, and no autonomous external actions.

## What's new in v0.5.0
- **Standardized artifact schema (backward-compatible):** additive columns (`kind`, `mime_type`, `validation_json`, `source`) on the existing `artifacts` SQLite table so `text`, `widget_html`, and future formats coexist without losing v0.2/v0.3/v0.4 data.
- **Built-in starter widget:** **120s Hourglass Sand Timer** (SVG animation with **Start**, **Pause**, **Reset**, and `0:10 test` / `1:00` / `2:00` presets), seeded once via `INSERT OR IGNORE`.
- **Sandboxed widget preview (`Widgets` tab):**
  - Renders HTML/CSS/JS inside `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` (**no** `allow-same-origin`, **no** forms, popups, top-navigation, downloads, or modals).
  - Wraps preview HTML with a strict in-document CSP: `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';`.
  - Strips `<meta http-equiv="refresh">` and `<base>` tags before preview.
  - **Explicit Preview / Stop controls:** nothing auto-runs on page load; clicking **Stop / Clear** removes the iframe from the DOM.
  - **Source inspection & static validation:** toggle raw HTML source, view byte size (128 KB cap), and see advisory warnings for risky patterns (`fetch`, external URLs, `localStorage`, `parent`/`top`, `eval`, etc.).
- **Widget builder role:** prompt profile instructing Ollama to emit one self-contained HTML+CSS+JS block (recommended model on 16 GB Apple Silicon: `qwen3:8b`). If a model returns prose instead of HTML, it is saved honestly as `text` with a note.
- **Manual widget paste:** collapsible form to validate and save HTML/JS snippets directly into the sandbox.
- **Design principle:** deterministic validation and human review complement model outputs — no single model has unquestionable authority.

## Honest limitations
- **CPU runaway:** An iframe sandbox contains origin, backend, cookie, file, and network access, **but cannot guarantee stopping an infinite JavaScript CPU loop or browser tab hang**. Use **Stop / Clear** or close the tab if a widget freezes.
- **Advisory static scan:** Pattern warnings help spot risky snippets, but are not a security boundary by themselves.
- **Calculator scope:** Exact bounded AST arithmetic (`=`, `calc:`, or pure math expressions) does **not** solve natural-language word problems.
- **Local model quality:** Small `3b` models frequently return prose instead of working HTML/JS; test with `qwen3:8b` on M4 16 GB Macs.

## Run locally on macOS
Requires Python 3.10+ (tested on Python 3.14.11) and optionally [Ollama](https://ollama.com).

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r backend/requirements.txt
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
```

> **Tip:** Avoid bare `--reload` inside the project root — WatchFiles can loop on `.venv/lib/.../site-packages/`. If you want auto-reload while editing backend code, use `--reload --reload-dir backend`.

Open `http://localhost:8000` in Chrome. (The older GitHub Pages URL cannot connect to `localhost:8000` because it uses relative `/api/...` paths with no CORS enabled.)

### Recommended Ollama model (MacBook Air M4, 16 GB RAM)
```bash
ollama pull qwen3:8b
```
Then open **Connections** in the dashboard, enter `qwen3:8b`, and click **Save & test**.

## Preserving existing data
Your SQLite database lives at `data/state.db` (override with `AI_HUB_DATA_DIR`). All v0.5.0 schema additions are **non-destructive `ALTER TABLE ... ADD COLUMN`** migrations — existing tasks, outputs, activity logs, memory entries, and settings are preserved.

## Tests
```bash
python3 -m unittest backend/test_hub.py
```
FastAPI route tests run automatically when `fastapi` and `httpx` are installed.
