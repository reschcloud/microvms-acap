# ADR 0016: Global shortcuts, contextual PTZ keys, and joystick control

**Status:** Accepted, implemented (2026-11-30); PTZ keys superseded by 0029

## Context

The app is used from a control room: a keyboard and an Axis USB joystick
(AXIS TU9001/TU9002, a HID gamepad with pan/tilt axes and a twist grip) sit next
to the camera. The earlier shortcut set mixed global keys with PTZ keys that
only worked while the PTZ card was open and needed `Alt`. That collided with
video-editor habits (`S` snapshot, `A` auto grid, `E` export) and made camera
movement depend on which window was open, while a click on a tile could steer a
camera unintentionally.

## Decision

- The global shortcuts are exactly: `Space`/`K` (pause), `J`/`L` (±5 s,
  `Shift` ±30 s), `1` `2` `4` `6` (grid), `+`/`-` (timeline zoom), `Esc`, `?`.
  Everything else (`A`, `F`, `S`, `E`, `T`, `P`/`N`, arrow keys) is removed as a
  shortcut; those actions stay on their buttons.
- PTZ keys are contextual, not global: `W` `A` `S` `D` and the arrow keys pan,
  `Q`/`E` zoom out/in, and the wheel over the picture zooms onto the pointer.
  They act whenever a PTZ-capable tile is selected and the view is live, with or
  without the PTZ card. A click into the picture (center) and a dragged frame
  (area zoom) still need the card open, so selecting a tile never moves a camera.
- The tile selection can be empty: `Esc` drops it once help, the settings,
  the export selection and fullscreen are closed; a click into the empty grid
  does the same. Phones always keep one selected tile, and so does a view with a
  single camera in it (`1`-up, auto grid with one channel, or a zoomed tile):
  there is nothing to park, so the camera stays selected. Without a selection
  the PTZ keys, the wheel and the joystick send nothing, and no tile is
  highlighted.
- A connected gamepad/joystick steers the selected tile: first two axes pan, the
  twist axis zooms (non-standard mapping, e.g. Axis); on standard-mapped pads the
  right stick's Y axis zooms. Polling runs only while a PTZ tile is selected and
  a pad is connected. Pan and zoom keep separate stop state, so releasing one
  never leaves the other axis moving. After a blur the stick must return to rest
  before it steers again.

## Consequences

- The keyboard is predictable for playback (J/K/L) and for cameras (WASD): no
  key has two meanings depending on a card being open.
- Deselecting is the deliberate way to park the camera controls; the mouse can
  deselect without leaving fullscreen, and `Esc` works when nothing else is open.
  In a single-camera view this park position does not exist: a stray key or a
  deflected joystick still steers the camera there. That is accepted, because
  with one camera the keyboard is the normal control path; the PTZ card's
  speed, the live-only gate and the channel's PTZ support still bound it.
- Timeline keyboard navigation is limited to J/L; arrow keys belong to PTZ.
- Joystick support depends on the browser's Gamepad API: the controller only
  appears after the first button press, and the first connected pad wins.
- Touch has no joystick equivalent; the PTZ card pad remains the mobile path.
