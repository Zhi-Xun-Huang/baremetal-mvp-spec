"""Synthetic unit tests for W-14 WP-C Python modules (Round 1 & Round 2):
- server/jobengine.py (C2 / I3 / R4 / R5 / R7 / R8 / R10)
- server/os_credentials.py (C4 / I4)
- server/worker.py (I1 / I6 / R5 / R10 / R12)
"""
from __future__ import annotations

import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest

SERVER_DIR = Path(__file__).resolve().parent.parent / 'server'
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from jobengine import JobEngine, map_step_to_job_status
from openstack_api import ApiFailure
import os_credentials
import worker


class JobEngineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix='aidc-jobengine-')
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.db_path = self.base / 'jobengine.sqlite'
        self.runs_dir = self.base / 'runs'

    def test_step_lifecycle_intent_submit_await_verify_receipt(self) -> None:
        clock = [100.0]
        sleeps: list[float] = []

        def fake_time() -> float:
            return clock[0]

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            clock[0] += seconds

        engine = JobEngine(
            self.db_path,
            runs_dir=self.runs_dir,
            time_fn=fake_time,
            sleep_fn=fake_sleep,
        )
        self.addCleanup(engine.close)

        job_id = '11111111-2222-3333-4444-555555555555'
        engine.record_job_intent(
            job_id,
            {
                'action': 'prepare',
                'node_uuid': 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                'storageMode': 'direct',
            },
        )

        submit_calls = 0
        read_states = [
            {'provision_state': 'verifying'},
            {'provision_state': 'manageable'},
        ]

        def submit():
            nonlocal submit_calls
            submit_calls += 1
            return {'accepted': True, 'target': 'manage'}

        def read():
            return read_states.pop(0) if len(read_states) > 1 else read_states[0]

        def done(obs: dict):
            return obs.get('provision_state') == 'manageable'

        res = engine.step(
            job_id,
            'manage-node',
            intent={'scope': 'ironic', 'op': 'set_node_provision_state'},
            submit=submit,
            read=read,
            done=done,
            deadline_s=60,
            poll_s=15,
        )

        self.assertEqual(res['outcome'], 'done')
        self.assertEqual(res['jobStatus'], 'completed')
        self.assertEqual(res['quarantine'], False)
        self.assertEqual(res['writeApplied'], True)
        self.assertEqual(res['observed'], {'provision_state': 'manageable'})
        self.assertEqual(res['submit'], {'accepted': True, 'target': 'manage'})
        self.assertIsNone(res['reason'])
        self.assertEqual(submit_calls, 1)
        self.assertEqual(sleeps, [15.0])

        engine.record_job_completed(
            job_id,
            action='prepare',
            node_uuid='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        )
        receipts = engine.list_receipts(job_id)
        self.assertIn('intent.json', receipts)
        self.assertIn('01-intent.json', receipts)
        self.assertIn('completed.json', receipts)
        self.assertEqual(receipts['01-intent.json']['automatic_retry'], False)

    def test_interrupted_before_submit_marks_unknown_and_never_resends(self) -> None:
        engine1 = JobEngine(self.db_path, runs_dir=self.runs_dir)
        job_id = '22222222-3333-4444-5555-666666666666'
        engine1.record_job_intent(job_id, {'action': 'erase', 'node_uuid': 'node-1'})

        class SimulatedProcessKill(BaseException):
            pass

        submit_calls = 0

        def crashing_submit():
            nonlocal submit_calls
            submit_calls += 1
            raise SimulatedProcessKill('killed mid-flight')

        with self.assertRaises(SimulatedProcessKill):
            engine1.step(
                job_id,
                'clean-erase',
                intent={'scope': 'ironic', 'op': 'clean'},
                submit=crashing_submit,
                read=lambda: {'provision_state': 'cleaning'},
                done=lambda _: False,
                deadline_s=30,
            )
        engine1.close()

        engine2 = JobEngine(self.db_path, runs_dir=self.runs_dir)
        self.addCleanup(engine2.close)

        resumed = engine2.resume(job_id)
        self.assertEqual(len(resumed), 1)
        self.assertEqual(resumed[0]['outcome'], 'unknown')
        self.assertEqual(resumed[0]['reason'], 'SUBMIT_INTERRUPTED_UNKNOWN')
        self.assertTrue(resumed[0]['writesStarted'])

        def forbidden_submit():
            nonlocal submit_calls
            submit_calls += 1
            raise AssertionError('submit() must NEVER be called again after interrupted intent!')

        step_res = engine2.step(
            job_id,
            'clean-erase',
            intent={'scope': 'ironic', 'op': 'clean'},
            submit=forbidden_submit,
            read=lambda: {'provision_state': 'cleaning'},
            done=lambda _: True,
            deadline_s=30,
        )
        self.assertEqual(step_res['outcome'], 'unknown')
        self.assertEqual(step_res['jobStatus'], 'unknown')
        self.assertEqual(step_res['quarantine'], True)
        self.assertEqual(submit_calls, 1)

        failed_receipt = engine2.get_receipt(job_id, 'failed-or-uncertain.json')
        self.assertIsNotNone(failed_receipt)
        self.assertEqual(failed_receipt['writesStarted'], True)
        self.assertEqual(failed_receipt['no_retry'], True)

    def test_interrupted_after_submit_resumes_await_without_resubmitting(self) -> None:
        engine1 = JobEngine(self.db_path, runs_dir=self.runs_dir)
        job_id = '33333333-4444-5555-6666-777777777777'
        engine1.record_job_intent(job_id, {'action': 'deploy', 'node_uuid': 'node-1'})

        class SimulatedAwaitKill(BaseException):
            pass

        submit_calls = 0

        def first_submit():
            nonlocal submit_calls
            submit_calls += 1
            return {'deploy_started': True}

        def crashing_read():
            raise SimulatedAwaitKill('worker restarted during await')

        with self.assertRaises(SimulatedAwaitKill):
            engine1.step(
                job_id,
                'deploy-active',
                intent={'scope': 'ironic', 'op': 'deploy'},
                submit=first_submit,
                read=crashing_read,
                done=lambda _: False,
                deadline_s=60,
            )
        engine1.close()
        self.assertEqual(submit_calls, 1)

        engine2 = JobEngine(self.db_path, runs_dir=self.runs_dir)
        self.addCleanup(engine2.close)

        self.assertEqual(engine2.resumable_jobs(), [job_id])
        resumed = engine2.resume(job_id)
        self.assertEqual(len(resumed), 1)
        self.assertEqual(resumed[0]['phase'], 'await')
        self.assertIsNone(resumed[0]['outcome'])

        def forbidden_submit():
            nonlocal submit_calls
            submit_calls += 1
            raise AssertionError('submit() must NOT be called when resuming from await!')

        polls = [
            {'provision_state': 'deploying'},
            {'provision_state': 'active'},
        ]

        res = engine2.step(
            job_id,
            'deploy-active',
            intent={'scope': 'ironic', 'op': 'deploy'},
            submit=forbidden_submit,
            read=lambda: polls.pop(0) if len(polls) > 1 else polls[0],
            done=lambda obs: obs.get('provision_state') == 'active',
            deadline_s=60,
            poll_s=0,
        )
        self.assertEqual(res['outcome'], 'done')
        self.assertEqual(res['submit'], {'deploy_started': True})
        self.assertEqual(res['observed'], {'provision_state': 'active'})
        self.assertEqual(submit_calls, 1)

    def test_r4_outcome_mapping_table_all_rows(self) -> None:
        """R4: Test every row of the §9 R4 outcome mapping table."""
        clock = [0.0]

        def fake_time() -> float:
            return clock[0]

        def fake_sleep(sec: float) -> None:
            clock[0] += max(sec, 1.0)

        engine = JobEngine(
            self.db_path,
            runs_dir=self.runs_dir,
            time_fn=fake_time,
            sleep_fn=fake_sleep,
        )
        self.addCleanup(engine.close)

        # Row 1: submit raises ApiFailure(outcome='rejected') -> failed, writeApplied=False, writesStarted=False, quarantine=False
        r1 = engine.step(
            'job-r4-rejected',
            'step-1',
            intent={'op': 'patch_node'},
            submit=lambda: (_ for _ in ()).throw(
                ApiFailure('http', 'patch_node', write=True, outcome='rejected')
            ),
            read=lambda: {'provision_state': 'manageable'},
            done=lambda _: False,
            deadline_s=10,
        )
        self.assertEqual(r1['outcome'], 'failed')
        self.assertEqual(r1['jobStatus'], 'failed')
        self.assertEqual(r1['quarantine'], False)
        self.assertEqual(r1['writesStarted'], False)
        self.assertEqual(r1['writeApplied'], False)
        self.assertEqual(r1['receipt']['writeApplied'], False)
        self.assertEqual(r1['receipt']['writesStarted'], False)
        failed_rec_1 = engine.get_receipt('job-r4-rejected', 'failed-or-uncertain.json')
        self.assertEqual(failed_rec_1['writeApplied'], False)
        self.assertEqual(failed_rec_1['writesStarted'], False)

        # Row 2: submit succeeds, then done() returns 'failed:<reason>' -> failed, writesStarted=True, writeApplied=True, receipt retains intent & submit evidence
        r2 = engine.step(
            'job-r4-done-failed',
            'step-1',
            intent={'op': 'set_node_provision_state', 'target': 'active'},
            submit=lambda: {'deploy_accepted': True, 'request_id': 'req-002'},
            read=lambda: {'provision_state': 'deploy failed', 'last_error': 'PRESENT'},
            done=lambda obs: 'failed:DEPLOY_FAILED_RETAIN_OS_AND_EVIDENCE'
            if obs.get('provision_state') == 'deploy failed'
            else False,
            deadline_s=30,
        )
        self.assertEqual(r2['outcome'], 'failed')
        self.assertEqual(r2['jobStatus'], 'failed')
        self.assertEqual(r2['quarantine'], False)
        self.assertEqual(r2['writesStarted'], True)
        self.assertEqual(r2['writeApplied'], True)
        self.assertEqual(r2['reason'], 'DEPLOY_FAILED_RETAIN_OS_AND_EVIDENCE')
        self.assertEqual(r2['receipt']['intent']['op'], 'set_node_provision_state')
        self.assertEqual(r2['receipt']['submit'], {'deploy_accepted': True, 'request_id': 'req-002'})
        self.assertEqual(r2['receipt']['writesStarted'], True)
        self.assertEqual(r2['receipt']['writeApplied'], True)
        failed_rec_2 = engine.get_receipt('job-r4-done-failed', 'failed-or-uncertain.json')
        self.assertEqual(failed_rec_2['writesStarted'], True)
        self.assertEqual(failed_rec_2['writeApplied'], True)

        # Row 3: submit raises ApiFailure(outcome='unknown') -> unknown + quarantine, writesStarted=True
        r3 = engine.step(
            'job-r4-unknown',
            'step-1',
            intent={'op': 'set_node_provision_state', 'target': 'clean'},
            submit=lambda: (_ for _ in ()).throw(
                ApiFailure('timeout', 'set_node_provision_state', write=True, outcome='unknown')
            ),
            read=lambda: {'provision_state': 'cleaning'},
            done=lambda _: False,
            deadline_s=30,
        )
        self.assertEqual(r3['outcome'], 'unknown')
        self.assertEqual(r3['jobStatus'], 'unknown')
        self.assertEqual(r3['quarantine'], True)
        self.assertEqual(r3['writesStarted'], True)
        self.assertEqual(r3['writeApplied'], True)

        # Row 4: submit succeeds, await reaches deadline -> timeout -> jobStatus 'unknown' + quarantine
        r4 = engine.step(
            'job-r4-timeout',
            'step-1',
            intent={'op': 'set_node_provision_state', 'target': 'clean'},
            submit=lambda: {'clean_accepted': True},
            read=lambda: {'provision_state': 'cleaning'},
            done=lambda _: False,
            deadline_s=30,
            poll_s=15,
        )
        self.assertEqual(r4['outcome'], 'timeout')
        self.assertEqual(r4['jobStatus'], 'unknown')
        self.assertEqual(r4['quarantine'], True)
        self.assertEqual(r4['writesStarted'], True)
        self.assertEqual(r4['writeApplied'], True)
        self.assertEqual(r4['receipt']['submit'], {'clean_accepted': True})

    def test_r7_on_poll_called_only_on_state_change_and_r8_read_exception_continues_to_timeout(self) -> None:
        """R7 & R8: on_poll fires only when observed state changes; read() exceptions are recorded and polling continues until deadline."""
        clock = [0.0]

        def fake_time() -> float:
            return clock[0]

        def fake_sleep(sec: float) -> None:
            clock[0] += max(sec, 1.0)

        engine = JobEngine(
            self.db_path,
            runs_dir=self.runs_dir,
            time_fn=fake_time,
            sleep_fn=fake_sleep,
        )
        self.addCleanup(engine.close)

        # Part A (R7): on_poll called only when observed dict changes
        polled_events: list[dict] = []
        sequence = [
            {'provision_state': 'cleaning', 'clean_step': 'erase'},
            {'provision_state': 'cleaning', 'clean_step': 'erase'},  # duplicate -> should NOT fire on_poll
            {'provision_state': 'cleaning', 'clean_step': 'inventory'},  # changed -> SHOULD fire on_poll
            {'provision_state': 'cleaning', 'clean_step': 'inventory'},  # duplicate -> should NOT fire
            {'provision_state': 'manageable', 'clean_step': None},  # changed -> SHOULD fire & finish
        ]

        res_poll = engine.step(
            'job-r7-poll',
            'clean-step',
            intent={'op': 'clean'},
            submit=lambda: {'accepted': True},
            read=lambda: sequence.pop(0) if len(sequence) > 1 else sequence[0],
            done=lambda obs: obs.get('provision_state') == 'manageable',
            deadline_s=120,
            poll_s=10,
            on_poll=lambda obs: polled_events.append(dict(obs)),
        )
        self.assertEqual(res_poll['outcome'], 'done')
        self.assertEqual(
            polled_events,
            [
                {'provision_state': 'cleaning', 'clean_step': 'erase'},
                {'provision_state': 'cleaning', 'clean_step': 'inventory'},
                {'provision_state': 'manageable', 'clean_step': None},
            ],
        )

        # Part B (R8): read() raises exceptions during await -> records error & continues until deadline -> timeout
        read_attempts = 0

        def flaky_read():
            nonlocal read_attempts
            read_attempts += 1
            raise RuntimeError(f'TRANSIENT_READ_ERR_{read_attempts}')

        start_clock = clock[0]
        res_err = engine.step(
            'job-r8-read-err',
            'await-step',
            intent={'op': 'manage'},
            submit=lambda: {'accepted': True},
            read=flaky_read,
            done=lambda _: False,
            deadline_s=30,
            poll_s=10,
        )
        self.assertEqual(res_err['outcome'], 'timeout')
        self.assertEqual(res_err['jobStatus'], 'unknown')
        self.assertGreaterEqual(read_attempts, 3)
        self.assertEqual(res_err['readErrors'], read_attempts)
        self.assertIn('TRANSIENT_READ_ERR_', res_err['lastReadError'])
        self.assertGreaterEqual(clock[0] - start_clock, 30.0)


class OsCredentialsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix='aidc-oscred-')
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)

    def _write_config(self, payload: dict, *, mode_str: str = '0600') -> Path:
        cfg = self.base / 'openstack.json'
        cfg.write_text(json.dumps(payload), encoding='utf-8')
        try:
            os.chmod(cfg, int(mode_str, 8))
        except OSError:
            pass
        (self.base / 'openstack.json.mode').write_text(mode_str, encoding='utf-8')
        return cfg

    def test_refuses_non_0600_and_placeholders(self) -> None:
        valid_payload = {
            'auth_url': 'https://10.0.0.10:5000/v3',
            'daily': {
                'application_credential_id': 'app-cred-id-123',
                'application_credential_secret': 'SUPER_SECRET_DAILY_VAL',
            },
            'onboard': {
                'username': 'ironic-onboard-admin',
                'password': 'SUPER_SECRET_ONBOARD_PASS',
                'user_domain_name': 'Default',
                'system_scope': 'all',
            },
        }
        bad_perm_cfg = self._write_config(valid_payload, mode_str='0644')
        with self.assertRaises(os_credentials.CredentialConfigError) as ctx:
            os_credentials.session_factory(bad_perm_cfg)
        self.assertEqual(ctx.exception.code, 'CREDENTIAL_FILE_PERMISSIONS_INVALID')

        placeholder_payload = {
            **valid_payload,
            'daily': {
                'application_credential_id': 'app-cred-id-123',
                'application_credential_secret': '<REPLACE_WITH_SECRET>',
            },
        }
        placeholder_cfg = self._write_config(placeholder_payload, mode_str='0600')
        sf = os_credentials.session_factory(placeholder_cfg)
        with self.assertRaises(os_credentials.CredentialConfigError) as ctx2:
            sf('daily')
        self.assertIn('CREDENTIAL_PLACEHOLDER_FORBIDDEN', ctx2.exception.code)

    def test_daily_cached_and_onboard_uncached_without_secret_leaks(self) -> None:
        payload = {
            'auth_url': 'https://10.0.0.10:5000/v3',
            'project_id': 'proj-uuid-001',
            'daily': {
                'application_credential_id': 'app-cred-id-123',
                'application_credential_secret': 'SUPER_SECRET_DAILY_VAL',
            },
            'onboard': {
                'username': 'ironic-onboard-admin',
                'password': 'SUPER_SECRET_ONBOARD_PASS',
                'user_domain_name': 'Default',
                'system_scope': 'all',
            },
        }
        cfg = self._write_config(payload, mode_str='0600')
        calls: list[tuple[str, dict]] = []

        def fake_builder(kind: str, *, auth_url: str, verify, timeout: float, params: dict):
            calls.append((kind, {'auth_url': auth_url, 'keys': sorted(params.keys())}))
            return os_credentials._RedactedSessionWrapper(
                kind=kind,
                auth=os_credentials._RedactedAuthPlugin(
                    kind,
                    auth_url,
                    project_id=params.get('project_id'),
                    system_scope=params.get('system_scope'),
                ),
                verify=verify,
                timeout=timeout,
                project_id=params.get('project_id'),
            )

        sf = os_credentials.session_factory(cfg, session_builder=fake_builder)
        d1 = sf('daily')
        d2 = sf('daily')
        self.assertIs(d1, d2)

        o1 = sf('onboard')
        o2 = sf('onboard')
        self.assertIsNot(o1, o2)
        self.assertEqual([c[0] for c in calls], ['daily', 'onboard', 'onboard'])

        for obj in (d1, d1.auth, o1, o1.auth):
            text = f'{repr(obj)} {str(obj)}'
            self.assertNotIn('SUPER_SECRET_DAILY_VAL', text)
            self.assertNotIn('SUPER_SECRET_ONBOARD_PASS', text)

    def test_network_credential_is_separate_project_and_optional(self) -> None:
        payload = {
            'auth_url': 'https://10.0.0.10:5000/v3',
            'project_id': 'demo-project',
            'daily': {'application_credential_id': 'daily-id', 'application_credential_secret': 'SECRET_DAILY'},
            'network': {'application_credential_id': 'net-id', 'application_credential_secret': 'SECRET_NET',
                        'project_id': 'network-owner-project'},
        }
        cfg = self._write_config(payload, mode_str='0600')
        seen: list[tuple[str, dict]] = []

        def fake_builder(kind, *, auth_url, verify, timeout, params):
            seen.append((kind, dict(params)))
            return object()

        sf = os_credentials.session_factory(cfg, session_builder=fake_builder)
        self.assertIs(sf('network'), sf('network'))
        self.assertEqual(seen[0][1]['application_credential_id'], 'net-id')
        self.assertEqual(seen[0][1]['project_id'], 'network-owner-project')
        sf('daily')
        self.assertEqual(seen[1][1]['project_id'], 'demo-project')
        no_network = self._write_config({k: v for k, v in payload.items() if k != 'network'}, mode_str='0600')
        with self.assertRaises(os_credentials.CredentialConfigError) as ctx:
            os_credentials.session_factory(no_network, session_builder=fake_builder)('network')
        self.assertIn('CREDENTIAL_SECTION_MISSING', ctx.exception.code)


