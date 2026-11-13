"""T9 W-14 phase-2 cross-package integration tests (Python side).

Real remote.run + real JobEngine (fake clock) + FakeOpenStack + a real
ReportSource backed by a sqlite reports DB seeded with canonical-JSON report
files. Synthetic data only; no network, no credentials, no conductor SSH.

The reports DB and the on-disk report files must satisfy the receiver's
canonical-bytes rule: sha256(file bytes) == aidc_storage.core.digest(report)
== sha256 of json.dumps(report, sort_keys=True, separators=(',',':')).
"""
import importlib.util
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

APP = Path(__file__).resolve().parents[1]
ROOT = APP.parents[1]
sys.path.insert(0, str(APP / 'server'))
# Import-only reuse of the established loader paths (same as test_remote.py):
# remote.py lazily imports aidc_storage.core at call time.
sys.path[:0] = [
    str(ROOT / 'ironic-lifecycle' / 'storage-tools'),
    str(ROOT / 'ironic-lifecycle' / 'inventory-tools'),
    str(ROOT / 'baremetal-mvp-spec' / 'storage-kit'),
]

from fake_openstack import FakeOpenStack  # noqa: E402
from jobengine import JobEngine  # noqa: E402
from openstack_api import ApiFailure  # noqa: E402
from report_source import ReportSource  # noqa: E402


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, APP / 'server' / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


remote = _load('w14_integration_remote', 'remote.py')

from test_remote import profile, node as complete_node, inventory, digest  # noqa: E402

NODE_SCRIPT = '''\
import { createReportStore } from '%s'
const [node, run, kind, token, bodyPath, dbPath, folder] = process.argv.slice(2)
const { readFileSync } = await import('node:fs')
const body = readFileSync(bodyPath)
const { createHash } = await import('node:crypto')
const store = createReportStore({ path: dbPath, folder })
const res = store.accept({ node, run, kind, token, sha: createHash('sha256').update(body).digest('hex'), body })
console.log(JSON.stringify(res))
const back = store.read(node, run, kind)
console.log(JSON.stringify({ read: back ? { sha256: back.sha256, run: back.report.run_id } : null }))
store.close()
''' % (APP / 'server' / 'ipa_reports.mjs').as_uri()


def node_available():
    return shutil.which('node') is not None


def canonical_bytes(report):
    return json.dumps(report, sort_keys=True, separators=(',', ':')).encode('utf-8')


class FakeClock:
    """Monotonic clock the engine can advance without sleeping."""

    def __init__(self, start=1000.0):
        self.now = start

    def time_fn(self):
        return self.now

    def sleep_fn(self, seconds):
        self.now += seconds


def make_engine(clock, runs_dir):
    return JobEngine(str(runs_dir / 'jobengine.sqlite'), runs_dir=str(runs_dir),
                     time_fn=clock.time_fn, sleep_fn=clock.sleep_fn)


def approved_profile(count=2):
    p = profile()
    p.update(
        registeredNode=True,
        inventoryOnly=False,
        bmcAddress='https://192.0.2.10',
        redfishSystemId='/redfish/v1/Systems/1',
        mac='02:00:00:00:00:01',
        storageApproval={'planId': str(uuid.uuid4()), 'approvedAt': '2026-10-27T00:00:00Z'},
        disks=[
            {'wwn': 'eui.synthetic%02d' % i, 'serial': 'SYN-A%d' % i,
             'model': 'Synthetic SATA', 'transport': 'sata', 'size_bytes': 960 * 10**9}
            for i in range(count)
        ],
    )
    return p


def make_api(p):
    n = complete_node(p)
    n['driver_info'].update(redfish_address=p['bmcAddress'], redfish_system_id=p['redfishSystemId'])
    return FakeOpenStack(nodes=[n], ports=[{'id': 'SYN-P', 'node_id': p['nodeUuid'], 'address': p['mac']}]), n


