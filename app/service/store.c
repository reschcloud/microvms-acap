/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 */
#define _POSIX_C_SOURCE 200809L
#include "store.h"

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* ------------------------------------------------------------ string buffer */

void sbuf_init(sbuf *b) { memset(b, 0, sizeof *b); }

void sbuf_free(sbuf *b) { free(b->data); sbuf_init(b); }

static int sbuf_reserve(sbuf *b, size_t extra) {
    if (b->failed) return 0;
    if (b->len + extra + 1 <= b->cap) return 1;
    size_t cap = b->cap ? b->cap : 256;
    while (cap < b->len + extra + 1) {
        if (cap > SIZE_MAX / 2) { b->failed = 1; return 0; }
        cap *= 2;
    }
    char *data = realloc(b->data, cap);
    if (!data) { b->failed = 1; return 0; }
    b->data = data;
    b->cap = cap;
    return 1;
}

void sbuf_addn(sbuf *b, const char *text, size_t n) {
    if (!sbuf_reserve(b, n)) return;
    memcpy(b->data + b->len, text, n);
    b->len += n;
    b->data[b->len] = '\0';
}

void sbuf_add(sbuf *b, const char *text) { sbuf_addn(b, text, strlen(text)); }

void sbuf_printf(sbuf *b, const char *fmt, ...) {
    char small[128];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(small, sizeof small, fmt, ap);
    va_end(ap);
    if (n < 0) { b->failed = 1; return; }
    if ((size_t)n < sizeof small) { sbuf_addn(b, small, (size_t)n); return; }
    if (!sbuf_reserve(b, (size_t)n)) return;
    va_start(ap, fmt);
    vsnprintf(b->data + b->len, (size_t)n + 1, fmt, ap);
    va_end(ap);
    b->len += (size_t)n;
}

void sbuf_json_string(sbuf *b, const char *text) {
    sbuf_add(b, "\"");
    for (const unsigned char *p = (const unsigned char *)text; *p; p++) {
        switch (*p) {
        case '"': sbuf_add(b, "\\\""); break;
        case '\\': sbuf_add(b, "\\\\"); break;
        case '\n': sbuf_add(b, "\\n"); break;
        case '\r': sbuf_add(b, "\\r"); break;
        case '\t': sbuf_add(b, "\\t"); break;
        default:
            if (*p < 0x20 || *p == 0x7f) sbuf_printf(b, "\\u%04x", *p);
            /* "</" would let a string close a script tag if ever embedded. */
            else if (*p == '/' && p > (const unsigned char *)text && p[-1] == '<') sbuf_add(b, "\\/");
            else sbuf_addn(b, (const char *)p, 1);
        }
    }
    sbuf_add(b, "\"");
}

/* ------------------------------------------------------------ validation */

int text_valid(const char *text) {
    size_t len = strlen(text);
    if (len > STORE_TEXT_MAX) return 0;
    const unsigned char *p = (const unsigned char *)text;
    while (*p) {
        unsigned c = *p;
        if (c < 0x80) {
            if (c < 0x20 || c == 0x7f) return 0;
            p++;
            continue;
        }
        int n;
        unsigned cp;
        if ((c & 0xe0) == 0xc0) { n = 1; cp = c & 0x1f; }
        else if ((c & 0xf0) == 0xe0) { n = 2; cp = c & 0x0f; }
        else if ((c & 0xf8) == 0xf0) { n = 3; cp = c & 0x07; }
        else return 0;
        for (int i = 1; i <= n; i++) {
            if ((p[i] & 0xc0) != 0x80) return 0;
            cp = (cp << 6) | (p[i] & 0x3f);
        }
        if ((n == 1 && cp < 0x80) || (n == 2 && cp < 0x800) || (n == 3 && cp < 0x10000)) return 0;
        if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return 0;
        /* C1 control characters. */
        if (cp >= 0x80 && cp <= 0x9f) return 0;
        p += n + 1;
    }
    return 1;
}

