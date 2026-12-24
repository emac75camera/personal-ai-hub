# Coordinator planning API (foundation)

This branch adds durable plans and dependency-aware subtask tracking. It is deliberately **not an AI planner or execution engine yet**: plans are supplied by a future planner/provider adapter, and step transitions are currently explicit API operations.

## Create a task

\`\`\`bash
curl -X POST http://127.0.0.1:8000/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Build a Minecraft Realm player tracker"}'
\`\`\`

Copy the returned task \`id\`.

## Save a plan

\`\`\`bash
curl -X POST http://127.0.0.1:8000/api/tasks/TASK_ID/plan \
  -H 'Content-Type: application/json' \
  -d '{
    "summary": "Research, design, implement, and review a player tracker.",
    "steps": [
      {
        "key": "research",
        "title": "Research available Realm player data",
        "role": "research",
        "description": "Identify supported data sources and limitations.",
        "depends_on": []
      },
      {
        "key": "design",
        "title": "Design the tracker",
        "role": "development",
        "description": "Define data model and dashboard integration.",
        "depends_on": ["research"]
      },
      {
        "key": "review",
        "title": "Review feasibility and security",
        "role": "review_security",
        "description": "Check the design against platform and privacy constraints.",
        "depends_on": ["design"]
      }
    ]
  }'
\`\`\`

Step keys must be unique. Dependencies must refer to steps in the same plan. Unknown dependencies, self-dependencies, duplicate dependencies, and dependency cycles are rejected. A task can receive only one plan in this initial version.

## Read a plan

\`\`\`bash
curl http://127.0.0.1:8000/api/tasks/TASK_ID/steps
\`\`\`

## Update a step

The supported transitions are:

- \`queued -> running\`
- \`running -> reviewing\` or \`failed\`
- \`reviewing -> completed\` or \`failed\`
- \`failed -> queued\` (retry)

A step can enter \`running\` only after all of its dependencies are \`completed\`.

\`\`\`bash
curl -X PATCH http://127.0.0.1:8000/api/steps/STEP_ID \
  -H 'Content-Type: application/json' \
  -d '{"status":"running"}'
\`\`\`

The parent task status is recalculated from its steps. When every step is completed, the parent task becomes completed. This is bookkeeping only; it does not prove that an agent performed the work.

## Current boundaries

- No model is called and no plan is generated automatically.
- No agent is launched by changing a step status.
- No shell, file, browser, email, calendar, or other external tool execution is enabled.
- Approval records and execution workers are future milestones.
- The local API remains loopback-only; do not expose it to a network.
