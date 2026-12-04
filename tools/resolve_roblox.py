#!/usr/bin/env python3
"""Resolve reviewed Roblox identities and refresh their public profile metadata.

Only the Roblox Users API's exact requestedUsername -> numeric id response can
add an identity; never use display names, fuzzy matches or search suggestions.
Verified numeric IDs and historical aliases are immutable. Current usernames,
display names and completed headshots can refresh by that verified ID. A failed
lookup never removes a previously verified identity or a usable profile image.
"""
import argparse
import csv
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REVIEWED = (ROOT / "data/reviewed.csv", ROOT / "data/photo_verified.csv")
OUTPUT = ROOT / "data/roblox.json"
USERS_URL = "https://users.roblox.com/v1/usernames/users"
PROFILES_URL = "https://users.roblox.com/v1/users"
THUMBS_URL = "https://thumbnails.roblox.com/v1/users/avatar-headshot"
USERNAME = re.compile(r"[A-Za-z0-9_]{3,20}\Z")


def valid_id(value):
    return type(value) is int and value > 0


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
        display = item.get("displayName")
        if isinstance(display, str) and 0 < len(display) <= 80:
            entry["display_name"] = display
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
                    r"https://[A-Za-z0-9.-]+\.(?:rbxcdn\.com|roblox\.com)/[^\s]+", url)):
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
            if normalized in batch and not valid_id(identities.get(normalized, {}).get("id")):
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


def profile_matches(response, requested_ids):
    """Accept current public names only for the exact IDs requested from Roblox."""
    result = {}
    if not isinstance(response, dict) or not isinstance(response.get("data"), list):
        return result
    for item in response["data"]:
        if not isinstance(item, dict):
            continue
        user_id, name = item.get("id"), item.get("name")
        if (not valid_id(user_id) or user_id not in requested_ids
                or not isinstance(name, str) or not USERNAME.fullmatch(name)):
            continue
        entry = {"name": name}
        display = item.get("displayName")
        if isinstance(display, str) and 0 < len(display) <= 80:
            entry["display_name"] = display
        if user_id in result and result[user_id] != entry:
            raise ValueError(f"Contradictory Roblox profile for ID {user_id}")
        result[user_id] = entry
    return result


def refresh_profiles(known, lookup=request, pause=time.sleep, now=None):
    """Refresh every verified account, keeping prior values on partial failures.

    The keys in roblox.json are historical identity aliases used by screenshot
    evidence. Update metadata for all aliases of an ID together, and only add a
    new current-name alias if it does not belong to another verified account.
    Profile and headshot timestamps are independent: a successful username
    response must not make a failed thumbnail request appear freshly checked.
    """
    identities = {key: dict(value) for key, value in known.items()}
    ids = sorted({entry["id"] for entry in identities.values() if valid_id(entry.get("id"))})
    checked_at = now or datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    refreshed_profiles, refreshed_headshots, errors = set(), set(), []
    for batch in chunks(ids):
        requested = set(batch)
        try:
            profiles = profile_matches(lookup(PROFILES_URL, {
                "userIds": batch, "excludeBannedUsers": False,
            }), requested)
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError, ValueError) as error:
            errors.append("Roblox profile refresh unavailable: " + str(error))
            profiles = {}
        for entry in identities.values():
            user_id = entry.get("id")
            if valid_id(user_id) and user_id in profiles:
                entry.update(profiles[user_id], profile_refreshed_at=checked_at)
        refreshed_profiles.update(profiles)

        url = THUMBS_URL + "?" + urllib.parse.urlencode({
            "userIds": ",".join(map(str, batch)),
            "size": "150x150", "format": "Png", "isCircular": "false",
        })
        try:
            thumbs = completed_headshots(lookup(url), requested)
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError, ValueError) as error:
            errors.append("Roblox headshot refresh unavailable: " + str(error))
            thumbs = {}
        for entry in identities.values():
            user_id = entry.get("id")
            if valid_id(user_id) and user_id in thumbs:
                entry.update(headshot=thumbs[user_id], headshot_refreshed_at=checked_at)
        refreshed_headshots.update(thumbs)
        if len(ids) > 50:
            pause(.25)

    for entry in list(identities.values()):
        if entry.get("id") not in refreshed_profiles:
            continue
        alias = entry["name"].casefold()
        existing = identities.get(alias)
        if existing is None:
            identities[alias] = dict(entry)
        elif existing.get("id") != entry["id"]:
            message = f"Preserved existing alias @{alias}; refreshed account ID {entry['id']} cannot replace ID {existing.get('id')}"
            if message not in errors:
                errors.append(message)

    summary = {
        "requested": len(ids), "profiles_refreshed": len(refreshed_profiles),
        "headshots_refreshed": len(refreshed_headshots),
        "pending_profiles": sorted(set(ids) - refreshed_profiles),
        "pending_headshots": sorted(set(ids) - refreshed_headshots), "errors": errors,
    }
    return identities, summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--refresh-profiles", action="store_true",
                        help="Refresh current names, display names and headshots for every verified ID")
    args = parser.parse_args()
    names = reviewed_names()
    known = json.loads(OUTPUT.read_text(encoding="utf-8")) if OUTPUT.exists() else {}
    identities, added, unresolved = resolve(known, names)
    if args.refresh_profiles:
        identities, summary = refresh_profiles(identities)
        print("Roblox daily profile refresh: " + json.dumps(summary, sort_keys=True))
        for message in summary["errors"]:
            print("::warning::" + message, file=sys.stderr)
        if summary["pending_profiles"] or summary["pending_headshots"]:
            print("::warning::Some Roblox profiles or headshots could not refresh; preserving their last verified values.", file=sys.stderr)
    if identities != known:
        OUTPUT.write_text(json.dumps(identities, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Roblox profile resolution: {len(added)} newly verified, {len(unresolved)} unresolved of {len(names)} exact usernames.")
    for name in added:
        item = identities[name]
        print(f"  LINKED @{name} -> https://www.roblox.com/users/{item['id']}/profile")
    if unresolved:
        print("::warning::Unlinked (no exact ID verified): " + ", ".join(unresolved))


if __name__ == "__main__":
    main()