class WorkerProtocolTests(unittest.TestCase):
    def test_worker_streams_events_and_result_and_supports_resume_job(self) -> None:
        with tempfile.TemporaryDirectory(prefix='aidc-worker-') as tmp:
            db_path = Path(tmp) / 'jobengine.sqlite'
            runs_dir = Path(tmp) / 'runs'
            eng = JobEngine(db_path, runs_dir=runs_dir)
            job_id = '99999999-8888-7777-6666-555555555555'
            eng._conn.execute(
                """
                INSERT INTO job_steps(
                    job_id, step_seq, name, phase, outcome, reason,
                    writes_started, intent_json, created_at, updated_at
                )
                VALUES (?, 1, 'clean-step', 'intent', NULL, NULL, 1, '{"op":"clean"}', '2026-10-30T00:00:00Z', '2026-10-30T00:00:00Z')
                """,
                (job_id,),
            )
            eng.close()

            stdin = io.StringIO(
                json.dumps(
                    {
                        'action': 'resume-job',
                        'jobId': job_id,
                        '_dbPath': str(db_path),
                        '_runsDir': str(runs_dir),
                    }
                )
            )
            stdout = io.StringIO()
            rc = worker.main(stdin=stdin, stdout=stdout)
            self.assertEqual(rc, 0)
            lines = [line for line in stdout.getvalue().splitlines() if line.strip()]
            self.assertTrue(any(line.startswith('AIDC_DEMO_RESULT ') for line in lines))
            result_line = next(line for line in lines if line.startswith('AIDC_DEMO_RESULT '))
            payload = json.loads(result_line[len('AIDC_DEMO_RESULT '):])
            self.assertEqual(payload['ok'], False)
            self.assertEqual(payload['writesStarted'], True)
            self.assertEqual(payload['reason'], 'SUBMIT_INTERRUPTED_UNKNOWN')

    def test_r10_runs_dir_and_r12_report_source_injection_and_missing_module_error(self) -> None:
        """R10 & R12: worker injects runs_dir and ReportSource(db_path, conductor_reader=..., cross_check=...) into run(); errors clearly if report_source.py is missing when required."""
        with tempfile.TemporaryDirectory(prefix='aidc-worker-r12-') as tmp:
            db_path = Path(tmp) / 'jobengine.sqlite'
            runs_dir = Path(tmp) / 'custom-runs'
            report_db = Path(tmp) / 'ipa-reports.sqlite'

            # 1. If report_source.py is unavailable and is required -> clear error REPORT_SOURCE_MODULE_MISSING
            saved_mod = sys.modules.get('report_source')
            sys.modules['report_source'] = None  # type: ignore[assignment]
            try:
                res_missing = worker.dispatch_request(
                    {
                        'action': 'inspect',
                        '_dbPath': str(db_path),
                        '_runsDir': str(runs_dir),
                        '_reportDbPath': str(report_db),
                        '_requireReportSource': True,
                    }
                )
                self.assertEqual(res_missing['ok'], False)
                self.assertEqual(res_missing['reason'], 'REPORT_SOURCE_MODULE_MISSING')

                # 2. Provide synthetic report_source module and verify worker constructs ReportSource with db_path, conductor_reader, cross_check and passes it + runs_dir to remote.run
                constructed: list[dict] = []

                class FakeReportSource:
                    def __init__(self, path: str, *, conductor_reader=None, cross_check: bool = True):
                        constructed.append(
                            {
                                'path': path,
                                'conductor_reader': conductor_reader,
                                'cross_check': cross_check,
                            }
                        )

                fake_rs_mod = types.ModuleType('report_source')
                fake_rs_mod.ReportSource = FakeReportSource  # type: ignore[attr-defined]
                sys.modules['report_source'] = fake_rs_mod

                import remote as remote_mod

                orig_run = getattr(remote_mod, 'run', None)
                captured_call: dict = {}

                def spy_run(request, *, api, engine, emit, report_source=None):
                    captured_call['request'] = request
                    captured_call['engine_runs_dir'] = str(engine.runs_dir)
                    captured_call['report_source'] = report_source
                    return {'ok': True, 'writesStarted': False, 'receiptDirectory': str(engine.runs_dir)}

                remote_mod.run = spy_run  # type: ignore[attr-defined]
                try:
                    res_ok = worker.dispatch_request(
                        {
                            'action': 'inspect',
                            '_dbPath': str(db_path),
                            '_runsDir': str(runs_dir),
                            '_reportDbPath': str(report_db),
                            '_crossCheckConductor': False,
                            '_requireReportSource': True,
                        }
                    )
                finally:
                    if orig_run is not None:
                        remote_mod.run = orig_run  # type: ignore[attr-defined]

                self.assertEqual(res_ok['ok'], True)
                self.assertEqual(len(constructed), 1)
                self.assertEqual(constructed[0]['path'], str(report_db))
                self.assertEqual(constructed[0]['cross_check'], False)
                self.assertIsNone(constructed[0]['conductor_reader'])
                self.assertIsInstance(captured_call['report_source'], FakeReportSource)
                self.assertEqual(captured_call['engine_runs_dir'], str(runs_dir))
                self.assertEqual(captured_call['request']['receiptRoot'], str(runs_dir))
            finally:
                if saved_mod is not None:
                    sys.modules['report_source'] = saved_mod
                else:
                    sys.modules.pop('report_source', None)

            # 3. Verify real server/report_source.py ReportSource is directly imported with cross_check=True and conductor_reader=None (fail-closed on erase)
            import hashlib
            import sqlite3
            from report_source import ReportMismatch, ReportSource as RealReportSource

            real_rs = worker.build_report_source(str(report_db), required=True)
            self.assertIsInstance(real_rs, RealReportSource)
            self.assertEqual(real_rs.db_path, str(report_db))
            self.assertEqual(real_rs.cross_check, True)
            self.assertIsNone(real_rs.conductor_reader)

            # Seed an uploaded 'erase' report and verify real_rs.read(..., 'erase') fails closed with REPORT_CROSS_CHECK_UNAVAILABLE
            node_uuid = '11111111-2222-4333-8444-555555555555'
            run_id = '66666666-7777-4888-8999-aaaaaaaaaaaa'
            erase_file = Path(tmp) / 'erase-report.json'
            erase_bytes = json.dumps({'node_uuid': node_uuid, 'run_id': run_id, 'status': 'completed'}).encode('utf-8')
            erase_file.write_bytes(erase_bytes)
            erase_sha = hashlib.sha256(erase_bytes).hexdigest()
            conn = sqlite3.connect(str(report_db))
            conn.execute(
                'CREATE TABLE reports(node TEXT, run TEXT, kind TEXT, sha256 TEXT, bytes INTEGER, received_at INTEGER, file TEXT, PRIMARY KEY(node, run, kind))'
            )
            conn.execute(
                'INSERT INTO reports VALUES (?, ?, ?, ?, ?, ?, ?)',
                (node_uuid, run_id, 'erase', erase_sha, len(erase_bytes), 1700000000000, str(erase_file)),
            )
            conn.commit()
            conn.close()

            with self.assertRaises(ReportMismatch) as ctx:
                real_rs.read(node_uuid, run_id, 'erase')
            self.assertEqual(ctx.exception.reason, 'REPORT_CROSS_CHECK_UNAVAILABLE')

    def test_t10_resume_job_continues_await_with_fake_openstack_zero_writes_no_token_needed(self) -> None:
        """T10 #2: worker resume-job continues await step via engine.step(submit=forbidden) with 0 writes on FakeOpenStack and without needing reportUpload tokens."""
        from fake_openstack import FakeOpenStack

        with tempfile.TemporaryDirectory(prefix='aidc-worker-t10-resume-') as tmp:
            db_path = Path(tmp) / 'jobengine.sqlite'
            runs_dir = Path(tmp) / 'runs'
            node_uuid = '11111111-2222-4333-8444-555555555555'
            node_name = 'syn-node-t10'

            # 1. Seed a job in 'await' phase whose saved request had its reportUpload tokens redacted by record_job_request
            eng = JobEngine(db_path, runs_dir=runs_dir)
            job_done = 'aaaa1111-2222-4333-8444-555555555555'
            eng.record_job_request(
                job_done,
                {
                    'action': 'inspect',
                    'jobId': job_done,
                    'profile': {'nodeUuid': node_uuid, 'nodeName': node_name},
                    'reportUpload': {
                        'endpoint': 'http://192.0.2.200:5380',
                        'runs': {
                            'inspect': {
                                'runId': 'bbbb1111-2222-4333-8444-555555555555',
                                'tokens': {'inventory': 'a' * 64},
                            }
                        },
                    },
                },
            )
            eng._conn.execute(
                """
                INSERT INTO job_steps(
                    job_id, step_seq, name, phase, outcome, reason,
                    writes_started, write_applied, intent_json, submit_json, created_at, updated_at
                )
                VALUES (?, 1, '1-clean', 'await', NULL, NULL, 1, 1, ?, '{"accepted":true}', '2026-10-30T00:00:00Z', '2026-10-30T00:00:00Z')
                """,
                (
                    job_done,
                    json.dumps({'node_uuid': node_uuid, 'operation': 'clean', 'expected': 'manageable', 'automatic_retry': False}),
                ),
            )
            eng.close()

            fake_api = FakeOpenStack(
                nodes=[
                    {
                        'uuid': node_uuid,
                        'id': node_uuid,
                        'name': node_name,
                        'provision_state': 'manageable',
                        'target_provision_state': None,
                        'power_state': 'power off',
                        'target_power_state': None,
                        'maintenance': False,
                        'reservation': None,
                        'last_error': None,
                    }
                ]
            )
            events: list[dict] = []
            res_done = worker.dispatch_request(
                {
                    'action': 'resume-job',
                    'jobId': job_done,
                    '_dbPath': str(db_path),
                    '_runsDir': str(runs_dir),
                    '_resumePollS': 0,
                },
                api=fake_api,
                emit=events.append,
            )
            self.assertEqual(res_done['ok'], True)
            self.assertEqual(res_done['jobStatus'], 'completed')
            self.assertEqual(res_done['quarantine'], False)
            self.assertEqual(res_done['writeApplied'], True)
            self.assertEqual([c for c in fake_api.calls if c['write']], [], 'FakeOpenStack write count must be 0 during resume-job')

            # 2. Seed a job in 'await' where node entered 'clean failed' -> maps to R4 failed (writesStarted=True, writeApplied=True, jobStatus='failed')
            job_failed = 'cccc1111-2222-4333-8444-555555555555'
            eng2 = JobEngine(db_path, runs_dir=runs_dir)
            eng2.record_job_request(
                job_failed,
                {
                    'action': 'erase',
                    'jobId': job_failed,
                    'profile': {'nodeUuid': node_uuid, 'nodeName': node_name},
                },
            )
            eng2._conn.execute(
                """
                INSERT INTO job_steps(
                    job_id, step_seq, name, phase, outcome, reason,
                    writes_started, write_applied, intent_json, submit_json, created_at, updated_at
                )
                VALUES (?, 1, '1-clean', 'submit', NULL, NULL, 1, 1, ?, '{"accepted":true}', '2026-10-30T00:00:00Z', '2026-10-30T00:00:00Z')
                """,
                (
                    job_failed,
                    json.dumps({'node_uuid': node_uuid, 'operation': 'clean', 'expected': 'manageable', 'automatic_retry': False}),
                ),
            )
            eng2.close()

            fake_api_fail = FakeOpenStack(
                nodes=[
                    {
                        'uuid': node_uuid,
                        'id': node_uuid,
                        'name': node_name,
                        'provision_state': 'clean failed',
                        'target_provision_state': None,
                        'power_state': 'power off',
                        'target_power_state': None,
                        'maintenance': True,
                        'reservation': None,
                        'last_error': 'disk clean step failed',
                    }
                ]
            )
            res_failed = worker.dispatch_request(
                {
                    'action': 'resume-job',
                    'jobId': job_failed,
                    '_dbPath': str(db_path),
                    '_runsDir': str(runs_dir),
                    '_resumePollS': 0,
                },
                api=fake_api_fail,
            )
            self.assertEqual(res_failed['ok'], False)
            self.assertEqual(res_failed['outcome'], 'failed')
            self.assertEqual(res_failed['jobStatus'], 'failed')
            self.assertEqual(res_failed['quarantine'], False)
            self.assertEqual(res_failed['writeApplied'], True)
            self.assertEqual([c for c in fake_api_fail.calls if c['write']], [], 'FakeOpenStack write count must be 0 during resume-job')


if __name__ == '__main__':
    unittest.main()
