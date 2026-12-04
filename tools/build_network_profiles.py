#!/usr/bin/env python3
"""Publish a daily, ID-verified profile overlay for every saved Networker node.

Friendship observations, avatar-equipment scans, and photo-verified board
readings are never changed. No Roblox credentials or private APIs are used.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from resolve_roblox import (
    PROFILES_URL, THUMBS_URL, completed_headshots, profile_matches, request,
)

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"
PUBLISHED = "https://nitwi.github.io/fisch-money-leaderboard/network-profiles.json"
USERNAME = re.compile(r"[A-Za-z0-9_]{1,20}\Z")
IDENTIFIER = re.compile(r"[1-9][0-9]{0,17}\Z")
HEADSHOT = re.compile(r"https://[A-Za-z0-9.-]+\.(?:rbxcdn\.com|roblox\.com)/[^\s]+\Z")
RELATIONS = ("friends", "followers", "following")


def user_id(value):
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        return None
    text = str(value)
    return text if IDENTIFIER.fullmatch(text) else None


def username(value):
    return value if isinstance(value, str) and USERNAME.fullmatch(value) else None


def headshot(value):
    return value if isinstance(value, str) and HEADSHOT.fullmatch(value) else None


def aliases(values):
    if not isinstance(values, (list, tuple)):
        return []
    return list(dict.fromkeys(value for value in values if username(value)))[:60]


def targets(snapshot, ledger):
    """Every exact account and external node reachable in the saved graph."""
    ids = set()
    for item in snapshot.get("accounts", []) + snapshot.get("network_nodes", []):
        if isinstance(item, dict):
            key = user_id(item.get("id"))
            if key:
                ids.add(key)
    for account in snapshot.get("accounts", []):
        if not isinstance(account, dict):
            continue
        for kind in RELATIONS:
            record = account.get(kind)
            if not isinstance(record, dict):
                continue
            for item in record.get("items", []):
                key = user_id(item.get("id")) if isinstance(item, dict) else None
                if key:
                    ids.add(key)
    for player in ledger.get("players", []):
        if isinstance(player, dict):
            key = user_id(player.get("roblox_id"))
            if key:
                ids.add(key)
    return sorted(ids, key=int)


def valid_previous(previous):
    if (not isinstance(previous, dict) or previous.get("schema_version") != 1 or
            previous.get("source") != "roblox_public_profile_refresh" or
            not isinstance(previous.get("users"), dict)):
        return {}
    result = {}
    for key, record in previous["users"].items():
        if user_id(key) != key or not isinstance(record, dict) or user_id(record.get("id")) != key:
            continue
        kept = {"id": key}
        for name in ("username",):
            if username(record.get(name)):
                kept[name] = record[name]
        display = record.get("display_name")
        if isinstance(display, str) and 0 < len(display) <= 80:
            kept["display_name"] = display
        if headshot(record.get("headshot")):
            kept["headshot"] = record["headshot"]
        for kind in ("profile_refreshed_at", "headshot_refreshed_at"):
            stamp = record.get(kind)
            if isinstance(stamp, str) and stamp.endswith("Z"):
                try:
                    datetime.fromisoformat(stamp.replace("Z", "+00:00"))
                    kept[kind] = stamp
                except ValueError:
                    pass
        kept["aliases"] = aliases(record.get("aliases", []))
        result[key] = kept
    return result


def collect(snapshot, ledger, *, previous=None, observed_names=None,
            lookup=request, pause=time.sleep, now=None):
    """Refresh every Networker identity, using the ledger's already refreshed IDs.

    Profile and thumbnail lookups are independent: one failing cannot erase the
    other's last successful value. A 401/403/429 stops that API family politely.
    """
    stamp = now or datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    ids = targets(snapshot, ledger)
    result = {key: dict(value) for key, value in valid_previous(previous).items() if key in ids}
    for key in ids:
        result.setdefault(key, {"id": key, "aliases": []})

    def merge_alias(key, new):
        record = result[key]
        historic = record.get("aliases", [])
        old = record.get("username")
        record["aliases"] = aliases([*historic, old, new])

    # Saved names are fallbacks, never proof of a fresh observation.
    for item in [*snapshot.get("accounts", []), *snapshot.get("network_nodes", [])]:
        if not isinstance(item, dict):
            continue
        key = user_id(item.get("id"))
        if key not in result:
            continue
        new = username(item.get("username"))
        if new:
            merge_alias(key, new)
            result[key].setdefault("username", new)
        result[key]["aliases"] = aliases([*result[key]["aliases"], *(item.get("aliases") or [])])
        display = item.get("display_name")
        if isinstance(display, str) and 0 < len(display) <= 80:
            result[key].setdefault("display_name", display)
        image = headshot(item.get("headshot"))
        if image:
            result[key].setdefault("headshot", image)
    # Browser-verified exact-ID names are a stronger fallback than an empty node.
    if isinstance(observed_names, dict):
        for key, item in observed_names.items():
            if key not in result or not isinstance(item, dict) or user_id(item.get("id")) != key:
                continue
            new = username(item.get("username"))
            if new:
                merge_alias(key, new)
                result[key].setdefault("username", new)
            display = item.get("display_name")
            if isinstance(display, str) and 0 < len(display) <= 80:
                result[key].setdefault("display_name", display)

    # The ledger resolver has already refreshed these exact IDs in this workflow.
    # Never request them twice or let older network metadata override them.
    ledger_ids = set()
    for player in ledger.get("players", []):
        if not isinstance(player, dict):
            continue
        key = user_id(player.get("roblox_id"))
        if key not in result:
            continue
        ledger_ids.add(key)
        entry = result[key]
        new = username(player.get("roblox_name") or player.get("name"))
        if new:
            merge_alias(key, new)
            entry["username"] = new
        entry["aliases"] = aliases([*entry["aliases"], *(player.get("aliases") or [])])
        display = player.get("display_name")
        if isinstance(display, str) and 0 < len(display) <= 80:
            entry["display_name"] = display
        picture = headshot(player.get("headshot"))
        if picture:
            entry["headshot"] = picture
        for field in ("profile_refreshed_at", "headshot_refreshed_at"):
            if isinstance(player.get(field), str) and player[field].endswith("Z"):
                entry[field] = player[field]

    # Networker source accounts come first so the daily refresh reaches every
    # tracked identity even when Roblox caps requests for external friend nodes.
    tracked = {user_id(account.get("id")) for account in snapshot.get("accounts", [])
               if isinstance(account, dict)}
    primary = [key for key in ids if key not in ledger_ids and key in tracked]
    external = [key for key in ids if key not in ledger_ids and key not in tracked]
    # Rotate the best-effort external census every day instead of repeatedly
    # checking the same first 200 identities after a strict API rate limit.
    if external:
        offset = (datetime.fromisoformat(stamp.replace("Z", "+00:00")).date().toordinal() * 200) % len(external)
        external = external[offset:] + external[:offset]
    extras = primary + external
    profile_updates, picture_updates, failures = set(), set(), []

    def groups():
        for index in range(0, len(extras), 50):
            yield extras[index:index + 50]

    # Honor 429 retry guidance without unbounded delays or hammering a limited
    # public API. Separate budgets let a user lookup failure leave images usable.
    backoff_budget = {"profile": 90.0, "headshot": 90.0}

    def checked_lookup(url, body=None, *, family):
        for attempt in range(3):
            try:
                return lookup(url, body)
            except urllib.error.HTTPError as exc:
                if exc.code != 429 or attempt == 2:
                    raise
                headers = exc.headers or {}
                raw = headers.get("Retry-After") or headers.get("x-ratelimit-reset")
                try:
                    delay = max(1.0, min(60.0, float(raw)))
                except (ValueError, TypeError):
                    delay = 10.0 * (attempt + 1)
                if delay > backoff_budget[family]:
                    raise
                backoff_budget[family] -= delay
                pause(delay)

    # Independent passes: a temporarily denied user API must not prevent pictures.
    for batch in groups():
        try:
            response = checked_lookup(PROFILES_URL, {
                "userIds": [int(key) for key in batch], "excludeBannedUsers": False,
            }, family="profile")
            records = profile_matches(response, {int(key) for key in batch})
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            failures.append("Usernames: " + str(exc)[:250])
            if isinstance(exc, urllib.error.HTTPError) and exc.code in (401, 403, 429):
                break
            continue
        for numeric, item in records.items():
            key = str(numeric)
            merge_alias(key, item["name"])
            result[key].update(username=item["name"], profile_refreshed_at=stamp)
            if item.get("display_name"):
                result[key]["display_name"] = item["display_name"]
            profile_updates.add(key)
        if len(extras) > 50:
            pause(.8)

    for batch in groups():
        url = THUMBS_URL + "?" + urllib.parse.urlencode({
            "userIds": ",".join(batch), "size": "150x150",
            "format": "Png", "isCircular": "false",
        })
        try:
            pictures = completed_headshots(checked_lookup(url, family="headshot"), {int(key) for key in batch})
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            failures.append("Headshots: " + str(exc)[:250])
            if isinstance(exc, urllib.error.HTTPError) and exc.code in (401, 403, 429):
                break
            continue
        for numeric, value in pictures.items():
            key = str(numeric)
            result[key].update(headshot=value, headshot_refreshed_at=stamp)
            picture_updates.add(key)
        if len(extras) > 50:
            pause(.5)

    visible = {key: record for key, record in result.items()
               if record.get("username") or record.get("display_name") or record.get("headshot")}
    return {
        "schema_version": 1, "source": "roblox_public_profile_refresh",
        "generated_at": stamp, "target_count": len(ids),
        "ledger_profile_count": len(ledger_ids),
        "api_profiles_refreshed": len(profile_updates),
        "api_headshots_refreshed": len(picture_updates),
        "cached_profiles": len(visible),
        "refresh_incomplete": bool(failures or len(profile_updates) < len(extras) or len(picture_updates) < len(extras)),
        "users": dict(sorted(visible.items(), key=lambda kv: int(kv[0]))),
        "warnings": failures[:12],
    }


def read(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default if default is not None else {}


def inherit_published():
    try:
        req = urllib.request.Request(PUBLISHED, headers={"User-Agent": "FischMoneyLedger/ProfileRefresh"})
        with urllib.request.urlopen(req, timeout=10) as response:
            return json.load(response)
    except (urllib.error.HTTPError, urllib.error.URLError, OSError, TimeoutError, ValueError) as exc:
        print("::warning::Previous network profile overlay unavailable; using saved network profiles: " + str(exc), file=sys.stderr)
        return {}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inherit-published", action="store_true")
    parser.add_argument("--network", type=Path, default=SITE / "network-data.json")
    parser.add_argument("--ledger", type=Path, default=SITE / "data.json")
    parser.add_argument("--output", type=Path, default=SITE / "network-profiles.json")
    args = parser.parse_args()
    snapshot = read(args.network)
    ledger = read(args.ledger)
    if not isinstance(snapshot.get("accounts"), list) or not isinstance(ledger.get("players"), list):
        parser.error("The published Networker and verified ledger must both be present.")
    observed = read(SITE / "network-usernames.json").get("users", {})
    output = collect(snapshot, ledger, previous=inherit_published() if args.inherit_published else {},
                     observed_names=observed)
    args.output.write_text(json.dumps(output, sort_keys=True, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print("Networker profile refresh: " + json.dumps({key: value for key, value in output.items()
        if key not in ("users", "warnings")}, sort_keys=True))
    for warning in output["warnings"]:
        print("::warning::" + warning, file=sys.stderr)
    if output["refresh_incomplete"]:
        print("::warning::Some Networker profiles or pictures could not be refreshed; retained last known details.", file=sys.stderr)


if __name__ == "__main__":
    main()
