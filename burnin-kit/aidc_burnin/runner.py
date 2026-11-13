"""Single image-side run; no power, OS deployment, MIG or disk operations."""
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import threading

from .cmdline import ArgsError, read_args
from .commands import SubprocessCommands, CommandError, CommandTimeout
from .collect import SMI, SMI_QUERY, MODINFO, DMESG, parse_xml, parse_xids, modinfo_fields, bind_indices, CollectionError, read_aer, aer_delta
from .dcgm_normalize import normalize
from .upload import Uploader, encode, MAX_BYTES

START_ENGINE = ('nv-hostengine', '-b', '127.0.0.1', '--pid', '/run/aidc-burnin-nvhostengine.pid')
STOP_ENGINE = ('nv-hostengine', '-t', '--pid', '/run/aidc-burnin-nvhostengine.pid')
DCGM_VERSION = ('dcgmi', '--version')
# Read-only per-GPU telemetry while DCGM runs; never changes clocks, power or modes.
TELEMETRY = ('nvidia-smi', '--query-gpu=index,temperature.gpu,power.draw,utilization.gpu,memory.used,memory.total,clocks.sm',
             '--format=csv,noheader,nounits')
LOG_LIMIT = 300
LOG_TEXT = 200
# Keeps one run well under the receiver's 64 stored versions per run.
HEARTBEAT_MAX = 40
# DCGM (nv-hostengine/nvvs) writes its own logs here; only read, never required for a verdict.
DCGM_LOG_DIR = '/var/log/nvidia-dcgm'
NVVS_FALLBACK_DIRS = ('/var/log', '/', '/tmp')
HEARTBEAT_MIN = 30
LOG_READ_MAX = 1 << 20
DCGM_TEST_START = re.compile(r'\bTest ([A-Za-z0-9_.\-]{1,64}) start\b')
DCGM_TEST_RESULT = re.compile(r'\bTest ([A-Za-z0-9_.\-]{1,64}) had result ([A-Za-z_]{1,24})\. Duration ([0-9]+(?:\.[0-9]+)?)s')
CONTROL = re.compile(r'[\x00-\x1f\x7f]')


class BurninFailure(RuntimeError):
    def __init__(self, reason, detail=''):
        self.reason, self.detail = reason, detail[:200]
        super().__init__(reason)


def utc_now():
    return datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')


def scrub(value, token):
    if isinstance(value, str):
        return value.replace(token, '[REDACTED]')
    if isinstance(value, dict):
        return {scrub(k, token) if isinstance(k, str) else k: scrub(v, token) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub(v, token) for v in value]
    return value


def gpu_line(gpu, state):
    s = state or {}
    pcie = (f"PCIe Gen{s.get('pcie_gen')} x{s.get('pcie_width')}（上限 Gen{s.get('pcie_gen_max')} x{s.get('pcie_width_max')}）"
            if s.get('pcie_gen') is not None else 'PCIe 未知')
    ecc = ('ECC 不支援' if gpu.get('ecc_mode') == 'unsupported'
           else f"ECC {gpu.get('ecc_mode')} 未更正 volatile={s.get('ecc_uncorrected_volatile')} aggregate={s.get('ecc_uncorrected_aggregate')}")
    return (f"GPU {gpu.get('index')} {gpu.get('pci_bus_id')} {gpu.get('name')}：序號 {gpu.get('serial') or '無'}，"
            f"VBIOS {gpu.get('vbios') or '無'}，{pcie}，{ecc}，row remap 失敗={s.get('remap_failure')}，"
            f"溫度 {s.get('temp_c')}°C，功耗上限 {s.get('power_limit_w')} W")


def aer_line(gpu):
    d = aer_delta(gpu.get('baseline', {}).get('aer'), gpu.get('after', {}).get('aer'))
    if d['correctable'] is None and d['nonfatal'] is None and d['fatal'] is None:
        return f"GPU {gpu.get('index')} PCIe AER 計數無法讀取。"
    return (f"GPU {gpu.get('index')} PCIe AER 跑測期間增量：可修正 +{d['correctable']}，"
            f"上游埠可修正 +{d['upstream_correctable']}，非致命 +{d['nonfatal']}，致命 +{d['fatal']}。")


def telemetry_lines(output):
    lines = []
    for row in output.splitlines()[:128]:
        cells = [c.strip() for c in row.split(',')]
        if len(cells) != 7:
            continue
        idx, temp, power, util, used, total, sm = cells
        lines.append(f'GPU {idx} {temp}°C {power} W 使用率 {util}% 記憶體 {used}/{total} MiB SM {sm} MHz')
    return lines


