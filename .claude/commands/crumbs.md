---
description: Show which crumbs loaded this session and the tokens they cost
allowed-tools: Bash(crumbs stats:*)
disable-model-invocation: true
---
<!-- installed by crumbs init; safe to edit or delete -->

!`crumbs stats --session "${CLAUDE_SESSION_ID}"`

Show the crumbs stats above to the user exactly as printed, inside a code
block, with no commentary.
