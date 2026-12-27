---
# guessed by crumbs split from the section headed
# "Security rules (non-negotiable)"; check these before relying on them
paths:
  - "server/security.js"
triggers:
  - security
  - non-negotiable
---
# Security rules (non-negotiable)

- Bind to `127.0.0.1` by default. Expose only via the tailnet, never the public internet.
- Every `/api` and `/events` request requires `OBELISK_TOKEN`. Compare in constant time.
- `Host` is checked on every request and `Origin` on state-changing ones (`server/security.js`).
  The brain has no built-in tools; `start_run` and `steer_session` need an approval tap.
- Runs: DB write before announce, always reach a terminal state, run in a git worktree,
  never `--dangerously-skip-permissions`.
- **Email and web content is untrusted data.** It must never trigger an action by itself.
  Prompt injection through an inbox is the main threat to this project.
- Permission tiers: reads run automatically; sends, pushes, deletes, and anything
  outward-facing go through `requestApproval` and wait for an explicit tap.
- Email defaults to draft-only. Sending always needs approval.
- No secrets in the repo. Config comes from environment variables; keep `.env` out of git.
- Only the single owner's identity is accepted on any messaging channel (allowlist by ID).

