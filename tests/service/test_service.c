/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * The camera service itself (main.c) against a made-up camera on 127.0.0.1.
 * Usage: test_service <mock_camera.py>
 */
#define main service_main
#include "../../app/service/main.c"
#undef main

static int failures;
#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #cond); failures++; } } while (0)

#define ID "s_0123456789abcdef"
#define VAPIX(path) "source=" ID "&url=" path
#define EXPORT(name) VAPIX("%2Faxis-cgi%2Frecord%2Fexport%2Fexportrecording.cgi%3Frecordingid%3Da%26filename%3D" name)
#define LIST(id) VAPIX("%2Faxis-cgi%2Frecord%2Flist.cgi%3Frecordingid%3D" id)

/* One request through the dispatcher; the caller frees the answer. */
static char *call(const char *script, const char *method, const char *query, const char *groups,
                  const char *body, int csrf) {
    FCGX_Stream in = { (char *)(body ? body : ""), body ? strlen(body) : 0 }, out = { NULL, 0 };
    char vars[6][1024];
    char *env[7];
    int n = 0;
#define VAR(...) (snprintf(vars[n], sizeof vars[n], __VA_ARGS__), env[n] = vars[n], n++)
    VAR("SCRIPT_NAME=/local/microvms/%s", script);
    VAR("REQUEST_METHOD=%s", method);
    VAR("QUERY_STRING=%s", query);
    VAR("USER_GROUPS=%s", groups);
    VAR("CONTENT_LENGTH=%zu", in.len);
    if (csrf) VAR("HTTP_X_REQUESTED_WITH=microvms");
    env[n] = NULL;
    FCGX_Request req = { &in, &out, NULL, env };
    handle(&req);
    return out.buf ? out.buf : calloc(1, 1);
}

static int status_of(const char *answer) {
    int status = 0;
    sscanf(answer, "Status: %d", &status);
    return status;
}

/* Calls and checks status and a piece of the answer. */
static void expect(int line, const char *script, const char *method, const char *query, const char *groups,
                   const char *body, int csrf, int status, const char *text) {
    char *a = call(script, method, query, groups, body, csrf);
    if (status_of(a) != status || (text && !strstr(a, text))) {
        fprintf(stderr, "%s:%d: %s %s -> %.300s\n", __FILE__, line, script, query, a);
        failures++;
    }
    free(a);
}
#define EXPECT(...) expect(__LINE__, __VA_ARGS__)

static char base_url[64];

static void add_source(void) {
    source s;
    memset(&s, 0, sizeof s);
    strcpy(s.id, ID);
    strcpy(s.name, "Tor");
    strcpy(s.url, base_url);
    strcpy(s.username, "microvms");
    strcpy(s.password, "example");
    s.channels = 1;
    CHECK(sources_add(&cam_sources, &s) == STORE_OK);
}

static void test_proxy(void) {
    EXPECT("vapix.cgi", "GET", LIST("a"), "viewer", NULL, 1, 200, "text/xml");
    EXPECT("vapix.cgi", "GET", LIST("a"), "viewer", NULL, 0, 403, "csrf");
    EXPECT("vapix.cgi", "GET", VAPIX("%2Faxis-cgi%2Fusergroup.cgi%2F%252e%252e%2Fpwdgrp.cgi"), "viewer", NULL, 1, 403, NULL);
    EXPECT("vapix.cgi", "GET", LIST("html"), "viewer", NULL, 1, 200, "Content-Type: text/xml");
    EXPECT("vapix.cgi", "GET", LIST("basic"), "viewer", NULL, 1, 502, "auth");
    EXPECT("vapix.cgi", "POST", VAPIX("%2Faxis-cgi%2Fstreamprofile.cgi"), "viewer",
           "{\"x\":{\"method\":\"list\"},\"method\":\"remove\"}", 1, 200, "\"method\":\"list\"");
    EXPECT("stream-token.cgi", "GET", "source=" ID "?1797000000", "viewer", NULL, 0, 200, "token123");
}

static void test_transfers(void) {
    EXPECT("vapix.cgi", "GET", EXPORT("good") "&transfer=00000000000000aa", "viewer", NULL, 1, 200, "Content-Length: 300");
    EXPECT("vapix.cgi", "GET", "transfer=00000000000000aa", "viewer", NULL, 1, 200, "\"ok\"");
    EXPECT("vapix.cgi", "GET", EXPORT("cut") "&transfer=00000000000000ab", "viewer", NULL, 1, 200, NULL);
    EXPECT("vapix.cgi", "GET", "transfer=00000000000000ab", "viewer", NULL, 1, 200, "\"failed\"");
    EXPECT("vapix.cgi", "GET", EXPORT("chunkcut") "&transfer=00000000000000ac", "viewer", NULL, 1, 200, NULL);
    EXPECT("vapix.cgi", "GET", "transfer=00000000000000ac", "viewer", NULL, 1, 200, "\"failed\"");
    EXPECT("vapix.cgi", "GET", "transfer=00000000000000ad", "viewer", NULL, 1, 200, "\"unknown\"");
    EXPECT("vapix.cgi", "GET", "transfer=xyz", "viewer", NULL, 1, 400, NULL);
    EXPECT("vapix.cgi", "GET", EXPORT("error"), "viewer", NULL, 1, 502, "upstream");
    int64_t t0 = mono_ms();
    EXPECT("vapix.cgi", "GET", EXPORT("stall") "&transfer=00000000000000ae", "viewer", NULL, 1, 200, NULL);
    CHECK(mono_ms() - t0 < 15000);   /* the camera would hold the connection for 25 s */
    EXPECT("vapix.cgi", "GET", "transfer=00000000000000ae", "viewer", NULL, 1, 200, "\"failed\"");
}

