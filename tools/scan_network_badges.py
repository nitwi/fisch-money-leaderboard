#!/usr/bin/env python3
"""Collect a bounded, public-only badge review artifact from official Roblox APIs.

The only credential source is ROBLOX_OPEN_CLOUD_API_KEY. The key is sent only
to the fixed Open Cloud inventory endpoint, after an unauthenticated public
visibility check. Redirects, cookies, alternate endpoints, and private inventory
fallbacks are not supported. The required output path must not already exist.

References (checked 2026-12-10):
https://create.roblox.com/docs/cloud/reference/features/inventories.md
https://create.roblox.com/docs/cloud/reference/domains/inventory.md
https://create.roblox.com/docs/cloud/reference/domains/badges.md
https://create.roblox.com/docs/cloud/reference/rate-limits
"""

from __future__ import annotations

import argparse
import datetime as dt
import email.utils
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
SOURCE = "roblox_open_cloud_inventory"
KEY_ENV = "ROBLOX_OPEN_CLOUD_API_KEY"
UNIVERSE_ID = "5750914919"
MAX_RESPONSE_BYTES = 4_000_000
SAFE_ERRORS = {
    "not_configured": "Open Cloud API key is not configured; no requests were made.",
    "configuration_invalid": "Open Cloud API key configuration is invalid; no requests were made.",
    "request_limit": "The shared request budget was reached; coverage is incomplete.",
    "page_limit": "The page limit was reached; coverage is incomplete.",
    "repeated_page_token": "The API repeated a pagination token; coverage is incomplete.",
    "empty_page_with_token": "The API returned an empty page with a continuation token; coverage is incomplete.",
    "invalid_page_token": "The API returned an invalid pagination token; coverage is incomplete.",
    "invalid_response": "The API response did not match the expected schema.",
    "invalid_items": "Some returned items did not match the expected schema; coverage is incomplete.",
    "malformed_json": "The API response was not valid JSON.",
    "response_too_large": "The API response exceeded the configured size limit.",
    "redirect_refused": "An API redirect was refused; credentials were not forwarded.",
    "authentication_failed": "The API rejected authentication.",
    "access_denied": "The API denied access; inventory visibility was not inferred from this response.",
    "not_found": "The requested API resource was not found.",
    "rate_limited": "The API rate limit prevented completion within the retry budget.",
    "service_unavailable": "The API was unavailable within the retry budget.",
    "request_rejected": "The API rejected the request.",
    "transport_error": "The API request could not be completed.",
    "inventory_not_public": "The unauthenticated visibility check did not permit public inventory access.",
    "visibility_unavailable": "Public inventory visibility could not be verified; no authenticated inventory request was made.",
    "retry_wait_limit": "The required request cooldown exceeded the bounded wait budget.",
}


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def stable_id(value: Any) -> str:
    """Keep exact integer IDs; never accept floats, booleans, or exponent notation."""
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise ValueError("Expected a positive integer Roblox ID")
    text = str(value)
    if not re.fullmatch(r"[0-9]{1,20}", text) or not 0 < int(text) < 2**63:
        raise ValueError("Expected a positive integer Roblox ID")
    return str(int(text))


def timestamp(value: Any) -> str | None:
    if not isinstance(value, str) or len(value) > 64:
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None or parsed.utcoffset() is None:
            return None
        return parsed.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")
    except (ValueError, OverflowError):
        return None


def inventory_url(user_id: str, page_token: str | None = None) -> str:
    params = {"filter": "badges=true", "maxPageSize": "100"}
    if page_token:
        params["pageToken"] = page_token
    return f"https://apis.roblox.com/cloud/v2/users/{stable_id(user_id)}/inventory-items?{urllib.parse.urlencode(params)}"


def visibility_url(user_id: str) -> str:
    return f"https://inventory.roblox.com/v1/users/{stable_id(user_id)}/can-view-inventory"


