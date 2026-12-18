/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Host tests for the external camera source store (app/service/sources.c).
 */
#define _POSIX_C_SOURCE 200809L
#include "../../app/service/sources.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int failures;
#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #cond); failures++; } } while (0)

static source fixture(const char *id, const char *name, const char *url) {
    source src;
    memset(&src, 0, sizeof src);
    strcpy(src.id, id);
    strcpy(src.name, name);
    strcpy(src.url, url);
    strcpy(src.username, "microvms");
    strcpy(src.password, "secret password");
    strcpy(src.model, "AXIS P3265");
    strcpy(src.firmware, "11.11.77");
    src.slot = 0;
    src.channels = 2;
    src.capabilities = SRC_CAP_LIVE | SRC_CAP_PTZ;
    src.ntp_configured = 1;
    strcpy(src.ntp_error, "bind");
    src.clock_offset_ms = 42;
    src.created_at = src.updated_at = 1790000000000LL;
    return src;
}

static void test_validation(void) {
    char out[SOURCE_URL_MAX + 1];
    CHECK(source_url_normalize("https://192.0.2.20/", out, sizeof out) && !strcmp(out, "https://192.0.2.20"));
    CHECK(source_url_normalize("http://camera.local:8080/base/", out, sizeof out) && !strcmp(out, "http://camera.local:8080/base"));
    CHECK(source_url_normalize("192.0.2.20/", out, sizeof out) && !strcmp(out, "https://192.0.2.20"));
    CHECK(source_url_normalize("HTTPS://Kamera.local/", out, sizeof out) && !strcmp(out, "https://Kamera.local"));
    CHECK(!source_url_normalize("ftp://x", out, sizeof out));
    CHECK(!source_url_normalize("https://user:pw@x", out, sizeof out));
    CHECK(!source_url_normalize("https://x/?a=1", out, sizeof out));
    CHECK(!source_url_normalize("https://x/#frag", out, sizeof out));
    CHECK(!source_url_normalize("https://", out, sizeof out));
    CHECK(source_id_valid("s_0123456789abcdef"));
    CHECK(!source_id_valid("s_0123"));
    CHECK(!source_id_valid("local"));
    CHECK(source_user_valid("microvms") && !source_user_valid("bad user"));
    CHECK(source_password_valid("secret password") && !source_password_valid(""));
    CHECK(source_name_valid("Einfahrt") && !source_name_valid(""));
}

