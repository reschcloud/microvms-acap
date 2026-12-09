# 0024 – Bandwidth display as a 15 s mean, network branch shows the rest

- Status: accepted
- Date: 2026-12-09

## Context

The diagnostics schematic shows two figures and two animated links. The incoming
figure summed the browser's stream bitrates once per second, the outgoing figure was a
single 3 s `/proc/net/dev` interval; both jittered with keyframes, startup and short
stalls. The branch to the network icon animated the camera's whole outgoing traffic, so
it included the streams this browser already receives and overstated what leaves the
camera for NAS or other viewers.

## Decision

- The displayed incoming browser bitrate and the displayed whole outgoing camera traffic
  are arithmetic means over the last **15 s**. Missing camera samples stay `–`.
- The animation of the branch to the network icon uses the **remaining** traffic:
  `max(0, outgoing - incoming)`. The incoming animation keeps using the visible stream
  bitrate.
- Both dash speeds still ease towards the moving average of the last 60 s (ADR 0015);
  the easing hides new samples instead of making the dashes jump.
- The camera card keeps showing the whole outgoing traffic; only the branch animation and
  its tooltip describe the remainder.

## Consequences

- A sudden change becomes visible in the figures after the 15 s window and reaches the
  dash speed through the 60 s mean; this is deliberate smoothing, not a stale value.
- Browser stream noise no longer changes the network branch; NAS traffic and other viewers
  remain visible.
- Measurement noise can make the total briefly smaller than the browser sum; the
  remainder is clamped to zero.

## Alternatives considered

- **Instantaneous figures** – jump with every keyframe and camera interval.
- **One long 60 s window for the figures too** – too sluggish for a diagnostic display.
- **Keep the whole outgoing traffic in the branch** – duplicates the browser streams and
  misrepresents the traffic outside this browser.
