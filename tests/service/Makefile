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

test: test_store test_sources test_ntp
	./test_store
	./test_sources
	./test_ntp

test_store: $(SRC) ../../app/service/store.h
	$(CC) $(CFLAGS) -o $@ $(SRC)

test_sources: $(SRC_SOURCES) ../../app/service/sources.h ../../app/service/store.h
	$(CC) $(CFLAGS) -o $@ $(SRC_SOURCES) ../../app/service/store.c

test_ntp: $(SRC_NTP) ../../app/service/ntp.h
	$(CC) $(CFLAGS) -o $@ $(SRC_NTP)

clean:
	rm -f test_store test_sources test_ntp

.PHONY: test clean
