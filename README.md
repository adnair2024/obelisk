# Obelisk

A personal AI assistant: one always-on core, many thin clients. The main client is a
HUD-style PWA (phone and desktop); a Discord/Telegram bot and a TUI come later. Runs on a
homelab box, reachable over the tailnet only.

## What it does

- **Chat + boards.** Streaming chat; the agent puts results on HUD boards of cards (stat, bars,
  article, media, link). Drag to rearrange (mouse or touch), tap to expand, ARRANGE to tidy.
- **Research.** "Research heat pumps in Europe" starts a background web-research job (its own
  `claude` process that can only search and read the web) and adds cards to the board on screen
  (or a new one, if you say so): overview, cited statistics, charts, quotes, YouTube videos and sources.
  "Find videos about ..." searches YouTube directly. Turn on REDDIT to add Reddit threads with their top
  comments, or search Reddit alone (needs a free Reddit API app; see "Reddit"). Or tap RESEARCH above
  the board. See "Research".
- **Cards by hand.** + CARD above the board adds a note, list, stat, link, timer, countdown, counter or
  system card to the board on screen, with no model involved.
- **Projects.** "show my projects" (optionally "... on the opensource board") puts a card per project on
  the board: your GitHub repos pinned on your profile (needs `OBELISK_GITHUB_TOKEN`; any token, no permissions)
  or, without a token, your 6 most recently pushed own repos. "show project bulwark" (or `owner/repo`) shows
  one. Each card has the description, stars, forks, open issues, licence, languages, last push and recent
  commits (merges skipped) from GitHub's public API; a repo also cloned under `OBELISK_PROJECTS_ROOT` adds its
  branch, uncommitted changes and ahead/behind. REFRESH re-reads it; the full view lists recent commits and
  topics. The brain has `project_info` (also "list" for every repo name), and + CARD > PROJECT suggests your
  repo names. Set `OBELISK_GITHUB_USER` to your username; `OBELISK_GITHUB=off` never asks GitHub. Without a token
  GitHub allows 60 lookups an hour, so answers are cached for 10 minutes. Remote URLs lose any embedded
  credentials, and repo text is untrusted and shown as plain text.
- **System status.** Say or type "system status" (also "pc stats", "what's my PC usage") and the core
  puts live cards for this PC's CPU, RAM, GPU, VRAM and disk on the board on screen: percentage, a bar,
  the last two minutes as a line, and details (threads and model, GB used of total, GPU name, temperature,
  power and fan). Or add any one with + CARD > SYSTEM, or ask the brain (`show_card` kind `sysmon`).
  Readings are taken every 2 s, only while a system card exists and a screen is open, and are never
  written to disk. GPU and VRAM need an NVIDIA card (`nvidia-smi`; `OBELISK_NVIDIA_SMI` for another path);
  without one those cards say so.
- **Editable cards.** To-do and shopping lists, notes and counters (optionally daily, with a 7-day
  history) that you and Obelisk both edit, at the same time, without losing either change.
- **Several boards**, each with its own accent colour; one is on screen on every display. Switch by
  tapping a tab or saying "kitchen board" / "next board". Drag a card onto a tab to move it.
- **Live cards.** Timers, stopwatches, countdowns and world clocks tick on every screen with
  buttons (pause, +1m, lap, reset). The core owns deadlines: a finished timer is logged and rings
  (chime, vibration, spoken if voice replies are on) on every open screen until dismissed.
- **Claude Code runs.** Launch coding tasks from the UI or by asking. Each run executes in its
  own git worktree and branch (never your main checkout), with a tool allowlist and no
  `--dangerously-skip-permissions`. Any other tool call (a Bash command outside the allowlist, a web
  fetch, a connector) shows up on the HUD as APPROVE/DENY instead of failing; it is denied if nobody
  answers within 15 minutes and withdrawn if the run ends. Auto-approve never covers these.
  Live log, diff view, cancel. Always ends in a terminal state.
- **Your connectors.** The Claude brain can use your claude.ai connectors (Gmail, Google Calendar,
  Google Drive, Microsoft 365, Claude Docs...). Reads (search mail, list events, read a file) go
  through; anything that sends, creates, changes, shares or deletes asks on the HUD every time,
  showing what it would do. Connector content is untrusted, so using one turns off auto-approve for
  that turn. The local model hands these requests to Claude. `OBELISK_CONNECTOR_APPROVAL=off` lets
  connector writes through without asking (each is logged in the activity feed). That trades away
  the guard against an email or document that tells the brain to send or delete something; runs
  still ask either way.
- **Sessions.** See every live Claude Code session on the machine (status, last message) and
  send a message into one.
- **Memory.** A folder of tiny Markdown files you can read and edit (see "Memory and token use").
- **Files on boards.** Drop text files (JSON, Markdown, CSV, YAML, code, logs; up to 1 MB each) on a
  board, or use FILE. Each becomes a card with a file icon, its type, size and a summary; tap it for the
  whole text and a download. Lines join a file to every card on the board made from it (solid: the card
  lists it in `uses`, which the brain sets) or that names it (dashed). The brain looks things up with
  `list_files`, `find_in_files` and `read_file` (one record by `key`, or a chunk). Records work for JSON
  (keys; array items by name/id), CSV/TSV (rows keyed by the first column, returned with column names;
  quoted fields handled) and Markdown (sections by heading). Contents are untrusted data, so reading one
  turns off auto-approve for that turn. Removing a file card deletes the file. With more than 10 files on
  the board on screen, file cards shrink to an icon and name (cheap to draw) until hovered or focused.
- **File analysis.** Questions that need many entries or several files ("best vampire build for 300
  points from these files") go to a Claude job: type `analyze: <question>`, pick FROM FILES under
  RESEARCH, or let the brain call `analyze_files`. A separate `claude -p` (Sonnet; `OBELISK_ANALYSIS_MODEL`)
  gets a fresh folder with copies of the board's files (all files if the board has none; each CSV also as
  `<name>.rows.jsonl`, one row per line with its column names, so a Grep hit is self-describing) and only Read,
  Grep and Glob: no shell, writes, web, MCP or your Claude settings, and anything outside its folder is
  refused (`--permission-mode dontAsk --permission-prompts none`). Its JSON answer becomes cards (stat,
  chart, bars, article, to-do; never links or images) linked to the files they came from. Closing the
  progress card cancels it.