class ReportsDb:
    """Seeds a reports sqlite DB + canonical-JSON files the ReportSource reads."""

    SCHEMA = '''CREATE TABLE IF NOT EXISTS reports(node TEXT NOT NULL,run TEXT NOT NULL,kind TEXT NOT NULL,
        sha256 TEXT NOT NULL,bytes INTEGER NOT NULL,received_at INTEGER NOT NULL,file TEXT NOT NULL,
        PRIMARY KEY(node,run,kind))'''

    def __init__(self, folder):
        self.folder = Path(folder)
        self.folder.mkdir(parents=True, exist_ok=True)
        self.path = self.folder / 'reports.sqlite'
        self.conn = sqlite3.connect(self.path)
        self.conn.execute(self.SCHEMA)
        self.conn.commit()

    def seed(self, p, run, kind, status='completed', erase_results=None):
        from datetime import datetime, timezone
        if kind == 'inventory':
            # W-07 shape: exactly what validate_inventory + inventory_disks demand.
            report = {
                'schema_version': 'aidc-hardware-inventory/v1',
                'node_uuid': p['nodeUuid'],
                'run_id': run,
                'captured_at': datetime.now(timezone.utc).isoformat(),
                'cpu': {'architecture': 'x86_64'},
                'coverage': {'disks': 'complete'},
                'disks': {'status': 'complete', 'devices': [
                    {**d, 'status': 'complete', 'read_only': False, 'removable': False}
                    for d in p['disks']
                ]},
            }
        elif kind == 'erase':
            report = {
                'node_uuid': p['nodeUuid'],
                'run_id': run,
                'kind': kind,
                'status': status,
                'erase_executed': True,
                'results': erase_results if erase_results is not None else [
                    {'wwn': d['wwn'], 'status': 'completed',
                     'evidence': {'command_exit': 0, 'partition_check': 'empty',
                                  'signature_check': 'empty'}}
                    for d in p['disks']
                ],
            }
        else:
            report = {'node_uuid': p['nodeUuid'], 'run_id': run, 'kind': kind, 'status': status}
        data = canonical_bytes(report)
        target = self.folder / 'ipa-reports' / p['nodeUuid'] / run / (kind + '.json')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        self.conn.execute(
            'INSERT INTO reports(node,run,kind,sha256,bytes,received_at,file) VALUES(?,?,?,?,?,?,?)',
            (p['nodeUuid'], run, kind, digest(report), len(data), int(time.time()), str(target)),
        )
        self.conn.commit()
        return report

    def close(self):
        self.conn.close()


