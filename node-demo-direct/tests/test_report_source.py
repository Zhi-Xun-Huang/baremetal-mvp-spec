import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'server'))
import report_source  # noqa: E402
from report_source import ReportMismatch, ReportSource  # noqa: E402

NODE, RUN = 'syn-node-0001', 'syn-run-0001'
REPORT = {'node_uuid': NODE, 'run_id': RUN, 'erase_executed': True, 'results': [{'wwn': 'eui.syn-a', 'command_exit': 0}]}

# Uses the real Node receiver so the Python reader is tested against its actual schema.
NODE_SCRIPT = r"""
import { createReportStore } from %s
import { createHash } from 'node:crypto'
const [db, node, run, kind, body] = process.argv.slice(2)
const store = createReportStore({ path: db })
const { token } = store.issue({ node, run, kind })
const buf = Buffer.from(body)
const r = store.accept({ node, run, kind, token, sha: createHash('sha256').update(buf).digest('hex'), body: buf })
store.close()
process.stdout.write(String(r.status))
"""


def node_available():
    return shutil.which('node') is not None


@unittest.skipUnless(node_available(), 'needs node to run the real receiver')
class ReportSourceTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='report-source-')
        self.db = os.path.join(self.dir, 'reports.sqlite')
        self.script = os.path.join(self.dir, 'upload.mjs')
        url = (ROOT / 'server' / 'ipa_reports.mjs').as_uri()
        Path(self.script).write_text(NODE_SCRIPT % json.dumps(url), encoding='utf-8')

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def upload(self, kind='erase', report=REPORT):
        out = subprocess.run(['node', self.script, self.db, NODE, RUN, kind, json.dumps(report)],
                             capture_output=True, text=True, timeout=60, check=True)
        self.assertEqual(out.stdout, '201')

    def test_missing_report_or_database_is_none(self):
        source = ReportSource(os.path.join(self.dir, 'absent.sqlite'), cross_check=False)
        with self.assertRaises(Exception):
            source.read(NODE, RUN, 'inventory')  # ro open of a nonexistent file fails loudly
        self.upload('inventory')
        self.assertIsNone(ReportSource(self.db).read(NODE, RUN, 'preflight'))

    def test_reads_uploaded_inventory_without_cross_check(self):
        report = {**REPORT, 'disks': []}
        self.upload('inventory', report)
        got = ReportSource(self.db).read(NODE, RUN, 'inventory')
        self.assertEqual(got['report'], report)
        self.assertEqual(got['channel'], 'upload')

    def test_erase_requires_matching_conductor_copy(self):
        self.upload('erase')
        calls = []
        matching = ReportSource(self.db, conductor_reader=lambda n, r: calls.append((n, r)) or dict(REPORT))
        self.assertEqual(matching.read(NODE, RUN, 'erase')['report'], REPORT)
        self.assertEqual(calls, [(NODE, RUN)])
        forged_upload = ReportSource(self.db, conductor_reader=lambda n, r: {**REPORT, 'erase_executed': False})
        with self.assertRaises(ReportMismatch) as ctx:
            forged_upload.read(NODE, RUN, 'erase')
        self.assertEqual(ctx.exception.reason, 'REPORT_CROSS_CHECK_MISMATCH')
        for reader, reason in ((None, 'REPORT_CROSS_CHECK_UNAVAILABLE'), (lambda n, r: None, 'REPORT_CROSS_CHECK_MISSING')):
            with self.assertRaises(ReportMismatch) as ctx:
                ReportSource(self.db, conductor_reader=reader).read(NODE, RUN, 'erase')
            self.assertEqual(ctx.exception.reason, reason)
        self.assertEqual(ReportSource(self.db, cross_check=False).read(NODE, RUN, 'erase')['report'], REPORT)

    def test_altered_file_is_rejected(self):
        self.upload('erase')
        folder = os.path.join(self.dir, 'ipa-reports', NODE, RUN)
        path = os.path.join(folder, next(f for f in os.listdir(folder) if f.startswith('erase-')))
        Path(path).write_text(json.dumps({**REPORT, 'erase_executed': False}), encoding='utf-8')
        with self.assertRaises(ReportMismatch) as ctx:
            ReportSource(self.db, cross_check=False).read(NODE, RUN, 'erase')
        self.assertEqual(ctx.exception.reason, 'REPORT_FILE_ALTERED')

    def test_burnin_checkpoints_read_latest_without_cross_check(self):
        # W-15: burnin reports go through the same reader without a conductor copy (cross-check is erase only).
        # Multiple checkpoints per token are covered by the receiver tests (burnin_schema.test.mjs).
        last = {'node_uuid': NODE, 'run_id': RUN, 'seq': 4, 'checkpoint': 'completed'}
        self.upload('burnin', last)
        got = ReportSource(self.db, cross_check=True).read(NODE, RUN, 'burnin')
        self.assertEqual(got['report'], last)
        self.assertEqual(got['channel'], 'upload')

    def test_unknown_kind_and_canonical_hash(self):
        with self.assertRaises(ValueError):
            ReportSource(self.db).read(NODE, RUN, 'shell')
        self.assertEqual(report_source.canonical_sha256({'b': 1, 'a': 2}), report_source.canonical_sha256({'a': 2, 'b': 1}))
        self.assertEqual(report_source.canonical_sha256({}), hashlib.sha256(b'{}').hexdigest())


if __name__ == '__main__':
    unittest.main()