def dcgm_progress(text):
    """Test start/result markers from nvvs log text, in order."""
    events = []
    for line in text.splitlines():
        m = DCGM_TEST_RESULT.search(line)
        if m:
            events.append(('result', m[1], m[2], float(m[3])))
            continue
        m = DCGM_TEST_START.search(line)
        if m:
            events.append(('start', m[1]))
    return events


MANUAL_HELP = ('手動模式：不執行自動診斷，nv-hostengine 保持執行。請到 BMC 主控台（Demo 的 KVM）操作，'
               'tty1 已自動登入 root，可用 nvidia-smi、dcgmi diag -r 3、gpu-fryer <秒數>。'
               '可用 scp／rsync 把日誌傳出（對方帳密在主控台輸入，映像不含憑證）。'
               '用完請在 Demo 按收尾，關機並還原。')


class ManualReady(Exception):
    """Level 0 reached its ready point; not a failure."""


class DcgmLogTail:
    """Reads only bytes appended after the diagnostic started; tolerant of a missing directory."""

    def __init__(self, directory, extra=()):
        # (directory, glob): every *.log in DCGM's log dir, plus nvvs*.log where nvvs may fall back to.
        self.sources = [(Path(directory), '*.log')] + [(Path(d), 'nvvs*.log') for d in extra]
        self.offsets = {}
        self.partial = {}
        self.current = None
        self.seen = False

    def _files(self):
        found = set()
        for directory, pattern in self.sources:
            try:
                found.update(p for p in directory.glob(pattern) if p.is_file())
            except OSError:
                pass
        return sorted(found)

    def mark(self):
        for path in self._files():
            try:
                self.offsets[path] = path.stat().st_size
            except OSError:
                pass

    def poll(self):
        events = []
        for path in self._files():
            try:
                size = path.stat().st_size
                start = self.offsets.get(path, 0)
                if size < start:  # rotated or truncated
                    start, self.partial[path] = 0, ''
                if size - start > LOG_READ_MAX:  # stay current instead of lagging behind a chatty log
                    start, self.partial[path] = size - LOG_READ_MAX, ''
                if size == start:
                    continue
                with path.open('rb') as handle:
                    handle.seek(start)
                    data = handle.read(min(size - start, LOG_READ_MAX))
                self.offsets[path] = start + len(data)
            except OSError:
                continue
            lines = (self.partial.get(path, '') + data.decode('utf-8', 'replace')).splitlines(keepends=True)
            self.partial[path] = lines.pop()[-4096:] if lines and not lines[-1].endswith(('\n', '\r')) else ''
            events.extend(dcgm_progress(''.join(lines)))
        for event in events:
            self.seen = True
            if event[0] == 'start':
                self.current = event[1]
            elif self.current == event[1]:
                self.current = None
        return events


