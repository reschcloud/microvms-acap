/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Minimal SNTP server of the Hub (ADR 0039): external cameras synchronize their
 * clocks to the Hub camera. The packet builder is pure and host-tested.
 */
#ifndef MICROVMS_NTP_H
#define MICROVMS_NTP_H

#include <stddef.h>
#include <stdint.h>

#define NTP_PACKET_LEN 48

/* No answer before this time (2026-01-01): the Hub's clock was never set. */
#define NTP_PLAUSIBLE_MS 1767225600000LL
/* What the Hub claims to be: a server behind another one, or an unchecked local clock
 * that cameras use only because there is no better one (ADR 0045). */
#define NTP_STRATUM_SYNCED 3
#define NTP_STRATUM_LOCAL 10

/* Builds a server reply for a client request; returns 0 if there is nothing to answer. */
int ntp_build_response(const unsigned char *req, size_t len, int64_t now_ms, int synced,
                       unsigned char out[NTP_PACKET_LEN]);

/* Opens a UDP socket bound to port; returns fd >= 0 or -1. */
int ntp_server_open(int port);

/* Serves NTP requests on fd forever (run in a thread). */
void *ntp_server_loop(void *fd_arg);

#endif
