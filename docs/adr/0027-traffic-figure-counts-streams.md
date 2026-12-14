# 0027 – The traffic figure counts tile streams, not downloads

- Status: superseded by 0028
- Date: 2026-12-14

## Context

The diagnostics view shows the incoming figure `totalBitrate()`: the sum of the bitrates
that media-stream-library reports for the visible tiles. It does not include exports and
snapshots. Those are camera-to-browser transfers, but they leave the page:

- A single-segment export with audio is an `<a download>` straight to
  `exportrecording.cgi`; the browser fetches the file itself.
- Snapshots are an `<a download>` to `image.cgi`.
- Only a merged export reads its parts through `fetch` and builds the file as a Blob.

JavaScript has no API for the bytes of a browser-native download, and the camera exposes
no per-client or per-connection counters — only its whole outgoing traffic from
`/proc/net/dev`. During an export the camera's total outgoing traffic rises, the stream
figure stays flat, and the network branch's remainder (`outgoing - streams`) books the
download as traffic "into the network", although it goes to this browser. The tooltips
claimed "everything outside this browser", which was wrong for that case.

## Decision

- The incoming figure means the **bitrate of the visible tile streams** only. Tooltips
  and README say so and name exports and snapshots as not included.
- The network branch shows everything that is not a tile stream: NAS, other viewers,
  exports and snapshots. Its tooltip no longer claims to cover "everything outside this
  browser".
- The camera card keeps the whole outgoing traffic and names exports and snapshots there.
- No byte counting is added for exports: the direct download paths cannot be measured, and
  counting only the merged path would make the figure jump or stay silent depending on how
  the range was exported.

## Consequences

- During an export the branch visibly carries the download; that is correct by its new
  wording (not a tile stream) and no longer described as "outside the browser".
- The incoming figure stays a steady stream measure that keyframes and downloads do not
  disturb.
- A true per-browser traffic total remains unavailable. Anyone revisiting this needs to
  route every download through `fetch` and count the bytes, which means buffering whole
  export files in page memory (or the File System Access API, absent on some target
  browsers).
- German and English tooltips must stay in sync.

## Alternatives considered

- **Count the fetch-based merged exports into the figure** – inconsistent: the common
  single-segment export (and every snapshot) would still be invisible.
- **Route all downloads through `fetch` and count them** – needs the whole file in page
  memory, changes the robust direct download and does not cover native downloads either.
- **Drop the incoming figure and show only the camera total** – loses the useful split
  between what streams cost and what the rest of the camera's traffic is.
- **Read per-connection counters on the camera** – the Axis web server does not expose
  them; the ACAP process only sees the interface totals.