def catalog_url(cursor: str | None = None) -> str:
    params = {"limit": "100", "sortOrder": "Asc"}
    if cursor:
        params["cursor"] = cursor
    return f"https://badges.roblox.com/v1/universes/{UNIVERSE_ID}/badges?{urllib.parse.urlencode(params)}"


def validate_url(url: str, authenticated: bool) -> None:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or parsed.fragment or parsed.username or parsed.password or parsed.port:
        raise ValueError("Only fixed official API requests are supported")
    query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True, strict_parsing=True)
    if authenticated:
        allowed = (
            parsed.netloc == "apis.roblox.com"
            and re.fullmatch(r"/cloud/v2/users/[1-9][0-9]*/inventory-items", parsed.path)
            and query.get("filter") == ["badges=true"]
            and query.get("maxPageSize") == ["100"]
            and set(query) <= {"filter", "maxPageSize", "pageToken"}
            and len(query.get("pageToken", [""])) == 1
        )
    else:
        allowed = (
            parsed.netloc == "inventory.roblox.com"
            and re.fullmatch(r"/v1/users/[1-9][0-9]*/can-view-inventory", parsed.path)
            and not query
        ) or (
            parsed.netloc == "badges.roblox.com"
            and parsed.path == f"/v1/universes/{UNIVERSE_ID}/badges"
            and query.get("limit") == ["100"]
            and query.get("sortOrder") == ["Asc"]
            and set(query) <= {"limit", "sortOrder", "cursor"}
            and len(query.get("cursor", [""])) == 1
        )
    if not allowed:
        raise ValueError("Only fixed official API requests are supported")


def retry_delay(headers: dict[str, str], wall_time: float) -> float | None:
    delays = []
    for key in ("retry-after", "x-ratelimit-reset"):
        value = headers.get(key)
        if not value:
            continue
        try:
            number = float(value)
            if math.isfinite(number):
                delays.append(max(0.0, number))
                continue
        except (ValueError, TypeError):
            pass
        if key == "retry-after":
            try:
                date = email.utils.parsedate_to_datetime(value)
                if date.tzinfo is None:
                    date = date.replace(tzinfo=dt.timezone.utc)
                delays.append(max(0.0, date.timestamp() - wall_time))
            except (ValueError, TypeError, OverflowError):
                pass
    return max(delays) if delays else None


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@dataclass
class Result:
    status: int | None
    fetched_at: str | None
    payload: Any = None
    reason: str | None = None
    attempted: bool = True

    @property
    def ok(self) -> bool:
        return self.status == 200 and self.reason is None


def http_reason(status: int) -> str:
    if 300 <= status < 400:
        return "redirect_refused"
    return {401: "authentication_failed", 403: "access_denied", 404: "not_found", 429: "rate_limited"}.get(
        status, "service_unavailable" if status >= 500 else "request_rejected"
    )


