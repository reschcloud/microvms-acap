# 0021 – License under EUPL-1.2

- Status: accepted
- Date: 2026-12-09

## Context

Micro VMS was published under AGPL-3.0-only up to 0.7.3; from 0.7.4 it uses the EUPL-1.2.
The shared standard requires the EUPL-1.2 for all reschcloud apps and a REUSE-compliant
license header on every source file. The app ships one MIT-licensed third-party library.

## Decision

- Micro VMS is licensed under the EUPL-1.2. `LICENSE` (repository root) and
  `app/LICENSE` (packed into the `.eap`) contain the full text; `LICENSES/EUPL-1.2.txt`
  is the REUSE copy. Keep the three copies identical.
<!-- REUSE-IgnoreStart -->
- Every source file carries `SPDX-FileCopyrightText` and
  `SPDX-License-Identifier: EUPL-1.2`. Files without comment syntax are covered by
  `REUSE.toml`. CI runs `reuse lint`.
<!-- REUSE-IgnoreEnd -->
- Third-party code shipped in the `.eap` is listed in `THIRD_PARTY_NOTICES.md` with
  version, license and location of its license text. The vendored media-stream library
  stays MIT; its license file remains in the package.

## Consequences

A new dependency must be license-compatible with the EUPL and added to the notices before
it is shipped. Earlier releases keep their AGPL-3.0-only license.

## Alternatives considered

- **Stay on AGPL-3.0-only** – the shared standard and the existing 0.7.4+ releases use
  the EUPL.
