/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Micro VMS camera service (ADR 0032, ADR 0039). The browser stays the user
 * interface; this process keeps the app in the Running state, supervises the
 * microvms-stats shell script, serves the marker store and acts as the Hub for
 * external Axis cameras:
 *
 *   GET  /local/microvms/bookmarks.cgi       viewer    list all markers
 *   POST /local/microvms/bookmarks-edit.cgi  operator  create/update/delete/prune
 *   GET  /local/microvms/sources.cgi         viewer    external sources (no secrets)
 *   POST /local/microvms/sources-edit.cgi    admin     create/delete/test sources
 *   GET/POST /local/microvms/vapix.cgi       viewer/   whitelisted VAPIX/API proxy;
 *                                            operator  writes require operator/admin
 *   GET  /local/microvms/stream-token.cgi    viewer    short-lived RTSP-WebSocket token
 *
 * Media streams (live/playback) go directly from the browser to the external
 * camera; only VAPIX control calls and file downloads pass through the Hub.
 */
#define _GNU_SOURCE
#include "discover.h"
#include "ntp.h"
#include "sources.h"
#include "store.h"

#include <ctype.h>
#include <curl/curl.h>
#include <errno.h>
#include <fcgiapp.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <syslog.h>
#include <time.h>
#include <unistd.h>

#define DATA_DIR "localdata"
#define DATA_FILE DATA_DIR "/bookmarks.json"
#define SOURCES_FILE DATA_DIR "/sources.json"
#define STATS_SCRIPT "./microvms-stats"
#define BODY_MAX 65536
#define API_BODY_LIMIT (8 * 1024 * 1024)
#define NTP_PORT 123

static store markers;
static sources cam_sources;
static source_status cam_status[SOURCES_MAX];
static volatile sig_atomic_t stopping;
static int ntp_ok;

static int read_body(FCGX_Request *req, char *buf, size_t size);

/* SIGTERM from the app framework: finish the current request, then leave. */
static void on_term(int sig) {
    (void)sig;
    stopping = 1;
    FCGX_ShutdownPending();
}

static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int64_t mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void sanitize_log(char *dst, size_t size, const char *src) {
    if (!size) return;
    size_t o = 0;
    for (const unsigned char *p = (const unsigned char *)(src ? src : ""); *p && o + 1 < size; p++) {
        unsigned char c = *p;
        dst[o++] = (c >= 0x20 && c != 0x7f) ? (char)c : ' ';
    }
    dst[o] = '\0';
}


/* ------------------------------------------------------------ stats script */

/* Restarts microvms-stats whenever it exits; it dies with this process. */
static void *supervise_stats(void *arg) {
    (void)arg;
    for (;;) {
        pid_t pid = fork();
        if (pid == 0) {
            prctl(PR_SET_PDEATHSIG, SIGTERM);
            if (getppid() == 1) _exit(0);
            execl(STATS_SCRIPT, STATS_SCRIPT, (char *)NULL);
            _exit(127);
        }
        if (pid > 0) {
            int status;
            while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
            syslog(LOG_WARNING, "microvms-stats exited (status %d), restarting", status);
        }
        sleep(5);
    }
    return NULL;
}

/* ------------------------------------------------------------ stores */

static void load_markers(void) {
    store_init(&markers);
    int r = store_load(&markers, DATA_FILE);
    if (r == STORE_OK) {
        syslog(LOG_INFO, "loaded %zu markers", markers.count);
        return;
    }
    /* Keep an unreadable file aside instead of overwriting it. */
    char aside[128];
    snprintf(aside, sizeof aside, DATA_FILE ".broken-%lld", (long long)(now_ms() / 1000));
    if (r == STORE_ERR_CORRUPT && rename(DATA_FILE, aside) == 0)
        syslog(LOG_ERR, "marker file unreadable, moved to %s", aside);
    else
        syslog(LOG_ERR, "cannot load markers (%d)", r);
    store_init(&markers);
}

static int persist(void) {
    int r = store_save(&markers, DATA_FILE);
    if (r != STORE_OK) {
        syslog(LOG_ERR, "cannot save markers (%d): %s", r, strerror(errno));
        store_load(&markers, DATA_FILE);
    }
    return r;
}

static void reset_statuses(void) {
    memset(cam_status, 0, sizeof cam_status);
    for (size_t i = 0; i < SOURCES_MAX; i++) cam_status[i].online = -1;
}

static void load_sources(void) {
    sources_init(&cam_sources);
    reset_statuses();
    int r = sources_load(&cam_sources, SOURCES_FILE);
    if (r == STORE_OK) {
        syslog(LOG_INFO, "loaded %zu external sources", cam_sources.count);
        return;
    }
    char aside[128];
    snprintf(aside, sizeof aside, SOURCES_FILE ".broken-%lld", (long long)(now_ms() / 1000));
    if (r == STORE_ERR_CORRUPT && rename(SOURCES_FILE, aside) == 0)
        syslog(LOG_ERR, "source file unreadable, moved to %s", aside);
    else
        syslog(LOG_ERR, "cannot load sources (%d)", r);
    sources_init(&cam_sources);
}

static int persist_sources(void) {
    int r = sources_save(&cam_sources, SOURCES_FILE);
    if (r != STORE_OK) {
        syslog(LOG_ERR, "cannot save sources (%d): %s", r, strerror(errno));
        sources_load(&cam_sources, SOURCES_FILE);
        reset_statuses();
    }
    return r;
}

/* ------------------------------------------------------------ responses */

static void reply(FCGX_Request *req, int status, const char *json) {
    const char *text = status == 200 ? "OK" : status == 400 ? "Bad Request" : status == 401 ? "Unauthorized"
        : status == 403 ? "Forbidden" : status == 404 ? "Not Found" : status == 405 ? "Method Not Allowed"
        : status == 413 ? "Payload Too Large" : status == 502 ? "Bad Gateway" : status == 507 ? "Insufficient Storage"
        : status == 504 ? "Gateway Timeout" : "Internal Server Error";
    FCGX_FPrintF(req->out,
                 "Status: %d %s\r\nContent-Type: application/json; charset=utf-8\r\n"
                 "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\r\n%s",
                 status, text, json);
}

static void reply_text(FCGX_Request *req, int status, const char *type, const char *body) {
    const char *text = status == 200 ? "OK" : status == 400 ? "Bad Request"
        : status == 403 ? "Forbidden" : status == 404 ? "Not Found" : "Bad Gateway";
    FCGX_FPrintF(req->out,
                 "Status: %d %s\r\nContent-Type: %s\r\n"
                 "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\r\n%s",
                 status, text, type, body);
}

static void reply_error(FCGX_Request *req, int status, const char *code) {
    char json[96];
    snprintf(json, sizeof json, "{\"error\":\"%s\"}\n", code);
    reply(req, status, json);
}

static void reply_store_error(FCGX_Request *req, int r) {
    if (r == STORE_ERR_NOT_FOUND) reply_error(req, 404, "not_found");
    else if (r == STORE_ERR_FULL) reply_error(req, 507, "full");
    else if (r == STORE_ERR_INVALID) reply_error(req, 400, "invalid");
    else reply_error(req, 500, "storage");
}

static void reply_marker(FCGX_Request *req, const marker *m) {
    sbuf b;
    sbuf_init(&b);
    sbuf_add(&b, "{\"bookmark\":");
    marker_to_json(m, &b);
    sbuf_add(&b, "}\n");
    if (b.failed) reply_error(req, 500, "memory");
    else reply(req, 200, b.data);
    sbuf_free(&b);
}

/* ------------------------------------------------------------ HTTP client */

typedef struct {
    long status;
    char content_type[128];
    char local_ip[64];
    sbuf body;
    CURLcode code;
    int too_large;
} http_result;

typedef struct {
    sbuf *body;
    size_t limit;
    int *too_large;
} buf_write_ctx;

static size_t curl_buf_write(char *ptr, size_t size, size_t nmemb, void *userdata) {
    buf_write_ctx *ctx = userdata;
    size_t n = size * nmemb;
    if (ctx->body->len + n > ctx->limit) {
        *ctx->too_large = 1;
        return 0;   /* abort transfer: response too large */
    }
    sbuf_addn(ctx->body, ptr, n);
    return n;
}

