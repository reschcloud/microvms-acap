/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 */
#define _POSIX_C_SOURCE 200809L
#include "sources.h"

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

/* ------------------------------------------------------------ basics */

void sources_init(sources *s) { memset(s, 0, sizeof *s); }

void sources_free(sources *s) { free(s->items); sources_init(s); }

source *sources_find(sources *s, const char *id) {
    if (!s || !id) return NULL;
    for (size_t i = 0; i < s->count; i++)
        if (strcmp(s->items[i].id, id) == 0) return &s->items[i];
    return NULL;
}

int source_id_valid(const char *id) {
    if (!id || strncmp(id, "s_", 2) != 0) return 0;
    size_t n = strlen(id + 2);
    if (n != SOURCE_ID_LEN - 2) return 0;
    for (size_t i = 2; i < strlen(id); i++) {
        char c = id[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return 0;
    }
    return 1;
}

int source_name_valid(const char *name) {
    if (!name || !*name) return 0;
    size_t n = strlen(name);
    return n <= SOURCE_NAME_MAX && text_valid(name);
}

int source_user_valid(const char *user) {
    if (!user || !*user) return 0;
    size_t n = strlen(user);
    if (n > SOURCE_USER_MAX) return 0;
    for (size_t i = 0; i < n; i++) {
        char c = user[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')))
            return 0;
    }
    return 1;
}

int source_password_valid(const char *password) {
    if (!password) return 0;
    size_t n = strlen(password);
    if (n < 1 || n > SOURCE_PASS_MAX) return 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)password[i];
        if (c < 0x20 || c == 0x7f) return 0;
    }
    return 1;
}

int source_url_normalize(const char *url, char *out, size_t outlen) {
    if (!url || !out || outlen < 8) return 0;
    char work[SOURCE_URL_MAX + 16];
    while (*url == ' ' || *url == '\t') url++;
    size_t len = strlen(url);
    while (len && (url[len - 1] == ' ' || url[len - 1] == '\t' || url[len - 1] == '/')) len--;
    if (!len) return 0;
    if (memchr(url, ':', len) == NULL) {
        if (len + 8 > sizeof work) return 0;
        memcpy(work, "https://", 8);
        memcpy(work + 8, url, len);
        work[len + 8] = '\0';
    } else {
        if (len >= sizeof work) return 0;
        memcpy(work, url, len);
        work[len] = '\0';
    }
    int https = 0;
    if (!strncasecmp(work, "https://", 8) && strlen(work) > 8) https = 1;
    else if (!strncasecmp(work, "http://", 7) && strlen(work) > 7) https = 0;
    else return 0;
    size_t prefix = https ? 8 : 7;
    const char *host = work + prefix;
    size_t hostlen = strlen(host);
    if (hostlen == 0 || hostlen > 255) return 0;
    for (size_t i = 0; i < hostlen; i++) {
        unsigned char c = (unsigned char)host[i];
        if (c <= 0x20 || c == 0x7f || c == '@' || c == '#' || c == '?'
            || c == '\\' || c == ' ' || c == '\t') return 0;
        if (c > 0x7f) return 0;
    }
    if (strchr(host, '@') != NULL) return 0;
    size_t total = prefix + hostlen;
    if (total >= outlen) return 0;
    /* Canonical lowercase scheme. */
    if (https) memcpy(out, "https://", 8);
    else memcpy(out, "http://", 7);
    memcpy(out + prefix, host, hostlen + 1);
    return 1;
}

int sources_add(sources *s, const source *src) {
    if (!s || !src) return STORE_ERR_INVALID;
    if (s->count >= SOURCES_MAX) return STORE_ERR_FULL;
    source copy = *src;
    if (!source_id_valid(copy.id) || !source_name_valid(copy.name)
        || !source_url_normalize(copy.url, copy.url, sizeof copy.url)
        || !source_user_valid(copy.username) || !source_password_valid(copy.password)
        || copy.slot < 0 || copy.slot >= SOURCES_MAX
        || copy.channels < 1 || copy.channels > SOURCE_MAX_CHANNELS)
        return STORE_ERR_INVALID;
    if (sources_find(s, copy.id)) return STORE_ERR_INVALID;
    for (size_t i = 0; i < s->count; i++)
        if (s->items[i].slot == copy.slot) return STORE_ERR_INVALID;
    if (s->count == s->capacity) {
        size_t cap = s->capacity ? s->capacity * 2 : 4;
        source *items = realloc(s->items, cap * sizeof *items);
        if (!items) return STORE_ERR_NOMEM;
        s->items = items;
        s->capacity = cap;
    }
    s->items[s->count++] = copy;
    return STORE_OK;
}

