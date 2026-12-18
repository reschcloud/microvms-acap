# 0037 – Shorter recording duration for live markers

- Status: accepted
- Date: 2026-12-18

## Context

ADR 0035 lets an admin choose "none" or 1–60 minutes as the post duration of
the action rule that records on a live marker. For a short event at the door
or gate, one minute already records much more than needed: more storage, more
items in the archive and more work to find the relevant clip. The action API
takes `post_duration` in milliseconds, so any duration is possible; the limit
was only the UI (minute options).

## Decision

- The settings offer **30 seconds** in addition to none and 1, 2, 5, 10, 30 and
  60 minutes.
- The select values are seconds internally; the app writes
  `post_duration = seconds × 1000` and reads an existing rule back in seconds,
  so rules created with the old minute options still show the matching choice.
- Everything else stays as in ADR 0035: the same rule names, prefix, virtual
  input ports, 10 s pre-buffer, storage choice, admin-only setup and removal.

## Consequences

- A live marker can request a recording that ends after about 40 s (10 s
  pre-buffer + 30 s post duration).
- All existing action rules remain valid and are recognized unchanged.

## Alternatives considered

- **Free numeric input** – more typing and more invalid values for a rarely
  needed precision; a fixed choice is enough and stays one click.
- **Seconds as the only unit** – minute durations are the common case; keeping
  minute labels avoids mental conversion.
