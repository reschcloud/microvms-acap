# ADR 0014: G.711 audio through Web Audio

**Status:** Implemented; camera test pending (AXIS I8116-E, AXIS OS 12.11)

## Context

ADR 0008 requested `audio=1&audiocodec=aac` and left G.711/Opus without a
fallback, because MSE plays AAC only. Axis intercoms such as the I8116-E encode
audio as G.711 (8 kHz, used for SIP) and reject the AAC request even though
`Properties.Audio.Format` lists `aac`. The tile then always fell back to muted
video.

## Decision

- Audio requests go in up to two steps per tile and session: first
  `audio=1&audiocodec=aac`, and after an RTSP rejection `audio=1` with the
  camera's configured codec. Only a second rejection turns audio off (with the
  camera's RTSP status in the message).
- A tap after the RTSP session reads the audio codec from the SDP. AAC stays
  with MSE. PCMU/PCMA (G.711) RTP packets are decoded with lookup tables and
  played through one Web Audio context, gapless, and delayed by the video's
  buffer depth (`buffered end - currentTime`) so sound stays with the picture.
  No audio is scheduled while the video is paused or muted.
- Any other codec (Opus, G.726, LPCM) turns audio off for the session with a
  hint to choose AAC or G.711 in the camera.
- The camera configuration is never changed by the app.

## Consequences

- Lip sync for G.711 is an estimate (within about one video frame plus network
  jitter); AAC through MSE remains frame-accurate.
- Export is unchanged: recordings keep their G.711 track, which VLC plays.