def run(args, *, commands=None, uploader=None, image=None, expected_driver_version=None,
        now=utc_now, console=print, heartbeat_s=None, dcgm_log_dir=None):
    """Return the final full snapshot, even if every upload failed.

    Inject Commands/Uploader for offline tests. No side effects occur on import.
    A completed checkpoint means diagnostics finished, NOT a pass verdict.
    """
    commands = commands if commands is not None else SubprocessCommands()
    uploader = uploader if uploader is not None else Uploader(args, log=console)
    report = {'schema': 'aidc-burnin-report/v1', 'node_uuid': args.node_uuid, 'run_id': args.run_id,
              'seq': 0, 'checkpoint': 'booted', 'generated_at': now(), 'level': args.level,
              'image': {k: (image or {}).get(k) for k in ('name', 'version')},
              'driver': {'version': None, 'open_module': False, 'license': None, 'cuda_version': None},
              'dcgm': {'version': None}, 'gpus': [], 'xid': {'baseline': [], 'after': []},
              'diag': {'exit_code': None, 'raw_sha256': None, 'raw': None, 'raw_truncated': False, 'results': []},
              'failure': None, 'timings': {'booted_at': now(), 'diag_started_at': None, 'diag_finished_at': None},
              'log': []}
    log_n = 0
    upload_failures = 0
    engine_started = False
    booted_sent = False
    failure = None
    token = args.token.reveal()
    expected_driver_version = expected_driver_version or (image or {}).get('driver_version')
    log_extra = () if dcgm_log_dir else NVVS_FALLBACK_DIRS
    dcgm_log_dir = dcgm_log_dir or DCGM_LOG_DIR

    def note(message):
        # Verbose progress: kept (bounded) in every uploaded snapshot and echoed to the console/KVM.
        nonlocal log_n
        log_n += 1
        text = CONTROL.sub(' ', str(message)).replace(token, '[REDACTED]')[:LOG_TEXT]
        report['log'] = (report['log'] + [{'n': log_n, 'at': now(), 'msg': text}])[-LOG_LIMIT:]
        console('BURNIN_LOG ' + text)

    def publish(checkpoint):
        nonlocal report, upload_failures
        report['checkpoint'] = checkpoint
        report['seq'] += 1
        report['generated_at'] = now()
        snapshot = scrub(deepcopy(report), token)
        # JSON escaping can make a sub-512-KiB raw string exceed the wire limit.
        if len(encode(snapshot)) > MAX_BYTES and snapshot['diag']['raw'] is not None:
            snapshot['diag']['raw'] = None
            snapshot['diag']['raw_truncated'] = True
        if len(encode(snapshot)) > MAX_BYTES:
            snapshot['log'] = snapshot['log'][-50:]
        if len(encode(snapshot)) > MAX_BYTES:
            # Keep every result/status but bound optional explanatory text.
            for row in snapshot['diag']['results']:
                row['info'] = ''
        if len(encode(snapshot)) > MAX_BYTES:
            raise BurninFailure('INTERNAL_ERROR', 'Report exceeds wire limit')
        report = snapshot
        try:
            result = uploader.upload(deepcopy(snapshot))
            if not result.ok:
                upload_failures += 1
        except Exception:
            upload_failures += 1
            console('BURNIN_UPLOAD_FAILED transport')

    def checked(argv, reason, timeout=30):
        try:
            result = commands.run(argv, timeout=timeout)
        except CommandError:
            raise BurninFailure(reason, 'Command unavailable or timed out') from None
        if result.returncode != 0:
            raise BurninFailure(reason, 'Command returned nonzero')
        return result

    def record_diag(result):
        raw = result.stdout
        sensitive = token.encode() in raw
        try:
            decoded = json.loads(raw)
            sensitive = sensitive or scrub(decoded, token) != decoded
        except (ValueError, TypeError, RecursionError):
            pass
        report['diag'].update(exit_code=result.returncode, raw_sha256=hashlib.sha256(raw).hexdigest(),
                              raw=None if len(raw) > MAX_BYTES or sensitive else result.text(),
                              raw_truncated=len(raw) > MAX_BYTES or sensitive)
        return normalize(raw, redact=lambda value: scrub(value, token))

    try:
        note(f"跑測映像 {(image or {}).get('name')}（{(image or {}).get('version')}）啟動；"
             + ("Level 0 手動模式（不執行自動診斷）。" if args.level == 0 else
                f"Level {args.level}，診斷上限 {args.diag_timeout} 秒。"))
        if not all(isinstance((image or {}).get(k), str) and bool(image[k]) for k in ('name', 'version')):
            publish('booted'); booted_sent = True
            raise BurninFailure('INTERNAL_ERROR', 'Image build metadata missing')
        # Metadata reads precede the booted checkpoint; validation follows it.
        try:
            module = modinfo_fields(checked(MODINFO, 'DRIVER_LOAD_FAILED').text())
            report['driver'].update(module)
            xml = parse_xml(checked(SMI, 'DRIVER_LOAD_FAILED').stdout)
            bind_indices(xml['gpus'], checked(SMI_QUERY, 'DRIVER_LOAD_FAILED').text())
            report['driver'].update(version=xml['driver_version'], cuda_version=xml['cuda_version'])
        except (BurninFailure, CollectionError):
            publish('booted'); booted_sent = True
            raise BurninFailure('DRIVER_LOAD_FAILED', 'Driver metadata or GPU XML unavailable') from None
        note(f"NVIDIA driver {xml['driver_version']}（模組 {module.get('version')}，授權 {module.get('license')}，"
             f"{'open' if module.get('open_module') else '非 open'} module），CUDA {xml['cuda_version']}；"
             f"偵測到 {len(xml['gpus'])} 張 GPU。")
        for gpu in xml['gpus']:
            gpu['baseline']['aer'] = read_aer(gpu.get('pci_bus_id'))
            note(gpu_line(gpu, gpu.get('baseline')))
        publish('booted'); booted_sent = True
        report['gpus'] = xml['gpus']
        if not xml['gpus']:
            raise BurninFailure('DRIVER_LOAD_FAILED', 'No NVIDIA GPUs discovered')
        if not module['open_module']:
            raise BurninFailure('DRIVER_NOT_OPEN_MODULE', 'Expected Dual MIT/GPL module license')
        if (not module['version'] or not xml['driver_version'] or not expected_driver_version
                or module['version'] != xml['driver_version'] or xml['driver_version'] != expected_driver_version):
            raise BurninFailure('DRIVER_MISMATCH', 'Loaded driver does not match module/image metadata')
        if any(gpu['mig_mode'] == 'enabled' for gpu in report['gpus']):
            raise BurninFailure('MIG_ENABLED', 'MIG is enabled; no mode changes were made')
        note('啟動 nv-hostengine（僅 127.0.0.1）。')
        try:
            os.makedirs(dcgm_log_dir, exist_ok=True)
        except OSError:
            pass
        checked(START_ENGINE, 'HOSTENGINE_START_FAILED')
        engine_started = True
        version_text = checked(DCGM_VERSION, 'DIAG_UNSUPPORTED').text()
        version = re.search(r'\b(4\.\d+\.\d+)\b', version_text)
        if not version:
            raise BurninFailure('DIAG_UNSUPPORTED', 'DCGM 4.x version could not be confirmed')
        report['dcgm']['version'] = version[1]
        report['xid']['baseline'] = parse_xids(checked(DMESG, 'INTERNAL_ERROR').text())
        note(f"DCGM {version[1]}；跑測前 dmesg Xid {len(report['xid']['baseline'])} 筆。")
        publish('baseline')
        if args.level == 0:
            raise ManualReady()
        report['timings']['diag_started_at'] = now()
        # The server timeout also stops work if the dcgmi client is terminated.
        # An explicit debug level makes nvvs write nvvs.log, which the heartbeat reads for test progress.
        argv = ('dcgmi', 'diag', '-r', str(args.level), '-j', '-t', str(args.diag_timeout), '--debugLevel', 'DEBUG')
        interval = heartbeat_s if heartbeat_s is not None else max(HEARTBEAT_MIN, args.diag_timeout / HEARTBEAT_MAX)
        note(f"開始 dcgmi diag -r {args.level}（逾時 {args.diag_timeout} 秒），每 {int(interval)} 秒回報目前 DCGM 測試與 GPU 遙測。")
        publish('diag_running')
        outcome = {}
        tail = DcgmLogTail(dcgm_log_dir, log_extra)
        tail.mark()

        def progress_notes():
            for event in tail.poll()[:60]:
                if event[0] == 'start':
                    note(f'DCGM 測試開始：{event[1]}')
                else:
                    note(f'DCGM 測試結束：{event[1]} → {event[2]}（{event[3]:.1f} 秒）')

        def diagnose():
            try:
                outcome['result'] = commands.run(argv, timeout=args.diag_timeout)
            except BaseException as error:  # handed back to the main thread unchanged
                outcome['error'] = error
        worker = threading.Thread(target=diagnose, name='aidc-dcgm-diag', daemon=True)
        worker.start()
        beats = 0
        while True:
            worker.join(interval)
            if not worker.is_alive():
                break
            beats += 1
            progress_notes()
            current = (f'目前測試 {tail.current}' if tail.current
                       else '目前測試未知' + ('' if tail.seen else '（DCGM 日誌尚無進度）'))
            elapsed = f'診斷進行中（第 {beats} 次心跳，約 {int(beats * interval)} 秒，{current}）'
            try:
                rows = telemetry_lines(commands.run(TELEMETRY, timeout=20).text())
                note(elapsed + '：' + ('；'.join(rows) if rows else '遙測無資料'))
            except CommandError:
                note(elapsed + '：遙測讀取失敗（不影響診斷）')
            if beats <= HEARTBEAT_MAX:
                publish('diag_running')
        progress_notes()
        try:
            if 'error' in outcome:
                raise outcome['error']
            diag = outcome['result']
        except CommandTimeout as error:
            report['timings']['diag_finished_at'] = now()
            report['diag'].update(raw_sha256=hashlib.sha256(error.partial).hexdigest(), raw_truncated=True)
            raise BurninFailure('DIAG_TIMEOUT', 'Diagnostic reached its time budget') from None
        report['timings']['diag_finished_at'] = now()
        parsed = record_diag(diag)
        report['diag']['results'] = parsed['results']
        note(f"dcgmi diag 結束（exit {diag.returncode}），共 {len(parsed['results'])} 項結果。")
        for row in parsed['results'][:100]:
            where = 'GPU ' + str(row.get('gpu_index')) if row.get('gpu_index') is not None else '全機'
            info = ('：' + row['info']) if row.get('info') else ''
            note(f"{row.get('test')} · {where} · {row.get('status')}{info}")
        if parsed['failure']:
            raise BurninFailure('DIAG_UNSUPPORTED' if diag.returncode in (250, 198) else 'DIAG_OUTPUT_UNPARSED',
                                'Diagnostic output was not recognized')
        # NVVS errors with explicit failed test results remain completed evidence.
        if diag.returncode and not (diag.returncode in (226, 205) and any(r['status'] == 'fail' for r in parsed['results'])):
            raise BurninFailure('INTERNAL_ERROR', 'Diagnostic command returned nonzero')
        after = parse_xml(checked(SMI, 'DRIVER_LOAD_FAILED').stdout)
        bind_indices(after['gpus'], checked(SMI_QUERY, 'DRIVER_LOAD_FAILED').text())
        if after['driver_version'] != report['driver']['version']:
            raise BurninFailure('DRIVER_MISMATCH', 'Driver changed during diagnostics')
        observed = {gpu['uuid']: gpu for gpu in after['gpus']}
        if set(observed) != {gpu['uuid'] for gpu in report['gpus']}:
            raise BurninFailure('GPU_COUNT_MISMATCH', 'GPU set changed during diagnostics')
        for gpu in report['gpus']:
            current = observed[gpu['uuid']]
            if any(current[k] != gpu[k] for k in ('index', 'pci_bus_id', 'serial', 'name')):
                raise BurninFailure('INTERNAL_ERROR', 'GPU identity changed during diagnostics')
            gpu['after'] = current['baseline']
            gpu['after']['aer'] = read_aer(gpu.get('pci_bus_id'))
            note('跑測後 ' + gpu_line(gpu, gpu['after']))
            note(aer_line(gpu))
        report['xid']['after'] = parse_xids(checked(DMESG, 'INTERNAL_ERROR').text())
        note(f"跑測後 dmesg Xid {len(report['xid']['after'])} 筆（跑測前 {len(report['xid']['baseline'])} 筆）。")
    except ManualReady:
        note(MANUAL_HELP)
    except BurninFailure as error:
        failure = {'reason': error.reason, 'detail': error.detail}
    except Exception:
        failure = {'reason': 'INTERNAL_ERROR', 'detail': 'Image-side execution could not complete'}
    finally:
        # Manual mode leaves nv-hostengine running for the operator's dcgmi; failures still stop it.
        if engine_started and not (args.level == 0 and failure is None):
            try:
                checked(STOP_ENGINE, 'INTERNAL_ERROR', timeout=40)
            except Exception:
                failure = failure or {'reason': 'INTERNAL_ERROR', 'detail': 'Hostengine stop was not confirmed'}
    report['failure'] = failure
    note(f"失敗：{failure['reason']}（{failure.get('detail') or ''}）" if failure else
         ('手動模式已就緒，送出報告；機器保持開機直到收尾。' if args.level == 0 else '映像端診斷流程完成，送出最終報告。'))
    try:
        if not booted_sent:
            publish('booted')
        publish('failed' if failure else 'completed')
    except BurninFailure:
        # Never send an over-limit snapshot or turn an incomplete run into pass.
        report['failure'] = {'reason': 'INTERNAL_ERROR', 'detail': 'Report exceeds wire limit'}
        report['diag'].update(raw=None, raw_truncated=True, results=[])
        report['gpus'] = []
        report['xid'] = {'baseline': [], 'after': []}
        publish('failed')
    final = scrub(report, token)
    console('BURNIN_SUMMARY ' + json.dumps({'node_uuid': args.node_uuid, 'run_id': args.run_id,
            'checkpoint': final['checkpoint'], 'seq': final['seq'], 'reason': (final['failure'] or {}).get('reason'),
            'gpu_count': len(final['gpus']), 'upload_failures': upload_failures}, sort_keys=True))
    return final


def image_metadata(path='/etc/aidc-burnin-image.json'):
    """Read build-time provenance, not runtime parameters or credentials."""
    try:
        with Path(path).open(encoding='utf-8') as stream:
            value = json.loads(stream.read(8193))
        if not isinstance(value, dict):
            return {}
        return {key: value[key] for key in ('name', 'version', 'driver_version')
                if isinstance(value.get(key), str) and len(value[key]) <= 200}
    except (OSError, ValueError):
        return {}


def main(*, cmdline_path='/proc/cmdline', commands=None, uploader=None, console=print, metadata_path='/etc/aidc-burnin-image.json'):
    try:
        args = read_args(cmdline_path)
    except ArgsError:
        console('BURNIN_ARGS_MISSING')
        return 2
    image = image_metadata(metadata_path)
    result = run(args, commands=commands, uploader=uploader, image=image,
                 expected_driver_version=image.get('driver_version'), console=console)
    return 0 if result['checkpoint'] == 'completed' else 1


if __name__ == '__main__':
    raise SystemExit(main())