int sources_remove(sources *s, const char *id) {
    if (!s || !id) return STORE_ERR_INVALID;
    source *src = sources_find(s, id);
    if (!src) return STORE_ERR_NOT_FOUND;
    size_t at = (size_t)(src - s->items);
    memmove(&s->items[at], &s->items[at + 1], (s->count - at - 1) * sizeof *s->items);
    s->count--;
    return STORE_OK;
}

int sources_rename(sources *s, const char *id, const char *name, int64_t now) {
    if (!s || !id || !source_name_valid(name)) return STORE_ERR_INVALID;
    source *src = sources_find(s, id);
    if (!src) return STORE_ERR_NOT_FOUND;
    snprintf(src->name, sizeof src->name, "%s", name);
    src->updated_at = now;
    return STORE_OK;
}

/* ------------------------------------------------------------ JSON output */

void source_to_public_json(const source *src, const source_status *st, sbuf *out) {
    sbuf_add(out, "{\"id\":");
    sbuf_json_string(out, src->id);
    sbuf_add(out, ",\"name\":");
    sbuf_json_string(out, src->name);
    sbuf_add(out, ",\"url\":");
    sbuf_json_string(out, src->url);
    sbuf_add(out, ",\"model\":");
    sbuf_json_string(out, src->model);
    sbuf_add(out, ",\"firmware\":");
    sbuf_json_string(out, src->firmware);
    sbuf_printf(out, ",\"slot\":%d,\"channels\":%d,\"capabilities\":%u,\"ntpConfigured\":%s,"
                    "\"clockOffsetMs\":%d,\"credentials\":true,\"ntpError\":",
                src->slot, src->channels, src->capabilities, src->ntp_configured ? "true" : "false",
                src->clock_offset_ms);
    sbuf_json_string(out, src->ntp_error);
    if (st) {
        sbuf_printf(out, ",\"online\":%s,\"lastError\":",
                    st->online > 0 ? "true" : st->online == 0 ? "false" : "null");
        sbuf_json_string(out, st->last_error);
    }
    sbuf_add(out, "}");
}

void sources_to_public_json(const sources *s, const source_status *status, sbuf *out) {
    sbuf_printf(out, "{\"version\":%d,\"sources\":[", SOURCES_VERSION);
    for (size_t i = 0; i < s->count; i++) {
        if (i) sbuf_add(out, ",");
        source_to_public_json(&s->items[i], status ? &status[i] : NULL, out);
    }
    sbuf_add(out, "]}\n");
}

void sources_to_store_json(const sources *s, sbuf *out) {
    sbuf_printf(out, "{\"version\":%d,\"sources\":[", SOURCES_VERSION);
    for (size_t i = 0; i < s->count; i++) {
        const source *src = &s->items[i];
        if (i) sbuf_add(out, ",\n");
        else sbuf_add(out, "\n");
        sbuf_add(out, "{\"id\":");
        sbuf_json_string(out, src->id);
        sbuf_add(out, ",\"name\":");
        sbuf_json_string(out, src->name);
        sbuf_add(out, ",\"url\":");
        sbuf_json_string(out, src->url);
        sbuf_add(out, ",\"username\":");
        sbuf_json_string(out, src->username);
        sbuf_add(out, ",\"password\":");
        sbuf_json_string(out, src->password);
        sbuf_add(out, ",\"model\":");
        sbuf_json_string(out, src->model);
        sbuf_add(out, ",\"firmware\":");
        sbuf_json_string(out, src->firmware);
        sbuf_printf(out, ",\"slot\":%d,\"channels\":%d,\"capabilities\":%u,\"ntpConfigured\":%s,"
                         "\"clockOffsetMs\":%d,\"ntpError\":",
                    src->slot, src->channels, src->capabilities, src->ntp_configured ? "true" : "false",
                    src->clock_offset_ms);
        sbuf_json_string(out, src->ntp_error);
        sbuf_printf(out, ",\"createdAt\":%" PRId64 ",\"updatedAt\":%" PRId64 "}", src->created_at, src->updated_at);
    }
    sbuf_add(out, "\n]}\n");
}

/* ------------------------------------------------------------ JSON input */

typedef struct {
    const char *p;
    const char *end;
    int depth;
} cursor;

