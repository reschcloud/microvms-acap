# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
#
# Builds one .eap per architecture with ACAP Native SDK 1.15, the SDK of
# AXIS OS 11.11 LTS: the lowest supported AXIS OS (ADR 0033). Packages built
# with it also install on 12.x. The images stay literal so Dependabot sees them;
# .github/dependabot.yml keeps it from moving past the 1.x SDK line.
#   docker build --build-arg ARCH=armv7hf .
ARG ARCH=aarch64

FROM axisecp/acap-native-sdk:1.15-armv7hf-ubuntu22.04 AS sdk-armv7hf
FROM axisecp/acap-native-sdk:1.15-aarch64-ubuntu22.04 AS sdk-aarch64

# hadolint ignore=DL3006
FROM sdk-${ARCH}

COPY ./app /opt/app/
WORKDIR /opt/app

# ACAP serves static files with long-lived cache headers, so after an app update
# the browser may reuse style.css/app.js from the previous install. Appending the
# manifest version to every local css/js URL makes an update a new cache entry.
RUN set -e; v=$(sed -n 's/.*"version": "\([0-9.]*\)".*/\1/p' manifest.json | head -1); \
    sed -E -i "s#(href=\"|src=\")([a-z0-9./_-]*\.(css|js))\"#\1\2?v=$v\"#g" html/index.html; \
    grep -q "style.css?v=$v" html/index.html

RUN chmod +x microvms-stats && . /opt/axis/acapsdk/environment-setup* && acap-build ./ -a microvms-stats