- **ORB view.** Shows who is answering (LOCAL or CLAUDE and the model; the orb takes that colour), the
  hybrid mode, and any Claude jobs running in the background (research, analysis) with their model.
  The assistant can read them and write only small `ai-*.md` files of its own.
- **Usage.** The subscription's 5-hour and 7-day windows, from the CLI's own rate-limit events.
- **Voice + orb.** Hold a mic button to talk and let go to send (on phones, TALK in the tab bar), or tap,
  speak and pause. The answer to a spoken question is short and read out (up to three sentences; the full
  text stays in COMMS). A particle orb reacts to the state. See "Voice notes" for iPhone setup.
- **Installable and offline-capable shell** (service worker), state that survives restarts
  (SQLite), approvals for anything that acts on the world.

## Run

```
npm start          # core; mock agent unless .env sets OBELISK_PROVIDER=claude
npm run start:claude   # core with the real Claude brain on your login
npm run start:local    # core with a local model (Ollama etc.); see "Local models"
npm run start:hybrid   # local model first, Claude only when needed; see "Hybrid brain"
npm run dev        # same, with --watch
npm test           # unit + integration tests (use a fake `claude`, spend nothing)

```

On Windows, double-click a launcher in the repo root instead: `start-mock.cmd`, `start-claude.cmd`,
`start-local.cmd`, `start-hybrid.cmd`, or `start.cmd` (uses `OBELISK_PROVIDER` from `.env`, default mock).
They run `scripts/start.ps1`, which checks Node, saves a random `OBELISK_TOKEN` to `.env` on first run (so
the URL stays the same), warns if the mode's `claude` CLI or local model server is missing, starts the core
in that window and opens the HUD in your default browser. If the core is already running it just opens the
HUD. Close the window or press Ctrl+C to stop. Add `-NoBrowser` to only run the core.

If Tailscale is installed and connected, the launcher also runs `tailscale serve` (HTTPS, your tailnet
only) and prints a second link, `https://<this-pc>.<tailnet>.ts.net/#token=...`, for your phone, iPad or
other computers; it adds that name to the allowed hosts itself. The first time, Tailscale asks you to
allow Serve on your tailnet: the launcher prints that approval link, and the tailnet link works as soon as
you approve. `-NoTailnet` skips all of this. Treat the printed link like a password.

Requires Node 22.13+ (uses the built-in `node:sqlite`; zero npm dependencies). The server
prints a URL with the token in the hash. Set `OBELISK_TOKEN` to keep it stable.

| Env var | Default | Notes |
|---|---|---|
| `OBELISK_TOKEN` | random per run | required on every `/api` and `/events` request |
| `OBELISK_HOST` / `OBELISK_PORT` | `127.0.0.1` / `8787` | keep loopback; expose only via the tailnet |
| `OBELISK_ALLOWED_HOSTS` | none | extra `Host` values accepted, comma-separated (your tailnet name) |
| `OBELISK_PROVIDER` | `mock` | `mock`, `claude`, `local` or `hybrid` (or pass `--provider=local`, which works in every shell). `gemini` is not implemented yet |
| `OBELISK_LOCAL_URL` / `OBELISK_LOCAL_MODEL` | `http://127.0.0.1:11434/v1` / `qwen3:8b` | OpenAI-compatible server and model for the `local` provider |
| `OBELISK_LOCAL_TOOLS` | hybrid: a 10-tool subset | comma-separated tool names the local model may call |
| `OBELISK_LOCAL_API_KEY` / `OBELISK_LOCAL_TIMEOUT_MIN` | none / `10` | only if your server wants a key; per-request timeout |
| `OBELISK_CLAUDE_MODEL` | `haiku` | model for the everyday chat brain |
| `OBELISK_RESEARCH_MODEL` / `OBELISK_RESEARCH_TIMEOUT_MIN` | `sonnet` / `15` | model and time limit for research jobs |
| `OBELISK_YOUTUBE_API_KEY` | none | optional; YouTube Data API instead of reading the public results page |
| `OBELISK_GITHUB_USER` | none | your GitHub username: "my projects" are your repos |
| `OBELISK_GITHUB_TOKEN` | none | optional; pinned repos, private repos, 5000 lookups/h instead of 60 |
| `OBELISK_REDDIT_CLIENT_ID`, `OBELISK_REDDIT_CLIENT_SECRET` | none | a Reddit "script" app's id and secret; without them Reddit threads are off |
| `OBELISK_DATA_DIR` | `./data` | SQLite db, memory files, run worktrees (git-ignored) |
| `OBELISK_PROJECTS_ROOT` | parent of this repo | runs may start in git repos directly under it |
| `OBELISK_RUN_TOOLS` | Read, Glob, Grep, Edit, Write, a few read-only git/test Bash patterns | comma-separated allowlist for runs |
| `OBELISK_RUN_MODEL` / `OBELISK_RUN_TIMEOUT_MIN` | `sonnet` / `30` | default model and timeout for coding runs; a run can override the model (`haiku`/`sonnet`/`opus`) |
| `OBELISK_CLAUDE_CONFIG_DIRS` | `~/.claude` | extra config roots to scan for sessions (`:`-separated) |
| `OBELISK_CLAUDE_BIN` | `claude` | path to the CLI (tests point this at a fake) |

## Prerequisites and first run

- **Node 22.13+** (`package.json` `engines`). There is nothing to `npm install`: the project has no
  dependencies (it uses the built-in `node:sqlite`).
- **git**: Claude Code runs use `git worktree`, so projects must be git repositories.
- **The `claude` CLI, logged in**: needed for `OBELISK_PROVIDER=claude` and for coding runs. Run
  `claude` once in a terminal to log in. Not needed for the mock agent or the tests.

First run: `npm start`, then open the URL it prints (`http://127.0.0.1:8787/#token=...`). The page
reads the token from the hash, keeps it in `localStorage`, and removes it from the address bar; if
no token is stored (or it is rejected) it shows a token prompt. With `OBELISK_TOKEN` unset the token
is random per run, so the URL changes on every restart. `npm start`, `npm run dev` and
`npm run start:claude` load a `.env` in the repo root if one exists (`--env-file-if-exists`).

## Provider modes

Chosen with `OBELISK_PROVIDER` (default `mock`). Each provider declares its capabilities and
implements `handle(text, { emit, requestApproval, voice })`.

