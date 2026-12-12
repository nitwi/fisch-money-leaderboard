"""Offline contracts for the public-only Open Cloud badge review collector."""

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import scan_network_badges as scan


NOW = "2026-12-10T06:00:00Z"
SECRET = "test-only-secret-not-a-real-key"


class Clock:
    def __init__(self):
        self.value = 0.0
        self.sleeps = []

    def monotonic(self):
        return self.value

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.value += seconds


class Response:
    def __init__(self, payload=None, *, raw=None, status=200, headers=None):
        self.raw = json.dumps(payload).encode() if raw is None else raw
        self.status = status
        self.headers = headers or {}
        self.reads = 0

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self, size=-1):
        self.reads += 1
        return self.raw[:size]


class Opener:
    def __init__(self, responses, clock):
        self.responses = list(responses)
        self.requests = []
        self.starts = []
        self.clock = clock

    def open(self, request, timeout):
        self.requests.append(request)
        self.starts.append(self.clock.monotonic())
        result = self.responses.pop(0)
        if isinstance(result, Exception):
            raise result
        return result


def client(responses=(), **kwargs):
    clock = Clock()
    opener = Opener(responses, clock)
    result = scan.ApiClient(
        opener=opener, sleep=clock.sleep, monotonic=clock.monotonic,
        wall_time=lambda: 1_000, now=lambda: NOW,
        environ=kwargs.pop("environ", {scan.KEY_ENV: SECRET}), **kwargs,
    )
    return result, opener, clock


def public():
    return Response({"canView": True})


def badge(badge_id="9007199254740993", awarded="2026-12-09T23:33:48-06:00"):
    return {"badgeDetails": {"badgeId": badge_id}, "addTime": awarded}


def page(items=None, token=None):
    value = {"inventoryItems": [badge()] if items is None else items}
    if token is not None:
        value["nextPageToken"] = token
    return Response(value)