static void http_result_init(http_result *r) {
    memset(r, 0, sizeof *r);
    sbuf_init(&r->body);
}

static void http_result_free(http_result *r) {
    sbuf_free(&r->body);
}

static const char *curl_error_code(CURLcode code) {
    switch (code) {
    case CURLE_OPERATION_TIMEDOUT: return "timeout";
    case CURLE_COULDNT_CONNECT:
    case CURLE_COULDNT_RESOLVE_HOST:
    case CURLE_COULDNT_RESOLVE_PROXY: return "unreachable";
    case CURLE_SSL_CONNECT_ERROR:
    case CURLE_PEER_FAILED_VERIFICATION:
    case CURLE_SSL_CERTPROBLEM:
    case CURLE_SSL_CIPHER:
    case CURLE_SSL_CACERT_BADFILE: return "tls";
    default: return "http";
    }
}

static int http_request(const source *src, const char *method, const char *path,
                        const char *body, const char *content_type,
                        const char *username, const char *password, http_result *out) {
    http_result_init(out);
    out->code = CURLE_OK;
    CURL *curl = curl_easy_init();
    if (!curl) { out->code = CURLE_FAILED_INIT; return 0; }
    char url[SOURCE_URL_MAX + 2048];
    if (snprintf(url, sizeof url, "%s%s", src ? src->url : "", path) >= (int)sizeof url) {
        curl_easy_cleanup(curl);
        out->code = CURLE_URL_MALFORMAT;
        return 0;
    }
    char userpwd[SOURCE_USER_MAX + SOURCE_PASS_MAX + 4];
    snprintf(userpwd, sizeof userpwd, "%s:%s", username ? username : "", password ? password : "");
    int is_post = method && strcmp(method, "GET") != 0;

    curl_easy_setopt(curl, CURLOPT_URL, url);
    if (username && *username) {
        curl_easy_setopt(curl, CURLOPT_USERPWD, userpwd);
        curl_easy_setopt(curl, CURLOPT_HTTPAUTH, (long)CURLAUTH_ANY);
    }
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 0L);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 0L);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 5L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 25L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_USERAGENT, "Micro VMS Hub");
    if (is_post) {
        curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, method);
        curl_easy_setopt(curl, CURLOPT_POSTFIELDS, body ? body : "");
        curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, (long)(body ? strlen(body) : 0));
    } else {
        curl_easy_setopt(curl, CURLOPT_HTTPGET, 1L);
    }
    struct curl_slist *headers = NULL;
    char ctype[160];
    if (content_type && *content_type) {
        snprintf(ctype, sizeof ctype, "Content-Type: %s", content_type);
        headers = curl_slist_append(headers, ctype);
    }
    headers = curl_slist_append(headers, "Accept: */*");
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);

    buf_write_ctx ctx = { &out->body, API_BODY_LIMIT, &out->too_large };
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_buf_write);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &ctx);

    CURLcode rc = curl_easy_perform(curl);
    out->code = rc;
    if (rc == CURLE_OK) {
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &out->status);
        char *ct = NULL;
        if (curl_easy_getinfo(curl, CURLINFO_CONTENT_TYPE, &ct) == CURLE_OK && ct) {
            snprintf(out->content_type, sizeof out->content_type, "%s", ct);
        }
        char *ip = NULL;
        if (curl_easy_getinfo(curl, CURLINFO_LOCAL_IP, &ip) == CURLE_OK && ip) {
            snprintf(out->local_ip, sizeof out->local_ip, "%s", ip);
        }
    }
    curl_slist_free_all(headers);
    curl_easy_cleanup(curl);
    if (out->too_large) out->code = CURLE_WRITE_ERROR;
    return out->code == CURLE_OK;
}

/* Streaming proxy for large camera files (exports, snapshots). */
typedef struct {
    FCGX_Request *req;
    int headers_sent;
    long status;
    char content_type[128];
} stream_ctx;

static size_t curl_header_cb(char *ptr, size_t size, size_t nmemb, void *userdata) {
    stream_ctx *ctx = userdata;
    size_t n = size * nmemb;
    char line[512];
    if (n >= sizeof line) return n;
    memcpy(line, ptr, n);
    line[n] = '\0';
    if (!strncasecmp(line, "HTTP/", 5)) {
        const char *sp = strchr(line, ' ');
        ctx->status = sp ? strtol(sp + 1, NULL, 10) : 0;
        ctx->content_type[0] = '\0';
        ctx->headers_sent = 0;
    } else if (!strncasecmp(line, "Content-Type:", 13)) {
        const char *v = line + 13;
        while (*v == ' ' || *v == '\t') v++;
        size_t len = strcspn(v, "\r\n");
        if (len >= sizeof ctx->content_type) len = sizeof ctx->content_type - 1;
        memcpy(ctx->content_type, v, len);
        ctx->content_type[len] = '\0';
    }
    return n;
}

static size_t curl_stream_write(char *ptr, size_t size, size_t nmemb, void *userdata) {
    stream_ctx *ctx = userdata;
    size_t n = size * nmemb;
    if (!ctx->headers_sent) {
        long st = ctx->status ? ctx->status : 502;
        const char *type = ctx->content_type[0] ? ctx->content_type : "application/octet-stream";
        if (st < 200 || st >= 300) {
            FCGX_FPrintF(ctx->req->out, "Status: %ld Error\r\nContent-Type: application/json; charset=utf-8\r\n"
                         "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\r\n{\"error\":\"upstream\"}\n", st);
            ctx->headers_sent = 1;
            return 0;
        }
        FCGX_FPrintF(ctx->req->out, "Status: %ld OK\r\nContent-Type: %s\r\n"
                     "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\r\n", st, type);
        ctx->headers_sent = 1;
    }
    if (FCGX_PutStr(ptr, (int)n, ctx->req->out) < 0) return 0;
    return n;
}

static void proxy_stream(FCGX_Request *req, const source *src, const char *method, const char *path,
                          const char *body, const char *content_type) {
    CURL *curl = curl_easy_init();
    if (!curl) { reply_error(req, 502, "unreachable"); return; }
    char url[SOURCE_URL_MAX + 2048];
    snprintf(url, sizeof url, "%s%s", src->url, path);
    char userpwd[SOURCE_USER_MAX + SOURCE_PASS_MAX + 4];
    snprintf(userpwd, sizeof userpwd, "%s:%s", src->username, src->password);
    int is_post = method && strcmp(method, "GET") != 0;
    curl_easy_setopt(curl, CURLOPT_URL, url);
    curl_easy_setopt(curl, CURLOPT_USERPWD, userpwd);
    curl_easy_setopt(curl, CURLOPT_HTTPAUTH, (long)CURLAUTH_ANY);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 0L);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 0L);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 5L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 0L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_USERAGENT, "Micro VMS Hub");
    if (is_post) {
        curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, method);
        curl_easy_setopt(curl, CURLOPT_POSTFIELDS, body ? body : "");
        curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, (long)(body ? strlen(body) : 0));
    } else {
        curl_easy_setopt(curl, CURLOPT_HTTPGET, 1L);
    }
    struct curl_slist *headers = NULL;
    char ctype[160];
    if (content_type && *content_type) {
        snprintf(ctype, sizeof ctype, "Content-Type: %s", content_type);
        headers = curl_slist_append(headers, ctype);
    }
    headers = curl_slist_append(headers, "Accept: */*");
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
    stream_ctx ctx;
    memset(&ctx, 0, sizeof ctx);
    ctx.req = req;
    curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, curl_header_cb);
    curl_easy_setopt(curl, CURLOPT_HEADERDATA, &ctx);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_stream_write);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &ctx);
    CURLcode rc = curl_easy_perform(curl);
    if (!ctx.headers_sent) {
        if (rc != CURLE_OK) reply_error(req, 502, "unreachable");
        else reply_error(req, 502, "upstream");
    }
    curl_slist_free_all(headers);
    curl_easy_cleanup(curl);
}

