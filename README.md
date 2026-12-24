# Personal AI Hub

A local-first personal AI dashboard. The first milestone is a responsive browser prototype that can be installed as a Progressive Web App (PWA).

## Current status

**Prototype stage.** The dashboard, task list, agent-role display, activity log, and local persistence work in the browser. The coordinator and agent cards are currently illustrative: no AI model or external provider is connected yet.

## Run locally

Because the app uses a service worker, serve the repository over HTTP rather than opening `index.html` directly.

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000.

## Design principles

- Local-first storage for personal tasks and preferences.
- One coordinator owns planning, memory, permissions, and final review.
- Specialist roles are workflows, not necessarily separate running models.
- External AI providers are adapters, not trusted authorities.
- No API keys are stored in the browser prototype.
- External actions and consequential changes will require explicit approval.

## Roadmap

1. Browser dashboard and local task persistence.
2. Local coordinator service and structured task planner.
3. Provider adapters for supported, official APIs.
4. Permission system, audit log, and sandboxed tools.
5. Android-friendly installation and device integration.

## Security

Never commit API keys, passwords, tokens, or private personal data. A browser-only frontend must not hold provider secrets. Provider calls will be routed through a local backend once implemented.