class ApiClient:
    def __init__(self, *, environ=None, max_requests=200, requests_per_minute=60.0,
                 attempts=3, timeout=15.0, max_retry_wait=30.0, opener=None,
                 sleep=time.sleep, monotonic=time.monotonic, wall_time=time.time, now=utc_now):
        if not 1 <= max_requests <= 10_000 or not 1 <= attempts <= 3:
            raise ValueError("Request and retry limits are outside the supported bounds")
        if not 0 < requests_per_minute <= 60 or not 0 < timeout <= 60 or not 0 <= max_retry_wait <= 60:
            raise ValueError("Request pacing and timeout values are outside the supported bounds")
        key = (os.environ if environ is None else environ).get(KEY_ENV, "")
        self._key = key.strip() if isinstance(key, str) else ""
        self.configuration_reason = None
        if not self._key:
            self.configuration_reason = "not_configured"
        elif any(ord(char) < 33 or ord(char) > 126 for char in self._key):
            self.configuration_reason = "configuration_invalid"
        self.max_requests, self.request_count = max_requests, 0
        self.interval = 60.0 / requests_per_minute
        self.attempts, self.timeout, self.max_retry_wait = attempts, timeout, max_retry_wait
        self.opener = opener or urllib.request.build_opener(NoRedirects())
        self.sleep, self.monotonic, self.wall_time, self.now = sleep, monotonic, wall_time, now
        self.next_allowed = 0.0

    @property
    def configured(self) -> bool:
        return self.configuration_reason is None

    def wait(self, duration: float) -> None:
        while duration > 0:
            chunk = min(duration, 30.0)
            self.sleep(chunk)
            duration -= chunk

    def request(self, url: str, *, authenticated=False) -> Result:
        validate_url(url, authenticated)
        # Even the public catalog is not fetched in an unconfigured review run.
        if not self.configured:
            return Result(None, None, reason=self.configuration_reason, attempted=False)
        waited = 0.0
        last = None
        for attempt in range(self.attempts):
            if self.request_count >= self.max_requests:
                return Result(last.status if last else None, last.fetched_at if last else None,
                              reason="request_limit", attempted=last is not None)
            gate = max(0.0, self.next_allowed - self.monotonic())
            if gate > self.max_retry_wait - waited:
                return last or Result(None, None, reason="retry_wait_limit", attempted=False)
            self.wait(gate)
            waited += gate
            self.next_allowed = self.monotonic() + self.interval
            headers = {"Accept": "application/json", "User-Agent": "LeaderboardLedger-BadgeReview/1.0"}
            if authenticated:
                headers["x-api-key"] = self._key
            request = urllib.request.Request(url, headers=headers, method="GET")
            self.request_count += 1
            response_headers = {}
            try:
                with self.opener.open(request, timeout=self.timeout) as response:
                    status = response.status
                    response_headers = {key.lower(): value for key, value in response.headers.items()}
                    # Never store or inspect error bodies; they may echo credentials.
                    raw = response.read(MAX_RESPONSE_BYTES + 1) if status == 200 else None
                if status != 200:
                    result = Result(status, self.now(), reason=http_reason(status))
                elif len(raw) > MAX_RESPONSE_BYTES:
                    result = Result(status, self.now(), reason="response_too_large")
                else:
                    try:
                        result = Result(status, self.now(), json.loads(raw))
                    except (ValueError, UnicodeError):
                        result = Result(status, self.now(), reason="malformed_json")
            except urllib.error.HTTPError as exc:
                response_headers = {key.lower(): value for key, value in exc.headers.items()} if exc.headers else {}
                result = Result(exc.code, self.now(), reason=http_reason(exc.code))
                exc.close()
            except (urllib.error.URLError, TimeoutError, OSError, ValueError):
                result = Result(None, None, reason="transport_error")
            last = result
            delay = retry_delay(response_headers, self.wall_time())
            try:
                exhausted = float(response_headers.get("x-ratelimit-remaining", "1")) <= 0
            except (ValueError, TypeError):
                exhausted = False
            if delay is not None and (exhausted or result.status == 429):
                self.next_allowed = max(self.next_allowed, self.monotonic() + delay + 0.05)
            if result.ok or result.reason not in {"transport_error", "rate_limited", "service_unavailable"}:
                return result
            if attempt + 1 == self.attempts:
                return result
            pause = max(2.0 ** attempt, delay + 0.05 if delay is not None else 0.0)
            if pause > self.max_retry_wait - waited:
                return result
            self.wait(pause)
            waited += pause
        raise AssertionError("At least one request attempt is required")


def record(source_url: str, now: str) -> dict:
    return {
        "status": "unavailable", "items": [], "checked_at": now, "fetched_at": None,
        "source_url": source_url, "attempted": False, "pages_fetched": 0,
        "http_status": None, "reason": "not_attempted", "error": None,
    }


def finish(record_: dict, client: ApiClient, reason: str | None = None, *, status: str | None = None) -> dict:
    record_["checked_at"] = client.now()
    record_["reason"] = reason or "exhausted"
    record_["error"] = SAFE_ERRORS.get(reason) if reason else None
    if status:
        record_["status"] = status
    elif reason is None:
        record_["status"] = "complete"
    elif reason in {"not_configured", "configuration_invalid"}:
        record_["status"] = "not_configured"
    elif record_["pages_fetched"]:
        record_["status"] = "partial"
    else:
        record_["status"] = "unavailable"
    return record_


