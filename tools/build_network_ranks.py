#!/usr/bin/env python3
"""Publish a tiny, photo-verified leaderboard-rank overlay for Networker.

The Networker friendship snapshot is independent from the screenshot ledger and
must not freeze ranks. This script reads the already-verified site/data.json and
writes ONLY the current snapshot's rank/identity metadata. It never modifies
network-data.json, observations, screenshots or friendship evidence.

A verified census profile can supply a missing exact identity, never a rank.
No Roblox API calls, OCR, scraping or guesses are made.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LEDGER = ROOT / "site/data.json"
CENSUS_PLAN = ROOT / "data/network/census-plan.json"
OUTPUT = ROOT / "site/network-ranks.json"
ID = re.compile(r"[1-9]\d{0,19}\Z")
USER = re.compile(r"[A-Za-z0-9_]{1,20}\Z")


def stable_id(value):
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        return None
    value = str(value)
    return value if ID.fullmatch(value) else None


def at_time(value):
    if not isinstance(value, str):
        return None
    try:
        time = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return time if time.utcoffset() == dt.timedelta() else None


def verified_census_names(plan):
    """Index only unambiguous exact profile identities, never census ranks."""
    if not isinstance(plan, dict) or plan.get("method") != "roblox_website":
        return {}
    by_name = {}
    for target in plan.get("targets", []):
        if not isinstance(target, dict) or target.get("ledger") is not True:
            continue
        user_id = stable_id(target.get("id"))
        username = target.get("username")
        if (user_id and isinstance(username, str) and USER.fullmatch(username)
                and target.get("profile_url") == f"https://www.roblox.com/users/{user_id}/profile"):
            by_name.setdefault(username.casefold(), set()).add((user_id, username))
    return {name: next(iter(identities)) for name, identities in by_name.items()
            if len(identities) == 1}


def current_rank_overlay(ledger, census_plan=None):
    """Select the latest COMPLETE, photo-verified 50-rank leaderboard capture."""
    if not isinstance(ledger, dict):
        raise ValueError("Ledger payload must be an object")
    players = {}
    for item in ledger.get("players", []):
        if not isinstance(item, dict):
            continue
        user_id = stable_id(item.get("roblox_id"))
        if user_id and user_id not in players:
            players[user_id] = item
    census_names = verified_census_names(census_plan)
    ordered = sorted(
        (item for item in ledger.get("checkpoints", [])
         if isinstance(item, dict) and item.get("complete") is True and at_time(item.get("at"))),
        key=lambda item: (at_time(item["at"]), str(item.get("id", ""))), reverse=True,
    )
    if not ordered:
        raise ValueError("No complete photo-verified daily checkpoint available")
    observations = ledger.get("observations", [])
    for checkpoint in ordered:
        rows = [row for row in observations if isinstance(row, dict) and row.get("checkpoint") == checkpoint.get("id")]
        if len(rows) != 50 or any(row.get("status") != "verified" for row in rows):
            continue
        ranks = [row.get("rank") for row in rows]
        if set(ranks) != set(range(1, 51)) or any(type(rank) is not int for rank in ranks):
            continue
        entries, used_ids = [], set()
        for row in rows:
            key = row.get("key")
            user_id = stable_id(key[3:]) if isinstance(key, str) and key.startswith("id:") else None
            person = players.get(user_id)
            if not person:
                photographed = row.get("username")
                exact_name = photographed.casefold() if isinstance(photographed, str) else ""
                match = census_names.get(exact_name) if key == f"name:{exact_name}" else None
                if not match or match[0] in players:
                    continue  # No guessed identity or override of a ledger-linked identity.
                user_id, username = match
                person = {"roblox_name": username}
            if user_id in used_ids:
                raise ValueError("Same exact Roblox ID appears in multiple ranks")
            used_ids.add(user_id)
            username = person.get("roblox_name") or person.get("name") or ""
            if not isinstance(username, str) or not USER.fullmatch(username):
                username = ""
            headshot = person.get("headshot")
            if not isinstance(headshot, str) or not headshot.startswith("https://"):
                headshot = None
            entries.append({"id": user_id, "rank": row["rank"],
                            "username": username, "headshot": headshot})
        entries.sort(key=lambda item: item["rank"])
        return {
            "schema_version": 1,
            "source": "photo_verified_ledger",
            "checkpoint": {
                "id": str(checkpoint["id"]), "at": checkpoint["at"],
                "day_key": checkpoint.get("day_key"), "complete": True,
            },
            "verified_rank_slots": 50,
            "resolved_ranked_accounts": len(entries),
            "entries": entries,
        }
    raise ValueError("No complete, fully verified 50-rank checkpoint could be reconciled")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger", type=Path, default=LEDGER)
    parser.add_argument("--census-plan", type=Path, default=CENSUS_PLAN)
    parser.add_argument("--output", type=Path, default=OUTPUT)
    args = parser.parse_args()
    result = current_rank_overlay(json.loads(args.ledger.read_text(encoding="utf-8")),
                                  json.loads(args.census_plan.read_text(encoding="utf-8")))
    args.output.write_text(json.dumps(result, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Networker ranks: {result['checkpoint']['day_key']} / {result['checkpoint']['at']}; "
          f"{result['resolved_ranked_accounts']}/50 exact Roblox IDs, generated {args.output.name}")


if __name__ == "__main__":
    main()
