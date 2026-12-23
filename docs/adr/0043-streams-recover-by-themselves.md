# 0043 – Streams notice their own failure and recover without a click

- Status: accepted
- Date: 2026-12-23

## Context

The stream library reports only an orderly close (WebSocket code 1001). After a network
outage a tile kept its last picture, the "Live" badge and a running clock. When a failure
was noticed, the app tried once more after 2 s and then stopped. The wall display of a
control room has nobody to press "Live". Live view also fell behind after every hiccup
and never caught up.

## Decision

- **Watch:** once per second the app checks every running tile. No RTP or RTCP packet for
  8 s, or packets without a moving picture for 15 s, in three checks in a row, ends the
  stream. The end of the WebSocket stream counts at once, whatever its close code.
- **Retry:** network failures are retried without limit after 2, 4, 8 … 60 s with ±25 %
  spread; 30 s of stable picture reset the pause. A refusal by the camera is retried after
  about 60 s, a refusal for missing rights (401/403) not at all. The browser's `online`
  event and a tab that comes back into view retry at once. Playback continues at the
  shared time or where it stopped.
- **Fallbacks need evidence:** the camera default resolution is used only after a refusal
  or undecodable video, not when the camera is unreachable. The other WebSocket scheme
  (ADR 0041) is tried only while no scheme has worked for that source; the working one is
  remembered and dropped after three failed connections.
- **Live edge:** more than 2.5 s of buffer plays at 1.1x until under 1 s, more than 8 s
  jumps to the end.

## Consequences

- A dead stream shows as such after about ten seconds and returns by itself.
- A camera that stays off costs one connection attempt per tile and minute.
- Cameras send RTCP every few seconds even at very low frame rates, so a still scene does
  not trigger the watch.

## Alternatives considered

- **Watch `video.currentTime` only** – hidden tabs may stop the picture although the
  stream is fine.
- **Patch the vendored library** – it is shipped unchanged (THIRD_PARTY_NOTICES.md).
- **Give up after some attempts** – then a night-long outage still needs a click.
