# 0031 – Package by embedded development version, not by AXIS OS number

- Status: superseded by 0033
- Date: 2026-12-14

## Context

ADR 0019 mapped `_os9` (with `REQEMBDEVVERSION=3.0`) to "AXIS OS 9.70+" and the
experimental `_os8exp` (2.12) to "older ACAP 2 firmware". A camera on AXIS OS
10.12.240 reported `Properties.EmbeddedDevelopment.Version=2.18` and refused the
`_os9` package:

```
Invalid embedded development version "2.18". "microvms" require at least version 3.0.
```

The embedded development version is the install gate that matters, and it does
not follow the AXIS OS number linearly: AXIS OS 9.x–10.x runs the ACAP 2/3
runtime with 2.x, AXIS OS 11.11 (LTS 2024) and 12.x report 3.0, and AXIS OS
12.11+ is covered by the manifest package from SDK 12.11. The old `_os9` and
`_os8exp` names therefore hid which firmware accepts which package, and the
2.12 build in `_os8exp` was in fact the only one that installs on 9.x–10.x.

## Decision

- Artifacts and their install gate:
  - `_all` – manifest from SDK 12.11, AXIS OS 12.11 and newer.
  - `_os11` – `package.conf`, `REQEMBDEVVERSION=3.0`, AXIS OS 11.11–12.10.
  - `_os9` – `package.conf`, `REQEMBDEVVERSION=2.12`, AXIS OS 9.70–11.10,
    experimental on 8.x and older.
- Both legacy variants are built from the same ACAP SDK 3.1 image and code; only
  the label and the embedded development requirement differ. The 2.12 gate is
  deliberately low because the app uses no API introduced by 2.18; a lower gate
  still installs on newer firmware.
- `build-legacy.sh` asserts that the packaged `REQEMBDEVVERSION` equals the
  variant's value, so a build argument cannot silently produce the wrong gate.
- Release notes and the README name both the AXIS OS range and the embedded
  development version. `_os8exp` is retired; its content is the new `_os9`.
- The five release files stay five: `_all`, `_os11` ×2, `_os9` ×2.

## Consequences

- AXIS OS 9.70–11.10 installs again; the reported 10.12.240 camera takes `_os9`.
- AXIS OS 11.11–12.10 gets the 3.0 gate; 12.x is not camera-tested, but the same
  app already ran through the old `_os9` there.
- Users who followed the old table must switch to `_os9` on 9.x–11.10. The next
  release notes call that out under "Beim Update beachten".
- A device whose embedded development version differs from its OS generation is
  still decided by the installer message; the filename only marks the intended
  generation, the package metadata carries the gate.

## Alternatives considered

- **Keep the names and only correct the table** – `_os8exp` for 9.70–11.10 is
  misleading, and `_os9` would still demand 3.0 and fail on 10.x.
- **Raise the legacy gate to 2.18** – would drop 9.80 devices that report 2.12
  without using any 2.18-only API.
- **Build a separate ACAP 4 package for 11.11** – a second SDK path and web
  serving model; the ACAP 3 package is forward compatible within the 2024 LTS.
- **Ship only `_all`** – manifest schema 2.2.0 needs AXIS OS 12.11+; 11.x cannot
  read it.
