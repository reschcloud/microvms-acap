/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 */
#include "../../app/service/proxy.h"

#include <stdio.h>
#include <string.h>

static int failures;
#define CHECK(cond) do { if (!(cond)) { fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #cond); failures++; } } while (0)

static proxy_rule rule;
static const char *err;
static int get(const char *url, const char *groups) { return proxy_check("GET", url, groups, &rule, &err); }
static int post(const char *url, const char *groups) { return proxy_check("POST", url, groups, &rule, &err); }

/* Every call the browser makes for an external source. */
static void test_used_calls(void) {
    CHECK(get("/axis-cgi/param.cgi?action=list&group=Properties.Image.NbrOfViews", "viewer") && !rule.is_write);
    CHECK(get("/axis-cgi/param.cgi?action=list&group=Image", "viewer"));
    CHECK(get("/axis-cgi/param.cgi?action=list&group=root.Image.I0", "viewer"));
    CHECK(get("/axis-cgi/record/list.cgi?listentity=source", "viewer"));
    CHECK(get("/axis-cgi/record/list.cgi?starttime=2026-12-18T10%3A00%3A00Z&sortorder=ascending&maxnumberofresults=5000"
              "&stoptime=2026-12-18T11%3A00%3A00Z&startatresultnumber=5000", "viewer"));
    CHECK(get("/axis-cgi/record/list.cgi?recordingid=all&sortorder=ascending&maxnumberofresults=100", "viewer"));
    CHECK(get("/axis-cgi/disks/list.cgi?diskid=all", "viewer"));
    CHECK(get("/axis-cgi/jpg/image.cgi?camera=1&resolution=640x360", "viewer") && rule.stream
          && !strcmp(rule.response_type, "image/jpeg"));
    CHECK(get("/axis-cgi/record/export/exportrecording.cgi?schemaversion=1&recordingid=2026_A&diskid=SD_DISK"
              "&exportformat=matroska&starttime=2026-12-18T10%3A00%3A00Z&stoptime=2026-12-18T10%3A01%3A00Z&filename=a_b",
              "viewer") && rule.stream && !rule.is_write);
    CHECK(post("/axis-cgi/streamprofile.cgi", "viewer") && strstr(rule.body, "\"method\":\"list\""));
    CHECK(get("/axis-cgi/com/ptz.cgi?camera=1&info=1", "viewer") && !rule.is_write);
    CHECK(get("/axis-cgi/com/ptz.cgi?camera=1&query=presetposall", "viewer") && !rule.is_write);
    CHECK(get("/axis-cgi/com/ptz.cgi?camera=1&continuouspantiltmove=10%2C-5", "ptz") && rule.is_write);
    CHECK(get("/axis-cgi/com/ptz.cgi?camera=1&areazoom=1%2C2%2C200&imagewidth=640&imageheight=360", "viewer operator"));
    CHECK(get("/axis-cgi/com/ptz.cgi?camera=1&gotoserverpresetname=T%C3%BCr+1", "ptz"));
    CHECK(get("/axis-cgi/com/ptz.cgi?camera=1&move=home", "admin"));
    CHECK(get("/axis-cgi/virtualinput/activate.cgi?schemaversion=1&port=32", "operator") && rule.is_write);
    CHECK(get("/axis-cgi/virtualinput/deactivate.cgi?schemaversion=1&port=32", "operator"));
    CHECK(post("/vapix/services", "admin operator viewer") && rule.is_write && !rule.body
          && !strncmp(rule.body_type, "application/soap+xml", 20));
}

static void test_other_paths(void) {
    CHECK(!get("/axis-cgi/pwdgrp.cgi?action=get", "admin"));
    CHECK(!get("/axis-cgi/usergroup.cgi", "viewer"));
    CHECK(!get("/axis-cgi/disks/list.cgi/../../pwdgrp.cgi?action=get", "admin"));
    CHECK(!get("/axis-cgi/disks/list.cgi/%2e%2e/%2e%2e/pwdgrp.cgi?action=get", "admin"));
    CHECK(!get("/axis-cgi/disks/list.cgi/%252e%252e/pwdgrp.cgi", "admin"));
    CHECK(!get("/axis-cgi/%64isks/list.cgi?diskid=all", "viewer"));
    CHECK(!get("/axis-cgi/param.cgix?action=list&group=Image", "viewer"));
    CHECK(!get("/axis-cgi/jpg/image.cgi.old", "viewer"));
    CHECK(!get("//axis-cgi/disks/list.cgi", "viewer"));
    CHECK(!get("@evil/axis-cgi/disks/list.cgi", "viewer"));
    CHECK(!get("", "viewer"));
    CHECK(!post("/vapix/services/", "admin"));
    CHECK(!get("/axis-cgi/disks/list.cgi#x", "viewer"));
    CHECK(!get("/axis-cgi/disks/list.cgi?diskid=a b", "viewer"));
    CHECK(!get("/axis-cgi/disks/list.cgi?diskid=a\r\nX: y", "viewer"));
}

