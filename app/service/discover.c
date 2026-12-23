/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 */
#define _POSIX_C_SOURCE 200809L
#include "discover.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

/* ------------------------------------------------------------ small helpers */

static void copy_str(char *dst, size_t size, const char *src) {
    if (!size) return;
    size_t n = strnlen(src, size - 1);
    memcpy(dst, src, n);
    dst[n] = '\0';
}

static int contains_ci(const char *hay, const char *needle) {
    if (!hay || !needle) return 0;
    size_t n = strlen(needle);
    if (!n) return 1;
    for (const char *p = hay; *p; p++) {
        size_t i = 0;
        while (i < n && p[i] && tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) i++;
        if (i == n) return 1;
    }
    return 0;
}

static void norm_serial(const char *raw, char *out, size_t outlen) {
    size_t o = 0;
    for (const char *p = raw; p && *p && o + 1 < outlen; p++) {
        if (isxdigit((unsigned char)*p)) out[o++] = (char)toupper((unsigned char)*p);
    }
    out[o] = '\0';
}

static int axis_oui(const char *mac) {
    char norm[32];
    norm_serial(mac, norm, sizeof norm);
    return strlen(norm) == 12 && (!strncmp(norm, "00408C", 6) || !strncmp(norm, "ACCC8E", 6)
        || !strncmp(norm, "B8A44F", 6) || !strncmp(norm, "E82725", 6));
}

static int is_local_ip(const char *ip) {
    struct ifaddrs *ifas = NULL;
    if (getifaddrs(&ifas) != 0) return 0;
    int local = 0;
    for (struct ifaddrs *ifa = ifas; ifa; ifa = ifa->ifa_next) {
        if (!ifa->ifa_addr || ifa->ifa_addr->sa_family != AF_INET) continue;
        char addr[INET_ADDRSTRLEN];
        if (inet_ntop(AF_INET, &((struct sockaddr_in *)ifa->ifa_addr)->sin_addr, addr, sizeof addr))
            if (!strcmp(addr, ip)) { local = 1; break; }
    }
    freeifaddrs(ifas);
    return local;
}

static void add_item(discovered_list *list, const discovered *item) {
    if (!item->ip[0] || !strcmp(item->ip, "127.0.0.1") || !strncmp(item->ip, "169.254.", 8)
        || is_local_ip(item->ip)) return;
    for (size_t i = 0; i < list->count; i++) {
        if (strcmp(list->items[i].ip, item->ip) != 0) continue;
        discovered *cur = &list->items[i];
        if (!cur->name[0] && item->name[0]) copy_str(cur->name, sizeof cur->name, item->name);
        if (!cur->model[0] && item->model[0]) copy_str(cur->model, sizeof cur->model, item->model);
        if (!cur->serial[0] && item->serial[0]) copy_str(cur->serial, sizeof cur->serial, item->serial);
        if (!cur->location[0] && item->location[0]) copy_str(cur->location, sizeof cur->location, item->location);
        if (cur->port == 0 && item->port) cur->port = item->port;
        return;
    }
    if (list->count >= DISCOVERY_MAX) return;
    list->items[list->count++] = *item;
}

/* ------------------------------------------------------------ SSDP */

static const char *header_value(const char *msg, size_t len, const char *name, char *out, size_t outlen) {
    size_t nlen = strlen(name);
    const char *p = msg, *end = msg + len;
    while (p < end) {
        const char *line_end = memchr(p, '\n', (size_t)(end - p));
        if (!line_end) line_end = end;
        if ((size_t)(line_end - p) > nlen && !strncasecmp(p, name, nlen) && p[nlen] == ':') {
            const char *v = p + nlen + 1;
            while (v < line_end && (*v == ' ' || *v == '\t')) v++;
            size_t vlen = (size_t)(line_end - v);
            while (vlen && (v[vlen - 1] == '\r' || v[vlen - 1] == ' ' || v[vlen - 1] == '\t')) vlen--;
            if (vlen >= outlen) vlen = outlen - 1;
            memcpy(out, v, vlen);
            out[vlen] = '\0';
            return out;
        }
        p = line_end + (line_end < end ? 1 : 0);
    }
    out[0] = '\0';
    return out;
}

