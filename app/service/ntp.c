/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 */
#define _GNU_SOURCE
#include "ntp.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/timex.h>
#include <syslog.h>
#include <time.h>
#include <unistd.h>

#define NTP_EPOCH_OFFSET 2208988800ULL

static void put_u32(unsigned char *p, uint32_t v) {
    p[0] = (unsigned char)(v >> 24);
    p[1] = (unsigned char)(v >> 16);
    p[2] = (unsigned char)(v >> 8);
    p[3] = (unsigned char)v;
}

static void put_timestamp(unsigned char *p, int64_t now_ms) {
    uint64_t seconds = (uint64_t)(now_ms / 1000) + NTP_EPOCH_OFFSET;
    uint64_t frac = ((uint64_t)(now_ms % 1000) * 0x100000000ULL) / 1000ULL;
    put_u32(p, (uint32_t)(seconds & 0xffffffffULL));
    put_u32(p + 4, (uint32_t)(frac & 0xffffffffULL));
}

int ntp_build_response(const unsigned char *req, size_t len, int64_t now_ms, int synced,
                       unsigned char out[NTP_PACKET_LEN]) {
    if (!req || !out || len < NTP_PACKET_LEN) return 0;
    unsigned mode = req[0] & 0x7;
    if (mode != 3 && mode != 1) return 0;   /* client or symmetric active */
    if (now_ms < NTP_PLAUSIBLE_MS) return 0;
    memset(out, 0, NTP_PACKET_LEN);
    out[0] = 0x24;              /* LI 0, version 4, mode 4 (server) */
    out[1] = synced ? NTP_STRATUM_SYNCED : NTP_STRATUM_LOCAL;
    out[2] = req[2] < 6 ? 6 : req[2];   /* poll */
    out[3] = 0xec;              /* precision 2^-20 */
    put_u32(out + 8, synced ? 0x00000800U : 0x00010000U);  /* root dispersion 31 ms / 1 s */
    put_u32(out + 12, 0x7f7f0101U);    /* reference id 127.127.1.1: local clock */
    put_timestamp(out + 16, now_ms);
    memcpy(out + 24, req + 40, 8);     /* originate = client transmit */
    put_timestamp(out + 32, now_ms);
    put_timestamp(out + 40, now_ms);
    return 1;
}

int ntp_server_open(int port) {
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return -1;
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof addr);
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons((uint16_t)port);
    if (bind(fd, (struct sockaddr *)&addr, sizeof addr) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* Does the kernel say that something keeps this clock right? */
static int clock_synced(void) {
    struct timex tx;
    memset(&tx, 0, sizeof tx);
    int state = adjtimex(&tx);
    return state >= 0 && state != TIME_ERROR && !(tx.status & STA_UNSYNC);
}

void *ntp_server_loop(void *fd_arg) {
    int fd = *(int *)fd_arg;
    unsigned char req[128], out[NTP_PACKET_LEN];
    int last = -1;
    for (;;) {
        struct sockaddr_storage from;
        socklen_t fromlen = sizeof from;
        ssize_t n = recvfrom(fd, req, sizeof req, 0, (struct sockaddr *)&from, &fromlen);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        int64_t now = now_ms();
        int state = now < NTP_PLAUSIBLE_MS ? 0 : clock_synced() ? 2 : 1;
        if (state != last)
            syslog(state ? LOG_INFO : LOG_WARNING, "NTP server: %s", state == 2 ? "clock is synchronized"
                   : state ? "clock not confirmed by the system, serving it as local clock"
                   : "clock was never set, not answering");
        last = state;
        if (!ntp_build_response(req, (size_t)n, now, state == 2, out)) continue;
        sendto(fd, out, NTP_PACKET_LEN, 0, (struct sockaddr *)&from, fromlen);
    }
    return NULL;
}
