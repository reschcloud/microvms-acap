/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Host tests for the camera service's marker store (app/service/store.c).
 * Build and run: make -C tests/service
 */
#define _POSIX_C_SOURCE 200809L
#include "../../app/service/store.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int failures;
#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #cond); failures++; } } while (0)

static const int64_t T = 1790000000000LL;

static void test_create_sorted_and_json(void) {
    store s;
    store_init(&s);
    marker *m = NULL;
    CHECK(store_create(&s, "00000000000000b2", 1, T + 2000, "zweiter", "op", T, &m) == STORE_OK);
    CHECK(m && m->time == T + 2000);
    CHECK(store_create(&s, "00000000000000a1", 2, T, "Tür \"auf\"", NULL, T, NULL) == STORE_OK);
    CHECK(s.count == 2 && s.items[0].time == T && s.items[1].time == T + 2000);

    sbuf b;
    sbuf_init(&b);
    store_to_json(&s, &b);
    CHECK(strstr(b.data, "\"text\":\"Tür \\\"auf\\\"\"") != NULL);
    CHECK(strstr(b.data, "\"createdBy\":\"op\"") != NULL);
    CHECK(strstr(b.data, "\"version\":2") != NULL);

    /* Round trip through the parser. */
    store back;
    store_init(&back);
    CHECK(store_parse(&back, b.data, b.len) == STORE_OK);
    CHECK(back.count == 2);
    CHECK(!strcmp(back.items[0].text, "Tür \"auf\"") && back.items[0].channel == 2);
    CHECK(!strcmp(back.items[0].source, "local"));
    CHECK(!strcmp(back.items[1].created_by, "op"));
    sbuf_free(&b);
    store_free(&back);
    store_free(&s);
}

static void test_validation(void) {
    store s;
    store_init(&s);
    CHECK(store_create(&s, "short", 1, T, "", NULL, T, NULL) == STORE_ERR_INVALID);
    CHECK(store_create(&s, "000000000000000G", 1, T, "", NULL, T, NULL) == STORE_ERR_INVALID);
    CHECK(store_create(&s, "0000000000000001", 0, T, "", NULL, T, NULL) == STORE_ERR_INVALID);
    CHECK(store_create(&s, "0000000000000001", 65, T, "", NULL, T, NULL) == STORE_ERR_INVALID);
    CHECK(store_create(&s, "0000000000000001", 1, 5, "", NULL, T, NULL) == STORE_ERR_INVALID);
    CHECK(store_create(&s, "0000000000000001", 1, T, "line\nbreak", NULL, T, NULL) == STORE_ERR_INVALID);
    CHECK(store_create(&s, "0000000000000001", 1, T, "\xc3\x28", NULL, T, NULL) == STORE_ERR_INVALID);
    CHECK(store_create(&s, "0000000000000001", 1, T, "\xed\xa0\x80", NULL, T, NULL) == STORE_ERR_INVALID);
    CHECK(store_create(&s, "0000000000000001", 1, T, "\xc0\xaf", NULL, T, NULL) == STORE_ERR_INVALID);
    char big[STORE_TEXT_MAX + 2];
    memset(big, 'x', sizeof big - 1);
    big[sizeof big - 1] = '\0';
    CHECK(store_create(&s, "0000000000000001", 1, T, big, NULL, T, NULL) == STORE_ERR_INVALID);
    big[STORE_TEXT_MAX] = '\0';
    CHECK(store_create(&s, "0000000000000001", 1, T, big, NULL, T, NULL) == STORE_OK);
    CHECK(store_create(&s, "0000000000000001", 1, T, "dup", NULL, T, NULL) == STORE_ERR_INVALID);
    /* An unusable user name is stored as empty, not rejected. */
    marker *m;
    CHECK(store_create(&s, "0000000000000002", 1, T, "😀 ok", "bad\x01user", T, &m) == STORE_OK);
    CHECK(m->created_by[0] == '\0');
    store_free(&s);
}

static void test_update_delete_prune(void) {
    store s;
    store_init(&s);
    store_create(&s, "0000000000000001", 1, T, "a", "u1", T, NULL);
    store_create(&s, "0000000000000002", 1, T + 10, "b", "u1", T, NULL);
    store_create(&s, "0000000000000003", 2, T, "c", "u1", T, NULL);
    marker *m;
    CHECK(store_update(&s, "0000000000000002", "neu", "u2", T + 99, &m) == STORE_OK);
    CHECK(!strcmp(m->text, "neu") && m->updated_at == T + 99 && !strcmp(m->updated_by, "u2")
          && !strcmp(m->created_by, "u1"));
    CHECK(store_update(&s, "000000000000000f", "x", NULL, T, NULL) == STORE_ERR_NOT_FOUND);
    CHECK(store_delete(&s, "000000000000000f") == STORE_ERR_NOT_FOUND);
    CHECK(store_delete(&s, "0000000000000001") == STORE_OK && s.count == 2);
    /* Prune touches only the given channel and only older markers. */
    CHECK(store_prune(&s, 1, T + 10) == 0);
    CHECK(store_prune(&s, 1, T + 11) == 1);
    CHECK(s.count == 1 && s.items[0].channel == 2);
    store_free(&s);
}