def next_token(payload: dict, key: str) -> str | None:
    value = payload.get(key)
    if value is None or value == "":
        return None
    if not isinstance(value, str) or len(value) > 4096 or any(ord(char) < 32 for char in value):
        raise ValueError("Invalid pagination token")
    if len(urllib.parse.quote(value, safe="")) > 7900:
        raise ValueError("Invalid pagination token")
    return value


def collect_badges(client: ApiClient, user_id: str, *, max_pages=10) -> dict:
    user_id = stable_id(user_id)
    if not 1 <= max_pages <= 100:
        raise ValueError("Page limit must be between 1 and 100")
    output = record(inventory_url(user_id), client.now())
    visibility = {
        "source_url": visibility_url(user_id), "checked_at": client.now(),
        "http_status": None, "can_view": None, "status": "unavailable",
        "attempted": False, "reason": "not_attempted",
    }
    output["public_visibility"] = visibility
    if not client.configured:
        visibility.update(status="not_configured", reason=client.configuration_reason)
        return finish(output, client, client.configuration_reason)
    public = client.request(visibility_url(user_id))
    visibility.update(checked_at=client.now(), http_status=public.status,
                      attempted=public.attempted, reason=public.reason)
    if not public.ok:
        return finish(output, client, "request_limit" if public.reason == "request_limit" else "visibility_unavailable")
    if not isinstance(public.payload, dict) or type(public.payload.get("canView")) is not bool or {"error", "errors", "code"} & set(public.payload):
        visibility["reason"] = "invalid_response"
        return finish(output, client, "visibility_unavailable")
    visibility.update(status="complete", can_view=public.payload["canView"], reason="observed")
    if public.payload["canView"] is not True:
        return finish(output, client, "inventory_not_public")

    token, tokens, seen_ids = None, set(), set()
    invalid_items = False
    for _ in range(max_pages):
        page_source_url = inventory_url(user_id, token)
        response = client.request(page_source_url, authenticated=True)
        output["attempted"] = output["attempted"] or response.attempted
        output["http_status"] = response.status
        if not response.ok:
            return finish(output, client, response.reason)
        payload = response.payload
        # The protobuf JSON schema permits omitted empty arrays. An unrelated
        # object or an embedded error object must not become zero ownership.
        if not isinstance(payload, dict) or (
            "inventoryItems" not in payload and set(payload) - {"nextPageToken"}
        ) or {"error", "errors", "code"} & set(payload) or not isinstance(payload.get("inventoryItems", []), list):
            return finish(output, client, "invalid_response")
        items = payload.get("inventoryItems", [])
        output["pages_fetched"] += 1
        output["fetched_at"] = response.fetched_at
        for item in items:
            details = item.get("badgeDetails") if isinstance(item, dict) else None
            badge_id = details.get("badgeId") if isinstance(details, dict) else None
            try:
                if not isinstance(badge_id, str):
                    raise ValueError("Expected a badge ID string")
                badge_id = stable_id(badge_id)
            except ValueError:
                invalid_items = True
                continue
            if badge_id not in seen_ids:
                awarded_at = timestamp(item.get("addTime"))
                if awarded_at and dt.datetime.fromisoformat(awarded_at.replace("Z", "+00:00")) > dt.datetime.fromisoformat(response.fetched_at.replace("Z", "+00:00")):
                    awarded_at = None
                output["items"].append({
                    "id": badge_id, "awarded_at": awarded_at,
                    "observed_at": response.fetched_at, "source_url": page_source_url,
                })
                seen_ids.add(badge_id)
        try:
            token = next_token(payload, "nextPageToken")
        except ValueError:
            return finish(output, client, "invalid_page_token")
        if token and client._key in token:
            return finish(output, client, "invalid_page_token")
        if token is None:
            return finish(output, client, "invalid_items" if invalid_items else None)
        if not items:
            return finish(output, client, "empty_page_with_token")
        if token in tokens:
            return finish(output, client, "repeated_page_token")
        tokens.add(token)
    return finish(output, client, "page_limit")


