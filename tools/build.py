#!/usr/bin/env python3
"""Publish ONLY personally photo-checked screenshot observations.

OCR caches are internal reading aids and can never enter site/data.json without
first being checked against the original PNG and promoted in a photo audit.
No Excel-derived names or balances are read. Source images are never modified.
"""

import argparse
import csv
import hashlib
import json
import shutil
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from daily import select_daily
from daily_analysis import build_daily_analysis
from import_profile_update import photo_time
from sessions import group_sessions

ROOT = Path(__file__).resolve().parents[1]


def rows(path):
    with path.open(encoding="utf-8-sig", newline="") as handle:
        return list(csv.DictReader(handle))


def safe_path(root, relative):
    target = (root / relative).resolve()
    if not target.is_relative_to(root.resolve()):
        raise ValueError(f"Path escapes evidence root: {relative}")
    return target


def checked_amount(value):
    if not value or not value.isascii() or not value.isdecimal():
        raise ValueError(f"Invalid exact C$ amount: {value!r}")
    number = int(value)
    if number < 0 or number > 9_223_372_036_854_775_807:
        raise ValueError("Balance is outside supported integer range")
    return str(number)


def add_profile_updates(site, manifest, evidence, raw_captures, capture_rows, sessions, daily, daily_rows, assignment, identities):
    """Add a later single-player balance without rewriting the full-board source."""
    path=ROOT/'data/profile_updates.csv'
    updates=rows(path) if path.exists() else []
    proofs={item['evidence_id']:item for item in manifest}
    source_checkpoints={cp['id']:cp for cp in raw_captures}
    captures={(row['checkpoint'],row['rank']):row for row in capture_rows}
    days={cp['day_key']:cp for cp in daily}
    raw_days={source_id:assignment[session['id']] for session in sessions for source_id in session['source_checkpoints']}
    by_day={(row['day_key'],row['key']):row for row in daily_rows if row['status']=='verified'}
    seen_ids=set()
    published=[]
    for item in updates:
        key=item['id']
        if key in seen_ids or key in evidence:raise ValueError(f'Duplicate profile proof {key}')
        seen_ids.add(key)
        source=captures.get((item['source_checkpoint'],int(item['source_rank'])))
        manifest_row=proofs.get(item['source_evidence'])
        identity=identities.get(item['username'].casefold(),{})
        account=f"id:{item['roblox_id']}"
        if (not source or source['status']!='verified' or source['key']!=account
                or item['source_evidence'] not in source['evidence']
                or not manifest_row or manifest_row['checkpoint_id']!=source['checkpoint']
                or identity.get('id')!=int(item['roblox_id'])):
            raise ValueError(f'Profile update has no matching photo-verified board account: {key}')
        if item['day_key'] not in days or raw_days.get(source['checkpoint'])!=item['day_key']:
            raise ValueError(f'Profile update belongs to a different daily cycle: {key}')
        source_time=photo_time(manifest_row['original_filename'])
        if source_time!=item['source_at_local']:
            raise ValueError(f'Profile update source photo time mismatch: {key}')
        source_at=datetime.fromisoformat(source_time)
        checkpoint=source_checkpoints[source['checkpoint']]
        session_at=datetime.fromisoformat(checkpoint['at'].replace('Z','+00:00'))
        within_owner_minute=(checkpoint['precision']=='user-supplied'
                             and session_at.second==0 and session_at.microsecond==0
                             and timedelta(0)<=source_at-session_at<timedelta(minutes=1))
        if not (timedelta(0)<=session_at-source_at<=timedelta(minutes=5) or within_owner_minute):
            raise ValueError(f'Profile update source photo is outside its session: {key}')
        captured=datetime.fromisoformat(item['captured_at_local'])
        original_name=Path(item['image_path']).name.removeprefix(key+'_').replace('_',' ')
        if photo_time(original_name)!=item['captured_at_local']:
            raise ValueError(f'Profile proof filename and photo time disagree: {key}')
        if captured<=source_at:raise ValueError(f'Profile balance predates the pictured board amount: {key}')
        digest=hashlib.sha256(safe_path(site,'evidence/'+item['image_path']).read_bytes()).hexdigest()
        if digest!=item['sha256']:raise ValueError(f'Profile original SHA-256 mismatch: {key}')
        amount=checked_amount(item['balance_c'])
        at=captured.astimezone(timezone.utc).isoformat().replace('+00:00','Z')
        evidence[key]={'id':key,'checkpoint':source['checkpoint'],'kind':'profile','username':item['username'],
                       'captured_at':at,'url':'evidence/'+item['image_path'].replace('\\','/'),'sha256':digest,
                       'min':None,'max':None}
        update={'id':key,'day_key':item['day_key'],'key':account,'username':item['username'],
                'balance':amount,'at':at,'evidence':[key],'source_checkpoint':source['checkpoint'],
                'source_rank':source['rank'],'source_evidence':item['source_evidence'],
                'source_at':source_at.astimezone(timezone.utc).isoformat().replace('+00:00','Z'),
                'source_balance':source['balance'],'note':item['note']}
        published.append(update)
        cp=days[item['day_key']]
        cp['evidence'].append(key)
        cp.setdefault('profile_updates',[]).append(key)
    for update in sorted(published,key=lambda item:item['at']):
        current=by_day.get((update['day_key'],update['key']))
        if current and datetime.fromisoformat(update['at'].replace('Z','+00:00'))>datetime.fromisoformat(current['at'].replace('Z','+00:00')):
            if 'board_balance' not in current:
                current['board_balance']=current['balance']
                current['board_at']=update['source_at'] if current['checkpoint']==update['source_checkpoint'] else current['at']
            current.update(balance=update['balance'],at=update['at'],balance_evidence=update['evidence'],
                           profile_update=update['id'],source_at=update['source_at'],source_balance=update['source_balance'])
    return published


