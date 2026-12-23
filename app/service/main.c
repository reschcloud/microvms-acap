/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Micro VMS camera service (ADR 0032, ADR 0038). The browser stays the user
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
#include "proxy.h"
#include "sources.h"
#include "store.h"

#include <ctype.h>
#include <curl/curl.h>
#include <errno.h>
#include <fcgiapp.h>
#include <fcntl.h>
#include <malloc.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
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
#define HUB_ID_FILE DATA_DIR "/hub-id"
#define DISCOVER_MS 12000       /* looking closer at found cameras ends here */
#define STATS_SCRIPT "./microvms-stats"
#define BODY_MAX 65536
#define API_BODY_LIMIT (8 * 1024 * 1024)
#define NTP_PORT 123
/* A file transfer without at least this rate for this long has stalled. */
#ifndef STALL_SECONDS
#define STALL_SECONDS 30L
#endif
#define STALL_BYTES 200L

/* Requests run side by side (ADR 0044): a camera that hangs holds up one worker,
 * not the markers and the other cameras. */
#define WORKERS 12
#define WORKER_STACK (512 * 1024)
#define EXPORTS_MAX 2           /* an export keeps a small CPU busy for minutes */
#define SOURCE_CALLS_MAX 6      /* calls to one camera at the same time */
#define CALL_WAIT_MS 2000
#define DOWN_MS 10000           /* an unreachable camera is not tried again before */
#define PROBE_MS 6000
#define SLOW_MS 2000            /* calls that took longer are logged */

/* Guards the stores, the status and the transfer list. Never held during network I/O. */
static pthread_mutex_t data_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t provision_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t discover_lock = PTHREAD_MUTEX_INITIALIZER;
static void lock_data(void) { pthread_mutex_lock(&data_lock); }
static void unlock_data(void) { pthread_mutex_unlock(&data_lock); }

static store markers;
static sources cam_sources;
static source_status cam_status[SOURCES_MAX];
/* The file exists but could not be read: writing now would replace it with an
 * empty list, so changes are refused until a later read succeeds. */
static int markers_unread, sources_unread;
static atomic_int stopping;
static int ntp_ok;

static int read_body(FCGX_Request *req, char *buf, size_t size);

static _Thread_local char request_body[BODY_MAX];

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
            /* The service blocks its end signals (main); the script must not inherit that. */
            sigset_t none;
            sigemptyset(&none);
            sigprocmask(SIG_SETMASK, &none, NULL);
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
    markers_unread = 0;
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
    else {
        markers_unread = 1;
        syslog(LOG_ERR, "cannot load markers (%d), changes are refused", r);
    }
    store_init(&markers);
}

/* Tries a store again that could not be read before. */
static int markers_ready(void) {
    if (markers_unread) load_markers();
    return !markers_unread;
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
    sources_unread = 0;
    int r = sources_load(&cam_sources, SOURCES_FILE);
    if (r == STORE_OK) {
        syslog(LOG_INFO, "loaded %zu external sources", cam_sources.count);
        return;
    }
    char aside[128];
    snprintf(aside, sizeof aside, SOURCES_FILE ".broken-%lld", (long long)(now_ms() / 1000));
    if (r == STORE_ERR_CORRUPT && rename(SOURCES_FILE, aside) == 0)
        syslog(LOG_ERR, "source file unreadable, moved to %s", aside);
    else {
        sources_unread = 1;
        syslog(LOG_ERR, "cannot load sources (%d), changes are refused", r);
    }
    sources_init(&cam_sources);
}