/* ------------------------------------------------------------ helpers */

static int random_bytes(unsigned char *out, size_t n) {
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    size_t got = 0;
    while (got < n) {
        ssize_t r = read(fd, out + got, n - got);
        if (r <= 0) { close(fd); return 0; }
        got += (size_t)r;
    }
    close(fd);
    return 1;
}

static int random_source_id(char out[SOURCE_ID_LEN + 1]) {
    unsigned char raw[8];
    if (!random_bytes(raw, sizeof raw)) return 0;
    strcpy(out, "s_");
    for (size_t i = 0; i < sizeof raw; i++) sprintf(out + 2 + i * 2, "%02x", raw[i]);
    return 1;
}

static int random_password(char out[SOURCE_PASS_MAX + 1]) {
    static const char chars[] = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#%+-_";
    unsigned char raw[24];
    if (!random_bytes(raw, sizeof raw)) return 0;
    for (size_t i = 0; i < sizeof raw; i++) out[i] = chars[raw[i] % (sizeof chars - 1)];
    out[sizeof raw] = '\0';
    return 1;
}

static void form_add(sbuf *b, const char *key, const char *val) {
    if (b->len) sbuf_add(b, "&");
    sbuf_add(b, key);
    sbuf_add(b, "=");
    const unsigned char *p = (const unsigned char *)val;
    for (; *p; p++) {
        if ((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9')
            || *p == '-' || *p == '_' || *p == '.' || *p == '~') {
            sbuf_addn(b, (const char *)p, 1);
        } else {
            sbuf_printf(b, "%%%02X", *p);
        }
    }
}

static void copy_error_text(char *dst, size_t size, const char *text) {
    if (!size) return;
    if (!text) text = "";
    size_t n = 0;
    while (n + 1 < size && text[n]) n++;
    memcpy(dst, text, n);
    dst[n] = '\0';
}

static int group_has(const char *groups, const char *name) {
    if (!groups || !name) return 0;
    size_t n = strlen(name);
    const char *p = groups;
    while (*p) {
        while (*p && !isalpha((unsigned char)*p)) p++;
        const char *start = p;
        while (*p && (isalnum((unsigned char)*p) || *p == '_')) p++;
        if ((size_t)(p - start) == n && !strncasecmp(start, name, n)) return 1;
    }
    return 0;
}

static int parse_iso_utc(const char *text, int64_t *out) {
    struct tm tm;
    memset(&tm, 0, sizeof tm);
    if (sscanf(text, "%4d-%2d-%2dT%2d:%2d:%2d", &tm.tm_year, &tm.tm_mon, &tm.tm_mday,
               &tm.tm_hour, &tm.tm_min, &tm.tm_sec) != 6) return 0;
    tm.tm_year -= 1900;
    tm.tm_mon -= 1;
    time_t t = timegm(&tm);
    if (t == (time_t)-1) return 0;
    *out = (int64_t)t * 1000;
    return 1;
}

/* ------------------------------------------------------------ provisioning */

static const char *probe_version(const source *src, const char *user, const char *pass,
                                 char *model, size_t model_len, char *firmware, size_t firmware_len,
                                 char *local_ip, size_t local_ip_len, int *status_out) {
    http_result r;
    int ok = http_request(src, "POST", "/axis-cgi/basicdeviceinfo.cgi",
                          "{\"apiVersion\":\"1.0\",\"method\":\"getAllUnrestrictedProperties\"}",
                          "application/json", user, pass, &r);
    if (status_out) *status_out = (int)r.status;
    if (!ok) {
        const char *code = curl_error_code(r.code);
        http_result_free(&r);
        return code;
    }
    if (r.status == 401 || r.status == 403) {
        http_result_free(&r);
        return "auth";
    }
    if (r.status != 200) {
        http_result_free(&r);
        return "http";
    }
    if (model && model_len) {
        if (!json_string_value(r.body.data, "ProdFullName", model, model_len)
            && !json_string_value(r.body.data, "ProdShortName", model, model_len))
            json_string_value(r.body.data, "ProdNbr", model, model_len);
    }
    if (firmware && firmware_len) json_string_value(r.body.data, "Version", firmware, firmware_len);
    if (local_ip && local_ip_len && r.local_ip[0]) {
        snprintf(local_ip, local_ip_len, "%s", r.local_ip);
    }
    http_result_free(&r);
    return NULL;
}

static int create_remote_account(const source *src, const char *root_user, const char *root_pass,
                                 const char *new_pass, const char **error) {
    char pwd[SOURCE_PASS_MAX + 1];
    snprintf(pwd, sizeof pwd, "%s", new_pass);
    for (int attempt = 0; attempt < 2; attempt++) {
        sbuf body;
        sbuf_init(&body);
        form_add(&body, "action", "add");
        form_add(&body, "user", "microvms");
        form_add(&body, "pwd", pwd);
        form_add(&body, "grp", "users");
        form_add(&body, "sgrp", "admin:operator:viewer:ptz");
        form_add(&body, "comment", "Micro VMS Hub");
        form_add(&body, "strict_pwd", "1");
        http_result r;
        int ok = http_request(src, "POST", "/axis-cgi/pwdgrp.cgi", body.data,
                              "application/x-www-form-urlencoded", root_user, root_pass, &r);
        sbuf_free(&body);
        if (!ok) {
            const char *code = curl_error_code(r.code);
            http_result_free(&r);
            *error = code;
            return 0;
        }
        if (r.status == 401 || r.status == 403) {
            http_result_free(&r);
            *error = "auth";
            return 0;
        }
        int error_body = r.body.data && strstr(r.body.data, "Error") != NULL;
        int good = r.status == 200 && !error_body;
        http_result_free(&r);
        if (good) return 1;
        if (attempt == 0) {
            /* The account may already exist from an earlier attempt: remove and recreate
             * so its group rights match what the Hub needs. */
            sbuf del;
            sbuf_init(&del);
            form_add(&del, "action", "remove");
            form_add(&del, "user", "microvms");
            http_result d;
            if (http_request(src, "POST", "/axis-cgi/pwdgrp.cgi", del.data,
                             "application/x-www-form-urlencoded", root_user, root_pass, &d)) {
                /* ignore response; the add below reports the real error */
            }
            http_result_free(&d);
            sbuf_free(&del);
        }
    }
    *error = "account";
    return 0;
}

static char *fetch_param_value(const source *src, const char *group, int *status_out) {
    char path[256];
    snprintf(path, sizeof path, "/axis-cgi/param.cgi?action=list&group=%s", group);
    http_result r;
    if (!http_request(src, "GET", path, NULL, NULL, src->username, src->password, &r)) {
        if (status_out) *status_out = 0;
        http_result_free(&r);
        return NULL;
    }
    if (status_out) *status_out = (int)r.status;
    if (r.status != 200) { http_result_free(&r); return NULL; }
    char *out = strdup(r.body.data ? r.body.data : "");
    http_result_free(&r);
    return out;
}

static void probe_source_features(source *src) {
    src->channels = 1;
    src->capabilities = SRC_CAP_LIVE | SRC_CAP_ARCHIVE | SRC_CAP_EXPORT | SRC_CAP_SNAPSHOT | SRC_CAP_RULE;
    int st = 0;
    char *v = fetch_param_value(src, "Properties.Image.NbrOfViews", &st);
    if (v) {
        char *eq = strrchr(v, '=');
        if (eq) {
            long n = strtol(eq + 1, NULL, 10);
            if (n >= 1 && n <= SOURCE_MAX_CHANNELS) src->channels = (int)n;
        }
        free(v);
    }
    v = fetch_param_value(src, "Properties.PTZ.PTZ", &st);
    if (v) {
        if (strstr(v, "=yes")) src->capabilities |= SRC_CAP_PTZ;
        free(v);
    }
    v = fetch_param_value(src, "Properties.Audio.Audio", &st);
    if (v) {
        if (strstr(v, "=yes")) src->capabilities |= SRC_CAP_AUDIO;
        free(v);
    }
    v = fetch_param_value(src, "Properties.LocalStorage.LocalStorage", &st);
    if (v) {
        if (strstr(v, "=yes")) src->capabilities |= SRC_CAP_STORAGE;
        free(v);
    }
}

static int configure_remote_ntp(const source *src, const char *hub_ip, const char **error) {
    char body[512];
    if (!ntp_config_body(hub_ip, body, sizeof body)) { *error = "ntp"; return 0; }
    http_result r;
    int ok = http_request(src, "POST", "/axis-cgi/ntp.cgi", body, "application/json",
                          src->username, src->password, &r);
    if (!ok) {
        *error = curl_error_code(r.code);
        http_result_free(&r);
        return 0;
    }
    if (r.status == 401 || r.status == 403) {
        http_result_free(&r);
        *error = "auth";
        return 0;
    }
    int good = r.status == 200 && !(r.body.data && strstr(r.body.data, "\"error\""));
    http_result_free(&r);
    if (!good) { *error = "ntp"; return 0; }
    return 1;
}

static void measure_source_clock(source *src) {
    http_result r;
    int ok = http_request(src, "POST", "/axis-cgi/time.cgi",
                          "{\"apiVersion\":\"1.0\",\"method\":\"getDateTimeInfo\"}",
                          "application/json", src->username, src->password, &r);
    if (ok && r.status == 200) {
        char dt[64];
        int64_t remote = 0;
        if (json_string_value(r.body.data, "dateTime", dt, sizeof dt) && parse_iso_utc(dt, &remote)) {
            int64_t off = now_ms() - remote;
            if (off > 86400000LL) off = 86400000LL;
            if (off < -86400000LL) off = -86400000LL;
            src->clock_offset_ms = (int)off;
        }
    }
    http_result_free(&r);
}

/* ------------------------------------------------------------ marker handlers */

static int random_id(char out[STORE_ID_LEN + 1]) {
    unsigned char raw[STORE_ID_LEN / 2];
    if (!random_bytes(raw, sizeof raw)) return 0;
    for (size_t i = 0; i < sizeof raw; i++) sprintf(out + i * 2, "%02x", raw[i]);
    return 1;
}

static void handle_list(FCGX_Request *req) {
    sbuf b;
    sbuf_init(&b);
    store_to_json(&markers, &b);
    if (b.failed) reply_error(req, 500, "memory");
    else reply(req, 200, b.data);
    sbuf_free(&b);
}

static int field_int(const char *body, const char *key, int64_t *out) {
    char text[32];
    return form_get(body, key, text, sizeof text) == 1 && parse_int64(text, out);
}

static void handle_edit(FCGX_Request *req, const char *body) {
    const char *user = FCGX_GetParam("REMOTE_USER", req->envp);
    char op[16], id[STORE_ID_LEN + 1], text[STORE_TEXT_MAX + 1], source[STORE_SOURCE_MAX + 1];
    int64_t channel, time, before;
    int r;
    marker *m = NULL;

    if (form_get(body, "op", op, sizeof op) != 1) { reply_error(req, 400, "op"); return; }
    int has_text = form_get(body, "text", text, sizeof text);
    if (has_text < 0) { reply_error(req, 400, "text"); return; }
    if (has_text == 0) text[0] = '\0';
    int has_source = form_get(body, "source", source, sizeof source);
    if (has_source < 0) { reply_error(req, 400, "source"); return; }
    if (has_source == 0 || !source[0]) strcpy(source, "local");
    if (!store_source_valid(source)) { reply_error(req, 400, "source"); return; }

    if (!strcmp(op, "create")) {
        if (!field_int(body, "channel", &channel) || !field_int(body, "time", &time)
            || channel < 1 || channel > STORE_MAX_CHANNEL) { reply_error(req, 400, "invalid"); return; }
        if (!random_id(id)) { reply_error(req, 500, "random"); return; }
        r = store_create_in(&markers, id, source, (int)channel, time, text, user, now_ms(), &m);
    } else if (!strcmp(op, "update")) {
        if (form_get(body, "id", id, sizeof id) != 1 || has_text != 1) { reply_error(req, 400, "invalid"); return; }
        r = store_update(&markers, id, text, user, now_ms(), &m);
    } else if (!strcmp(op, "delete")) {
        if (form_get(body, "id", id, sizeof id) != 1) { reply_error(req, 400, "invalid"); return; }
        r = store_delete(&markers, id);
    } else if (!strcmp(op, "prune")) {
        if (!field_int(body, "channel", &channel) || !field_int(body, "before", &before)
            || channel < 1 || channel > STORE_MAX_CHANNEL || before < STORE_TIME_MIN) {
            reply_error(req, 400, "invalid");
            return;
        }
        size_t removed = store_prune_source(&markers, source, (int)channel, before);
        if (removed && persist() != STORE_OK) { reply_error(req, 500, "storage"); return; }
        if (removed) syslog(LOG_INFO, "pruned %zu markers of %s channel %lld", removed, source, (long long)channel);
        char json[64];
        snprintf(json, sizeof json, "{\"removed\":%zu}\n", removed);
        reply(req, 200, json);
        return;
    } else {
        reply_error(req, 400, "op");
        return;
    }

    if (r != STORE_OK) { reply_store_error(req, r); return; }
    marker saved;
    if (m) saved = *m;
    if (persist() != STORE_OK) { reply_error(req, 500, "storage"); return; }
    if (m) reply_marker(req, &saved);
    else reply(req, 200, "{\"ok\":true}\n");
}

/* ------------------------------------------------------------ source handlers */

static void handle_sources_list(FCGX_Request *req) {
    sbuf b;
    sbuf_init(&b);
    sources_to_public_json(&cam_sources, cam_status, &b);
    if (b.failed) reply_error(req, 500, "memory");
    else reply(req, 200, b.data);
    sbuf_free(&b);
}

static void set_source_status(size_t index, int online, const char *error) {
    if (index >= SOURCES_MAX) return;
    cam_status[index].online = online;
    cam_status[index].last_error[0] = '\0';
    if (error && *error) {
        snprintf(cam_status[index].last_error, sizeof cam_status[index].last_error, "%s", error);
    }
}

static void handle_sources_edit(FCGX_Request *req, const char *body) {
    char op[16];
    if (form_get(body, "op", op, sizeof op) != 1) { reply_error(req, 400, "op"); return; }
    if (!strcmp(op, "create")) {
        char name[SOURCE_NAME_MAX + 1], url[SOURCE_URL_MAX + 1], root_user[SOURCE_USER_MAX + 1], root_pass[SOURCE_PASS_MAX + 1];
        if (form_get(body, "name", name, sizeof name) != 1 || !source_name_valid(name)
            || form_get(body, "url", url, sizeof url) != 1
            || form_get(body, "root_user", root_user, sizeof root_user) != 1 || !source_user_valid(root_user)
            || form_get(body, "root_password", root_pass, sizeof root_pass) != 1 || !source_password_valid(root_pass)) {
            reply_error(req, 400, "invalid");
            return;
        }
        if (cam_sources.count >= SOURCES_MAX) { reply_error(req, 400, "limit"); return; }
        source src;
        memset(&src, 0, sizeof src);
        if (!random_source_id(src.id) || !random_password(src.password)) { reply_error(req, 500, "random"); return; }
        strcpy(src.name, name);
        if (!source_url_normalize(url, src.url, sizeof src.url)) { reply_error(req, 400, "url"); return; }
        strcpy(src.username, "microvms");
        int used_slots[SOURCES_MAX] = {0};
        for (size_t i = 0; i < cam_sources.count; i++) used_slots[cam_sources.items[i].slot] = 1;
        src.slot = 0;
        while (src.slot < SOURCES_MAX && used_slots[src.slot]) src.slot++;
        src.channels = 1;
        src.capabilities = SRC_CAP_LIVE | SRC_CAP_ARCHIVE | SRC_CAP_EXPORT | SRC_CAP_SNAPSHOT | SRC_CAP_RULE;
        src.created_at = src.updated_at = now_ms();

        char local_ip[64] = "";
        char model[SOURCE_MODEL_MAX + 1] = "", firmware[SOURCE_FIRMWARE_MAX + 1] = "";
        int http_status = 0;
        syslog(LOG_INFO, "source create start id=%s url=%s root_user=%s", src.id, src.url, root_user);
        const char *err = probe_version(&src, root_user, root_pass, model, sizeof model,
                                        firmware, sizeof firmware, local_ip, sizeof local_ip, &http_status);
        if (err) {
            syslog(LOG_WARNING, "source create id=%s url=%s probe failed: %s (HTTP %d)", src.id, src.url, err, http_status);
            reply_error(req, 502, err);
            return;
        }
        if (!firmware_supported(firmware)) {
            syslog(LOG_WARNING, "source create id=%s url=%s firmware rejected: %s", src.id, src.url, firmware);
            reply_error(req, 400, "firmware");
            return;
        }
        const char *cl = NULL;
        if (!create_remote_account(&src, root_user, root_pass, src.password, &cl)) {
            syslog(LOG_WARNING, "source create id=%s url=%s microvms account failed: %s", src.id, src.url, cl ? cl : "account");
            reply_error(req, 502, cl ? cl : "account");
            return;
        }
        syslog(LOG_INFO, "source create id=%s url=%s account microvms ready", src.id, src.url);
        /* The microvms account must work and see channels/capabilities. */
        int st = 0;
        char *v = fetch_param_value(&src, "Properties.Image.NbrOfViews", &st);
        if (!v && (st == 401 || st == 403)) { reply_error(req, 502, "account"); return; }
        free(v);
        probe_source_features(&src);
        snprintf(src.model, sizeof src.model, "%s", model);
        snprintf(src.firmware, sizeof src.firmware, "%s", firmware);
        /* NTP is best effort: a failure keeps the source usable and is shown
         * with its reason in the Hub menu instead of blocking the setup. */
        if (!local_ip[0]) {
            copy_error_text(src.ntp_error, sizeof src.ntp_error, "address");
        } else if (!ntp_ok) {
            copy_error_text(src.ntp_error, sizeof src.ntp_error, "bind");
        } else if (!configure_remote_ntp(&src, local_ip, &cl)) {
            copy_error_text(src.ntp_error, sizeof src.ntp_error, cl ? cl : "ntp");
        } else {
            src.ntp_configured = 1;
        }
        if (src.ntp_configured)
            syslog(LOG_INFO, "source create id=%s ntp configured via hub %s", src.id, local_ip);
        else
            syslog(LOG_WARNING, "source create id=%s ntp not configured (%s, hub %s)", src.id,
                   src.ntp_error, local_ip[0] ? local_ip : "-");
        measure_source_clock(&src);
        syslog(LOG_INFO, "source create id=%s model=%s firmware=%s channels=%d caps=0x%x clockOffset=%dms",
               src.id, src.model, src.firmware, src.channels, src.capabilities, src.clock_offset_ms);
        int add = sources_add(&cam_sources, &src);
        if (add != STORE_OK) { reply_store_error(req, add); return; }
        set_source_status(cam_sources.count - 1, 1, "");
        if (persist_sources() != STORE_OK) {
            sources_remove(&cam_sources, src.id);
            reset_statuses();
            reply_error(req, 500, "storage");
            return;
        }
        source saved = *sources_find(&cam_sources, src.id);
        sbuf b;
        sbuf_init(&b);
        sbuf_add(&b, "{\"source\":");
        source_to_public_json(&saved, &cam_status[cam_sources.count - 1], &b);
        sbuf_add(&b, "}\n");
        reply(req, 200, b.data);
        sbuf_free(&b);
        return;
    }
    if (!strcmp(op, "delete")) {
        char id[SOURCE_ID_LEN + 1];
        if (form_get(body, "id", id, sizeof id) != 1 || !source_id_valid(id)) {
            reply_error(req, 400, "invalid");
            return;
        }
        source *src = sources_find(&cam_sources, id);
        if (!src) { reply_error(req, 404, "not_found"); return; }
        syslog(LOG_INFO, "source delete id=%s url=%s", id, src->url);
        size_t index = (size_t)(src - cam_sources.items);
        sources_remove(&cam_sources, id);
        for (size_t i = index; i + 1 < SOURCES_MAX; i++) cam_status[i] = cam_status[i + 1];
        memset(&cam_status[SOURCES_MAX - 1], 0, sizeof cam_status[0]);
        cam_status[SOURCES_MAX - 1].online = -1;
        if (persist_sources() != STORE_OK) { reply_error(req, 500, "storage"); return; }
        reply(req, 200, "{\"ok\":true}\n");
        return;
    }
    if (!strcmp(op, "rename")) {
        char id[SOURCE_ID_LEN + 1], name[SOURCE_NAME_MAX + 1];
        if (form_get(body, "id", id, sizeof id) != 1 || !source_id_valid(id)
            || form_get(body, "name", name, sizeof name) != 1 || !source_name_valid(name)) {
            reply_error(req, 400, "invalid");
            return;
        }
        source *src = sources_find(&cam_sources, id);
        if (!src) { reply_error(req, 404, "not_found"); return; }
        syslog(LOG_INFO, "source rename id=%s name=%s", id, name);
        size_t index = (size_t)(src - cam_sources.items);
        int r = sources_rename(&cam_sources, id, name, now_ms());
        if (r != STORE_OK) { reply_store_error(req, r); return; }
        if (persist_sources() != STORE_OK) { reply_error(req, 500, "storage"); return; }
        sbuf b;
        sbuf_init(&b);
        sbuf_add(&b, "{\"source\":");
        source_to_public_json(src, &cam_status[index], &b);
        sbuf_add(&b, "}\n");
        reply(req, 200, b.data);
        sbuf_free(&b);
        return;
    }
    if (!strcmp(op, "test")) {
        char id[SOURCE_ID_LEN + 1];
        if (form_get(body, "id", id, sizeof id) != 1 || !source_id_valid(id)) {
            reply_error(req, 400, "invalid");
            return;
        }
        source *src = sources_find(&cam_sources, id);
        if (!src) { reply_error(req, 404, "not_found"); return; }
        char model[SOURCE_MODEL_MAX + 1], firmware[SOURCE_FIRMWARE_MAX + 1];
        int st = 0;
        const char *err = probe_version(src, src->username, src->password, model, sizeof model,
                                        firmware, sizeof firmware, NULL, 0, &st);
        size_t index = (size_t)(src - cam_sources.items);
        set_source_status(index, err ? 0 : 1, err);
        if (err) {
            syslog(LOG_WARNING, "source test id=%s url=%s failed: %s", id, src->url, err);
            reply_error(req, 502, err);
            return;
        }
        syslog(LOG_INFO, "source test id=%s url=%s ok model=%s firmware=%s", id, src->url, model, firmware);
        if (model[0]) snprintf(src->model, sizeof src->model, "%s", model);
        if (firmware[0]) snprintf(src->firmware, sizeof src->firmware, "%s", firmware);
        measure_source_clock(src);
        if (persist_sources() != STORE_OK) { reply_error(req, 500, "storage"); return; }
        sbuf b;
        sbuf_init(&b);
        sbuf_add(&b, "{\"source\":");
        source_to_public_json(src, &cam_status[index], &b);
        sbuf_add(&b, "}\n");
        reply(req, 200, b.data);
        sbuf_free(&b);
        return;
    }
    reply_error(req, 400, "op");
}

/* ------------------------------------------------------------ VAPIX proxy */

static int path_allowed(const char *url) {
    if (!url || url[0] != '/' || strlen(url) > 4000) return 0;
    if (strstr(url, "..") || strchr(url, '\\')) return 0;
    for (const unsigned char *p = (const unsigned char *)url; *p; p++)
        if (*p < 0x20 || *p == 0x7f || *p == ' ') return 0;
    return !strncmp(url, "/axis-cgi/", 10) || !strcmp(url, "/vapix/services")
        || !strncmp(url, "/vapix/services?", 16);
}

/* Checks that every query key is in the comma list; optionally returns action value. */
static int query_keys_allowed(const char *url, const char *allowed_keys, char *action, size_t action_len) {
    const char *q = strchr(url, '?');
    if (action && action_len) action[0] = '\0';
    if (!q) return 1;
    const char *p = q + 1;
    while (*p) {
        const char *end = strchr(p, '&');
        if (!end) end = p + strlen(p);
        const char *eq = memchr(p, '=', (size_t)(end - p));
        size_t klen = eq ? (size_t)(eq - p) : (size_t)(end - p);
        int ok = 0;
        const char *a = allowed_keys;
        while (*a) {
            const char *comma = strchr(a, ',');
            size_t alen = comma ? (size_t)(comma - a) : strlen(a);
            if (alen == klen && !strncmp(a, p, klen)) { ok = 1; break; }
            if (!comma) break;
            a = comma + 1;
        }
        if (!ok) return 0;
        if (action && action_len && klen == 6 && !strncmp(p, "action", 6)) {
            const char *v = eq ? eq + 1 : end;
            size_t vlen = (size_t)(end - v);
            if (vlen >= action_len) return 0;
            memcpy(action, v, vlen);
            action[vlen] = '\0';
        }
        p = *end ? end + 1 : end;
    }
    return 1;
}

/* Decides whether a proxied call is allowed and whether it is a write. */
static int method_is(const char *body, const char *want) {
    char method[64];
    return json_string_value(body, "method", method, sizeof method) && !strcmp(method, want);
}

static int proxy_access(const char *method, const char *url, const char *groups,
                        const char *body, int *is_write, const char **error) {
    int admin = group_has(groups, "admin");
    int operator_ = admin || group_has(groups, "operator");
    int ptz = group_has(groups, "ptz");
    int post = strcmp(method, "POST") == 0;
    int get = strcmp(method, "GET") == 0;
    *is_write = 0;
    *error = NULL;
    if (!get && !post) { *error = "method"; return 0; }
    if (!path_allowed(url)) { *error = "invalid"; return 0; }
    if (!strncmp(url, "/vapix/services", 15)) {
        if (!post || !admin) { *error = admin ? "method" : "rights"; return 0; }
        *is_write = 1;
        return 1;
    }
    const char *p = url + 10;   /* after /axis-cgi/ */
    if (!strncmp(p, "param.cgi", 9)) {
        char action[16];
        if (!get || !query_keys_allowed(url, "action,group", action, sizeof action) || strcmp(action, "list")) {
            *error = "rights";
            return 0;
        }
        return 1;
    }
    if (!strncmp(p, "basicdeviceinfo.cgi", 19)) {
        if (!post || !method_is(body, "getAllUnrestrictedProperties")) {
            *error = "method";
            return 0;
        }
        return 1;
    }
    if (!strncmp(p, "time.cgi", 8)) {
        if (!post || !method_is(body, "getDateTimeInfo")) { *error = "method"; return 0; }
        return 1;
    }
    if (!strncmp(p, "streamprofile.cgi", 17)) {
        if (!post || !method_is(body, "list")) { *error = "method"; return 0; }
        return 1;
    }
    if (!strncmp(p, "network_settings.cgi", 20)) {
        if (!post || !method_is(body, "getNetworkInfo")) { *error = "method"; return 0; }
        return 1;
    }
    if (!strncmp(p, "record/list.cgi", 15) || !strncmp(p, "disks/list.cgi", 14)
        || !strncmp(p, "jpg/image.cgi", 13)
        || !strncmp(p, "record/export/exportrecording.cgi", 33)
        || !strncmp(p, "usergroup.cgi", 13)) {
        if (!get) { *error = "method"; return 0; }
        return 1;
    }
    if (!strncmp(p, "com/ptz.cgi", 11)) {
        if (!get) { *error = "method"; return 0; }
        if (query_keys_allowed(url, "camera,query,info", NULL, 0)
            && (strstr(url, "query=") || strstr(url, "info=1"))) return 1;
        if (!query_keys_allowed(url, "camera,continuouspantiltmove,continuouszoommove,center,areazoom,"
                               "move,gotoserverpresetname,query,info,imagewidth,imageheight,pan,tilt,zoom",
                               NULL, 0)) {
            *error = "invalid";
            return 0;
        }
        *is_write = 1;
        if (!(operator_ || ptz)) { *error = "rights"; return 0; }
        return 1;
    }
    if (!strncmp(p, "virtualinput/activate.cgi", 25) || !strncmp(p, "virtualinput/deactivate.cgi", 27)) {
        if (!get || !query_keys_allowed(url, "schemaversion,port", NULL, 0)) { *error = "method"; return 0; }
        *is_write = 1;
        if (!operator_) { *error = "rights"; return 0; }
        return 1;
    }
    *error = "invalid";
    return 0;
}

static void handle_vapix(FCGX_Request *req) {
    const char *method = FCGX_GetParam("REQUEST_METHOD", req->envp);
    const char *query = FCGX_GetParam("QUERY_STRING", req->envp);
    if (!method || !query) { reply_error(req, 400, "request"); return; }
    char source_id[SOURCE_ID_LEN + 1], url[4096];
    if (form_get(query, "source", source_id, sizeof source_id) != 1 || !source_id_valid(source_id)
        || form_get(query, "url", url, sizeof url) != 1) {
        reply_error(req, 400, "invalid");
        return;
    }
    source *src = sources_find(&cam_sources, source_id);
    if (!src) { reply_error(req, 404, "not_found"); return; }
    static char body[BODY_MAX];
    if (!strcmp(method, "POST")) {
        if (read_body(req, body, sizeof body) < 0) { reply_error(req, 413, "body"); return; }
    } else body[0] = '\0';
    size_t index = (size_t)(src - cam_sources.items);
    const char *groups = FCGX_GetParam("USER_GROUPS", req->envp);
    int is_write = 0;
    const char *err = NULL;
    if (!proxy_access(method, url, groups, body, &is_write, &err)) { reply_error(req, 403, err ? err : "rights"); return; }
    if (is_write) {
        const char *xrw = FCGX_GetParam("HTTP_X_REQUESTED_WITH", req->envp);
        if (!xrw || strcmp(xrw, "microvms")) { reply_error(req, 403, "csrf"); return; }
    }
    const char *ctype = FCGX_GetParam("CONTENT_TYPE", req->envp);

    int path_len = (int)strcspn(url, "?");
    int stream_file = !strncmp(url, "/axis-cgi/record/export/exportrecording.cgi", 43)
        || !strncmp(url, "/axis-cgi/jpg/image.cgi", 23);
    int64_t t0 = mono_ms();
    if (stream_file) {
        syslog(LOG_INFO, "vapix stream source=%s method=%s path=%.*s", source_id, method, path_len, url);
        proxy_stream(req, src, method, url, body, ctype);
        set_source_status(index, 1, "");
        syslog(LOG_INFO, "vapix stream source=%s path=%.*s finished in %lld ms", source_id, path_len, url,
               (long long)(mono_ms() - t0));
        return;
    }
    http_result r;
    int ok = http_request(src, method, url, body, ctype, src->username, src->password, &r);
    if (!ok) {
        const char *code = curl_error_code(r.code);
        syslog(LOG_WARNING, "vapix source=%s method=%s path=%.*s failed: %s (curl %d, %lld ms)",
               source_id, method, path_len, url, code, (int)r.code, (long long)(mono_ms() - t0));
        set_source_status(index, 0, code);
        http_result_free(&r);
        reply_error(req, 502, code);
        return;
    }
    syslog(LOG_INFO, "vapix source=%s method=%s path=%.*s upstream=%ld (%lld ms)",
           source_id, method, path_len, url, r.status, (long long)(mono_ms() - t0));
    set_source_status(index, r.status == 401 || r.status == 403 ? 0 : 1,
                      r.status == 401 || r.status == 403 ? "auth" : "");
    const char *type = r.content_type[0] ? r.content_type : "text/plain; charset=utf-8";
    if (r.status == 401 || r.status == 403) {
        http_result_free(&r);
        reply_error(req, 502, "auth");
        return;
    }
    if (r.status < 200 || r.status >= 300) {
        http_result_free(&r);
        reply_error(req, 502, "http");
        return;
    }
    reply_text(req, 200, type, r.body.data ? r.body.data : "");
    http_result_free(&r);
}

static void handle_stream_token(FCGX_Request *req) {
    const char *query = FCGX_GetParam("QUERY_STRING", req->envp);
    /* The stream library appends its own cache-buster with "?" to the tokenUri:
     * "...?source=s_...?1797...". Use a generous buffer before cutting it off:
     * form_get() rejects values that do not fit, so a SOURCE_ID_LEN buffer would
     * fail before the "?..." is removed. */
    char source_raw[128];
    if (!query || form_get(query, "source", source_raw, sizeof source_raw) != 1) {
        syslog(LOG_WARNING, "stream-token request without usable source (query=%.80s)",
               query ? query : "");
        reply_error(req, 400, "invalid");
        return;
    }
    char *extra = strchr(source_raw, '?');
    if (extra) *extra = '\0';
    char source_id[SOURCE_ID_LEN + 1];
    if (!source_id_valid(source_raw)) {
        syslog(LOG_WARNING, "stream-token invalid source id (%.40s)", source_raw);
        reply_error(req, 400, "invalid");
        return;
    }
    memcpy(source_id, source_raw, SOURCE_ID_LEN);
    source_id[SOURCE_ID_LEN] = '\0';
    source *src = sources_find(&cam_sources, source_id);
    if (!src) {
        syslog(LOG_WARNING, "stream-token unknown source %s", source_id);
        reply_error(req, 404, "not_found");
        return;
    }
    size_t index = (size_t)(src - cam_sources.items);
    char path[96];
    snprintf(path, sizeof path, "/axis-cgi/rtspwssession.cgi?%lld", (long long)now_ms());
    http_result r;
    int64_t t0 = mono_ms();
    int ok = http_request(src, "GET", path, NULL, NULL, src->username, src->password, &r);
    if (!ok || r.status != 200 || !r.body.data || !r.body.data[0]) {
        const char *code = ok ? (r.status == 401 || r.status == 403 ? "auth" : "upstream") : curl_error_code(r.code);
        syslog(LOG_WARNING, "stream-token source=%s url=%s failed: %s (HTTP %ld, curl %d, %lld ms)",
               source_id, src->url, code, ok ? r.status : 0L, ok ? 0 : (int)r.code, (long long)(mono_ms() - t0));
        set_source_status(index, 0, code);
        http_result_free(&r);
        reply_error(req, 502, code);
        return;
    }
    set_source_status(index, 1, "");
    int token_numeric = 1;
    for (size_t i = 0; i < r.body.len; i++) {
        unsigned char c = (unsigned char)r.body.data[i];
        if (c != '\r' && c != '\n' && !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'z')
            && !(c >= 'A' && c <= 'Z') && c != '-' && c != '_') token_numeric = 0;
    }
    syslog(LOG_INFO, "stream-token source=%s url=%s ok (HTTP %ld, %zu bytes, shape=%s, %lld ms)",
           source_id, src->url, r.status, r.body.len, token_numeric ? "alnum" : "unexpected",
           (long long)(mono_ms() - t0));
    char token[256];
    size_t o = 0;
    for (const char *p = r.body.data; *p && o + 1 < sizeof token; p++)
        if (*p != '\r' && *p != '\n') token[o++] = *p;
    token[o] = '\0';
    http_result_free(&r);
    reply_text(req, 200, "text/plain; charset=utf-8", token);
}

