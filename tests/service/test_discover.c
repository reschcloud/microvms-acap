/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 */
#include "../../app/service/discover.h"

#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int failures;
#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #cond); failures++; } } while (0)

static void put_u16(unsigned char *p, unsigned v) {
    p[0] = (unsigned char)(v >> 8);
    p[1] = (unsigned char)v;
}

static size_t put_name(unsigned char *p, const char *name) {
    size_t o = 0;
    const char *s = name;
    while (*s) {
        const char *dot = strchr(s, '.');
        size_t l = dot ? (size_t)(dot - s) : strlen(s);
        p[o++] = (unsigned char)l;
        memcpy(p + o, s, l);
        o += l;
        s = dot ? dot + 1 : s + l;
    }
    p[o++] = 0;
    return o;
}

static size_t put_rr(unsigned char *p, const char *name, unsigned type, const unsigned char *rdata, size_t rdlen) {
    size_t o = put_name(p, name);
    put_u16(p + o, type); o += 2;
    put_u16(p + o, 1); o += 2;          /* class IN */
    p[o++] = 0; p[o++] = 0; p[o++] = 0; p[o++] = 60;   /* TTL */
    put_u16(p + o, (unsigned)rdlen); o += 2;
    memcpy(p + o, rdata, rdlen);
    return o + rdlen;
}

static void test_ssdp_rootdesc(void) {
    char loc[256];
    const char *ssdp = "HTTP/1.1 200 OK\r\n"
                       "SERVER: Linux/3.10 UPnP/1.0 Axis/1.0\r\n"
                       "ST: upnp:rootdevice\r\n"
                       "USN: uuid:ACCC8E12-3456-7890::urn:axis-com:service:BasicService:1\r\n"
                       "LOCATION: http://192.0.2.50/rootdesc1.xml\r\n\r\n";
    CHECK(discovery_parse_ssdp(ssdp, strlen(ssdp), loc, sizeof loc));
    CHECK(!strcmp(loc, "http://192.0.2.50/rootdesc1.xml"));

    const char *other = "HTTP/1.1 200 OK\r\nSERVER: SomePrinter/1.0\r\nST: upnp:rootdevice\r\n"
                        "USN: uuid:1234\r\nLOCATION: http://192.0.2.60/desc.xml\r\n\r\n";
    CHECK(!discovery_parse_ssdp(other, strlen(other), loc, sizeof loc));

    discovered dev;
    memset(&dev, 0, sizeof dev);
    const char *xml = "<root><device><friendlyName>Einfahrt</friendlyName>"
                      "<modelName>AXIS P3265-LVE</modelName>"
                      "<serialNumber>AC:CC:8E:12:34:56</serialNumber></device></root>";
    CHECK(discovery_parse_rootdesc(xml, strlen(xml), &dev));
    CHECK(!strcmp(dev.name, "Einfahrt"));
    CHECK(!strcmp(dev.model, "AXIS P3265-LVE"));
    CHECK(!strcmp(dev.serial, "ACCC8E123456"));
}

/* A TXT string that ends the packet in the middle of a known key. */
static void test_txt_at_the_end(void) {
    unsigned char pkt[256] = {0}, rdata[16];
    put_u16(pkt + 6, 1);
    rdata[0] = 10;
    memcpy(rdata + 1, "macaddress", 10);
    size_t len = 12 + put_rr(pkt + 12, "x._axis-video._tcp.local", 16, rdata, 11);
    unsigned char *exact = malloc(len);      /* the sanitizer sees any read behind it */
    memcpy(exact, pkt, len);
    discovery_mdns_state state;
    discovery_mdns_init(&state);
    discovery_mdns_parse(&state, exact, len, "192.0.2.50");
    CHECK(state.count == 1 && !state.serial[0][0]);
    free(exact);
}

static void test_mdns(void) {
    unsigned char pkt[1024];
    memset(pkt, 0, sizeof pkt);
    put_u16(pkt + 4, 0);    /* QD */
    put_u16(pkt + 6, 4);    /* AN */
    size_t o = 12;
    const char *instance = "AXIS M3045-V - ACCC8E123456._axis-video._tcp.local";
    const char *target = "axis-accC8E123456.local";
    unsigned char rdata[256];

    size_t rd = put_name(rdata, instance);
    o += put_rr(pkt + o, "_axis-video._tcp.local", 12, rdata, rd);

    rdata[0] = 0; rdata[1] = 0; rdata[2] = 0; rdata[3] = 0; put_u16(rdata + 4, 80);
    rd = 6 + put_name(rdata + 6, target);
    o += put_rr(pkt + o, instance, 33, rdata, rd);

    const char *txt = "macaddress=ACCC8E123456";
    rdata[0] = (unsigned char)strlen(txt);
    memcpy(rdata + 1, txt, strlen(txt));
    o += put_rr(pkt + o, instance, 16, rdata, 1 + strlen(txt));

    struct in_addr ip;
    inet_pton(AF_INET, "192.0.2.50", &ip);
    memcpy(rdata, &ip, 4);
    o += put_rr(pkt + o, target, 1, rdata, 4);

    discovery_mdns_state state;
    discovery_mdns_init(&state);
    CHECK(discovery_mdns_parse(&state, pkt, o, "192.0.2.99") == 1);
    discovered_list list;
    discovery_init(&list);
    discovery_mdns_collect(&state, &list);
    CHECK(list.count == 1);
    if (list.count == 1) {
        CHECK(!strcmp(list.items[0].ip, "192.0.2.50"));
        CHECK(!strcmp(list.items[0].name, "AXIS M3045-V"));
        CHECK(!strcmp(list.items[0].serial, "ACCC8E123456"));
        CHECK(!strcmp(list.items[0].source, "mdns"));
        CHECK(list.items[0].port == 80);
    }
}

int main(void) {
    test_ssdp_rootdesc();
    test_mdns();
    test_txt_at_the_end();
    if (failures) { fprintf(stderr, "%d check(s) failed\n", failures); return 1; }
    puts("discovery tests passed");
    return 0;
}
