/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * External camera sources of the Hub (ADR 0039). Plain libc store, host-tested;
 * credentials stay in the Hub service and are never included in public JSON.
 */
#ifndef MICROVMS_SOURCES_H
#define MICROVMS_SOURCES_H

#include <stddef.h>
#include <stdint.h>

#include "store.h"

#define SOURCES_VERSION 1
#define SOURCES_MAX 8
#define SOURCE_ID_LEN 18         /* "s_" + 16 hex */
#define SOURCE_NAME_MAX 64
#define SOURCE_URL_MAX 256
#define SOURCE_USER_MAX 64
#define SOURCE_PASS_MAX 128
#define SOURCE_MODEL_MAX 96
#define SOURCE_FIRMWARE_MAX 32
#define SOURCE_ERROR_MAX 160
#define SOURCE_MAX_CHANNELS 64

#define SRC_CAP_LIVE     (1u << 0)
#define SRC_CAP_ARCHIVE  (1u << 1)
#define SRC_CAP_EXPORT   (1u << 2)
#define SRC_CAP_PTZ      (1u << 3)
#define SRC_CAP_AUDIO    (1u << 4)
#define SRC_CAP_SNAPSHOT (1u << 5)
#define SRC_CAP_STORAGE  (1u << 6)
#define SRC_CAP_RULE     (1u << 7)

typedef struct {
    char id[SOURCE_ID_LEN + 1];
    char name[SOURCE_NAME_MAX + 1];
    char url[SOURCE_URL_MAX + 1];
    char username[SOURCE_USER_MAX + 1];
    char password[SOURCE_PASS_MAX + 1];   /* secret: stored 0600, never public */
    char model[SOURCE_MODEL_MAX + 1];
    char firmware[SOURCE_FIRMWARE_MAX + 1];
    int slot;               /* stable 0..7 slot for global channel ids */
    int channels;
    unsigned capabilities;
    int ntp_configured;
    char ntp_error[32];
    int clock_offset_ms;
    int64_t created_at;
    int64_t updated_at;
} source;

typedef struct {
    source *items;
    size_t count;
    size_t capacity;
} sources;

/* Runtime status (memory only, filled by the network front end). */
typedef struct {
    int online;           /* 1 online, 0 offline, -1 unknown */
    char last_error[SOURCE_ERROR_MAX + 1];
} source_status;

void sources_init(sources *s);
void sources_free(sources *s);
source *sources_find(sources *s, const char *id);

int source_id_valid(const char *id);
int source_name_valid(const char *name);
int source_url_normalize(const char *url, char *out, size_t outlen);
int source_user_valid(const char *user);
int source_password_valid(const char *password);

/* Returns SOURCES_OK or a negative SOURCES_ERR_* value. */
int sources_add(sources *s, const source *src);
int sources_remove(sources *s, const char *id);
int sources_rename(sources *s, const char *id, const char *name, int64_t now);

int sources_load(sources *s, const char *path);
int sources_save(const sources *s, const char *path);

/* Public JSON: no password, with runtime status merged in (may be NULL). */
void sources_to_public_json(const sources *s, const source_status *status, sbuf *out);
void source_to_public_json(const source *src, const source_status *st, sbuf *out);
void sources_to_store_json(const sources *s, sbuf *out);

#endif

/* Pure helpers shared with the HTTP front end. */
int firmware_supported(const char *version);   /* AXIS OS >= 11.11 */
/* Reads a top-level/nested JSON string or integer value by key (first match). */
int json_string_value(const char *json, const char *key, char *out, size_t outlen);
int json_int_value(const char *json, const char *key, long *out);
/* Builds a setNTPClientConfiguration body: hub first, existing primary second. */
int ntp_config_body(const char *current_json, const char *hub_ip, char *out, size_t outlen);