static int sources_ready(void) {
    if (sources_unread) load_sources();
    return !sources_unread;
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
        : status == 503 ? "Service Unavailable" : status == 504 ? "Gateway Timeout" : "Internal Server Error";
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
    char local_ip[64];
    sbuf body;
    CURLcode code;
    int connected;              /* the camera was reached, whatever came of it */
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

/* Common to every upstream call: same checks, same timeouts, ends on SIGTERM. */
static int curl_progress(void *arg, curl_off_t dt, curl_off_t dn, curl_off_t ut, curl_off_t un) {
    (void)arg; (void)dt; (void)dn; (void)ut; (void)un;
    return stopping ? 1 : 0;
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

/* Basic would send the password readable over plain HTTP. Over HTTPS it must stay
 * possible: AXIS OS 12.1+ offers nothing else there by default ("Recommended"
 * authentication policy). curl prefers Digest where the camera offers both. */
static long auth_methods(const char *url) {
    return !strncasecmp(url, "https://", 8) ? (long)(CURLAUTH_DIGEST | CURLAUTH_BASIC) : (long)CURLAUTH_DIGEST;
}

/* 504 = the camera could not be reached at all, 502 = it answered with an error. */
static int upstream_status(const char *code) {
    return !strcmp(code, "timeout") || !strcmp(code, "unreachable") || !strcmp(code, "tls") ? 504 : 502;
}

/* Finished curl handles keep their connection, which saves the next call to the same
 * camera the TCP and TLS handshake: most of its cost on a small ARM CPU. */
#define IDLE_MAX 8
static struct { CURL *curl; char id[SOURCE_ID_LEN + 1]; int64_t since; } idle[IDLE_MAX];
static pthread_mutex_t idle_lock = PTHREAD_MUTEX_INITIALIZER;

static CURL *curl_take(const char *id) {
    CURL *curl = NULL;
    pthread_mutex_lock(&idle_lock);
    for (size_t i = 0; i < IDLE_MAX && !curl && id[0]; i++) {
        if (!idle[i].curl || strcmp(idle[i].id, id)) continue;
        curl = idle[i].curl;
        idle[i].curl = NULL;
    }
    pthread_mutex_unlock(&idle_lock);
    return curl ? curl : curl_easy_init();
}

static void curl_give(CURL *curl, const char *id, int usable) {
    if (usable && id[0]) {
        curl_easy_reset(curl);          /* forgets the login, keeps the connection */
        pthread_mutex_lock(&idle_lock);
        size_t slot = 0;
        for (size_t i = 0; i < IDLE_MAX; i++) {
            if (!idle[i].curl) { slot = i; break; }
            if (idle[i].since < idle[slot].since) slot = i;
        }
        CURL *old = idle[slot].curl;
        idle[slot].curl = curl;
        idle[slot].since = mono_ms();
        snprintf(idle[slot].id, sizeof idle[slot].id, "%s", id);
        pthread_mutex_unlock(&idle_lock);
        curl = old;
    }
    if (curl) curl_easy_cleanup(curl);
}

static int was_connected(CURL *curl) {
    long sent = 0;                  /* bytes of request: none without a connection */
    curl_easy_getinfo(curl, CURLINFO_REQUEST_SIZE, &sent);
    return sent > 0;
}

static void curl_common(CURL *curl, const char *url, const char *username, const char *password) {
    char userpwd[SOURCE_USER_MAX + SOURCE_PASS_MAX + 4];
    curl_easy_setopt(curl, CURLOPT_URL, url);
    if (username && *username) {
        snprintf(userpwd, sizeof userpwd, "%s:%s", username, password ? password : "");
        curl_easy_setopt(curl, CURLOPT_USERPWD, userpwd);
        curl_easy_setopt(curl, CURLOPT_HTTPAUTH, auth_methods(url));
    }
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 0L);
    curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 0L);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(curl, CURLOPT_PATH_AS_IS, 1L);   /* send exactly the checked path */
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 5L);
    curl_easy_setopt(curl, CURLOPT_MAXCONNECTS, 1L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
    curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, curl_progress);
    curl_easy_setopt(curl, CURLOPT_USERAGENT, "Micro VMS Hub");
}

/* Calls to one source at the same time and whether it can be reached at all. Without
 * this one camera that is switched off would tie up every worker for 5 s per call. */
#define LINKS_MAX (SOURCES_MAX + 4)
static struct link { char id[SOURCE_ID_LEN + 1]; int calls; int64_t down_until; const char *code; } links[LINKS_MAX];
static pthread_mutex_t link_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t link_left = PTHREAD_COND_INITIALIZER;

static struct link *link_of(const char *id) {
    struct link *spare = NULL;
    for (size_t i = 0; i < LINKS_MAX; i++) {
        if (!strcmp(links[i].id, id)) return &links[i];
        if (!links[i].calls && (!spare || links[i].down_until < spare->down_until)) spare = &links[i];
    }
    if (spare) {
        memset(spare, 0, sizeof *spare);
        snprintf(spare->id, sizeof spare->id, "%s", id);
    }
    return spare;
}

/* NULL = go ahead (then link_leave), else the error code to answer with at once.
 * An `urgent` call (PTZ: a stop must get through) is never refused. */
static const char *link_enter(const char *id, int urgent) {
    const char *refused = NULL;
    struct timespec until;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_sec += CALL_WAIT_MS / 1000;
    pthread_mutex_lock(&link_lock);
    struct link *l = link_of(id);
    while (l && !urgent && !refused) {
        int64_t now = mono_ms();
        if (l->down_until > now) refused = l->code;
        else if (l->calls < SOURCE_CALLS_MAX) {
            if (l->down_until) l->down_until = now + PROBE_MS;      /* this call finds out */
            break;
        } else if (pthread_cond_timedwait(&link_left, &link_lock, &until) == ETIMEDOUT) refused = "busy";
        l = link_of(id);
    }
    if (l && !refused) l->calls++;
    pthread_mutex_unlock(&link_lock);
    return refused;
}

/* `down` = error code when the camera could not be reached, else NULL. */
static void link_leave(const char *id, const char *down) {
    pthread_mutex_lock(&link_lock);
    struct link *l = link_of(id);
    if (l) {
        if (l->calls > 0) l->calls--;
        l->down_until = down ? mono_ms() + DOWN_MS : 0;
        l->code = down;
    }
    pthread_cond_broadcast(&link_left);
    pthread_mutex_unlock(&link_lock);
}

/* A tighter limit for the calls of this thread (discovery), 0 = none. */
static _Thread_local long call_limit_ms;

