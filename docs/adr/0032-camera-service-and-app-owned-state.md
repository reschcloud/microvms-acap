# 0032 – A camera service for app-owned state

- Status: accepted
- Date: 2026-12-17

## Context

ADR 0001 kept Micro VMS browser-only: static files, no own server, a shell
process only to keep the app Running. Markers (ADR 0034) must be shared by every
browser and survive reloads, so they cannot live in `localStorage`. Camera
parameters (`paramConfig`) were considered, but a parameter is a size-limited
string and every write is persistent configuration.

Checked on an AXIS Q2101-TE with AXIS OS 12.11.77 (2026-12-17):

- A FastCGI program declared in the manifest (`httpConfig` type `fastCgi`) is
  served under `/local/<app>/<name>.cgi`. The camera's web server enforces the
  access level per CGI: a viewer gets 401 on an `operator` CGI, an anonymous
  request gets 401 on a `viewer` CGI. `REMOTE_USER` and `USER_GROUPS` reach the
  program.
- The app's `localdata` directory is writable (temp file + rename works) and
  survives an app update.
- AXIS OS 12 refuses a shell script as the main program of a legacy package
  (`elflibcheck failed … invalid ELF header`).

## Decision

- The app's main program `microvms` is a small C service (`app/service/`), built
  with libfcgi from the ACAP Native SDK. It
  - serves `bookmarks.cgi` (`viewer`, list) and `bookmarks-edit.cgi` (`operator`,
    create/update/delete/prune) over FastCGI, one request at a time;
  - keeps the markers in `localdata/bookmarks.json`, versioned, written
    atomically (temp, fsync, rename) and only on a change;
  - starts and supervises `microvms-stats` (the former shell process) for the
    Diagnostics view.
- Access control is the web server's, per CGI. Write requests must carry
  `X-Requested-With: microvms`; a cross-site form cannot set it without a CORS
  preflight, which the camera does not grant.
- An unreadable store file is moved aside (`bookmarks.json.broken-<time>`), never
  overwritten. A file of a newer schema version counts as unreadable.
- Limits: 2000 markers, 1000 bytes of UTF-8 text each, 8 KiB per request.
- The browser stays the user interface and still talks only to the camera's own
  origin. This replaces the "no own server/process" part of ADR 0001.

## Consequences

- The package is no longer architecture `all`: one `.eap` per architecture
  (ADR 0033).
- The store logic is plain libc and tested on the host (`make -C tests/service`);
  the FastCGI front end only on a camera.
- Markers are kept in flash; writes happen only on user actions and pruning.
- Packages without the service (older releases) simply show no marker UI.

## Alternatives considered

- **Camera parameters (`paramConfig`)** – no binary needed, but size-limited
  strings, a configuration write per change and no per-operation access level.
- **Reverse proxy to an own HTTP server** – more code, a listening port, same
  result as FastCGI.
- **`localStorage`** – per browser; markers must be shared.
