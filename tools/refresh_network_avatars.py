#!/usr/bin/env python3
"""Refresh public v4 avatars while retaining saved relationship and API evidence.

This produces a new review artifact, never a publication. Only exact saved
accounts, current ledger accounts and explicitly resolved targets are scanned.
External neighbors are retained without recursively collecting their avatars.
"""

from __future__ import annotations

import argparse
import copy
import json
from pathlib import Path

try:
    from . import scan_networker as scan
except ImportError:
    import scan_networker as scan


def seed_accounts(snapshot: dict, ledger: dict) -> tuple[list[dict], dict | None]:
    fresh, checkpoint, _ = scan.ledger_accounts(ledger)
    saved = snapshot.get("accounts")
    if not isinstance(saved, list):
        raise ValueError("Saved snapshot must contain accounts")
    by_id = {}
    for account in saved:
        if not isinstance(account, dict):
            raise ValueError("Saved account must be an object")
        user_id = scan.stable_id(account.get("id"))
        if user_id != account["id"] or user_id in by_id:
            raise ValueError("Saved account IDs must be exact and unique")
        by_id[user_id] = copy.deepcopy(account)
        by_id[user_id]["latest_rank"] = None
    for incoming in fresh:
        old = by_id.get(incoming["id"])
        if old is None:
            by_id[incoming["id"]] = incoming
        else:
            for field in ("ledger", "latest_rank", "last_seen_day"):
                old[field] = incoming[field]
    if len(by_id) > 150:
        raise ValueError("Avatar review is limited to 150 saved/ledger accounts")
    accounts = sorted(by_id.values(), key=lambda a: (a.get("latest_rank") is None,
        a.get("latest_rank") or 0, str(a.get("username") or a["id"]).casefold()))
    return accounts, checkpoint


def retain_attempt(account: dict, old: dict, field: str) -> None:
    """Old observations keep their original timestamps; failures are separate."""
    current = account.get(field)
    previous = old.get(field)
    if not isinstance(current, dict):
        return
    account[field + "_last_attempt"] = copy.deepcopy(current)
    history = copy.deepcopy(old.get(field + "_history", []))
    if not isinstance(history, list):
        raise ValueError("Observation history must be a list")
    for observation in (previous, current):
        if isinstance(observation, dict) and observation not in history:
            history.append(copy.deepcopy(observation))
    account[field + "_history"] = history
    if current.get("status") != "ok" and isinstance(previous, dict) and previous.get("status") == "ok":
        account[field] = copy.deepcopy(previous)
        if field == "thumbnail":
            account["avatar_thumbnail"] = old.get("avatar_thumbnail")


def refresh(snapshot: dict, ledger: dict, client, targets=()) -> dict:
    output = copy.deepcopy(snapshot)
    accounts, checkpoint = seed_accounts(snapshot, ledger)
    old_accounts = {row["id"]: row for row in snapshot["accounts"]}
    if targets:
        _, notes = scan.resolve_targets(client, accounts, list(targets))
        if notes:
            raise ValueError("Required exact reference target could not be resolved")
    if len(accounts) > 150:
        raise ValueError("Avatar review is limited to 150 accounts")
    # Seed unknown social states only for newly resolved identities. Saved
    # website and API provenance must remain byte-equivalent through a refresh.
    for account in accounts:
        missing = [kind for kind in scan.SOCIAL_PATHS if kind not in account]
        placeholder = {"id": account["id"]}
        scan.skip_social_collection([placeholder])
        for kind in missing:
            account[kind] = placeholder[kind]
    scan.collect_avatars(client, accounts)
    scan.collect_thumbnails(client, accounts)
    for account in accounts:
        old = old_accounts.get(account["id"], {})
        retain_attempt(account, old, "avatar")
        retain_attempt(account, old, "thumbnail")
    output.update(accounts=accounts, ledger_latest_checkpoint=checkpoint,
                  generated_at=scan.utc_now(), avatar_refreshed_at=scan.utc_now())
    note = "Public v4 avatar refresh preserves prior observations and saved social evidence; failed attempts do not make old successful observations fresh."
    output["notes"] = list(dict.fromkeys([*output.get("notes", []), note]))
    return output


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", type=Path, default=scan.ROOT / "site/network-data.json")
    parser.add_argument("--ledger", type=Path, default=scan.ROOT / "site/data.json")
    parser.add_argument("--target", action="append", default=[])
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    if args.output.exists() or args.output.resolve() in {args.snapshot.resolve(), args.ledger.resolve()}:
        parser.error("Choose a new output path; existing evidence is never overwritten")
    try:
        snapshot = json.loads(args.snapshot.read_text(encoding="utf-8"))
        ledger = json.loads(args.ledger.read_text(encoding="utf-8"))
        output = refresh(snapshot, ledger, scan.ApiClient(), args.target)
        scan.write_snapshot(args.output, output)
    except (ValueError, OSError) as exc:
        parser.exit(1, f"Avatar review could not be created: {exc}\n")
    print(f"Avatar review saved for {len(output['accounts'])} exact accounts; saved relationships retained.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
