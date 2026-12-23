# 0046 – Every Hub uses its own account on external cameras

- Status: accepted
- Date: 2026-12-23

## Context

ADR 0038 creates the account `microvms` on an external camera and replaces an existing one
of that name. When a second Hub added the same camera, the first one lost its access. An
attempt that failed after creating the account left an admin account behind.

## Decision

- The account is `microvms` plus six hexadecimal digits that belong to this Hub
  (`localdata/hub-id`), at most 14 characters. Sources added earlier keep `microvms`.
- When adding fails after the account was created, the account is removed again while the
  root login is still at hand.
- A camera whose address is already configured is refused as `duplicate`.
- "Test" reads channels and features again and repeats a failed NTP setup, as ADR 0039
  intended. Values that cannot be read stay as they were.

## Consequences

- Two Hubs can use the same camera. Its NTP server is still the Hub that was set up last.
- Removing a source leaves the account on the camera, as before: the Hub does not keep the
  root login. Adding the camera to the same Hub again replaces that account.

## Alternatives considered

- **Keep one shared account and its password** – Hubs cannot read each other's password.