def build(source, copy_images=True):
    site = ROOT / "site"
    cp_rows = rows(source / "data/checkpoints.csv")
    ev_rows = rows(source / "data/evidence_manifest.csv")
    reviewed_path = ROOT / "data/reviewed.csv"
    reviewed_rows = rows(reviewed_path) if reviewed_path.exists() else []
    photo_verified_path=ROOT/'data/photo_verified.csv'
    if photo_verified_path.exists():
        reviewed_rows.extend(rows(photo_verified_path))
    reviewed = {row["observation_id"]: row for row in reviewed_rows}
    if len(reviewed) != len(reviewed_rows):
        raise ValueError("Duplicate reviewed observation ID")
    identity_path = ROOT / "data/roblox.json"
    identities = json.loads(identity_path.read_text(encoding="utf-8")) if identity_path.exists() else {}

    checkpoints = {}
    for row in cp_rows:
        key = row["checkpoint_id"]
        if key in checkpoints:
            raise ValueError(f"Duplicate checkpoint {key}")
        captured = datetime.fromisoformat(row["captured_at_utc"])
        if captured.utcoffset().total_seconds() != 0:
            raise ValueError(f"Not UTC: {key}")
        checkpoints[key] = {
            "id": key, "at": captured.isoformat().replace("+00:00", "Z"),
            "local": row["captured_at_local"], "precision": row["time_precision"],
            "coverage": int(row["covered_rank_count"]),
            "contact_sheet": row["contact_sheet"], "evidence": row["evidence_ids"].split(";"),
        }

    evidence = {}
    for row in ev_rows:
        key = row["evidence_id"]
        if key in evidence or row["checkpoint_id"] not in checkpoints:
            raise ValueError(f"Duplicate/orphan evidence {key}")
        path = safe_path(source, row["relative_path"])
        if not path.exists() and source == (ROOT / "data/source").resolve():
            path = safe_path(site, "evidence/" + row["relative_path"])
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest != row["sha256"]:
            raise ValueError(f"Evidence SHA-256 mismatch: {key}")
        if copy_images:
            dest = safe_path(site, "evidence/" + row["relative_path"])
            dest.parent.mkdir(parents=True, exist_ok=True)
            if not dest.exists() or hashlib.sha256(dest.read_bytes()).hexdigest() != digest:
                shutil.copyfile(path, dest)
        evidence[key] = {
            "id": key, "checkpoint": row["checkpoint_id"],
            "captured_at": checkpoints[row["checkpoint_id"]]["at"],
            "url": "evidence/" + row["relative_path"].replace("\\", "/"),
            "sha256": digest, "min": int(row["min_visible_rank"]),
            "max": int(row["max_visible_rank"]),
        }

    # Build rank slots from the checkpoint/evidence index and photographed rank
    # spans. Never read the Excel-derived observations.csv for names or money.
    obs_rows=[]
    for cp in checkpoints.values():
        for rank in range(1,51):
            proof_ids=[key for key in cp['evidence'] if key in evidence and evidence[key]['min']<=rank<=evidence[key]['max']]
            obs_rows.append({'observation_id':f"{cp['id']}_R{rank:02d}", 'checkpoint_id':cp['id'],
                             'rank':str(rank), 'evidence_ids':';'.join(proof_ids),
                             'capture_status':'captured_pending_transcription' if proof_ids else 'not_captured'})

    observations = []
    slots = defaultdict(set)
    names = defaultdict(set)
    statuses = Counter()
    for row in obs_rows:
        key = row["observation_id"]
        cp = row["checkpoint_id"]
        rank = int(row["rank"])
        if cp not in checkpoints or rank not in range(1, 51) or rank in slots[cp]:
            raise ValueError(f"Duplicate/invalid rank slot {key}")
        slots[cp].add(rank)
        original_proofs = [part for part in row["evidence_ids"].split(";") if part]
        for proof in original_proofs:
            if proof not in evidence or evidence[proof]["checkpoint"] != cp:
                raise ValueError(f"Missing/mismatched source evidence {key}: {proof}")
        override = reviewed.get(key)
        if override:
            if row["capture_status"] == "not_captured":
                raise ValueError(f"Cannot confirm a rank with no screenshot: {key}")
            username = override["username_raw"].strip().lstrip("@")
            balance = checked_amount(override["balance_c"].strip())
            proof_ids = [part.strip() for part in override["evidence_ids"].split(";") if part.strip()]
            if not username or not proof_ids:
                raise ValueError(f"Incomplete manual review: {key}")
            if not all(proof in original_proofs and evidence[proof]["min"] <= rank <= evidence[proof]["max"] for proof in proof_ids):
                raise ValueError(f"Review proof is not linked to rank {key}")
            resolved = identities.get(username.casefold(), {})
            user_id = resolved.get("id")
            identity = f"id:{user_id}" if user_id and str(user_id).isdigit() else f"name:{username.casefold()}"
            if identity in names[cp]:
                raise ValueError(f"Duplicate username at {cp}: {username}")
            names[cp].add(identity)
            status = "verified"
        else:
            # A photographed but illegible/cropped slot is unknown, never zero.
            username = ""
            balance = ""
            proof_ids = original_proofs
            status = 'not_captured' if row['capture_status']=='not_captured' else 'captured_pending_transcription'
            identity = ""
        statuses[status] += 1
        observations.append({
            "id": key, "checkpoint": cp, "rank": rank, "username": username,
            "key": identity, "balance": balance, "status": status,
            "at": checkpoints[cp]["at"],
            "evidence": proof_ids,
        })

    if set(reviewed) - {row["observation_id"] for row in obs_rows}:
        raise ValueError("Reviewed CSV contains unknown observation IDs")
    if len(slots) != len(checkpoints) or any(len(ranks) != 50 for ranks in slots.values()):
        raise ValueError("Every checkpoint must contain exactly ranks 1 through 50")
    by_cp = defaultdict(dict)
    for row in observations:
        if row["status"] == "verified":
            by_cp[row["checkpoint"]][row["rank"]] = row
    for cp, ranked in by_cp.items():
        ordered=sorted(ranked.items())
        for (rank,a),(next_rank,b) in zip(ordered,ordered[1:]):
            if int(a['balance'])<int(b['balance']):
                raise ValueError(f"Verified balances out of leaderboard order at {cp}, ranks {rank}/{next_rank}")
    for key, cp in checkpoints.items():
        cp["verified"] = len(by_cp[key])
        cp['extracted']=0
        cp['visible']=len(by_cp[key])
        cp["complete"] = cp["coverage"] == 50 and cp["verified"] == 50
        if not set(cp["evidence"]).issubset(evidence):
            raise ValueError(f"Missing checkpoint proof at {key}")
    sorted_cps = sorted(checkpoints.values(), key=lambda item: item["at"])
    if len({cp["at"] for cp in sorted_cps}) != len(sorted_cps):
        raise ValueError("Capture timestamps must be unique")
    sessions, session_observations, session_stats = group_sessions(sorted_cps, observations)
    # A signed-off, session-specific daily-label exception leaves real timestamps unchanged.
    overrides_path = ROOT / "data/day_overrides.csv"
    day_overrides = {}
    if overrides_path.exists():
        for override in rows(overrides_path):
            checkpoint_id = override["checkpoint_id"].strip()
            day_key = override["day_key"].strip()
            if not checkpoint_id or not day_key or not override["reason"].strip() or checkpoint_id in day_overrides:
                raise ValueError("Invalid or duplicate owner-approved daily mark override")
            day_overrides[checkpoint_id] = day_key
    daily, daily_observations, daily_stats, assignment = select_daily(sessions, session_observations, sorted_cps, day_overrides=day_overrides)
    profile_updates=add_profile_updates(site, ev_rows, evidence, sorted_cps, observations, sessions, daily,
                                        daily_observations, assignment, identities)

    people = {}
    people_ident = {}
    people_aliases = defaultdict(set)
    for row in observations:
        if row["status"] == "verified":
            people[row["key"]] = row["username"]
            people_ident[row["key"]] = identities.get(row["username"].casefold(), {})
            people_aliases[row["key"]].add(row["username"])
    for alias, identity in identities.items():
        user_id = identity.get("id")
        if user_id:
            people_aliases[f"id:{user_id}"].add(alias)
    players = []
    for key, display in sorted(people.items()):
        identity = people_ident[key]
        user_id = identity.get("id")
        if user_id is not None:
            if not str(user_id).isdigit():
                raise ValueError(f"Ambiguous Roblox ID for {key}")
        current_name = (identity.get("name") if user_id else None) or display
        players.append({"key": key, "name": current_name, "roblox_id": str(user_id) if user_id else None,
                        "roblox_name": identity.get("name") if user_id else None,
                        "display_name": identity.get("display_name") if user_id else None,
                        "aliases": sorted(people_aliases[key], key=str.casefold),
                        "headshot": identity.get("headshot") if user_id else None,
                        "profile_refreshed_at": identity.get("profile_refreshed_at") if user_id else None,
                        "headshot_refreshed_at": identity.get("headshot_refreshed_at") if user_id else None})

    selected_sessions = {cp["id"] for cp in daily}
    archived_sessions = [{**cp, "day_key": assignment[cp["id"]], "used_as_daily": cp["id"] in selected_sessions} for cp in sessions]
    payload = {"version": 6, "timezone": "America/Chicago", "threshold": "8000000000",
               "checkpoints": daily, "observations": daily_observations,
               "sessions": archived_sessions, "session_observations": session_observations,
               "captures": sorted_cps, "capture_observations": observations,
               "evidence": list(evidence.values()), "players": players, "profile_updates": profile_updates,
               "status_counts": daily_stats, "session_status_counts": session_stats,
               "capture_status_counts": dict(statuses), "session_day_assignment": assignment}
    # Publish the matching daily analysis inside the same generated ledger payload.
    payload["daily_analysis"] = build_daily_analysis(payload)
    site.mkdir(exist_ok=True)
    (site / "data.json").write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    if copy_images and source != (ROOT / "data/source").resolve():
        baseline = ROOT / "data/source/data"
        baseline.mkdir(parents=True, exist_ok=True)
        for name in ("checkpoints.csv", "evidence_manifest.csv"):
            shutil.copyfile(source / "data" / name, baseline / name)
    print(json.dumps({"captures": len(sorted_cps), "sessions": len(sessions), "daily_snapshots": len(daily), "images": len(evidence),
                       "profile_updates":len(profile_updates),
                      "capture_rank_slots": len(observations), "session_rank_slots": len(session_observations),
                      "daily_rank_slots": len(daily_observations), "capture_verified": statuses["verified"],
                      "session_verified": session_stats.get('verified',0), "daily_verified": daily_stats.get('verified',0),
                      "daily_pending": daily_stats.get('captured_pending_transcription',0),
                      "fully_verified_captures": sum(cp["complete"] for cp in sorted_cps),
                      "complete_sessions": sum(cp["complete"] for cp in sessions), "complete_daily_snapshots": sum(cp["complete"] for cp in daily),
                      "evidence_mb": round(sum(safe_path(site, 'evidence/' + row['relative_path']).stat().st_size for row in ev_rows) / 1_000_000, 1) if copy_images else None}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=ROOT / "data/source", help="Evidence package root; defaults to bundled original CSVs and site/evidence/ PNGs")
    parser.add_argument("--no-copy", action="store_true", help="Do not copy original screenshots")
    args = parser.parse_args()
    build(args.source.resolve(), not args.no_copy)
