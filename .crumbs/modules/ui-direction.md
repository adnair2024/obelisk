---
# guessed by crumbs split from the section headed
# "UI direction"; check these before relying on them
triggers:
  - direction
---
# UI direction

Modeled on a sci-fi "mass search" board: a dark canvas covered in floating, thin
amber-framed cards, scattered rather than gridded.

- **Look:** near-black ground (`#05070c`), muted amber edges (`--accent`) with corner brackets, small
  monospace labels, restrained glow (thin light, not neon), slight perspective tilt.
- **Card kinds:** stat (big number), bars, article, media, link, loading. Loading
  placeholders appear instantly and resolve in place as results land.
- **Behavior:** staggered entrance, drag to rearrange, click to expand a card into focus.
- **Layouts:** desktop is a multi-panel HUD (chat, activity feed, board). Phone stacks the
  same components in one column with large approval buttons. One component set, two layouts.
- **Theming:** all colors, sizes, and durations live in one tokens file. State color comes
  from a single `--tone` variable set by `tone-*` classes; do not add a second mechanism.

