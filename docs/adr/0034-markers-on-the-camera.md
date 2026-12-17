# 0034 – Markers: points in time stored on the camera

- Status: accepted
- Date: 2026-12-17

## Context

Users want to mark moments – while watching live or when reviewing the archive –
add a short note, find them again and step between them. Markers must be shared
by all browsers (ADR 0032) and must not outlive the footage they point at.

## Decision

- A marker has an ID, a channel (1-based, like VAPIX `camera=N`), a time in
  camera UTC milliseconds, an optional single-line text (UI limit 250
  characters), creator and last editor. It belongs to the active tile's channel.
- **Live**: the flag button or `B` writes the marker at once, at the time of the
  picture the tile shows (stream clock plus media time, ADR 0002), not at "now".
  A bar below the transport takes the note; closing it keeps the marker.
- **Archive**: the flag button or `B` places a draft at the playhead. The
  playhead stays free; the draft keeps its time. Only "Save" writes it;
  "Discard" or Esc drops it.
- The timeline draws a marker as a flag in the ruler with a line through its
  channel's lane (token `--marker`, both themes); a click opens it. Previous and
  next buttons step between markers of the visible channels. A search lists all
  markers by text, date or channel and jumps to the hit. There are no keys for
  previous/next: Shift+arrows step frames or steer PTZ, and `[`/`]` need AltGr on
  German keyboards, which the shortcut handler treats as Ctrl+Alt.
- Viewers see and search markers; operators and admins create, edit and delete.
- **Retention**: a marker older than the oldest recording of its channel points
  at nothing and is removed. The first operator or admin who opens the app
  prunes (at most every 30 minutes), and only when every disk reports `ok` or
  absent and at least one is `ok`; a channel without recordings keeps its
  markers. This follows `cleanupmaxage`, FIFO on a full disk and NAS alike,
  without reading `cleanuppolicy`.

## Consequences

- Retention needs an editor to open the app; a camera only watched by viewers
  keeps its markers up to the store limit (2000).
- Edge case: when the SD card is out while the same channel also records to a
  NAS, the NAS's oldest recording decides, and markers that only had SD footage
  can be pruned.
- On phones the marker tools are hidden with the left transport side.

## Alternatives considered

- **Retention from `cleanupmaxage` and `cleanuppolicy`** – misses FIFO deletion
  on a full disk and needs a rule for several disks.
- **Pruning in the camera service** – the service has no VAPIX credentials to
  read the recording list.
- **Draft that follows the playhead** – the user marks what they saw; moving the
  playhead to look around must not move the mark.
