# ADR 0013: Calm dashboard UI, light mode, and a kept shared time

**Status:** Accepted, implemented (2026-11-27). Supersedes the sidebar and tile
styling parts of ADR 0010 and the "store audio as off" rule of ADR 0011. The
export-mode and clip-list parts are superseded by ADR 0018; the two-tab tile
layout is superseded by ADR 0026.

## Context

The previous UI used many text sizes (10–16 px), a tools sidebar that was open
by default, a status dot plus several glass chips per tile, and a dark theme
only. Users had to read a lot before acting. A review also found behavior that
broke the shared wall clock of ADR 0006: changing the layout or zooming a tile
resumed paused tiles, the arrow key skipped "forward" in live view by
reconnecting every stream, and the typed jump time moved only the active tile.

## Decision

UI, in the style of a car dashboard:

- **One text size** (`--fs: 15px`) everywhere, the timeline canvas included.
  Hierarchy comes from weight and color only. The single exception is the step
  number drawn inside the skip icons.
- **Few, self-explanatory controls.** A centered transport (5 s/30 s back,
  play/pause, 30 s forward), "Save image" on the left, a red "Live" button on
  the right that only appears when it can do something. The timeline toolbar
  keeps day navigation, zoom, a two-color legend and "Export"; the "whole day"
  button was removed (the date picker and "Today" cover it).
- **Secondary information is out of the way.** Ping, bandwidth, storage, device
  name, language, appearance, and help live in a settings sheet that is
  **closed by default**. The topbar keeps the recording status chip.
- **Tiles** carry one small tab on the lower left edge, outside the picture, so it never
  covers the camera's own text overlay: a state dot (green live, red live while
  the camera records that channel, blue playback, yellow connecting/seeking,
  gray paused/no picture), the channel name and the current time. The active
  tile's tab is blue. The time reads "Today"/"Yesterday" instead of a date when
  it applies. The recording state is not repeated in the top bar. There is no text badge on the picture (it stays for screen
  readers). A tile held without footage shows no timestamp.
  Snapshot, audio and the tile menu sit in a second tab on the lower right
  edge, styled like the name tab and always visible.
- **The timeline folds itself:** one slim merged strip while every tile is live,
  the full lanes with toolbar in the archive (playback, pause, seek) and while
  exporting. A click into the strip enters the archive.
  Its background turns a quiet dark blue towards the local night (02:00) and a
  soft yellow towards the day (14:00), neutral around 08:00 and 20:00; day lines are kept but never drawn on the rounded border.
- **Device details** in the settings: model, serial, firmware, host name, IPv4
  and IPv6 (network API, else Network parameters, else the browser's address).
  The connection shows ping and incoming bandwidth as two small graphs over the
  last three minutes; which IP version the browser uses is not visible to a page
  for a host name, so it is not shown. Hop counts are not available to a
  web page (no traceroute, no TTL), so they are not shown. Empty slots are a themed placeholder with
  "Choose channel". Overlays on video stay dark in both themes.
- **Transport:** play/pause sits between two equal halves, so it is always
  exactly centered under the tiles. A Live | Archive switch (styled like the
  layout switch) replaces the live button; Archive from live plays from one
  minute ago. Keys: J/K/L back/pause/forward (Shift: 30 s), arrows as J/L.
- **Snapshots** come from a camera icon in each tile, for exactly that tile.
- **Playhead:** it can be dragged; only the marker moves while dragging and the
  seek happens once on release (near now this is live again). The live strip
  always shows today and cannot be panned or zoomed; the app opens on today.
- **Export is a mode.** Outside it, dragging the timeline only pans; no range
  can be drawn. "Export" opens a yellow frame from one minute before to one
  minute after the playhead (never past now) and zooms the view to ±5 min; the
  frame edges resize it, its body moves it, a click outside only seeks. The same
  yellow button then reads "Export selection" and starts the export. Channels
  are chosen with checkboxes beside the lanes (multi-channel only). More than
  one hour of footage (duration × channels) shows a warning in the export bar.
  × or Esc leaves the mode. Events are orange so they never look like the frame.
  No "jumping to …" toast: the moving playhead already shows it. The legend
  calls blue "Continuous".
- **Light mode.** Appearance is Auto (follows the OS), Light, or Dark, stored as
  `minivms.theme`. An inline script in `<head>` applies it before the first
  paint. Both palettes define the same tokens; the timeline canvas re-reads its
  colors (`--tl-*`, `--continuous`, …) after every theme change.

Behavior:

- Layout changes and tile zoom keep the **shared time state**: all live stays
  live, all paused stays paused at the same instant, otherwise playback resumes
  at the shared time. Selecting the current layout again does nothing.
- A seek in a multi-view moves the shared clock to the **earliest footage of any
  visible tile**. Tiles without footage at that instant hold with "No recording"
  and start by themselves when the clock reaches their next recording. A tile
  whose recording ends waits the same way instead of jumping ahead alone.
  Pause, resume and the skip buttons act on this shared clock.
- Skipping forward never touches a tile that is live.
- Ambiguous source choices belong to their tile; the card shows the active
  tile's list.
- Audio fallback: only an RTSP rejection disables audio, for the tile and the
  current session only. The saved preference is kept. Playback requests audio
  only for recordings that report an audio track.
- Further export parts are listed as visible links in the export bar.

## Consequences

- Tests guard the single font size, both theme palettes, the pre-paint theme
  script, and each behavior fix above.
- `LANE_TOP`/`LANE_HEIGHT` in `app.js` and `.tl-label` heights in `style.css`
  must stay in sync.
- On phones the 30 s back button is hidden; `Shift`+`←` and the timeline remain.
