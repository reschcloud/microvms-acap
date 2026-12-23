/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Marker (bookmark) store of the camera service: an in-memory list that is
 * loaded from and saved to one small JSON file in the app's localdata
 * directory. Plain libc only, so the logic builds and runs in host tests.
 */
#ifndef MICROVMS_STORE_H
#define MICROVMS_STORE_H

#include <stddef.h>
#include <stdint.h>

#define STORE_VERSION 2
#define STORE_MAX_MARKERS 2000
#define STORE_TEXT_MAX 1000      /* bytes of UTF-8; the UI limits to 250 characters */
#define STORE_USER_MAX 64
#define STORE_ID_LEN 16
#define STORE_MAX_CHANNEL 64
#define STORE_SOURCE_MAX 32

/* Valid marker times: 2000-01-01 .. 2100-01-01 UTC in milliseconds. */
#define STORE_TIME_MIN 946684800000LL
#define STORE_TIME_MAX 4102444800000LL

typedef struct {
    char id[STORE_ID_LEN + 1];
    char source[STORE_SOURCE_MAX + 1];
    int channel;
    int64_t time;
    int64_t created_at;
    int64_t updated_at;
    char text[STORE_TEXT_MAX + 1];
    char created_by[STORE_USER_MAX + 1];
    char updated_by[STORE_USER_MAX + 1];
} marker;

typedef struct {
    marker *items;
    size_t count;
    size_t capacity;
} store;

/* A growable string buffer for JSON output. */
typedef struct {
    char *data;
    size_t len;
    size_t cap;
    int failed;
} sbuf;

enum store_result {
    STORE_OK = 0,
    STORE_ERR_INVALID = -1,   /* bad request data */
    STORE_ERR_NOT_FOUND = -2,
    STORE_ERR_FULL = -3,
    STORE_ERR_IO = -4,
    STORE_ERR_NOMEM = -5,
    STORE_ERR_CORRUPT = -6,
};

void store_init(store *s);
void store_free(store *s);

/* Missing file = empty store. A corrupt file is reported, never overwritten
 * silently: the caller keeps it aside before writing a new one. */
int store_load(store *s, const char *path);
/* Atomic: write path.tmp, fsync, rename. */
int store_save(const store *s, const char *path);

int store_parse(store *s, const char *json, size_t len);
void store_to_json(const store *s, sbuf *out);
void marker_to_json(const marker *m, sbuf *out);

/* Operations. `now` is the camera clock in ms, `user` may be NULL. */
int store_create(store *s, const char *id, int channel, int64_t time, const char *text,
                 const char *user, int64_t now, marker **created);
int store_create_in(store *s, const char *id, const char *source, int channel, int64_t time,
                    const char *text, const char *user, int64_t now, marker **created);
int store_update(store *s, const char *id, const char *text, const char *user, int64_t now,
                 marker **updated);
int store_delete(store *s, const char *id);
/* Removes markers of `channel` that lie before `before`. Returns the number removed. */
size_t store_prune(store *s, int channel, int64_t before);
size_t store_prune_source(store *s, const char *source, int channel, int64_t before);
/* Removes every marker of a source that left the Hub. Returns the number removed. */
size_t store_remove_source(store *s, const char *source);
int store_source_valid(const char *source);

marker *store_find(store *s, const char *id);

/* Helpers shared with the FastCGI front end. */
int text_valid(const char *text);   /* valid UTF-8, length limit, no control chars */
int id_valid(const char *id);
/* Finds key in an application/x-www-form-urlencoded body and URL-decodes it.
 * Returns 1 if found, 0 if missing, -1 if the value does not fit. */
int form_get(const char *body, const char *key, char *out, size_t outlen);
int parse_int64(const char *text, int64_t *out);

void sbuf_init(sbuf *b);
void sbuf_free(sbuf *b);
void sbuf_add(sbuf *b, const char *text);
void sbuf_addn(sbuf *b, const char *text, size_t n);
void sbuf_printf(sbuf *b, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
void sbuf_json_string(sbuf *b, const char *text);

#endif
