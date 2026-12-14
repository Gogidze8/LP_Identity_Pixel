import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/bootstrap_identity_feed.py'
spec = importlib.util.spec_from_file_location('identity_feed_bootstrap_fixture', SCRIPT)
bootstrap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bootstrap)


class FeedBootstrapTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='identity-feed-bootstrap-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'state').mkdir()
        (self.root / 'state/dataset-ready.json').write_text('{"verified":true}')
        (self.root / 'deploy').mkdir()
        (self.root / 'deploy/identity-change-feed.sql').write_text('-- synthetic fixture DDL')
        (self.root / 'migration/graph').mkdir(parents=True)
        for i in range(5):
            (self.root / f'migration/graph/reference-{i}.json').write_text(json.dumps({
                'database': 'fixture', 'name': f'reference_{i}',
                'parts': [{'name': 'all_1_1_0', 'rows': 10, 'hash_of_all_files': 'fixture-checksum'}],
            }))
        self.commit = {'source': 'rktad', 'committed_emitted_at': '2026-11-10 10:00:00.000001',
                       'committed_source_result_id': 'a' * 64, 'version': '1794300000000001'}
        self.calls = []
        self.existing = []
        self.fingerprint = {'n': '10', 'sum': '123', 'xor': '45'}

    def query(self, sql):
        self.calls.append(sql)
        if sql.startswith('SELECT source,committed_emitted_at'):
            return self.existing
        if sql.startswith('SELECT max(tuple('):
            return [{'cursor': [self.commit['committed_emitted_at'], self.commit['committed_source_result_id']],
                     'version': self.commit['version']}]
        return []

    def invoke(self, *, worker='', fingerprints=None):
        with patch.object(bootstrap, 'ROOT', self.root), patch.object(bootstrap, 'query', self.query), \
             patch.object(bootstrap, 'Path', return_value=self.root / 'proc'), \
             patch.object(bootstrap, 'fingerprint', side_effect=fingerprints or [self.fingerprint, self.fingerprint]), \
             patch.object(bootstrap.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, worker, '')), \
             patch('sys.argv', ['bootstrap_identity_feed.py', '--execute']), contextlib.redirect_stdout(io.StringIO()):
            bootstrap.main()

    def test_manual_resolver_in_fixture_stops_bootstrap_before_any_query(self):
        process = self.root / 'proc/123'
        process.mkdir(parents=True)
        (process / 'cmdline').write_bytes(b'node\0/app/src/identity-enrich.mjs\0')
        with self.assertRaisesRegex(RuntimeError, 'manual resolver is active'):
            self.invoke()
        self.assertEqual(self.calls, [])

    def acknowledged(self):
        return any(sql.startswith('INSERT INTO pixel.identity_change_commits_v1') for sql in self.calls)

    def test_unverified_dataset_and_running_worker_fail_before_writes(self):
        (self.root / 'state/dataset-ready.json').write_text('{"verified":false}')
        with self.assertRaisesRegex(RuntimeError, 'not verified'):
            self.invoke()
        self.assertEqual(self.calls, [])
        (self.root / 'state/dataset-ready.json').write_text('{"verified":true}')
        with self.assertRaisesRegex(RuntimeError, 'Stop the sole'):
            self.invoke(worker='identity-pixel-worker\n')
        self.assertEqual(self.calls, [])

    def test_mismatch_and_incomplete_reference_inventory_never_acknowledge_frontier(self):
        with self.assertRaisesRegex(RuntimeError, 'fingerprint mismatch'):
            self.invoke(fingerprints=[self.fingerprint, {**self.fingerprint, 'n': '9'}, {**self.fingerprint, 'n': '9'}])
        self.assertFalse(self.acknowledged())
        (self.root / 'migration/graph/reference-4.json').unlink()
        with self.assertRaisesRegex(RuntimeError, 'inventory is incomplete'):
            self.invoke()
        self.assertFalse(self.acknowledged())

    def test_verified_baseline_publishes_only_after_comparison_and_records_snapshot_revision(self):
        self.invoke()
        self.assertTrue(self.acknowledged())
        evidence = json.loads((self.root / 'migration/identity-feed-bootstrap.json').read_text())
        self.assertTrue(evidence['verified'])
        self.assertEqual(evidence['frontier'], self.commit)
        self.assertRegex(evidence['reference_revision'], r'^[0-9a-f]{64}$')

    def test_restart_after_frontier_acknowledgement_verifies_without_recopying_or_resetting(self):
        self.existing = [self.commit]
        self.invoke()
        self.assertFalse(any(sql.startswith('INSERT INTO pixel.identity_changes_v1') for sql in self.calls))
        self.assertFalse(self.acknowledged())
        self.assertTrue(json.loads((self.root / 'migration/identity-feed-bootstrap.json').read_text())['verified'])

    def test_restart_after_complete_copy_before_frontier_does_not_recopy(self):
        self.invoke()
        self.assertFalse(any(sql.startswith('INSERT INTO pixel.identity_changes_v1') for sql in self.calls))
        self.assertTrue(self.acknowledged())

    def test_partial_copy_is_retried_then_fully_compared_before_acknowledgement(self):
        self.invoke(fingerprints=[self.fingerprint, {**self.fingerprint, 'n':'9'}, self.fingerprint])
        self.assertEqual(sum(sql.startswith('INSERT INTO pixel.identity_changes_v1') for sql in self.calls),1)
        self.assertTrue(self.acknowledged())

    def test_complete_field_fingerprint_retains_global_final_with_bounded_blocks(self):
        with patch.object(bootstrap,'query',return_value=[self.fingerprint]) as query:
            bootstrap.fingerprint('pixel.identity_changes_v1')
        sql=query.call_args.args[0]
        self.assertIn('toJSONString(payload)',sql)
        self.assertIn('FROM pixel.identity_changes_v1 FINAL',sql)
        self.assertIn('max_final_threads=1,max_block_size=4096',sql)
        self.assertNotIn('do_not_merge_across_partitions_select_final',sql)

    def test_live_publication_history_and_pending_batches_are_never_overwritten(self):
        self.existing = [self.commit]
        with self.assertRaisesRegex(RuntimeError, 'fingerprint mismatch'):
            self.invoke(fingerprints=[self.fingerprint, {**self.fingerprint, 'n': '11'}])
        self.assertFalse(self.acknowledged())
        self.calls.clear()
        outbox = self.root / 'state/change-feed-outbox'
        outbox.mkdir()
        (outbox / 'fixture.json').write_text('pending synthetic fixture')
        with self.assertRaisesRegex(RuntimeError, 'Pending publication outbox'):
            self.invoke()
        self.assertFalse(self.acknowledged())
        self.assertTrue((outbox / 'fixture.json').exists())


if __name__ == '__main__':
    unittest.main()
