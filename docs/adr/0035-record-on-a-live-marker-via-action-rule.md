# 0035 – Record on a live marker through an action rule

- Status: accepted, duration choices extended by 0037
- Date: 2026-12-17

## Context

A marker set in the live view should start a recording of that channel for a set
time. ADR 0011 decided that the app does not create, change or delete
recordings. `record/record.cgi`/`stop.cgi` would need a timer in the app and are
removed in AXIS OS 13. On AXIS OS 12.11.77 the action API offers
`com.axis.action.fixed.recording.storage` (pre and post duration, storage);
operators may pulse a virtual input, only admins may read or change action rules.

## Decision

- An admin chooses the duration in the settings (none, 1–60 minutes). The app then
  replaces its own action configurations and rules, found by the name prefix
  "Micro VMS marker": one per channel, triggered by virtual input `33 − channel`
  (channel 1 = input 32), recording `camera=N` with 10 s pre-buffer and the chosen
  post duration to the SD card or else the first usable disk. "None" removes
  them. Rules or actions with other names are never touched.
- A live marker pulses (activate, deactivate) the channel's virtual input before
  the marker is written. The camera records and stops on its own; the app keeps
  no timer and never stops a recording.
- This supersedes the recording part of ADR 0011 ("the app does not create …
  recording"). Continuous recording profiles stay AXIS OS's business.

## Consequences

- The recording survives a closed browser and an app restart.
- The pre-buffer also catches the seconds before the click.
- Without the admin setup a live marker still pulses the input, which does
  nothing unless someone else uses virtual inputs 32 and below for their own
  rules; the settings name the ports.
- Whether re-triggering during a running recording extends it depends on AXIS OS;
  it is not verified yet (the test camera had no storage).

## Alternatives considered

- **`record.cgi` + timer in the camera service** – deprecated API, removed in
  AXIS OS 13, and the service would need VAPIX credentials.
- **`unlimited.recording.storage` while the input is active** – needs a timer to
  deactivate the input.
- **Adding/removing continuous recording profiles** – changes the camera's
  recording setup, which ADR 0011 rightly keeps out of the app.
