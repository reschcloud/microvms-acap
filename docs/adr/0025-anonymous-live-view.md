# 0025 – Without a login the app shows what the camera allows, without login dialogs

- Status: accepted
- Date: 2026-12-11

## Context

AXIS OS can allow anonymous viewing. The camera then serves the live stream without a
login and, depending on the device, more: on an Axis intercom the camera's own web pages
show recordings to anonymous visitors. The app assumed a logged-in user. It also could
not be opened without one, because ACAP web content is admin-only by default.

A request sent with credentials that gets a 401 makes the browser show its login dialog,
so an anonymous visitor would see dialogs right after opening the page. JavaScript cannot
ask the browser whether it holds a login for the camera. Whether a recording list answers
says nothing about a login either: on a camera that allows it anonymously, it answers
everybody.

## Decision

- `app/manifest.json` sets `httpConfig` `{"type": "directory", "access": "viewer"}`, so
  every camera user and, with anonymous viewing on, every visitor can open the app. The
  ACAP-3 packages (`legacy/package.conf.in`) have no such setting and stay as they are.
- The app shows what the camera allows the visitor. It does not hide anything the camera
  allows, and does not try to protect anything: the camera's rights are the protection.
- At startup, before any other camera request, `detectAccess()` decides between `user`
  and `anonymous` by the user the camera reports (`/axis-cgi/usergroup.cgi`):
  1. `ping.txt` without credentials (`credentials: 'omit'`). Not OK: the page needs a
     login, so the visitor is logged in, and the app behaves as before.
  2. `usergroup.cgi` without credentials, then with them. A different answer means
     `user`. When the request without credentials is refused, the one with credentials
     is only sent with a hint of a login (opened from the camera's own pages, or the
     login button was used here before: `minivms.login`), because it opens a dialog when
     no login is there.
- An anonymous page sends every request without credentials, so no 401 opens a dialog.
  Refused requests behave as for a user without that right: storage shows "not
  readable", PTZ stays hidden.
- The archive (playback, timeline, export) shows when the camera lists recordings
  without credentials (`record/list.cgi`); otherwise those controls are hidden and their
  code paths return early.
- An anonymous page shows **Anmelden / Log in**. It sends requests in `/axis-cgi/` with
  credentials that anonymous visitors are refused (`usergroup.cgi`, `network_settings.cgi`,
  `pwdgrp.cgi`), which brings up the browser's login dialog, and then checks the reported
  user again. Only a changed user counts as a login; the app remembers it and reloads.

## Consequences

- Cameras without anonymous viewing see one extra request at startup. Viewers and
  operators can now open the app; before, only admins could. The whole `html` directory is
  readable at viewer level, including `stats.json` (camera load, not sensitive).
- What anonymous visitors see in the app matches what they could fetch from the camera
  anyway. Whoever wants to keep recordings private has to restrict the camera, not the app.
- A logged-in user whose browser does not send its login to `usergroup.cgi` lands in the
  anonymous view and has to click **Anmelden** once.
- The detection rests on camera behavior that the mock tests cannot prove. The camera
  test checks it with anonymous viewing on and off.

## Alternatives considered

- **Always live only without a login** – hides an archive the camera hands out anyway, so
  it protects nothing and only suggests protection.
- **Treat an answering archive as a login** – on a camera that lists recordings
  anonymously, every visitor counts as logged in and later requests open dialogs.
- **Ask with credentials and accept the dialog** – every anonymous visitor would get a
  login dialog at startup.
- **Read `root.System.BoaProtViewer`** – says whether anonymous viewing is on, not whether
  this browser is logged in.
