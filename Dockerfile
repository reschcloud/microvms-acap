# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
#
# Two packages per architecture from one binary (ADR 0036):
#   _os11 – compiled and packaged with ACAP Native SDK 1.15 (AXIS OS 11.11 LTS),
#           manifest schema 1.7.0, for AXIS OS 11.11–12.9;
#   main  – the same binary packaged with SDK 12.11 and manifest schema 2.2.0
#           (app/manifest.json), for AXIS OS 12.10 and newer including 13.
# The images stay literal so Dependabot sees them; .github/dependabot.yml keeps
# them on their lines, because a newer SDK raises the AXIS OS floor.
#   docker build --build-arg ARCH=armv7hf .
ARG ARCH=aarch64

FROM axisecp/acap-native-sdk:1.15-armv7hf-ubuntu22.04 AS sdk1-armv7hf
FROM axisecp/acap-native-sdk:1.15-aarch64-ubuntu22.04 AS sdk1-aarch64
FROM axisecp/acap-native-sdk:12.11.1-armv7hf-ubuntu24.04 AS sdk12-armv7hf
FROM axisecp/acap-native-sdk:12.11.1-aarch64-ubuntu24.04 AS sdk12-aarch64

# ---- Compile with the oldest SDK and build the _os11 package -------------------
# hadolint ignore=DL3006
FROM sdk1-${ARCH} AS os11
COPY ./app /opt/app/
COPY ./packaging/manifest-os11.py /opt/manifest-os11.py
WORKDIR /opt/app

# ACAP serves static files with long-lived cache headers, so after an app update
# the browser may reuse style.css/app.js from the previous install. Appending the
# manifest version to every local css/js URL makes an update a new cache entry.
RUN set -e; v=$(sed -n 's/.*"version": "\([0-9.]*\)".*/\1/p' manifest.json | head -1); \
    sed -E -i "s#(href=\"|src=\")([a-z0-9./_-]*\.(css|js))\"#\1\2?v=$v\"#g" html/index.html; \
    grep -q "style.css?v=$v" html/index.html

RUN set -e; cp manifest.json /opt/manifest-v2.json; python3 /opt/manifest-os11.py manifest.json; \
    chmod +x microvms-stats; . /opt/axis/acapsdk/environment-setup*; acap-build ./ -a microvms-stats; \
    mkdir /opt/out; for f in *.eap; do mv "$f" "/opt/out/${f%.eap}_os11.eap"; done

# ---- Package the same binary with manifest schema 2 ----------------------------
# hadolint ignore=DL3006
FROM sdk12-${ARCH}
COPY --from=os11 /opt/out /opt/out
COPY --from=os11 /opt/app/html /opt/app/html
COPY --from=os11 /opt/app/microvms /opt/app/microvms-stats /opt/app/LICENSE /opt/app/
COPY --from=os11 /opt/manifest-v2.json /opt/app/manifest.json
WORKDIR /opt/app
# The binary is already built (above); acap-build only packages it. Its warning
# about min 12.10 being below the SDK's own floor is expected.
RUN set -e; printf 'all:\n\t@true\n' > Makefile; \
    . /opt/axis/acapsdk/environment-setup*; acap-build ./ -a microvms-stats; \
    mv /opt/out/*.eap ./