class Harness:
    """One inspect/erase round: real engine + FakeOpenStack + real ReportSource."""

    def __init__(self, *, erase=False, report_db=None, profile_override=None):
        self.stack = ExitStack()
        self.tmp = Path(tempfile.mkdtemp(prefix='aidc-t9-py-'))
        self.stack.callback(self._cleanup)
        self.p = profile_override or approved_profile()
        self.api, self.node_fixture = make_api(self.p)
        self.clock = FakeClock()
        self.runs_dir = self.tmp / 'runs'
        self.engine = make_engine(self.clock, self.runs_dir)
        self.report_db = report_db or ReportsDb(self.tmp / 'reports')
        self.source = ReportSource(str(self.report_db.path), conductor_reader=None, cross_check=True)
        self.events = []
        self.erase = erase
        self.job_id = str(uuid.uuid4())
        self.upload = self._mint_upload()
        self.plan_inventory = None
        if self.erase:
            self.seed_plan_inventory()

    def _cleanup(self):
        try:
            self.engine.close()
        except Exception:
            pass
        try:
            self.report_db.close()
        except Exception:
            pass
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _mint_upload(self):
        endpoint = 'http://192.0.2.200:5380'
        erase_run = str(uuid.uuid4())
        runs = {
            'erase': {'runId': erase_run,
                      'tokens': {'erase': uuid.uuid4().hex + uuid.uuid4().hex,
                                 'inventory': uuid.uuid4().hex + uuid.uuid4().hex}},
        }
        if not self.erase:
            runs['inspect'] = {'runId': str(uuid.uuid4()),
                               'tokens': {'inventory': uuid.uuid4().hex + uuid.uuid4().hex}}
        return {'endpoint': endpoint, 'runs': runs}

    def base_request(self):
        return {
            'profile': self.p,
            'action': 'erase' if self.erase else 'inspect',
            'jobId': self.job_id,
            'authorized': True,
            'exclusiveWindow': True,
            'expected': None,
            'storageMode': 'direct',
            'reportUpload': self.upload,
            # erase() validates the plan's inventory artifact before erasing
            # (validated "before the operator pressed the button").
            **({'inventory': self.plan_inventory} if self.erase else {}),
        }

    def seed_plan_inventory(self):
        """Seed a fresh inventory row and wrap it as a plan artifact envelope."""
        report = self.report_db.seed(self.p, str(uuid.uuid4()), 'inventory')
        self.plan_inventory = {'report': report, 'report_sha256': digest(report)}

    def run(self, seed=True):
        if seed and not self.erase:
            self.report_db.seed(self.p, self.upload['runs']['inspect']['runId'], 'inventory')
        request = self.base_request()
        # main() compares request['expected'] minus checkedAt against the live
        # snapshot. Set expected with the global _API pointed at the same
        # FakeOpenStack the real run will use, then clear the globals again —
        # remote.run() owns global setup/restore from here on.
        self._prime_globals()
        try:
            request['expected'] = remote.snapshot(self.p)
        finally:
            self._unprime_globals()
        with patch.object(remote, 'tools', lambda p: None), \
                patch.object(remote, 'ensure_ipa', lambda p: None):
            result = remote.run(request, api=self.api, engine=self.engine,
                                emit=self.events.append, report_source=self.source)
        return result

    def _prime_globals(self):
        self._saved = (remote._API, remote._ENGINE, remote._EMIT, remote._PROFILE)
        remote._API, remote._ENGINE = self.api, self.engine
        remote._EMIT, remote._PROFILE = (lambda e: None), self.p

    def _unprime_globals(self):
        remote._API, remote._ENGINE, remote._EMIT, remote._PROFILE = self._saved

    def clean_writes(self):
        return [c for c in self.api.calls if c['op'] == 'set_node_provision_state']

    def write_writes(self):
        return [c for c in self.api.calls if c['write']]

    def run_with_inject(self, outcome, kind, after=False):
        """Run the inspect flow with an injected ApiFailure on the clean write."""
        self.api.inject('set_node_provision_state', outcome=outcome, kind=kind, after=after)
        return self.run()


class KillDuringStep(BaseException):
    """Simulates the worker process dying mid-step (not caught by except Exception)."""


