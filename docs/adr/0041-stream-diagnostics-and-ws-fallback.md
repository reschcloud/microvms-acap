# 0041 – Stream diagnostics in the app log and ws/wss fallback

- Status: accepted, fallback refined by 0043, proxy log lines by 0044
- Date: 2026-12-18

## Context

External camera streams connect directly from the browser to the camera
(ADR 0038), so the Hub service sees neither the WebSocket nor its browser-side
error. Users only saw the generic "WebSocket error" in the tile and very little
in the camera application log. Axis cameras often use self-signed certificates;
on an HTTP Hub page a browser `wss://` connection to such a camera fails even
when the camera also offers plain HTTP/WS.

## Decision

- The browser reports external-stream events (`stream-start`, `stream-ws-open`,
  `stream-playing`, `stream-retry`, `stream-fail`, `stream-close`,
  `stream-config-error`) to `client-log.cgi` (viewer, POST, CSRF header); the
  service logs them via syslog with source id, channel, mode, scheme and error
  stage/message. Token contents and passwords are never logged.
- The service logs source lifecycle (create/delete/rename/test, root probe,
  account provisioning, NTP outcome, capabilities/clock offset), discovery
  candidates/enrichment, VAPIX proxy calls with upstream status and duration,
  and stream-token fetches with upstream status/bytes/duration.
- For an external source the browser chooses the WebSocket scheme: `wss` when
  its source URL is HTTPS, except on an HTTP Hub page where it first tries
  `ws` to avoid a self-signed certificate failure. On failure it retries once
  with the alternate scheme when the page protocol allows it; a mixed-content
  `ws` attempt from an HTTPS Hub page is not made. Every attempt and retry is
  logged.
- Stream-error log lines from the browser are throttled (1.5 s per tile) to
  avoid syslog storms during reconnects.

## Consequences

- The application log now shows which source, channel, scheme and stage failed,
  including whether the Hub itself could fetch the `rtspwssession` token.
- A browser that cannot reach the camera network or rejects its certificate on
  an HTTPS Hub page still cannot stream directly; the log names the scheme and
  the UI keeps the error.
- Logging stays free of stream data and secrets.

## Alternatives considered

- **Log only in the browser console** – not visible in the camera's application
  log, which operators check.
- **Always proxy streams through the Hub** – rejected earlier for latency and
  network load (ADR 0038).
- **Retry ws from an HTTPS page** – the browser blocks it as mixed content;
  retrying only the allowed direction keeps attempts honest.
