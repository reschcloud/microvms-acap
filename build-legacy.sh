#!/bin/sh
# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
#
# Baut die Legacy-Pakete für ACAP 3 / AXIS OS 9.70+ und experimentell für
# ältere ACAP-2-Firmwaren mit dem ACAP-SDK-3.1-Container. Der Anwendungscode
# bleibt derselbe; nur Paketierung und Kompatibilitätsmetadaten unterscheiden
# sich.
set -e
cd "$(dirname "$0")"

VERSION=$(sed -n 's/.*"version": "\([0-9.]*\)".*/\1/p' app/manifest.json | head -1)
VERSION_FILE=$(echo "$VERSION" | tr . _)
[ -n "$VERSION_FILE" ] || { echo "Version in app/manifest.json nicht gefunden." >&2; exit 1; }
mkdir -p build

for VARIANT in "9:3.0" "8exp:2.12"; do
    LABEL=${VARIANT%%:*}
    REQ=${VARIANT#*:}
    for ARCH in armv7hf aarch64; do
        IMAGE="axisecp/acap-sdk:3.1-$ARCH"
        TAG="microvms-legacy-${LABEL}-${ARCH}"
        OUT="build/Micro_VMS_${VERSION_FILE}_${ARCH}_os${LABEL}.eap"

        echo "Baue Legacy-Paket os$LABEL für $ARCH (REQEMBDEVVERSION=$REQ) ..."
        docker build \
            --build-arg "SDK_IMAGE=$IMAGE" \
            --build-arg "ARCH=$ARCH" \
            --build-arg "REQEMBDEVVERSION=$REQ" \
            -f Dockerfile.legacy \
            -t "$TAG" \
            .

        TMP=$(mktemp -d)
        CID=$(docker create "$TAG")
        docker cp "$CID":/opt/app/. "$TMP"
        docker rm "$CID" >/dev/null
        EAP=$(find "$TMP" -maxdepth 1 -name '*.eap' | head -1)
        [ -n "$EAP" ] || { echo "Kein Legacy-EAP für $LABEL/$ARCH gebaut." >&2; rm -rf "$TMP"; exit 1; }
        cp "$EAP" "$OUT"
        rm -rf "$TMP"
        docker rmi "$TAG" >/dev/null 2>&1 || true
        echo "$OUT"
    done
done