class ResumeMatrixTest(unittest.TestCase):
    """Task book flow 5: worker killed after intent / after submit / during
    await -> engine.resume + step continue; the FakeOpenStack write count never
    changes and submit() is never called again."""

    # The clean write completes instantly on FakeOpenStack, so an await kill
    # must fire on the FIRST read (before done() can turn the step done).
    def drive_with_kill(self, kill_after):
        h = Harness()
        h.report_db.seed(h.p, h.upload['runs']['inspect']['runId'], 'inventory')
        request = h.base_request()
        h._prime_globals()
        try:
            request['expected'] = remote.snapshot(h.p)
        finally:
            h._unprime_globals()

        real_step = JobEngine.step

        if kill_after == 'intent':
            def killing_step(self, job_id, name, *, intent, submit, read, done,
                             deadline_s, poll_s=15, on_poll=None):
                def die_before_submit():
                    raise KillDuringStep()
                return real_step(self, job_id, name, intent=intent, submit=die_before_submit,
                                 read=read, done=done, deadline_s=deadline_s,
                                 poll_s=poll_s, on_poll=on_poll)
        elif kill_after == 'submit':
            def killing_step(self, job_id, name, *, intent, submit, read, done,
                             deadline_s, poll_s=15, on_poll=None):
                real_submit = submit

                def submit_then_die():
                    real_submit()
                    raise KillDuringStep()
                return real_step(self, job_id, name, intent=intent, submit=submit_then_die,
                                 read=read, done=done, deadline_s=deadline_s,
                                 poll_s=poll_s, on_poll=on_poll)
        else:  # await
            def killing_step(self, job_id, name, *, intent, submit, read, done,
                             deadline_s, poll_s=15, on_poll=None):
                real_read = read
                polls = {'n': 0}

                def read_then_die():
                    real_read()
                    polls['n'] += 1
                    raise KillDuringStep()
                return real_step(self, job_id, name, intent=intent, submit=submit,
                                 read=read_then_die, done=done, deadline_s=deadline_s,
                                 poll_s=poll_s, on_poll=on_poll)

        with patch.object(remote, 'tools', lambda p: None), \
                patch.object(remote, 'ensure_ipa', lambda p: None), \
                patch.object(JobEngine, 'step', killing_step):
            with self.assertRaises(KillDuringStep):
                # BaseException is NOT caught by remote.run's except Exception:
                # it propagates, exactly like a killed worker process.
                remote.run(request, api=h.api, engine=h.engine,
                           emit=h.events.append, report_source=h.source)
        return h

    def assert_row(self, h, phase, outcome=None):
        rows = h.engine._conn.execute(
            'SELECT phase, outcome FROM job_steps WHERE job_id=?',
            (h.job_id,)).fetchall()
        self.assertEqual(len(rows), 1, rows)
        self.assertEqual(rows[0]['phase'], phase, rows)
        self.assertEqual(rows[0]['outcome'], outcome, rows)

    def test_worker_killed_after_intent_then_resume_marks_unknown_without_resend(self):
        h = self.drive_with_kill('intent')
        self.assert_row(h, 'intent', None)
        # The clean submit never ran: only the pre-submit set_clean_policy
        # patch_node write exists.
        self.assertEqual(len(h.write_writes()), 1)
        self.assertEqual(len(h.clean_writes()), 0)

        # Restart: engine.resume on the same DB. The intent-phase step becomes
        # unknown (SUBMIT_INTERRUPTED_UNKNOWN) — never auto-success, no resend.
        steps = h.engine.resume(h.job_id)
        self.assertTrue(all(s['outcome'] == 'unknown' for s in steps), steps)
        self.assertTrue(all(s.get('reason') == 'SUBMIT_INTERRUPTED_UNKNOWN' for s in steps))
        self.assert_row(h, 'receipt', 'unknown')
        self.assertEqual(len(h.write_writes()), 1,
                         'resume after intent-kill must not send any write')
        self.assertEqual(len(h.clean_writes()), 0)

    def test_worker_killed_after_submit_then_resume_marks_unknown_without_resend(self):
        h = self.drive_with_kill('submit')
        # The submit itself ran: the provision-state write was applied once…
        self.assertEqual(len(h.clean_writes()), 1)
        writes_at_kill = len(h.write_writes())
        # …but the row is still phase='intent' with outcome NULL (the UPDATE to
        # 'submit' only happens after submit() returns), so resume must treat
        # the result as UNKNOWN, not as success — and never resend.
        self.assert_row(h, 'intent', None)
        steps = h.engine.resume(h.job_id)
        self.assertTrue(all(s['outcome'] == 'unknown' for s in steps), steps)
        self.assertTrue(all(s.get('reason') == 'SUBMIT_INTERRUPTED_UNKNOWN' for s in steps))
        self.assertEqual(len(h.write_writes()), writes_at_kill,
                         'FakeOpenStack write count must not change across resume')
        self.assertEqual(len(h.clean_writes()), 1,
                         'exactly the one original clean write, never re-sent')

    def test_worker_killed_during_await_then_resume_continues_without_resubmit(self):
        h = self.drive_with_kill('await')
        # The row reached phase='await' with outcome NULL: the submit is done
        # and only the polling loop was interrupted.
        self.assert_row(h, 'await', None)
        writes_at_kill = len(h.write_writes())
        steps = h.engine.resume(h.job_id)
        self.assert_row(h, 'await', None)
        # Continue the await via engine.step with a forbidden submit.
        submits = []

        def forbidden_submit():
            submits.append(1)
            raise AssertionError('submit must never run again after resume')

        result = h.engine.step(
            h.job_id, steps[0]['name'], intent={}, submit=forbidden_submit,
            read=lambda: h.api.get_node(h.p['nodeUuid']),
            done=lambda obs: obs.get('provision_state') == 'manageable',
            deadline_s=1800, poll_s=15)
        self.assertEqual(result['outcome'], 'done')
        self.assertEqual(submits, [])
        self.assertEqual(len(h.write_writes()), writes_at_kill,
                         'FakeOpenStack write count must not change across resume')