class BadgeIdentityTests(unittest.TestCase):
    def test_ids_are_exact_without_float_or_boolean_coercion(self):
        self.assertEqual(scan.stable_id("9007199254740993"), "9007199254740993")
        self.assertEqual(scan.stable_id(9007199254740993), "9007199254740993")
        self.assertEqual(scan.stable_id("00042"), "42")
        for value in (True, False, None, 0, -1, 1.0, "1e3", "1/2", " 42", str(2**63), "١٢"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                scan.stable_id(value)

    def test_award_dates_are_optional_and_normalized_to_utc(self):
        self.assertEqual(scan.timestamp("2026-12-09T23:33:48-06:00"), "2026-12-10T05:33:48Z")
        self.assertEqual(scan.timestamp("2026-12-10T05:33:48.123Z"), "2026-12-10T05:33:48.123000Z")
        for value in (None, "", SECRET, "2026-12-10", "2026-12-10T05:33:48", [], 123):
            with self.subTest(value=value):
                self.assertIsNone(scan.timestamp(value))

    def test_current_ledger_ids_precede_cached_ids_and_limits_are_explicit(self):
        ledger = {
            "checkpoints": [{"id": "old", "at": "2026-12-08"}, {"id": "new", "at": "2026-12-10"}],
            "observations": [
                {"checkpoint": "new", "rank": 3, "key": "id:9"},
                {"checkpoint": "new", "rank": 1, "key": "id:7"},
                {"checkpoint": "old", "rank": 1, "key": "id:8"},
            ],
            "players": [{"roblox_id": "8"}, {"roblox_id": "7"}, {"roblox_id": None}],
        }
        snapshot = {"accounts": [{"id": "10"}, {"id": "8"}, {"id": "bad"}], "network_nodes": [{"id": "11"}]}
        self.assertEqual(scan.select_ids(ledger, snapshot), ["7", "9", "8", "10"])
        self.assertEqual(scan.select_ids(ledger, snapshot, max_accounts=2), ["7", "9"])
        self.assertEqual(scan.select_ids(ledger, snapshot, ["0010", "10", "11"]), ["10", "11"])
        with self.assertRaises(ValueError):
            scan.select_ids(ledger, snapshot, ["10", "11"], max_accounts=1)
        with self.assertRaises(ValueError):
            scan.select_ids(ledger, snapshot, ["12"])


class CredentialBoundaryTests(unittest.TestCase):
    def test_no_key_means_zero_network_for_accounts_and_catalog(self):
        api, opener, clock = client(environ={})
        result = scan.collect_snapshot(api, ["7", "9007199254740993"])
        self.assertEqual(opener.requests, [])
        self.assertEqual(clock.sleeps, [])
        self.assertEqual(api.request_count, 0)
        for item in [result["catalog"]] + [row["badges"] for row in result["accounts"]]:
            self.assertEqual(item["status"], "not_configured")
            self.assertFalse(item["attempted"])
            self.assertIsNone(item["fetched_at"])
            self.assertIsNone(item["http_status"])
            self.assertNotIn("total_count", item)

    def test_key_only_comes_from_named_environment_variable(self):
        api, opener, _ = client(environ={"ROBLOX_API_KEY": SECRET, "ROBLOSECURITY": SECRET})
        self.assertFalse(api.configured)
        scan.collect_badges(api, "7")
        self.assertEqual(opener.requests, [])
        invalid, _, _ = client(environ={scan.KEY_ENV: "invalid\r\nheader"})
        self.assertEqual(scan.collect_badges(invalid, "7")["reason"], "configuration_invalid")

    def test_key_is_sent_only_after_anonymous_visibility_check(self):
        api, opener, _ = client([public(), page()])
        result = scan.collect_badges(api, "7")
        self.assertEqual(result["status"], "complete")
        self.assertEqual(len(opener.requests), 2)
        before, after = [{key.lower(): value for key, value in req.header_items()} for req in opener.requests]
        self.assertNotIn("x-api-key", before)
        self.assertEqual(after["x-api-key"], SECRET)
        self.assertNotIn("cookie", before)
        self.assertNotIn("cookie", after)
        self.assertEqual(opener.requests[0].full_url, scan.visibility_url("7"))
        self.assertEqual(opener.requests[1].full_url, scan.inventory_url("7"))
        self.assertNotIn(SECRET, json.dumps(result))
        self.assertEqual(result["public_visibility"], {
            "source_url": scan.visibility_url("7"), "checked_at": NOW, "http_status": 200,
            "can_view": True, "status": "complete", "attempted": True, "reason": "observed",
        })

    def test_private_and_unknown_visibility_never_trigger_authenticated_request(self):
        for response in [Response({"canView": False}), Response({"canView": "true"}), Response({}),
                         Response(None), Response({}, status=403), Response({}, status=401)]:
            with self.subTest(response=response):
                api, opener, _ = client([response])
                result = scan.collect_badges(api, "7")
                self.assertEqual(result["status"], "unavailable")
                self.assertEqual(len(opener.requests), 1)
                self.assertNotIn("X-api-key", dict(opener.requests[0].header_items()))
                self.assertEqual(result["items"], [])
                self.assertIsNone(result["fetched_at"])
                self.assertEqual(result["pages_fetched"], 0)
                self.assertNotIn("total_count", result)
                self.assertFalse(result["attempted"])
                self.assertIsNone(result["http_status"])
                self.assertTrue(result["public_visibility"]["attempted"])
        private, _, _ = client([Response({"canView": False})])
        self.assertEqual(scan.collect_badges(private, "7")["reason"], "inventory_not_public")

    def test_redirect_is_refused_without_any_followup_or_body_read(self):
        redirect = Response({"secret": SECRET}, status=302, headers={"Location": "https://example.com/"})
        api, opener, _ = client([public(), redirect])
        result = scan.collect_badges(api, "7")
        self.assertEqual(result["reason"], "redirect_refused")
        self.assertEqual(len(opener.requests), 2)
        self.assertEqual(redirect.reads, 0)
        self.assertNotIn(SECRET, json.dumps(result))
        request = urllib.request.Request(scan.inventory_url("7"), headers={"x-api-key": SECRET})
        self.assertIsNone(scan.NoRedirects().redirect_request(request, None, 302, "Found", {}, "https://example.com/"))
        self.assertIsNone(scan.NoRedirects().redirect_request(request, None, 302, "Found", {}, scan.inventory_url("8")))

    def test_fixed_url_allowlist_rejects_key_leak_and_unrequested_routes(self):
        api, opener, _ = client([])
        bad = [
            ("https://example.com/cloud/v2/users/7/inventory-items?filter=badges%3Dtrue&maxPageSize=100", True),
            (scan.visibility_url("7"), True),
            (scan.catalog_url(), True),
            (scan.inventory_url("7"), False),
            (scan.inventory_url("7").replace("https://", "http://"), True),
            (scan.inventory_url("7") + "&filter=assetIds%3D1", True),
            (scan.inventory_url("7") + "#fragment", True),
            (scan.inventory_url("7").replace("apis.roblox.com", "apis.roblox.com:443"), True),
            (scan.inventory_url("7").replace("apis.roblox.com", "attacker@apis.roblox.com"), True),
            ("https://badges.roblox.com/v1/users/7/badges", False),
        ]
        for url, auth in bad:
            with self.subTest(url=url), self.assertRaises(ValueError):
                api.request(url, authenticated=auth)
        self.assertEqual(opener.requests, [])

    def test_error_payload_and_exception_values_never_reach_output(self):
        error = urllib.error.HTTPError(scan.inventory_url("7"), 403, SECRET, {}, io.BytesIO(SECRET.encode()))
        api, _, _ = client([public(), error])
        result = scan.collect_badges(api, "7")
        self.assertEqual(result["reason"], "access_denied")
        self.assertNotIn(SECRET, json.dumps(result))
        failed, _, _ = client([public(), urllib.error.URLError(SECRET)], attempts=1)
        result = scan.collect_badges(failed, "7")
        self.assertEqual(result["reason"], "transport_error")
        self.assertNotIn(SECRET, json.dumps(result))


class CoverageTests(unittest.TestCase):
    def test_inventory_pagination_preserves_query_ids_dates_and_deduplicates(self):
        api, opener, _ = client([
            public(), page([badge(), badge("12", None)], "a b/&"),
            page([badge(), badge("13", "not-a-date")], ""),
        ])
        result = scan.collect_badges(api, "7")
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["pages_fetched"], 2)
        self.assertEqual([row["id"] for row in result["items"]], ["9007199254740993", "12", "13"])
        self.assertEqual(result["items"][0]["awarded_at"], "2026-12-10T05:33:48Z")
        self.assertIsNone(result["items"][1]["awarded_at"])
        self.assertIsNone(result["items"][2]["awarded_at"])
        for item in result["items"]:
            self.assertEqual(item["observed_at"], NOW)
        self.assertEqual(result["items"][0]["source_url"], scan.inventory_url("7"))
        self.assertEqual(result["items"][2]["source_url"], scan.inventory_url("7", "a b/&"))
        one = urllib.parse.parse_qs(urllib.parse.urlsplit(opener.requests[1].full_url).query)
        two = urllib.parse.parse_qs(urllib.parse.urlsplit(opener.requests[2].full_url).query)
        self.assertEqual(two.pop("pageToken"), ["a b/&"])
        self.assertEqual(one, two)

    def test_omitted_optional_empty_array_is_valid_but_unrelated_payload_is_not(self):
        for payload in ({}, {"inventoryItems": []}, {"nextPageToken": ""}):
            api, _, _ = client([public(), Response(payload)])
            result = scan.collect_badges(api, "7")
            self.assertEqual(result["status"], "complete")
            self.assertEqual(result["items"], [])
            self.assertEqual(result["pages_fetched"], 1)
        for payload in (None, [], {"data": []}, {"inventoryItems": {}}, {"errors": [{"message": SECRET}]}, {"inventoryItems": [], "errors": [SECRET]}):
            api, _, _ = client([public(), Response(payload)])
            result = scan.collect_badges(api, "7")
            self.assertEqual(result["status"], "unavailable")
            self.assertEqual(result["reason"], "invalid_response")
            self.assertNotIn(SECRET, json.dumps(result))

    def test_only_badge_details_ids_are_accepted_and_malformed_items_are_partial(self):
        api, _, _ = client([public(), page([
            badge("7"), {"id": "8"}, {"assetDetails": {"assetId": "9"}},
            {"badgeDetails": {"badgeId": 10}}, {"badgeDetails": {"badgeId": "bad"}}, None,
        ])])
        result = scan.collect_badges(api, "7")
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["reason"], "invalid_items")
        self.assertEqual([row["id"] for row in result["items"]], ["7"])

    def test_empty_terminal_page_is_complete_but_empty_continuation_is_partial(self):
        api, _, _ = client([public(), page(token="next"), page([], "")])
        complete = scan.collect_badges(api, "7")
        self.assertEqual(complete["status"], "complete")
        self.assertEqual(complete["pages_fetched"], 2)
        api, _, _ = client([public(), page([], "next")])
        partial = scan.collect_badges(api, "7")
        self.assertEqual(partial["status"], "partial")
        self.assertEqual(partial["reason"], "empty_page_with_token")

    def test_repeated_and_invalid_tokens_cannot_claim_exhaustive_coverage(self):
        api, opener, _ = client([public(), page(token="again"), page([badge("8")], "again")])
        result = scan.collect_badges(api, "7")
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["reason"], "repeated_page_token")
        self.assertEqual(len(opener.requests), 3)
        for token in (True, 7, [], "x" * 4097, "/" * 4096, "bad\nvalue", SECRET):
            api, _, _ = client([public(), page(token=token)])
            result = scan.collect_badges(api, "7")
            self.assertEqual(result["status"], "partial")
            self.assertEqual(result["reason"], "invalid_page_token")

    def test_page_and_shared_request_caps_preserve_partial_positives(self):
        api, opener, _ = client([public(), page(token="next")])
        result = scan.collect_badges(api, "7", max_pages=1)
        self.assertEqual(result["reason"], "page_limit")
        self.assertEqual(result["status"], "partial")
        self.assertEqual(len(result["items"]), 1)
        api, opener, _ = client([public(), page(token="next")], max_requests=2)
        result = scan.collect_badges(api, "7")
        self.assertEqual(result["reason"], "request_limit")
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["pages_fetched"], 1)
        self.assertEqual(len(opener.requests), 2)
        api, opener, _ = client([public()], max_requests=1)
        result = scan.collect_badges(api, "7")
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["pages_fetched"], 0)
        self.assertEqual(result["reason"], "request_limit")

    def test_future_award_time_is_unknown_without_losing_verified_ownership(self):
        api, _, _ = client([public(), page([badge("7", "2026-12-11T00:00:00Z")])])
        result = scan.collect_badges(api, "7")
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["items"][0]["id"], "7")
        self.assertIsNone(result["items"][0]["awarded_at"])

    def test_mid_scan_failure_keeps_observed_items_without_claiming_absence(self):
        api, _, _ = client([public(), page(token="next"), Response({}, status=403)])
        result = scan.collect_badges(api, "7")
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["reason"], "access_denied")
        self.assertEqual(len(result["items"]), 1)
        self.assertEqual(result["fetched_at"], NOW)
        self.assertEqual(result["http_status"], 403)
        self.assertNotIn("total_count", result)

    def test_initial_http_failures_and_malformed_json_do_not_become_zero_counts(self):
        for status, reason in [(400, "request_rejected"), (401, "authentication_failed"),
                               (403, "access_denied"), (404, "not_found"),
                               (429, "rate_limited"), (503, "service_unavailable")]:
            api, _, _ = client([public(), Response({"secret": SECRET}, status=status)], attempts=1)
            result = scan.collect_badges(api, "7")
            self.assertEqual(result["status"], "unavailable")
            self.assertEqual(result["reason"], reason)
            self.assertEqual(result["http_status"], status)
            self.assertIsNone(result["fetched_at"])
            self.assertNotIn(SECRET, json.dumps(result))
        api, _, _ = client([public(), Response(raw=b"not-json")])
        self.assertEqual(scan.collect_badges(api, "7")["reason"], "malformed_json")
        api, _, _ = client([public(), Response(raw=b"x" * (scan.MAX_RESPONSE_BYTES + 1))])
        self.assertEqual(scan.collect_badges(api, "7")["reason"], "response_too_large")


