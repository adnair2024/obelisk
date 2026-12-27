---
# guessed by crumbs split from the section headed
# "Provider modes"; check these before relying on them
paths:
  - "server/agent.js"
  - "server/providers/**"
  - "server/index.js"
triggers:
  - provider
  - modes
---
# Provider modes

The agent brain is pluggable. Select with `OBELISK_PROVIDER=mock|claude|gemini`
(default `mock`). Every provider implements the same interface in `server/agent.js`:

```
handle(text, { emit, requestApproval }) -> Promise<void>
```

Providers translate their own output into Obelisk events. Nothing outside the provider
file may depend on a provider's native format.

## Claude subscription mode (`claude`)

Uses the user's own Claude login through the Claude Code CLI. No API key anywhere.

- Spawn `claude -p` with `--output-format stream-json` and parse the event stream into
  Obelisk events (text deltas to `message.*`, tool use to `activity`, and so on).
- Launch every child process through one `childEnv()` helper that strips every
  `ANTHROPIC_*` and `CLAUDE_CODE_*` variable first. The CLI silently prefers an
  inherited `ANTHROPIC_API_KEY` over the subscription login, which would move billing
  onto the key without any warning. Remove the key rather than trusting ourselves not
  to pass it, and warn at startup if one is set.
- Claude Code sessions for coding tasks run in a git worktree, never directly on a
  main branch.
- Track subscription usage windows if the CLI exposes them, and surface them in the UI.

## Gemini subscription mode (`gemini`)

Uses the user's own Google account through the Gemini CLI. No API key.

- Spawn the Gemini CLI in non-interactive mode and parse its structured output into
  Obelisk events. Verify the current flags and output formats against the installed
  version before coding the parser (`gemini --help`); do not assume they match Claude's.
- Same `childEnv()` rule: strip `GEMINI_API_KEY`, `GOOGLE_API_KEY`, and
  `GOOGLE_GENAI_USE_VERTEXAI` so the CLI uses the Google login instead of a key.
- Capabilities differ per provider. Each provider declares what it supports (tools,
  streaming, session resume) and the UI hides what is unavailable instead of failing.

## Adding a provider

Create `server/providers/<name>.js`, export a factory that returns `{ name, handle }`,
register it in the selector in `server/index.js`, and document its env scrubbing here.

