"""Deterministic daily analysis of the already-verified, displayed ledger.

This is deliberately independent of the exceptional Standout classifier. Balances
are exact integer C$; differences are observed holdings, never gross earnings.
"""
import argparse
import json
from datetime import date, datetime, timedelta
from pathlib import Path

VERSION = 1


def instant(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def board_amount(row):
    return int(row.get("board_balance", row["balance"]))


def describe(row):
    return {
        "key": row["key"], "username": row["username"], "rank": row["rank"],
        "balance": row["balance"], "board_balance": str(board_amount(row)),
        "at": row["at"], "evidence": row.get("balance_evidence", row["evidence"]),
        "board_evidence": row["evidence"],
    }


def complete(cp, rows):
    # A board without 50 confirmed rank slots cannot establish its total/floor or membership.
    return bool(cp and cp["complete"] and {r["rank"] for r in rows} == set(range(1, 51))
                and len(rows) == 50)


def compare(cp, current, previous, prior):
    old = {r["key"]: r for r in prior}
    changes = []
    for row in current:
        before = old.get(row["key"])
        if before is None or instant(row["at"]) <= instant(before["at"]):
            continue
        changes.append({
            **describe(row), "previous_rank": before["rank"],
            "previous_balance": before["balance"], "previous_at": before["at"],
            "before_evidence": before.get("balance_evidence", before["evidence"]),
            "delta": str(int(row["balance"]) - int(before["balance"])),
            "climb": before["rank"] - row["rank"],
        })
    up = sorted((r for r in changes if int(r["delta"]) > 0),
                key=lambda r: (-int(r["delta"]), r["rank"]))
    down = sorted((r for r in changes if int(r["delta"]) < 0),
                  key=lambda r: (int(r["delta"]), r["rank"]))
    climbs = sorted((r for r in changes if r["climb"] > 0),
                    key=lambda r: (-r["climb"], -int(r["delta"]), r["rank"]))
    gain = sum(int(r["delta"]) for r in up)
    loss = sum(int(r["delta"]) for r in down)
    both = complete(cp, current) and complete(previous, prior)
    # A matching photographed username with a changed identity key is not proof
    # of a new entry/exit. Do not invent a balance comparison for it either.
    def absent(rows, other):
        keys = {r["key"] for r in other}
        names = {r["username"].casefold() for r in other}
        return [describe(r) for r in rows if r["key"] not in keys and r["username"].casefold() not in names]

    return {
        "previous_checkpoint": previous["id"] if previous else None,
        "previous_day": previous["day_key"] if previous else None,
        "previous_at": previous["at"] if previous else None,
        "elapsed_seconds": int((instant(cp["at"]) - instant(previous["at"])).total_seconds()) if previous else None,
        "status": "baseline" if previous is None else "complete" if both else "partial",
        "compared": len(changes), "increased": len(up), "decreased": len(down),
        "unchanged": len(changes) - len(up) - len(down),
        "net_matched": str(gain + loss) if changes else None,
        "positive_changes": str(gain) if changes else None,
        "negative_changes": str(loss) if changes else None,
        "top_two_positive_share_bp": (sum(int(r["delta"]) for r in up[:2]) * 10000 + gain // 2) // gain if gain else None,
        "top_gains": up[:3], "top_losses": down[:3], "top_climbs": climbs[:3],
        "board_total_change": str(sum(map(board_amount, current)) - sum(map(board_amount, prior))) if both else None,
        "floor_change": str(board_amount(next(r for r in current if r["rank"] == 50)) -
                            board_amount(next(r for r in prior if r["rank"] == 50))) if both else None,
        "entries": absent(current, prior) if both else None,
        "exits": absent(prior, current) if both else None,
    }


def build_daily_analysis(data):
    cps = data["checkpoints"]
    rows_by_cp = {cp["id"]: [] for cp in cps}
    if len(rows_by_cp) != len(cps):
        raise ValueError("Duplicate displayed checkpoint ID")
    for row in data["observations"]:
        if row["status"] == "verified":
            rows_by_cp[row["checkpoint"]].append(row)
    day_latest = {}
    reviews = []
    for i, cp in enumerate(cps):
        current = sorted(rows_by_cp[cp["id"]], key=lambda r: r["rank"])
        if len(current) != cp["verified"]:
            raise ValueError(f"Verified count mismatch for {cp['id']}")
        if len({r["key"] for r in current}) != len(current) or len({r["rank"] for r in current}) != len(current):
            raise ValueError(f"Duplicate verified identity or rank for {cp['id']}")
        previous = cps[i - 1] if i else None
        prior = rows_by_cp[previous["id"]] if previous else []
        prior = sorted(prior, key=lambda r: r["rank"])
        interval = compare(cp, current, previous, prior)
        target = (date.fromisoformat(cp["day_key"]) - timedelta(days=7)).isoformat()
        week = day_latest.get(target)
        weekly = None
        if week:
            w = compare(cp, current, week, sorted(rows_by_cp[week["id"]], key=lambda r: r["rank"]))
            weekly = {k: w[k] for k in ("previous_checkpoint", "previous_day", "previous_at", "elapsed_seconds",
                                       "status", "compared", "net_matched", "board_total_change", "floor_change")}
        is_complete = complete(cp, current)
        reviews.append({
            "checkpoint": cp["id"], "day": cp["day_key"], "at": cp["at"],
            "snapshot_number": cp.get("day_snapshot_number", 1),
            "snapshot_count": cp.get("day_snapshot_count", 1),
            "verified": len(current), "complete": is_complete,
            "weekend_settlement": bool(cp.get("weekend_settlement")),
            "board_total": str(sum(map(board_amount, current))) if is_complete else None,
            "verified_board_subtotal": str(sum(map(board_amount, current))) if current else None,
            "floor": str(board_amount(next(r for r in current if r["rank"] == 50))) if is_complete else None,
            **interval, "seven_day_target": target, "seven_day": weekly,
        })
        day_latest[cp["day_key"]] = cp
    return {"version": VERSION, "checkpoint_count": len(reviews),
            "latest_checkpoint": cps[-1]["id"] if cps else None,
            "latest_day": cps[-1]["day_key"] if cps else None, "reviews": reviews}


def check_daily_analysis(data):
    expected = build_daily_analysis(data)
    if data.get("daily_analysis") != expected:
        raise ValueError("Daily analysis missing or stale; regenerate the verified ledger before publication")
    return expected


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", type=Path, required=True, help="Validate the embedded daily analysis against its ledger")
    args = parser.parse_args()
    result = check_daily_analysis(json.loads(args.check.read_text(encoding="utf-8")))
    print(f"Daily analysis verified: {result['checkpoint_count']} checkpoints; latest {result['latest_day']} ({result['latest_checkpoint']})")
