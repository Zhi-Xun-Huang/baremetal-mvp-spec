"""Cross-package guard (W-15 T17): every snapshot the runner uploads in the synthetic
scenarios must pass the Demo receiver schema (node-demo-direct/server/burnin_schema.mjs)."""
import json, shutil, subprocess, tempfile, unittest
from pathlib import Path

import test_burnin

SCHEMA = Path(__file__).resolve().parents[2] / 'node-demo-direct' / 'server' / 'burnin_schema.mjs'
CHECK = """
import { readFileSync } from 'node:fs'
import { validateBurninReport } from %s
const bad = JSON.parse(readFileSync(process.argv[2], 'utf8')).map((r, i) => [i, r.checkpoint, r.failure?.reason ?? null, validateBurninReport(r)]).filter(x => x[3])
console.log(JSON.stringify(bad))
"""


@unittest.skipUnless(shutil.which('node') and SCHEMA.exists(), 'node or Demo schema not available')
class RunnerReportsPassReceiverSchema(unittest.TestCase):
    def test_all_runner_snapshots_validate(self):
        collected = []
        original = test_burnin.RecordingUploader.upload
        def recording(self, report):
            collected.append(json.loads(json.dumps(report)))
            return original(self, report)
        test_burnin.RecordingUploader.upload = recording
        try:
            suite = unittest.defaultTestLoader.loadTestsFromTestCase(test_burnin.RunnerTests)
            result = unittest.TestResult(); suite.run(result)
        finally:
            test_burnin.RecordingUploader.upload = original
        self.assertTrue(result.wasSuccessful(), result.errors + result.failures)
        self.assertGreater(len(collected), 20)
        self.assertIn('failed', {r['checkpoint'] for r in collected})
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp) / 'reports.json'; data.write_text(json.dumps(collected), encoding='utf-8')
            script = Path(tmp) / 'check.mjs'; script.write_text(CHECK % json.dumps(SCHEMA.as_uri()), encoding='utf-8')
            out = subprocess.run(['node', str(script), str(data)], capture_output=True, text=True, timeout=60)
        self.assertEqual(out.returncode, 0, out.stderr[-500:])
        self.assertEqual(json.loads(out.stdout), [])


if __name__ == '__main__':
    unittest.main()
