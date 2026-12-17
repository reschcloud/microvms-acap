# AGENTS.md

Instructions for coding agents working on Micro VMS. This file is the single source of
truth; `CLAUDE.md` only points here. Keep it current: when a command, an invariant or a
convention changes, change it here in the same commit.

Follows the reschcloud project standard 1.0
(<https://github.com/reschcloud/project-template/blob/main/STANDARD.md>), with the
deviations in [ADR 0020](docs/adr/0020-follow-the-reschcloud-standard.md).

## Overview

Micro VMS is a small VMS that runs directly in the web interface of an Axis camera:
live view, archive with timeline, export, PTZ and markers, without a separate server.
The browser is the whole user interface; the camera's VAPIX and RTSP-over-WebSocket
endpoints are the backend, plus a small camera service in the app for markers (ADR
0032). Not an official product of Axis Communications.

Stack: HTML, CSS and vanilla JavaScript in `app/html/`; a small C camera service in
`app/service/` (FastCGI, marker store, ADR 0032) as the app's main program; a POSIX `sh`
stats script `app/microvms-stats`; packaged per architecture by the ACAP Native SDK 1.15
(Docker).

## Commands

```sh
# build (Docker, Axis ACAP Native SDK 1.15, see Dockerfile)
./build.sh

# verify: run all of these before finishing a change
node --test tests/app.test.cjs
make -C tests/service          # camera service store, host cc; without sanitizer runtimes: make -C tests/service SANITIZE=
sh -n build.sh && sh -n app/microvms-stats && sh -n scripts/release.sh
reuse lint

# shell linter, if installed
shellcheck -s sh -S warning build.sh app/microvms-stats scripts/release.sh

# release (see "Release")
./scripts/release.sh X.Y.Z

# GitHub settings: Dependabot alerts and security updates must be on (--check to verify)
./scripts/github-settings.sh
```

`./build.sh` replaces the entire ignored `build/` directory. It builds the packaged app
trees in `build/{armv7hf,aarch64}/` and `build/Micro_VMS_<version>_{armv7hf,aarch64}.eap`,
both for AXIS OS 11.11 and newer (ADR 0033). Version dots become underscores. Edit `app/`,
not `build/`.

For an end-to-end smoke test, install the `.eap` in Axis Apps, start it, and open
`/local/microvms/index.html` on the camera. The UI uses the camera's existing login and
same-origin VAPIX/RTSP-over-WebSocket endpoints. Without a camera at hand, the marker API
can be exercised with curl against `/local/microvms/bookmarks.cgi` and
`bookmarks-edit.cgi` (header `X-Requested-With: microvms`).

## Architecture

- `app/html/index.html` loads classic scripts directly: `i18n.js`, the vendored
  media-stream library and `mkvconcat.js` provide globals before `app.js` starts;
  `ptz.js` and `markers.js` consume `window.MicroVms` and subscribe synchronously to
  `microvms:mode` and `microvms:channel`. `app.js` draws the markers on the timeline;
  `markers.js` owns their data, the marker bar, search and the recording rule (ADR
  0034/0035).
- `app/service/` is the main program `microvms` (ADR 0032): FastCGI for
  `bookmarks.cgi` (viewer) and `bookmarks-edit.cgi` (operator), the marker store in
  `localdata/bookmarks.json`, and supervision of `microvms-stats`. `store.c` is plain libc
  and host-tested; keep platform code in `main.c`.
- `app/microvms-stats` writes the camera load to `/tmp/microvms/stats.json` every 3 s
  (RAM only). Keep it POSIX `sh` with builtins only.
- `app/html/stats.json` is a symlink to `/tmp/microvms/stats.json`; the Diagnostics view
  reads it through the web server.
- All business logic is in `app/html/app.js`; playback, export and the timeline share one
  state. ADR 0009 and ADR 0018 describe the timeline/export design.

## Invariants and pitfalls

- Edit `app/`, never the generated `build/` directory.
- The Dockerfile appends `?v=<manifest version>` to every local CSS/JS URL in
  `html/index.html`. ACAP serves static files with long cache headers; without this an
  update keeps the old `style.css`/`app.js` in the browser. Do not hardcode `?v=` in
  `app/`.
- The legacy `minivms.*` storage keys are intentional: same-origin preferences survive
  the rename to `microvms`.
- VAPIX `camera=N` is 1-based, while `Image.I#` is 0-based. Numbered recording sources are
  mapped only with evidence (`0` vs. the physical channel count). The gray timeline track
  allows explicit playback/export of one ambiguous recording by ID without assigning it to
  a channel; `Quad` is not a numbered channel.
- Dependabot tracks the Docker SDK image (patch updates only: the SDK line sets the
  AXIS OS floor, ADR 0033) and the GitHub Actions, not the vendored JavaScript; the Node
  version in the workflows is pinned and updated by hand.
- Marker writes need `X-Requested-With: microvms` (CSRF guard) and operator rights; the
  web server checks the rights per CGI from `manifest.json`. Do not add write operations
  to the `viewer` CGI.
- The app only touches action rules and configurations whose name starts with
  "Micro VMS marker"; it never stops a recording.
- The browser loads nothing from third parties; the app talks only to the camera's own
  origin.

## Tests

- `node --test tests/app.test.cjs` with Node 22 (no `npm install`) covers mocked VAPIX,
  playback/export logic and `markers.js`.
- `make -C tests/service` builds and runs the store tests with the host C compiler (with
  ASan/UBSan where available).
- A static preview needs mocked API responses; it does not verify streaming or export.
  Playback/export checks need a camera with recordings on configured SD/NAS storage.
- Camera smoke test: install/start the app and check storage, live view, archive jump,
  export (with and without audio, across a recording gap), snapshots, multi-channel tiles,
  PTZ with keyboard/joystick and the Diagnostics values. The full checklist is in the
  README ("Kameratest").

## Release

- Write `docs/release-notes/vX.Y.Z.md` first (user's point of view, German), including a
  `## Beim Update beachten` section ("Keine." if there are none), then run
  `./scripts/release.sh X.Y.Z`. The script checks the tree, notes, version and tag.
- Every release note includes the package-selection table (`_armv7hf`, `_aarch64`, both
  AXIS OS 11.11+).
- The tag starts `.github/workflows/release.yml`; it runs the CI checks, builds and
  publishes the `.eap` files, and fails if the tag and the version in `app/manifest.json`
  differ or the release notes are missing. Pushing `build/` artifacts is not needed.
- Changes to packaging, supported firmware or the install/update steps go into the upgrade
  notes.

## Architecture decisions

ADRs live in [`docs/adr/`](docs/adr/README.md), template `docs/adr/template.md`.

- Write an ADR when there were real alternatives or the reason is not obvious from the
  code. Add it to the index in the same commit.
- Accepted ADRs are not rewritten. A changed decision gets a new ADR; the old one gets
  `Status: superseded by NNNN`.
- Read the ADRs that touch an area before changing it.

## Conventions

- Language: code, comments, commit messages, `AGENTS.md` and new ADRs in English; README,
  release notes and UI in German and English (keep both dictionaries in sync). Existing
  German comments and ADRs 0001–0019 stay as they are (ADR 0020).
<!-- REUSE-IgnoreStart -->
- Every new source file starts with `SPDX-FileCopyrightText: <year> Michael Resch` and
  `SPDX-License-Identifier: EUPL-1.2`. Documentation and files without comment syntax are
  covered by `REUSE.toml`; `reuse lint` runs in CI.
<!-- REUSE-IgnoreEnd -->
- New shipped third-party code (vendored library, font, data set) goes into
  `THIRD_PARTY_NOTICES.md` with version, license and location of the license text. The
  vendored media-stream library stays MIT with its own license file; its notice must stay
  in the package.
- UI follows the shared design principles (ADR 0023): one text size (`var(--fs)`), one
  weight (`var(--fw)`), hierarchy through color, a token for both themes, and no
  third-party resources.
- Never commit `.env` or other secrets (API keys, tokens, passwords, private keys,
  certificates), build output, or real personal data. Personal data only when explicitly
  asked to; use made-up example data instead.
- Do not change behavior described in an accepted ADR without writing a new ADR.
