# 0023 – Follow the shared design principles, with deviations

- Status: accepted
- Date: 2026-12-09

## Context

The reschcloud web apps share users and a visual language. Micro VMS contributed its calm
dashboard rules to DESIGN.md (ADR 0013). Some rules assume a strict-CSP web app or the
Material Design Icons set; the ACAP page and the camera UI differ.

## Decision

- The UI follows DESIGN.md of the project template
  (<https://github.com/reschcloud/project-template/blob/main/DESIGN.md>): calm main view,
  one text size (`var(--fs)`, 15 px), one weight (`var(--fw)`, 600), one accent, status
  colors only for state, Auto/Light/Dark, German and English, no third-party resources.
- Deviations of this app:
  - **Own inline SVG icons instead of Material Design Icons.** The few icons are specific
    to the camera UI and drawn as SVG paths; no icon font or CDN.
  - **The theme is applied by an inline script** before the first paint, not by an
    external `theme.js`: the ACAP page has no strict CSP and an extra request would delay
    the theme.
  - **Storage keys use the legacy `minivms.` prefix** (`minivms.theme`, …), not
    `microvms.*`, so preferences survive the rename on the same camera origin.
  - **The timeline canvas draws with `FONT_PX`/`FONT_WEIGHT`** from `app.js`; these must
    match `--fs`/`--fw` in `style.css`.
  - **Phones (`max-width: 760px`) always use the auto grid** with the tile pager and drop
    non-core controls; the transport bar is fixed at the bottom.

## Consequences

New UI elements use the existing tokens; a new color needs a token for both themes. New
icons are added as inline SVG and follow the same size and color rules as text.

## Alternatives considered

- **Adopt Material Design Icons** – would add a build step and a third-party license for a
  handful of camera-specific symbols.
