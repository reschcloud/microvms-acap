# 0028 – Count camera downloads in the traffic figure

- Status: accepted
- Date: 2026-12-14

## Context

ADR 0027 kept exports and snapshots out of the incoming figure because they were
browser-native downloads, whose bytes no page can see. The requirement is the opposite:
an export must show up as traffic to the browser. The page decides how a download
happens: only the single-segment export and the live snapshot used `<a download>`; the
merged export already reads its parts through `fetch`, and MkvConcat reports cumulative
bytes while it parses them.

## Decision

- Every camera file the page downloads goes through `fetchCameraFile`: fetch with the
  page's credentials, read the body, count each chunk into a 15 s byte log, then hand the
  buffered Blob to a local object-URL download. This covers the direct single-segment
  export and the live snapshot; the merged export counts the `onProgress` deltas.
- The incoming figure is the mean tile stream bitrate plus the mean download rate over
  the same 15 s window. The network branch's remainder subtracts both, so it again means
  "everything outside this browser". Tooltips and README name streams and downloads.
- A direct export can now be cancelled with the export's AbortController, and a failed
  snapshot shows a toast instead of silently saving nothing.
- Playback snapshots are drawn from the video element's canvas, never touch the network,
  and are not counted.

## Consequences

- Export and snapshot traffic becomes visible in the incoming figure and no longer looks
  like NAS traffic on the branch.
- The whole file is held in page memory until it is saved, so a long single-segment export
  costs RAM (large Blobs may spill to disk in the browser). This is the accepted price for
  seeing the bytes at all.
- The 15 s window means an export ramps the figure up and down smoothly, like a stream.
- Other camera requests (ping, stats, VAPIX) stay uncounted; they are negligible next to
  streams and files.

## Alternatives considered

- **Keep native downloads (ADR 0027)** – the figure misses exactly the traffic the user
  wants to see.
- **Stream the file to disk with the File System Access API** – not available in every
  target browser and would change the save flow.
- **Estimate export bytes from duration and bitrate** – wrong for trimmed and merged
  files, snapshots and keyframe offsets.
