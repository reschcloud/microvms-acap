/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Access rules of the Hub's VAPIX proxy (ADR 0038, ADR 0042). Plain libc and
 * host-tested: every reachable endpoint is one table entry with its exact path,
 * method, query keys and response type. Anything else is refused.
 */
#ifndef MICROVMS_PROXY_H
#define MICROVMS_PROXY_H

#include <stddef.h>

typedef struct {
    int is_write;               /* changes something on the remote camera */
    int stream;                 /* large file: stream it instead of buffering */
    const char *body;           /* body to send, NULL = the client's body (SOAP only) */
    const char *body_type;      /* request content type, NULL without a body */
    const char *response_type;  /* content type for the browser, never the camera's */
} proxy_rule;

/* Is `name` one of the groups in a space/comma separated list? */
int group_has(const char *groups, const char *name);

/* Checks one logical VAPIX call. Returns 1 and fills `out`, or 0 with a short
 * error code in `error` ("method", "rights", "invalid"). */
int proxy_check(const char *method, const char *url, const char *groups,
                proxy_rule *out, const char **error);

/* An error document (XML, HTML, JSON, text) instead of the expected file? */
int proxy_file_type_ok(const char *content_type);

#endif
