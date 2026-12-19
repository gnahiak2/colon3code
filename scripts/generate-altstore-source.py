"""Write the AltStore/SideStore source feed for a fork release from its unsigned IPA.

Usage: generate-altstore-source.py <ipa> <version> <output>
"""

import json
import os
import plistlib
import re
import sys
import zipfile
from datetime import datetime, timezone

REPO = "gnahiak2/colon3code"
BUNDLE_ID = "cc.southbag.colon3code"
ICON = f"https://raw.githubusercontent.com/{REPO}/main/assets/prod/black-ios-1024.png"

ipa, version, output = sys.argv[1:]

with zipfile.ZipFile(ipa) as archive:
    [plist] = [n for n in archive.namelist() if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", n)]
    info = plistlib.loads(archive.read(plist))

for key, expected in {"CFBundleIdentifier": BUNDLE_ID, "CFBundleShortVersionString": version}.items():
    if info[key] != expected:
        sys.exit(f"{key} is '{info[key]}', expected '{expected}'")

source = {
    "name": ":3 Code",
    "identifier": f"{BUNDLE_ID}.source",
    "iconURL": ICON,
    "apps": [
        {
            "name": ":3 Code",
            "bundleIdentifier": BUNDLE_ID,
            "developerName": "gnahiak2",
            "subtitle": "Remote control for your coding agents",
            "localizedDescription": "Connect to your :3 Code server and control coding agents from your iPhone or iPad.",
            "iconURL": ICON,
            "versions": [
                {
                    "version": version,
                    "buildVersion": info["CFBundleVersion"],
                    "date": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "downloadURL": f"https://github.com/{REPO}/releases/download/t3-code-release-{version}/{os.path.basename(ipa)}",
                    "size": os.path.getsize(ipa),
                    "minOSVersion": info["MinimumOSVersion"],
                }
            ],
            # AltStore compares these with the app. The unsigned build carries no entitlements.
            "appPermissions": {
                "entitlements": [],
                "privacy": {k: v for k, v in sorted(info.items()) if re.fullmatch(r"NS\w+UsageDescription", k)},
            },
        }
    ],
}

with open(output, "w", encoding="utf-8") as file:
    json.dump(source, file, indent=2, ensure_ascii=False)
    file.write("\n")