- **`mock`** (`server/agent.js`): placeholder demo data, no login or network. It makes real live
  cards ("timer 5m", "10 second timer", "stopwatch", "world clock", "countdown 2026-12-25"); "demo"
  shows a sample stat card; a message containing "send", "delete" or "push" triggers a placeholder
  approval so you can try the approve/deny flow.
- **`claude`** (`server/providers/claude.js`): one long-lived `claude -p` process on your Claude
  login, with no built-in tools. It acts only through the `obelisk` MCP tools: `show_card`,
  `remove_card`, `card_control`, `list_cards`, `board_control`, `research`, `youtube_search`, `memory_list`, `memory_read`, `memory_search`, `memory_remember`, `list_runs`,
  `get_run`, `list_projects`, `start_run` (needs approval; optional `model`), `list_sessions`,
  `steer_session` (needs approval) and `usage`, plus your connectors (see above). The process is
  started with the core, so connectors are connected before your first message. Model:
  `OBELISK_CLAUDE_MODEL` (default `haiku`).
- **`local`** (`server/providers/local.js`): any OpenAI-compatible chat server (Ollama, llama.cpp
  `llama-server`, LM Studio, vLLM). Same tool registry and the same approval gates as `claude`;
  streams text, strips `<think>` blocks, keeps a 24-message rolling history. Needs no login and no
  internet. Coding runs (`start_run`) still use the `claude` CLI, so they need that login even in
  this mode. See "Local models".
- **`hybrid`** (`server/providers/hybrid.js`): the local model answers; Claude is used only when
  needed. See "Hybrid brain".
- **`gemini`**: not implemented. Setting it exits with an error listing the available providers.

To add a provider: create `server/providers/<name>.js` exporting a factory that returns
`{ name, handle }`, and register it in the selector in `server/index.js`.

## Local models

Run `ollama serve`, pull a model, then `npm run start:local` (or `OBELISK_PROVIDER=local` in `.env`).
Point `OBELISK_LOCAL_URL` at another machine (e.g. a PC with a GPU) to use its model; the core warns
at startup when the server is not this machine, because your messages go there.

The brain needs **reliable tool calling** (14 tools), which is the thing small models are worst at.
Suggestions, by memory available to the model (GPU VRAM, or RAM for CPU-only, which is slow):

| Memory | Try | Notes |
|---|---|---|
| 4-6 GB (e.g. GTX 1650 Super, 4 GB) | `qwen3:4b`, `llama3.2:3b` | chat and simple lookups; expect misfired tool calls, so use `start:hybrid`. 7-8B models spill into system RAM and get slow |
| 8-12 GB | `qwen3:8b` (default), `llama3.1:8b` | the realistic floor for daily use |
| 16 GB | `gpt-oss:20b`, `qwen3:14b` | good tool use; best value tier |
| 24 GB+ | `qwen3:30b-a3b` (MoE, fast for its size), `mistral-small3.2` | noticeably more dependable |
| 48 GB+ | `llama3.3:70b`, `qwen3:32b` | closest to the `claude` brain |

These come from what I know of the Ollama library, not from testing on your hardware: check
`ollama list` and the library page for current names, and judge by whether `show_card` and memory
calls fire correctly. Tips: Ollama's default context window is small and silently truncates, so set
`OLLAMA_CONTEXT_LENGTH=8192` or more (the tool list alone is about 1.5k tokens); disable "thinking"
variants for voice (it only costs latency; the provider hides it anyway); keep the model on the
fastest machine you have, not on a 2012 laptop (use that as a head). A local model makes the
prompt-injection defence matter more, not less: approvals still gate `start_run` and `steer_session`.

## Hybrid brain, auto-approve and the orb

`npm run start:hybrid` runs the local model first and uses Claude only when needed:

