# Local coordinator backend

This is the first persistent coordinator service for Personal AI Hub.

## Requirements

- Python 3.10 or newer
- Internet access only when you later configure external providers. The current API itself is local and does not call an AI service.

## Run on macOS

From the repository root:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r backend/requirements.txt
uvicorn backend.main:app --host 127.0.0.1 --port 8000 --reload
```

Open http://localhost:8000. The dashboard and API share the same origin.

Interactive API documentation: http://localhost:8000/docs

## Data location

The SQLite database is created at `data/state.db`. It is intentionally outside source files and is ignored by Git. Set `AI_HUB_DATA_DIR` to choose another local data directory.

## Current behavior

- Tasks are stored persistently in SQLite.
- Task intake is recorded as `awaiting_execution`.
- Completion checkboxes are manual status tracking, not proof that an AI agent completed the work.
- Activity history is stored in SQLite.
- A durable Coordinator foundation now stores dependency graphs, attempts, idempotency keys, step outputs, review rounds, approval checkpoints, and append-only audit events.
- Startup recovery requeues interrupted steps and preserves their idempotency key for downstream deduplication.
- The API exposes scheduler claim, completion, retry, review, approval, and audit endpoints. There is not yet a background worker or live provider adapter.
- No model provider, arbitrary code execution, outbound task execution, or Sones integration is enabled yet.

## Network boundary

The default bind address is loopback-only (`127.0.0.1`). That is deliberate: this first version has no authentication layer. Do not change it to `0.0.0.0` or expose it through a router/tunnel. For tablet access, we will add authentication and a secure private-network setup first.

The backend process can make outbound HTTPS requests to the internet when a provider adapter is added. Local hosting does not prevent outbound connections.
