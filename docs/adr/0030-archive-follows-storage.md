# 0030 – The archive follows the storage, not the recording list

- Status: accepted
- Date: 2026-12-14

## Context

The transport and the archive entry were only grayed while the recording list
reported no recordings in the loaded window. On a camera without an SD card and
without network storage the archive can never hold anything, yet the timeline
kept taking its space and the recording list was still polled every 30 s. The
disk list already tells the two situations apart: it reports no usable disk (an
empty slot reported as `disconnected`, or no disk at all) versus a disk whose
state is unknown or unreadable (401/403, network error). Hiding the archive after
a failed disk query would remove working controls on a transient error. Treating
an empty archive on a working disk as "no storage" would hide the timeline that
is still needed to show the day and the explicit empty state.

## Decision

- The archive UI — the timeline panel and the playback transport — is hidden only
  when `disks/list.cgi` succeeded and reported no usable storage: no disk at all,
  or only an SD card reported as disconnected. A present card or NAS keeps the
  archive, even when it is full, locked or read-only; old recordings remain
  playable.
- Unknown or forbidden disk status changes nothing; the recording list still
  decides whether the transport is enabled.
- The **Live | Archive** switch stays visible. The Archive entry stays in place
  but is disabled, and its tooltip says that no SD card was detected and the
  archive is unavailable.
- If storage disappears while tiles are in playback, they return to live. Without
  storage the playback keys (Space, J/K/L, the frame arrows in the archive) do
  nothing, matching the hidden controls.
- The disk state is re-read with the storage meter every 60 s, so inserting a card
  brings the archive UI back without a reload.

## Consequences

- A camera without storage gives the full height to the live picture, and the
  grayed Archive entry still explains why the archive is missing.
- An existing but empty archive keeps the timeline (it shows the day and the
  "no recordings" state) and only grays the transport, as before.
- The diagnostics notice "No SD card detected" and the archive availability now
  use the same predicate, so they cannot disagree.
- An unreadable disk list no longer risks hiding the archive; the app stays
  optimistic until the camera reports disks.

## Alternatives considered

- **Hide the archive whenever the recording list is empty** – an empty day with a
  working card must keep the timeline; it is where the empty state is explained.
- **Hide the archive on unknown or forbidden disk status** – a transient API error
  would take away working controls; the app already treats unknown as "keep all".
- **Hide the whole Live | Archive switch** – the visible, grayed Archive entry is
  the explanation the user needs, not an empty spot.
