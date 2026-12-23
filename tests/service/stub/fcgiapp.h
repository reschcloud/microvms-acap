/*
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Just enough of libfcgi to compile and call the camera service on the host.
 */
#ifndef FCGIAPP_STUB_H
#define FCGIAPP_STUB_H

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { char *buf; size_t len; } FCGX_Stream;
typedef struct { FCGX_Stream *in, *out, *err; char **envp; } FCGX_Request;

static inline int FCGX_PutStr(const char *s, int n, FCGX_Stream *o) {
    o->buf = realloc(o->buf, o->len + (size_t)n + 1);
    memcpy(o->buf + o->len, s, (size_t)n);
    o->len += (size_t)n;
    o->buf[o->len] = '\0';
    return n;
}
__attribute__((format(printf, 2, 3)))
static inline int FCGX_FPrintF(FCGX_Stream *o, const char *f, ...) {
    char *p;
    va_list a;
    va_start(a, f);
    int n = vasprintf(&p, f, a);
    va_end(a);
    if (n < 0) return -1;
    FCGX_PutStr(p, n, o);
    free(p);
    return n;
}
static inline int FCGX_GetStr(char *b, int n, FCGX_Stream *i) {
    if ((size_t)n > i->len) n = (int)i->len;
    memcpy(b, i->buf, (size_t)n);
    return n;
}
static inline char *FCGX_GetParam(const char *k, char **e) {
    size_t n = strlen(k);
    for (; *e; e++) if (!strncmp(*e, k, n) && (*e)[n] == '=') return *e + n + 1;
    return NULL;
}
static inline void FCGX_ShutdownPending(void) {}
static inline int FCGX_Init(void) { return 0; }
static inline int FCGX_OpenSocket(const char *p, int b) { (void)p; (void)b; return -1; }
static inline int FCGX_InitRequest(FCGX_Request *r, int a, int b) { (void)r; (void)a; (void)b; return 0; }
static inline int FCGX_Accept_r(FCGX_Request *r) { (void)r; return -1; }
static inline void FCGX_Finish_r(FCGX_Request *r) { (void)r; }

#endif