/* ------------------------------------------------------------ discovery */

static int url_host_is(const char *url, const char *ip) {
    const char *p = strstr(url, "://");
    if (!p) return 0;
    p += 3;
    size_t n = strcspn(p, ":/?#");
    return strlen(ip) == n && !strncmp(p, ip, n);
}

static int source_configured(const char *ip) {
    for (size_t i = 0; i < cam_sources.count; i++)
        if (url_host_is(cam_sources.items[i].url, ip)) return 1;
    return 0;
}

static void handle_discover(FCGX_Request *req) {
    if (strcmp(FCGX_GetParam("REQUEST_METHOD", req->envp), "GET")) {
        reply_error(req, 405, "method");
        return;
    }
    discovered_list found;
    discovery_init(&found);
    int64_t t0 = mono_ms();
    discovery_scan(&found);
    syslog(LOG_INFO, "discover scan: %zu raw candidates (%lld ms)", found.count, (long long)(mono_ms() - t0));
    sbuf out;
    sbuf_init(&out);
    sbuf_add(&out, "{\"cameras\":[");
    size_t emitted = 0;
    for (size_t i = 0; i < found.count; i++) {
        discovered *d = &found.items[i];
        if (source_configured(d->ip)) {
            syslog(LOG_INFO, "discover candidate ip=%s (%s) already configured", d->ip, d->source);
            continue;
        }
        char model[SOURCE_MODEL_MAX + 1], firmware[SOURCE_FIRMWARE_MAX + 1];
        char serial[SOURCE_MODEL_MAX + 1], name[SOURCE_NAME_MAX + 1];
        copy_error_text(model, sizeof model, d->model);
        copy_error_text(firmware, sizeof firmware, "");
        copy_error_text(serial, sizeof serial, d->serial);
        copy_error_text(name, sizeof name, d->name);

        if (d->location[0] && url_host_is(d->location, d->ip)
            && (!strncmp(d->location, "http://", 7) || !strncmp(d->location, "https://", 8))) {
            source tmp;
            memset(&tmp, 0, sizeof tmp);
            http_result rr;
            if (http_request(&tmp, "GET", d->location, NULL, NULL, NULL, NULL, &rr) && rr.status == 200) {
                discovered rd;
                memset(&rd, 0, sizeof rd);
                if (discovery_parse_rootdesc(rr.body.data, rr.body.len, &rd)) {
                    if (rd.name[0]) copy_error_text(name, sizeof name, rd.name);
                    if (rd.model[0]) copy_error_text(model, sizeof model, rd.model);
                    if (rd.serial[0]) copy_error_text(serial, sizeof serial, rd.serial);
                }
            }
            http_result_free(&rr);
        }

        char url[SOURCE_URL_MAX + 1] = "";
        char wins[SOURCE_URL_MAX + 1];
        int has_port = d->port > 0 && d->port != 80 && d->port != 443;
        for (int scheme = 0; scheme < 2 && !url[0]; scheme++) {
            if (has_port) snprintf(wins, sizeof wins, "%s://%s:%d", scheme ? "http" : "https", d->ip, d->port);
            else snprintf(wins, sizeof wins, "%s://%s", scheme ? "http" : "https", d->ip);
            source probe;
            memset(&probe, 0, sizeof probe);
            copy_error_text(probe.url, sizeof probe.url, wins);
            http_result r;
            int ok = http_request(&probe, "POST", "/axis-cgi/basicdeviceinfo.cgi",
                                  "{\"apiVersion\":\"1.0\",\"method\":\"getAllUnrestrictedProperties\"}",
                                  "application/json", NULL, NULL, &r);
            if (ok && r.status == 200) {
                char sval[SOURCE_MODEL_MAX + 1];
                if (json_string_value(r.body.data, "ProdFullName", sval, sizeof sval)
                    || json_string_value(r.body.data, "ProdShortName", sval, sizeof sval)
                    || json_string_value(r.body.data, "ProdNbr", sval, sizeof sval))
                    copy_error_text(model, sizeof model, sval);
                if (json_string_value(r.body.data, "Version", sval, sizeof sval))
                    copy_error_text(firmware, sizeof firmware, sval);
                if (json_string_value(r.body.data, "SerialNumber", sval, sizeof sval))
                    copy_error_text(serial, sizeof serial, sval);
                copy_error_text(url, sizeof url, wins);
            } else if (ok && (r.status == 401 || r.status == 403)) {
                copy_error_text(url, sizeof url, wins);
            }
            http_result_free(&r);
        }
        if (!url[0]) {
            syslog(LOG_WARNING, "discover candidate %s (%s) unreachable over https/http", d->ip, d->source);
            continue;
        }
        syslog(LOG_INFO, "discover candidate ip=%s url=%s source=%s model=%s firmware=%s serial=%s configured=%s",
               d->ip, url, d->source, model, firmware, serial, source_configured(d->ip) ? "yes" : "no");
        if (emitted++) sbuf_add(&out, ",");
        sbuf_add(&out, "{\"ip\":");
        sbuf_json_string(&out, d->ip);
        sbuf_add(&out, ",\"url\":");
        sbuf_json_string(&out, url);
        sbuf_add(&out, ",\"name\":");
        sbuf_json_string(&out, name);
        sbuf_add(&out, ",\"model\":");
        sbuf_json_string(&out, model);
        sbuf_add(&out, ",\"firmware\":");
        sbuf_json_string(&out, firmware);
        sbuf_add(&out, ",\"serial\":");
        sbuf_json_string(&out, serial);
        sbuf_add(&out, ",\"source\":");
        sbuf_json_string(&out, d->source);
        sbuf_printf(&out, ",\"configured\":%s}", source_configured(d->ip) ? "true" : "false");
    }
    sbuf_add(&out, "]}\n");
    if (out.failed) reply_error(req, 500, "memory");
    else reply(req, 200, out.data);
    sbuf_free(&out);
}