/* Parses one SSDP reply. Returns 1 if it looks like an Axis device and has a LOCATION. */
int discovery_parse_ssdp(const char *msg, size_t len, char *location, size_t location_len) {
    char loc[256], server[256], st[256], usn[256];
    header_value(msg, len, "LOCATION", loc, sizeof loc);
    header_value(msg, len, "SERVER", server, sizeof server);
    header_value(msg, len, "ST", st, sizeof st);
    header_value(msg, len, "USN", usn, sizeof usn);
    if (location && location_len) copy_str(location, location_len, loc);
    char hint[800];
    snprintf(hint, sizeof hint, "%s %s %s", server, st, usn);
    if (!contains_ci(hint, "axis") && !axis_oui(usn)) return 0;
    return loc[0] != '\0';
}

int discovery_parse_rootdesc(const char *xml, size_t len, discovered *out) {
    char text[8192];
    size_t n = len < sizeof text - 1 ? len : sizeof text - 1;
    memcpy(text, xml, n);
    text[n] = '\0';
    char *body = text;
    const char *xml_decl = strstr(body, "<?xml");
    if (xml_decl) body = (char *)xml_decl;
    const char *tags[3] = { "friendlyName", "modelName", "serialNumber" };
    char *fields[3] = { out->name, out->model, out->serial };
    size_t sizes[3] = { sizeof out->name, sizeof out->model, sizeof out->serial };
    int found = 0;
    for (int i = 0; i < 3; i++) {
        char open[64], close[64];
        snprintf(open, sizeof open, "<%s>", tags[i]);
        snprintf(close, sizeof close, "</%s>", tags[i]);
        const char *a = strstr(body, open);
        if (!a) continue;
        a += strlen(open);
        const char *b = strstr(a, close);
        if (!b) continue;
        size_t flen = (size_t)(b - a);
        if (flen >= sizes[i]) flen = sizes[i] - 1;
        memcpy(fields[i], a, flen);
        fields[i][flen] = '\0';
        if (i == 2) {
            char norm[32];
            norm_serial(out->serial, norm, sizeof norm);
            if (strlen(norm) == 12) copy_str(out->serial, sizeof out->serial, norm);
        }
        found = 1;
    }
    if (!out->model[0] && !out->name[0]) return 0;
    if (out->model[0] && !contains_ci(out->model, "axis") && !contains_ci(out->name, "axis")) return 0;
    return found;
}

static void ssdp_scan(discovered_list *list) {
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return;
    struct sockaddr_in dst;
    memset(&dst, 0, sizeof dst);
    dst.sin_family = AF_INET;
    dst.sin_port = htons(1900);
    inet_pton(AF_INET, "239.255.255.250", &dst.sin_addr);
    static const char *const targets[] = {
        "urn:axis-com:service:BasicService:1", "upnp:rootdevice"
    };
    for (int round = 0; round < 2; round++) {
        for (size_t t = 0; t < sizeof targets / sizeof *targets; t++) {
            char msg[320];
            int n = snprintf(msg, sizeof msg,
                "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\n"
                "MAN: \"ssdp:discover\"\r\nMX: 2\r\nST: %s\r\n\r\n", targets[t]);
            if (n > 0) sendto(fd, msg, (size_t)n, 0, (struct sockaddr *)&dst, sizeof dst);
        }
        struct timespec ts = { 0, 150 * 1000 * 1000 };
        nanosleep(&ts, NULL);
    }
    struct timespec start, now;
    clock_gettime(CLOCK_MONOTONIC, &start);
    for (;;) {
        clock_gettime(CLOCK_MONOTONIC, &now);
        long elapsed = (now.tv_sec - start.tv_sec) * 1000 + (now.tv_nsec - start.tv_nsec) / 1000000;
        if (elapsed >= 2600) break;
        struct pollfd pfd = { fd, POLLIN, 0 };
        if (poll(&pfd, 1, 200) <= 0) continue;
        char buf[4096];
        struct sockaddr_in from;
        socklen_t fromlen = sizeof from;
        ssize_t n = recvfrom(fd, buf, sizeof buf - 1, 0, (struct sockaddr *)&from, &fromlen);
        if (n <= 0) continue;
        buf[n] = '\0';
        char loc[256];
        if (!discovery_parse_ssdp(buf, (size_t)n, loc, sizeof loc)) continue;
        discovered dev;
        memset(&dev, 0, sizeof dev);
        inet_ntop(AF_INET, &from.sin_addr, dev.ip, sizeof dev.ip);
        copy_str(dev.source, sizeof dev.source, "ssdp");
        copy_str(dev.location, sizeof dev.location, loc);
        add_item(list, &dev);
    }
    close(fd);
}

/* ------------------------------------------------------------ mDNS */

