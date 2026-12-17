# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
#
# Host tests for the camera service's marker store; no ACAP SDK needed.
# Without sanitizer runtimes installed: make SANITIZE=
CC ?= cc
SANITIZE ?= -fsanitize=address,undefined
CFLAGS = -std=c11 -Wall -Wextra -Werror -O1 -g $(SANITIZE)
SRC = ../../app/service/store.c test_store.c

test: test_store
	./test_store

test_store: $(SRC) ../../app/service/store.h
	$(CC) $(CFLAGS) -o $@ $(SRC)

clean:
	rm -f test_store

.PHONY: test clean
