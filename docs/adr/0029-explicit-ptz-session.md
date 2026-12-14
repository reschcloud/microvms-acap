# 0029 – An explicit PTZ session per tile

- Status: accepted
- Date: 2026-12-14

## Context

The PTZ card opened over the lower edge of the tile picture and stayed there until
the card button was clicked again, the selected tile changed or the archive started.
It covers a large part of the live picture, yet steering by keys, wheel or joystick
needed it only for clicks into the picture; closing it ended PTZ completely. With
several tiles, every tile selection silently moved the PTZ keys to that tile's
camera (ADR 0016), so the controlled camera changed without an explicit act. A
control-room operator wants the opposite: set a camera up, fold the menu away, keep
steering that camera — also while looking at another tile — until control is given
up deliberately.

## Decision

- Clicking a tile's PTZ button **arms a session** on that tile: its channel becomes
  the PTZ target, the button turns yellow and the card opens. Clicking the yellow
  button while the card is folded opens it again; clicking it while the card is open
  folds the card away and keeps the session.
- **Steering folds the card away.** Any click outside the card (a picture click still
  centers first), a PTZ key, the wheel over the picture or joystick movement hides
  the card without ending the session. `Esc` does the same.
- **The session outlives the card and the tile selection.** Keys, wheel and joystick
  steer the armed tile whether or not it is the selected tile; selecting, deselecting,
  entering the archive and returning, and layout changes that keep the tile visible
  leave it armed.
- **The session ends only through** (a) arming PTZ on another tile, (b) the card's
  "End PTZ" button, or (c) the armed tile losing PTZ: hidden by the layout, emptied,
  switched to a channel without PTZ commands, or the user losing PTZ rights. It stays
  live-gated: in the archive the button stays yellow, but nothing steers.
- A click into the picture (center) and the dragged frame still need the open card.
  The card's rows follow the channel's commands; presets reload when a session arms.
- The yellow button uses the export yellow with the dark export ink, so it reads in
  both themes; the short-lived input ring (500 ms after the last input) stays.

## Consequences

- The card no longer blocks the picture during steering, and a camera can be steered
  without any menu in view.
- An operator must arm PTZ once; keys no longer act on whatever tile happens to be
  selected. That prevents accidental camera movement from a stray key or a click.
- Keys can steer a camera while another tile is selected; the yellow button marks the
  armed camera, and the help text names the arming step.
- A hidden tile (layout change, phone pager, 1-up zoom on another tile) and a channel
  without PTZ end the session implicitly. That is a safety path: there is nothing to
  steer, and a hidden tile has no button to show the state.
- ADR 0016's rule "PTZ keys act whenever a PTZ-capable tile is selected" no longer
  holds; its global shortcuts and joystick mapping stay unchanged.

## Alternatives considered

- **Keep the contextual keys and only fold the card** – closing the card would still
  end the session, and the first tile click would silently re-target the keys.
- **Keep the session but require the armed tile to stay selected** – control would
  quietly pause as soon as the operator looks at another camera, with no visible end.
- **A floating mini toolbar instead of the card** – still covers the picture and adds
  a second PTZ surface to maintain.
- **A toggle in the diagnostics/settings instead of the tile** – arming belongs to
  the camera it controls; a global switch would need a separate target selection.