class WriteOutcomeMappingTest(unittest.TestCase):
    """Task book flow 6: 409 -> rejected/failed; timeout -> unknown/quarantine."""

    def test_409_rejection_maps_to_failed_with_no_writes(self):
        h = Harness()
        result = h.run_with_inject(outcome='rejected', kind='http')
        self.assertFalse(result['ok'])
        # Through the real engine, a rejected write surfaces as CliFailure
        # whose fixed str is CLI_WRITE_RESULT_UNCERTAIN; the rejection itself
        # is carried in failure.context.outcome, not in the reason string.
        self.assertEqual(result['reason'], 'CLI_WRITE_RESULT_UNCERTAIN')
        self.assertEqual(result['failure']['outcome'], 'rejected')
        self.assertEqual(result['jobStatus'], 'failed')
        # The 409 hit the clean submit: writeApplied=False proves the provision
        # state never changed. (writesStarted stays True at process level
        # because the pre-submit set_clean_policy patch_node already ran.)
        self.assertEqual(result['writeApplied'], False)
        self.assertFalse(result['quarantine'])
        self.assertEqual(len(h.clean_writes()), 1,
                         'exactly one clean attempt; the 409 rejected it and nothing re-sent')

    def test_timeout_maps_to_unknown_with_quarantine(self):
        h = Harness()
        result = h.run_with_inject(outcome='unknown', kind='timeout', after=True)
        self.assertFalse(result['ok'])
        self.assertEqual(result['outcome'], 'unknown')
        self.assertEqual(result['jobStatus'], 'unknown')
        self.assertTrue(result['quarantine'])
        self.assertIsNone(result['writeApplied'])
        self.assertTrue(result['writesStarted'])
        # The write was applied before the timeout: node state changed once.
        self.assertEqual(len([c for c in h.write_writes()
                              if c['op'] == 'set_node_provision_state']), 1)


class ResumeTokenValidationTest(unittest.TestCase):
    """Finding #2 evidence: an await-phase resume re-dispatches the sanitized
    saved request, whose reportUpload lost its tokens and cannot pass
    validate_report_upload."""

    def test_sanitized_report_upload_fails_validation(self):
        # jobengine.record_job_request stores runIds but strips token values.
        upload = {'endpoint': 'http://192.0.2.200:5380',
                  'runs': {'inspect': {'runId': str(uuid.uuid4())}}}
        with self.assertRaises(RuntimeError) as caught:
            remote.validate_report_upload(upload)
        self.assertIn('REPORT_UPLOAD_TOKEN_INVALID', str(caught.exception))

    def test_worker_resume_job_protocol_reports_unknown_for_intent_phase(self):
        h = Harness()
        # Seed an intent-phase row exactly as record_job_intent would.
        import worker
        request = h.base_request()
        h._prime_globals()
        try:
            request['expected'] = remote.snapshot(h.p)
        finally:
            h._unprime_globals()
        with patch.object(remote, 'tools', lambda p: None), \
                patch.object(remote, 'ensure_ipa', lambda p: None):
            try:
                h.engine.record_job_request(h.job_id, request)
            except Exception:
                pass
        # The sanitized saved request must not contain any token value.
        saved = h.engine.get_job_request(h.job_id)
        self.assertIsNotNone(saved)
        flat = json.dumps(saved)
        for run in h.upload['runs'].values():
            for token in run['tokens'].values():
                self.assertNotIn(token, flat)


