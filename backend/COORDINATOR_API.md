# Durable Coordinator API

This branch adds a persistent orchestration foundation to the local FastAPI + SQLite service. Plans are still supplied explicitly; no model provider is called and no specialist is launched automatically.

## Plan and dependency graph

Create a task with `POST /api/tasks`, then submit one plan with `POST /api/tasks/{task_id}/plan`. Each step has a unique key, specialist role, description, and dependency list. Optional `max_attempts` (1–5, default 3) and `max_review_rounds` (0–3, default 2) fields set per-step limits. The API rejects duplicate keys, unknown/self/duplicate dependencies, and cycles.

Read a plan with `GET /api/tasks/{task_id}/steps`. Ready steps are available through `GET /api/tasks/{task_id}/ready-steps`. A step is ready only when every prerequisite is completed.

## Durable execution primitives

The scheduler claims one ready step atomically:

```bash
curl -X POST http://127.0.0.1:8000/api/tasks/TASK_ID/claim-next
```

A claim persists the attempt count and an idempotency key. A specialist adapter must pass that key to any provider or external service that supports idempotency. On process restart, interrupted `running` steps are requeued with the same key and attempt number. This supports safe replay only when the downstream service honors the key; it does not provide magical exactly-once execution for arbitrary side effects.

Complete a claimed step:

```bash
curl -X POST http://127.0.0.1:8000/api/steps/STEP_ID/complete \
  -H 'Content-Type: application/json' \
  -d '{"output":{"summary":"Research complete"},"require_review":false}'
```

Set `require_review` to true to persist the output and move the step to `reviewing`. Submit a review decision:

```bash
curl -X POST http://127.0.0.1:8000/api/steps/STEP_ID/review \
  -H 'Content-Type: application/json' \
  -d '{"approved":false,"critique":"Please address the security concern"}'
```

A rejection requeues the step until its configured review-round cap is reached. An approval completes it. The default cap is two revision rounds.

Report a failure:

```bash
curl -X POST http://127.0.0.1:8000/api/steps/STEP_ID/fail \
  -H 'Content-Type: application/json' \
  -d '{"error":"Temporary provider error","retryable":true}'
```

Retryable failures return to `queued` until the persisted attempt cap is reached (default: three attempts). Non-retryable failures become `failed`.

## Human approval checkpoints

A queued step can request approval before it is claimed, ensuring approval does not consume an execution attempt:

```bash
curl -X POST http://127.0.0.1:8000/api/steps/STEP_ID/request-approval \
  -H 'Content-Type: application/json' \
  -d '{"action":"publish_change","details":{"target":"production"}}'
```

List pending requests with `GET /api/approvals`. Resolve one explicitly:

```bash
curl -X POST http://127.0.0.1:8000/api/approvals/APPROVAL_ID/resolve \
  -H 'Content-Type: application/json' \
  -d '{"approved":true,"note":"Approved by user"}'
```

Approval records and step state are persisted, so a pending approval survives a process restart. Approval resumes the step to `queued`; rejection marks it failed.

## Audit history and recovery

`GET /api/tasks/{task_id}/audit` returns coordinator events. The dedicated audit table is append-only and separate from the dashboard's clearable activity feed.

At startup, steps left in `running` are requeued and recorded as recovered. The scheduler is exposed as an API primitive; there is not yet a background worker that continuously claims and executes steps.

## State model and boundaries

- Step states include `queued`, `running`, `reviewing`, `awaiting_approval`, `completed`, and `failed`.
- Dependencies are enforced by the scheduler before a claim.
- Attempts, review rounds, outputs, errors, and idempotency keys are stored in SQLite.
- Provider adapters, automatic planning, automatic review-model calls, and arbitrary tool execution are not enabled.
- No shell, file, browser, email, calendar, or external service action is performed by these endpoints.
- The local API remains bound to `127.0.0.1`; do not expose it to a network without authentication and private-network controls.
