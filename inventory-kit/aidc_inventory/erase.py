"""Read-only ATA/NVMe erase-capability probing (W-07 worker slice).

stdlib only. No erasure, sanitize start, security changes, self-tests,
network, shell or subprocess outside the injected runner. Every command
is a whitelisted information query; results are conservative tri-state:
a capability is `supported` ONLY on explicit parsed evidence, otherwise
`unknown` (never a fabricated `unsupported`).

SAS/USB/unknown transports are inventoriable but not probeable here:
their method values stay `unknown`.

Evidence is bounded, parsed and secret-free: no raw device dumps, no
identify-word payloads beyond the small integer fields parsed below.
"""

import json
import os
import re
import subprocess
import threading

__all__ = [
    'METHODS',
    'SECURITY_FIELDS',
    'probe_disk',
    'parse_ata_identify',
    'parse_nvme_identify',
]

SCHEMA_VERSION = 'aidc-erase-capability/v1'

# Fixed tri-state method set from CONTRACT.md. Order is presentation only.
METHODS = (
    'ata_security_erase',
    'ata_sanitize_block_erase',
    'ata_sanitize_crypto_erase',
    'nvme_format_user_data_erase',
    'nvme_format_crypto_erase',
    'nvme_sanitize_block_erase',
    'nvme_sanitize_crypto_erase',
    'nvme_sanitize_overwrite',
)

SECURITY_FIELDS = ('supported', 'enabled', 'locked', 'frozen')

# Whitelisted read-only queries (argv templates). Nothing else may be run.
HDPARM_IDENTIFY_ARGV = ('hdparm', '-I')
NVME_ID_CTRL_ARGV = ('nvme', 'id-ctrl')
NVME_ID_NS_ARGV = ('nvme', 'id-ns')
NVME_LIST_NS_ARGV = ('nvme', 'list-ns')
NVME_SANITIZE_LOG_ARGV = ('nvme', 'sanitize-log')

# Narrowly recognized Linux block device names. Anything else is never probed.
_SD_RE = re.compile(r'^/dev/(sd[a-z]+)$')
_NVME_RE = re.compile(r'^/dev/(nvme[0-9]+n[0-9]+)$')
_NVME_CTRL_RE = re.compile(r'^/dev/nvme[0-9]+$')
_VD_RE = re.compile(r'^/dev/(vd[a-z]+)$')
_HD_RE = re.compile(r'^/dev/(hd[a-z]+)$')
_DEVICE_PATH_RES = (_SD_RE, _NVME_RE, _VD_RE, _HD_RE)

_MAX_EVIDENCE_BYTES = 64 * 1024


# ---------------------------------------------------------------------------
# Conservative numeric parsing: decimal or 0x-hex only; bool is never an int.
# ---------------------------------------------------------------------------

