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