static void test_queries(void) {
    CHECK(!get("/axis-cgi/param.cgi?action=update&group=Image", "admin"));
    CHECK(!get("/axis-cgi/param.cgi?action=remove&group=Image.I0&action=list", "viewer"));
    CHECK(!get("/axis-cgi/param.cgi?action=list&action=remove&group=Image.I0", "viewer"));
    CHECK(!get("/axis-cgi/param.cgi?action=list&group=Network", "viewer"));
    CHECK(!get("/axis-cgi/param.cgi?action=list&group=ImageX", "viewer"));
    CHECK(!get("/axis-cgi/param.cgi?action=list&group=Image,Network", "viewer"));
    CHECK(!get("/axis-cgi/param.cgi?action=list", "viewer"));
    CHECK(!get("/axis-cgi/param.cgi?action=list&group=Image&", "viewer"));
    CHECK(!get("/axis-cgi/param.cgi?action=list&group=Image&&", "viewer"));
    CHECK(!get("/axis-cgi/param.cgi?%61ction=update&action=list&group=Image", "viewer"));
    CHECK(!get("/axis-cgi/record/export/exportrecording.cgi?recordingid=a&action=delete", "admin"));
    CHECK(!get("/axis-cgi/com/ptz.cgi?camera=1&setserverpresetname=x", "admin"));
    CHECK(!get("/axis-cgi/com/ptz.cgi?query=position&move=home", "viewer"));
    CHECK(!get("/axis-cgi/com/ptz.cgi?camera=1&move=home&move=stop", "ptz"));
}

static void test_roles(void) {
    CHECK(!get("/axis-cgi/com/ptz.cgi?camera=1&move=home", "viewer") && !strcmp(err, "rights"));
    CHECK(!get("/axis-cgi/com/ptz.cgi?camera=1&move=home", NULL));
    CHECK(!get("/axis-cgi/virtualinput/activate.cgi?schemaversion=1&port=32", "viewer ptz") && !strcmp(err, "rights"));
    CHECK(!post("/vapix/services", "operator viewer") && !strcmp(err, "rights"));
    CHECK(!get("/vapix/services", "admin") && !strcmp(err, "method"));
    CHECK(!post("/axis-cgi/param.cgi?action=list&group=Image", "admin") && !strcmp(err, "method"));
    CHECK(!get("/axis-cgi/time.cgi", "admin") && !strcmp(err, "method"));
    CHECK(!proxy_check("DELETE", "/axis-cgi/disks/list.cgi", "admin", &rule, &err));
    CHECK(group_has("viewer,operator", "operator") && !group_has("operators", "operator") && !group_has("", "admin"));
}

/* A client's body never reaches a JSON API, so it cannot smuggle a second method. */
static void test_fixed_bodies(void) {
    static const char *const paths[] = { "/axis-cgi/basicdeviceinfo.cgi", "/axis-cgi/time.cgi",
        "/axis-cgi/network_settings.cgi", "/axis-cgi/streamprofile.cgi" };
    for (size_t i = 0; i < sizeof paths / sizeof paths[0]; i++) {
        CHECK(post(paths[i], "viewer") && rule.body && !rule.is_write);
        CHECK(rule.body && !strstr(rule.body, "\"set"));
    }
}

static void test_file_types(void) {
    CHECK(proxy_file_type_ok("video/x-matroska") && proxy_file_type_ok("image/jpeg")
          && proxy_file_type_ok("application/octet-stream"));
    CHECK(!proxy_file_type_ok("text/html") && !proxy_file_type_ok("application/XML; charset=utf-8")
          && !proxy_file_type_ok("") && !proxy_file_type_ok(NULL));
}

int main(void) {
    test_used_calls();
    test_other_paths();
    test_queries();
    test_roles();
    test_fixed_bodies();
    test_file_types();
    if (failures) { fprintf(stderr, "%d check(s) failed\n", failures); return 1; }
    puts("proxy tests passed");
    return 0;
}