/* ------------------------------------------------------------ client log */

static void handle_client_log(FCGX_Request *req, const char *body) {
    char source_id[64] = "-", event[64] = "?", detail[512] = "";
    form_get(body, "source", source_id, sizeof source_id);
    form_get(body, "event", event, sizeof event);
    form_get(body, "detail", detail, sizeof detail);
    char s_source[64], s_event[64], s_detail[512];
    sanitize_log(s_source, sizeof s_source, source_id);
    sanitize_log(s_event, sizeof s_event, event);
    sanitize_log(s_detail, sizeof s_detail, detail);
    syslog(LOG_INFO, "client source=%s event=%s detail=%s", s_source, s_event, s_detail);
    reply(req, 200, "{\"ok\":true}\n");
}

/* ------------------------------------------------------------ request body & dispatch */

static int read_body(FCGX_Request *req, char *buf, size_t size) {
    const char *len_text = FCGX_GetParam("CONTENT_LENGTH", req->envp);
    int64_t len = 0;
    if (len_text && *len_text && !parse_int64(len_text, &len)) return -1;
    if (len < 0 || (size_t)len >= size) return -1;
    int got = FCGX_GetStr(buf, (int)len, req->in);
    if (got != (int)len) return -1;
    buf[got] = '\0';
    return got;
}

