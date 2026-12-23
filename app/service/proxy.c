/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 */
#define _POSIX_C_SOURCE 200809L
#include "proxy.h"

#include <ctype.h>
#include <string.h>
#include <strings.h>

#define URL_LIMIT 2000
#define TYPE_JSON "application/json; charset=utf-8"
#define TYPE_TEXT "text/plain; charset=utf-8"
#define TYPE_XML "text/xml; charset=utf-8"

enum role { ROLE_VIEWER, ROLE_PTZ, ROLE_OPERATOR, ROLE_ADMIN };

typedef struct {
    const char *path;
    const char *keys;           /* allowed query keys, comma separated */
    enum role role;
    int post;
    int stream;
    const char *body;           /* fixed request body of a JSON API */
    const char *body_type;
    const char *response_type;
} endpoint;

/* JSON APIs mix reads and writes behind one path, so the client's body is never
 * forwarded: the only allowed call is written here. */
static const endpoint endpoints[] = {
    { "/axis-cgi/param.cgi", "action,group", ROLE_VIEWER, 0, 0, NULL, NULL, TYPE_TEXT },
    { "/axis-cgi/basicdeviceinfo.cgi", "", ROLE_VIEWER, 1, 0,
      "{\"apiVersion\":\"1.0\",\"method\":\"getAllUnrestrictedProperties\"}", "application/json", TYPE_JSON },
    { "/axis-cgi/time.cgi", "", ROLE_VIEWER, 1, 0,
      "{\"apiVersion\":\"1.0\",\"method\":\"getDateTimeInfo\"}", "application/json", TYPE_JSON },
    { "/axis-cgi/network_settings.cgi", "", ROLE_VIEWER, 1, 0,
      "{\"apiVersion\":\"1.0\",\"method\":\"getNetworkInfo\"}", "application/json", TYPE_JSON },
    { "/axis-cgi/streamprofile.cgi", "", ROLE_VIEWER, 1, 0,
      "{\"apiVersion\":\"1.0\",\"method\":\"list\",\"params\":{\"streamProfileName\":[]}}", "application/json", TYPE_JSON },
    { "/axis-cgi/record/list.cgi",
      "listentity,recordingid,starttime,stoptime,sortorder,maxnumberofresults,startatresultnumber",
      ROLE_VIEWER, 0, 0, NULL, NULL, TYPE_XML },
    { "/axis-cgi/disks/list.cgi", "diskid", ROLE_VIEWER, 0, 0, NULL, NULL, TYPE_XML },
    { "/axis-cgi/jpg/image.cgi", "camera,resolution", ROLE_VIEWER, 0, 1, NULL, NULL, "image/jpeg" },
    { "/axis-cgi/record/export/exportrecording.cgi",
      "schemaversion,recordingid,diskid,exportformat,starttime,stoptime,filename",
      ROLE_VIEWER, 0, 1, NULL, NULL, "video/x-matroska" },
    { "/axis-cgi/com/ptz.cgi",
      "camera,continuouspantiltmove,continuouszoommove,center,areazoom,move,gotoserverpresetname,"
      "imagewidth,imageheight,pan,tilt,zoom", ROLE_PTZ, 0, 0, NULL, NULL, TYPE_TEXT },
    { "/axis-cgi/virtualinput/activate.cgi", "schemaversion,port", ROLE_OPERATOR, 0, 0, NULL, NULL, TYPE_XML },
    { "/axis-cgi/virtualinput/deactivate.cgi", "schemaversion,port", ROLE_OPERATOR, 0, 0, NULL, NULL, TYPE_XML },
    { "/vapix/services", "", ROLE_ADMIN, 1, 0, NULL, "application/soap+xml; charset=utf-8", TYPE_XML },
};

/* The part of ptz.cgi that only asks: a separate entry with a separate role. */
static const endpoint ptz_query = {
    "/axis-cgi/com/ptz.cgi", "camera,query,info", ROLE_VIEWER, 0, 0, NULL, NULL, TYPE_TEXT
};

int group_has(const char *groups, const char *name) {
    if (!groups || !name) return 0;
    size_t n = strlen(name);
    const char *p = groups;
    while (*p) {
        while (*p && !isalnum((unsigned char)*p) && *p != '_') p++;
        const char *start = p;
        while (*p && (isalnum((unsigned char)*p) || *p == '_')) p++;
        if ((size_t)(p - start) == n && n && !strncasecmp(start, name, n)) return 1;
    }
    return 0;
}

static int list_has(const char *list, const char *key, size_t len) {
    while (*list) {
        size_t n = strcspn(list, ",");
        if (n == len && !strncmp(list, key, len)) return 1;
        list += n;
        if (*list == ',') list++;
    }
    return 0;
}

