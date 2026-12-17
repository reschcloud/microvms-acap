#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
#
# Turns app/manifest.json (schema 2.x, AXIS OS 12.10+) into the schema 1.7.0
# manifest of the _os11 package for AXIS OS 11.11-12.9 (ADR 0036). Schema 1
# knows no vendorId or compatibleOsVersions, allows no "@" in the vendor and
# gates installation by embeddedSdkVersion instead.
#   manifest-os11.py MANIFEST   (rewrites the file in place)
import json
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as f:
    manifest = json.load(f)
manifest["schemaVersion"] = "1.7.0"
setup = manifest["acapPackageConf"]["setup"]
setup.pop("vendorId", None)
setup.pop("compatibleOsVersions", None)
setup["vendor"] = "reschcloud"
setup["embeddedSdkVersion"] = "3.0"
with open(path, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=4)
    f.write("\n")