static int ends_with(const char *text, const char *suffix) {
    size_t a = strlen(text), b = strlen(suffix);
    return a >= b && strcmp(text + a - b, suffix) == 0;
}

static int has_csrf(FCGX_Request *req) {
    const char *xrw = FCGX_GetParam("HTTP_X_REQUESTED_WITH", req->envp);
    return xrw && strcmp(xrw, "microvms") == 0;
}

static void handle(FCGX_Request *req) {
    const char *script = FCGX_GetParam("SCRIPT_NAME", req->envp);
    const char *method = FCGX_GetParam("REQUEST_METHOD", req->envp);
    if (!script || !method) { reply_error(req, 400, "request"); return; }

    if (ends_with(script, "/bookmarks.cgi")) {
        if (strcmp(method, "GET")) { reply_error(req, 405, "method"); return; }
        handle_list(req);
        return;
    }
    if (ends_with(script, "/bookmarks-edit.cgi")) {
        if (strcmp(method, "POST")) { reply_error(req, 405, "method"); return; }
        if (!has_csrf(req)) { reply_error(req, 403, "csrf"); return; }
        static char body[BODY_MAX];
        if (read_body(req, body, sizeof body) < 0) { reply_error(req, 413, "body"); return; }
        handle_edit(req, body);
        return;
    }
    if (ends_with(script, "/sources.cgi")) {
        if (strcmp(method, "GET")) { reply_error(req, 405, "method"); return; }
        handle_sources_list(req);
        return;
    }
    if (ends_with(script, "/client-log.cgi")) {
        if (strcmp(method, "POST")) { reply_error(req, 405, "method"); return; }
        if (!has_csrf(req)) { reply_error(req, 403, "csrf"); return; }
        static char body[BODY_MAX];
        if (read_body(req, body, sizeof body) < 0) { reply_error(req, 413, "body"); return; }
        handle_client_log(req, body);
        return;
    }
    if (ends_with(script, "/discover.cgi")) {
        if (strcmp(method, "GET")) { reply_error(req, 405, "method"); return; }
        handle_discover(req);
        return;
    }
    if (ends_with(script, "/sources-edit.cgi")) {
        if (strcmp(method, "POST")) { reply_error(req, 405, "method"); return; }
        if (!has_csrf(req)) { reply_error(req, 403, "csrf"); return; }
        static char body[BODY_MAX];
        if (read_body(req, body, sizeof body) < 0) { reply_error(req, 413, "body"); return; }
        handle_sources_edit(req, body);
        return;
    }
    if (ends_with(script, "/vapix.cgi")) {
        handle_vapix(req);
        return;
    }
    if (ends_with(script, "/stream-token.cgi")) {
        if (strcmp(method, "GET")) { reply_error(req, 405, "method"); return; }
        handle_stream_token(req);
        return;
    }
    reply_error(req, 404, "path");
}