def collect_catalog(client: ApiClient, *, max_pages=10) -> dict:
    if not 1 <= max_pages <= 100:
        raise ValueError("Page limit must be between 1 and 100")
    output = record(catalog_url(), client.now())
    output.update(universe_id=UNIVERSE_ID, name="Fisch")
    if not client.configured:
        return finish(output, client, client.configuration_reason)
    token, tokens, seen_ids = None, set(), set()
    invalid_items = False
    for _ in range(max_pages):
        response = client.request(catalog_url(token))
        output["attempted"] = output["attempted"] or response.attempted
        output["http_status"] = response.status
        if not response.ok:
            return finish(output, client, response.reason)
        payload = response.payload
        if not isinstance(payload, dict) or {"error", "errors", "code"} & set(payload) or not isinstance(payload.get("data"), list):
            return finish(output, client, "invalid_response")
        output["pages_fetched"] += 1
        output["fetched_at"] = response.fetched_at
        for item in payload["data"]:
            try:
                badge_id = stable_id(item.get("id")) if isinstance(item, dict) else None
                if badge_id is None or not isinstance(item.get("name"), str) or len(item["name"]) > 300:
                    raise ValueError("Invalid catalog item")
                awarding = item.get("awardingUniverse")
                if isinstance(awarding, dict) and stable_id(awarding.get("id")) != UNIVERSE_ID:
                    raise ValueError("Unexpected awarding universe")
            except ValueError:
                invalid_items = True
                continue
            if badge_id not in seen_ids:
                output["items"].append({"id": badge_id, "name": item["name"]})
                seen_ids.add(badge_id)
        try:
            token = next_token(payload, "nextPageCursor")
        except ValueError:
            return finish(output, client, "invalid_page_token")
        if token and client._key in token:
            return finish(output, client, "invalid_page_token")
        if token is None:
            return finish(output, client, "invalid_items" if invalid_items else None)
        if not payload["data"]:
            return finish(output, client, "empty_page_with_token")
        if token in tokens:
            return finish(output, client, "repeated_page_token")
        tokens.add(token)
    return finish(output, client, "page_limit")


def select_ids(ledger: dict, snapshot: dict, explicit: list[str] | None = None, *, max_accounts=100) -> list[str]:
    if not 1 <= max_accounts <= 100:
        raise ValueError("Account limit must be between 1 and 100")
    checkpoints = ledger.get("checkpoints", [])
    latest = max((cp for cp in checkpoints if isinstance(cp, dict)), key=lambda cp: (cp.get("at", ""), cp.get("id", "")), default={})
    observations = [row for row in ledger.get("observations", []) if isinstance(row, dict) and row.get("checkpoint") == latest.get("id")]
    observations.sort(key=lambda row: row.get("rank") if isinstance(row.get("rank"), int) else 100_000)
    candidates = [row.get("key", "").removeprefix("id:") for row in observations if isinstance(row.get("key"), str) and row["key"].startswith("id:")]
    candidates += [row.get("roblox_id") for row in ledger.get("players", []) if isinstance(row, dict)]
    candidates += [row.get("id") for row in snapshot.get("accounts", []) if isinstance(row, dict)]
    nodes = snapshot.get("network_nodes", [])
    if explicit:
        candidates += [row.get("id") for row in nodes if isinstance(row, dict)]
        candidates += [row.get("key", "").removeprefix("id:") for row in ledger.get("observations", [])
                       if isinstance(row, dict) and isinstance(row.get("key"), str) and row["key"].startswith("id:")]
        known_ids = set()
        for value in candidates:
            try:
                known_ids.add(stable_id(value))
            except ValueError:
                continue
        ids = list(dict.fromkeys(stable_id(value) for value in explicit))
        if len(ids) > max_accounts:
            raise ValueError("Explicit user IDs exceed the account limit")
        if not set(ids) <= known_ids:
            raise ValueError("Explicit user IDs must be present in the saved ledger or network")
        return ids
    ids = []
    for value in candidates:
        try:
            user_id = stable_id(value)
        except ValueError:
            continue
        if user_id not in ids:
            ids.append(user_id)
            if len(ids) == max_accounts:
                break
    return ids


