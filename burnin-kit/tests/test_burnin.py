"""Pure synthetic tests: no GPU commands, network calls or package installs."""
from copy import deepcopy
from collections import deque
from io import BytesIO
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

KIT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(KIT))
from aidc_burnin.cmdline import parse_cmdline, read_args, ArgsError
from aidc_burnin.commands import CommandResult, CommandError, CommandTimeout, SubprocessCommands, FakeCommands
from aidc_burnin.collect import parse_xml, modinfo_fields, parse_xids, bind_indices, CollectionError, SMI, SMI_QUERY, MODINFO, DMESG
from aidc_burnin.dcgm_normalize import normalize
from aidc_burnin.upload import Uploader, UploadResult, encode, MAX_BYTES, NoRedirect
from aidc_burnin.runner import run, main, START_ENGINE, STOP_ENGINE, DCGM_VERSION, TELEMETRY
import aidc_burnin.runner as runner_module
from aidc_burnin.runner import dcgm_progress, DcgmLogTail

_LOG_DIR = tempfile.TemporaryDirectory()


def setUpModule():
    # Never touch the host's /var/log during offline tests.
    runner_module.DCGM_LOG_DIR = _LOG_DIR.name


def tearDownModule():
    _LOG_DIR.cleanup()

FIXTURES = Path(__file__).parent / 'fixtures'
TOKEN = 'a1' * 32
NODE = '11111111-1111-4111-8111-111111111111'
RUN = '22222222-2222-4222-8222-222222222222'
CMDLINE = f'quiet aidc.report_endpoint=http://reports.invalid aidc.report_token={TOKEN} aidc.run_id={RUN} aidc.node_uuid={NODE} aidc.level=2'
MODULE = b'version: 580.105.08\nlicense: Dual MIT/GPL\n'


def xml(name='synthetic-5090.xml'):
    return (FIXTURES / name).read_bytes()


def diag(status='Pass'):
    return json.dumps({'DCGM Diagnostic': {'test_categories': [{'category': 'Synthetic', 'tests': [
        {'name': 'synthetic-test', 'results': [{'entity_group': 'GPU', 'entity_group_id': 1,
                                             'entity_id': 0, 'status': status}]}]}]}}).encode()


class RecordingUploader:
    def __init__(self, ok=True, raises=False):
        self.reports = []
        self.ok, self.raises = ok, raises

    def upload(self, report):
        self.reports.append(deepcopy(report))
        if self.raises:
            raise RuntimeError(TOKEN)
        return UploadResult(self.ok, 1, 201 if self.ok else 503, None)


def commands_for(args, *, before=None, after=None, diagnostic=None, rc=0):
    def csv_output(raw):
        return '\n'.join(f"{g['index']}, {g['uuid']}, {g['pci_bus_id']}" for g in parse_xml(raw)['gpus']).encode()
    return FakeCommands({MODINFO: CommandResult(stdout=MODULE),
        SMI: [CommandResult(stdout=before or xml()), CommandResult(stdout=after or before or xml())],
        SMI_QUERY: [CommandResult(stdout=csv_output(before or xml())), CommandResult(stdout=csv_output(after or before or xml()))],
        START_ENGINE: CommandResult(), STOP_ENGINE: CommandResult(),
        DCGM_VERSION: CommandResult(stdout=b'dcgmi version: 4.4.1'),
        DMESG: [CommandResult(stdout=b'Synthetic kernel baseline'), CommandResult(stdout=b'Synthetic kernel after')],
        ('dcgmi', 'diag', '-r', str(args.level), '-j', '-t', str(args.diag_timeout), '--debugLevel', 'DEBUG'):
            diagnostic if isinstance(diagnostic, Exception) else CommandResult(rc, diagnostic or diag())})