/* ---- side by side (ADR 0044) */

typedef struct { const char *query; int status; int64_t took; pthread_t thread; } job;

static void *run_job(void *arg) {
    job *j = arg;
    int64_t t0 = mono_ms();
    char *a = call("vapix.cgi", "GET", j->query, "viewer", NULL, 1);
    j->status = status_of(a);
    j->took = mono_ms() - t0;
    free(a);
    return NULL;
}

static void start_jobs(job *jobs, size_t n, const char *query) {
    for (size_t i = 0; i < n; i++) {
        jobs[i].query = query;
        CHECK(pthread_create(&jobs[i].thread, NULL, run_job, &jobs[i]) == 0);
    }
}

static void test_side_by_side(void) {
    job slow[SOURCE_CALLS_MAX + 2];
    int64_t t0 = mono_ms();
    start_jobs(slow, SOURCE_CALLS_MAX + 2, LIST("slow"));     /* 1 s each */
    usleep(300 * 1000);
    int64_t t1 = mono_ms();
    EXPECT("bookmarks.cgi", "GET", "", "viewer", NULL, 0, 200, NULL);
    EXPECT("sources.cgi", "GET", "", "viewer", NULL, 0, 200, ID);
    CHECK(mono_ms() - t1 < 300);
    for (size_t i = 0; i < SOURCE_CALLS_MAX + 2; i++) {
        pthread_join(slow[i].thread, NULL);
        CHECK(slow[i].status == 200);
    }
    CHECK(mono_ms() - t0 < 3500);

    job exports[EXPORTS_MAX];
    start_jobs(exports, EXPORTS_MAX, EXPORT("stall"));
    usleep(300 * 1000);
    EXPECT("vapix.cgi", "GET", EXPORT("good"), "viewer", NULL, 1, 503, "busy");
    EXPECT("vapix.cgi", "GET", LIST("a"), "viewer", NULL, 1, 200, NULL);
    for (size_t i = 0; i < EXPORTS_MAX; i++) pthread_join(exports[i].thread, NULL);
    EXPECT("vapix.cgi", "GET", EXPORT("good"), "viewer", NULL, 1, 200, NULL);
}

static void test_connection_reuse(void) {
    char *a = call("vapix.cgi", "GET", LIST("connections"), "viewer", NULL, 1);
    char *b = call("vapix.cgi", "GET", LIST("connections"), "viewer", NULL, 1);
    CHECK(status_of(a) == 200 && !strcmp(a, b));
    free(a);
    free(b);
}

/* A camera that is switched off costs one attempt, not one per call. */
static void test_unreachable(void) {
#define OFF "s_00000000000000ff"
    source s;
    memset(&s, 0, sizeof s);
    strcpy(s.id, OFF);
    strcpy(s.name, "Aus");
    strcpy(s.url, "http://127.0.0.1:1");
    strcpy(s.username, "microvms");
    strcpy(s.password, "example");
    s.slot = 1;
    s.channels = 1;
    CHECK(sources_add(&cam_sources, &s) == STORE_OK);
    const char *query = "source=" OFF "&url=%2Faxis-cgi%2Frecord%2Flist.cgi%3Frecordingid%3Da";
    EXPECT("vapix.cgi", "GET", query, "viewer", NULL, 1, 504, "unreachable");
    CHECK(link_enter(OFF, 0) != NULL);
    EXPECT("vapix.cgi", "GET", query, "viewer", NULL, 1, 504, "unreachable");
    CHECK(link_enter(OFF, 1) == NULL);          /* PTZ always tries */
    link_leave(OFF, NULL);
    CHECK(link_enter(OFF, 0) == NULL);          /* reached again */
    link_leave(OFF, NULL);
    EXPECT("sources.cgi", "GET", "", "viewer", NULL, 0, 200, "\"online\":false");
    EXPECT("sources-edit.cgi", "POST", "", "admin", "op=delete&id=" OFF, 1, 200, "\"ok\"");
}

