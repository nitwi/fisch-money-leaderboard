"""Daily profile updates must preserve identity and last-known-good metadata."""
import copy
import sys
import unittest
import urllib.error
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from resolve_roblox import PROFILES_URL, THUMBS_URL, refresh_profiles


NOW = "2026-12-04T06:15:00Z"
BEFORE = "2026-12-03T06:15:00Z"


def profile(user_id, name=None):
    return {
        "id": user_id,
        "name": name or f"User{user_id}",
        "display_name": f"Previous display {user_id}",
        "headshot": f"https://tr.rbxcdn.com/old-{user_id}.png",
        "profile_refreshed_at": BEFORE,
        "headshot_refreshed_at": BEFORE,
    }


def image(user_id, state="Completed"):
    return {
        "targetId": user_id,
        "state": state,
        "imageUrl": f"https://tr.rbxcdn.com/new-{user_id}.png",
    }


def thumbnail_ids(url):
    query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    return [int(value) for value in query["userIds"][0].split(",")]


class DailyProfileRefreshTests(unittest.TestCase):
    def refresh(self, known, lookup):
        return refresh_profiles(known, lookup=lookup, pause=lambda _: None, now=NOW)

    def test_rename_refreshes_all_aliases_without_changing_stable_id(self):
        known = {"oldname": profile(123, "OldName"), "oldername": profile(123, "OlderName")}
        original = copy.deepcopy(known)
        requests = []

        def lookup(url, body=None):
            requests.append((url, body))
            if url == PROFILES_URL:
                self.assertEqual(body, {"userIds": [123], "excludeBannedUsers": False})
                return {"data": [{"id": 123, "name": "NewName", "displayName": "New Display ✨"}]}
            self.assertTrue(url.startswith(THUMBS_URL + "?"))
            self.assertEqual(thumbnail_ids(url), [123])
            return {"data": [image(123)]}

        updated, summary = self.refresh(known, lookup)
        self.assertEqual(known, original, "Refreshing a profile must not mutate the input snapshot")
        self.assertEqual(set(updated), {"oldname", "oldername", "newname"})
        for alias in ("oldname", "oldername", "newname"):
            self.assertEqual(updated[alias]["id"], 123)
            self.assertEqual(updated[alias]["name"], "NewName")
            self.assertEqual(updated[alias]["display_name"], "New Display ✨")
            self.assertEqual(updated[alias]["headshot"], image(123)["imageUrl"])
            self.assertEqual(updated[alias]["profile_refreshed_at"], NOW)
            self.assertEqual(updated[alias]["headshot_refreshed_at"], NOW)
        self.assertEqual(summary["requested"], 1, "Aliases are one account, not duplicate lookups")
        self.assertEqual(summary["profiles_refreshed"], 1)
        self.assertEqual(summary["headshots_refreshed"], 1)
        self.assertEqual(len(requests), 2)

    def test_every_known_account_is_refreshed_by_id_without_new_screenshot_names(self):
        known = {"user10": profile(10), "user20": profile(20), "user30": profile(30)}
        profile_requests = []
        thumb_requests = []

        def lookup(url, body=None):
            if url == PROFILES_URL:
                profile_requests.extend(body["userIds"])
                return {"data": [
                    {"id": user_id, "name": f"User{user_id}", "displayName": f"Today {user_id}"}
                    for user_id in body["userIds"]
                ]}
            thumb_requests.extend(thumbnail_ids(url))
            return {"data": [image(user_id) for user_id in thumbnail_ids(url)]}

        updated, summary = self.refresh(known, lookup)
        self.assertEqual(sorted(profile_requests), [10, 20, 30])
        self.assertEqual(sorted(thumb_requests), [10, 20, 30])
        self.assertEqual(summary["requested"], 3)
        self.assertEqual(updated["user20"]["display_name"], "Today 20")
        self.assertEqual(updated["user20"]["name"], "User20")

    def test_pending_blocked_missing_or_unsafe_thumbnail_preserves_previous_picture(self):
        for response in (
            {"data": [image(123, "Pending")]},
            {"data": [image(123, "Blocked")]},
            {"data": []},
            {"data": [{"targetId": 123, "state": "Completed", "imageUrl": "https://example.com/fake.png"}]},
            {"data": [{"targetId": 123, "state": "Completed", "imageUrl": "https://tr.rbxcdn.com.evil.test/fake.png"}]},
        ):
            with self.subTest(response=response):
                known = {"user123": profile(123)}

                def lookup(url, body=None):
                    if url == PROFILES_URL:
                        return {"data": [{"id": 123, "name": "User123", "displayName": "Today's display"}]}
                    return response

                updated, summary = self.refresh(known, lookup)
                self.assertEqual(updated["user123"]["headshot"], known["user123"]["headshot"])
                self.assertEqual(updated["user123"]["headshot_refreshed_at"], BEFORE)
                self.assertEqual(updated["user123"]["display_name"], "Today's display")
                self.assertEqual(updated["user123"]["profile_refreshed_at"], NOW)
                self.assertEqual(summary["headshots_refreshed"], 0)

    def test_missing_profile_does_not_remove_identity_and_thumbnail_can_still_refresh(self):
        known = {"user123": profile(123)}

        def lookup(url, body=None):
            return {"data": []} if url == PROFILES_URL else {"data": [image(123)]}

        updated, summary = self.refresh(known, lookup)
        for field in ("id", "name", "display_name", "profile_refreshed_at"):
            self.assertEqual(updated["user123"][field], known["user123"][field])
        self.assertEqual(updated["user123"]["headshot"], image(123)["imageUrl"])
        self.assertEqual(updated["user123"]["headshot_refreshed_at"], NOW)
        self.assertEqual(summary["profiles_refreshed"], 0)
        self.assertEqual(summary["headshots_refreshed"], 1)

    def test_partial_http_failures_do_not_block_other_batches_or_metadata_types(self):
        known = {f"user{i}": profile(i) for i in range(1, 53)}
        profile_batches = []
        thumbnail_batches = []

        def lookup(url, body=None):
            if url == PROFILES_URL:
                ids = body["userIds"]
                profile_batches.append(ids)
                if 1 in ids:
                    raise urllib.error.HTTPError(url, 503, "Temporary profile failure", {}, None)
                return {"data": [{"id": i, "name": f"User{i}", "displayName": f"Updated {i}"} for i in ids]}
            ids = thumbnail_ids(url)
            thumbnail_batches.append(ids)
            if 51 in ids:
                raise urllib.error.HTTPError(url, 429, "Temporary thumbnail rate limit", {}, None)
            return {"data": [image(i) for i in ids]}

        updated, summary = self.refresh(known, lookup)
        self.assertEqual(sorted(i for batch in profile_batches for i in batch), list(range(1, 53)))
        self.assertEqual(sorted(i for batch in thumbnail_batches for i in batch), list(range(1, 53)))
        self.assertTrue(all(1 <= len(batch) <= 50 for batch in profile_batches + thumbnail_batches))
        self.assertEqual(updated["user1"]["display_name"], known["user1"]["display_name"])
        self.assertEqual(updated["user1"]["profile_refreshed_at"], BEFORE)
        self.assertEqual(updated["user1"]["headshot"], image(1)["imageUrl"])
        self.assertEqual(updated["user51"]["display_name"], "Updated 51")
        self.assertEqual(updated["user51"]["profile_refreshed_at"], NOW)
        self.assertEqual(updated["user51"]["headshot"], known["user51"]["headshot"])
        self.assertEqual(updated["user51"]["headshot_refreshed_at"], BEFORE)
        self.assertEqual(summary["requested"], 52)
        self.assertEqual(summary["profiles_refreshed"], 2)
        self.assertEqual(summary["headshots_refreshed"], 50)
        self.assertTrue(summary["errors"])

    def test_wrong_and_malformed_ids_cannot_redirect_known_accounts(self):
        known = {"user1": profile(1), "user2": profile(2)}

        def lookup(url, body=None):
            if url == PROFILES_URL:
                return {"data": [
                    {"id": True, "name": "BooleanImpostor", "displayName": "Wrong"},
                    {"id": "1", "name": "StringImpostor", "displayName": "Wrong"},
                    {"id": 999, "name": "Unrequested", "displayName": "Wrong"},
                    {"id": 2, "name": "invalid username", "displayName": "Wrong"},
                    {"id": -2, "name": "Negative", "displayName": "Wrong"},
                    None, "invalid row",
                ]}
            return {"data": [
                {"targetId": True, "state": "Completed", "imageUrl": image(1)["imageUrl"]},
                {"targetId": "1", "state": "Completed", "imageUrl": image(1)["imageUrl"]},
                image(999),
            ]}

        updated, summary = self.refresh(known, lookup)
        self.assertEqual(updated, known)
        self.assertEqual(summary["profiles_refreshed"], 0)
        self.assertEqual(summary["headshots_refreshed"], 0)

    def test_canonical_alias_collision_never_reassigns_historical_identity(self):
        known = {"alpha": profile(101, "Alpha"), "beta": profile(202, "Beta")}

        def lookup(url, body=None):
            if url == PROFILES_URL:
                return {"data": [
                    {"id": 101, "name": "Beta", "displayName": "First account"},
                    {"id": 202, "name": "Gamma", "displayName": "Second account"},
                ]}
            return {"data": [image(101), image(202)]}

        updated, _ = self.refresh(known, lookup)
        self.assertEqual(updated["alpha"]["id"], 101)
        self.assertEqual(updated["alpha"]["name"], "Beta")
        self.assertEqual(updated["beta"]["id"], 202)
        self.assertEqual(updated["beta"]["name"], "Gamma")
        self.assertEqual(updated["gamma"]["id"], 202)

    def test_malformed_profile_response_preserves_existing_fields(self):
        for response in (None, [], {"data": None}, {"data": {}}, {"unexpected": []}):
            with self.subTest(response=response):
                known = {"user123": profile(123)}

                def lookup(url, body=None):
                    return response if url == PROFILES_URL else {"data": []}

                updated, summary = self.refresh(known, lookup)
                self.assertEqual(updated, known)
                self.assertEqual(summary["profiles_refreshed"], 0)

    def test_no_accounts_requires_no_http_calls(self):
        def lookup(url, body=None):
            self.fail("An empty ledger should not request any Roblox account")

        updated, summary = self.refresh({}, lookup)
        self.assertEqual(updated, {})
        self.assertEqual(summary["requested"], 0)
        self.assertEqual(summary["profiles_refreshed"], 0)
        self.assertEqual(summary["headshots_refreshed"], 0)


if __name__ == "__main__":
    unittest.main()