/* Value of a query key; a key may appear only once (checked by query_ok). */
static const char *query_value(const char *query, const char *key, size_t *len) {
    size_t klen = strlen(key);
    for (const char *p = query; *p;) {
        size_t n = strcspn(p, "&");
        if (n > klen && !strncmp(p, key, klen) && p[klen] == '=') {
            *len = n - klen - 1;
            return p + klen + 1;
        }
        p += n;
        if (*p == '&') p++;
    }
    *len = 0;
    return NULL;
}

static int value_is(const char *query, const char *key, const char *want) {
    size_t len;
    const char *v = query_value(query, key, &len);
    return v && len == strlen(want) && !strncmp(v, want, len);
}

/* Only known keys, each at most once: a camera and this check could otherwise
 * read a different one of two "action" values. */
static int query_ok(const char *query, const char *keys) {
    for (const char *p = query; *p;) {
        size_t n = strcspn(p, "&");
        size_t klen = strcspn(p, "=&");
        if (!klen || klen >= n || !list_has(keys, p, klen)) return 0;
        for (const char *q = query; q < p;) {
            size_t qn = strcspn(q, "&");
            if (strcspn(q, "=&") == klen && !strncmp(q, p, klen)) return 0;
            q += qn + 1;
        }
        p += n;
        if (*p == '&') { p++; if (!*p) return 0; }
    }
    return 1;
}

/* Parameter groups the UI reads: image and device properties, nothing else. */
static int param_group_ok(const char *query) {
    size_t len;
    const char *v = query_value(query, "group", &len);
    if (!v) return 0;
    if (len > 5 && !strncmp(v, "root.", 5)) { v += 5; len -= 5; }
    for (size_t i = 0; i < len; i++)
        if (!isalnum((unsigned char)v[i]) && v[i] != '.' && v[i] != '_') return 0;
    size_t top = 0;
    while (top < len && v[top] != '.') top++;
    return (top == 5 && !strncmp(v, "Image", 5)) || (top == 10 && !strncmp(v, "Properties", 10));
}

static int url_chars_ok(const char *url, size_t path_len) {
    if (strlen(url) > URL_LIMIT) return 0;
    for (const unsigned char *p = (const unsigned char *)url; *p; p++)
        if (*p <= 0x20 || *p >= 0x7f || *p == '\\' || *p == '#') return 0;
    /* An encoded path could name another file after normalization. */
    return !memchr(url, '%', path_len);
}

int proxy_check(const char *method, const char *url, const char *groups,
                proxy_rule *out, const char **error) {
    memset(out, 0, sizeof *out);
    *error = "invalid";
    if (!method || !url) return 0;
    size_t path_len = strcspn(url, "?");
    if (!url_chars_ok(url, path_len)) return 0;
    const char *query = url[path_len] == '?' ? url + path_len + 1 : "";

    const endpoint *e = NULL;
    for (size_t i = 0; i < sizeof endpoints / sizeof endpoints[0]; i++)
        if (strlen(endpoints[i].path) == path_len && !strncmp(endpoints[i].path, url, path_len)) e = &endpoints[i];
    if (!e) return 0;
    if (!strcmp(e->path, ptz_query.path) && query_ok(query, ptz_query.keys)) {
        size_t len;
        if (value_is(query, "info", "1") || query_value(query, "query", &len)) e = &ptz_query;
    }

    if (strcmp(method, e->post ? "POST" : "GET")) { *error = "method"; return 0; }
    if (!query_ok(query, e->keys)) return 0;
    if (!strcmp(e->path, "/axis-cgi/param.cgi")
        && (!value_is(query, "action", "list") || !param_group_ok(query))) { *error = "rights"; return 0; }

    int admin = group_has(groups, "admin");
    int operator_ = admin || group_has(groups, "operator");
    int allowed = e->role == ROLE_VIEWER || (e->role == ROLE_ADMIN && admin)
        || (e->role == ROLE_OPERATOR && operator_)
        || (e->role == ROLE_PTZ && (operator_ || group_has(groups, "ptz")));
    if (!allowed) { *error = "rights"; return 0; }

    out->is_write = e->role != ROLE_VIEWER;
    out->stream = e->stream;
    out->body = e->body;
    out->body_type = e->body_type;
    out->response_type = e->response_type;
    *error = NULL;
    return 1;
}

static int contains_ci(const char *text, const char *word) {
    size_t n = strlen(word);
    for (; *text; text++) if (!strncasecmp(text, word, n)) return 1;
    return 0;
}

int proxy_file_type_ok(const char *type) {
    return type && *type && !contains_ci(type, "xml") && !contains_ci(type, "html")
        && !contains_ci(type, "json") && !contains_ci(type, "text/");
}
