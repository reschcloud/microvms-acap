# 0039 – Automatic camera discovery and best-effort NTP setup

- Status: accepted, NTP server list superseded by 0040
- Date: 2026-12-18

## Context

ADR 0038 made NTP setup a hard condition for adding an external camera. In
practice an ACAP service may not be allowed to bind UDP 123, or a camera may
reject the NTP API for a reason unrelated to VAPIX control; the camera itself
is still usable. Operators also expect Axis cameras in the same network to be
offered automatically instead of typing every IP address, similar to the
neighbouring IP Tool for AXIS project.

## Decision

- **Best-effort NTP:** adding a source always succeeds after the firmware
  check and account provisioning, even when NTP setup fails. The source stores
  `ntpConfigured: false` and an `ntpError` reason (`bind`, `address`, `ntp`,
  `auth`, `tls`, `unreachable`, `timeout`, `http`). The Hub menu shows the
  localized reason; the source remains usable and the error can be retried by
  testing the source. NTP setup configures the Hub as the only NTP server when it succeeds
  (ADR 0040).
- **Automatic discovery (`discover.cgi`, admin):** the Hub service scans the
  local network on two tracks, modelled on `ip-tool-for-axis`:
  - SSDP/UPnP M-SEARCH to `239.255.255.250:1900` for
    `urn:axis-com:service:BasicService:1` and `upnp:rootdevice`, filtered by
    Axis hints in `SERVER`/`ST`/`USN` or Axis MAC OUIs;
  - raw mDNS queries (unicast-response bit) for `_axis-video._tcp.local` and
    `_vapix-http._tcp.local`; the C parser handles PTR/SRV/TXT/A records and
    falls back to the packet source address.
  Local camera addresses are excluded. Results are enriched with the SSDP
  `rootdesc.xml` and anonymous `basicdeviceinfo.cgi` (HTTPS first, then HTTP)
  for model, firmware and serial. `discover.cgi` returns
  `{ip,url,name,model,firmware,serial,source,configured}`; already configured
  cameras are filtered in the UI.
- **Separate Hub menu:** all Hub-operation controls – discovered cameras,
  configured sources, the add form and the live-marker recording rule – move
  into a dedicated topbar dialog visible to admins. The settings sheet keeps
  display, language, device, help and diagnostics. The long explanatory hint
  paragraphs from the settings sheet are removed; only functional labels,
  statuses and NTP failure reasons remain.

## Consequences

- A camera can be used even when the Hub cannot be its NTP server, with a
  visible explanation instead of a blocked setup.
- Discovery requires multicast on the local network; cameras behind a router
  or with blocked multicast still need the manual URL form. SSDP and mDNS
  parsers are host-tested; real-network discovery needs the camera test.
- Admin users get one extra topbar button; non-admins see no Hub controls.

## Alternatives considered

- **Avahi D-Bus browsing like the desktop tool** – an ACAP camera has no
  Avahi service; raw mDNS queries keep the service self-contained.
- **Rely on SSDP only** – works for UPnP-enabled devices but misses cameras
  that only announce via Bonjour/mDNS; both tracks are cheap to run together.
- **Block adding on NTP failure** – protects a promise the Hub cannot always
  keep (UDP 123 permissions); a visible reason is more useful.
- **Keep Hub controls inside the settings sheet** – mixes daily viewing
  settings with rare installation work and makes the sheet unnecessarily long.