static void skip_ws(cursor *c) {
    while (c->p < c->end && (*c->p == ' ' || *c->p == '\n' || *c->p == '\r' || *c->p == '\t')) c->p++;
}

static int expect(cursor *c, char ch) {
    skip_ws(c);
    if (c->p >= c->end || *c->p != ch) return 0;
    c->p++;
    return 1;
}

static int hexval_s(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int put_utf8_s(char *out, size_t outlen, size_t *o, unsigned cp) {
    char tmp[4];
    size_t n;
    if (cp < 0x80) { tmp[0] = (char)cp; n = 1; }
    else if (cp < 0x800) { tmp[0] = (char)(0xc0 | (cp >> 6)); tmp[1] = (char)(0x80 | (cp & 0x3f)); n = 2; }
    else if (cp < 0x10000) {
        tmp[0] = (char)(0xe0 | (cp >> 12)); tmp[1] = (char)(0x80 | ((cp >> 6) & 0x3f));
        tmp[2] = (char)(0x80 | (cp & 0x3f)); n = 3;
    } else {
        tmp[0] = (char)(0xf0 | (cp >> 18)); tmp[1] = (char)(0x80 | ((cp >> 12) & 0x3f));
        tmp[2] = (char)(0x80 | ((cp >> 6) & 0x3f)); tmp[3] = (char)(0x80 | (cp & 0x3f)); n = 4;
    }
    if (*o + n >= outlen) return 0;
    memcpy(out + *o, tmp, n);
    *o += n;
    return 1;
}

static int read_hex4(cursor *c, unsigned *cp) {
    if (c->end - c->p < 4) return 0;
    unsigned v = 0;
    for (int i = 0; i < 4; i++) {
        int h = hexval_s(c->p[i]);
        if (h < 0) return 0;
        v = v * 16 + (unsigned)h;
    }
    c->p += 4;
    *cp = v;
    return 1;
}

static int parse_string(cursor *c, char *out, size_t outlen) {
    char dummy[8];
    if (!out) { out = dummy; outlen = 0; }
    size_t o = 0;
    if (!expect(c, '"')) return 0;
    while (c->p < c->end) {
        char ch = *c->p++;
        if (ch == '"') { if (outlen) out[o] = '\0'; return 1; }
        if ((unsigned char)ch < 0x20) return 0;
        if (ch != '\\') {
            if (outlen) { if (o + 1 >= outlen) return 0; out[o++] = ch; }
            continue;
        }
        if (c->p >= c->end) return 0;
        char esc = *c->p++;
        unsigned cp;
        switch (esc) {
        case '"': cp = '"'; break;
        case '\\': cp = '\\'; break;
        case '/': cp = '/'; break;
        case 'b': cp = '\b'; break;
        case 'f': cp = '\f'; break;
        case 'n': cp = '\n'; break;
        case 'r': cp = '\r'; break;
        case 't': cp = '\t'; break;
        case 'u':
            if (!read_hex4(c, &cp)) return 0;
            if (cp >= 0xd800 && cp <= 0xdbff) {
                unsigned lo;
                if (c->end - c->p < 2 || c->p[0] != '\\' || c->p[1] != 'u') return 0;
                c->p += 2;
                if (!read_hex4(c, &lo) || lo < 0xdc00 || lo > 0xdfff) return 0;
                cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
            } else if (cp >= 0xdc00 && cp <= 0xdfff) return 0;
            break;
        default: return 0;
        }
        if (outlen && !put_utf8_s(out, outlen, &o, cp)) return 0;
    }
    return 0;
}

static int parse_number(cursor *c, int64_t *out) {
    skip_ws(c);
    char buf[32];
    size_t n = 0;
    while (c->p < c->end && n + 1 < sizeof buf
           && ((*c->p >= '0' && *c->p <= '9') || *c->p == '-')) buf[n++] = *c->p++;
    buf[n] = '\0';
    if (c->p < c->end && (*c->p == '.' || *c->p == 'e' || *c->p == 'E')) return 0;
    return parse_int64(buf, out);
}

static int skip_value(cursor *c) {
    skip_ws(c);
    if (c->p >= c->end || ++c->depth > 32) return 0;
    int ok = 1;
    char ch = *c->p;
    if (ch == '"') ok = parse_string(c, NULL, 0);
    else if (ch == '{' || ch == '[') {
        char close = ch == '{' ? '}' : ']';
        c->p++;
        skip_ws(c);
        if (c->p < c->end && *c->p == close) c->p++;
        else for (;;) {
            if (ch == '{' && (!parse_string(c, NULL, 0) || !expect(c, ':'))) { ok = 0; break; }
            if (!skip_value(c)) { ok = 0; break; }
            skip_ws(c);
            if (c->p < c->end && *c->p == ',') { c->p++; continue; }
            ok = expect(c, close);
            break;
        }
    } else if (ch == '-' || (ch >= '0' && ch <= '9')) {
        while (c->p < c->end && strchr("-+.eE0123456789", *c->p)) c->p++;
    } else {
        static const char *const words[] = { "true", "false", "null" };
        ok = 0;
        for (size_t i = 0; i < 3; i++) {
            size_t n = strlen(words[i]);
            if ((size_t)(c->end - c->p) >= n && memcmp(c->p, words[i], n) == 0) { c->p += n; ok = 1; break; }
        }
    }
    c->depth--;
    return ok;
}

static int parse_bool(cursor *c, int *out) {
    skip_ws(c);
    if ((size_t)(c->end - c->p) >= 4 && memcmp(c->p, "true", 4) == 0) { c->p += 4; *out = 1; return 1; }
    if ((size_t)(c->end - c->p) >= 5 && memcmp(c->p, "false", 5) == 0) { c->p += 5; *out = 0; return 1; }
    return 0;
}

static int parse_source(cursor *c, source *src) {
    memset(src, 0, sizeof *src);
    src->channels = 1;
    src->capabilities = SRC_CAP_LIVE | SRC_CAP_ARCHIVE | SRC_CAP_EXPORT | SRC_CAP_SNAPSHOT;
    if (!expect(c, '{')) return 0;
    skip_ws(c);
    if (c->p < c->end && *c->p == '}') return 0;
    for (;;) {
        char key[32];
        if (!parse_string(c, key, sizeof key) || !expect(c, ':')) return 0;
        int64_t v;
        int ok;
        if (!strcmp(key, "id")) ok = parse_string(c, src->id, sizeof src->id);
        else if (!strcmp(key, "name")) ok = parse_string(c, src->name, sizeof src->name);
        else if (!strcmp(key, "url")) ok = parse_string(c, src->url, sizeof src->url);
        else if (!strcmp(key, "username")) ok = parse_string(c, src->username, sizeof src->username);
        else if (!strcmp(key, "password")) ok = parse_string(c, src->password, sizeof src->password);
        else if (!strcmp(key, "model")) ok = parse_string(c, src->model, sizeof src->model);
        else if (!strcmp(key, "firmware")) ok = parse_string(c, src->firmware, sizeof src->firmware);
        else if (!strcmp(key, "slot")) { ok = parse_number(c, &v) && v >= 0 && v < SOURCES_MAX; src->slot = (int)v; }
        else if (!strcmp(key, "channels")) { ok = parse_number(c, &v) && v >= 1 && v <= SOURCE_MAX_CHANNELS; src->channels = (int)v; }
        else if (!strcmp(key, "capabilities")) { ok = parse_number(c, &v) && v >= 0 && v <= 0xffff; src->capabilities = (unsigned)v; }
        else if (!strcmp(key, "ntpConfigured")) ok = parse_bool(c, &src->ntp_configured);
        else if (!strcmp(key, "ntpError")) ok = parse_string(c, src->ntp_error, sizeof src->ntp_error);
        else if (!strcmp(key, "clockOffsetMs")) { ok = parse_number(c, &v) && v >= INT_MIN && v <= INT_MAX; src->clock_offset_ms = (int)v; }
        else if (!strcmp(key, "createdAt")) { ok = parse_number(c, &v); src->created_at = v; }
        else if (!strcmp(key, "updatedAt")) { ok = parse_number(c, &v); src->updated_at = v; }
        else ok = skip_value(c);
        if (!ok) return 0;
        skip_ws(c);
        if (c->p < c->end && *c->p == ',') { c->p++; continue; }
        if (!expect(c, '}')) return 0;
        return source_id_valid(src->id) && source_name_valid(src->name)
            && source_url_normalize(src->url, src->url, sizeof src->url)
            && source_user_valid(src->username) && source_password_valid(src->password)
            && src->channels >= 1 && src->channels <= SOURCE_MAX_CHANNELS;
    }
}

static int sources_parse(sources *s, const char *json, size_t len) {
    cursor c = { json, json + len, 0 };
    sources fresh;
    sources_init(&fresh);
    int64_t version = -1;
    int result = STORE_ERR_CORRUPT;
    if (!expect(&c, '{')) goto done;
    skip_ws(&c);
    if (c.p < c.end && *c.p == '}') c.p++;
    else for (;;) {
        char key[32];
        if (!parse_string(&c, key, sizeof key) || !expect(&c, ':')) goto done;
        if (!strcmp(key, "version")) {
            if (!parse_number(&c, &version)) goto done;
        } else if (!strcmp(key, "sources")) {
            if (!expect(&c, '[')) goto done;
            skip_ws(&c);
            if (c.p < c.end && *c.p == ']') c.p++;
            else for (;;) {
                source src;
                if (!parse_source(&c, &src) || sources_find(&fresh, src.id)) goto done;
                int r = sources_add(&fresh, &src);
                if (r != STORE_OK) { result = r; goto done; }
                skip_ws(&c);
                if (c.p < c.end && *c.p == ',') { c.p++; continue; }
                if (!expect(&c, ']')) goto done;
                break;
            }
        } else if (!skip_value(&c)) goto done;
        skip_ws(&c);
        if (c.p < c.end && *c.p == ',') { c.p++; continue; }
        if (!expect(&c, '}')) goto done;
        break;
    }
    skip_ws(&c);
    if (c.p != c.end || version != SOURCES_VERSION) goto done;
    sources_free(s);
    *s = fresh;
    return STORE_OK;
done:
    sources_free(&fresh);
    return result;
}

/* ------------------------------------------------------------ files */

int sources_load(sources *s, const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) {
        if (errno == ENOENT) { sources_free(s); return STORE_OK; }
        return STORE_ERR_IO;
    }
    sbuf b;
    sbuf_init(&b);
    char chunk[4096];
    size_t n;
    while ((n = fread(chunk, 1, sizeof chunk, f)) > 0) sbuf_addn(&b, chunk, n);
    int err = ferror(f);
    fclose(f);
    int r;
    if (err) r = STORE_ERR_IO;
    else if (b.failed) r = STORE_ERR_NOMEM;
    else r = sources_parse(s, b.data ? b.data : "", b.len);
    sbuf_free(&b);
    return r;
}

