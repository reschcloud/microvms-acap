# 0045 – The Hub's NTP server tells how good its clock is

- Status: accepted
- Date: 2026-12-23

## Context

The Hub is the only time source of the cameras it added (ADR 0040). Its answers always
said "stratum 1, synchronized", even right after a power loss with a clock in the past.
The cameras then took over the wrong time, and recordings ended up in the wrong place on
the timeline.

## Decision

- Stratum 3 when the kernel reports a synchronized clock, else stratum 10 with a larger
  dispersion: the usual way to say "local clock, use it if there is nothing better".
- No answer while the clock is before 2026-01-01; the cameras then keep their own time.
- The service logs when this state changes.

## Consequences

- Cameras in a network without any other time source still follow the Hub.
- Some systems never tell the kernel that the clock is synchronized. The Hub then says
  stratum 10 although its time is right; the cameras use it all the same.

## Alternatives considered

- **Refuse without confirmed synchronization** – breaks isolated networks and the systems
  above.
