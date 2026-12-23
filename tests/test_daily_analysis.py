import copy
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
from daily_analysis import build_daily_analysis, check_daily_analysis


def board(day, cid, amounts=None, omit=(), rename=None, at=None, settlement=False):
    at = at or day + "T23:00:00Z"
    amounts = amounts or {}
    rename = rename or {}
    rows = []
    for rank in range(1, 51):
        if rank in omit:
            continue
        key, name = rename.get(rank, (f"id:{rank}", f"player{rank}"))
        rows.append({"key": key, "username": name, "rank": rank,
                     "balance": str(amounts.get(rank, (51-rank)*10**12)),
                     "at": at, "checkpoint": cid, "evidence": ["EV"+cid],
                     "status": "verified"})
    cp = {"id": cid, "day_key": day, "at": at, "complete": not omit,
          "verified": len(rows), "weekend_settlement": settlement}
    return cp, rows


def ledger(*boards):
    return {"checkpoints": [cp for cp, _ in boards],
            "observations": [r for _, rows in boards for r in rows]}


class DailyAnalysisTests(unittest.TestCase):
    def test_every_checkpoint_including_zero_and_baseline(self):
        d = ledger(board("2026-12-01", "a"), board("2026-12-02", "b"))
        r = build_daily_analysis(d)
        self.assertEqual(r["checkpoint_count"], 2)
        self.assertEqual(r["reviews"][0]["status"], "baseline")
        self.assertIsNone(r["reviews"][0]["net_matched"])
        self.assertEqual(r["reviews"][1]["net_matched"], "0")
        self.assertEqual(r["reviews"][1]["unchanged"], 50)
        self.assertEqual(r["reviews"][1]["top_gains"], [])
        self.assertEqual(r["latest_checkpoint"], "b")

    def test_membership_not_inflated_and_exact_integer_changes(self):
        a = board("2026-12-01", "a", {1: 2**60})
        b = board("2026-12-02", "b", {1: 2**60+7, 2: 49*10**12+3, 3: 48*10**12-2,
                                        50: 2*10**12}, rename={50: ("id:99", "new")})
        r = build_daily_analysis(ledger(a, b))["reviews"][-1]
        self.assertEqual(r["compared"], 49)
        self.assertEqual(r["net_matched"], "8")
        self.assertEqual(r["board_total_change"], str(10**12+8))
        self.assertEqual(r["floor_change"], str(10**12))
        self.assertEqual(r["entries"][0]["key"], "id:99")
        self.assertEqual(r["exits"][0]["key"], "id:50")
        self.assertEqual(r["top_gains"][0]["delta"], "7")
        self.assertEqual(r["top_losses"][0]["delta"], "-2")
        self.assertEqual(r["top_two_positive_share_bp"], 10000)

    def test_partial_board_and_same_name_key_transition(self):
        a = board("2026-12-01", "a")
        b = board("2026-12-02", "b", omit=(50,), rename={1: ("id:999", "PLAYER1")})
        c = board("2026-12-03", "c", rename={1: ("id:999", "PLAYER1")})
        r = build_daily_analysis(ledger(a,b,c))["reviews"]
        self.assertIsNone(r[1]["board_total"])
        self.assertIsNone(r[1]["floor"])
        self.assertIsNone(r[1]["entries"])
        self.assertIsNone(r[2]["board_total_change"])
        self.assertEqual(r[1]["compared"], 48)
        full = build_daily_analysis(ledger(a,c))["reviews"][-1]
        self.assertEqual(full["entries"], [])
        self.assertEqual(full["exits"], [])
        self.assertEqual(full["compared"], 49)

    def test_seven_day_latest_snapshot_no_interpolation_and_later_balance(self):
        a = board("2026-12-05", "a", at="2026-12-05T18:00:00Z")
        b = board("2026-12-05", "b", {1:50*10**12+100}, settlement=True)
        c = board("2026-12-12", "c", {1:50*10**12+1000}, settlement=True)
        c[1][0]["board_balance"] = c[1][0]["balance"]
        c[1][0]["balance"] = str(50*10**12+1100)
        c[1][0]["balance_evidence"] = ["PU1"]
        c[1][0]["at"] = "2026-12-12T23:30:00Z"
        d = board("2026-12-13", "d")
        r = build_daily_analysis(ledger(a,b,c,d))["reviews"]
        self.assertEqual(r[2]["seven_day"]["previous_checkpoint"], "b")
        self.assertEqual(r[2]["seven_day"]["net_matched"], "1000")
        self.assertEqual(r[2]["seven_day"]["board_total_change"], "900")
        self.assertEqual(r[2]["top_gains"][0]["evidence"], ["PU1"])
        self.assertTrue(r[2]["weekend_settlement"])
        self.assertIsNone(r[3]["seven_day"])

    def test_stale_report_rejected_including_changed_balance(self):
        d = ledger(board("2026-12-01", "a"), board("2026-12-02", "b"))
        with self.assertRaises(ValueError):
            check_daily_analysis(d)
        d["daily_analysis"] = build_daily_analysis(d)
        check_daily_analysis(d)
        stale = copy.deepcopy(d)
        stale["observations"][-1]["balance"] = "1"
        with self.assertRaises(ValueError):
            check_daily_analysis(stale)
        stale = copy.deepcopy(d)
        stale["daily_analysis"]["reviews"].pop()
        with self.assertRaises(ValueError):
            check_daily_analysis(stale)

    def test_real_archive_december_22_when_present(self):
        f=ROOT/"site/data.json"
        if not f.exists():
            self.skipTest("No generated archive")
        data=json.loads(f.read_text(encoding="utf-8"))
        if data.get("daily_analysis") is None:
            self.skipTest("Archive not yet rebuilt")
        reviews=check_daily_analysis(data)["reviews"]
        r=next((x for x in reviews if x["checkpoint"]=="2026-12-22_2338"),None)
        if r is None:
            self.skipTest("December checkpoint not present")
        self.assertEqual(r["board_total"],"6409192508587")
        self.assertEqual(r["board_total_change"],"10312070125")
        self.assertEqual(r["net_matched"],"8153638059")
        self.assertEqual(r["compared"],49)
        self.assertEqual(r["floor"],"63912348117")
        self.assertEqual(r["top_gains"][0]["username"],"louwkeyz")
        self.assertEqual(r["entries"][0]["username"],"memoryskitty")
        self.assertEqual(r["exits"][0]["username"],"m1_zm")

if __name__ == "__main__":
    unittest.main()
