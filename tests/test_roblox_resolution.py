"""Guard the exact profile-resolution contract without external HTTP access."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from resolve_roblox import USERS_URL, THUMBS_URL, exact_matches, completed_headshots, resolve

class ResolverTests(unittest.TestCase):
    def test_only_exact_requested_username_is_accepted(self):
        result = exact_matches({"data":[
            {"requestedUsername":"louwkeyz","name":"louwkeyz","id":12345},
            {"requestedUsername":"louwkeyz_2","name":"louwkeyz_2","id":999},
            {"displayName":"louwkeyz","name":"someone_else","id":345},
            {"requestedUsername":"Yippz_gg","name":"Yippz_gg","id":1115956720},
        ]}, ["louwkeyz"])
        self.assertEqual(list(result),["louwkeyz"])
        self.assertEqual(result["louwkeyz"]["id"],12345)

    def test_malformed_and_ambiguous_results_not_linked(self):
        data={"data":[
            {"requestedUsername":"louwkeyz","name":"louwkeyz","id":True},
            {"requestedUsername":"louwkeyz","name":"louwkeyz","id":"123"},
            {"requestedUsername":"LOUWKEYZ","name":"louwkeyz","id":0},
            {"requestedUsername":"any","name":"any","id":12345},
        ]}
        self.assertEqual(exact_matches(data,["louwkeyz"]),{})
        with self.assertRaises(ValueError):
            exact_matches({"data":[{"requestedUsername":"louwkeyz","name":"louwkeyz","id":123},
                                   {"requestedUsername":"louwkeyz","name":"louwkeyz","id":456}]},["louwkeyz"])

    def test_resolution_preserves_known_and_leaves_unverified_unlinked(self):
        known={"already":{"id":77,"name":"already","headshot":"https://tr.rbxcdn.com/old.png"}}
        requests=[]
        def stub(url, body=None):
            requests.append((url,body))
            if url == USERS_URL:
                return {"data":[{"requestedUsername":"louwkeyz","name":"louwkeyz","id":12345}]}
            if url.startswith(THUMBS_URL):
                return {"data":[{"targetId":12345,"state":"Completed","imageUrl":"https://tr.rbxcdn.com/thumb.png"}]}
            raise AssertionError(url)
        updated, added, pending = resolve(known, {"already":"already","louwkeyz":"louwkeyz","holladayyyyyyy":"Holladayyyyyyy"}, lookup=stub, pause=lambda _:None)
        self.assertEqual(known,{"already":{"id":77,"name":"already","headshot":"https://tr.rbxcdn.com/old.png"}})
        self.assertEqual(updated["already"]["headshot"],known["already"]["headshot"])
        self.assertEqual(updated["louwkeyz"]["id"],12345)
        self.assertEqual(added,["louwkeyz"])
        self.assertEqual(pending,["Holladayyyyyyy"])
        self.assertEqual(len([v for v in requests if v[0] == USERS_URL]),1)

    def test_bad_thumbnail_never_invalidates_exact_user_identity(self):
        self.assertEqual(completed_headshots({"data":[{"targetId":10,"state":"Completed","imageUrl":"https://attacker.example/path"},
                                                      {"targetId":11,"state":"Pending","imageUrl":"https://tr.rbxcdn.com/thumbnail"}]}, {10,11}),{})

if __name__ == "__main__":
    unittest.main()
