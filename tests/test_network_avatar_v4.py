"""The replacement avatar API retains exact assets without comparing unlike colors."""

import copy
import unittest

from tools import scan_networker as scan
from tools import import_network_observations as journal


NOW = "2026-12-10T06:00:00Z"


def model():
    return {"avatarModel": {
        "assets": [{"id": 617605556, "name": "GreenBean", "assetType": {"id": 8, "name": "Hat"}}],
        "bodyColors": {part: "F8F8F8" for part in (
            "headColor", "torsoColor", "rightArmColor", "leftArmColor", "rightLegColor", "leftLegColor")},
        "scales": {"height": 1.0, "width": 0.7}, "playerAvatarType": "R15",
    }}


class AvatarV4Tests(unittest.TestCase):
    def test_nested_response_preserves_assets_and_normalizes_rgb(self):
        data = model()
        result = scan.normalize_avatar(data, version=4)
        self.assertEqual(result["assets"][0]["id"], "617605556")
        self.assertEqual(result["body_colors"]["headColor"], "f8f8f8")
        self.assertEqual(result["configuration_format"], "rgb_v4")
        self.assertEqual(result["rig_type"], "R15")
        self.assertEqual(data["avatarModel"]["bodyColors"]["headColor"], "F8F8F8")
        for value, expected in ((1, "R6"), (3, "R15")):
            data["avatarModel"]["playerAvatarType"] = value
            self.assertEqual(scan.normalize_avatar(data, version=4)["rig_type"], expected)

    def test_missing_or_unsupported_v4_fields_are_unavailable(self):
        cases = [{"assets": []}, {"avatarModel": []}]
        for key, value in (("bodyColors", {"headColorId": 1}), ("scales", {"height": float("nan")}),
                           ("playerAvatarType", True), ("assets", [{"id": True}])):
            data = copy.deepcopy(model())
            data["avatarModel"][key] = value
            cases.append(data)
        for case in cases:
            with self.subTest(case=case), self.assertRaises(ValueError):
                scan.normalize_avatar(case, version=4)

    def test_live_collector_requests_only_v4_and_never_falls_back(self):
        class Client:
            def __init__(self, response):
                self.response, self.requests = response, []
            def request(self, url, **kwargs):
                self.requests.append((url, kwargs))
                return self.response
        good = Client(scan.ApiResult("", NOW, 200, model()))
        accounts = [{"id": "1316700350"}]
        scan.collect_avatars(good, accounts)
        self.assertEqual(good.requests[0][0], "https://avatar.roblox.com/v4/avatar/users/1316700350?selectionTypes=AvatarModel")
        self.assertEqual(accounts[0]["avatar"]["status"], "ok")
        bad = Client(scan.ApiResult("", NOW, 403, error="Unavailable"))
        scan.collect_avatars(bad, accounts)
        self.assertEqual(len(bad.requests), 1)
        self.assertEqual(accounts[0]["avatar"]["status"], "unavailable")

    def test_journal_accepts_exact_v4_source_and_keeps_historical_v1(self):
        self.assertEqual(journal.avatar_source_url(scan.avatar_url("20"), "20"), scan.avatar_url("20"))
        old = "https://avatar.roblox.com/v1/users/20/avatar"
        self.assertEqual(journal.avatar_source_url(old, "20"), old)
        for bad in (scan.avatar_url("21"), scan.avatar_url("20") + "&x-api-key=secret"):
            with self.assertRaises(ValueError):
                journal.avatar_source_url(bad, "20")

    def test_skipped_social_lists_are_unknown_without_attempt_timestamps(self):
        accounts = [{"id": "20"}]
        capabilities = scan.skip_social_collection(accounts)
        for relation in scan.SOCIAL_PATHS:
            self.assertEqual(capabilities[relation]["status"], "not_requested")
            self.assertFalse(accounts[0][relation]["attempted"])
            self.assertIsNone(accounts[0][relation]["checked_at"])
            self.assertNotIn("total_count", accounts[0][relation])


if __name__ == "__main__":
    unittest.main()
