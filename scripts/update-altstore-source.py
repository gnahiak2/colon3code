#!/usr/bin/env python3
"""Update the AltStore/SideStore source feed with a newly built iOS IPA.

Usage: update-altstore-source.py <ipa> <release-tag> <feed.json> <output>

The new version goes first and earlier versions from <feed.json> are kept. A
missing or empty <feed.json> starts a fresh feed.
"""

import json
import os
import plistlib
import re
import sys
import zipfile
from datetime import datetime, timezone

REPO = "gnahiak2/colon3code"
BUNDLE_ID = "com.gnahiak2.colon3code"
ICON_URL = f"https://raw.githubusercontent.com/{REPO}/main/assets/prod/black-ios-1024.png"
SOURCE_URL = f"https://raw.githubusercontent.com/{REPO}/altstore/source.json"
DESCRIPTION = "Connect to your :3 Code server and control coding agents from your iPhone or iPad."
TINT = "#000000"


def fatal(message: str) -> None:
    sys.exit(f"update-altstore-source.py: {message}")


if len(sys.argv) != 5:
    fatal("usage: update-altstore-source.py <ipa> <release-tag> <feed.json> <output>")

ipa, tag, feed_path, output = sys.argv[1:]

with zipfile.ZipFile(ipa) as archive:
    [plist_path] = [
        name
        for name in archive.namelist()
        if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", name)
    ]
    info = plistlib.loads(archive.read(plist_path))

if info.get("CFBundleIdentifier") != BUNDLE_ID:
    fatal(f"IPA bundle identifier is {info.get('CFBundleIdentifier')!r}, expected {BUNDLE_ID!r}")

version = info["CFBundleShortVersionString"]

previous_versions = []
if os.path.exists(feed_path) and os.path.getsize(feed_path) > 0:
    with open(feed_path, encoding="utf-8") as file:
        previous = json.load(file)
    apps = previous.get("apps") or []
    if apps and apps[0].get("bundleIdentifier") == BUNDLE_ID:
        previous_versions = apps[0].get("versions") or []

entry = {
    "version": version,
    "buildVersion": info["CFBundleVersion"],
    "date": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "downloadURL": f"https://github.com/{REPO}/releases/download/{tag}/colon3code.ipa",
    "size": os.path.getsize(ipa),
    "minOSVersion": info["MinimumOSVersion"],
    "localizedDescription": DESCRIPTION,
}

source = {
    "name": ":3 Code",
    "identifier": f"{BUNDLE_ID}.source",
    "sourceURL": SOURCE_URL,
    "iconURL": ICON_URL,
    "tintColor": TINT,
    "apps": [
        {
            "name": ":3 Code",
            "bundleIdentifier": BUNDLE_ID,
            "developerName": "gnahiak2",
            "localizedDescription": DESCRIPTION,
            "iconURL": ICON_URL,
            "tintColor": TINT,
            "versions": [entry]
            + [item for item in previous_versions if item.get("version") != version],
            # AltStore compares these with the app. The unsigned build carries no entitlements.
            "appPermissions": {
                "entitlements": [],
                "privacy": {
                    key: value
                    for key, value in sorted(info.items())
                    if re.fullmatch(r"NS\w+UsageDescription", key)
                },
            },
        }
    ],
}

with open(output, "w", encoding="utf-8") as file:
    json.dump(source, file, indent=2, ensure_ascii=False)
    file.write("\n")
