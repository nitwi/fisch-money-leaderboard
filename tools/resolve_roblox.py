#!/usr/bin/env python3
"""Resolve new, personally photo-reviewed Roblox usernames before publishing.

Only the Roblox Users API's exact requestedUsername -> numeric id response can
add an identity; never use display names, fuzzy matches or search suggestions.
Already verified IDs/headshots are immutable. A failed lookup is not evidence
that an account does not exist: keep it unlinked and print an Actions warning.
"""
import csv
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REVIEWED = (ROOT / "data/reviewed.csv", ROOT / "data/photo_verified.csv")
OUTPUT = ROOT / "data/roblox.json"
USERS_URL = "https://users.roblox.com/v1/usernames/users"
THUMBS_URL = "https://thumbnails.roblox.com/v1/users/avatar-headshot"
USERNAME = re.compile(r"[A-Za-z0-9_]{3,20}\\Z")


def chunks(items, size=50):
    for start in range(0, len(items), size):
        yield items[start:start + size]


def reviewed_names(paths=REVIEWED):
    """All exact names from the audit, including historical aliases."""
    names = {}
    for path in paths:
        if not path.exists():
            continue
        with path.open(encoding="utf-8-sig", newline="") as stream:
            for row in csv.DictReader(stream):
                name = row["username_raw"].strip().lstrip("@")
                if USERNAME.fullmatch(name):
                    names.setdefault(name.casefold(), name)
    return names


def request(url, body=None):
    payload = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        url, data=payload,
        headers={"Content-Type": "application/json", "User-Agent": "FischMoneyLedger/IdentityResolver"},
        method="POST" if payload is not None else "GET",
    )
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=20) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code in (400, 401, 403, 404) or attempt == 2:
                raise
        except (urllib.error.URLError, TimeoutError, OSError):
            if attempt == 2:
                raise
        time.sleep(2 ** attempt)


def exact_matches(response, requested):
    """Trust only an exact requestedUsername + Roblox-provided positive ID."""
    if not isinstance(response, dict) or not isinstance(response.get("data"), list):
        return {}
    wanted = {name.casefold() for name in requested}
    result = {}
    for item in response["data"]:
        if not isinstance(item, dict):
            continue
        name = item.get("requestedUsername")
        current = item.get("name")
        user_id = item.get("id")
        if (not isinstance(name, str) or name.casefold() not in wanted
                or not USERNAME.fullmatch(name)
                or not isinstance(current, str) or not USERNAME.fullmatch(current)
                or type(user_id) is not int or user_id <= 0):
            continue
        # Detect an ambiguous response rather than taking whichever result is last.
        entry = {"id": user_id, "name": current, "headshot": None}
        key = name.casefold()
        if key in result and result[key]["id"] != user_id:
            raise ValueError("Contradictory exact Roblox ID for " + name)
        result[key] = entry
    return result


def completed_headshots(response, requested_ids):
    images = {}
    if not isinstance(response, dict) or not isinstance(response.get("data"), list):
        return images
    for item in response["data"]:
        if not isinstance(item, dict) or type(item.get("targetId")) is not int:
            continue
        url = item.get("imageUrl")
        if (item["targetId"] in requested_ids and item.get("state") == "Completed"
                and isinstance(url, str) and re.fullmatch(
                    r"https://[A-Za-z0-9.-]+\\.(?:rbxcdn\\.com|roblox\\.com)/[^\\s]+", url)):
            images[item["targetId"]] = url
    return images


def resolve(known, names, lookup=request, pause=time.sleep):
    """Return existing + new verified identities and the names still unmatched."""
    identities = {k: dict(value) for k, value in known.items()}
    missing = sorted((n for n in names if not isinstance(identities.get(n), dict)
                      or type(identities[n].get("id")) is not int
                      or identities[n]["id"] <= 0))
    added = {}
    for batch in chunks(missing):
        actual_names = [names[n] for n in batch]
        try:
            data = exact_matches(lookup(USERS_URL, {
                "usernames": actual_names, "excludeBannedUsers": False,
            }), actual_names)
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError, ValueError) as error:
            print("::warning::Exact Roblox username lookup unavailable: " + str(error), file=sys.stderr)
            continue
        for normalized, entry in data.items():
            # Verify and preserve existing identity data; resolution never overwrites it.
            if normalized in batch and normalized not in identities:
                identities[normalized] = entry
                added[normalized] = entry
        if len(missing) > 50:
            pause(.25)
    for batch in chunks(sorted({v["id"] for v in added.values()})):
        url = THUMBS_URL + "?" + urllib.parse.urlencode({
            "userIds": ",".join(map(str, batch)),
            "size": "150x150", "format": "Png", "isCircular": "false",
        })
        try:
            thumbs = completed_headshots(lookup(url), set(batch))
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError, ValueError):
            thumbs = {}
        for entry in added.values():
            if entry["id"] in thumbs:
                entry["headshot"] = thumbs[entry["id"]]
    unresolved = [names[n] for n in missing if n not in added]
    return identities, sorted(added), unresolved


def main():
    names = reviewed_names()
    known = json.loads(OUTPUT.read_text(encoding="utf-8")) if OUTPUT.exists() else {}
    identities, added, unresolved = resolve(known, names)
    if identities != known:
        OUTPUT.write_text(json.dumps(identities, indent=2, ensure_ascii=False) + "\\n", encoding="utf-8")
    print(f"Roblox profile resolution: {len(added)} newly verified, {len(unresolved)} unresolved of {len(names)} exact usernames.")
    for name in added:
        item = identities[name]
        print(f"  LINKED @{name} -> https://www.roblox.com/users/{item['id']}/profile")
    if unresolved:
        print("::warning::Unlinked (no exact ID verified): " + ", ".join(unresolved))


if __name__ == "__main__":
    main()
