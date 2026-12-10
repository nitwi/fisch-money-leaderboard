import copy
import json
import unittest
from unittest.mock import patch

from tools import refresh_network_avatars as refresh
from tools import import_network_observations as observations


class RefreshTests(unittest.TestCase):
    def test_failed_refresh_preserves_real_social_avatar_and_reference_evidence(self):
        snapshot = json.loads((refresh.scan.ROOT / 'site/network-data.json').read_text())
        ledger = json.loads((refresh.scan.ROOT / 'site/data.json').read_text())
        before = copy.deepcopy(snapshot)
        def fail_avatars(client, accounts):
            for account in accounts:
                account['avatar'] = {'status': 'unavailable', 'assets': [],
                    'fetched_at': '2026-12-10T06:00:00Z', 'http_status': 403,
                    'source_url': refresh.scan.avatar_url(account['id'])}
        def fail_thumbnails(client, accounts):
            for account in accounts:
                account['thumbnail'] = {'status': 'unavailable', 'fetched_at': '2026-12-10T06:00:00Z'}
        with patch.object(refresh.scan, 'collect_avatars', side_effect=fail_avatars), \
             patch.object(refresh.scan, 'collect_thumbnails', side_effect=fail_thumbnails):
            result = refresh.refresh(snapshot, ledger, None)
        self.assertEqual(snapshot, before)
        by_id = {row['id']: row for row in result['accounts']}
        self.assertIn('12013950464', by_id)
        self.assertEqual(result['network_nodes'], before['network_nodes'])
        for old in before['accounts']:
            current = by_id[old['id']]
            for key in ('friends', 'followers', 'following', 'friend_evidence', 'follow_evidence'):
                if key in old:
                    self.assertEqual(current[key], old[key])
            if old.get('avatar', {}).get('status') == 'ok':
                self.assertEqual(current['avatar'], old['avatar'])
                self.assertEqual(current['avatar_last_attempt']['status'], 'unavailable')
                self.assertIn(old['avatar'], current['avatar_history'])
        # The actual complete website journal must still be applicable with no
        # optional target; this used to fail when Lunary810 was omitted.
        events = observations.read_journal()
        merged, _ = observations.merge_snapshot(result, events)
        self.assertIn('12013950464', {row['id'] for row in merged['accounts']})

    def test_success_preserves_original_time_in_history_and_duplicate_attempts_dedupe(self):
        old = {'avatar': {'status': 'ok', 'fetched_at': '2026-11-24T08:00:00Z', 'assets': [{'id': '1'}]}}
        fresh = {'avatar': {'status': 'ok', 'fetched_at': '2026-12-10T06:00:00Z', 'assets': [{'id': '2'}]}}
        refresh.retain_attempt(fresh, old, 'avatar')
        self.assertEqual(len(fresh['avatar_history']), 2)
        self.assertEqual(fresh['avatar']['assets'], [{'id': '2'}])
        again = copy.deepcopy(fresh)
        refresh.retain_attempt(again, fresh, 'avatar')
        self.assertEqual(len(again['avatar_history']), 2)


if __name__ == '__main__':
    unittest.main()
