# 0033 – AXIS OS 11.11 minimum, one package per architecture

- Status: superseded by 0036 (package matrix); the 11.11 minimum stays
- Date: 2026-12-17

## Context

ADR 0019/0031 shipped five packages: `_all` (Native SDK 12.11, manifest 2.2.0)
and four ACAP 3 legacy packages (`_os9`, `_os11`) whose main program was a shell
script. The camera service (ADR 0032) is a compiled program, so `all` is no
longer possible. On an AXIS Q2101-TE with AXIS OS 12.11.77 none of the v0.15.1
packages installed:

- `_all`: "Compatible versions: [12.11.147, 13]" – SDK 12.11.1 sets that floor.
- `_aarch64_os11`: the camera reports embedded development version 2.18, below
  the package's 3.0.
- `_aarch64_os9`: AXIS OS 12 rejects the shell script as main program.

A package built with ACAP Native SDK 1.15 (the SDK of AXIS OS 11.11 LTS,
manifest schema 1.7.0, `embeddedSdkVersion` 3.0, libfcgi available) installed and
ran on the same camera.

## Decision

- Lowest supported AXIS OS: **11.11**. AXIS OS 8–11.10 are no longer supported.
- `build.sh` builds with ACAP Native SDK 1.15 one package per architecture:
  `Micro_VMS_<version>_armv7hf.eap` and `Micro_VMS_<version>_aarch64.eap`, for
  AXIS OS 11.11 and newer.
- `build-legacy.sh`, `Dockerfile.legacy` and `legacy/` are removed.
- The manifest vendor is `reschcloud` (schema 1.7.0 allows no `@`).
- Dependabot must not move the SDK past the 1.x line: a newer SDK would raise
  the AXIS OS floor.

This supersedes ADR 0019 and ADR 0031.

## Consequences

- Two release files instead of five; users pick by architecture only.
- Cameras on AXIS OS 9.70–11.10 stay on v0.15.x.
- AXIS OS 11.11 itself is not camera-tested yet; 12.11.77 is.
- Whether AXIS OS 13 accepts manifest schema 1.7.0 must be checked before it is
  claimed; the manifest no longer states a maximum.

## Alternatives considered

- **Native SDK 12.11 for 12.11+ plus SDK 1.15 for 11.11–12.10** – four files and
  two SDKs for the same binary; the 12.11 build excludes early 12.11 releases.
- **Keep the ACAP 3 packages** – AXIS OS 12 rejects them, and SDK 3.1 has no
  libfcgi (only the old axHTTP API).
- **AXIS OS 12.11 minimum** – would drop the 11.11 LTS for no technical gain.