static int dns_read_name(const unsigned char *buf, size_t len, size_t *off,
                         char *out, size_t outlen) {
    size_t p = *off, next = *off, o = 0;
    int jumped = 0, loops = 0;
    while (p < len) {
        unsigned l = buf[p];
        if ((l & 0xc0) == 0xc0) {
            if (p + 1 >= len) return 0;
            size_t ptr = ((size_t)(l & 0x3f) << 8) | buf[p + 1];
            if (!jumped) { next = p + 2; jumped = 1; }
            p = ptr;
            if (++loops > 16) return 0;
            continue;
        }
        if (l == 0) {
            p++;
            if (!jumped) next = p;
            break;
        }
        if (l & 0xc0) return 0;
        p++;
        if (p + l > len) return 0;
        if (o && o + 1 < outlen) out[o++] = '.';
        if (o + l >= outlen) return 0;
        memcpy(out + o, buf + p, l);
        o += l;
        p += l;
    }
    if (o >= outlen) return 0;
    out[o] = '\0';
    *off = next;
    return 1;
}

void discovery_mdns_init(discovery_mdns_state *s) {
    memset(s, 0, sizeof *s);
}

static size_t mdns_entry(discovery_mdns_state *s, const char *name, const char *service) {
    for (size_t i = 0; i < s->count; i++)
        if (!strcasecmp(s->instance[i], name)) return i;
    if (s->count >= DISCOVERY_MDNS_MAX) return (size_t)-1;
    size_t i = s->count++;
    copy_str(s->instance[i], sizeof s->instance[i], name);
    if (!service) {
        if (contains_ci(name, "_axis-video._tcp")) service = "axis-video";
        else if (contains_ci(name, "_vapix-http._tcp")) service = "vapix-http";
        else service = "axis";
    }
    copy_str(s->service[i], sizeof s->service[i], service);
    /* Instance format: "AXIS M3045-V - ACCC8E123456._axis-video._tcp.local" */
    char base[256];
    copy_str(base, sizeof base, name);
    char *dot = strstr(base, "._axis-video._tcp");
    if (!dot) dot = strstr(base, "._vapix-http._tcp");
    if (!dot) {
        for (char *p = base; *p; p++) {
            if (!strncasecmp(p, "._axis-video", 12)) { dot = p; break; }
            if (!strncasecmp(p, "._vapix-http", 12)) { dot = p; break; }
        }
    }
    if (dot) *dot = '\0';
    char *dash = strrchr(base, '-');
    if (dash && dash[1]) {
        char mac[32];
        norm_serial(dash + 1, mac, sizeof mac);
        if (strlen(mac) >= 6 && strlen(mac) <= 12) copy_str(s->serial[i], sizeof s->serial[i], mac);
        if (dash > base) {
            *dash = '\0';
            while (dash > base && dash[-1] == ' ') dash--;
            *dash = '\0';
        }
    }
    copy_str(s->label[i], sizeof s->label[i], base);
    return i;
}

struct mdns_srv { char name[256]; char target[256]; int port; };
struct mdns_txt { char name[256]; char serial[32]; };
struct mdns_a { char name[256]; char ip[64]; };
struct mdns_ptr { char service[32]; char instance[256]; };

