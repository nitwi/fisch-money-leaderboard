"""All Networker names and profile pictures follow stable verified Roblox IDs."""
import sys
import unittest
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from build_network_profiles import collect, targets, valid_previous, PROFILES_URL, THUMBS_URL

STAMP = "2026-12-04T09:17:00Z"


def node(user_id, name="", **extra):
    return {"id": str(user_id), "username": name, **extra}


class NetworkProfilesTests(unittest.TestCase):
    def test_include_ranked_historical_and_external_neighbors_without_repeating_ids(self):
        snap = {"accounts": [
            node(1, "Archived", friends={"items": [node(2), node(3)]}),
            node(2, "Ledger"), node(5, "Reference"),
        ], "network_nodes": [node(3, "External"), node(4, ""), node(4, "Duplicate")]}
        ledger = {"players": [{"roblox_id": "1"}, {"roblox_id": "2"}]}
        self.assertEqual(targets(snap, ledger), ["1", "2", "3", "4", "5"])

    def test_ledger_identity_and_headshot_win_and_are_not_queried_again(self):
        snap = {"accounts": [node(1, "Stale", headshot="https://tr.rbxcdn.com/old.png")]}
        ledger = {"players": [{"roblox_id": "1", "name": "OldName", "roblox_name": "NewName",
                               "display_name": "Today", "aliases": ["OldName"],
                               "headshot": "https://tr.rbxcdn.com/new.png",
                               "profile_refreshed_at": STAMP, "headshot_refreshed_at": STAMP}]}
        def forbid(*args, **kwargs):
            self.fail("Already refreshed ledger IDs must never be queried again.")
        result = collect(snap, ledger, lookup=forbid, now=STAMP)
        self.assertEqual(result["users"]["1"]["username"], "NewName")
        self.assertEqual(result["users"]["1"]["display_name"], "Today")
        self.assertEqual(result["users"]["1"]["headshot"], "https://tr.rbxcdn.com/new.png")
        self.assertIn("OldName", result["users"]["1"]["aliases"])
        self.assertIn("Stale", result["users"]["1"]["aliases"])
        self.assertFalse(result["refresh_incomplete"])

    def test_public_api_refresh_is_by_exact_id_with_independent_thumbnail(self):
        snap = {"accounts": [node(4, "OldHandle", display_name="Former", headshot="https://tr.rbxcdn.com/old.png")]}
        seen = []
        def lookup(url, body=None):
            seen.append((url, body))
            if url == PROFILES_URL:
                return {"data": [{"id": 4, "name": "FreshHandle", "displayName": "Fresh Display"},
                                 {"id": 999, "name": "Impostor"}]}
            self.assertTrue(url.startswith(THUMBS_URL))
            return {"data": [{"targetId": 4, "state": "Completed",
                              "imageUrl": "https://tr.rbxcdn.com/fresh.png"}]}
        result = collect(snap, {"players": []}, lookup=lookup, now=STAMP)
        person = result["users"]["4"]
        self.assertEqual(person["username"], "FreshHandle")
        self.assertEqual(person["display_name"], "Fresh Display")
        self.assertEqual(person["headshot"], "https://tr.rbxcdn.com/fresh.png")
        self.assertEqual(person["profile_refreshed_at"], STAMP)
        self.assertEqual(person["headshot_refreshed_at"], STAMP)
        self.assertIn("OldHandle", person["aliases"])
        self.assertEqual(len(seen), 2)
        self.assertEqual(seen[0][1]["userIds"], [4])
        self.assertFalse(result["refresh_incomplete"])

    def test_pending_thumbnail_and_blocked_user_lookups_keep_last_known_good(self):
        previous = {"schema_version": 1, "source": "roblox_public_profile_refresh",
                    "users": {"7": {"id": "7", "username": "Previous", "display_name": "Cached",
                                    "headshot": "https://tr.rbxcdn.com/good.png",
                                    "aliases": ["Old"], "headshot_refreshed_at": "2026-12-03T09:17:00Z"}}}
        snap = {"accounts": [node(7, "Snapshot")]}
        def lookup(url, body=None):
            if url == PROFILES_URL:
                raise urllib.error.HTTPError(url, 403, "Forbidden", {}, None)
            return {"data": [{"targetId": 7, "state": "Pending",
                              "imageUrl": "https://tr.rbxcdn.com/incomplete.png"}]}
        out = collect(snap, {"players": []}, previous=previous, lookup=lookup, now=STAMP)
        person = out["users"]["7"]
        self.assertEqual(person["username"], "Previous")
        self.assertEqual(person["headshot"], "https://tr.rbxcdn.com/good.png")
        self.assertEqual(person["headshot_refreshed_at"], "2026-12-03T09:17:00Z")
        self.assertTrue(out["refresh_incomplete"])


    def test_tracked_network_accounts_come_before_external_nodes_under_rate_limits(self):
        # The reference ID is much larger than external IDs; sorting numerically
        # would otherwise starve its daily refresh after a burst rate limit.
        snap = {"accounts": [node(9999999, "Reference")],
                "network_nodes": [node(1000 + i, "") for i in range(250)]}
        calls = []
        def lookup(url, body=None):
            if url == PROFILES_URL:
                calls.append(body["userIds"])
                raise urllib.error.HTTPError(url, 429, "Too Many Requests",
                                             {"Retry-After": "2"}, None)
            return {"data": []}
        result = collect(snap, {"players": []}, lookup=lookup, pause=lambda _: None, now=STAMP)
        self.assertIn(9999999, calls[0])
        self.assertIn("Reference", result["users"]["9999999"]["aliases"])
        self.assertTrue(result["refresh_incomplete"])

    def test_untrusted_previous_record_or_wrong_ids_do_not_override_identity(self):
        self.assertEqual(valid_previous({"schema_version": 1, "source": "wrong", "users": {"8": {"id": "8"}}}), {})
        previous = {"schema_version": 1, "source": "roblox_public_profile_refresh",
                    "users": {"8": {"id": "7", "username": "Bad"},
                              "9": {"id": "9", "username": "<script>", "headshot": "https://evil.example/x"}}}
        self.assertNotIn("8", valid_previous(previous))
        snap = {"accounts": [node(9, "Trusted")]}
        def lookup(url, body=None):
            if url == PROFILES_URL:
                return {"data": [{"id": 999, "name": "WrongUser"}]}
            return {"data": [{"targetId": 9, "state": "Completed", "imageUrl": "https://evil.example/x"}]}
        out = collect(snap, {"players": []}, previous=previous, lookup=lookup, now=STAMP)
        self.assertEqual(out["users"]["9"]["username"], "Trusted")
        self.assertNotIn("headshot", out["users"]["9"])
        self.assertTrue(out["refresh_incomplete"])


if __name__ == "__main__":
    unittest.main()
