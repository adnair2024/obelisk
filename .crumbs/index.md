# Obelisk

A personal AI assistant: one always-on core, many thin clients. The main client is a
HUD-style PWA (phone and desktop equally); a Discord/Telegram bot and a TUI come later.
Runs on the homelab box, reachable over the tailnet only.

## Conventions

- Node 22.13+ (built-in `node:sqlite`), ES modules, no build step for the core. Prefer zero dependencies; justify any
  new one.
- Front end is plain HTML/CSS/JS until a framework earns its place.
- All demo or mock data must be clearly labeled as placeholder.
- Keep the core small and boring; put cleverness in the UI.

## Commands

```
npm start        # run the core (mock agent by default)
npm run dev      # run with --watch
npm test         # unit + integration tests (fake claude, no usage spent)
```

The server prints a URL with the access token in the hash on startup.

## Modules

- status: Status
- architecture: Architecture
- provider-modes: Provider modes
- security-rules-non-negotiable: Security rules (non-negotiable)
- ui-direction: UI direction
- roadmap: Roadmap
