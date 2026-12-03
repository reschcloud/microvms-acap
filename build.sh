#!/bin/sh
# Baut das aktuelle .eap-Paket mit dem offiziellen ACAP Native SDK Container
# und danach die Legacy-Pakete; alles landet in ./build/.
set -e
cd "$(dirname "$0")"
docker build --tag microvms-acap-build .
rm -rf build
CID=$(docker create microvms-acap-build)
docker cp "$CID":/opt/app ./build
docker rm "$CID" >/dev/null
./build-legacy.sh
ls -1 build/*.eap
