# 0038 – External cameras through the Hub, with direct media streams

- Status: accepted, NTP failure handling and camera discovery refined by 0039, NTP server list superseded by 0040, proxy allow-list refined by 0042, account refined by 0046
- Date: 2026-12-18

## Context

The plan [`plan-externe-kameras.md`](../plan-externe-kameras.md) extends Micro VMS
from the local camera to additional cameras. The open points were decided by the
operator (2026-12-18):

- Only Axis cameras with AXIS OS 11.11 or newer; at most 8 sources and 6 visible
  streams (the existing tile limit).
- Media streams must not run through the Hub: proxying adds latency and doubles
  the network load on the Hub camera. VAPIX control traffic stays on the Hub so
  credentials never reach the browser.
- Roles follow the local camera rights (viewer reads, operator controls PTZ and
  markers, admin manages sources and action rules).
- When adding a source, the Hub logs in once with root credentials to create a
  dedicated `microvms` account on the remote camera; the root password is not
  stored.
- Recording on a live marker is also wanted for external cameras.
- Markers of external cameras are stored only locally in the Hub, never on the
  remote camera.
- The Hub is the primary NTP server for the external cameras; setup configures
  this and moves an existing primary NTP server to secondary.

## Decision

- **Sources:** `localdata/sources.json` (versioned, atomic, mode 0600) holds up to
  8 sources with an ID `s_<16 hex>`, display name, normalized `http(s)://` base
  URL, the dedicated `microvms` credentials, model, firmware, channel count,
  capability bit mask, NTP flag and measured clock offset. Public JSON
  (`sources.cgi`, viewer) omits the password and exposes only `credentials: true`
  plus runtime status (`online`, `lastError`). The local camera stays implicit
  and cannot be removed.
- **Provisioning (`sources-edit.cgi`, admin):** the admin enters name, URL and
  root credentials. The service reads device info with the root credentials,
  rejects firmware below 11.11, creates (or replaces) the remote account
  `microvms` with a generated password and the secondary groups
  `admin:operator:viewer:ptz` via `pwdgrp.cgi`, probes channels and
  capabilities, configures NTP, measures the clock offset and stores the source.
  Passwords are never returned, logged or put in URLs. Deleting a source removes
  only the Hub entry; the remote account remains for the remote operator.
- **NTP:** the Hub service runs a small SNTP server on UDP 123. Setup reads the
  remote NTP configuration through `/axis-cgi/ntp.cgi` (`getNTPInfo`) and writes
  `serversSource: static` with `staticServers = [hub IP, previous static servers
  ...]` (or the DHCP-advertised primary when no static server exists), keeping
  the old primary as secondary. If the Hub cannot bind UDP 123 or the remote NTP
  call fails, adding the source fails with `ntp` instead of silently leaving
  clocks unconfigured.
- **VAPIX proxy (`vapix.cgi`):** the browser addresses a source and a logical
  VAPIX path. The service allows only a whitelist (parameter/list, device info,
  time, stream profiles list, network info, recording list, disks list, export,
  snapshot, PTZ, virtual input, action-rule SOAP for admins), maps the local
  user's groups (`USER_GROUPS`) to read/operator/admin access, requires
  `X-Requested-With: microvms` for writes and never exposes stored credentials.
  The proxy streams export files and snapshots; VAPIX responses are buffered up
  to 8 MiB.
- **Media:** live and playback RTSP-over-WebSocket connect **directly from the
  browser to the external camera**. The Hub only returns a short-lived
  RTSP-over-WebSocket session token from `stream-token.cgi` (obtained with the
  stored credentials from the remote `rtspwssession.cgi`), which the stream
  library appends to the remote WebSocket URL. The browser therefore needs
  network access to the camera and must trust its TLS certificate; the local
  same-origin camera is unchanged.
- **Channels and UI:** the frontend receives external sources from
  `sources.cgi`, loads their channels through the proxy and gives every channel
  one global numeric ID (local keeps its VAPIX number; external gets
  `10000 + sourceIndex*1000 + camera`). Tiles, timeline lanes, shared clock,
  export and markers use that ID; `channelInfo()` resolves source and real VAPIX
  camera at the API boundary. An admin settings section adds, tests and removes
  sources. The tile menu lists external channels with their source name. Layout
  changes, the phone pager and zoom keep the existing limit of at most 6 visible
  streams.
- **Markers:** the marker store is schema version 2 with a `source` field
  (`local` by default; version 1 files are read and migrated on load). External
  markers are written with `source` and the real camera number and shown on the
  local timeline with the source name. Retention uses the same oldest-recording
  rule per source (disks/recordings queried through the proxy). Live-marker
  recording rules can be configured per source in the settings; they use the
  same rule names, virtual input ports of that remote camera and SOAP proxied as
  admin. No marker is written to the remote camera.
- **Capabilities:** setup probes channels, PTZ, audio and local storage and
  stores a capability mask. The UI degrades per source (for instance audio and
  PTZ are offered only when the source reports them).

## Consequences

- The Hub is a control gateway, not a media proxy: its CPU/network load stays
  small and latency is unchanged, but the browser needs a route and certificate
  trust to every external camera.
- Export downloads and snapshots still pass through the Hub because Axis offers
  no general HTTP session token comparable to `rtspwssession`; those are
  one-time files, not continuous streams.
- The remote `microvms` account has admin rights so action rules and PTZ work.
  Operators who want least privilege should remove `admin` from that account
  and accept that live-marker recording rules are unavailable.
- TLS certificates of external cameras are accepted without pinning in this
  step (self-signed Axis certificates work); certificate pinning and encrypted
  configuration export remain follow-up work. The browser side must trust the
  camera certificate for direct WebSocket connections.
- The service accepts FastCGI requests one at a time, so a slow external source
  blocks other Hub requests until the timeout (5 s connect, 25 s API); stream
  traffic is not affected because it bypasses the proxy.
- Source provisioning needs the Hub to bind UDP 123; if the ACAP runtime does
  not allow that, adding sources fails with `ntp` until this is resolved in a
  camera test.

## Alternatives considered

- **Proxy all media through the Hub** – rejected by the operator: extra latency
  and network load on the Hub camera; FastCGI cannot upgrade WebSockets anyway.
- **Browser logs in to each remote camera directly** – avoids the Hub but hands
  out credentials and hits CORS, mixed-content and certificate problems.
- **Markers stored on each remote camera** – needs Micro VMS on every camera;
  the operator chose the Hub as the single marker store.
- **Remote account with root credentials stored** – root is more powerful than
  needed and makes the Hub a high-value secret store; a dedicated account is
  created once instead.
- **Let cameras keep their old NTP primary** – clocks would drift against the
  shared timeline and markers; the Hub becomes primary and the old server stays
  as secondary.
