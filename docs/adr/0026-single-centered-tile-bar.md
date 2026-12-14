# 0026 – One centered tab under each tile

- Status: accepted
- Date: 2026-12-14

## Context

ADR 0013 split a tile's chrome into two tabs: the channel name, state dot and time
on the lower left edge, and snapshot, audio, PTZ and the tile menu on the lower
right edge. Both sit outside the picture so they never cover the camera's own
text overlay. With a wide picture the two tabs drift far apart, and the tile
reads as two unrelated corners even though they belong to the same channel. A
narrow tile, by contrast, forces the name to ellipsize early to keep 144 px free
for the tools.

## Decision

- Each tile carries **one tab**, centered horizontally below the picture and
  outside it: `div.tile-bar` holds `div.tile-label` (state dot, channel name,
  time) on the left and `div.tile-tools` (snapshot, audio, PTZ, tile menu) on the
  right, separated by a small gap.
- The bar keeps the previous geometry: it is a normal flex item after the video
  (`order: 1`), so its 28 px (`--tab`) are the space the picture sizing already
  reserves; the picture stays centered in its cell and the tab hangs below its
  lower edge.
- The bar shrinks to its content and is capped at the picture width minus 24 px
  (on phones: the tile width minus 16 px). When the cap applies, the channel
  name ellipsizes; the state dot, time and tools never shrink.
- The active tile colors the whole bar (accent background), not two separate
  tabs. Empty tiles keep the bar's space but hide it.

## Consequences

- The DOM gets one wrapper per tile; selectors change from `.video-wrap >
  .tile-label`/`.tile-tools` to `.video-wrap > .tile-bar` plus its children.
- The bar is the positioned host for the tile menu and the PTZ card, so both keep
  opening 8 px above the picture's lower edge, right-aligned to the tab.
- The name shares its width with the tools instead of always leaving 144 px
  free, so it ellipsizes later on narrow tiles.
- The test that guards "tab outside the picture" now checks the centered bar
  and that it contains both label and tools.

## Alternatives considered

- **Keep two tabs in the corners** – the state they describe belongs together;
  on wide tiles the edges look disconnected.
- **Overlay the bar on the picture** – would cover the camera's own text overlay,
  which ADR 0013 deliberately avoids.
- **A single bar aligned to the left edge** – reads as belonging to the left
  corner only and leaves the tools far from the name on wide tiles.
