/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Micro VMS camera service (ADR 0032). The browser stays the user interface;
 * this process keeps the app in the Running state, supervises the
 * microvms-stats shell script for the Diagnostics view and serves the marker
 * store over FastCGI:
 *
 *   GET  /local/microvms/bookmarks.cgi       viewer    list all markers
 *   POST /local/microvms/bookmarks-edit.cgi  operator  create/update/delete/prune
 *
 * The camera's web server enforces the access level per CGI (manifest
 * httpConfig). Requests are handled one at a time, so writes are serialized.
 */
#define _GNU_SOURCE
#include "store.h"

#include <errno.h>
#include <fcgiapp.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <syslog.h>
#include <time.h>
#include <unistd.h>

#define DATA_DIR "localdata"
#define DATA_FILE DATA_DIR "/bookmarks.json"
#define STATS_SCRIPT "./microvms-stats"
#define BODY_MAX 8192

static store markers;
static volatile sig_atomic_t stopping;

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

/* ------------------------------------------------------------ store file */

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

/* Writes the store; on failure the in-memory list goes back to the file. */
static int persist(void) {
    int r = store_save(&markers, DATA_FILE);
    if (r != STORE_OK) {
        syslog(LOG_ERR, "cannot save markers (%d): %s", r, strerror(errno));
        store_load(&markers, DATA_FILE);
    }
    return r;
}

/* ------------------------------------------------------------ responses */

static void reply(FCGX_Request *req, int status, const char *json) {
    const char *text = status == 200 ? "OK" : status == 400 ? "Bad Request" : status == 403 ? "Forbidden"
        : status == 404 ? "Not Found" : status == 405 ? "Method Not Allowed" : status == 413 ? "Payload Too Large"
        : status == 507 ? "Insufficient Storage" : "Internal Server Error";
    FCGX_FPrintF(req->out,
                 "Status: %d %s\r\nContent-Type: application/json; charset=utf-8\r\n"
                 "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\r\n%s",
                 status, text, json);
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

/* ------------------------------------------------------------ handlers */

static int random_id(char out[STORE_ID_LEN + 1]) {
    unsigned char raw[STORE_ID_LEN / 2];
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    ssize_t n = read(fd, raw, sizeof raw);
    close(fd);
    if (n != (ssize_t)sizeof raw) return 0;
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
    char op[16], id[STORE_ID_LEN + 1], text[STORE_TEXT_MAX + 1];
    int64_t channel, time, before;
    int r;
    marker *m = NULL;

    if (form_get(body, "op", op, sizeof op) != 1) { reply_error(req, 400, "op"); return; }
    int has_text = form_get(body, "text", text, sizeof text);
    if (has_text < 0) { reply_error(req, 400, "text"); return; }
    if (has_text == 0) text[0] = '\0';

    if (!strcmp(op, "create")) {
        if (!field_int(body, "channel", &channel) || !field_int(body, "time", &time)
            || channel < 1 || channel > STORE_MAX_CHANNEL) { reply_error(req, 400, "invalid"); return; }
        if (!random_id(id)) { reply_error(req, 500, "random"); return; }
        r = store_create(&markers, id, (int)channel, time, text, user, now_ms(), &m);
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
        size_t removed = store_prune(&markers, (int)channel, before);
        if (removed && persist() != STORE_OK) { reply_error(req, 500, "storage"); return; }
        if (removed) syslog(LOG_INFO, "pruned %zu markers of channel %lld", removed, (long long)channel);
        char json[64];
        snprintf(json, sizeof json, "{\"removed\":%zu}\n", removed);
        reply(req, 200, json);
        return;
    } else {
        reply_error(req, 400, "op");
        return;
    }

    if (r != STORE_OK) { reply_store_error(req, r); return; }
    /* Copy before persist(): a failed save reloads and moves the list. */
    marker saved;
    if (m) saved = *m;
    if (persist() != STORE_OK) { reply_error(req, 500, "storage"); return; }
    if (m) reply_marker(req, &saved);
    else reply(req, 200, "{\"ok\":true}\n");
}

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
        /* A custom header cannot be sent cross-site without a CORS preflight,
         * which the camera does not grant: this blocks form-based CSRF. */
        const char *xrw = FCGX_GetParam("HTTP_X_REQUESTED_WITH", req->envp);
        if (!xrw || strcmp(xrw, "microvms")) { reply_error(req, 403, "csrf"); return; }
        static char body[BODY_MAX];
        if (read_body(req, body, sizeof body) < 0) { reply_error(req, 413, "body"); return; }
        handle_edit(req, body);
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
    term.sa_handler = on_term;   /* no SA_RESTART: accept() returns on SIGTERM */
    sigaction(SIGTERM, &term, NULL);
    sigaction(SIGINT, &term, NULL);
    syslog(LOG_INFO, "Micro VMS started, UI at /local/microvms/index.html");

    pthread_t stats;
    if (pthread_create(&stats, NULL, supervise_stats, NULL) != 0)
        syslog(LOG_WARNING, "cannot start microvms-stats");

    mkdir(DATA_DIR, 0700);
    load_markers();

    const char *socket_path = getenv("FCGI_SOCKET_NAME");
    if (!socket_path) {
        /* No FastCGI configured (should not happen): stay Running for the UI. */
        syslog(LOG_ERR, "FCGI_SOCKET_NAME not set, markers unavailable");
        for (;;) pause();
    }
    if (FCGX_Init() != 0) { syslog(LOG_ERR, "FCGX_Init failed"); return 1; }
    int fd = FCGX_OpenSocket(socket_path, 16);
    if (fd < 0) { syslog(LOG_ERR, "cannot open %s", socket_path); return 1; }
    /* The web server runs as another user and must be able to connect. */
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
