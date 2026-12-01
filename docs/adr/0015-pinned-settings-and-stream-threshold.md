# ADR 0015: Pinned settings, stream threshold and hatched future

**Status:** Implemented

## Context

The settings sheet covered the right part of the page, so the connection graphs
could not be watched next to the picture. In the multi view every tile used the
smallest stream profile, which made two side-by-side cameras needlessly blurry.
The future part of the timeline was only slightly darker and easy to miss.

## Decision

- The settings sheet has a pin button (desktop only). Pinned and open, the body
  gets right padding of the sheet's width, the page shrinks and nothing is
  covered; the timeline canvas is resized. The pin state is stored.
- An open tile menu closes on any press outside of it.
- The automatic stream profile counts the visible tiles with a channel: up to
  two streams take the largest resolvable profile, three or more the smallest.
  When a channel is added or removed and the result changes, live tiles on the
  automatic profile restart. This replaces the single/multi view rule of ADR 0006.
- Active audio is shown in yellow (`--export`), apart from the blue selection.
- The future on the timeline is hatched (`--tl-hatch`) on top of `--tl-future`.
- Each picture takes its stream's aspect ratio (`--ar` from `videoWidth`/
  `videoHeight`, 16:9 until known) and is fitted into its grid cell with
  container query units; label, tools and overlays follow the picture's edges.
- An optional stream info overlay (settings, off by default, stored) shows per
  tile: resolution and measured frame rate, codec with H.264 profile/level from
  the SDP and bitrate, the stream profile in use (or "recording"), and the audio
  format. A tap after the RTSP session now runs on every stream to read the SDP.
- The overlay option is called "Diagnostics" and puts every value on its own
  line. With it on, the settings sheet shows a small schematic: the camera with
  temperature, CPU, RAM and load, a downward animated link to the browser with
  ping and incoming bitrate, and a second downward link that passes the browser
  and fades into nothing for the camera's whole outgoing traffic. Both links stay
  green; their dash speed follows the 60 s moving average and rises linearly up to
  100 Mbit/s (capped above that, paused without traffic). The SD card status moves
  from its own setting into the camera card.
  Serial number, firmware, clock offset and IP addresses in the device section are
  only rendered with diagnostics on; model and host name stay.
  No VAPIX API reports CPU or memory, so the app's own process (`app/microvms`)
  reads `/proc/stat`, `/proc/meminfo`, `/proc/loadavg`, the first thermal zone
  and `/proc/net/dev` every 3 s and writes `/tmp/microvms/stats.json` (RAM, no
  flash wear). `html/stats.json` is a symlink to it. The page polls it every 3 s
  while diagnostics are on; a missing or stale file (older than 15 s) shows a
  short note instead. Whether the camera's web server follows the symlink into
  /tmp still has to be confirmed on a device.
- (0.5.7) One shared clock in the left of the transport bar; a tile shows its
  own time only when it differs from it by more than 1.5 s. Phones and
  fullscreen keep the per-tile time.
- (0.5.8) All visible tiles share one mode (live, archive or paused). A tile
  that gets a channel, including a slot that was empty, joins the mode and time
  of the others instead of its own stored time; a click on the gray lane of
  unassigned recordings moves the other tiles to the same time. A tile's own
  clock therefore only shows for short deviations (seeking, a manually picked
  recording).
- (0.5.7) On phones only the active tile streams (`visibleTiles()` is the
  active tile there); the pager stops the old stream and starts the new tile at
  the shared time. Leaving the phone layout starts the other tiles again.
- (0.5.7) Fullscreen has a visible exit button; taps and keys wake the hidden
  controls. White on the active tab uses `--accent-strong`.
- (after 0.5.8) Automatic live streams are sized by the tile: the camera's
  `Properties.Image.Resolution` list is reduced to a sparse ladder in the native
  aspect ratio (each rung at least 1.5x wider, the native size always included),
  and a live tile requests the smallest rung that covers its picture width in
  device pixels (`resolution=WxH`, no stream profile, nothing stored on the
  camera). A changed tile size is followed after 2 s of stability; stepping
  down needs 25 % room to spare. Manual profile or resolution wins; a rejected
  request falls back once to the camera default. Without a resolution list the
  stream-count rule above still applies. Playback is unaffected (recordings are
  not transcoded).
- (after 0.5.8) Double-click zoom no longer moves the channel into the first
  slot. The zoomed tile fills the grid with its running stream (no reconnect,
  no jump back to the clip start in the archive); the other tiles stop and
  rejoin the shared time when the zoom ends. Layout and channel assignment are
  unchanged by a zoom; choosing a layout ends it.
- (after 0.5.9) Archive timing: the PLAY request asks for `clock=` in whole
  seconds (a fraction may be ignored, the camera then plays from the clip
  start). The Range of the camera's PLAY answer is kept as `cameraStart` and
  used for the clock when the stream sends no usable original (NTP) time.
  With diagnostics on, the overlay shows requested start, camera answer and
  stream time side by side. A layout change keeps the streams of tiles that
  keep their channel; only new tiles join the shared time.
- (after 0.5.9, from a screencast on the camera) The archive clock now prefers
  the camera's PLAY answer over the stream's NTP time. Measured on the device:
  a request for 13:38:10 was answered with 13:38:00.8 (the key frame before
  it), while NTP mapped the same picture to 13:37:29; on another clip NTP was
  15 s before the recording's start, which showed playback "where the timeline
  has no recording". NTP remains the fallback when the camera sends no Range.
