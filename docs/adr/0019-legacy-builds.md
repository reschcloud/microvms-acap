# ADR 0019: Legacy package builds for older AXIS OS

**Status:** Accepted, implemented (2026-12-03); legacy package mapping superseded by 0031; superseded by 0033.

## Context

The web app is pure HTML/JavaScript plus a POSIX shell process, but its normal
package uses ACAP manifest schema 2.2.0 from Native SDK 12.11. Axis only accepts
that package on AXIS OS 12.11+. Users with older cameras cannot install it even
though the browser UI and the `microvms` shell script would largely work there.

Available official SDK images only go back to ACAP SDK 3.1 (AXIS OS 9.80 LTS).
The SDK 3.1 toolchain also still creates the older `package.conf` EAP format.

## Decision

- `build.sh` keeps producing the normal architecture-`all` package for AXIS OS
  12.11+.
- `build-legacy.sh` builds separate ACAP 3 packages from the same `app/` tree
  with `Dockerfile.legacy` and `legacy/package.conf.in`:
  - `_{armv7hf,aarch64}_os9` with `REQEMBDEVVERSION=3.0` for AXIS OS 9.70+.
  - `_{armv7hf,aarch64}_os8exp` with `REQEMBDEVVERSION=2.12` as experimental
    packages for older ACAP 2 firmware.
- The legacy build runs `make` through a no-op `legacy/Makefile`, then
  `create-package.sh`. No binary is compiled and the same `html/` directory is
  packaged.
- Legacy packages are architecture-specific because `package.conf` has no
  `all` architecture. The normal package stays `all`.
- The manifest and package version come from `app/manifest.json`; the legacy
  artifact names add the firmware family so releases can attach all packages.

## Consequences

- Releases contain five EAP files: one current `all`, two ACAP 3 (9.x), two
  experimental ACAP 2 (8.x).
- The 9.x and 8.x packages are not camera-tested yet. Missing VAPIX endpoints
  must degrade gracefully; export/diagnostics can be limited on old firmware.
- Older firmware may not follow the `html/stats.json` symlink or offer every
  endpoint, but the UI has to keep working without diagnostics.
- The legacy images are pulled from Docker Hub on the first build; this adds
  build time but not runtime dependencies.
