"""Preserve explicit owner-assigned leaderboard days for December 2026 photos.

Only the daily label changes: actual capture timestamps, rank proofs and user
identities remain attached to their independently verified source images.
"""
import csv
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class DecemberCycleAssignmentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with (ROOT / "data/day_overrides.csv").open(encoding="utf-8-sig", newline="") as stream:
            cls.overrides = {row["checkpoint_id"]: row for row in csv.DictReader(stream)}
        with (ROOT / "data/source/data/evidence_manifest.csv").open(encoding="utf-8-sig", newline="") as stream:
            cls.evidence = {row["evidence_id"]: row for row in csv.DictReader(stream)}
        cls.data = json.loads((ROOT / "site/data.json").read_text(encoding="utf-8"))

    def test_owner_cycle_overrides_are_explicit(self):
        self.assertEqual(self.overrides["2026-12-05_0209"]["day_key"], "2026-12-04")
        self.assertEqual(self.overrides["2026-12-06_0118"]["day_key"], "2026-12-05")
        for name in ("2026-12-05_0209", "2026-12-06_0118"):
            self.assertIn("Owner confirmed", self.overrides[name]["reason"])

    def test_both_photos_are_distinct_daily_points_and_keep_exact_capture_instants(self):
        by_day = {point["day_key"]: point for point in self.data["checkpoints"]}
        self.assertEqual(
            sum(point["day_key"] <= "2026-12-05" for point in self.data["checkpoints"]),
            56,
        )
        cases = (
            ("2026-12-04", "2026-12-05_0209", "2026-12-05T08:09:53Z", list(range(268, 272)), False),
            ("2026-12-05", "2026-12-06_0118", "2026-12-06T07:18:49Z", list(range(272, 276)), True),
        )
        for day, session, instant, evidence_nums, saturday in cases:
            with self.subTest(day=day):
                point = by_day[day]
                proofs = [f"EV{n:04d}" for n in evidence_nums]
                self.assertEqual(point["id"], session)
                self.assertEqual(point["at"], instant)
                self.assertEqual(point["daily_source_sessions"], [session])
                self.assertEqual(point["primary_evidence"], proofs)
                self.assertEqual(point["evidence"], proofs)
                self.assertEqual(point["weekend_settlement"], saturday)
                self.assertEqual(self.data["session_day_assignment"][session], day)
                self.assertEqual([row["status"] for row in self.data["observations"]
                    if row["day_key"] == day], ["verified"] * 50)
                for proof in proofs:
                    self.assertEqual(self.evidence[proof]["checkpoint_id"], session)
        self.assertNotIn("2026-12-05_0209", by_day["2026-12-05"]["earlier_session_ids"])

    def test_history_and_original_proofs_still_have_separate_capture_records(self):
        captures = {row["id"]: row for row in self.data["captures"]}
        self.assertEqual(captures["2026-12-05_0209"]["at"], "2026-12-05T08:09:53Z")
        self.assertEqual(captures["2026-12-06_0118"]["at"], "2026-12-06T07:18:49Z")
        sessions = {row["id"]: row for row in self.data["sessions"]}
        self.assertTrue(sessions["2026-12-05_0209"]["used_as_daily"])
        self.assertTrue(sessions["2026-12-06_0118"]["used_as_daily"])


if __name__ == "__main__":
    unittest.main()
