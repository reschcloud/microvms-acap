# 0020 – Follow the reschcloud project standard 1.0, with deviations

- Status: accepted
- Date: 2026-12-09

## Context

All reschcloud apps follow one project standard
(<https://github.com/reschcloud/project-template/blob/main/STANDARD.md>): the same README
structure, AGENTS.md as the single source for agents, ADRs, EUPL-1.2 with REUSE, release
notes per version, an update check and shared design principles. Micro VMS already
followed large parts of it and contributed the calm-dashboard rules to the shared design
document. It is an ACAP app for an Axis camera, so the install/update contract for Docker
apps does not apply.

## Decision

Micro VMS follows the standard. These deviations are deliberate:

- **Language of existing code stays as it is.** Identifiers, comments and existing ADRs
  0001–0019 are partly German. New `AGENTS.md`, ADRs from 0020 on, workflow files and
  commit messages are English. README, release notes and UI stay German and English.
- **ADRs 0001–0019 keep their numbers, headers and wording.** Accepted ADRs are not
  rewritten.
- **Install and update happen in Axis Apps**, not through `setup.sh` or Compose (ADR
  0022). There is no reverse proxy, no `.env` and no automatic rollback; reinstalling an
  older `.eap` is the rollback.
- **The update check runs in the browser** (ADR 0017), because the camera often has no
  internet access and the `microvms` process deliberately stays minimal.
- **Storage keys keep the `minivms.` prefix** so same-origin preferences survive the
  rename to `microvms`.
- **The theme is applied by a small inline script** in `index.html` instead of an external
  `theme.js`: the ACAP page has no strict CSP, and the inline script avoids a flash of the
  wrong theme.
- **Icons are own inline SVG drawings**, not Material Design Icons. They are few and
  specific to the camera UI (ADR 0023).
- **`LICENSE` exists twice**: at the repository root for GitHub and in `app/` because
  `acap-build` packs it into the `.eap`. `LICENSES/EUPL-1.2.txt` is the REUSE copy.
- **Releases publish several packages**: one Native SDK package for AXIS OS 12.11+ and
  ACAP-3 packages for AXIS OS 9.70–10.x and experimental 8.x (ADR 0019).

## Consequences

The standard's Docker rules (setup.sh, `compose.yaml`, health endpoint, server-side update
check) do not apply. Everything else — README order, AGENTS.md, ADRs, licensing, release
notes and design tokens — is binding.

## Alternatives considered

- **Keep the app as it was** – the README lacked Quickstart/Update at the top and the
  licensing setup was incomplete.
- **Copy the Docker contract anyway** – there is no server and no container to update on
  the camera.
