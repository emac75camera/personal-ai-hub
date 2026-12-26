# Backend (FastAPI + SQLite + Ollama + Calculator + Widgets)

## Modules
- `backend/main.py` — FastAPI app, SQLite WAL persistence, additive migrations, task execution, `/api/calc`, `/api/artifacts`, `/api/widgets`, `/api/artifacts/{id}/preview`.
- `backend/ollama_provider.py` — loopback-only stdlib HTTP adapter for Ollama (`127.0.0.1`, `localhost`, `[::1]`) + role prompt profiles including `widget`.
- `backend/calculator.py` — deterministic bounded AST + `Decimal` arithmetic (max 200 chars, raw paren depth limit, no `eval()`).
- `backend/widgets.py` — HTML/SVG extraction, 128 KB size cap, advisory static pattern scan, strict CSP `srcdoc` wrapper, and built-in `starter-hourglass-120s` widget.
- `backend/test_hub.py` — unit tests for calculator, Ollama adapter, widgets validator/wrapper, and full FastAPI lifecycle + legacy migration tests.

## Running
```bash
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
```

## Security boundaries
- Binds to loopback only when run as documented; Ollama base URLs are restricted to loopback hosts.
- Generated widget HTML is never executed on the backend.
- Preview responses include `sandbox: "allow-scripts"` and strict CSP (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';`).
