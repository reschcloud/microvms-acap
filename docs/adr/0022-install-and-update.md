# 0022 – Install and update the `.eap` through Axis Apps

- Status: accepted; package selection superseded by 0031
- Date: 2026-12-09

## Context

An ACAP app is installed by the camera's own app manager. There is no server, no Docker
container and no installer script that could pull a release. Axis Apps accepts an `.eap`
upload and starts or stops the app. AXIS OS 12.11+, 9.70–10.x and older 8.x need different
package formats.

## Decision

- Installation: download the matching `.eap` from the
  [release page](https://github.com/reschcloud/microvms-acap/releases), upload it in the
  camera web UI under **Apps → Add app**, then start it and open
  `/local/microvms/index.html`. On signed firmware, unsigned apps must be allowed first.
- Package selection: `_all` for AXIS OS 12.11+, `_armv7hf_os9`/`_aarch64_os9` for AXIS OS
  9.70–10.x, `_armv7hf_os8exp`/`_aarch64_os8exp` for older ACAP 2 (experimental).
  `os9`/`os8exp` are firmware targets, not version parts; all packages carry the same app
  version.
- Update: upload the new `.eap` the same way. Nothing is installed automatically. The app
  checks GitHub once per day in the browser and shows a hint with a link to the release
  (ADR 0017).
- Rollback: uninstall the new version and install the previous `.eap`; recordings stay in
  AXIS OS storage and are not touched by the app.
- The release workflow builds and attaches all packages before it creates the GitHub
  release, so `releases/latest` never points at a release without artifacts.

## Consequences

The user needs a `.eap` and access to Axis Apps; there is no update command and no
automatic backup. The README's Quickstart and Update sections describe exactly these
steps.

## Alternatives considered

- **A server-side updater on the camera** – ACAP does not allow an app to replace itself,
  and it would need network access the camera often does not have.
