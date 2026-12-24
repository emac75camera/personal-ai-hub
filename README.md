# Personal AI Hub

A local-first personal AI command center. The browser prototype now connects to a local Python coordinator and SQLite database.

## Current status

**Coordinator foundation (v0.2.0).** The dashboard can create, list, complete, and delete tasks through a local API. Tasks and activity are stored in SQLite on the host computer. If the API is unavailable, the dashboard falls back to browser storage.

Task intake is real, but AI planning/execution is not connected yet. The coordinator records new work as `awaiting_execution`; it does not claim that an AI agent has completed it. No provider API keys or model integrations are present.

## Run locally (macOS)

From the repository root:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r backend/requirements.txt
uvicorn backend.main:app --host 127.0.0.1 --port 8000 --reload
```

Then open:

- Dashboard: http://localhost:8000
- API health: http://localhost:8000/api/health
- Interactive API docs: http://localhost:8000/docs

The FastAPI service serves the dashboard and API from the same origin, so the normal local setup does not need CORS configuration or a separate static web server.

## Internet and device access

The coordinator is hosted locally, but its process can make outbound HTTPS requests when provider adapters are added. Local hosting does not mean internet isolation.

The first version binds to `127.0.0.1` intentionally. It is reachable only from the same computer because authentication and remote-device protections have not been implemented. Do not expose it on your Wi-Fi, router, or a public tunnel yet. Tablet/phone access will be added after authentication and private-network transport are in place.

## Data location

The SQLite database is created at `data/state.db` (with SQLite WAL files alongside it). It is excluded from Git. Set `AI_HUB_DATA_DIR` to choose another local data directory.

## Architecture and boundaries

- One local coordinator owns task state and future planning, memory, permissions, and review.
- Specialist roles are workflows; they do not require separate models running simultaneously.
- Provider integrations will use official APIs and keep credentials in the local backend.
- External models receive only the context needed for their assignment.
- Consequential external actions require approval.
- Code execution will be sandboxed and resource-limited before it is enabled.

## Current API

- `GET /api/health`
- `GET /api/tasks`
- `POST /api/tasks`
- `PATCH /api/tasks/{id}`
- `DELETE /api/tasks/{id}`
- `GET /api/activity`
- `DELETE /api/activity`
- `POST /api/memory`
- `GET /api/memory/search?q=...`
- `GET /api/artifacts`

## Roadmap

1. Local coordinator API, SQLite persistence, and dashboard connection.
2. Durable task state machine, resumable runs, and approval records.
3. First official AI-provider adapter with cost and retry limits.
4. Sandboxed tools, artifacts, and independent review.
5. Secure private-network access for tablet and phone.
6. Optional local model and additional provider adapters.

## Security

Never commit API keys, passwords, tokens, private personal data, or the live SQLite database. Provider secrets must never be placed in browser JavaScript. The current backend is loopback-only and is not yet safe for LAN or internet exposure.