def collect_snapshot(client: ApiClient, user_ids: list[str], *, max_pages=10) -> dict:
    ids = list(dict.fromkeys(stable_id(value) for value in user_ids))
    if len(ids) > 100:
        raise ValueError("A review run is limited to 100 accounts")
    catalog = collect_catalog(client, max_pages=max_pages)
    accounts = [{"id": user_id, "badges": collect_badges(client, user_id, max_pages=max_pages)} for user_id in ids]
    return {
        "schema_version": 1, "source": SOURCE, "generated_at": client.now(),
        "accounts": accounts, "catalog": catalog,
        "notes": [
            "Public inventories only: each authenticated inventory scan requires an unauthenticated canView=true result.",
            "Complete means pagination was exhausted. Partial items are positive observations only; unavailable and not_configured do not mean zero badges.",
            "Badge ownership, timing, and catalog membership are descriptive observations, not social edges or evidence of automation.",
            f"Bounded review run: {len(ids)} accounts; at most {max_pages} pages per collection and {client.max_requests} total requests, including retries and visibility checks.",
            f"Requests made: {client.request_count}.",
        ],
    }


def read_json(path: Path) -> dict:
    if not path.exists():
        return {}
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError("Input must be a JSON object")
    return value


def write_new(path: Path, payload: dict) -> None:
    """Exclusive creation prevents a failed refresh from erasing saved evidence."""
    serialized = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8") as stream:
        stream.write(serialized)


class SafeArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        # argparse normally echoes unknown arguments or invalid values. A user
        # may mistakenly pass a key on the command line; never echo it back.
        self.print_usage(sys.stderr)
        self.exit(2, "Invalid command line or existing output path. Use --help for supported options; credentials must come from the environment.\n")


def main(argv=None) -> int:
    parser = SafeArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", type=Path, default=ROOT / "site/network-data.json")
    parser.add_argument("--ledger", type=Path, default=ROOT / "site/data.json")
    parser.add_argument("--output", type=Path, required=True, help="New review artifact path; existing files are never overwritten")
    parser.add_argument("--user-id", action="append", default=[], help="Saved exact Roblox ID from the ledger or network; repeat to limit the review run")
    parser.add_argument("--max-accounts", type=int, default=100)
    parser.add_argument("--max-pages", type=int, default=10)
    parser.add_argument("--max-requests", type=int, default=200)
    parser.add_argument("--requests-per-minute", type=float, default=60.0)
    args = parser.parse_args(argv)
    if args.output.exists():
        parser.error("Output already exists; choose a new review artifact path")
    try:
        client = ApiClient(max_requests=args.max_requests, requests_per_minute=args.requests_per_minute)
        ids = select_ids(read_json(args.ledger), read_json(args.snapshot), args.user_id, max_accounts=args.max_accounts)
        payload = collect_snapshot(client, ids, max_pages=args.max_pages)
        write_new(args.output, payload)
    except (ValueError, OSError, json.JSONDecodeError):
        # Do not print exception values: headers or response content can contain secrets.
        print("Badge review could not be created. Check input files, output path, and bounded options.", file=sys.stderr)
        return 2
    counts = {status: sum(account["badges"]["status"] == status for account in payload["accounts"])
              for status in ("complete", "partial", "unavailable", "not_configured")}
    print(f"Badge review created: {len(ids)} accounts; {client.request_count} requests; "
          + ", ".join(f"{count} {status}" for status, count in counts.items()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