/* The whole way of adding a camera, and testing it again later. */
static void test_create(void) {
    char body[256], id[SOURCE_ID_LEN + 1];
    snprintf(body, sizeof body, "op=create&name=Hof&url=%s/&root_user=root&root_password=example", base_url);
    EXPECT("sources-edit.cgi", "POST", "", "admin", body, 1, 400, "duplicate");
    /* Same camera under another name, so the check above does not see it. */
    char *port = strrchr(base_url, ':');
    snprintf(body, sizeof body, "op=create&name=Hof&url=http://localhost%s&root_user=root&root_password=example", port);
    char *a = call("sources-edit.cgi", "POST", "", "admin", body, 1);
    CHECK(status_of(a) == 200 && strstr(a, "\"channels\":3") && json_string_value(a, "id", id, sizeof id));
    free(a);
    source src;
    CHECK(source_copy(id, &src) && strlen(src.username) == 14 && !strncmp(src.username, "microvms", 8));
    CHECK(src.capabilities & SRC_CAP_PTZ);
    char *accounts = fetch_param_value(&src, "Image.Accounts", NULL);
    CHECK(accounts && !strcmp(accounts, src.username));
    free(accounts);

    lock_data();
    sources_find(&cam_sources, id)->channels = 1;
    unlock_data();
    snprintf(body, sizeof body, "op=test&id=%s", id);
    EXPECT("sources-edit.cgi", "POST", "", "admin", body, 1, 200, "\"channels\":3");
    pthread_mutex_lock(&provision_lock);
    EXPECT("sources-edit.cgi", "POST", "", "admin", body, 1, 503, "busy");
    pthread_mutex_unlock(&provision_lock);
    snprintf(body, sizeof body, "op=delete&id=%s", id);
    EXPECT("sources-edit.cgi", "POST", "", "admin", body, 1, 200, "\"ok\"");
    EXPECT("discover.cgi", "GET", "", "admin", NULL, 0, 403, "csrf");
    CHECK(url_host_is("http://192.0.2.5:80/x", "192.0.2.5"));
    CHECK(!url_host_is("http://192.0.2.5@192.0.2.9/x", "192.0.2.5"));
    CHECK(!url_host_is("http://192.0.2.5:80@192.0.2.9/x", "192.0.2.5"));
}

/* A store that exists but cannot be read must never be replaced by an empty one. */
static void test_unreadable_store(void) {
    CHECK(persist() == STORE_OK);
    CHECK(rename(DATA_FILE, DATA_FILE ".kept") == 0 && mkdir(DATA_FILE, 0700) == 0);   /* reads fail with EISDIR */
    load_markers();
    CHECK(markers_unread);
    EXPECT("bookmarks-edit.cgi", "POST", "", "operator", "op=create&channel=1&time=1790000000000&text=x", 1, 500, "storage");
    EXPECT("bookmarks.cgi", "GET", "", "viewer", NULL, 0, 500, "storage");
    CHECK(rmdir(DATA_FILE) == 0 && rename(DATA_FILE ".kept", DATA_FILE) == 0);
    EXPECT("bookmarks-edit.cgi", "POST", "", "operator", "op=create&channel=1&time=1790000000000&text=x", 1, 200, "\"bookmark\"");
    CHECK(!markers_unread);
}

static void test_delete_with_markers(void) {
    EXPECT("bookmarks-edit.cgi", "POST", "", "operator", "op=create&source=" ID "&channel=1&time=1790000000000&text=x", 1, 200, ID);
    EXPECT("sources-edit.cgi", "POST", "", "admin", "op=delete&markers=1&id=" ID, 1, 200, "\"ok\"");
    char *list = call("bookmarks.cgi", "GET", "", "viewer", NULL, 0);
    CHECK(!strstr(list, ID) && strstr(list, "\"local\""));
    free(list);
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    char command[512];
    snprintf(command, sizeof command, "exec python3 '%s'", argv[1]);
    int in[2], out[2];
    if (pipe(in) || pipe(out)) return 2;
    pid_t pid = fork();
    if (pid == 0) {
        dup2(in[0], 0);
        dup2(out[1], 1);
        close(in[0]); close(in[1]); close(out[0]); close(out[1]);
        execl("/bin/sh", "sh", "-c", command, (char *)NULL);
        _exit(127);
    }
    close(in[0]);
    close(out[1]);
    char port[16] = "";
    if (read(out[0], port, sizeof port - 1) <= 0) return 2;
    snprintf(base_url, sizeof base_url, "http://127.0.0.1:%d", atoi(port));

    char dir[] = "/tmp/microvms-service-XXXXXX";
    if (!mkdtemp(dir) || chdir(dir) || mkdir(DATA_DIR, 0700)) return 2;
    curl_global_init(CURL_GLOBAL_DEFAULT);
    load_markers();
    load_sources();
    add_source();
    test_proxy();
    test_transfers();
    test_connection_reuse();
    test_side_by_side();
    test_unreachable();
    test_create();
    test_unreadable_store();
    test_delete_with_markers();

    close(in[1]);   /* ends the mock camera */
    waitpid(pid, NULL, 0);
    store_free(&markers);
    sources_free(&cam_sources);
    curl_global_cleanup();
    snprintf(command, sizeof command, "rm -r -- '%s'", dir);
    if (chdir("/") || system(command)) return 2;
    if (failures) { fprintf(stderr, "%d check(s) failed\n", failures); return 1; }
    puts("service tests passed");
    return 0;
}