class CmdlineTests(unittest.TestCase):
    def test_valid_path_injection_and_secret_representations(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'synthetic-cmdline'
            path.write_text(CMDLINE, encoding='utf-8')
            args = read_args(path)
        self.assertEqual(args.level, 2)
        self.assertEqual(args.token.reveal(), TOKEN)
        self.assertNotIn(TOKEN, repr(args) + str(args) + repr(args.token) + str(args.token))

    def test_every_required_parameter_and_invalid_level(self):
        for key in ('report_endpoint', 'report_token', 'run_id', 'node_uuid', 'level'):
            value = ' '.join(p for p in CMDLINE.split() if not p.startswith('aidc.' + key + '='))
            with self.subTest(key=key), self.assertRaises(ArgsError) as error:
                parse_cmdline(value)
            self.assertEqual(str(error.exception), 'BURNIN_ARGS_MISSING')
            self.assertNotIn(TOKEN, repr(error.exception))
        for level in ('5', '-1', '2.0', '02', '00', 'manual', TOKEN):
            with self.subTest(level=level), self.assertRaises(ArgsError) as error:
                parse_cmdline(CMDLINE.replace('aidc.level=2', 'aidc.level=' + level))
            self.assertNotIn(TOKEN, repr(error.exception))

    def test_duplicate_bad_uuid_unsafe_url_and_unclosed_quote_are_safe(self):
        for value in (CMDLINE + ' aidc.report_token=' + TOKEN, CMDLINE + ' "' + TOKEN,
                      CMDLINE.replace(NODE, TOKEN), CMDLINE.replace('http://reports.invalid', 'http://u:p@reports.invalid'),
                      CMDLINE.replace('http://reports.invalid', 'http://reports.invalid/path?x=1')):
            with self.subTest(), self.assertRaises(ArgsError) as error:
                parse_cmdline(value)
            self.assertNotIn(TOKEN, str(error.exception) + repr(error.exception))

    def test_missing_args_main_never_runs_or_uploads(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'synthetic-cmdline';path.write_text('quiet')
            commands, upload, console = FakeCommands({}), RecordingUploader(), []
            self.assertEqual(main(cmdline_path=path, commands=commands, uploader=upload, console=console.append), 2)
            self.assertEqual(commands.calls, []);self.assertEqual(upload.reports, [])
            self.assertEqual(console, ['BURNIN_ARGS_MISSING'])

    def test_level_zero_is_manual_mode(self):
        args = parse_cmdline(CMDLINE.replace('aidc.level=2', 'aidc.level=0'))
        self.assertEqual((args.level, args.manual), (0, True))
        self.assertFalse(parse_cmdline(CMDLINE).manual)

    def test_all_level_time_budgets(self):
        for level, budget in ((1, 300), (2, 1800), (3, 8100), (4, 20700)):
            self.assertEqual(parse_cmdline(CMDLINE.replace('aidc.level=2', 'aidc.level=' + str(level))).diag_timeout, budget)


class CollectTests(unittest.TestCase):
    def test_5090_unsupported_is_not_zero(self):
        value = parse_xml(xml());gpu = value['gpus'][0]
        self.assertEqual(gpu['ecc_mode'], 'unsupported');self.assertEqual(gpu['mig_mode'], 'unsupported')
        self.assertIsNone(gpu['baseline']['ecc_uncorrected_volatile'])
        self.assertIsNone(gpu['serial']);self.assertEqual(gpu['baseline']['pcie_width'], 16)
        self.assertEqual(gpu['baseline']['power_limit_w'], 575.0)

    def test_pro6000_ecc_remap_and_after_fields(self):
        gpu = parse_xml(xml('synthetic-pro6000.xml'))['gpus'][0]
        self.assertEqual(gpu['ecc_mode'], 'enabled');self.assertEqual(gpu['mig_mode'], 'disabled')
        self.assertEqual(gpu['baseline']['ecc_uncorrected_aggregate'], 2)
        self.assertFalse(gpu['baseline']['remap_failure']);self.assertIsNone(gpu['after'])
        self.assertEqual(gpu['serial'], 'SYN-PRO-0001')

    def test_new_ecc_counters_missing_data_and_bad_xml(self):
        raw = xml('synthetic-pro6000.xml').replace(b'<double_bit><total>0</total></double_bit>',
            b'<sram_uncorrectable>2</sram_uncorrectable><dram_uncorrectable>3</dram_uncorrectable>')
        self.assertEqual(parse_xml(raw)['gpus'][0]['baseline']['ecc_uncorrected_volatile'], 5)
        raw = raw.replace(b'<current_link_gen>5</current_link_gen>', b'<current_link_gen>N/A</current_link_gen>')
        self.assertIsNone(parse_xml(raw)['gpus'][0]['baseline']['pcie_gen'])
        with self.assertRaises(CollectionError):parse_xml(b'<broken')

    def test_modinfo_open_and_proprietary(self):
        self.assertTrue(modinfo_fields(MODULE.decode())['open_module'])
        self.assertFalse(modinfo_fields('license: NVIDIA')['open_module'])

    def test_query_index_is_bound_by_uuid_not_minor_or_enumeration(self):
        gpus = parse_xml(xml())['gpus']
        bind_indices(gpus, '7, GPU-SYNTHETIC-5090, 0000:1b:00.0')
        self.assertEqual(gpus[0]['index'], 7)
        with self.assertRaises(CollectionError):bind_indices(gpus, '7, GPU-SYNTHETIC-OTHER, 0000:1b:00.0')
        with self.assertRaises(CollectionError):bind_indices(gpus, '7, GPU-SYNTHETIC-5090, 0000:ff:00.0')

    def test_xid_lines_preserved_and_other_messages_ignored(self):
        line = '[123.4] NVRM: Xid (PCI:0000:1b:00): 79, Synthetic GPU fallen off bus'
        rows = parse_xids('synthetic noise\n' + line + '\nNVRM: synthetic other event')
        self.assertEqual(rows, [{'gpu_pci': '0000:1b:00', 'xid': 79, 'line': line}])


class NormalizeTests(unittest.TestCase):
    def test_synthetic_status_fixture(self):
        result = normalize((FIXTURES / 'synthetic-dcgm4-statuses.json').read_bytes())
        self.assertIsNone(result['failure'])
        self.assertEqual([row['status'] for row in result['results']], ['pass', 'warn', 'fail', 'skip', 'not_supported'])
        self.assertEqual({row['gpu_index'] for row in result['results']}, {0})

    def test_unknown_empty_and_malformed_do_not_partially_pass(self):
        for value in (b'not json', b'{}', b'[]', b'{"DCGM Diagnostic":{"test_categories":[]}}', diag('Invented Status')):
            result = normalize(value)
            self.assertEqual(result['results'], []);self.assertEqual(result['failure']['reason'], 'DIAG_OUTPUT_UNPARSED')

    def test_global_fail_summary_and_non_gpu_entity(self):
        value = json.loads(diag());test = value['DCGM Diagnostic']['test_categories'][0]['tests'][0]
        test['test_summary'] = {'status': 'Fail', 'warnings': [{'warning': 'Synthetic global failure'}]}
        test['results'].append({'entity_group': 'CPU', 'entity_group_id': 7, 'entity_id': 0, 'status': 'Pass'})
        rows = normalize(json.dumps(value))['results']
        self.assertEqual(len(rows), 2);self.assertIsNone(rows[-1]['gpu_index']);self.assertEqual(rows[-1]['status'], 'fail')

    def test_unknown_entity_cannot_disappear_and_overall_failure_is_kept(self):
        value = json.loads(diag())
        value['Overall Result'] = 'Fail'
        self.assertEqual(normalize(json.dumps(value))['results'][-1]['status'], 'fail')
        value['DCGM Diagnostic']['test_categories'][0]['tests'][0]['results'][0]['entity_group'] = 'FutureUnknown'
        self.assertEqual(normalize(json.dumps(value))['results'], [])


class CommandTests(unittest.TestCase):
    def test_real_boundary_never_uses_shell_and_requires_timeout(self):
        with patch('aidc_burnin.commands.subprocess.run', return_value=subprocess.CompletedProcess([], 7, b'synthetic', b'err')) as call:
            result = SubprocessCommands().run(('synthetic',), timeout=12)
            self.assertEqual(result.returncode, 7);self.assertEqual(result.stdout, b'synthetic')
            self.assertFalse(call.call_args.kwargs['shell']);self.assertEqual(call.call_args.kwargs['timeout'], 12)
        with self.assertRaises(CommandError):SubprocessCommands().run(('synthetic',), timeout=0)

    def test_timeout_exception_does_not_echo_output(self):
        with patch('aidc_burnin.commands.subprocess.run', side_effect=subprocess.TimeoutExpired(['synthetic'], 3, output=TOKEN.encode())):
            with self.assertRaises(CommandTimeout) as error:SubprocessCommands().run(('synthetic',), timeout=3)
            self.assertNotIn(TOKEN, repr(error.exception))


class Response:
    def __init__(self, status):self.status = status
    def close(self):pass


class UploadTests(unittest.TestCase):
    def args(self):return parse_cmdline(CMDLINE)
    def report(self):return {'node_uuid': NODE, 'run_id': RUN, 'schema': 'aidc-burnin-report/v1', 'seq': 1}

    def test_success_headers_sha_and_utf8(self):
        requests = []
        def opener(req, **kw):requests.append((req, kw));return Response(201)
        upload = Uploader(self.args(), opener=opener)
        self.assertTrue(upload.upload({**self.report(), 'synthetic': '\u6e2c\u8a66'}).ok)
        req, kw = requests[0]
        headers = {k.lower(): v for k, v in req.header_items()}
        self.assertEqual(headers['authorization'], 'Bearer ' + TOKEN)
        self.assertEqual(headers['x-aidc-report-sha256'], hashlib.sha256(req.data).hexdigest())
        self.assertEqual(headers['content-type'], 'application/json');self.assertEqual(req.method, 'POST')
        self.assertEqual(req.full_url, f'http://reports.invalid/ipa-reports/v1/{NODE}/{RUN}/burnin')
        self.assertEqual(kw['timeout'], 30);self.assertNotIn(TOKEN, repr(upload))

    def test_5xx_then_success_retries_identical_body(self):
        calls, sleeps, logs = [], [], []
        def opener(req, **kw):
            calls.append(req.data)
            if len(calls) < 3:raise HTTPError(req.full_url, 503, TOKEN, {}, BytesIO(TOKEN.encode()))
            return Response(200)
        result = Uploader(self.args(), opener=opener, sleep=sleeps.append, log=logs.append).upload(self.report())
        self.assertTrue(result.ok);self.assertEqual(sleeps, [5, 15]);self.assertEqual(len(set(calls)), 1)
        self.assertNotIn(TOKEN, repr(result) + repr(logs))

    def test_4xx_and_redirect_never_retry(self):
        for status in (302, 400, 401, 403, 409, 410, 413, 422):
            calls, sleeps, logs = [], [], []
            def opener(req, **kw):calls.append(req);raise HTTPError(req.full_url, status, TOKEN, {}, None)
            result = Uploader(self.args(), opener=opener, sleep=sleeps.append, log=logs.append).upload(self.report())
            self.assertFalse(result.ok);self.assertEqual(len(calls), 1);self.assertEqual(sleeps, [])
            self.assertIn(str(status), logs[0]);self.assertNotIn(TOKEN, repr(logs))
        self.assertIsNone(NoRedirect().redirect_request(None, None, 302, '', {}, 'http://other.invalid'))

    def test_network_errors_retry_three_times_then_give_up(self):
        calls, sleeps, logs = [], [], []
        def opener(req, **kw):calls.append(req);raise URLError(TOKEN)
        result = Uploader(self.args(), opener=opener, sleep=sleeps.append, log=logs.append).upload(self.report())
        self.assertFalse(result.ok);self.assertEqual(result.attempts, 4);self.assertEqual(sleeps, [5, 15, 45])
        self.assertEqual(len(calls), 4);self.assertNotIn(TOKEN, repr(logs))

    def test_oversize_token_and_binding_fail_before_network(self):
        with patch('aidc_burnin.upload.build_opener') as factory:
            upload = Uploader(self.args(), opener=lambda *a, **k: self.fail('must not send'))
            for report in ({**self.report(), 'raw': 'x' * MAX_BYTES}, {**self.report(), 'raw': TOKEN}, {**self.report(), 'node_uuid': 'other'}):
                self.assertFalse(upload.upload(report).ok)
            factory.assert_not_called()


class RunnerTests(unittest.TestCase):
    def test_manual_help_mentions_log_transfer_without_endpoint_or_token(self):
        help_text = runner_module.MANUAL_HELP
        self.assertIn('scp', help_text)
        self.assertIn('rsync', help_text)
        self.assertIn('root', help_text)
        self.assertIn('gpu-fryer <秒數>', help_text)
        self.assertLessEqual(len(help_text), runner_module.LOG_TEXT)
        self.assertNotIn('operator', help_text)
        self.assertNotIn('sudo', help_text)
        self.assertNotIn('aidc.report_token', help_text)
        self.assertNotIn(TOKEN, help_text)
        self.assertNotIn('http', help_text.lower())
        self.assertNotIn('\n', help_text)

    def execute(self, *, commands=None, **kw):
        args = parse_cmdline(CMDLINE);uploader = kw.pop('uploader', RecordingUploader());console = []
        commands = commands or commands_for(args)
        result = run(args, commands=commands, uploader=uploader,
                     image={'name': 'SYNTHETIC-IMAGE', 'version': 'synthetic-v1', 'driver_version': '580.105.08'}, console=console.append, **kw)
        return result, uploader, commands, console

    def test_manual_mode_skips_diag_and_keeps_hostengine(self):
        args = parse_cmdline(CMDLINE.replace('aidc.level=2', 'aidc.level=0'))
        uploader, console = RecordingUploader(), []
        commands = commands_for(args)
        report = run(args, commands=commands, uploader=uploader,
                     image={'name': 'SYNTHETIC-IMAGE', 'version': 'synthetic-v1', 'driver_version': '580.105.08'},
                     console=console.append)
        self.assertEqual([r['checkpoint'] for r in uploader.reports], ['booted', 'baseline', 'completed'])
        self.assertIsNone(report['failure']);self.assertEqual(report['level'], 0)
        self.assertEqual(report['diag']['results'], []);self.assertIsNone(report['diag']['exit_code'])
        self.assertIsNone(report['timings']['diag_started_at']);self.assertEqual(report['xid']['after'], [])
        called = [argv for argv, _ in commands.calls]
        self.assertIn(START_ENGINE, called);self.assertNotIn(STOP_ENGINE, called)
        self.assertFalse(any(argv[:2] == ('dcgmi', 'diag') for argv in called))
        messages = [e['msg'] for e in report['log']]
        self.assertIn(runner_module.MANUAL_HELP, messages)
        self.assertNotIn(TOKEN, repr(console) + json.dumps(uploader.reports))

    def test_manual_mode_failure_still_stops_hostengine(self):
        args = parse_cmdline(CMDLINE.replace('aidc.level=2', 'aidc.level=0'))
        commands = commands_for(args)
        commands.fixtures[DCGM_VERSION].clear();commands.fixtures[DCGM_VERSION].append(CommandResult(stdout=b'unknown'))
        report = run(args, commands=commands, uploader=RecordingUploader(),
                     image={'name': 'SYNTHETIC-IMAGE', 'version': 'synthetic-v1', 'driver_version': '580.105.08'},
                     console=lambda _: None)
        self.assertEqual(report['checkpoint'], 'failed');self.assertEqual(report['failure']['reason'], 'DIAG_UNSUPPORTED')
        self.assertEqual(commands.calls[-1][0], STOP_ENGINE)

    def test_full_checkpoint_order_seq_after_and_hostengine_cleanup(self):
        report, upload, commands, console = self.execute()
        self.assertEqual([r['checkpoint'] for r in upload.reports], ['booted', 'baseline', 'diag_running', 'completed'])
        self.assertEqual([r['seq'] for r in upload.reports], [1, 2, 3, 4])
        self.assertEqual(upload.reports[0]['gpus'], []);self.assertIsNone(report['failure'])
        self.assertIsNotNone(report['gpus'][0]['after']);self.assertEqual(commands.calls[-1][0], STOP_ENGINE)
        self.assertTrue(all(timeout > 0 for _, timeout in commands.calls))
        self.assertEqual(console[-1].split(' ', 1)[0], 'BURNIN_SUMMARY')
        self.assertTrue(all(line.startswith('BURNIN_LOG ') for line in console[:-1]))
        self.assertNotIn(TOKEN, repr(console) + json.dumps(upload.reports))

    def test_verbose_log_covers_each_stage_in_every_snapshot(self):
        report, upload, _, console = self.execute()
        msgs = [e['msg'] for e in report['log']]
        for needle in ('跑測映像 SYNTHETIC-IMAGE', 'NVIDIA driver 580.105.08', 'GPU 0 ', 'nv-hostengine', 'DCGM 4.4.1',
                       'dcgmi diag -r', 'dcgmi diag 結束', 'synthetic-test', '跑測後 GPU 0', '跑測後 dmesg Xid', '映像端診斷流程完成'):
            self.assertTrue(any(needle in m for m in msgs), (needle, msgs))
        self.assertEqual([e['n'] for e in report['log']], list(range(1, len(msgs) + 1)))
        self.assertTrue(all(len(r['log']) <= len(report['log']) for r in upload.reports))
        self.assertTrue(upload.reports[0]['log'])
        self.assertEqual(sum(1 for line in console if line.startswith('BURNIN_LOG ')), len(msgs))

    def test_heartbeat_uploads_read_only_telemetry_while_diag_runs(self):
        args = parse_cmdline(CMDLINE)
        commands = commands_for(args)
        commands.fixtures[TELEMETRY] = deque([CommandResult(stdout=b'0, 61, 412.5, 99, 90000, 97887, 2400'), CommandError()] * 3)
        original = commands.run
        def slow(argv, *, timeout):
            if 'diag' in argv:
                time.sleep(0.35)
            return original(argv, timeout=timeout)
        commands.run = slow
        report, upload, _, _ = self.execute(commands=commands, heartbeat_s=0.1)
        self.assertEqual(report['checkpoint'], 'completed')
        beats = [e['msg'] for e in report['log'] if '心跳' in e['msg']]
        self.assertGreaterEqual(len(beats), 2)
        self.assertIn('GPU 0 61°C 412.5 W 使用率 99%', beats[0])
        self.assertIn('遙測讀取失敗', beats[1])
        running = [r for r in upload.reports if r['checkpoint'] == 'diag_running']
        self.assertEqual(len(running), 1 + len(beats))
        self.assertEqual([r['seq'] for r in upload.reports], list(range(1, len(upload.reports) + 1)))

    def test_dcgm_progress_parses_nvvs_test_markers_only(self):
        text = ('2026-11-05 01:00:00.000 INFO  [12:34] Test software start [Plugin.cpp:10]\n'
                'noise Test {} start\n'
                '2026-11-05 01:00:02.500 INFO  [12:34] Test software had result PASS. Duration 2.473s. Configless is false\n'
                'Test memtest start\n')
        self.assertEqual(dcgm_progress(text), [('start', 'software'), ('result', 'software', 'PASS', 2.473), ('start', 'memtest')])

    def test_log_tail_reads_only_new_complete_lines_and_survives_missing_dir(self):
        with tempfile.TemporaryDirectory() as d:
            missing = DcgmLogTail(Path(d) / 'absent');missing.mark()
            self.assertEqual(missing.poll(), [])
            log = Path(d) / 'nvvs.log';log.write_text('Test old start\n', encoding='utf-8')
            tail = DcgmLogTail(d);tail.mark()
            with log.open('a', encoding='utf-8') as f:f.write('Test pcie start\nTest pcie had res')
            self.assertEqual(tail.poll(), [('start', 'pcie')]);self.assertEqual(tail.current, 'pcie')
            with log.open('a', encoding='utf-8') as f:f.write('ult FAIL. Duration 9.0s\n')
            self.assertEqual(tail.poll(), [('result', 'pcie', 'FAIL', 9.0)]);self.assertIsNone(tail.current)
            log.write_text('Test diagnostic start\n', encoding='utf-8')  # truncated/rotated
            self.assertEqual(tail.poll(), [('start', 'diagnostic')])

    def test_heartbeat_reports_current_dcgm_test_from_nvvs_log(self):
        args = parse_cmdline(CMDLINE)
        commands = commands_for(args)
        commands.fixtures[TELEMETRY] = deque([CommandResult(stdout=b'0, 61, 412.5, 99, 90000, 97887, 2400')] * 10)
        original = commands.run
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / 'nvvs.log'
            log.write_text('Test stale start\n', encoding='utf-8')
            def slow(argv, *, timeout):
                if 'diag' in argv:
                    with log.open('a', encoding='utf-8') as f:f.write('Test software start\n')
                    time.sleep(0.25)
                    with log.open('a', encoding='utf-8') as f:
                        f.write('Test software had result PASS. Duration 1.5s\nTest memory start\n')
                    time.sleep(0.25)
                    with log.open('a', encoding='utf-8') as f:f.write('Test memory had result PASS. Duration 0.2s\n')
                return original(argv, timeout=timeout)
            commands.run = slow
            report, _, _, _ = self.execute(commands=commands, heartbeat_s=0.1, dcgm_log_dir=d)
        msgs = [e['msg'] for e in report['log']]
        self.assertEqual(report['checkpoint'], 'completed')
        self.assertFalse(any('stale' in m for m in msgs))
        for needle in ('DCGM 測試開始：software', 'DCGM 測試結束：software → PASS（1.5 秒）', 'DCGM 測試開始：memory',
                       'DCGM 測試結束：memory → PASS（0.2 秒）'):
            self.assertIn(needle, msgs)
        self.assertTrue(any('目前測試 software' in m and '心跳' in m for m in msgs), msgs)
        self.assertLess(msgs.index('DCGM 測試結束：memory → PASS（0.2 秒）'), next(i for i, m in enumerate(msgs) if 'dcgmi diag 結束' in m))

    def test_log_is_bounded_and_scrubbed(self):
        report, _, _, _ = self.execute()
        self.assertTrue(all(len(e['msg']) <= 200 and not any(ord(c) < 32 for c in e['msg']) for e in report['log']))

    def test_missing_image_provenance_cannot_run_diagnostics(self):
        commands, upload = FakeCommands({}), RecordingUploader()
        report = run(parse_cmdline(CMDLINE), commands=commands, uploader=upload, console=lambda s: None)
        self.assertEqual(report['failure']['reason'], 'INTERNAL_ERROR')
        self.assertEqual(commands.calls, [])
        self.assertEqual([r['checkpoint'] for r in upload.reports], ['booted', 'failed'])

    def test_image_driver_mismatch_stops_before_hostengine(self):
        report, _, commands, _ = self.execute(expected_driver_version='570.00')
        self.assertEqual(report['failure']['reason'], 'DRIVER_MISMATCH')
        self.assertFalse(any(argv == START_ENGINE for argv, _ in commands.calls))

    def test_main_reads_build_stamp_and_runs_once_with_injected_boundaries(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'synthetic-cmdline';path.write_text(CMDLINE)
            stamp = Path(folder) / 'synthetic-image.json'
            stamp.write_text(json.dumps({'name': 'SYN', 'version': 'synthetic-v1', 'driver_version': '580.105.08'}))
            upload, console = RecordingUploader(), []
            result = main(cmdline_path=path, metadata_path=stamp, commands=commands_for(parse_cmdline(CMDLINE)),
                          uploader=upload, console=console.append)
        self.assertEqual(result, 0);self.assertEqual(upload.reports[-1]['image'], {'name': 'SYN', 'version': 'synthetic-v1'})
        self.assertNotIn(TOKEN, repr(console))

    def test_hostengine_stop_failure_cannot_publish_completed(self):
        commands = commands_for(parse_cmdline(CMDLINE))
        commands.fixtures[STOP_ENGINE].clear();commands.fixtures[STOP_ENGINE].append(CommandResult(1))
        report, upload, _, _ = self.execute(commands=commands)
        self.assertEqual(report['checkpoint'], 'failed');self.assertEqual(report['failure']['reason'], 'INTERNAL_ERROR')
        self.assertNotIn('completed', [r['checkpoint'] for r in upload.reports])

    def test_mig_enabled_stops_without_diag_or_mig_changes(self):
        args = parse_cmdline(CMDLINE)
        raw = xml('synthetic-pro6000.xml').replace(b'<current_mig>Disabled', b'<current_mig>Enabled')
        report, upload, commands, _ = self.execute(commands=commands_for(args, before=raw))
        self.assertEqual(report['failure']['reason'], 'MIG_ENABLED')
        self.assertEqual([r['checkpoint'] for r in upload.reports], ['booted', 'failed'])
        self.assertFalse(any('diag' in argv or argv == START_ENGINE for argv, _ in commands.calls))

    def test_proprietary_driver_and_version_mismatch_stop(self):
        for module, reason in ((b'version: 580.105.08\nlicense: NVIDIA', 'DRIVER_NOT_OPEN_MODULE'),
                               (MODULE.replace(b'580.105.08', b'570.00'), 'DRIVER_MISMATCH')):
            commands = commands_for(parse_cmdline(CMDLINE));commands.fixtures[MODINFO].clear();commands.fixtures[MODINFO].append(CommandResult(stdout=module))
            report, _, commands, _ = self.execute(commands=commands)
            self.assertEqual(report['failure']['reason'], reason)
            self.assertFalse(any('diag' in argv for argv, _ in commands.calls))

    def test_driver_unavailable_still_sends_booted_then_failed(self):
        commands = FakeCommands({MODINFO: CommandResult(1)})
        report, upload, _, _ = self.execute(commands=commands)
        self.assertEqual(report['failure']['reason'], 'DRIVER_LOAD_FAILED')
        self.assertEqual([r['checkpoint'] for r in upload.reports], ['booted', 'failed'])

    def test_hostengine_start_failed(self):
        commands = commands_for(parse_cmdline(CMDLINE));commands.fixtures[START_ENGINE].clear();commands.fixtures[START_ENGINE].append(CommandResult(1))
        report, _, commands, _ = self.execute(commands=commands)
        self.assertEqual(report['failure']['reason'], 'HOSTENGINE_START_FAILED')
        self.assertFalse(any('diag' in argv or argv == STOP_ENGINE for argv, _ in commands.calls))

    def test_diag_timeout_stops_engine_once_and_uploads_failure(self):
        commands = commands_for(parse_cmdline(CMDLINE), diagnostic=CommandTimeout())
        report, upload, commands, _ = self.execute(commands=commands)
        self.assertEqual(report['failure']['reason'], 'DIAG_TIMEOUT')
        self.assertEqual(upload.reports[-1]['checkpoint'], 'failed')
        self.assertEqual(sum(argv == STOP_ENGINE for argv, _ in commands.calls), 1)
        self.assertEqual([timeout for argv, timeout in commands.calls if 'diag' in argv], [1800])

    def test_oversize_raw_keeps_sha_and_normalized_results_with_bounded_wire(self):
        raw = diag() + b' ' * (MAX_BYTES + 1)
        report, upload, _, _ = self.execute(commands=commands_for(parse_cmdline(CMDLINE), diagnostic=raw))
        self.assertEqual(report['checkpoint'], 'completed');self.assertIsNone(report['diag']['raw'])
        self.assertTrue(report['diag']['raw_truncated']);self.assertEqual(report['diag']['raw_sha256'], hashlib.sha256(raw).hexdigest())
        self.assertEqual(report['diag']['results'][0]['status'], 'pass')
        self.assertTrue(all(len(encode(r)) <= MAX_BYTES for r in upload.reports))

    def test_json_escape_expansion_also_drops_raw(self):
        value = json.loads(diag());value['synthetic-padding'] = '\\' * 180000
        raw = json.dumps(value).encode()
        self.assertLess(len(raw), MAX_BYTES)
        report, upload, _, _ = self.execute(commands=commands_for(parse_cmdline(CMDLINE), diagnostic=raw))
        self.assertTrue(report['diag']['raw_truncated']);self.assertIsNone(report['diag']['raw'])
        self.assertTrue(all(len(encode(r)) <= MAX_BYTES for r in upload.reports))

    def test_all_upload_failures_or_exceptions_do_not_stop_work(self):
        for uploader in (RecordingUploader(ok=False), RecordingUploader(raises=True)):
            report, upload, commands, console = self.execute(uploader=uploader)
            self.assertEqual(report['checkpoint'], 'completed');self.assertEqual(len(upload.reports), 4)
            self.assertEqual(commands.calls[-1][0], STOP_ENGINE)
            self.assertNotIn(TOKEN, repr(console) + json.dumps(upload.reports))
            self.assertIn('"upload_failures": 4', console[-1])

    def test_unparsed_and_unsupported_are_failures_with_retained_raw(self):
        for rc, reason in ((0, 'DIAG_OUTPUT_UNPARSED'), (250, 'DIAG_UNSUPPORTED')):
            report, _, _, _ = self.execute(commands=commands_for(parse_cmdline(CMDLINE), diagnostic=b'unknown synthetic format', rc=rc))
            self.assertEqual(report['checkpoint'], 'failed');self.assertEqual(report['failure']['reason'], reason)
            self.assertEqual(report['diag']['raw'], 'unknown synthetic format');self.assertEqual(report['diag']['results'], [])

    def test_warn_skip_and_failed_tests_are_not_fabricated_pass(self):
        for status, rc in (('Warn', 0), ('Skip', 0), ('Fail', 226)):
            report, _, _, _ = self.execute(commands=commands_for(parse_cmdline(CMDLINE), diagnostic=diag(status), rc=rc))
            self.assertEqual(report['checkpoint'], 'completed')
            self.assertEqual(report['diag']['results'][0]['status'], status.lower())
            self.assertEqual(report['diag']['exit_code'], rc)

    def test_gpu_change_and_sensitive_raw_do_not_escape(self):
        raw = diag().replace(b'synthetic-test', TOKEN.encode())
        report, upload, _, console = self.execute(commands=commands_for(parse_cmdline(CMDLINE), diagnostic=raw))
        self.assertNotIn(TOKEN, json.dumps(upload.reports) + repr(console) + repr(report))
        self.assertIsNone(report['diag']['raw']);self.assertTrue(report['diag']['raw_truncated'])
        changed = xml().replace(b'GPU-SYNTHETIC-5090', b'GPU-SYNTHETIC-CHANGED')
        report, _, _, _ = self.execute(commands=commands_for(parse_cmdline(CMDLINE), after=changed))
        self.assertEqual(report['failure']['reason'], 'GPU_COUNT_MISMATCH')

    def test_escaped_secret_and_info_truncation_do_not_leak_credentials(self):
        raw = diag().replace(b'synthetic-test', (r'\u0061\u0031' * 32).encode())
        report, upload, _, _ = self.execute(commands=commands_for(parse_cmdline(CMDLINE), diagnostic=raw))
        self.assertIsNone(report['diag']['raw']);self.assertTrue(report['diag']['raw_truncated'])
        self.assertEqual(report['diag']['results'][0]['test'], '[REDACTED]')
        value = json.loads(diag())
        value['DCGM Diagnostic']['test_categories'][0]['tests'][0]['results'][0]['info'] = ['x' * 950 + TOKEN]
        report, upload, _, _ = self.execute(commands=commands_for(parse_cmdline(CMDLINE), diagnostic=json.dumps(value).encode()))
        self.assertIn('[REDACTED]', report['diag']['results'][0]['info'])
        self.assertNotIn(TOKEN, json.dumps(upload.reports))


class AerCounters(unittest.TestCase):
    ROOT = '/sys/bus/pci/devices'
    GPU = ROOT + '/0000:a8:00.0'
    PORT = ROOT + '/0000:a7:01.0'

    def reader(self, files):
        def read(path):
            if path not in files:
                raise OSError(path)
            return files[path]
        return read

    def real(self, path):
        return '/sys/devices/pci0000:a0/0000:a7:01.0/0000:a8:00.0'

    def test_reads_gpu_and_upstream_totals_with_nvidia_smi_bus_id(self):
        from aidc_burnin.collect import read_aer
        files = {self.GPU + '/aer_dev_correctable': 'RxErr 3\nBadTLP 9\nTOTAL_ERR_COR 12\n',
                 self.GPU + '/aer_dev_nonfatal': 'TOTAL_ERR_NONFATAL 0\n',
                 self.GPU + '/aer_dev_fatal': 'TOTAL_ERR_FATAL 0\n',
                 self.PORT + '/aer_dev_correctable': 'Timeout 4\nTOTAL_ERR_COR 4\n'}
        self.assertEqual(read_aer('00000000:A8:00.0', read=self.reader(files), realpath=self.real),
                         {'correctable': 12, 'nonfatal': 0, 'fatal': 0, 'upstream_correctable': 4})

    def test_missing_or_malformed_counters_are_none_and_never_raise(self):
        from aidc_burnin.collect import read_aer
        empty = {'correctable': None, 'nonfatal': None, 'fatal': None, 'upstream_correctable': None}
        self.assertEqual(read_aer('00000000:A8:00.0', read=self.reader({}), realpath=self.real), empty)
        self.assertEqual(read_aer('../../etc/passwd', read=self.reader({}), realpath=self.real), empty)
        self.assertEqual(read_aer(None), empty)
        files = {self.GPU + '/aer_dev_correctable': 'TOTAL_ERR_COR oops\n'}
        self.assertIsNone(read_aer('00000000:A8:00.0', read=self.reader(files), realpath=self.real)['correctable'])

    def test_delta_needs_both_sides_and_a_monotonic_counter(self):
        from aidc_burnin.collect import aer_delta
        before = {'correctable': 5, 'nonfatal': 0, 'fatal': None, 'upstream_correctable': 9}
        after = {'correctable': 8, 'nonfatal': 0, 'fatal': 1, 'upstream_correctable': 2}
        self.assertEqual(aer_delta(before, after),
                         {'correctable': 3, 'nonfatal': 0, 'fatal': None, 'upstream_correctable': None})
        self.assertEqual(aer_delta(None, after)['correctable'], None)

    def test_aer_line_fits_the_log_limit_and_reports_unavailable(self):
        gpu = {'index': 7, 'baseline': {'aer': {'correctable': 0, 'nonfatal': 0, 'fatal': 0, 'upstream_correctable': 0}},
               'after': {'aer': {'correctable': 3693, 'nonfatal': 0, 'fatal': 0, 'upstream_correctable': 12}}}
        line = runner_module.aer_line(gpu)
        self.assertIn('+3693', line)
        self.assertLessEqual(len(line), runner_module.LOG_TEXT)
        self.assertIn('無法讀取', runner_module.aer_line({'index': 0, 'baseline': {}, 'after': {}}))


if __name__ == '__main__':
    unittest.main()