static int http_request(const source *src, const char *method, const char *path,
                        const char *body, const char *content_type,
                        const char *username, const char *password, http_result *out) {
    http_result_init(out);
    out->code = CURLE_OK;
    const char *id = src ? src->id : "";
    char url[SOURCE_URL_MAX + 4096];
    if (snprintf(url, sizeof url, "%s%s", src ? src->url : "", path) >= (int)sizeof url) {
        out->code = CURLE_URL_MALFORMAT;
        return 0;
    }
    CURL *curl = curl_take(id);
    if (!curl) { out->code = CURLE_FAILED_INIT; return 0; }
    int is_post = method && strcmp(method, "GET") != 0;
    curl_common(curl, url, username, password);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 25L);
    if (call_limit_ms > 0) curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, call_limit_ms);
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
    out->connected = was_connected(curl);
    if (rc == CURLE_OK) {
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &out->status);
        char *ip = NULL;
        if (curl_easy_getinfo(curl, CURLINFO_LOCAL_IP, &ip) == CURLE_OK && ip) {
            snprintf(out->local_ip, sizeof out->local_ip, "%s", ip);
        }
    }
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, NULL);
    curl_slist_free_all(headers);
    curl_give(curl, id, rc == CURLE_OK);
    if (out->too_large) out->code = CURLE_WRITE_ERROR;
    return out->code == CURLE_OK;
}

/* Streaming proxy for large camera files (exports, snapshots). */
typedef struct {
    FCGX_Request *req;
    int headers_sent;
    long status;
    long long length;            /* Content-Length of the camera, -1 = unknown */
    char content_type[128];
    const char *response_type;   /* what the browser is told (ADR 0042) */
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
        ctx->length = -1;
        ctx->headers_sent = 0;
    } else if (!strncasecmp(line, "Content-Length:", 15)) {
        char *end;
        long long v = strtoll(line + 15, &end, 10);
        if (end != line + 15 && v >= 0) ctx->length = v;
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
        /* An error page instead of the file: the caller answers with 502. */
        if (st < 200 || st >= 300 || !proxy_file_type_ok(ctx->content_type)) return 0;
        /* With the length the browser notices a cut transfer by itself. */
        FCGX_FPrintF(ctx->req->out, "Status: %ld OK\r\n", st);
        if (ctx->length >= 0) FCGX_FPrintF(ctx->req->out, "Content-Length: %lld\r\n", ctx->length);
        FCGX_FPrintF(ctx->req->out, "Content-Type: %s\r\n"
                     "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\r\n", ctx->response_type);
        ctx->headers_sent = 1;
    }
    if (FCGX_PutStr(ptr, (int)n, ctx->req->out) < 0) return 0;
    return n;
}

/* Outcome of the last file transfers. The status line is gone before a transfer
 * can fail, and a camera often sends no length, so the browser asks afterwards. */
#define TRANSFERS_MAX 16
#define TRANSFER_ID_LEN 16
static struct { char id[TRANSFER_ID_LEN + 1]; int ok; } transfers[TRANSFERS_MAX];
static size_t transfers_next;

static void transfer_done(const char *id, int ok) {
    if (!id[0]) return;
    lock_data();
    strcpy(transfers[transfers_next].id, id);
    transfers[transfers_next].ok = ok;
    transfers_next = (transfers_next + 1) % TRANSFERS_MAX;
    unlock_data();
}

static void handle_transfer_state(FCGX_Request *req, const char *id) {
    const char *state = "unknown";
    lock_data();
    for (size_t i = 0; i < TRANSFERS_MAX; i++)
        if (!strcmp(transfers[i].id, id)) state = transfers[i].ok ? "ok" : "failed";
    unlock_data();
    char json[48];
    snprintf(json, sizeof json, "{\"state\":\"%s\"}\n", state);
    reply(req, 200, json);
}

/* Returns NULL when the whole file went through, else an error code. */
static const char *proxy_stream(FCGX_Request *req, const source *src, const char *path, const char *response_type,
                                int *connected) {
    char url[SOURCE_URL_MAX + 4096];
    snprintf(url, sizeof url, "%s%s", src->url, path);
    CURL *curl = curl_take(src->id);
    if (!curl) { reply_error(req, 502, "unreachable"); return "unreachable"; }
    curl_common(curl, url, src->username, src->password);
    /* No total limit for a long export, but a dead connection must end. */
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 0L);
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_LIMIT, STALL_BYTES);
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_TIME, STALL_SECONDS);
    curl_easy_setopt(curl, CURLOPT_HTTPGET, 1L);
    stream_ctx ctx;
    memset(&ctx, 0, sizeof ctx);
    ctx.req = req;
    ctx.length = -1;
    ctx.response_type = response_type;
    curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, curl_header_cb);
    curl_easy_setopt(curl, CURLOPT_HEADERDATA, &ctx);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, curl_stream_write);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &ctx);
    CURLcode rc = curl_easy_perform(curl);
    *connected = was_connected(curl);
    curl_give(curl, src->id, rc == CURLE_OK);
    if (!ctx.headers_sent) {
        /* No answer at all, or an answer that is not the file. */
        const char *code = ctx.status == 401 || ctx.status == 403 ? "auth"
            : rc != CURLE_OK && !ctx.status ? curl_error_code(rc) : "upstream";
        reply_error(req, upstream_status(code), code);
        return code;
    }
    return rc == CURLE_OK ? NULL : curl_error_code(rc);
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

/* Name of this Hub's account on external cameras: "microvms" plus six digits of its
 * own, so two Hubs can use one camera without replacing each other's password. */
