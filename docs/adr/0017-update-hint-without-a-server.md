# ADR 0017: Update hint without a server

**Status:** Accepted, implemented (2026-11-30)

## Context

The app is installed from GitHub releases (`reschcloud/microvms-acap`, tag
`v<version>`) via Axis Apps. Users had no way to notice a newer release from
inside the app. The camera itself often has no internet access, and building an
update check into `app/microvms` would add a network client, a scheduler, and a
state file to a process that deliberately only keeps the app in the Running
state.

## Decision

- The **browser** checks the GitHub release API, not the camera:
  `GET https://api.github.com/repos/reschcloud/microvms-acap/releases/latest`.
  It runs on startup and when the settings sheet is opened, but at most **once
  per day** (timestamp in `localStorage`), even when the request fails, so a
  camera behind a blocked network does not produce a request on every reload.
- The response is cached (`minivms.updateLatest`), so the hint appears
  immediately on later loads without another request. The tag is compared
  numerically with `APP_VERSION` from the build (`?v=<manifest version>`):
  `0.10` is newer than `0.9`. A build without a version (local preview) never
  checks.
- When a newer release exists, a small dot appears on the settings button in the
  topbar and the settings sheet shows "New version x.y.z available" with a link
  to the release page. The dot is `aria-hidden`; the text is the discoverable
  information. Nothing is shown when the app is current.
- The request uses `credentials: 'omit'` and `referrerPolicy: 'no-referrer'`,
  and never sends the camera hostname to GitHub through a referrer. Failures,
  CORS rejections and rate limits stay silent.
- There is no auto-update and no install button: installation remains in Axis
  Apps, and the hint only points at the release.

## Consequences

- The client machine (not the camera) needs internet access; in isolated
  networks the hint never appears, by design.
- GitHub sees the client's IP address once per day per browser profile; that is
  the accepted cost of a serverless check.
- Only the latest non-prerelease release is considered, and only the version
  number is compared — a release with the same version but different commit is
  not flagged.
- If a "check now" button is ever wanted, it must respect the same daily cap or
  explicitly bypass it with a visible action.
