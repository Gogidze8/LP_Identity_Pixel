"""Run in the backup image with its real pinned B2 SDK; no network or DB writes."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

module_path = Path(os.environ.get('IDENTITY_BACKUP_MODULE',
    str(Path(__file__).resolve().parents[1] / 'scripts/backup.py')))
spec = importlib.util.spec_from_file_location('identity_backup', module_path)
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)

class BackupReadinessTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        (self.root / 'state').mkdir()
        self.root_patch = patch.object(backup, 'ROOT', self.root)
        self.root_patch.start()

    def tearDown(self):
        self.root_patch.stop()
        self.temporary.cleanup()

    def test_missing_invalid_or_unverified_dataset_never_starts_backup(self):
        for value in [None, '', '{invalid', '{}', '[]', '{"verified":false}', '{"verified":"true"}', '{"verified":1}']:
            with self.subTest(value=value):
                marker = self.root / 'state/dataset-ready.json'
                if value is None:
                    marker.unlink(missing_ok=True)
                else:
                    marker.write_text(value)
                with patch.object(backup, 'ch', side_effect=AssertionError('Unexpected database call')) as ch, \
                     patch.object(backup, 'publish') as publish:
                    backup.database(None)
                    ch.assert_not_called()
                    publish.assert_called_once_with(database={'status':'waiting_for_verified_migration'})

    def test_final_runtime_marker_cannot_replace_dataset_verification(self):
        (self.root / 'state/standalone-ready.json').write_text('{"verified":true}')
        self.assertFalse(backup.dataset_verified())

    def test_verified_dataset_allows_first_backup_before_final_runtime_signoff(self):
        (self.root / 'state/dataset-ready.json').write_text(json.dumps({'verified':True}))
        self.assertFalse((self.root / 'state/standalone-ready.json').exists())
        self.assertTrue(backup.dataset_verified())

if __name__ == '__main__':
    unittest.main()
