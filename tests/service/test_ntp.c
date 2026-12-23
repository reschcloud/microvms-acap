/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 */
#include "../../app/service/ntp.h"

#include <stdio.h>
#include <string.h>

static int failures;
#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #cond); failures++; } } while (0)

int main(void) {
    unsigned char req[NTP_PACKET_LEN] = {0}, out[NTP_PACKET_LEN];
    req[0] = 0x23;                    /* version 4, client */
    req[40] = 0x12; req[41] = 0x34; req[42] = 0x56; req[43] = 0x78;
    req[44] = 0x9a; req[45] = 0xbc; req[46] = 0xde; req[47] = 0xf0;
    CHECK(ntp_build_response(req, sizeof req, 1790000000000LL, 1, out));
    CHECK(out[0] == 0x24 && out[1] == NTP_STRATUM_SYNCED);
    CHECK(memcmp(out + 24, req + 40, 8) == 0);
    /* 1790000000 + 2208988800 = 0xee5bba00 */
    CHECK(out[40] == 0xee && out[41] == 0x5b && out[42] == 0xba && out[43] == 0x00);
    CHECK(out[2] == 6);
    CHECK(ntp_build_response(req, sizeof req, 1790000000000LL, 0, out) && out[1] == NTP_STRATUM_LOCAL);
    CHECK(!ntp_build_response(req, sizeof req, 86400000LL, 1, out));     /* clock never set */
    CHECK(!ntp_build_response(req, 10, 1790000000000LL, 1, out));
    req[0] = 0x24;                    /* server packet: ignored */
    CHECK(!ntp_build_response(req, sizeof req, 1790000000000LL, 1, out));
    if (failures) { fprintf(stderr, "%d check(s) failed\n", failures); return 1; }
    puts("ntp tests passed");
    return 0;
}