- the local model has a tool `ask_claude` (and a 14-tool subset, so a small model isn't overwhelmed);
  it is told to use it for careful reasoning, long writing, code, or when it is failing;
- you can force it: start a message with `ask claude: ...`;
- if the local server is unreachable the message goes to Claude, with a visible notice in the activity feed;
- coding runs always use Claude Code (they are separate from the chat brain).

Control phrases, typed or spoken, are handled **by the core before any model sees them**
(`server/commands.js`); whole message only, so a long message that merely contains the words does nothing:

| Say | Effect |
|---|---|
| "turn on auto approve" / "... for 2 hours" | default 1 h, max 8 h; "turn off auto approve" stops it |
| "use claude" / "use local only" / "back to hybrid" | the brain mode (remembered across restarts) |
| "kitchen board" / "switch to the gym board" / "show me kitchen" / "next board" | puts that board on every screen; an unknown name goes to the model instead |

The HUD header shows the mode and an AUTO-APPROVE countdown; tap it to stop. There is no model tool for
auto-approve or the brain mode, so injected text cannot turn them on. (Boards also have a model tool,
`board_control`, so "make a gym board in teal" works by chat or voice; boards are display only.)

Auto-approve is deliberately narrow: only `start_run` (a coding run in its own worktree branch; nothing is
merged or pushed), at most 5 per enabling, expires on its own and on restart, never `steer_session`, and
**refused for the rest of any turn that has read anything external** (memory, run output, sessions, a run
list). Each use is logged in the activity feed as `AUTO-APPROVED`. Everything else still waits for a tap.

**Orb.** The orb's colour says who is answering: terracotta = Claude, teal = local model, slate = the
placeholder brain (`--orb-*` in `tokens.css`). A dimmed copy runs behind every view (not the ORB view
itself) and follows the same state: idle, listening, thinking, speaking.

## Live cards and boards

Live cards store absolute times (`ends_at`, `started_at`, `target`), so every screen ticks locally and
the core sends nothing per second. Clients correct for clock skew using the snapshot's `now`.

| Kind | Brain input (`show_card`) | Buttons / `card_control` actions |
|---|---|---|
| `timer` | `seconds` | pause, resume, reset, add (`seconds`, default 60), restart, dismiss |
| `stopwatch` | none | pause, resume, reset, lap (last 10 kept) |
| `countdown` | `at`: local `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM`, within 10 years | dismiss |
| `clock` | `zones: [{ label, tz }]` (IANA zones, validated; none = the viewer's time) | none |
| `todo` | `tasks: [text]` | add (`text`, one item per line), check, uncheck, toggle, edit (`item`, `text`), remove, clear_done |
| `note` | `text` | set, append, clear |
| `counter` | `count`, `goal`, `unit`, `daily` | increment / decrement (`value`, default 1), set, reset, goal (0 = none) |

Editable cards (`todo`, `note`, `counter`) change only through these small actions, from the card's
buttons or the brain's `card_control`, never by re-sending the whole card; so a check-off from the iPad
and an item added by voice never overwrite each other. A to-do `item` is its position (1-based), id, or
text (a unique partial match works). A daily counter rolls over at local midnight, keeping 7 days of
history as mini bars. While you type in a card field, updates from elsewhere redraw the card without
losing your text or cursor.

`server/live.js` checks deadlines every second. When a timer or countdown ends it marks the card done,
logs `TIMER DONE` in the activity feed and sends an `alert` event; screens chime every 3 s for up to a
minute or until someone dismisses it (DISMISS, or tap the ringing card). Anything that ended while the
core was off is marked done and logged at boot, without ringing. Tabs of other boards pulse while one of
their cards rings. Sound needs one tap or key press on the page first (browser autoplay rules).

Boards (`server/boards.js`) are `{ id, name, accent, mode }` (mode `ring` or `flat`) in the `kv` table; a card's `board` is a board id
and cards without one belong to `main`, which cannot be deleted. Deleting a board deletes its cards.
New cards land on the board on screen; you never have to say which board. Each message tells the model
which board is on screen, and the core enforces it: a board the model passes (to `show_card`, `research`,
`youtube_search` or `analyze_files`) only counts if your message names that board ("put it on my workout
board"; a named board that does not exist is created), and "new" only if you said new. A card id the model
re-uses comes to the board on screen instead of changing out of sight. Accents are presets (amber, gold, orange, red, rose, violet, blue, cyan, teal, green,
lime, ice) or `#rrggbb`; anything else is refused. The active board's accent becomes `--accent`. Tap the
active tab to rename, recolour (live preview) or delete it; `+` makes a new one.

## Research

The brain has no web access on purpose: it can start coding runs, so it must not also read arbitrary
pages that might contain instructions. Research is a separate job (`server/research.js`):

- a one-shot `claude -p` whose only tools are `WebSearch` and `WebFetch` (no Obelisk tools, no files, no
  shell), started in an empty folder, model `OBELISK_RESEARCH_MODEL` (default `sonnet`), at most 2 at once;
- depth `quick` (about 5 searches), `standard` (about 10, the default) or `deep` (12-20, cross-checked);
- it must cite a URL for every statistic, chart point and quote, use only YouTube links it actually saw,
  and finish with one JSON report;
- videos: the agent does not search video sites; it suggests up to 3 YouTube search phrases and the
  core searches YouTube itself (`server/youtube.js`), so every video id is real: 2 videos for `quick`,
  4 for `standard`, 6 for `deep`;
- the core validates every field (lengths, numbers, http(s) links only, real YouTube ids) and drops
  anything malformed, then lays the cards out in report order: overview, stats, charts, quotes, videos,
  sources;
- where: by default the board on screen, as a new block below what is already there (nothing is
  cleared or rearranged; the board scrolls to it). `board: "new"` makes a board named after the topic
  (cyan; reused and cleared if it exists); any other name targets that board (created if missing);
- progress ("Searching: ...", "Reading: ...") shows on a card and in the activity feed; closing that card
  cancels the job; a finished job posts a chat message.

Start it by asking ("research ...", "research ... on a new board"), from the RESEARCH button above the
board (topic, web research or videos only, depth, this board or a new one), with the brain's `research`
tool, or with `POST /api/research`.

**Videos only.** "Find me videos about ..." (brain tool `youtube_search`, the launcher's VIDEOS ONLY, or
`POST /api/videos`) searches YouTube from the core and adds up to 8 playable video cards in seconds, on
the same board rules. Without a key it reads YouTube's public results page; set `OBELISK_YOUTUBE_API_KEY`
to use the YouTube Data API instead (100 searches/day on the free quota). Only the search phrase goes to
YouTube. Titles are untrusted text, so `youtube_search` counts as reading external data.

**Reddit.** Turn on REDDIT in the research launcher (or say "include Reddit threads") and a research
report gets the most relevant Reddit threads on the topic, each with its subreddit, post text, comment and
point counts and its top comments. REDDIT mode (brain tool `reddit_search`, `POST /api/reddit`) searches
Reddit alone, in seconds. The core does the searching through Reddit's official API, not the research
agent: Reddit blocks anonymous clients and web search engines do not index it. Setup, once:
1. Signed in to Reddit, open https://www.reddit.com/prefs/apps and choose "create another app".
2. Pick **script**, give it any name, and use `http://localhost:8787` as the redirect URI (not used).
3. Put the id shown under the app name and the secret into `.env` as `OBELISK_REDDIT_CLIENT_ID` and
   `OBELISK_REDDIT_CLIENT_SECRET`, then restart the core. Until then the REDDIT controls and the
   `reddit_search` tool are hidden.
It signs in as the app (application-only, read-only), never as you. Only the search phrase goes to Reddit.
NSFW posts, removed comments, pinned mod notes and bots are left out. Thread text is untrusted, so
`reddit_search` counts as reading external data. Reddit may ask new apps to accept its API terms first.

The mock brain answers "research <topic>" with clearly marked sample data so the
layout can be tried without Claude. Research uses your subscription: `quick` is cheap, `deep` is not.

Card kinds it uses: `quote` (text, author, role), `video` (YouTube thumbnail on the board, inline
`youtube-nocookie.com` player when expanded; the CSP allows only that frame), `sources` (links),
`chart` (`bar` or `line`, one measure, values in text inks, the accent for marks, peak and latest
labelled, a tooltip on every mark, a data table when expanded) and `stat` with `source_url`.

## Memory and token use

Memory is **many tiny files with keyword names**, so the assistant reads only what it needs:

- Name files `<area>-<keyword>.md` (`people-alex.md`, `pref-coffee.md`, `proj-obelisk.md`) and put a
  short title on the first line; that title is what `memory_list` shows.
- The assistant recalls with `memory_search` (names and titles match first, then contents) or
  `memory_list` with a prefix, then `memory_read`s only the file it needs.
- It saves with `memory_remember { topic, text }`: one fact into `ai-<topic>.md`, at most 2 KB per
  file (it must start a new topic file when one is full). It cannot write or edit your files, so
  anything it saves is clearly marked and a poisoned "remember this" stays in `ai-*` files.
- The MEMORY tab hints when a file is large enough that splitting it would save tokens.

Other settings that keep usage down:

- The brain defaults to `haiku` (`OBELISK_CLAUDE_MODEL`); coding runs default to `sonnet`
  (`OBELISK_RUN_MODEL`) and can be started on `haiku` or `opus` per run (UI picker, API `model`,
  or the `start_run` tool).
- The brain has no built-in tools and only Obelisk's MCP server, about 4k tokens of fixed overhead
  per fresh process (measured) versus about 98k for a default Claude Code session.
- Every tool result is capped at 4,000 characters, and `get_run` returns the result summary plus
  only the last 15 log lines.

## Security model

- Binds to `127.0.0.1`. Every `/api` and `/events` request needs the token (constant-time compare,
  header only, never a URL).
- **Web boundary** (`server/security.js`): the `Host` header is checked on every request (blocks
  DNS rebinding) and `Origin` on every state-changing request. No CORS headers are sent. Serving
  over `tailscale serve` means adding your `*.ts.net` name to `OBELISK_ALLOWED_HOSTS`.
- **Billing:** every Claude child gets an environment with all `ANTHROPIC_*` and `CLAUDE_CODE_*`
  variables removed (`server/env.js`), so it can never silently use an API key. A startup note
  appears if such a variable is set.
- **The brain has no built-in tools** (`--tools ""`). Its only abilities are the `obelisk` MCP
  tools, which call the core over loopback with a per-process token. `start_run` and
  `steer_session` wait for your tap in the UI. Everything it reads (memory, run logs, session
  text, web or email) is treated as untrusted data.
- The UI renders agent content with `textContent` only, limits URLs to http(s), and sets a strict CSP.
- Runs are not isolated from your machine beyond the worktree and tool allowlist: the allowlist
  includes `npm test`, which executes the project's own test script. Everything else asks first.
- Permission prompts go to an `obelisk_permit` MCP tool (`--permission-prompt-tool`) that the model
  cannot see or call (`--disallowedTools`); `server/permit.js` decides: connector reads pass,
  everything else waits for you.

## Architecture

```
server/
  index.js        HTTP + SSE, auth, state, approvals, wiring
  api.js          REST routes (runs, sessions, memory, usage, message, approve)
  events.js       event schema + reducer + card validation (the core/client contract)
  store.js        SQLite: runs, run events, HUD state, steers, kv (write before announce)
  runs.js         Claude Code run executor (worktrees, terminal-state guarantee)
  permit.js       permission prompts from Claude Code children -> HUD approvals (runs, connectors)
  sessions.js     live session roster, transcript tail, steering over the inbox socket
  memory.js       Markdown memory folder
  live.js         live cards: validation, button actions, deadline sweep
  boards.js       boards: create/switch/rename/recolour/delete, accents
  usage.js        subscription window tracking
  tools.js, mcp.js  tool registry and the stdio MCP bridge used by the brain
  providers/claude.js  long-lived `claude -p` stream-json process
  agent.js        mock provider (placeholder data)
  stream.js, env.js, security.js
scripts/          obelisk-head.sh (Linux/macOS head: head / local modes)
web/              plain HTML/CSS/JS PWA: app.js, live.js, dash.js, voice.js, ptt.js, orb.js, sw.js, tokens.css
tests/            node:test suites and a fake `claude`
```

Events, not text: the server emits structured events; the DB is the source of truth and
clients reconcile against `/api/runs` rather than trusting the stream.

## HTTP API

All of these need `Authorization: Bearer <token>`, and every request must pass the `Host`/`Origin`
check. Static files from `web/` are served without the token.

| Route | Purpose |
|---|---|
| `GET /events` | SSE stream; the first event is a `snapshot` |
| `POST /api/message` `{ text, voice? }` | send input to the agent |
| `POST /api/approve` `{ id, approved }` | answer a pending approval |
| `GET /api/runs`, `POST /api/runs` `{ project, prompt, model? }` | list / start Claude Code runs |
| `GET /api/runs/:id[?after=seq]` | a run and its log |
| `POST /api/runs/:id/cancel`, `GET /api/runs/:id/diff` | cancel; diff of the run's worktree |
| `GET /api/projects` | git repos a run can start in |
| `GET /api/sessions`, `POST /api/sessions/:id/steer` `{ prompt }` | live sessions; message one |
| `GET /api/memory`, `GET/PUT/DELETE /api/memory/:name` | memory files |
| `DELETE /api/cards/:id` | remove a card |
| `POST /api/files?name=&board=` (body: the file) | upload a text file as a file card (max 1 MB) |
| `GET /api/files/:id` | `{ id, name, ftype, text }`: a file's contents, always inside JSON |
| `POST /api/analysis` `{ question, board? }` | answer a question from a board's files (Claude job) |
| `POST /api/cards/:id/action` `{ action, seconds? }` | live card buttons (pause, resume, reset, add, restart, lap, dismiss) |
| `POST /api/cards/:id/move` `{ board }` | move a card to another board |
| `POST /api/research` `{ topic, depth?, board?, reddit? }` | start a research job (`quick`, `standard`, `deep`); board: omit = on screen, `new`, or a name; reddit: true adds Reddit threads |
| `POST /api/videos` `{ query, count?, board? }` | YouTube search onto a board (1-8 videos) |
| `POST /api/reddit` `{ query, count?, board? }` | Reddit search onto a board (1-8 threads with top comments; needs the Reddit app) |
| `POST /api/cards` `{ kind, title, board?, ...fields }` | add a card by hand (note, todo, stat, link, article, quote, media, timer, stopwatch, countdown, counter, clock); fresh id, board on screen by default |
| `POST /api/boards` `{ name, accent? }` | create a board (and show it) |
| `PUT /api/boards/:id` `{ name?, accent? }`, `DELETE /api/boards/:id` | rename / recolour; delete with its cards |
| `POST /api/boards/:id/activate` | put a board on every screen |
| `GET /api/usage` | subscription windows |

Event types (`server/events.js`): `snapshot` (with the core's `now`), `status`, `message.start|delta|end`,
`activity`, `card`, `card.remove`, `alert`, `arrange`, `boards`, `approval.request`, `approval.resolved`, `run`,
`run.event`, `usage`, `control`.
`/internal/tools` and `/internal/tool` exist only for the MCP bridge and use a separate
per-process token.

## Front end (`web/`)

Plain HTML/CSS/JS, no build step. Files: `index.html`, `tokens.css` (every color, size and
duration), `styles.css`, `dash.css`, `app.js` (stream, chat, boards, approvals), `live.js` (live and
editable cards, ticking, chime), `chart.js` (research charts), `api.js` (token and requests), `dash.js` (runs, sessions, memory, usage),
`voice.js` (mic, spoken replies), `ptt.js` (push-to-talk logic, unit-tested), `orb.js`, `sw.js`,
`manifest.webmanifest`, `icon.svg`.

- Views (header tabs): BOARD, RUNS, SESSIONS, MEMORY, USAGE, ORB; on desktop COMMS and ACTIVITY are
  always visible beside the centre view.
- Phones (760 px wide or less): the header is one slim row and the views move to a bottom bar
  (BOARD, COMMS, TALK, RUNS, MORE; MORE holds ACTIVITY, SESSIONS, MEMORY, USAGE, ORB). Hold TALK to speak
  from any view; a strip above the bar shows what it heard, then THINKING and SPEAKING (tap it to stop). The board is one
  scrolling column of full-width cards, with no 3D ring, tilt or free positions: a finger that moves
  scrolls, a tap expands a card, and a card held still for a moment lifts so you can move it up or down
  or drop it on another board's tab. The order is saved per board and device (`obelisk.stack` in
  `localStorage`); new cards go on top, and cards that arrive together keep their order. RESEARCH,
  + CARD, FILE and NEW BOARD sit under one + ADD button.
- Board: cards land near the centre of what is on screen with a slight tilt; drag to rearrange with
  mouse or touch (positions persist per card in `localStorage`: across as a share of the width, down in
  pixels, so a full board scrolls instead of piling up; dragging near an edge scrolls), tap to expand
  (CLOSE or Esc to close), ARRANGE to tidy into centred columns. A device with no saved layout starts
  arranged. A loading card resolves in place.
- 3D ring (per board, the default): cards sit on a ring around the orb. Drag empty board space sideways
  (or swipe a trackpad sideways, Shift+wheel, or the arrow keys) to spin, with momentum; the background
  orb turns with it. Front cards are full size; side cards shrink and turn; cards on the far side sit dim
  and blurred behind the orb and cannot be tapped until spun round. Tap a side card to bring it to the
  front. New cards (and new research results) appear in the arc you are facing; ARRANGE spreads the
  cards in columns around the ring, starting in front. Dragging a card near the left or right edge
  turns the ring under it. Vertical scrolling works as on a flat board. Each card keeps an angle and a
  height; the view angle is saved per board and device. Switch a board between 3D RING and FLAT in its
  edit menu (tap the active tab), or ask Obelisk (`board_control` action `mode`). Research boards made
  with "new board" start flat, since they hold many cards.
- Resize: drag a card's bottom-right grip. Sideways sets the width; down/up sets a height (only once you
  really move vertically, so a sideways drag keeps the height following the content). Timer dials, stat
  numbers, counters and clocks grow with the width (CSS container units, never below the default);
  lists, notes, sources and articles show more when taller, and scroll inside when shorter than their
  content (on touch, drag such a card by its title bar). Double-click or double-tap the grip to reset.
  Sizes are saved per device with the positions; press ARRANGE after resizing to re-tidy.
- Sidebars: tap `// COMMS` or `// ACTIVITY` to fold it to a rail (a dot shows unread items); with COMMS
  folded the composer sits under the board. Remembered per device; screens under 1200 px start with
  ACTIVITY folded. Phones use tabs instead.
- Touch: on coarse pointers, buttons, tabs and the card close button get larger targets; hover glows
  only apply where hover exists; long-press callouts and double-tap zoom are off on cards and buttons.
- State colour comes only from `--tone`, set by the `tone-*` classes.
- Service worker: precaches the shell, serves static files network-first with a 2.5 s timeout and
  cache fallback; never intercepts `/api` or `/events`.

## Data on disk

Under `OBELISK_DATA_DIR` (default `./data`, git-ignored): `obelisk.db` (SQLite, with `-wal`/`-shm`
files), `memory/` (Markdown), `files/` (uploaded files, one per file card, named by card id), `analysis/` (a job's copies, deleted when it ends), `worktrees/` (one per run, named `<project>-<run id prefix>` on
branch `obelisk/run-<run id prefix>`) and `brain/` (the Claude brain's working directory). Worktrees
are kept for review; remove one with `git -C <project> worktree remove <path>`. The head script keeps
its own files in `~/.config/obelisk-head/`.

## Testing

`npm test` runs `node --test tests/`:

- `tests/unit.test.js`: environment scrub, stream parsing, SQLite store, Host/Origin gate, memory,
  card validation, event reducer, session roster and steering (against a fake socket).
- `tests/integration.test.js`: the local provider against a fake OpenAI-style server, the run executor against throwaway git repos (success, stall,
  failure, timeout, cancel, concurrency) and a full server end to end with the Claude provider
  through the MCP bridge, including approvals, persistence across a restart, and the web boundary.
- `tests/fixtures/fake-claude.js` stands in for the CLI (selected with `OBELISK_CLAUDE_BIN`), so
  the suite spends no subscription usage and needs no login.

## The head (`scripts/obelisk-head.sh`)

Turns a spare machine into a dedicated Obelisk screen. Written for a 2012 MacBook Pro running
Ubuntu (also works on macOS).

```
scripts/obelisk-head.sh setup     # pick a mode, enter URL/token
scripts/obelisk-head.sh start     # open the HUD in its own full-screen browser window
scripts/obelisk-head.sh install   # start at login; `uninstall` removes it
scripts/obelisk-head.sh mode local|head, status, stop
```

- **head mode:** the machine is only a screen for your homelab core (`https://<box>.<tailnet>.ts.net`).
  Needs a browser and nothing else. Add the URL's host to `OBELISK_ALLOWED_HOSTS` on the core.
- **local mode:** the machine runs the core and the brain itself. Clone this repo on it; needs
  Node 22.13+ (`node -v`) and a logged-in `claude` CLI, or the `mock` provider. It opens
  `http://127.0.0.1:8787`, which is a secure context, so the service worker, install and speech
  work without any HTTPS setup.

On Linux, `install` writes an XDG autostart entry for the window and, in local mode, a systemd
user service (`obelisk-core`) that restarts the core on failure. The token is kept in a 0600 file
under `~/.config/obelisk-head/` (macOS: Keychain). Browser preference: Chrome, Chromium, Brave,
Edge, then Zen/Firefox in `--kiosk` mode (Firefox-family browsers have no app-window mode). Pick a
browser in `setup`, e.g. `zen-browser` or `flatpak run app.zen_browser.zen`. Notes for Ubuntu:

- Speech recognition needs Google Chrome (deb) or Edge. Snap Chromium and Firefox-family browsers
  (Zen included) lack it; typing and spoken replies still work.
- `--kiosk` is the standard Firefox flag; it has not been confirmed on Zen specifically.
- A snap-packaged browser can't use the script's separate profile folder, so the script falls back
  to the browser's default profile there.
- The script was tested on Linux (real core start/stop, generated autostart entry and a
  `systemd-analyze`-verified unit, browser launch in dry-run). It has not been run on the 2012
  MacBook itself or on macOS.

## Windows

The core is plain Node and runs on Windows (`npm start`, `npm run start:local`; the scripts avoid
`VAR=x` syntax that cmd and PowerShell reject). `scripts/obelisk-head.ps1` is the Windows twin of
the head script: `setup`, `start [head|local]`, `stop`, `mode`, `status`, `install` (a scheduled
task at logon), `uninstall`.

```
powershell -ExecutionPolicy Bypass -File scripts\obelisk-head.ps1 setup
powershell -ExecutionPolicy Bypass -File scripts\obelisk-head.ps1 start
```

- Tokens are stored encrypted with Windows DPAPI (readable only by your Windows user).
- It prefers Edge (preinstalled), then Chrome, Brave, Firefox, Zen. Edge/Chrome open as an app window.
- Install the **native** `claude.exe` (not the npm `.cmd` shim): Node cannot spawn a `.cmd` safely.
  If `claude` is elsewhere, set `OBELISK_CLAUDE_BIN` to the full path.
- Claude Code sessions in the roster and steering rely on a per-session socket; on Windows Claude Code
  uses a named pipe (`\\.\pipe\LOCAL\cc-msg-<id>`), which steering accepts and passes to `net.connect`.
  Steering into a live Windows session has not been tried yet.
- `npm test` passes on Windows: the `.js` fake `claude` is run through node, and the sessions test uses a
  named pipe there.
- Fixed on Windows: `/` returned 404 (path normalisation turned it into `\`); the HUD now loads at the
  printed URL.
- Tested on a Windows 10 PC (GTX 1650 Super) on 2026-11-29: all tests, hybrid mode, the step 7 checks below
  (over the API) and `obelisk-head.ps1` `start`/`install`/`status` in local mode. Head mode was not tried.

### Windows PC setup checklist (written so Claude Code can run it)

Goal: this PC runs the core, Ollama and the browser, in **hybrid** mode (local model first, Claude only when needed).
Steps marked **YOU** must be done by the person at the keyboard; do not automate them or ask for secrets in chat.

1. **Prerequisites.** `winget install OpenJS.NodeJS` (must be Node 22.13 or newer: check `node -v`),
   `winget install Git.Git` and, if `ollama --version` fails, `winget install Ollama.Ollama`. Open a new terminal
   afterwards so PATH updates. If `winget` is not found, it is at `%LOCALAPPDATA%\Microsoft\WindowsApps\winget.exe`.
2. **Ollama.** `setx OLLAMA_CONTEXT_LENGTH 8192`, then **YOU** quit Ollama from the tray and start it again
   (the setting only applies to a fresh process; start it from the Start menu, because the tray app launched from
   an automated shell failed to start its server). Then `ollama pull qwen3:1.7b`. On a 4 GB card (GTX 1650 Super)
   `qwen3:4b` ran 35-45% on the CPU and took minutes per tool call; `qwen3:1.7b` fits on the GPU and placed a
   card in about 5 s once loaded. Check: `ollama ps` shows `100% GPU` after a request, and
   `curl http://127.0.0.1:11434/v1/models` answers.
3. **Claude CLI (needed for escalation and coding runs).** Install the native build:
   `irm https://claude.ai/install.ps1 | iex`. It must resolve to a `.exe`, not an npm `.cmd` shim
   (`Get-Command claude` should show `claude.exe`; otherwise set `OBELISK_CLAUDE_BIN` to its full path).
   The installer puts it in `%USERPROFILE%\.local\bin` and may not add that folder to PATH; if so, add it to the user PATH.
   **YOU** run `claude` once and log in with your subscription. Confirm with `claude auth status`.
   Make sure no `ANTHROPIC_API_KEY` is meant to be used: the core strips it from children anyway.
4. **Get the code.** `git clone <repo url>` then `cd obelisk` and `npm test`. All tests should pass
   (they use a fake `claude` and spend nothing). Report any failure instead of weakening a test.
5. **Config.** Create `.env` in the repo root (it is git-ignored). **YOU** choose the token; do not paste it into chat:
   ```
   OBELISK_TOKEN=<long random string>
   OBELISK_LOCAL_MODEL=qwen3:1.7b
   OBELISK_PROJECTS_ROOT=C:\Users\<you>\code
   ```
   `OBELISK_PROJECTS_ROOT` is the folder whose git repos coding runs may use. Leave `OBELISK_HOST` alone (loopback).
6. **Run.** `npm run start:hybrid`. The console prints `model: qwen3:1.7b @ http://127.0.0.1:11434/v1` and a URL with
   `#token=`. Open it in **Edge**.
7. **Verify** (report each result): the header shows `LOCAL + CLAUDE`; "put a stat card called test with value 5 on
   the board" works (local model, teal orb); `ask claude: say hi` switches the orb to terracotta; say or type
   "turn on auto approve" and a countdown appears in the header, then "turn off auto approve"; the mic works in
   Edge (ORB tab). Without a browser, the chat checks can be run over the API (`POST /api/message`, watch `/events`).
8. **Optional, start at login.** `powershell -ExecutionPolicy Bypass -File scripts\obelisk-head.ps1 setup`
   (local mode, provider `hybrid`, URL blank, model `qwen3:1.7b`), then `... install`. Check with `... status`.
   `OBELISK_DRY_RUN=1` prints what `install` would do without doing it. `setup` prompts with `Read-Host`; when no one
   can answer, write `%APPDATA%\obelisk-head\config.json` with the same keys instead. The script's core uses its own
   token (DPAPI, in that folder) and data folder, not `.env`, so stop any `npm run start:*` core on the port first.

Do not: use `--dangerously-skip-permissions`, put `OBELISK_HOST=0.0.0.0` anywhere, commit `.env`, or expose the port beyond this PC.
To reach it from a phone later, use `tailscale serve` (see "HTTPS, install, offline").

## HTTPS, install, offline

Install and the service worker need a secure context (`localhost` or HTTPS). Plain
`http://<tailnet-ip>` works as a website but won't register the worker. Use `tailscale serve`
in front of the loopback core and add the `*.ts.net` name to `OBELISK_ALLOWED_HOSTS` (the Windows
launcher does both for you).

## Voice notes

Speech recognition is the browser's. In Chromium it streams audio to the browser vendor's
speech service, and Brave disables it (typing and spoken replies still work). Not needed for
anything else. Needs a secure context off localhost.

On Windows use **Edge** (Chrome also works): both have working recognition, and Edge adds neural
"Natural" voices for spoken replies, which the UI picks automatically. Firefox/Zen have no
recognition; Brave blocks it. If you want mic input that never leaves your machine, the next step is a
local speech-to-text server (e.g. whisper.cpp) behind the core; that is not built.

**Push to talk.** Hold MIC (COMMS), HOLD TO TALK (ORB) or TALK (phone tab bar): it listens while you hold
and sends when you let go. A quick tap starts listening instead, and a pause of about 1.6 s or a second tap
sends. Pressing while it speaks cuts it off and listens. Keyboard: Enter or Space on a mic button toggles.
A reply to speech is asked to be one or two sentences, and at most three are read out.

**iPhone (Safari).** Recognition is Apple's dictation, so it needs Dictation on (Settings > General >
Keyboard > Enable Dictation) and the microphone allowed for the site (in Safari: aA > Website Settings >
Microphone). The page is reached over `https://<pc>.<tailnet>.ts.net`, which is a secure context. iOS-specific
handling: the orb's mic level is synthetic (a second mic capture breaks Safari's recognition and can push
replies to the quiet earpiece), speech output is unlocked on your first press (iOS only speaks after a
tap), a recognition that iOS ends while you are still holding is restarted and joined, and repeated text
in iOS results is folded. Better voices: download an Enhanced or Premium voice in Settings >
Accessibility > Spoken Content > Voices; the UI picks one when present. If the home-screen app says
speech recognition isn't available, open the same link in Safari itself.

## Known limits

- Steering writes one JSON line to a session's inbox socket, following the format used by the
  reference project. It is unit-tested against a fake socket, **not** verified against a live
  session, and "sent" does not confirm the session accepted it. It carries peer authority and
  cannot answer permission prompts.
- Runs are not merged or pushed by Obelisk; review the branch and merge it yourself.
- The active board is shared by every screen; there is no per-screen board yet.
- Pending approvals do not survive a restart (the waiting turn is gone); interrupted runs are
  marked failed on boot.
- `gemini` provider, email triage, push notifications and the Discord/Telegram bot are not built.
- Idle `claude` brain process starts lazily and its context resets when the server restarts
  (chat history is kept in the UI, not replayed to the model).

## License

No license has been chosen yet: the repository has no `LICENSE` file and `package.json` has no
`license` field. Until one is added, all rights are reserved by default.

## Progress log

- 2026-11-29: repo initialised; core, HUD, service worker.
- 2026-11-29: persistence (SQLite), Host/Origin gate, runs pipeline, sessions watch/steer,
  memory, usage windows, MCP tool bridge, Claude provider, orb + voice. 15 automated tests;
  checked with a real `claude` smoke test and headless-browser screenshots.
- 2026-11-29: `local` provider (OpenAI-compatible: Ollama, llama.cpp, LM Studio), Windows host support
  (`obelisk-head.ps1`, cross-shell npm scripts, case-insensitive env scrub, separator-safe static path
  check), better voice selection and hints. 18 tests; the PowerShell script is untested.
- 2026-11-29: `hybrid` provider (local first, Claude on demand), core-handled control phrases with
  scoped, tainted-turn-aware auto-approve, per-model orb colours and an ambient background orb.
  20 tests; headless screenshot checked.
- 2026-11-29: first run on a Windows PC. Fixes: run the `.js` test fake through node (spawn EFTYPE), accept
  Windows named pipes for steering, project names from Windows paths, the `obelisk-head.ps1` secret read
  (trailing newline) and dry-run output (token redacted). Checklist updated (Ollama install, Claude PATH,
  `qwen3:1.7b` for 4 GB cards).
- 2026-11-30: live cards (timer, stopwatch, countdown, clock) with core-owned deadlines and alerts;
  several boards with accents, switchable by tap, chat or voice; touch-friendly board (drag, tap targets,
  ARRANGE), foldable sidebars, cleaner stat cards; phone board fix; Windows `/` fix. Checked in headless
  Edge with emulated touch (drag, drop on a board tab, tap to open).
- 2026-11-30: editable cards (to-do lists, notes, daily counters) shared by user and brain; research jobs
  (web-only `claude`, validated report, research board with stats, charts, quotes, videos, sources;
  checked with a real quick run); scrolling boards, column ARRANGE; Windows launchers per brain with
  Tailscale links; fixed a touch bug where the expanded card closed as it opened.
- 2026-12-12: phone layout: the board is one scrolling column on phones (hold a card to move it), a
  bottom tab bar with MORE, and one + ADD menu on the board. Not yet checked on a real iPhone.
- 2026-12-17: phone typing and reading: the message box shows on COMMS only and stays above the iOS
  keyboard (the tab bar hides while typing), 15px text and 16px fields so iOS doesn't zoom, and no
  background orb or card glow on phones. Not yet checked on a real iPhone.
- 2026-12-22: push-to-talk: hold to talk and let go to send on every mic button and a new TALK button in
  the phone tab bar, with a live strip of what it heard; tap-and-pause still works. iPhone Safari fixes
  (no second mic capture, speech unlocked on the first press, restarts when iOS ends a hold early,
  repeated results folded, clearer Dictation and microphone hints, Enhanced/Premium voices). Spoken
  answers capped at three sentences and decided when the reply starts. Logic in `web/ptt.js` with 13 unit
  tests; wiring checked in jsdom with a fake recognizer. Not yet checked on a real iPhone.
