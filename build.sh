#!/bin/sh
# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
#
# Builds the .eap packages with the official ACAP Native SDK containers (see
# Dockerfile, ADR 0036). Results per architecture in build/:
#   Micro_VMS_<version>_<arch>.eap       AXIS OS 12.10 and newer (incl. 13)
#   Micro_VMS_<version>_<arch>_os11.eap  AXIS OS 11.11–12.9
# and the packaged app trees in build/<arch>/.
set -e
cd "$(dirname "$0")"
rm -rf build
mkdir -p build
for ARCH in armv7hf aarch64; do
    TAG="microvms-acap-build-$ARCH"
    docker build --build-arg "ARCH=$ARCH" --tag "$TAG" .
    CID=$(docker create "$TAG")
    docker cp "$CID":/opt/app "build/$ARCH"
    docker rm "$CID" >/dev/null
    for SUFFIX in "" _os11; do
        EAP=$(find "build/$ARCH" -maxdepth 1 -name "*_$ARCH$SUFFIX.eap" | head -1)
        [ -n "$EAP" ] || { echo "No $ARCH$SUFFIX .eap built." >&2; exit 1; }
        cp "$EAP" build/
    done
done
ls -1 build/*.eap
