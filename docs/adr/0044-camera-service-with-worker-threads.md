# 0044 – The camera service answers requests side by side

- Status: accepted
- Date: 2026-12-23

## Context

The camera service (ADR 0032) handled one FastCGI request at a time. That was fine for
markers. Since it is also the Hub (ADR 0038), one external camera that hangs, one export
or one discovery scan held up everything else: markers, stream tokens and, worst, a PTZ
stop. Every call also opened a new TLS connection to the external camera.

## Decision

- **Workers:** twelve threads with 512 KB stack accept and answer requests. The stores,
  the status and the transfer list are guarded by one mutex that is never held during a
  camera call; a call works on its own copy of the source.
- **Limits:** at most six calls to one camera at a time (a seventh waits up to 2 s) and
  two exports in total; beyond that the answer is 503 `busy`. Setting up or testing a
  source and discovery run one at a time.
- **Unreachable cameras:** when no connection came about, further calls to that camera are
  answered with 504 at once for 10 s, then one call tries again. PTZ always tries.
- **Connections:** up to eight idle curl handles keep their connection for the next call
  to the same camera; the login is wiped from the handle in between.
- **End:** SIGTERM ends running camera calls; the process leaves after 3 s at the latest
  and never in the middle of writing a store.
- **Log:** failed and slow calls (over 2 s) and changes between online and offline,
  instead of one line per call. This refines ADR 0041 for the proxy; stream tokens and
  file transfers are still logged one by one.

## Consequences

- The memory in use grows by the calls that really run in parallel, not by the number of
  workers; the C library is limited to two heaps.
- New code in `main.c` has to take the lock for shared data and must not keep it while
  talking to a camera. `make -C tests/service` runs parallel calls; the same test built
  with `-fsanitize=thread` finds missing locks.

## Alternatives considered

- **One event loop with the curl multi interface** – saves threads, but turns every
  multi-step sequence such as adding a camera into a state machine.
- **Several processes** – the FastCGI front end supports it, but the stores would need
  file locks and every process its own copy.
- **Only shorter timeouts** – an export still blocks everything for minutes.