int sources_save(const sources *s, const char *path) {
    sbuf b;
    sbuf_init(&b);
    sources_to_store_json(s, &b);
    if (b.failed) { sbuf_free(&b); return STORE_ERR_NOMEM; }
    char tmp[PATH_MAX];
    if (snprintf(tmp, sizeof tmp, "%s.tmp", path) >= (int)sizeof tmp) { sbuf_free(&b); return STORE_ERR_IO; }
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd < 0) { sbuf_free(&b); return STORE_ERR_IO; }
    size_t off = 0;
    int ok = 1;
    while (off < b.len) {
        ssize_t w = write(fd, b.data + off, b.len - off);
        if (w < 0) { if (errno == EINTR) continue; ok = 0; break; }
        off += (size_t)w;
    }
    if (ok && fsync(fd) != 0) ok = 0;
    if (close(fd) != 0) ok = 0;
    sbuf_free(&b);
    if (!ok || rename(tmp, path) != 0) { unlink(tmp); return STORE_ERR_IO; }
    return STORE_OK;
}

/* ------------------------------------------------------------ small JSON helpers */

static const char *json_find_value(const char *json, const char *key) {
    if (!json || !key) return NULL;
    char pattern[80];
    if (snprintf(pattern, sizeof pattern, "\"%s\"", key) >= (int)sizeof pattern) return NULL;
    const char *p = json;
    while ((p = strstr(p, pattern)) != NULL) {
        const char *q = p + strlen(pattern);
        while (*q == ' ' || *q == '\t' || *q == '\r' || *q == '\n') q++;
        if (*q == ':') {
            q++;
            while (*q == ' ' || *q == '\t' || *q == '\r' || *q == '\n') q++;
            return q;
        }
        p += 1;
    }
    return NULL;
}