static void test_store_roundtrip_and_limits(void) {
    sources s;
    sources_init(&s);
    source a = fixture("s_0123456789abcdef", "Einfahrt", "https://192.0.2.20/");
    CHECK(sources_add(&s, &a) == STORE_OK);
    CHECK(!strcmp(s.items[0].url, "https://192.0.2.20"));
    CHECK(sources_add(&s, &a) == STORE_ERR_INVALID);   // duplicate id
    for (int i = 1; i < SOURCES_MAX; i++) {
        char id[20];
        snprintf(id, sizeof id, "s_%016x", i);
        source b = fixture(id, "Kamera", "https://192.0.2.21");
        b.slot = i;
        CHECK(sources_add(&s, &b) == STORE_OK);
    }
    source extra = fixture("s_ffffffffffffffff", "Zuviel", "https://192.0.2.22");
    extra.slot = 0;
    CHECK(sources_add(&s, &extra) == STORE_ERR_FULL);

    sbuf pub;
    sbuf_init(&pub);
    source_status st[SOURCES_MAX];
    memset(st, 0, sizeof st);
    st[0].online = 1;
    strcpy(st[1].last_error, "auth");
    st[1].online = 0;
    sources_to_public_json(&s, st, &pub);
    CHECK(strstr(pub.data, "\"password\"") == NULL);
    CHECK(strstr(pub.data, "secret password") == NULL);
    CHECK(strstr(pub.data, "\"online\":true") != NULL);
    CHECK(strstr(pub.data, "\"lastError\":\"auth\"") != NULL);
    CHECK(strstr(pub.data, "\"credentials\":true") != NULL);
    CHECK(strstr(pub.data, "\"ntpError\":\"bind\"") != NULL);
    sbuf_free(&pub);

    char dir[] = "/tmp/microvms-sources-XXXXXX";
    if (!mkdtemp(dir)) { CHECK(0); return; }
    char path[128];
    snprintf(path, sizeof path, "%s/sources.json", dir);
    CHECK(sources_save(&s, path) == STORE_OK);
    sources back;
    sources_init(&back);
    CHECK(sources_load(&back, path) == STORE_OK);
    CHECK(back.count == s.count);
    CHECK(!strcmp(back.items[0].password, "secret password"));
    CHECK(!strcmp(back.items[0].ntp_error, "bind"));
    CHECK(!strcmp(back.items[0].name, "Einfahrt"));
    CHECK(sources_find(&back, "s_0000000000000001") != NULL);
    CHECK(sources_remove(&back, "s_0000000000000001") == STORE_OK);
    CHECK(sources_remove(&back, "s_0000000000000001") == STORE_ERR_NOT_FOUND);
    CHECK(sources_rename(&back, "s_0123456789abcdef", "Hof", 1790000001000LL) == STORE_OK);
    CHECK(!strcmp(back.items[0].name, "Hof") && back.items[0].updated_at == 1790000001000LL);
    CHECK(sources_rename(&back, "s_0123456789abcdef", "", 1) == STORE_ERR_INVALID);
    CHECK(sources_rename(&back, "s_ffffffffffffffff", "X", 1) == STORE_ERR_NOT_FOUND);

    FILE *f = fopen(path, "w");
    fputs("{broken", f);
    fclose(f);
    CHECK(sources_load(&back, path) == STORE_ERR_CORRUPT);
    CHECK(back.count == s.count - 1);   // failed parse leaves the list untouched
    unlink(path);
    rmdir(dir);
    sources_free(&s);
    sources_free(&back);
}

static void test_helpers(void) {
    CHECK(firmware_supported("11.11.77"));
    CHECK(firmware_supported("12.11.1"));
    CHECK(firmware_supported("13.0"));
    CHECK(firmware_supported("AXIS OS 11.11.77"));
    CHECK(!firmware_supported("11.10.99"));
    CHECK(!firmware_supported("10.12.0"));
    CHECK(!firmware_supported(""));
    char out[64];
    CHECK(json_string_value("{\"apiVersion\":\"1.0\",\"data\":{\"Version\":\"11.11.77\"}}", "Version", out, sizeof out));
    CHECK(!strcmp(out, "11.11.77"));
    long n;
    CHECK(json_int_value("{\"maxSupportedStaticServers\":3}", "maxSupportedStaticServers", &n) && n == 3);
    char body[512];
    const char *old = "{\"data\":{\"client\":{\"maxSupportedStaticServers\":5,"
                      "\"staticServers\":[\"192.0.2.10\",\"ntp.example\"],\"advertisedServers\":[]}}}";
    CHECK(ntp_config_body(old, "192.0.2.1", body, sizeof body));
    CHECK(strstr(body, "\"staticServers\":[\"192.0.2.1\",\"192.0.2.10\",\"ntp.example\"]") != NULL);
    CHECK(strstr(body, "\"serversSource\":\"static\"") != NULL);
    /* DHCP-provided servers are reused as secondary when no static server exists. */
    const char *dhcp = "{\"data\":{\"client\":{\"staticServers\":[],\"advertisedServers\":[\"dhcp.ntp\"]}}}";
    CHECK(ntp_config_body(dhcp, "192.0.2.1", body, sizeof body));
    CHECK(strstr(body, "\"staticServers\":[\"192.0.2.1\",\"dhcp.ntp\"]") != NULL);
    /* Existing primary equal to the hub is not duplicated. */
    CHECK(ntp_config_body(old, "192.0.2.10", body, sizeof body));
    CHECK(strstr(body, "\"staticServers\":[\"192.0.2.10\",\"ntp.example\"]") != NULL);
}

int main(void) {
    test_validation();
    test_helpers();
    test_store_roundtrip_and_limits();
    if (failures) { fprintf(stderr, "%d check(s) failed\n", failures); return 1; }
    puts("source tests passed");
    return 0;
}
