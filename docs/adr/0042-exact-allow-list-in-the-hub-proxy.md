# 0042 – The Hub proxy forwards only exactly described calls

- Status: accepted
- Date: 2026-12-23

## Context

The VAPIX proxy (ADR 0038) runs every call with the admin account the Hub has on the
external camera. Its allow-list compared path prefixes, refused only a literal `..` and
looked for the first `"method"` anywhere in a JSON body. A code review showed that a
viewer could leave the list: a double-encoded `%2e%2e` is normalized by libcurl to a
different CGI, and a nested `"method"` hides a writing one. Reads needed no CSRF header,
and the camera's own `Content-Type` was served under the Hub's origin.

## Decision

- `service/proxy.c` holds one table with the exact path, method, query keys, role and
  response type of every reachable endpoint. Everything else is refused: `%`, `\` and `#`
  in the path, unknown or repeated query keys, parameter groups other than `Image` and
  `Properties`. libcurl sends the checked path unchanged (`CURLOPT_PATH_AS_IS`).
- JSON APIs get a request body written by the service, never the browser's. Only the
  action-rule SOAP call of an admin forwards its body.
- Every `vapix.cgi` request needs `X-Requested-With: microvms`, reads included.
- The browser gets the content type from the table. A file endpoint that answers with
  XML, HTML, JSON or text is reported as an error.
- Passwords go out as Digest over HTTP. Over HTTPS, Basic stays allowed.

## Consequences

- A new call from the UI needs a table entry and a case in `tests/service/test_proxy.c`.
- The `microvms` account keeps its admin rights; the table is what limits a viewer.
- A camera reached over HTTPS whose certificate nobody checks could still ask for Basic
  and read the password. Certificate pinning (ADR 0038) remains the way to close that.

## Alternatives considered

- **Digest only** – AXIS OS 12.1 and newer offer only Basic over HTTPS by default
  (`Network.HTTP.AuthenticationPolicy=Recommended`), so those cameras would be locked out.
- **Decode and normalize the path before checking** – two normalizers (ours and
  libcurl's or the camera's) can disagree again; refusing encoded paths cannot.
- **Parse the JSON body and check the top-level method** – duplicate keys are read
  differently by different parsers; the UI needs no variable part.