int id_valid(const char *id) {
    size_t n = 0;
    for (; id[n]; n++) {
        char c = id[n];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return 0;
    }
    return n == STORE_ID_LEN;
}

int store_source_valid(const char *source) {
    if (!source || !*source) return 0;
    if (!strcmp(source, "local")) return 1;
    if (strncmp(source, "s_", 2) != 0) return 0;
    size_t n = strlen(source);
    if (n != 18) return 0;
    for (size_t i = 2; i < n; i++) {
        char c = source[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return 0;
    }
    return 1;
}

static void copy_user(char *dst, const char *user) {
    dst[0] = '\0';
    if (!user || strlen(user) > STORE_USER_MAX || !text_valid(user)) return;
    strcpy(dst, user);
}

int parse_int64(const char *text, int64_t *out) {
    if (!text || !*text) return 0;
    errno = 0;
    char *end;
    long long v = strtoll(text, &end, 10);
    if (errno || *end) return 0;
    *out = (int64_t)v;
    return 1;
}

static int hexval(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

int form_get(const char *body, const char *key, char *out, size_t outlen) {
    size_t klen = strlen(key);
    const char *p = body;
    while (p && *p) {
        const char *amp = strchr(p, '&');
        const char *end = amp ? amp : p + strlen(p);
        const char *eq = memchr(p, '=', (size_t)(end - p));
        size_t namelen = eq ? (size_t)(eq - p) : (size_t)(end - p);
        if (namelen == klen && memcmp(p, key, klen) == 0) {
            size_t o = 0;
            for (const char *v = eq ? eq + 1 : end; v < end; v++) {
                char c = *v;
                if (c == '+') c = ' ';
                else if (c == '%') {
                    if (end - v < 3) return -1;
                    int hi = hexval(v[1]), lo = hexval(v[2]);
                    if (hi < 0 || lo < 0) return -1;
                    c = (char)(hi * 16 + lo);
                    v += 2;
                }
                if (c == '\0' || o + 1 >= outlen) return -1;
                out[o++] = c;
            }
            out[o] = '\0';
            return 1;
        }
        p = amp ? amp + 1 : NULL;
    }
    return 0;
}

/* ------------------------------------------------------------ store */

void store_init(store *s) { memset(s, 0, sizeof *s); }

void store_free(store *s) { free(s->items); store_init(s); }

marker *store_find(store *s, const char *id) {
    for (size_t i = 0; i < s->count; i++)
        if (strcmp(s->items[i].id, id) == 0) return &s->items[i];
    return NULL;
}

static int marker_valid(const marker *m) {
    return id_valid(m->id) && store_source_valid(m->source)
        && m->channel >= 1 && m->channel <= STORE_MAX_CHANNEL
        && m->time >= STORE_TIME_MIN && m->time <= STORE_TIME_MAX && text_valid(m->text);
}

/* Inserts a copy sorted by time; equal times keep insertion order. */
static int store_insert(store *s, const marker *m, marker **placed) {
    if (s->count >= STORE_MAX_MARKERS) return STORE_ERR_FULL;
    if (s->count == s->capacity) {
        size_t cap = s->capacity ? s->capacity * 2 : 64;
        marker *items = realloc(s->items, cap * sizeof *items);
        if (!items) return STORE_ERR_NOMEM;
        s->items = items;
        s->capacity = cap;
    }
    size_t at = s->count;
    while (at > 0 && s->items[at - 1].time > m->time) at--;
    memmove(&s->items[at + 1], &s->items[at], (s->count - at) * sizeof *s->items);
    s->items[at] = *m;
    s->count++;
    if (placed) *placed = &s->items[at];
    return STORE_OK;
}

int store_create_in(store *s, const char *id, const char *source, int channel, int64_t time,
                    const char *text, const char *user, int64_t now, marker **created) {
    marker m;
    memset(&m, 0, sizeof m);
    if (!id || !id_valid(id) || !text || !text_valid(text)) return STORE_ERR_INVALID;
    if (!source || !*source) source = "local";
    if (!store_source_valid(source)) return STORE_ERR_INVALID;
    if (store_find(s, id)) return STORE_ERR_INVALID;
    strcpy(m.id, id);
    strcpy(m.source, source);
    m.channel = channel;
    m.time = time;
    strcpy(m.text, text);
    m.created_at = m.updated_at = now;
    copy_user(m.created_by, user);
    copy_user(m.updated_by, user);
    if (!marker_valid(&m)) return STORE_ERR_INVALID;
    return store_insert(s, &m, created);
}

int store_create(store *s, const char *id, int channel, int64_t time, const char *text,
                 const char *user, int64_t now, marker **created) {
    return store_create_in(s, id, "local", channel, time, text, user, now, created);
}

int store_update(store *s, const char *id, const char *text, const char *user, int64_t now,
                 marker **updated) {
    if (!id || !text || !text_valid(text)) return STORE_ERR_INVALID;
    marker *m = store_find(s, id);
    if (!m) return STORE_ERR_NOT_FOUND;
    strcpy(m->text, text);
    m->updated_at = now;
    copy_user(m->updated_by, user);
    if (updated) *updated = m;
    return STORE_OK;
}

int store_delete(store *s, const char *id) {
    if (!id) return STORE_ERR_INVALID;
    marker *m = store_find(s, id);
    if (!m) return STORE_ERR_NOT_FOUND;
    size_t at = (size_t)(m - s->items);
    memmove(&s->items[at], &s->items[at + 1], (s->count - at - 1) * sizeof *s->items);
    s->count--;
    return STORE_OK;
}

size_t store_prune_source(store *s, const char *source, int channel, int64_t before) {
    size_t kept = 0, removed = 0;
    for (size_t i = 0; i < s->count; i++) {
        if (!strcmp(s->items[i].source, source)
            && s->items[i].channel == channel && s->items[i].time < before) { removed++; continue; }
        if (kept != i) s->items[kept] = s->items[i];
        kept++;
    }
    s->count = kept;
    return removed;
}

size_t store_remove_source(store *s, const char *source) {
    size_t kept = 0;
    for (size_t i = 0; i < s->count; i++) {
        if (!strcmp(s->items[i].source, source)) continue;
        if (kept != i) s->items[kept] = s->items[i];
        kept++;
    }
    size_t removed = s->count - kept;
    s->count = kept;
    return removed;
}

size_t store_prune(store *s, int channel, int64_t before) {
    return store_prune_source(s, "local", channel, before);
}

/* ------------------------------------------------------------ JSON output */

void marker_to_json(const marker *m, sbuf *out) {
    sbuf_add(out, "{\"id\":");
    sbuf_json_string(out, m->id);
    sbuf_add(out, ",\"source\":");
    sbuf_json_string(out, m->source);
    sbuf_printf(out, ",\"channel\":%d,\"time\":%" PRId64 ",\"text\":", m->channel, m->time);
    sbuf_json_string(out, m->text);
    sbuf_printf(out, ",\"createdAt\":%" PRId64 ",\"updatedAt\":%" PRId64 ",\"createdBy\":",
                m->created_at, m->updated_at);
    sbuf_json_string(out, m->created_by);
    sbuf_add(out, ",\"updatedBy\":");
    sbuf_json_string(out, m->updated_by);
    sbuf_add(out, "}");
}

void store_to_json(const store *s, sbuf *out) {
    sbuf_printf(out, "{\"version\":%d,\"bookmarks\":[", STORE_VERSION);
    for (size_t i = 0; i < s->count; i++) {
        if (i) sbuf_add(out, ",\n");
        else sbuf_add(out, "\n");
        marker_to_json(&s->items[i], out);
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

static int put_utf8(char *out, size_t outlen, size_t *o, unsigned cp) {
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
        int h = hexval(c->p[i]);
        if (h < 0) return 0;
        v = v * 16 + (unsigned)h;
    }
    c->p += 4;
    *cp = v;
    return 1;
}

/* Reads a JSON string into out (NULL to skip). */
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
        if (outlen && !put_utf8(out, outlen, &o, cp)) return 0;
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

static int parse_marker(cursor *c, marker *m) {
    memset(m, 0, sizeof *m);
    if (!expect(c, '{')) return 0;
    skip_ws(c);
    if (c->p < c->end && *c->p == '}') { c->p++; return marker_valid(m); }
    if (!m->source[0]) strcpy(m->source, "local");
    for (;;) {
        char key[32];
        if (!parse_string(c, key, sizeof key) || !expect(c, ':')) return 0;
        int64_t v;
        int ok;
        if (!strcmp(key, "id")) ok = parse_string(c, m->id, sizeof m->id);
        else if (!strcmp(key, "source")) ok = parse_string(c, m->source, sizeof m->source);
        else if (!strcmp(key, "text")) ok = parse_string(c, m->text, sizeof m->text);
        else if (!strcmp(key, "createdBy")) ok = parse_string(c, m->created_by, sizeof m->created_by);
        else if (!strcmp(key, "updatedBy")) ok = parse_string(c, m->updated_by, sizeof m->updated_by);
        else if (!strcmp(key, "channel")) { ok = parse_number(c, &v) && v >= 0 && v <= INT_MAX; m->channel = (int)v; }
        else if (!strcmp(key, "time")) { ok = parse_number(c, &v); m->time = v; }
        else if (!strcmp(key, "createdAt")) { ok = parse_number(c, &v); m->created_at = v; }
        else if (!strcmp(key, "updatedAt")) { ok = parse_number(c, &v); m->updated_at = v; }
        else ok = skip_value(c);   /* fields of newer versions stay readable */
        if (!ok) return 0;
        skip_ws(c);
        if (c->p < c->end && *c->p == ',') { c->p++; continue; }
        if (!expect(c, '}')) return 0;
        return marker_valid(m);
    }
}

int store_parse(store *s, const char *json, size_t len) {
    cursor c = { json, json + len, 0 };
    store fresh;
    store_init(&fresh);
    int64_t version = -1;
    int result = STORE_ERR_CORRUPT;
    if (!expect(&c, '{')) goto done;
    skip_ws(&c);
    if (c.p < c.end && *c.p == '}') { c.p++; }
    else for (;;) {
        char key[32];
        if (!parse_string(&c, key, sizeof key) || !expect(&c, ':')) goto done;
        if (!strcmp(key, "version")) {
            if (!parse_number(&c, &version)) goto done;
        } else if (!strcmp(key, "bookmarks")) {
            if (!expect(&c, '[')) goto done;
            skip_ws(&c);
            if (c.p < c.end && *c.p == ']') c.p++;
            else for (;;) {
                marker m;
                if (!parse_marker(&c, &m) || store_find(&fresh, m.id)) goto done;
                int r = store_insert(&fresh, &m, NULL);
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
    /* A newer schema is not understood: refuse instead of overwriting it. */
    if (c.p != c.end || (version != 1 && version != STORE_VERSION)) goto done;
    if (version == 1) {
        for (size_t i = 0; i < fresh.count; i++) strcpy(fresh.items[i].source, "local");
    }
    store_free(s);
    *s = fresh;
    return STORE_OK;
done:
    store_free(&fresh);
    return result;
}

/* ------------------------------------------------------------ files */

int store_load(store *s, const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) {
        if (errno == ENOENT) { store_free(s); return STORE_OK; }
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
    else r = store_parse(s, b.data ? b.data : "", b.len);
    sbuf_free(&b);
    return r;
}

int store_save(const store *s, const char *path) {
    sbuf b;
    sbuf_init(&b);
    store_to_json(s, &b);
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
