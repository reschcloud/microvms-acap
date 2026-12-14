#!/bin/sh
# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
#
# Baut die Legacy-Pakete für ACAP-2-Runtimes (AXIS OS 9.70–11.10) und für die
# ACAP-3-Runtime ab AXIS OS 11.11 mit dem ACAP-SDK-3.1-Container. Der
# Anwendungscode bleibt derselbe; nur Paketierung, Kompatibilitätsmetadaten und
# Dateinamen unterscheiden sich.
set -e
cd "$(dirname "$0")"

VERSION=$(sed -n 's/.*"version": "\([0-9.]*\)".*/\1/p' app/manifest.json | head -1)
VERSION_FILE=$(echo "$VERSION" | tr . _)
[ -n "$VERSION_FILE" ] || { echo "Version in app/manifest.json nicht gefunden." >&2; exit 1; }
mkdir -p build

# Label = lower AXIS OS generation the package targets, requirement = embedded
# development version reported by that generation. AXIS OS 10.12 reports 2.18,
# AXIS OS 11.11 and 12.x report 3.0; lower requirements also install on newer
# firmware. The os8exp file of earlier releases is the same build as os9.
for VARIANT in "9:2.12" "11:3.0"; do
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
        # The install gate is the embedded development version; assert that the
        # packaged value matches the label instead of trusting the build args.
        tar xzOf "$EAP" package.conf | grep -qx "REQEMBDEVVERSION=\"$REQ\"" \
            || { echo "Falsche REQEMBDEVVERSION in $EAP (erwartet $REQ)." >&2; rm -rf "$TMP"; exit 1; }
        cp "$EAP" "$OUT"
        rm -rf "$TMP"
        docker rmi "$TAG" >/dev/null 2>&1 || true
        echo "$OUT"
    done
done