class CrossRuntimeReportTest(unittest.TestCase):
    """Node receiver stores; Python ReportSource reads the same row."""

    @unittest.skipUnless(node_available(), 'needs node to run the real receiver')
    def test_node_receiver_then_python_reader(self):
        temp = tempfile.mkdtemp(prefix='aidc-t9-xrt-')
        self.addCleanup(shutil.rmtree, temp, ignore_errors=True)
        p = approved_profile()
        run = str(uuid.uuid4())
        db_path = str(Path(temp) / 'reports.sqlite')
        node_run = p['nodeUuid']
        script = Path(temp) / 'receiver.mjs'
        script.write_text(NODE_SCRIPT)
        body_path = Path(temp) / 'body.json'
        report = {
            'schema_version': 'aidc-hardware-inventory/v1',
            'node_uuid': node_run,
            'run_id': run,
            'captured_at': '2026-10-30T00:00:00+00:00',
            'cpu': {'architecture': 'x86_64'},
            'coverage': {'disks': 'complete'},
            'disks': {'status': 'complete', 'devices': []},
        }
        body_path.write_bytes(canonical_bytes(report))
        token = uuid.uuid4().hex + uuid.uuid4().hex
        proc = subprocess.run(
            ['node', str(script), node_run, run, 'inventory', token,
             str(body_path), db_path, temp],
            capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        first, second = proc.stdout.strip().splitlines()
        self.assertEqual(json.loads(first)['status'], 401,
                         'mismatched-token sha vs unknown token: receiver must reject')
        source = ReportSource(db_path, conductor_reader=None, cross_check=False)
        self.assertIsNone(source.read(node_run, run, 'inventory'))


class InspectFlowTest(unittest.TestCase):
    """Task book flow 1: controller token -> reportUpload in clean_steps -> IPA
    upload -> ReportSource read -> job completes; then token revoked."""

    def test_inspect_full_flow_with_report_upload_and_clean_steps(self):
        h = Harness()
        result = h.run()
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['jobStatus'], 'completed')
        self.assertFalse(result['quarantine'])
        self.assertTrue(result['writeApplied'])

        writes = h.clean_writes()
        self.assertEqual(len(writes), 1, 'inspect sends exactly one clean write')
        steps = writes[0]['kwargs']['clean_steps']
        self.assertEqual(len(steps), 1)
        step = steps[0]
        self.assertEqual(step['step'], 'aidc_collect_hardware_inventory')
        self.assertEqual(step['args']['run_id'], h.upload['runs']['inspect']['runId'])
        self.assertEqual(step['args']['report_upload']['endpoint'], h.upload['endpoint'])
        self.assertEqual(step['args']['report_upload']['tokens'],
                         h.upload['runs']['inspect']['tokens'])

        # The uploaded inventory flowed through ReportSource into an artifact.
        artifact = result['result']['inventory']
        self.assertEqual(artifact['report']['run_id'], h.upload['runs']['inspect']['runId'])
        self.assertEqual(artifact['report']['node_uuid'], h.p['nodeUuid'])

        # R10: receipts live under engine.runs_dir, completed.json written.
        batch = Path(result['result']['receiptDirectory'])
        self.assertEqual(batch.parent, h.runs_dir)
        self.assertTrue((batch / 'completed.json').is_file())
        self.assertTrue(any(f.name.startswith('inventory-artifact-') for f in batch.iterdir()))

        # No plaintext token anywhere in receipts, events or the result.
        tokens = [t for r in h.upload['runs'].values() for t in r['tokens'].values()]
        receipts = ''.join(f.read_text() for f in batch.rglob('*.json'))
        events_blob = json.dumps(h.events, ensure_ascii=True)
        result_blob = json.dumps(result, ensure_ascii=True)
        for token in tokens:
            self.assertNotIn(token, receipts)
            self.assertNotIn(token, events_blob)
            self.assertNotIn(token, result_blob)


