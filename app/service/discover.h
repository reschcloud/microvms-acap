/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Axis camera discovery for the Hub (ADR 0039): SSDP/UPnP M-SEARCH and raw
 * mDNS queries on the local network, modelled on the neighbouring
 * ip-tool-for-axis project. Pure POSIX; parsers are host-tested.
 */
#ifndef MICROVMS_DISCOVER_H
#define MICROVMS_DISCOVER_H

#include <stddef.h>

#define DISCOVERY_MAX 32
#define DISCOVERY_MDNS_MAX 16

typedef struct {
    char ip[64];
    int port;
    char source[8];            /* "ssdp" or "mdns" */
    char name[96];
    char model[96];
    char serial[32];
    char location[256];
} discovered;

typedef struct {
    discovered items[DISCOVERY_MAX];
    size_t count;
} discovered_list;

typedef struct {
    char instance[DISCOVERY_MDNS_MAX][256];
    char service[DISCOVERY_MDNS_MAX][32];
    char label[DISCOVERY_MDNS_MAX][96];
    char serial[DISCOVERY_MDNS_MAX][32];
    char target[DISCOVERY_MDNS_MAX][256];
    char ip[DISCOVERY_MDNS_MAX][64];
    int port[DISCOVERY_MDNS_MAX];
    int src_ip[DISCOVERY_MDNS_MAX][4];
    int has_src_ip[DISCOVERY_MDNS_MAX];
    int has_ip[DISCOVERY_MDNS_MAX];
    size_t count;
} discovery_mdns_state;

void discovery_init(discovered_list *list);
void discovery_scan(discovered_list *list);

/* Parsers shared with the host tests. */
int discovery_parse_ssdp(const char *msg, size_t len, char *location, size_t location_len);
int discovery_parse_rootdesc(const char *xml, size_t len, discovered *out);

void discovery_mdns_init(discovery_mdns_state *state);
int discovery_mdns_parse(discovery_mdns_state *state, const unsigned char *buf, size_t len,
                         const char *src_ip);
void discovery_mdns_collect(const discovery_mdns_state *state, discovered_list *list);

#endif
