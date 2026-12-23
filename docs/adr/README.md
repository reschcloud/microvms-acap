# Architecture decision records

Decisions behind Micro VMS with their reasons. Format and rules: see
[template.md](template.md) and AGENTS.md ("Architecture decisions"). Accepted ADRs are not
rewritten; a changed decision gets a new ADR that supersedes the old one.

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-browser-only-acap.md) | Browser-only ACAP, camera as backend | accepted, "no own service" superseded by 0032 |
| [0002](0002-wiedergabe-nach-absoluter-zeit.md) | Playback by absolute time | accepted |
| [0003](0003-export-ohne-transcoding.md) | Export without transcoding, with single-file fallback | accepted, parts superseded by 0018 |
| [0004](0004-letzte-wiedergabeaktion-gewinnt.md) | The last playback action wins | accepted |
| [0005](0005-vapix-kanalzuordnung.md) | Handle firmware differences at the VAPIX boundary | accepted |
| [0006](0006-mehrfachansicht-gemeinsame-zeit.md) | Multi-view with a shared time | accepted |
| [0007](0007-kanaltimeline-und-export.md) | One timeline track per channel, channel-scoped export | accepted |
| [0008](0008-audio-und-export.md) | Per-tile audio and audio filtering in export | accepted, parts superseded by 0018 |
| [0009](0009-shared-timeline-and-export.md) | One synchronized timeline and selection-driven export | accepted |
| [0010](0010-single-tools-sidebar-and-desktop-keyboard.md) | One tools sidebar, calm tiles, desktop-first keyboard use | accepted, parts superseded by 0013/0016 |
| [0011](0011-audio-and-recording-ownership.md) | Per-tile audio with mute fallback; recordings owned by AXIS OS | accepted, refined by 0013, recording part superseded by 0035 |
| [0012](0012-explicit-no-footage-state.md) | Explicit no-footage state for held tiles | accepted |
| [0013](0013-calm-dashboard-ui-light-mode-and-shared-time.md) | Calm dashboard UI, light mode, kept shared time | accepted, parts superseded by 0018/0026 |
| [0014](0014-g711-audio-via-web-audio.md) | G.711 audio through Web Audio | implemented, camera test pending |
| [0015](0015-pinned-settings-and-stream-threshold.md) | Pinned settings, stream threshold and hatched future | implemented; outgoing animation superseded by 0024 |
| [0016](0016-keyboard-and-joystick-control.md) | Global shortcuts, contextual PTZ keys and joystick control | accepted, PTZ keys superseded by 0029 |
| [0017](0017-update-hint-without-a-server.md) | Update hint without a server | accepted |
| [0018](0018-export-immer-zusammengefuegt.md) | Export always joined, selection without a jump | accepted |
| [0019](0019-legacy-builds.md) | Legacy package builds for older AXIS OS | superseded by 0033 |
| [0020](0020-follow-the-reschcloud-standard.md) | Follow the reschcloud project standard 1.0, with deviations | accepted |
| [0021](0021-license-eupl-1-2.md) | License under EUPL-1.2 | accepted |
| [0022](0022-install-and-update.md) | Install and update the `.eap` through Axis Apps | accepted |
| [0023](0023-design-principles.md) | Follow the shared design principles, with deviations | accepted |
| [0024](0024-bandwidth-display-and-remaining-animation.md) | Bandwidth figures as 15 s means, network branch shows the rest | accepted, meaning refined by 0028 |
| [0025](0025-anonymous-live-view.md) | Without a login the app shows what the camera allows, without login dialogs | accepted |
| [0026](0026-single-centered-tile-bar.md) | One centered tab under each tile | accepted |
| [0027](0027-traffic-figure-counts-streams.md) | The traffic figure counts tile streams, not downloads | superseded by 0028 |
| [0028](0028-count-camera-downloads.md) | Count camera downloads in the traffic figure | accepted |
| [0029](0029-explicit-ptz-session.md) | An explicit PTZ session per tile | accepted |
| [0030](0030-archive-follows-storage.md) | The archive follows the storage, not the recording list | accepted |
| [0031](0031-package-by-embedded-development-version.md) | Package by embedded development version, not by AXIS OS number | superseded by 0033 |
| [0032](0032-camera-service-and-app-owned-state.md) | A camera service for app-owned state | accepted |
| [0033](0033-minimum-axis-os-11-11-and-package-per-architecture.md) | AXIS OS 11.11 minimum, one package per architecture | package matrix superseded by 0036 |
| [0034](0034-markers-on-the-camera.md) | Markers: points in time stored on the camera | accepted |
| [0035](0035-record-on-a-live-marker-via-action-rule.md) | Record on a live marker through an action rule | accepted, duration choices extended by 0037 |
| [0036](0036-two-manifests-for-axis-os-11-to-13.md) | One binary, two manifests: AXIS OS 11.11 to 13 | accepted |
| [0037](0037-short-live-marker-recording.md) | Shorter recording duration (30 seconds) for live markers | accepted |
| [0038](0038-external-cameras-at-the-hub.md) | External cameras through the Hub with direct media streams | accepted, NTP failure handling and discovery refined by 0039, NTP server list superseded by 0040, proxy allow-list refined by 0042, account refined by 0046 |
| [0039](0039-hub-discovery-and-ntp-fallback.md) | Automatic Axis camera discovery and best-effort NTP setup | accepted, NTP server list superseded by 0040 |
| [0040](0040-hub-as-only-ntp-server.md) | The Hub is the only configured NTP server of added cameras | accepted, server answers refined by 0045 |
| [0041](0041-stream-diagnostics-and-ws-fallback.md) | Stream diagnostics in the app log and ws/wss fallback | accepted, fallback refined by 0043, proxy log lines by 0044 |
| [0042](0042-exact-allow-list-in-the-hub-proxy.md) | The Hub proxy forwards only exactly described calls | accepted |
| [0043](0043-streams-recover-by-themselves.md) | Streams notice their own failure and recover without a click | accepted |
| [0044](0044-camera-service-with-worker-threads.md) | The camera service answers requests side by side | accepted |
| [0045](0045-honest-ntp-server.md) | The Hub's NTP server tells how good its clock is | accepted |
| [0046](0046-one-account-per-hub.md) | Every Hub uses its own account on external cameras | accepted |
