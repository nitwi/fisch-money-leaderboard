"""Protect original photo times when applying a later single-player balance."""
import csv
import hashlib
import sys
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import build as ledger_build
from import_profile_update import photo_time


class PlayerBalanceProofTests(unittest.TestCase):
    def test_original_filename_families_keep_their_distinct_timezones(self):
        cases = (
            ("Screenshot 2026-11-12 233850.png", "2026-11-12T23:38:50-06:00"),
            ("image(20261211-045235).webp", "2026-12-10T22:52:35-06:00"),
            ("image(20261211-050235).webp", "2026-12-10T23:02:35-06:00"),
            ("image(20260712-045235).webp", "2026-07-11T23:52:35-05:00"),
        )
        for name, expected in cases:
            with self.subTest(name=name):
                self.assertEqual(photo_time(name), expected)
        for name in ("image.webp", "image(20261211-0452).webp", "Screenshot 2026-11-12 233850.webp"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                photo_time(name)

    def apply_source_proof(self, offset_seconds, precision="user-supplied", anchor_seconds=0):
        anchor = datetime.fromisoformat("2026-12-11T04:52:00+00:00") + timedelta(seconds=anchor_seconds)
        source_time = anchor + timedelta(seconds=offset_seconds)
        source_name = source_time.strftime("image(%Y%m%d-%H%M%S).webp")
        checkpoint = {"id": "source", "at": anchor.isoformat(), "precision": precision}
        source = {"checkpoint": "source", "rank": 3, "status": "verified",
                  "key": "id:1316700350", "evidence": ["EV1"], "balance": "100", "at": anchor.isoformat()}
        daily = {"id": "source", "day_key": "2026-12-10", "evidence": ["EV1"]}
        proof_bytes = b"fixture bytes whose original hash must be retained"
        update = {
            "id": "PU1", "day_key": "2026-12-10", "username": "ismyaimbotworking",
            "roblox_id": "1316700350", "source_checkpoint": "source", "source_rank": "3",
            "source_evidence": "EV1", "source_at_local": photo_time(source_name),
            "captured_at_local": "2026-12-10T23:02:35-06:00", "balance_c": "200",
            "image_path": "profiles/PU1_image(20261211-050235).webp",
            "sha256": hashlib.sha256(proof_bytes).hexdigest(), "note": "Verified test proof",
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "data").mkdir()
            proof = root / "site/evidence" / update["image_path"]
            proof.parent.mkdir(parents=True)
            proof.write_bytes(proof_bytes)
            with (root / "data/profile_updates.csv").open("w", newline="", encoding="utf-8") as stream:
                writer = csv.DictWriter(stream, fieldnames=list(update))
                writer.writeheader()
                writer.writerow(update)
            with patch.object(ledger_build, "ROOT", root):
                return ledger_build.add_profile_updates(
                    root / "site", [{"evidence_id": "EV1", "checkpoint_id": "source",
                                    "original_filename": source_name}], {}, [checkpoint], [source],
                    [{"id": "source", "source_checkpoints": ["source"]}], [daily],
                    [{**source, "day_key": "2026-12-10"}], {"source": "2026-12-10"},
                    {"ismyaimbotworking": {"id": 1316700350}},
                )

    def test_source_photo_window_respects_anchor_precision_and_boundaries(self):
        cases = (
            (-300, "user-supplied", 0, True),
            (-301, "user-supplied", 0, False),
            (0, "user-supplied", 0, True),
            (35, "user-supplied", 0, True),
            (59, "user-supplied", 0, True),
            (60, "user-supplied", 0, False),
            (35, "filename", 0, False),
            (35, "user-supplied", 10, False),
        )
        for offset, precision, anchor_seconds, allowed in cases:
            with self.subTest(offset=offset, precision=precision, anchor_seconds=anchor_seconds):
                if allowed:
                    result = self.apply_source_proof(offset, precision, anchor_seconds)
                    self.assertEqual(result[0]["balance"], "200")
                else:
                    with self.assertRaisesRegex(ValueError, "source photo is outside its session"):
                        self.apply_source_proof(offset, precision, anchor_seconds)


if __name__ == "__main__":
    unittest.main()