class PacingAndCatalogTests(unittest.TestCase):
    def test_every_attempt_is_paced_to_at_most_sixty_per_minute(self):
        api, opener, _ = client([public(), page(), Response({"data": []})])
        scan.collect_badges(api, "7")
        scan.collect_catalog(api)
        self.assertEqual(opener.starts, [0.0, 1.0, 2.0])
        with self.assertRaises(ValueError):
            client(requests_per_minute=61)

    def test_retry_after_and_shared_budget_are_respected(self):
        api, opener, clock = client([Response({}, status=429, headers={"Retry-After": "5"}), public()])
        response = api.request(scan.visibility_url("7"))
        self.assertTrue(response.ok)
        self.assertGreaterEqual(opener.starts[1] - opener.starts[0], 5)
        self.assertTrue(all(value <= 30 for value in clock.sleeps))
        api, opener, _ = client([Response({}, status=429, headers={"Retry-After": "120"})])
        response = api.request(scan.visibility_url("7"))
        self.assertEqual(response.reason, "rate_limited")
        self.assertEqual(len(opener.requests), 1)
        api, opener, _ = client([Response({}, status=503)], max_requests=1)
        response = api.request(scan.visibility_url("7"))
        self.assertEqual(response.reason, "request_limit")
        self.assertTrue(response.attempted)
        self.assertEqual(len(opener.requests), 1)

    def test_retry_delay_supports_dates_and_rejects_nonfinite_values(self):
        self.assertEqual(scan.retry_delay({"retry-after": "Thu, 01 Jan 1970 00:20:00 GMT"}, 1_000), 200)
        self.assertEqual(scan.retry_delay({"retry-after": "10", "x-ratelimit-reset": "12"}, 1_000), 12)
        self.assertIsNone(scan.retry_delay({"retry-after": "nan"}, 1_000))

    def test_catalog_uses_exact_universe_and_no_credentials_with_cursor_paging(self):
        api, opener, _ = client([
            Response({"data": [{"id": 9007199254740993, "name": "Fisch badge", "awardingUniverse": {"id": 5750914919}}], "nextPageCursor": "next/+"}),
            Response({"data": [{"id": "12", "name": "Second badge"}], "nextPageCursor": None}),
        ])
        result = scan.collect_catalog(api)
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["universe_id"], "5750914919")
        self.assertEqual(result["items"], [{"id": "9007199254740993", "name": "Fisch badge"}, {"id": "12", "name": "Second badge"}])
        for request in opener.requests:
            self.assertNotIn("x-api-key", {key.lower(): val for key, val in request.header_items()})
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(opener.requests[1].full_url).query)
        self.assertEqual(query, {"limit": ["100"], "sortOrder": ["Asc"], "cursor": ["next/+"]})

    def test_catalog_corruption_and_truncation_never_claim_complete(self):
        api, _, _ = client([Response({"data": [{"id": "1", "name": "Wrong game", "awardingUniverse": {"id": 99}}]})])
        result = scan.collect_catalog(api)
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["reason"], "invalid_items")
        self.assertEqual(result["items"], [])
        api, _, _ = client([Response({"data": [{"id": "1", "name": "Badge"}], "nextPageCursor": "next"})])
        self.assertEqual(scan.collect_catalog(api, max_pages=1)["reason"], "page_limit")
        api, _, _ = client([Response({"data": []}, status=403)])
        self.assertEqual(scan.collect_catalog(api)["status"], "unavailable")
        api, _, _ = client([Response({"data": [{"id": "1", "name": "x" * 500}]})])
        oversize = scan.collect_catalog(api)
        self.assertEqual(oversize["status"], "partial")
        self.assertEqual(oversize["items"], [])


