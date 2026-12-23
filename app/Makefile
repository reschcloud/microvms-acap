# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
#
# Called by acap-build in the ACAP Native SDK container (see Dockerfile). The
# camera service is the app's main process (ADR 0032); its store logic is
# tested on the host with `make -C tests/service`.
PROG = microvms
SRCS = service/main.c service/store.c service/sources.c service/ntp.c service/discover.c service/proxy.c
CFLAGS += -std=gnu11 -Wall -Wextra -Werror -O2
LDLIBS += -lfcgi -lcurl -lpthread

all: $(PROG)

$(PROG): $(SRCS) service/store.h service/sources.h service/ntp.h service/discover.h service/proxy.h
	$(CC) $(CFLAGS) $(LDFLAGS) -o $@ $(SRCS) $(LDLIBS)

clean:
	rm -f $(PROG)

.PHONY: all clean