def parse_int_field(value):
    """Return int for a decimal/hex scalar, else None.

    Accepts ints and decimal/hex strings (e.g. '41', '0x1f'). Rejects
    bool (subclass of int), floats, nested containers, empty/whitespace
    strings and any other malformed input -> caller maps to `unknown`.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        if value < 0:
            return None
        return value
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            parsed = int(text, 0) if text.lower().startswith('0x') else int(text, 10)
        except ValueError:
            return None
        if parsed < 0:
            return None
        return parsed
    return None


def get_int(data, key):
    """Fetch an integer field from a parsed dict; None if absent/malformed."""
    if not isinstance(data, dict):
        return None
    return parse_int_field(data.get(key))


def bit(value, position):
    """Return 1/0 for bit `position` of a non-negative int, else None."""
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        return None
    return (value >> position) & 1


def tri_state(flag):
    """Map a tri-state to its contract string; None -> 'unknown'."""
    if flag is True:
        return 'supported'
    if flag is False:
        return 'unsupported'
    return 'unknown'


# ---------------------------------------------------------------------------
# ATA `hdparm -I` text parsing
# ---------------------------------------------------------------------------

_SECURITY_RE = re.compile(r'^\s*Security:\s*$')

# Sanitize evidence: hdparm lists these as whole logical lines in the
# Commands/features table (asterisk = listed/enabled). Anchored full-line
# patterns only; no substring matches against unrelated text.
_MASTER_PW_RE = re.compile(r'^\s*master\s+password\s+revision\s+code\s*=\s*(\S+)\s*$', re.IGNORECASE)
_SANITIZE_FEAT_RE = re.compile(r'^\s*\*?\s*SANITIZE\s+feature\s+set\b(?P<rest>.*)$', re.IGNORECASE)
_SANITIZE_BLOCK_RE = re.compile(r'^\s*\*?\s*BLOCK(?:_ERASE_EXT|\s+ERASE)\s+command\b', re.IGNORECASE)
_SANITIZE_CRYPTO_RE = re.compile(r'^\s*\*?\s*CRYPTO(?:_SCRAMBLE_EXT|\s+SCRAMBLE)\s+command\b', re.IGNORECASE)
_SANITIZE_OVERWRITE_RE = re.compile(r'^\s*\*?\s*OVERWRITE(?:_EXT|\s+EXT)\s+command\b', re.IGNORECASE)
_SANITIZE_NOT_RE = re.compile(r'\bnot\b', re.IGNORECASE)


def _ata_security_block(text):
    """Return the logical lines of the `Security:` block, or None if absent.

    hdparm -I renders the Security section as a header line followed by
    indented sub-lines; a blank line ends the block.
    """
    lines = text.splitlines()
    start = None
    for index, line in enumerate(lines):
        if _SECURITY_RE.match(line):
            start = index + 1
            break
    if start is None:
        return None
    block = []
    for line in lines[start:]:
        if not line.strip():
            break
        block.append(line)
    return block


def _security_field(block, word):
    """Tri-state one Security sub-line.

    hdparm renders state lines as 'supported' / 'not supported' /
    'not enabled' / '* frozen' etc. An exact word (optionally starred)
    is explicit true; 'not <word>' is explicit false; anything else,
    including absence of the block, is None (unknown).
    """
    starred = re.compile(r'^\*?\s*{}\s*$'.format(word), re.IGNORECASE)
    negated = re.compile(r'^\*?\s*not\s+{}\s*$'.format(word), re.IGNORECASE)
    for line in block:
        stripped = line.strip()
        if starred.match(stripped):
            return True
        if negated.match(stripped):
            return False
    return None


def parse_ata_identify(text):
    """Parse `hdparm -I DEVICE` output into bounded capability evidence.

    Security sub-line semantics per contract: 'supported' vs
    'not supported' are distinct outcomes; 'not enabled'/'not locked'/
    'not frozen' prove enabled/locked/frozen are false; absence of the
    field or of the whole block is unknown, never unsupported.
    """
    result = {
        'security': {field: None for field in SECURITY_FIELDS},
        'sanitize': {
            'state': 'unknown',
            'block_erase': None,
            'crypto_scatter': None,
            'overwrite': None,
        },
        'master_password_revision': None,
        'enhanced_erase_supported': None,
        'block_present': False,
    }
    if not isinstance(text, str) or not text:
        return result

    # Sanitize evidence lives in the Commands/features table and is
    # independent of the Security block. A 'SANITIZE feature set' line
    # carrying 'not' is explicit unsupported; an asterisked line is
    # explicit support; absent evidence stays unknown, never fabricated
    # unsupported.
    lines = text.splitlines()
    sanitize = {
        'state': 'unknown',
        'block_erase': None,
        'crypto_scatter': None,
        'overwrite': None,
    }
    in_sanitize = False
    for line in lines:
        feat = _SANITIZE_FEAT_RE.match(line)
        if feat:
            if _SANITIZE_NOT_RE.search(feat.group('rest')):
                sanitize['state'] = 'unsupported'
                in_sanitize = False
            else:
                # hdparm marks implemented features with '*' in the
                # Supported column. Without the asterisk the header is
                # ambiguous -> state stays unknown, but the indented
                # sub-command lines are still scanned for per-mode
                # evidence.
                if line.lstrip().startswith('*'):
                    sanitize['state'] = 'supported'
                in_sanitize = True
            continue
        if in_sanitize:
            if _SANITIZE_BLOCK_RE.match(line):
                sanitize['block_erase'] = (
                    'supported' if line.lstrip().startswith('*') else 'unknown')
            elif _SANITIZE_CRYPTO_RE.match(line):
                sanitize['crypto_scatter'] = (
                    'supported' if line.lstrip().startswith('*') else 'unknown')
            elif _SANITIZE_OVERWRITE_RE.match(line):
                sanitize['overwrite'] = (
                    'supported' if line.lstrip().startswith('*') else 'unknown')
            elif line.strip() and not line.startswith((' ', '\t')):
                # A non-indented line ends the sanitize sub-block.
                in_sanitize = False
    result['sanitize'] = sanitize

    block = _ata_security_block(text)
    if block is None:
        return result
    result['block_present'] = True

    result['security']['supported'] = _security_field(block, 'supported')
    result['security']['enabled'] = _security_field(block, 'enabled')
    result['security']['locked'] = _security_field(block, 'locked')
    result['security']['frozen'] = _security_field(block, 'frozen')
    result['enhanced_erase_supported'] = _security_field(block, 'supported: enhanced erase')

    for line in block:
        match = _MASTER_PW_RE.match(line)
        if match:
            token = match.group(1)
            # Bounded, hex-looking identifier only; never echo raw payloads.
            if re.match(r'^0x[0-9a-fA-F]{1,8}$', token) or re.match(r'^[0-9]{1,10}$', token):
                result['master_password_revision'] = token
            break
    return result


# ---------------------------------------------------------------------------
# NVMe `nvme id-ctrl -o json` parsing
# ---------------------------------------------------------------------------

def _ctrl_tri(value):
    """Bit evidence -> 'supported'|'unsupported'|None (absent/malformed)."""
    if value == 1:
        return 'supported'
    if value == 0:
        return 'unsupported'
    return None


def parse_nvme_identify(data):
    """Parse an nvme id-ctrl JSON dict into bounded capability evidence.

    Contract bit assignments: OACS bit1 => format NVM command support;
    FNA bit2 => cryptographic erase supported during format (so
    crypto-erase-via-format is only 'supported' when format is
    supported AND FNA bit2 is set); SANICAP bits 0/1/2 => crypto
    erase, block erase, overwrite via sanitize. Missing/malformed
    integer fields yield unknown, never fabricated unsupported.
    """
    result = {
        'oacs': None,
        'fna': None,
        'sanicap': None,
        'format_supported': None,
        'crypto_format_supported': None,
        'sanitize_crypto': None,
        'sanitize_block': None,
        'sanitize_overwrite': None,
        'namespace_count': None,
        'version': None,
    }
    if not isinstance(data, dict):
        return result

    oacs = get_int(data, 'oacs')
    fna = get_int(data, 'fna')
    sanicap = get_int(data, 'sanicap')

    result['oacs'] = oacs
    result['fna'] = fna
    result['sanicap'] = sanicap

    oacs_format = bit(oacs, 1)
    result['format_supported'] = _ctrl_tri(oacs_format)

    # libnvme NVME_CTRL_FNA_CES: set means cryptographic erase support.
    # Guarded by format
    # support: without the format command, crypto format is unprovable,
    # not unsupported.
    fna_crypto = bit(fna, 2)
    if result['format_supported'] == 'supported':
        if fna_crypto == 1:
            result['crypto_format_supported'] = 'supported'
        elif fna_crypto == 0:
            result['crypto_format_supported'] = 'unsupported'
    else:
        result['crypto_format_supported'] = None

    result['sanitize_crypto'] = _ctrl_tri(bit(sanicap, 0))
    result['sanitize_block'] = _ctrl_tri(bit(sanicap, 1))
    result['sanitize_overwrite'] = _ctrl_tri(bit(sanicap, 2))

    nn = get_int(data, 'nn')
    if nn is not None:
        result['namespace_count'] = nn
    ver = get_int(data, 'ver')
    if ver is not None:
        result['version'] = ver
    return result


# ---------------------------------------------------------------------------
# probe_disk: whitelisted read-only queries via injected runner
# ---------------------------------------------------------------------------

def _run_query(runner, argv):
    """Run one whitelisted argv; (stdout, error_reason) with tri-state None."""
    try:
        run_result = runner(list(argv))
    except Exception as exc:  # runner is injected; never let it crash probing
        return None, 'runner_error:{}'.format(type(exc).__name__)
    if not isinstance(run_result, dict):
        return None, 'runner_error:bad_result_type'
    if run_result.get('ok') is not True:
        reason = run_result.get('error')
        if not isinstance(reason, str) or not reason:
            code = run_result.get('returncode')
            reason = 'tool_exit:{}'.format(code if code is not None else 'null')
        return None, reason[:200]
    stdout = run_result.get('stdout')
    if not isinstance(stdout, str):
        return None, 'runner_error:stdout_not_text'
    if len(stdout) > _MAX_EVIDENCE_BYTES:
        return None, 'runner_error:output_too_large'
    if stdout == '':
        return None, 'empty_output'
    return stdout, None


def _reject_reason(disk, path):
    if path is None:
        return 'missing_device_path'
    if not isinstance(path, str) or not path:
        return 'invalid_device_path'
    if not any(regex.fullmatch(path) for regex in _DEVICE_PATH_RES):
        return 'unrecognized_device_path'
    return None


# ---------------------------------------------------------------------------
# Default runner: fixed trusted locations, shell=False, strict fixed argv.
# Used only when the caller supplies no injectable runner. Tests never rely
# on it; they inject synthetic runners.
# ---------------------------------------------------------------------------

_DEFAULT_TIMEOUT_SECONDS = 10.0
_QUERY_DIRS = ('/usr/sbin', '/sbin', '/usr/bin', '/bin')
_WHITELIST_TOOLS = frozenset({'hdparm', 'nvme'})


def _argv_matches_whitelist(argv):
    """Strict fixed shapes only; device must be a recognized block name."""
    if not isinstance(argv, (list, tuple)) or len(argv) < 2:
        return False
    parts = [str(part) for part in argv]
    tool = parts[0]
    if tool not in _WHITELIST_TOOLS:
        return False
    if tool == 'hdparm':
        return len(parts) == 3 and parts[1] == '-I' and _device_ok(parts[2])
    # nvme subcommands
    if len(parts) < 4:
        return False
    sub = parts[1]
    device = parts[2]
    expected = _NVME_RE if sub == 'id-ns' else _NVME_CTRL_RE
    if not expected.fullmatch(device):
        return False
    if sub == 'id-ctrl':
        return len(parts) == 5 and parts[3:] == ['-o', 'json']
    if sub == 'id-ns':
        return len(parts) == 5 and parts[3:] == ['-o', 'json']
    if sub == 'list-ns':
        return len(parts) == 6 and parts[3:] == ['-a', '-o', 'json']
    if sub == 'sanitize-log':
        return len(parts) == 5 and parts[3:] == ['-o', 'json']
    return False


def _device_ok(path):
    return isinstance(path, str) and any(regex.fullmatch(path) for regex in _DEVICE_PATH_RES)


def _resolve_tool(tool):
    for directory in _QUERY_DIRS:
        candidate = os.path.join(directory, tool)
        if os.path.isfile(candidate):
            return candidate
    return None


def _default_runner(argv):
    """Run one whitelisted read-only query with absolute paths, no shell."""
    if not _argv_matches_whitelist(argv):
        return {'ok': False, 'stdout': '', 'returncode': None,
                'error': 'argv_not_whitelisted'}
    parts = [str(part) for part in argv]
    executable = _resolve_tool(parts[0])
    if executable is None:
        return {'ok': False, 'stdout': '', 'returncode': None,
                'error': 'tool_missing:{}'.format(parts[0])}
    command = [executable] + parts[1:]
    env = {'LC_ALL': 'C', 'PATH': ':'.join(_QUERY_DIRS)}
    return _execute_readonly(command, _MAX_EVIDENCE_BYTES, _DEFAULT_TIMEOUT_SECONDS, env)


def _execute_readonly(command, max_bytes, timeout, env):
    """Internal bounded process execution; callers must validate fixed argv first."""
    try:
        process = subprocess.Popen(command, shell=False, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, env=env)
        captured = []
        def read_bounded():
            data = process.stdout.read(max_bytes + 1)
            captured.append(data)
            if len(data) > max_bytes:
                process.kill()
        reader = threading.Thread(target=read_bounded, daemon=True)
        reader.start()
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
            raise
        finally:
            reader.join(timeout=2)
            process.stdout.close()
    except subprocess.TimeoutExpired:
        return {'ok': False, 'stdout': '', 'returncode': None,
                'error': 'timeout'}
    except FileNotFoundError:
        return {'ok': False, 'stdout': '', 'returncode': None,
                'error': 'tool_missing'}
    except OSError as exc:
        return {'ok': False, 'stdout': '', 'returncode': None,
                'error': 'os_error:{}'.format(type(exc).__name__)}
    if reader.is_alive() or not captured:
        return {'ok': False, 'stdout': '', 'returncode': process.returncode,
                'error': 'reader_failed'}
    if len(captured[0]) > max_bytes:
        return {'ok': False, 'stdout': '', 'returncode': process.returncode,
                'error': 'output_too_large'}
    stdout = captured[0].decode('utf-8', 'replace')
    ok = process.returncode == 0
    return {
        'ok': ok,
        'stdout': stdout if ok else '',
        'returncode': process.returncode,
        'error': None if ok else 'exit_{}'.format(process.returncode),
    }


# ---------------------------------------------------------------------------
# probe_disk
# ---------------------------------------------------------------------------

def _transport_of(disk):
    """Normalized transport token, or None if absent/unrecognized."""
    raw = disk.get('transport') if isinstance(disk, dict) else None
    if not isinstance(raw, str):
        return None
    token = raw.strip().lower()
    if token in ('ata', 'sata', 'nvme', 'sas', 'usb', 'unknown', ''):
        return token if token else None
    return token


def _device_kind(path):
    if _SD_RE.fullmatch(path) or _HD_RE.fullmatch(path):
        return 'ata'
    if _NVME_RE.fullmatch(path):
        return 'nvme'
    return None


def _new_methods():
    return {method: 'unknown' for method in METHODS}


def _new_security():
    return {field: None for field in SECURITY_FIELDS}


def probe_disk(disk, runner=None):
    """Read-only erase-capability probe for ONE disk.

    `disk` needs at least `path` (e.g. /dev/sda, /dev/nvme0n1) and
    preferably `transport`. `runner(argv)` must return
    {ok, stdout, returncode, error}; it is the ONLY execution path and
    only whitelisted read-only queries are issued. Arbitrary disk
    counts: this is a per-disk API with no six-disk policy.

    Conservative tri-state: `supported` only on explicit parsed
    evidence; missing tools, malformed output or non-ATA/NVMe paths
    leave `unknown`. Never runs format/sanitize/security commands.
    """
    if not isinstance(disk, dict):
        disk = {}
    if runner is None:
        runner = _default_runner

    methods = _new_methods()
    security = _new_security()
    warnings = []
    errors = []
    evidence = {}
    probed = []

    path = disk.get('path')
    reject = _reject_reason(disk, path)
    if reject:
        return {
            'schema_version': SCHEMA_VERSION,
            'status': 'unavailable',
            'transport': _transport_of(disk) or 'unknown',
            'methods': methods,
            'security': security,
            'warnings': [],
            'errors': [{'section': 'erase', 'reason': reject}],
            'evidence': {},
            'probed': [],
            'erase_executed': False,
            'qualified': False,
        }

    transport = _transport_of(disk)
    kind = _device_kind(path)

    # SAS/USB/SAN attachments are inventoriable but this module makes no
    # ATA/NVMe claims for them: unknown, no probe, no false unsupported.
    if transport not in ('ata', 'sata', 'nvme') or (kind == 'ata' and transport == 'nvme') or (kind == 'nvme' and transport != 'nvme'):
        kind = None

    if kind == 'ata':
        probed.append('hdparm_identify')
        stdout, reason = _run_query(
            runner, list(HDPARM_IDENTIFY_ARGV) + [path])
        if reason == 'tool_missing:hdparm':
            errors.append({'section': 'erase', 'reason': 'tool_missing:hdparm'})
        elif reason:
            errors.append({'section': 'erase', 'reason': reason})
        else:
            ata = parse_ata_identify(stdout)
            evidence['ata_identify'] = ata
            if not ata['block_present']:
                errors.append({'section': 'erase',
                               'reason': 'security_block_absent'})
            else:
                security.update(ata['security'])
                # Capability vs state: supported/unsupported comes only from
                # the 'supported'/'not supported' line; enabled/locked/frozen
                # stay in `security` (frozen adds a warning, not a downgrade).
                methods['ata_security_erase'] = tri_state(
                    ata['security']['supported'])
                if ata['security']['frozen'] is True:
                    warnings.append('security_frozen')

            # SANITIZE support is independent of the ATA Security feature set.
            sanitize = ata['sanitize']
            if sanitize['state'] == 'supported':
                methods['ata_sanitize_block_erase'] = sanitize['block_erase'] or 'unknown'
                methods['ata_sanitize_crypto_erase'] = sanitize['crypto_scatter'] or 'unknown'
            elif sanitize['state'] == 'unsupported':
                methods['ata_sanitize_block_erase'] = 'unsupported'
                methods['ata_sanitize_crypto_erase'] = 'unsupported'

    elif kind == 'nvme':
        controller = path.rsplit('n', 1)[0]  # /dev/nvme0n1 -> /dev/nvme0
        probed.append('nvme_id_ctrl')
        stdout, reason = _run_query(
            runner, list(NVME_ID_CTRL_ARGV) + [controller, '-o', 'json'])
        if reason == 'tool_missing:nvme':
            errors.append({'section': 'erase', 'reason': 'tool_missing:nvme'})
        elif reason:
            errors.append({'section': 'erase', 'reason': reason})
        else:
            try:
                data = json.loads(stdout)
            except (ValueError, TypeError):
                errors.append({'section': 'erase',
                               'reason': 'nvme_id_ctrl_invalid_json'})
                data = None
            if isinstance(data, dict):
                nvme = parse_nvme_identify(data)
                evidence['nvme_id_ctrl'] = nvme
                if nvme['oacs'] is None or nvme['sanicap'] is None:
                    errors.append({'section': 'erase',
                                   'reason': 'nvme_capability_fields_missing'})
                methods['nvme_format_user_data_erase'] = (
                    nvme['format_supported'] or 'unknown')
                if nvme['format_supported'] == 'supported':
                    methods['nvme_format_crypto_erase'] = (
                        nvme['crypto_format_supported'] or 'unknown')
                methods['nvme_sanitize_block_erase'] = (
                    nvme['sanitize_block'] or 'unknown')
                methods['nvme_sanitize_crypto_erase'] = (
                    nvme['sanitize_crypto'] or 'unknown')
                methods['nvme_sanitize_overwrite'] = (
                    nvme['sanitize_overwrite'] or 'unknown')
                if nvme['namespace_count'] is not None and nvme['namespace_count'] > 1:
                    warnings.append(
                        'multiple_namespaces:{}'.format(nvme['namespace_count']))
                warnings.append('scope_controller_wide')

    else:
        # SAS / USB / virtual / unknown: inventoriable, not probeable here.
        errors.append({'section': 'erase',
                       'reason': 'transport_unsupported_for_probe'})

    status = 'complete' if evidence and not errors else (
        'partial' if evidence else 'unavailable')
    return {
        'schema_version': SCHEMA_VERSION,
        'status': status,
        'transport': transport or 'unknown',
        'methods': methods,
        'security': security,
        'warnings': warnings,
        'errors': errors,
        'evidence': evidence,
        'probed': probed,
        'erase_executed': False,
        'qualified': False,
    }