/* ------------------------------------------------------------ main */

int main(void) {
    openlog("microvms", LOG_PID, LOG_USER);
    signal(SIGPIPE, SIG_IGN);
    struct sigaction term;
    memset(&term, 0, sizeof term);
    term.sa_handler = on_term;
    sigaction(SIGTERM, &term, NULL);
    sigaction(SIGINT, &term, NULL);
    syslog(LOG_INFO, "Micro VMS started, UI at /local/microvms/index.html");
    curl_global_init(CURL_GLOBAL_DEFAULT);

    pthread_t stats;
    if (pthread_create(&stats, NULL, supervise_stats, NULL) != 0)
        syslog(LOG_WARNING, "cannot start microvms-stats");

    /* NTP server on UDP 123: external cameras sync their clocks to the Hub. */
    static int ntp_fd = -1;
    ntp_fd = ntp_server_open(NTP_PORT);
    if (ntp_fd >= 0) {
        ntp_ok = 1;
        pthread_t ntp_thread;
        if (pthread_create(&ntp_thread, NULL, ntp_server_loop, &ntp_fd) == 0) {
            pthread_detach(ntp_thread);
            syslog(LOG_INFO, "NTP server listening on UDP %d", NTP_PORT);
        } else {
            ntp_ok = 0;
            close(ntp_fd);
            syslog(LOG_WARNING, "cannot start NTP server thread");
        }
    } else {
        syslog(LOG_WARNING, "cannot bind NTP port UDP %d: %s", NTP_PORT, strerror(errno));
    }

    mkdir(DATA_DIR, 0700);
    load_markers();
    load_sources();

    const char *socket_path = getenv("FCGI_SOCKET_NAME");
    if (!socket_path) {
        syslog(LOG_ERR, "FCGI_SOCKET_NAME not set, markers unavailable");
        for (;;) pause();
    }
    if (FCGX_Init() != 0) { syslog(LOG_ERR, "FCGX_Init failed"); return 1; }
    int fd = FCGX_OpenSocket(socket_path, 16);
    if (fd < 0) { syslog(LOG_ERR, "cannot open %s", socket_path); return 1; }
    chmod(socket_path, 0777);

    FCGX_Request req;
    FCGX_InitRequest(&req, fd, 0);
    while (!stopping && FCGX_Accept_r(&req) == 0) {
        handle(&req);
        FCGX_Finish_r(&req);
    }
    if (stopping) {
        syslog(LOG_INFO, "Micro VMS stopped");
        return 0;
    }
    syslog(LOG_ERR, "FastCGI accept failed, exiting");
    return 1;
}