int discovery_mdns_parse(discovery_mdns_state *s, const unsigned char *buf, size_t len,
                         const char *src_ip) {
    if (len < 12) return 0;
    unsigned qd = (buf[4] << 8) | buf[5];
    unsigned an = (buf[6] << 8) | buf[7];
    unsigned ns = (buf[8] << 8) | buf[9];
    unsigned ar = (buf[10] << 8) | buf[11];
    size_t off = 12;
    char name[256];
    for (unsigned i = 0; i < qd; i++) {
        if (!dns_read_name(buf, len, &off, name, sizeof name) || off + 4 > len) return 0;
        off += 4;
    }
    struct mdns_ptr ptrs[16];
    struct mdns_srv srvs[16];
    struct mdns_txt txts[16];
    struct mdns_a as[16];
    size_t np = 0, nsv = 0, nt = 0, na = 0;
    unsigned total = an + ns + ar;
    for (unsigned i = 0; i < total; i++) {
        if (!dns_read_name(buf, len, &off, name, sizeof name) || off + 10 > len) break;
        unsigned type = (buf[off] << 8) | buf[off + 1];
        unsigned cls = (buf[off + 2] << 8) | buf[off + 3];
        unsigned rdlen = (buf[off + 8] << 8) | buf[off + 9];
        off += 10;
        if (off + rdlen > len) break;
        if ((cls & 0x7fff) != 1) { off += rdlen; continue; }
        if (type == 12 && rdlen > 0 && np < 16) {
            size_t roff = off;
            char target[256];
            if (dns_read_name(buf, len, &roff, target, sizeof target)) {
                copy_str(ptrs[np].service, sizeof ptrs[np].service,
                         contains_ci(name, "axis-video") ? "axis-video" : "vapix-http");
                copy_str(ptrs[np].instance, sizeof ptrs[np].instance, target);
                np++;
            }
        } else if (type == 33 && rdlen >= 6 && nsv < 16) {
            size_t roff = off + 6;
            int port = (buf[off + 4] << 8) | buf[off + 5];
            char target[256];
            if (dns_read_name(buf, len, &roff, target, sizeof target)) {
                copy_str(srvs[nsv].name, sizeof srvs[nsv].name, name);
                copy_str(srvs[nsv].target, sizeof srvs[nsv].target, target);
                srvs[nsv].port = port;
                nsv++;
            }
        } else if (type == 16 && rdlen > 0 && nt < 16) {
            size_t p = off, end = off + rdlen;
            char serial[32] = "";
            while (p < end) {
                unsigned l = buf[p++];
                if (p + l > end) break;
                const char *v = (const char *)buf + p;
                for (unsigned j = 0; j + 3 < l; j++) {
                    if (l - j > 11 && !strncasecmp(v + j, "macaddress=", 11)) {
                        char tmp[32];
                        size_t n = l - j - 11;
                        if (n >= sizeof tmp) n = sizeof tmp - 1;
                        memcpy(tmp, v + j + 11, n);
                        tmp[n] = '\0';
                        char norm[32];
                        norm_serial(tmp, norm, sizeof norm);
                        if (strlen(norm) >= 6) copy_str(serial, sizeof serial, norm);
                    } else if (!strncasecmp(v + j, "sn=", 3)) {
                        char tmp[32];
                        size_t n = l - j - 3;
                        if (n >= sizeof tmp) n = sizeof tmp - 1;
                        memcpy(tmp, v + j + 3, n);
                        tmp[n] = '\0';
                        char norm[32];
                        norm_serial(tmp, norm, sizeof norm);
                        if (strlen(norm) >= 6) copy_str(serial, sizeof serial, norm);
                    }
                }
                p += l;
            }
            copy_str(txts[nt].name, sizeof txts[nt].name, name);
            copy_str(txts[nt].serial, sizeof txts[nt].serial, serial);
            nt++;
        } else if (type == 1 && rdlen == 4 && na < 16) {
            copy_str(as[na].name, sizeof as[na].name, name);
            inet_ntop(AF_INET, buf + off, as[na].ip, sizeof as[na].ip);
            na++;
        }
        off += rdlen;
    }
    int changed = 0;
    for (size_t i = 0; i < np; i++) {
        const char *instance = ptrs[i].instance;
        if (!contains_ci(instance, "_axis-video._tcp") && !contains_ci(instance, "_vapix-http._tcp")
            && !contains_ci(instance, "_axis-video") && !contains_ci(instance, "_vapix-http")) {
            /* Some devices announce a plain service name under the queried type; keep it. */
        }
        size_t idx = mdns_entry(s, instance, ptrs[i].service);
        if (idx == (size_t)-1) continue;
        if (src_ip && !s->has_src_ip[idx]) {
            struct in_addr a;
            if (inet_pton(AF_INET, src_ip, &a) == 1) {
                memcpy(s->src_ip[idx], &a.s_addr, 4);
                s->has_src_ip[idx] = 1;
            }
        }
        changed = 1;
    }
    for (size_t i = 0; i < nsv; i++) {
        size_t idx = mdns_entry(s, srvs[i].name, NULL);
        if (idx == (size_t)-1) continue;
        copy_str(s->target[idx], sizeof s->target[idx], srvs[i].target);
        s->port[idx] = srvs[i].port;
        if (src_ip && !s->has_src_ip[idx]) {
            struct in_addr a;
            if (inet_pton(AF_INET, src_ip, &a) == 1) {
                memcpy(s->src_ip[idx], &a.s_addr, 4);
                s->has_src_ip[idx] = 1;
            }
        }
        changed = 1;
    }
    for (size_t i = 0; i < nt; i++) {
        size_t idx = mdns_entry(s, txts[i].name, NULL);
        if (idx == (size_t)-1) continue;
        if (txts[i].serial[0]) copy_str(s->serial[idx], sizeof s->serial[idx], txts[i].serial);
        if (src_ip && !s->has_src_ip[idx]) {
            struct in_addr a;
            if (inet_pton(AF_INET, src_ip, &a) == 1) {
                memcpy(s->src_ip[idx], &a.s_addr, 4);
                s->has_src_ip[idx] = 1;
            }
        }
        changed = 1;
    }
    for (size_t i = 0; i < na; i++) {
        for (size_t j = 0; j < s->count; j++) {
            if (s->target[j][0] && !strcasecmp(s->target[j], as[i].name)) {
                copy_str(s->ip[j], sizeof s->ip[j], as[i].ip);
                s->has_ip[j] = 1;
                changed = 1;
            }
        }
    }
    return changed;
}