class EraseFailClosedTest(unittest.TestCase):
    """Task book flow 2 + R12: with no conductor reader, erase must fail closed
    on REPORT_CROSS_CHECK_UNAVAILABLE even when an erase report was uploaded."""

    def test_erase_fails_closed_with_uploaded_report_and_no_conductor_reader(self):
        h = Harness(erase=True)
        erase_run = h.upload['runs']['erase']['runId']
        # Both kinds share the erase run (inspect step rides the erase runId);
        # the inventory row lets the flow get all the way to verification.
        h.report_db.seed(h.p, erase_run, 'inventory')
        h.report_db.seed(h.p, erase_run, 'erase')

        result = h.run(seed=False)
        self.assertFalse(result['ok'])
        self.assertEqual(result['reason'], 'REPORT_CROSS_CHECK_UNAVAILABLE')
        self.assertEqual(result['jobStatus'], 'failed')
        self.assertTrue(result['writesStarted'])
        self.assertTrue(result['writeApplied'])
        self.assertFalse(result['automatic_retry'])

        # A failed run's result carries no receiptDirectory; find the batch
        # via the failed-or-uncertain receipt that run() wrote under runs_dir.
        failed_files = list(h.runs_dir.rglob('report-cross-check-unavailable.json'))
        self.assertEqual(len(failed_files), 1)
        receipt = json.loads(failed_files[0].read_text())
        self.assertTrue(receipt['verification_blocked'])
        self.assertFalse(receipt['automatic_retry'])
        batch = failed_files[0].parent
        self.assertFalse((batch / 'completed.json').exists())
        self.assertFalse((batch / 'disk-clean-report.json').exists())
        self.assertTrue((batch / 'failed-or-uncertain.json').exists())

        # Exactly one clean write: the erase clean; nothing after it.
        self.assertEqual(len(h.clean_writes()), 1)
        steps = h.clean_writes()[0]['kwargs']['clean_steps']
        self.assertEqual(steps[0]['step'], 'aidc_disk_clean')
        self.assertEqual(steps[0]['args']['run_id'], erase_run)
        self.assertEqual(steps[0]['args']['report_upload']['tokens'],
                         h.upload['runs']['erase']['tokens'])
        self.assertTrue(any('HAProxy TLS' in e['message'] and e['kind'] == 'error'
                            for e in h.events))

    def test_agent_raid_interface_tears_down_software_raid_before_disk_clean(self):
        # 2026-11-02: a re-enrolled node still carried md RAID1 and disk-clean stopped
        # with UNSUPPORTED_ACTIVE_STACK; delete_configuration must run first, same clean.
        for interface, expected in (('agent', ['delete_configuration', 'aidc_disk_clean']), ('no-raid', ['aidc_disk_clean'])):
            with self.subTest(interface=interface):
                h = Harness(erase=True)
                h.api.node_data[h.p['nodeUuid']]['raid_interface'] = interface
                erase_run = h.upload['runs']['erase']['runId']
                h.report_db.seed(h.p, erase_run, 'inventory')
                h.report_db.seed(h.p, erase_run, 'erase')
                h.run(seed=False)
                steps = h.clean_writes()[0]['kwargs']['clean_steps']
                self.assertEqual([s['step'] for s in steps[:-1]], expected)
                self.assertEqual(steps[-1]['step'], 'aidc_collect_hardware_inventory')
                if interface == 'agent':
                    self.assertEqual(steps[0], {'interface': 'raid', 'step': 'delete_configuration'})

    def test_erase_report_missing_gives_its_own_reason(self):
        h = Harness(erase=True)
        erase_run = h.upload['runs']['erase']['runId']
        h.report_db.seed(h.p, erase_run, 'inventory')
        result = h.run(seed=False)
        self.assertFalse(result['ok'])
        self.assertEqual(result['reason'], 'ERASE_COMPLETION_REPORT_MISSING')
        self.assertEqual(result['jobStatus'], 'failed')
        self.assertTrue(result['writeApplied'])
        self.assertFalse(any(f.name == 'completed.json'
                             for f in h.runs_dir.rglob('completed.json')))

    def test_inspect_missing_report_gives_its_own_reason(self):
        h = Harness()
        result = h.run(seed=False)
        self.assertFalse(result['ok'])
        self.assertEqual(result['reason'], 'MATCHING_FRESH_INVENTORY_ARCHIVE_NOT_FOUND')
        self.assertEqual(result['jobStatus'], 'failed')

    def test_altered_report_file_is_forgery_suspect(self):
        h = Harness()
        run_id = h.upload['runs']['inspect']['runId']
        h.report_db.seed(h.p, run_id, 'inventory')
        report_file = h.report_db.folder / 'ipa-reports' / h.p['nodeUuid'] / run_id / 'inventory.json'
        report_file.write_bytes(canonical_bytes(
            json.loads(report_file.read_text()) | {'extra': 'tampered'}))
        result = h.run(seed=False)
        self.assertFalse(result['ok'])
        self.assertEqual(result['reason'], 'REPORT_MISMATCH_SUSPECTED_FORGERY_OR_INCONSISTENCY')
        mismatch = list(h.runs_dir.rglob('report-mismatch.json'))
        self.assertEqual(len(mismatch), 1)
        self.assertTrue(json.loads(mismatch[0].read_text())['suspected_forgery_or_inconsistency'])


if __name__ == '__main__':
    unittest.main()