int json_string_value(const char *json, const char *key, char *out, size_t outlen) {
    const char *v = json_find_value(json, key);
    if (!v || *v != '"' || !out || outlen == 0) return 0;
    size_t o = 0;
    v++;
    while (*v && *v != '"') {
        char ch = *v++;
        if (ch == '\\') {
            if (!*v) return 0;
            char esc = *v++;
            switch (esc) {
            case '"': ch = '"'; break;
            case '\\': ch = '\\'; break;
            case '/': ch = '/'; break;
            case 'b': ch = '\b'; break;
            case 'f': ch = '\f'; break;
            case 'n': ch = '\n'; break;
            case 'r': ch = '\r'; break;
            case 't': ch = '\t'; break;
            default: return 0;
            }
        }
        if (o + 1 >= outlen) return 0;
        out[o++] = ch;
    }
    if (*v != '"') return 0;
    out[o] = '\0';
    return 1;
}

int json_int_value(const char *json, const char *key, long *out) {
    const char *v = json_find_value(json, key);
    if (!v || !out) return 0;
    char buf[32];
    size_t n = 0;
    if (*v == '-') buf[n++] = *v++;
    while (*v >= '0' && *v <= '9' && n + 1 < sizeof buf) buf[n++] = *v++;
    buf[n] = '\0';
    if (!n || (n == 1 && buf[0] == '-')) return 0;
    char *end;
    errno = 0;
    long val = strtol(buf, &end, 10);
    if (errno || *end) return 0;
    *out = val;
    return 1;
}