static void test_limit(void) {
    store s;
    store_init(&s);
    char id[17];
    for (int i = 0; i < STORE_MAX_MARKERS; i++) {
        snprintf(id, sizeof id, "%016x", i);
        if (store_create(&s, id, 1, T + i, "", NULL, T, NULL) != STORE_OK) { CHECK(0); break; }
    }
    CHECK(store_create(&s, "ffffffffffffffff", 1, T, "", NULL, T, NULL) == STORE_ERR_FULL);
    store_free(&s);
}

static void test_parse_rejects(void) {
    store s;
    store_init(&s);
    store_create(&s, "0000000000000009", 1, T, "keep", NULL, T, NULL);
    const char *bad[] = {
        "", "[]", "{", "{\"version\":1,\"bookmarks\":[}",
        "{\"version\":3,\"bookmarks\":[]}",                         /* newer schema */
        "{\"bookmarks\":[]}",                                       /* no version */
        "{\"version\":1,\"bookmarks\":[{\"id\":\"x\"}]}",
        "{\"version\":1,\"bookmarks\":[]} trailing",
        "{\"version\":1,\"bookmarks\":[{\"id\":\"0000000000000001\",\"channel\":1,\"time\":1790000000000,\"text\":\"\"},"
        "{\"id\":\"0000000000000001\",\"channel\":1,\"time\":1790000000000,\"text\":\"\"}]}",   /* duplicate */
    };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) {
        CHECK(store_parse(&s, bad[i], strlen(bad[i])) == STORE_ERR_CORRUPT);
    }
    /* A failed parse leaves the store untouched. */
    CHECK(s.count == 1 && !strcmp(s.items[0].text, "keep"));

    const char *good = "{\"future\":{\"a\":[1,true,null]},\"version\":2,\"bookmarks\":["
                       "{\"id\":\"0000000000000001\",\"source\":\"s_0123456789abcdef\",\"channel\":3,\"time\":1790000000000,"
                       "\"text\":\"\\u00e4\\ud83d\\ude00\",\"extra\":[1,2]}]}";
    CHECK(store_parse(&s, good, strlen(good)) == STORE_OK);
    CHECK(s.count == 1 && s.items[0].channel == 3 && !strcmp(s.items[0].text, "ä😀")
          && !strcmp(s.items[0].source, "s_0123456789abcdef"));
    const char *v1 = "{\"version\":1,\"bookmarks\":[{\"id\":\"0000000000000002\",\"channel\":1,\"time\":1790000000000,\"text\":\"old\"}]}";
    CHECK(store_parse(&s, v1, strlen(v1)) == STORE_OK);
    CHECK(s.count == 1 && !strcmp(s.items[0].source, "local"));
    CHECK(store_create_in(&s, "0000000000000003", "s_0123456789abcdef", 1, T, "x", NULL, T, NULL) == STORE_OK);
    CHECK(store_prune_source(&s, "local", 1, T + 1) == 1);
    CHECK(s.count == 1 && !strcmp(s.items[0].source, "s_0123456789abcdef"));
    store_free(&s);
}

static void test_form(void) {
    char out[32];
    CHECK(form_get("op=create&text=T%C3%BCr+auf&x=", "text", out, sizeof out) == 1 && !strcmp(out, "Tür auf"));
    CHECK(form_get("op=create&x=", "x", out, sizeof out) == 1 && out[0] == '\0');
    CHECK(form_get("op=create&textx=1", "text", out, sizeof out) == 0);
    CHECK(form_get("text=%zz", "text", out, sizeof out) == -1);
    CHECK(form_get("text=%00", "text", out, sizeof out) == -1);
    CHECK(form_get("text=0123456789012345678901234567890123", "text", out, sizeof out) == -1);
    int64_t v;
    CHECK(parse_int64("1790000000000", &v) && v == T);
    CHECK(!parse_int64("12x", &v) && !parse_int64("", &v));
}

static void test_files(void) {
    char dir[] = "/tmp/microvms-store-XXXXXX";
    if (!mkdtemp(dir)) { CHECK(0); return; }
    char path[64];
    snprintf(path, sizeof path, "%s/bookmarks.json", dir);
    store s;
    store_init(&s);
    CHECK(store_load(&s, path) == STORE_OK && s.count == 0);   /* missing file = empty */
    store_create(&s, "0000000000000001", 1, T, "x", NULL, T, NULL);
    CHECK(store_save(&s, path) == STORE_OK);
    store back;
    store_init(&back);
    CHECK(store_load(&back, path) == STORE_OK && back.count == 1);
    char tmp[80];
    snprintf(tmp, sizeof tmp, "%s.tmp", path);
    CHECK(access(tmp, F_OK) != 0);
    FILE *f = fopen(path, "w");
    fputs("{broken", f);
    fclose(f);
    CHECK(store_load(&back, path) == STORE_ERR_CORRUPT && back.count == 1);
    unlink(path);
    rmdir(dir);
    store_free(&s);
    store_free(&back);
}

int main(void) {
    test_create_sorted_and_json();
    test_validation();
    test_update_delete_prune();
    test_limit();
    test_parse_rejects();
    test_form();
    test_files();
    if (failures) { fprintf(stderr, "%d check(s) failed\n", failures); return 1; }
    puts("store tests passed");
    return 0;
}
