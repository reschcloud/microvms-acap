# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
#
# Host tests for the camera service's marker store; no ACAP SDK needed.
# Without sanitizer runtimes installed: make SANITIZE=
CC ?= cc
SANITIZE ?= -fsanitize=address,undefined
CFLAGS = -std=c11 -Wall -Wextra -Werror -O1 -g $(SANITIZE)
SRC = ../../app/service/store.c test_store.c
SRC_SOURCES = ../../app/service/sources.c test_sources.c
SRC_NTP = ../../app/service/ntp.c test_ntp.c
SRC_PROXY = ../../app/service/proxy.c test_proxy.c
SRC_DISCOVER = ../../app/service/discover.c test_discover.c

test: test_store test_sources test_ntp test_discover test_proxy
	./test_store
	./test_sources
	./test_ntp
	./test_discover
	./test_proxy

test_store: $(SRC) ../../app/service/store.h
	$(CC) $(CFLAGS) -o $@ $(SRC)

test_sources: $(SRC_SOURCES) ../../app/service/sources.h ../../app/service/store.h
	$(CC) $(CFLAGS) -o $@ $(SRC_SOURCES) ../../app/service/store.c

test_ntp: $(SRC_NTP) ../../app/service/ntp.h
	$(CC) $(CFLAGS) -o $@ $(SRC_NTP)

test_discover: $(SRC_DISCOVER) ../../app/service/discover.h
	$(CC) $(CFLAGS) -o $@ $(SRC_DISCOVER)

test_proxy: $(SRC_PROXY) ../../app/service/proxy.h
	$(CC) $(CFLAGS) -o $@ $(SRC_PROXY)

clean:
	rm -f test_store test_sources test_ntp test_discover test_proxy

.PHONY: test clean
