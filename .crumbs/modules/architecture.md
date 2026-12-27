---
# guessed by crumbs split from the section headed
# "Architecture"; check these before relying on them
paths:
  - "server/events.js"
triggers:
  - architecture
---
# Architecture

- **Core** owns the agent, tools, memory, and approvals. Clients never run tools.
- **Transport:** SSE for events (`GET /events`), plain POST for input (`/api/message`,
  `/api/approve`). New clients get a `snapshot` event so a phone can join mid-task.
- **Events, not text.** The agent emits structured events (see `server/events.js`).
  Each client decides how to render them. Never add a client-only feature that the
  event stream cannot express.
- **Cards** are keyed by id. Re-emitting an existing id replaces the card, which is how
  a `loading` placeholder resolves into its real card.

