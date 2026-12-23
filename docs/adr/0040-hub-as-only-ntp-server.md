# 0040 – The Hub is the only configured NTP server of added cameras

- Status: accepted, server answers refined by 0045
- Date: 2026-12-18

## Context

ADR 0039 configured the Hub as primary NTP server and kept the camera's old
primary NTP server as static secondary. The operator clarified that added
cameras should simply use the Hub's NTP server: no previous NTP server should
remain configured as a fallback.

## Decision

- `setNTPClientConfiguration` on an added camera always receives
  `enabled: true`, `NTSEnabled: false`, `serversSource: "static"` and
  `staticServers` containing exactly the Hub's address.
- Existing static, DHCP-advertised or legacy NTP servers of the camera are not
  read or copied into the new configuration; the Hub address replaces the NTP
  server list.
- NTP setup remains best effort (ADR 0039): failure keeps the source and shows
  the reason.

## Consequences

- The remote camera's clock depends on the Hub being reachable as NTP server;
  if the Hub cannot bind UDP 123, the NTP error is shown and the operator must
  handle time synchronization on the camera.
- No stale external NTP server remains as a silent fallback.

## Alternatives considered

- **Keep the old server as secondary** (ADR 0039) – superseded by the operator
  decision: one authoritative time source avoids clocks drifting against the
  Hub timeline.