static int hub_account(char out[15]) {
    static char id[7];              /* provision_lock held */
    if (!id[0]) {
        char text[8] = "";
        FILE *f = fopen(HUB_ID_FILE, "re");
        if (f) {
            if (!fgets(text, sizeof text, f)) text[0] = '\0';
            fclose(f);
        }
        if (strspn(text, "0123456789abcdef") != 6) {
            unsigned char raw[3];
            if (!random_bytes(raw, sizeof raw)) return 0;
            snprintf(text, sizeof text, "%02x%02x%02x", raw[0], raw[1], raw[2]);
            f = fopen(HUB_ID_FILE, "we");
            if (!f) return 0;
            int ok = fputs(text, f) >= 0 && fflush(f) == 0 && fsync(fileno(f)) == 0;
            if (fclose(f) != 0 || !ok) { unlink(HUB_ID_FILE); return 0; }
        }
        memcpy(id, text, 6);
    }
    snprintf(out, 15, "microvms%s", id);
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

/* Best effort: also cleans up when a camera cannot be added after all. */
static void remove_remote_account(const source *src, const char *root_user, const char *root_pass) {
    sbuf del;
    sbuf_init(&del);
    form_add(&del, "action", "remove");
    form_add(&del, "user", src->username);
    http_result d;
    http_request(src, "POST", "/axis-cgi/pwdgrp.cgi", del.data,
                 "application/x-www-form-urlencoded", root_user, root_pass, &d);
    http_result_free(&d);
    sbuf_free(&del);
}

static int create_remote_account(const source *src, const char *root_user, const char *root_pass,
                                 const char *new_pass, const char **error) {
    char pwd[SOURCE_PASS_MAX + 1];
    snprintf(pwd, sizeof pwd, "%s", new_pass);
    for (int attempt = 0; attempt < 2; attempt++) {
        sbuf body;
        sbuf_init(&body);
        form_add(&body, "action", "add");
        form_add(&body, "user", src->username);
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
            remove_remote_account(src, root_user, root_pass);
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

/* Channels and features; whatever cannot be read stays as it was. Returns the HTTP
 * status of the first call. */
static int probe_source_features(source *src) {
    int first = 0;
    char *v = fetch_param_value(src, "Properties.Image.NbrOfViews", &first);
    const char *eq = v ? strrchr(v, '=') : NULL;
    long n = eq ? strtol(eq + 1, NULL, 10) : 0;
    if (n >= 1 && n <= SOURCE_MAX_CHANNELS) src->channels = (int)n;
    free(v);
    if (!first || first == 401 || first == 403) return first;
    static const struct { const char *group; int cap; } features[] = {
        { "Properties.PTZ.PTZ", SRC_CAP_PTZ },
        { "Properties.Audio.Audio", SRC_CAP_AUDIO },
        { "Properties.LocalStorage.LocalStorage", SRC_CAP_STORAGE },
    };
    for (size_t i = 0; i < sizeof features / sizeof *features; i++) {
        v = fetch_param_value(src, features[i].group, NULL);
        if (!v) continue;
        if (strstr(v, "=yes")) src->capabilities |= features[i].cap;
        else src->capabilities &= ~features[i].cap;
        free(v);
    }
    return first;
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

/* NTP is best effort: a failure keeps the source usable and is shown with its
 * reason in the Hub menu instead of blocking the setup (ADR 0039). */
static void setup_ntp(source *src, const char *hub_ip) {
    const char *error = NULL;
    if (!hub_ip[0]) error = "address";
    else if (!ntp_ok) error = "bind";
    else if (!configure_remote_ntp(src, hub_ip, &error) && !error) error = "ntp";
    src->ntp_configured = !error;
    copy_error_text(src->ntp_error, sizeof src->ntp_error, error);
    if (error) syslog(LOG_WARNING, "source id=%s ntp not configured (%s, hub %s)", src->id, error, hub_ip[0] ? hub_ip : "-");
    else syslog(LOG_INFO, "source id=%s ntp configured via hub %s", src->id, hub_ip);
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
    lock_data();
    int ready = markers_ready();
    if (ready) store_to_json(&markers, &b);
    unlock_data();
    if (!ready) reply_error(req, 500, "storage");
    else if (b.failed) reply_error(req, 500, "memory");
    else reply(req, 200, b.data);
    sbuf_free(&b);
}

static int field_int(const char *body, const char *key, int64_t *out) {
    char text[32];
    return form_get(body, key, text, sizeof text) == 1 && parse_int64(text, out);
}

/* Runs under data_lock; its short answers stay in the FastCGI buffer. */
static void handle_edit(FCGX_Request *req, const char *body) {
    if (!markers_ready()) { reply_error(req, 500, "storage"); return; }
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
    lock_data();
    int ready = sources_ready();
    if (ready) sources_to_public_json(&cam_sources, cam_status, &b);
    unlock_data();
    if (!ready) reply_error(req, 500, "storage");
    else if (b.failed) reply_error(req, 500, "memory");
    else reply(req, 200, b.data);
    sbuf_free(&b);
}

/* A camera call works on its own copy: the list may change meanwhile. */
static int source_copy(const char *id, source *out) {
    lock_data();
    const source *src = sources_find(&cam_sources, id);
    if (src) *out = *src;
    unlock_data();
    return src != NULL;
}

/* data_lock held */
static source_status *status_of_source(const char *id) {
    const source *src = sources_find(&cam_sources, id);
    return src ? &cam_status[src - cam_sources.items] : NULL;
}

/* Logs only a change; the caller logs what failed. */
static void set_source_status(const char *id, int online, const char *error) {
    char before[SOURCE_ERROR_MAX + 1] = "";
    int was = online;
    lock_data();
    source_status *st = status_of_source(id);
    if (st) {
        was = st->online;
        memcpy(before, st->last_error, sizeof before);
        st->online = online;
        snprintf(st->last_error, sizeof st->last_error, "%s", error ? error : "");
    }
    unlock_data();
    if (st && was != online)
        syslog(online ? LOG_INFO : LOG_WARNING, "source=%s is %s%s%s", id, online ? "online" : "offline",
               online && !before[0] ? "" : ": ", online ? before : error ? error : "");
}

static int link_status(const char *code) {
    return !strcmp(code, "busy") ? 503 : 504;
}

/* data_lock held */
static void reply_source(FCGX_Request *req, const char *id) {
    const source *src = sources_find(&cam_sources, id);
    if (!src) { reply_error(req, 404, "not_found"); return; }
    sbuf b;
    sbuf_init(&b);
    sbuf_add(&b, "{\"source\":");
    source_to_public_json(src, status_of_source(id), &b);
    sbuf_add(&b, "}\n");
    if (b.failed) reply_error(req, 500, "memory");
    else reply(req, 200, b.data);
    sbuf_free(&b);
}

/* data_lock held: adds the finished source and answers; 0 = not stored. */
static int store_source(FCGX_Request *req, source *src) {
    int used_slots[SOURCES_MAX] = {0};
    for (size_t i = 0; i < cam_sources.count; i++) used_slots[cam_sources.items[i].slot] = 1;
    src->slot = 0;
    while (src->slot < SOURCES_MAX && used_slots[src->slot]) src->slot++;
    int add = sources_add(&cam_sources, src);
    if (add != STORE_OK) { reply_store_error(req, add); return 0; }
    source_status *st = status_of_source(src->id);
    st->online = 1;
    st->last_error[0] = '\0';
    /* A failed write reloads the list from the file, without the new source. */
    if (persist_sources() != STORE_OK) { reply_error(req, 500, "storage"); return 0; }
    reply_source(req, src->id);
    return 1;
}

static int url_configured(const char *url) {
    int found = 0;
    lock_data();
    for (size_t i = 0; i < cam_sources.count; i++)
        if (!strcasecmp(cam_sources.items[i].url, url)) found = 1;
    unlock_data();
    return found;
}

static void create_source(FCGX_Request *req, const char *body) {
    char name[SOURCE_NAME_MAX + 1], url[SOURCE_URL_MAX + 1], root_user[SOURCE_USER_MAX + 1], root_pass[SOURCE_PASS_MAX + 1];
    if (form_get(body, "name", name, sizeof name) != 1 || !source_name_valid(name)
        || form_get(body, "url", url, sizeof url) != 1
        || form_get(body, "root_user", root_user, sizeof root_user) != 1 || !source_user_valid(root_user)
        || form_get(body, "root_password", root_pass, sizeof root_pass) != 1 || !source_password_valid(root_pass)) {
        reply_error(req, 400, "invalid");
        return;
    }
    lock_data();
    int full = cam_sources.count >= SOURCES_MAX;
    unlock_data();
    if (full) { reply_error(req, 400, "limit"); return; }
    source src;
    memset(&src, 0, sizeof src);
    if (!random_source_id(src.id) || !random_password(src.password)) { reply_error(req, 500, "random"); return; }
    strcpy(src.name, name);
    if (!source_url_normalize(url, src.url, sizeof src.url)) { reply_error(req, 400, "url"); return; }
    if (url_configured(src.url)) { reply_error(req, 400, "duplicate"); return; }
    if (!hub_account(src.username)) { reply_error(req, 500, "storage"); return; }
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
        syslog(LOG_WARNING, "source create id=%s url=%s account %s failed: %s", src.id, src.url, src.username, cl ? cl : "account");
        reply_error(req, 502, cl ? cl : "account");
        return;
    }
    syslog(LOG_INFO, "source create id=%s url=%s account %s ready", src.id, src.url, src.username);
    /* The new account must work and see channels and features. */
    int st = probe_source_features(&src);
    if (st == 401 || st == 403) {
        remove_remote_account(&src, root_user, root_pass);
        reply_error(req, 502, "account");
        return;
    }
    snprintf(src.model, sizeof src.model, "%s", model);
    snprintf(src.firmware, sizeof src.firmware, "%s", firmware);
    setup_ntp(&src, local_ip);
    measure_source_clock(&src);
    syslog(LOG_INFO, "source create id=%s model=%s firmware=%s channels=%d caps=0x%x clockOffset=%dms",
           src.id, src.model, src.firmware, src.channels, src.capabilities, src.clock_offset_ms);
    lock_data();
    int stored = store_source(req, &src);
    unlock_data();
    if (!stored) remove_remote_account(&src, root_user, root_pass);
}

/* data_lock held */
static void delete_source(FCGX_Request *req, const char *body) {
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
    char with_markers[4];
    if (form_get(body, "markers", with_markers, sizeof with_markers) == 1 && !strcmp(with_markers, "1")) {
        size_t removed = markers_ready() ? store_remove_source(&markers, id) : 0;
        if (removed && persist() != STORE_OK) { reply_error(req, 500, "storage"); return; }
        syslog(LOG_INFO, "source delete id=%s: removed %zu markers", id, removed);
    }
    reply(req, 200, "{\"ok\":true}\n");
}

/* data_lock held */
static void rename_source(FCGX_Request *req, const char *body) {
    char id[SOURCE_ID_LEN + 1], name[SOURCE_NAME_MAX + 1];
    if (form_get(body, "id", id, sizeof id) != 1 || !source_id_valid(id)
        || form_get(body, "name", name, sizeof name) != 1 || !source_name_valid(name)) {
        reply_error(req, 400, "invalid");
        return;
    }
    source *src = sources_find(&cam_sources, id);
    if (!src) { reply_error(req, 404, "not_found"); return; }
    syslog(LOG_INFO, "source rename id=%s name=%s", id, name);
    int r = sources_rename(&cam_sources, id, name, now_ms());
    if (r != STORE_OK) { reply_store_error(req, r); return; }
    if (persist_sources() != STORE_OK) { reply_error(req, 500, "storage"); return; }
    reply_source(req, id);
}

static void test_source(FCGX_Request *req, const char *body) {
    char id[SOURCE_ID_LEN + 1];
    if (form_get(body, "id", id, sizeof id) != 1 || !source_id_valid(id)) {
        reply_error(req, 400, "invalid");
        return;
    }
    source copy, *src = &copy;
    if (!source_copy(id, src)) { reply_error(req, 404, "not_found"); return; }
    char model[SOURCE_MODEL_MAX + 1] = "", firmware[SOURCE_FIRMWARE_MAX + 1] = "";
    char local_ip[64] = "";
    int st = 0;
    link_enter(id, 1);
    const char *err = probe_version(src, src->username, src->password, model, sizeof model,
                                    firmware, sizeof firmware, local_ip, sizeof local_ip, &st);
    link_leave(id, err && !st ? err : NULL);
    set_source_status(id, err ? 0 : 1, err);
    if (err) {
        syslog(LOG_WARNING, "source test id=%s url=%s failed: %s", id, src->url, err);
        reply_error(req, 502, err);
        return;
    }
    syslog(LOG_INFO, "source test id=%s url=%s ok model=%s firmware=%s", id, src->url, model, firmware);
    if (model[0]) snprintf(src->model, sizeof src->model, "%s", model);
    if (firmware[0]) snprintf(src->firmware, sizeof src->firmware, "%s", firmware);
    probe_source_features(src);
    if (!src->ntp_configured) setup_ntp(src, local_ip);
    measure_source_clock(src);
    lock_data();
    source *now = sources_find(&cam_sources, id);
    if (!now) reply_error(req, 404, "not_found");           /* removed meanwhile */
    else {
        memcpy(now->model, src->model, sizeof now->model);
        memcpy(now->firmware, src->firmware, sizeof now->firmware);
        now->channels = src->channels;
        now->capabilities = src->capabilities;
        now->ntp_configured = src->ntp_configured;
        memcpy(now->ntp_error, src->ntp_error, sizeof now->ntp_error);
        now->clock_offset_ms = src->clock_offset_ms;
        if (persist_sources() != STORE_OK) reply_error(req, 500, "storage");
        else reply_source(req, id);
    }
    unlock_data();
}

static void handle_sources_edit(FCGX_Request *req, const char *body) {
    char op[16];
    if (form_get(body, "op", op, sizeof op) != 1) { reply_error(req, 400, "op"); return; }
    lock_data();
    int ready = sources_ready();
    if (ready && !strcmp(op, "delete")) delete_source(req, body);
    else if (ready && !strcmp(op, "rename")) rename_source(req, body);
    unlock_data();
    if (!ready) reply_error(req, 500, "storage");
    else if (!strcmp(op, "create") || !strcmp(op, "test")) {
        /* Setting up a camera takes many calls; two at once could collide. */
        if (pthread_mutex_trylock(&provision_lock)) { reply_error(req, 503, "busy"); return; }
        if (op[0] == 'c') create_source(req, body);
        else test_source(req, body);
        pthread_mutex_unlock(&provision_lock);
    } else if (strcmp(op, "delete") && strcmp(op, "rename")) reply_error(req, 400, "op");
}

static atomic_int exports_running;

/* ------------------------------------------------------------ VAPIX proxy */

static void handle_vapix(FCGX_Request *req) {
    const char *method = FCGX_GetParam("REQUEST_METHOD", req->envp);
    const char *query = FCGX_GetParam("QUERY_STRING", req->envp);
    if (!method || !query) { reply_error(req, 400, "request"); return; }
    char source_id[SOURCE_ID_LEN + 1], url[4096], transfer[TRANSFER_ID_LEN + 1] = "";
    if (form_get(query, "transfer", transfer, sizeof transfer) != 0 && !id_valid(transfer)) {
        reply_error(req, 400, "invalid");
        return;
    }
    if (transfer[0] && !strstr(query, "url=")) { handle_transfer_state(req, transfer); return; }
    if (form_get(query, "source", source_id, sizeof source_id) != 1 || !source_id_valid(source_id)
        || form_get(query, "url", url, sizeof url) != 1) {
        reply_error(req, 400, "invalid");
        return;
    }
    source src;
    if (!source_copy(source_id, &src)) { reply_error(req, 404, "not_found"); return; }
    request_body[0] = '\0';
    if (!strcmp(method, "POST") && read_body(req, request_body, sizeof request_body) < 0) {
        reply_error(req, 413, "body");
        return;
    }
    const char *groups = FCGX_GetParam("USER_GROUPS", req->envp);
    proxy_rule rule;
    const char *err = NULL;
    if (!proxy_check(method, url, groups, &rule, &err)) { reply_error(req, 403, err); return; }

    int path_len = (int)strcspn(url, "?");
    int is_export = !strncmp(url, "/axis-cgi/record/export/", 24);
    if (is_export && atomic_fetch_add(&exports_running, 1) >= EXPORTS_MAX) {
        exports_running--;
        reply_error(req, 503, "busy");
        return;
    }
    const char *refused = link_enter(source_id, !strncmp(url, "/axis-cgi/com/ptz.cgi", 21));
    if (refused) {
        if (is_export) exports_running--;
        reply_error(req, link_status(refused), refused);
        return;
    }
    int64_t t0 = mono_ms();
    if (rule.stream) {
        int connected = 0;
        const char *failed = proxy_stream(req, &src, url, rule.response_type, &connected);
        link_leave(source_id, connected ? NULL : failed);
        if (is_export) exports_running--;
        transfer_done(transfer, !failed);
        /* A camera that answered is online, whatever became of the file. */
        if (failed && strcmp(failed, "upstream")) set_source_status(source_id, 0, failed);
        else set_source_status(source_id, 1, "");
        syslog(failed ? LOG_WARNING : LOG_INFO, "vapix stream source=%s path=%.*s %s after %lld ms", source_id,
               path_len, url, failed ? failed : "finished", (long long)(mono_ms() - t0));
        return;
    }
    http_result r;
    int ok = http_request(&src, method, url, rule.body ? rule.body : request_body, rule.body_type,
                          src.username, src.password, &r);
    link_leave(source_id, ok || r.connected ? NULL : curl_error_code(r.code));
    long long took = (long long)(mono_ms() - t0);
    if (!ok) {
        const char *code = curl_error_code(r.code);
        syslog(LOG_WARNING, "vapix source=%s method=%s path=%.*s failed: %s (curl %d, %lld ms)",
               source_id, method, path_len, url, code, (int)r.code, took);
        set_source_status(source_id, 0, code);
        http_result_free(&r);
        reply_error(req, upstream_status(code), code);
        return;
    }
    int good = r.status >= 200 && r.status < 300, denied = r.status == 401 || r.status == 403;
    /* The page polls: only what is unusual goes to the log. */
    if (!good || took > SLOW_MS)
        syslog(good ? LOG_INFO : LOG_WARNING, "vapix source=%s method=%s path=%.*s upstream=%ld (%lld ms)",
               source_id, method, path_len, url, r.status, took);
    set_source_status(source_id, !denied, denied ? "auth" : "");
    if (good) reply_text(req, 200, rule.response_type, r.body.data ? r.body.data : "");
    else reply_error(req, 502, denied ? "auth" : "http");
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
    source src;
    if (!source_copy(source_id, &src)) {
        syslog(LOG_WARNING, "stream-token unknown source %s", source_id);
        reply_error(req, 404, "not_found");
        return;
    }
    const char *refused = link_enter(source_id, 0);
    if (refused) { reply_error(req, link_status(refused), refused); return; }
    char path[96];
    snprintf(path, sizeof path, "/axis-cgi/rtspwssession.cgi?%lld", (long long)now_ms());
    http_result r;
    int64_t t0 = mono_ms();
    int ok = http_request(&src, "GET", path, NULL, NULL, src.username, src.password, &r);
    link_leave(source_id, ok || r.connected ? NULL : curl_error_code(r.code));
    if (!ok || r.status != 200 || !r.body.data || !r.body.data[0]) {
        const char *code = ok ? (r.status == 401 || r.status == 403 ? "auth" : "upstream") : curl_error_code(r.code);
        syslog(LOG_WARNING, "stream-token source=%s url=%s failed: %s (HTTP %ld, curl %d, %lld ms)",
               source_id, src.url, code, ok ? r.status : 0L, ok ? 0 : (int)r.code, (long long)(mono_ms() - t0));
        set_source_status(source_id, 0, code);
        http_result_free(&r);
        reply_error(req, upstream_status(code), code);
        return;
    }
    set_source_status(source_id, 1, "");
    int token_numeric = 1;
    for (size_t i = 0; i < r.body.len; i++) {
        unsigned char c = (unsigned char)r.body.data[i];
        if (c != '\r' && c != '\n' && !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'z')
            && !(c >= 'A' && c <= 'Z') && c != '-' && c != '_') token_numeric = 0;
    }
    syslog(LOG_INFO, "stream-token source=%s url=%s ok (HTTP %ld, %zu bytes, shape=%s, %lld ms)",
           source_id, src.url, r.status, r.body.len, token_numeric ? "alnum" : "unexpected",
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
    size_t n = strcspn(p, ":/?#@\\");
    /* "http://<ip>@elsewhere/" names another host. */
    if (p[n] == '@' || p[n] == '\\' || memchr(p, '@', strcspn(p, "/?#"))) return 0;
    return strlen(ip) == n && !strncmp(p, ip, n);
}

static int source_configured(const char *ip) {
    int found = 0;
    lock_data();
    for (size_t i = 0; i < cam_sources.count; i++)
        if (url_host_is(cam_sources.items[i].url, ip)) found = 1;
    unlock_data();
    return found;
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

        /* Many cameras or slow ones: the rest is listed as announced, not looked at. */
        int64_t left = t0 + DISCOVER_MS - mono_ms();
        call_limit_ms = left < 2500 ? (long)left : 2500L;
        if (left > 200 && d->location[0] && url_host_is(d->location, d->ip)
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
        if (has_port) snprintf(wins, sizeof wins, "http://%s:%d", d->ip, d->port);
        else snprintf(wins, sizeof wins, "http://%s", d->ip);
        for (int scheme = 0; scheme < 2 && !url[0]; scheme++) {
            left = t0 + DISCOVER_MS - mono_ms();
            if (left <= 200) break;
            call_limit_ms = left < 2500 ? (long)left : 2500L;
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
        if (!url[0] && left <= 200) copy_error_text(url, sizeof url, wins);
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
    call_limit_ms = 0;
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
        if (read_body(req, request_body, sizeof request_body) < 0) { reply_error(req, 413, "body"); return; }
        lock_data();
        handle_edit(req, request_body);
        unlock_data();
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
        if (read_body(req, request_body, sizeof request_body) < 0) { reply_error(req, 413, "body"); return; }
        handle_client_log(req, request_body);
        return;
    }
    if (ends_with(script, "/discover.cgi")) {
        if (strcmp(method, "GET")) { reply_error(req, 405, "method"); return; }
        if (!has_csrf(req)) { reply_error(req, 403, "csrf"); return; }   /* scans the network */
        if (pthread_mutex_trylock(&discover_lock)) { reply_error(req, 503, "busy"); return; }
        handle_discover(req);
        pthread_mutex_unlock(&discover_lock);
        return;
    }
    if (ends_with(script, "/sources-edit.cgi")) {
        if (strcmp(method, "POST")) { reply_error(req, 405, "method"); return; }
        if (!has_csrf(req)) { reply_error(req, 403, "csrf"); return; }
        if (read_body(req, request_body, sizeof request_body) < 0) { reply_error(req, 413, "body"); return; }
        handle_sources_edit(req, request_body);
        return;
    }
    if (ends_with(script, "/vapix.cgi")) {
        /* Reads too: the call runs with the Hub's rights on the remote camera. */
        if (!has_csrf(req)) { reply_error(req, 403, "csrf"); return; }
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

static atomic_int busy_workers;
static pthread_mutex_t accept_lock = PTHREAD_MUTEX_INITIALIZER;

static void *worker(void *arg) {
    FCGX_Request req;
    FCGX_InitRequest(&req, *(int *)arg, 0);
    while (!stopping) {
        pthread_mutex_lock(&accept_lock);
        int r = stopping ? -1 : FCGX_Accept_r(&req);
        pthread_mutex_unlock(&accept_lock);
        if (r != 0) break;
        busy_workers++;
        handle(&req);
        FCGX_Finish_r(&req);
        busy_workers--;
    }
    if (!stopping) {
        /* Without a socket the app is useless; the framework starts it again. */
        syslog(LOG_ERR, "FastCGI accept failed, exiting");
        _exit(1);
    }
    return NULL;
}

int main(void) {
    openlog("microvms", LOG_PID, LOG_USER);
    signal(SIGPIPE, SIG_IGN);
    /* Blocked in every thread; the main thread waits for them below. */
    sigset_t end;
    sigemptyset(&end);
    sigaddset(&end, SIGTERM);
    sigaddset(&end, SIGINT);
    pthread_sigmask(SIG_BLOCK, &end, NULL);
    mallopt(M_ARENA_MAX, 2);        /* one heap per thread would waste the camera's RAM */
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
        int sig;
        sigwait(&end, &sig);
        return 0;
    }
    if (FCGX_Init() != 0) { syslog(LOG_ERR, "FCGX_Init failed"); return 1; }
    static int fd;
    fd = FCGX_OpenSocket(socket_path, 64);
    if (fd < 0) { syslog(LOG_ERR, "cannot open %s", socket_path); return 1; }
    chmod(socket_path, 0777);

    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, WORKER_STACK);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    int started = 0;
    for (int i = 0; i < WORKERS; i++) {
        pthread_t thread;
        if (pthread_create(&thread, &attr, worker, &fd) == 0) started++;
    }
    if (!started) { syslog(LOG_ERR, "cannot start any worker"); return 1; }

    int sig;
    sigwait(&end, &sig);
    /* Running camera calls end by themselves (curl_progress); nothing else takes long. */
    stopping = 1;
    FCGX_ShutdownPending();
    for (int i = 0; i < 30 && busy_workers; i++) usleep(100 * 1000);
    lock_data();                    /* never in the middle of a store being written */
    syslog(LOG_INFO, "Micro VMS stopped");
    _exit(0);
}