int firmware_supported(const char *version) {
    if (!version) return 0;
    const char *p = version;
    while (*p && (*p < '0' || *p > '9')) p++;
    if (!*p) return 0;
    unsigned major = 0, minor = 0;
    while (*p >= '0' && *p <= '9') { major = major * 10 + (unsigned)(*p - '0'); p++; }
    if (*p == '.') p++;
    while (*p >= '0' && *p <= '9') { minor = minor * 10 + (unsigned)(*p - '0'); p++; }
    return major > 11 || (major == 11 && minor >= 11);
}

/* Reads an array of plain strings from key. Returns count parsed (up to max). */
static size_t json_string_array(const char *json, const char *key, char list[][128], size_t max) {
    const char *v = json_find_value(json, key);
    if (!v || *v != '[') return 0;
    v++;
    size_t count = 0;
    while (*v && *v != ']' && count < max) {
        while (*v == ' ' || *v == ',' || *v == '\t' || *v == '\r' || *v == '\n') v++;
        if (*v == ']') break;
        if (*v != '"') break;
        v++;
        size_t o = 0;
        while (*v && *v != '"') {
            char ch = *v++;
            if (ch == '\\') {
                if (!*v) break;
                char esc = *v++;
                ch = esc == 'n' ? '\n' : esc == 'r' ? '\r' : esc == 't' ? '\t' : esc;
            }
            if (o + 1 < 128) list[count][o++] = ch;
        }
        if (*v != '"') break;
        list[count][o] = '\0';
        count++;
        v++;
    }
    return count;
}

static void copy_bounded(char *dst, size_t size, const char *src) {
    size_t n = strnlen(src, size - 1);
    memcpy(dst, src, n);
    dst[n] = '\0';
}

int ntp_config_body(const char *current_json, const char *hub_ip, char *out, size_t outlen) {
    if (!current_json || !hub_ip || !*hub_ip || !out || outlen == 0) return 0;
    char servers[8][128];
    size_t max = 5;
    long m = 0;
    if (json_int_value(current_json, "maxSupportedStaticServers", &m) && m >= 1 && m <= 8) max = (size_t)m;
    size_t n = json_string_array(current_json, "staticServers", servers, 8);
    if (n == 0) n = json_string_array(current_json, "advertisedServers", servers, 8);
    char picked[9][128];
    size_t count = 0;
    copy_bounded(picked[count++], 128, hub_ip);
    for (size_t i = 0; i < n && count < max && count < 9; i++) {
        if (!servers[i][0] || strcmp(servers[i], hub_ip) == 0) continue;
        int dup = 0;
        for (size_t j = 0; j < count; j++) if (strcmp(picked[j], servers[i]) == 0) dup = 1;
        if (dup) continue;
        copy_bounded(picked[count++], 128, servers[i]);
    }
    sbuf b;
    sbuf_init(&b);
    sbuf_add(&b, "{\"apiVersion\":\"1.0\",\"context\":\"microvms\",\"method\":\"setNTPClientConfiguration\",\"params\":{\"enabled\":true,\"NTSEnabled\":false,\"serversSource\":\"static\",\"staticServers\":[");
    for (size_t i = 0; i < count; i++) {
        if (i) sbuf_add(&b, ",");
        sbuf_json_string(&b, picked[i]);
    }
    sbuf_add(&b, "]}}");
    int ok = !b.failed && b.len + 1 < outlen;
    if (ok) memcpy(out, b.data, b.len + 1);
    sbuf_free(&b);
    return ok;
}
