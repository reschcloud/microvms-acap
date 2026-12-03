# ADR 0018: Export immer zusammengefügt, Auswahl ohne Sprung

**Status:** Accepted, implemented (2026-12-03). Supersedes the export-mode and
single-file parts of ADR 0003 and ADR 0013.

## Context

The archive export had grown confusing. Opening the export mode moved and
zoomed the timeline, so the range a user had just been looking at disappeared.
The bar showed the selected wall time as the export duration, even when the
range was mostly a gap. Two options made the result unpredictable: "merge"
could be off, and password-protected exports always fell back to one download
per recording. A long export could therefore end up as a list of single clips
with only the first one downloaded, instead of one file spanning the range.

## Decision

- **The export mode never moves the timeline.** "Export" only unfolds the lanes
  and shows the range bar. Dragging the timeline then draws a new range; its
  edges resize it and its body moves it. Leaving the mode clears the range.
- **The bar shows recordings, not wall time.** It counts the recording segments
  inside the range and sums their footage across the selected channels. Gaps
  without recording are not part of the export duration.
- **No clip list.** The bar and the result line show only the number of
  recordings and their total duration. Individual clip links are gone.
- **Merging is not an option.** A range spanning several recordings is always
  loaded part by part and merged in the browser. A range with exactly one
  segment can still come straight from the camera; the result is the same
  single file. Recordings with different video parameters are grouped by
  format, so each format yields its own file instead of re-encoding or
  producing one single clip per recording.
- **Password-protected ZIP exports are removed.** The camera can only return
  one encrypted file per recording, which conflicts with "one file per selected
  channel". Audio removal in the browser also does not work on encrypted ZIPs.
- **One file per channel and video format.** With several channels or formats
  each merged file downloads in turn; there is no list of links to open
  afterwards.
- **The end chevrons** point closer together and sit a little further from the
  timeline edge.

## Consequences

- `exportSeparate()` and the merge/password controls are gone; the export path
  is either one direct camera file or one or more `MkvConcat` results per
  channel.
- `MkvConcat` compares the actual video parameters (codec, resolution,
  timecode scale), not track numbers, `CodecPrivate` headers, or optional audio
  tracks. Blocks are remapped to the first part's tracks, so exports that differ
  only in those headers still merge.
- All parts with the same video parameters are grouped into one file
  (`_p1_`, `_p2_`, …), even when another format appears in between. Nothing is
  re-encoded; each file contains the footage of one format, and the filenames
  carry the first part's start time.
- Tests guard the kept view, the drawn range, the footage-based duration, the
  absent clip list, merged compatible recordings, and grouping by video format.