class ReviewArtifactTests(unittest.TestCase):
    def test_schema_is_separate_and_no_key_cli_is_successful_without_network(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            snapshot = root / "network.json"
            ledger = root / "ledger.json"
            output = root / "review.json"
            snapshot.write_text(json.dumps({"accounts": [{"id": "7", "friends": {"items": [{"id": "8"}]}}]}))
            ledger.write_text("{}")
            before = snapshot.read_bytes()
            with patch.dict(os.environ, {}, clear=True), patch.object(urllib.request.OpenerDirector, "open", side_effect=AssertionError("Must not request")), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(scan.main(["--snapshot", str(snapshot), "--ledger", str(ledger), "--output", str(output)]), 0)
            payload = json.loads(output.read_text())
            self.assertEqual(payload["schema_version"], 1)
            self.assertEqual(payload["source"], "roblox_open_cloud_inventory")
            self.assertEqual(payload["accounts"][0]["id"], "7")
            self.assertEqual(payload["accounts"][0]["badges"]["status"], "not_configured")
            self.assertEqual(payload["catalog"]["status"], "not_configured")
            self.assertNotIn("friends", json.dumps(payload))
            self.assertEqual(snapshot.read_bytes(), before)

    def test_existing_output_is_never_overwritten_even_on_failed_refresh(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "evidence.json"
            original = b'{"preserve": "evidence"}'
            path.write_bytes(original)
            with self.assertRaises(FileExistsError):
                scan.write_new(path, {"replace": True})
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                scan.main(["--output", str(path)])
            self.assertEqual(path.read_bytes(), original)

    def test_cli_does_not_accept_a_key_argument(self):
        error = io.StringIO()
        with contextlib.redirect_stderr(error), self.assertRaises(SystemExit):
            scan.main(["--output", "/tmp/unused-badge-review.json", "--api-key", SECRET])
        self.assertNotIn(SECRET, error.getvalue())


if __name__ == "__main__":
    unittest.main()