void discovery_mdns_collect(const discovery_mdns_state *s, discovered_list *list) {
    for (size_t i = 0; i < s->count; i++) {
        discovered dev;
        memset(&dev, 0, sizeof dev);
        if (s->has_ip[i]) copy_str(dev.ip, sizeof dev.ip, s->ip[i]);
        else if (s->has_src_ip[i]) inet_ntop(AF_INET, s->src_ip[i], dev.ip, sizeof dev.ip);
        if (!dev.ip[0]) continue;
        dev.port = s->port[i];
        copy_str(dev.source, sizeof dev.source, "mdns");
        copy_str(dev.name, sizeof dev.name, s->label[i]);
        copy_str(dev.serial, sizeof dev.serial, s->serial[i]);
        add_item(list, &dev);
    }
}

static void append_name(unsigned char *buf, size_t *len, size_t cap, const char *name) {
    const char *p = name;
    while (*p) {
        const char *dot = strchr(p, '.');
        size_t l = dot ? (size_t)(dot - p) : strlen(p);
        if (!l || *len + 1 + l >= cap) break;
        buf[(*len)++] = (unsigned char)l;
        memcpy(buf + *len, p, l);
        *len += l;
        p = dot ? dot + 1 : p + l;
    }
    if (*len < cap) buf[(*len)++] = 0;
}

static void mdns_scan(discovered_list *list) {
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return;
    unsigned char query[256];
    size_t qlen = 0;
    memset(query, 0, 12);
    qlen = 12;
    query[5] = 2;   /* QDCOUNT = 2 */
    static const char *const names[] = { "_axis-video._tcp.local", "_vapix-http._tcp.local" };
    for (size_t i = 0; i < 2; i++) {
        append_name(query, &qlen, sizeof query, names[i]);
        if (qlen + 4 <= sizeof query) {
            query[qlen++] = 0; query[qlen++] = 12;             /* PTR */
            query[qlen++] = 0x80; query[qlen++] = 0x01;         /* IN + QU */
        }
    }
    struct sockaddr_in dst;
    memset(&dst, 0, sizeof dst);
    dst.sin_family = AF_INET;
    dst.sin_port = htons(5353);
    inet_pton(AF_INET, "224.0.0.251", &dst.sin_addr);
    for (int i = 0; i < 2; i++) {
        sendto(fd, query, qlen, 0, (struct sockaddr *)&dst, sizeof dst);
        struct timespec ts = { 0, 150 * 1000 * 1000 };
        nanosleep(&ts, NULL);
    }
    discovery_mdns_state state;
    discovery_mdns_init(&state);
    struct timespec start, now;
    clock_gettime(CLOCK_MONOTONIC, &start);
    for (;;) {
        clock_gettime(CLOCK_MONOTONIC, &now);
        long elapsed = (now.tv_sec - start.tv_sec) * 1000 + (now.tv_nsec - start.tv_nsec) / 1000000;
        if (elapsed >= 2200) break;
        struct pollfd pfd = { fd, POLLIN, 0 };
        if (poll(&pfd, 1, 200) <= 0) continue;
        unsigned char buf[4096];
        struct sockaddr_in from;
        socklen_t fromlen = sizeof from;
        ssize_t n = recvfrom(fd, buf, sizeof buf, 0, (struct sockaddr *)&from, &fromlen);
        if (n <= 0) continue;
        char ip[INET_ADDRSTRLEN];
        if (!inet_ntop(AF_INET, &from.sin_addr, ip, sizeof ip)) continue;
        discovery_mdns_parse(&state, buf, (size_t)n, ip);
    }
    discovery_mdns_collect(&state, list);
    close(fd);
}

void discovery_init(discovered_list *list) {
    memset(list, 0, sizeof *list);
}

void discovery_scan(discovered_list *list) {
    discovery_init(list);
    ssdp_scan(list);
    mdns_scan(list);
}
