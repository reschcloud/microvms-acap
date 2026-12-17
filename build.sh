#!/bin/sh
# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
#
# Builds the .eap packages for armv7hf and aarch64 with the official ACAP
# Native SDK container (see Dockerfile). Results: build/Micro_VMS_<version>_<arch>.eap,
# the packaged app trees in build/<arch>/.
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
    EAP=$(find "build/$ARCH" -maxdepth 1 -name "*_$ARCH.eap" | head -1)
    [ -n "$EAP" ] || { echo "No .eap built for $ARCH." >&2; exit 1; }
    cp "$EAP" build/
done
ls -1 build/*.eap
