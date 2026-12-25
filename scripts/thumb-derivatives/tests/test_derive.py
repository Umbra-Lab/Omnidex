import json
import pathlib
import sqlite3
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

import derive  # noqa: E402
from PIL import Image  # noqa: E402

SCRIPT = pathlib.Path(derive.__file__)


class DeriveTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.temp.name)
        self.out = self.dir / 'out'
        self.db = self.dir / 'omnidex.db'
        Image.new('RGB', (2048, 1024), (200, 10, 10)).save(self.dir / 'wide.png')
        Image.new('RGBA', (128, 128), (0, 0, 0, 0)).save(self.dir / 'clear.png')
        (self.dir / 'broken.png').write_bytes(b'not an image')
        db = sqlite3.connect(self.db)
        db.executescript(
            'CREATE TABLE scan_locations(id INTEGER PRIMARY KEY, name, path);'
            'CREATE TABLE assets(id INTEGER PRIMARY KEY, file_path, thumbnail_path,'
            ' scan_location_id, content_format, missing_since);'
            "INSERT INTO scan_locations VALUES (1, 'Organized', '/lib'), (2, 'Telegram Inbox', '/in');"
        )
        rows = [
            (1, '/lib/wide', str(self.dir / 'wide.png'), 1, None, None),
            (2, '/lib/clear', str(self.dir / 'clear.png'), 1, None, None),
            (3, '/lib/broken', str(self.dir / 'broken.png'), 1, None, None),
            (4, '/lib/bare', None, 1, None, None),
            (5, '/lib/course', str(self.dir / 'wide.png'), 1, 'course', None),
            (6, '/in/pack', str(self.dir / 'wide.png'), 2, None, None),
            (7, '/lib/gone', str(self.dir / 'wide.png'), 1, None, '2026-01-01'),
        ]
        db.executemany('INSERT INTO assets VALUES (?, ?, ?, ?, ?, ?)', rows)
        db.commit()
        db.close()

    def tearDown(self):
        self.temp.cleanup()

    def run_derive(self, **kwargs):
        return derive.derive(self.db, self.out, 512, ['telegram'], log=lambda _: None, **kwargs)

    def manifest(self):
        lines = (self.out / 'manifest.jsonl').read_text(encoding='utf-8').splitlines()
        return {e['asset_id']: e for e in map(json.loads, lines)}

    def test_bounds_flattens_and_records(self):
        counts = self.run_derive()
        self.assertEqual(
            counts, {'made': 2, 'kept': 0, 'no_thumbnail': 1, 'failed': 1, 'removed': 0}
        )
        entries = self.manifest()
        self.assertEqual(sorted(entries), [1, 2])
        self.assertEqual(entries[1]['size'], [512, 256])
        self.assertEqual(entries[1]['source_size'], [2048, 1024])
        self.assertEqual(entries[2]['size'], [128, 128], 'small images are not upscaled')
        with Image.open(self.out / entries[2]['file']) as image:
            self.assertEqual(image.mode, 'RGB')
            self.assertAlmostEqual(image.getpixel((64, 64))[0], 128, delta=3)

    def test_rerun_keeps_then_replaces_a_changed_source(self):
        self.run_derive()
        self.assertEqual(self.run_derive()['kept'], 2)
        old = self.manifest()[2]['file']
        Image.new('RGB', (64, 32), (0, 255, 0)).save(self.dir / 'clear.png')
        counts = self.run_derive()
        self.assertEqual((counts['made'], counts['removed']), (1, 1))
        self.assertFalse((self.out / old).exists())
        self.assertEqual(self.manifest()[2]['size'], [64, 32])

    def test_a_partial_run_deletes_nothing_and_leaves_other_files(self):
        self.run_derive()
        (self.out / 'notes.txt').write_text('mine')
        (self.out / 'abc.part').write_bytes(b'half a file')
        self.assertEqual(self.run_derive(limit=1)['removed'], 0)
        self.assertFalse((self.out / 'abc.part').exists(), 'a killed run leaves no .part behind')
        self.assertEqual(self.run_derive()['removed'], 0)
        self.assertTrue((self.out / 'notes.txt').exists())

    def test_the_database_is_not_written(self):
        before = self.db.read_bytes()
        self.run_derive()
        self.assertEqual(self.db.read_bytes(), before)

    def test_command_line_runs_under_the_watchdog(self):
        run = subprocess.run(
            [sys.executable, str(SCRIPT), '--db', str(self.db), '--out', str(self.out)],
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn('made 2', run.stdout)
        self.assertFalse((self.out / 'watchdog.log').exists())

    def test_the_watchdog_ends_a_process_over_its_ceiling(self):
        victim = subprocess.Popen(
            [sys.executable, '-c', 'import time; x = bytearray(80 * 2**20); time.sleep(60)']
        )
        try:
            log = self.dir / 'watchdog.log'
            self.assertTrue(derive.watch(victim.pid, 40, log, interval=0.1))
            self.assertNotEqual(victim.wait(timeout=10), 0)
            self.assertIn(f'killed {victim.pid}', log.read_text())
        finally:
            victim.kill()
            victim.wait()


if __name__ == '__main__':
    unittest.main()
