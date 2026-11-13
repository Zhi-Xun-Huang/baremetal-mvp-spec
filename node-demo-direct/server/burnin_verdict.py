"""W-15 I4 / C2: Pure verdict evaluation for GPU burn-in (DCGM) reports.

Never performs I/O or mutates inputs. Compares observed GPUs against the latest
inventory GPUs by normalized PCI bus ID and evaluates driver, ECC, row-remap,
PCIe link degradation, Xid errors, and DCGM diagnostic test results.
"""
import re

PCI_RE = re.compile(r'^(?:([0-9a-fA-F]{1,8}):)?([0-9a-fA-F]{1,2}):([0-9a-fA-F]{1,2})\.([0-7])$')
UNAVAILABLE_SERIALS = frozenset(('', 'n/a', 'na', '[n/a]', 'unknown', 'not supported', 'none'))


def normalize_pci_bus_id(value):
    """Canonicalize PCI BDF to 'dddd:bb:dd.f' lowercase (strip leading zeros on domain > 4 hex digits)."""
    if not isinstance(value, str):
        return ''
    s = value.strip()
    m = PCI_RE.match(s)
    if not m:
        return s.lower()
    domain_raw, bus_raw, dev_raw, func_raw = m.groups()
    domain_int = int(domain_raw, 16) if domain_raw is not None else 0
    bus_int = int(bus_raw, 16)
    dev_int = int(dev_raw, 16)
    func_int = int(func_raw, 16)
    return f'{domain_int:04x}:{bus_int:02x}:{dev_int:02x}.{func_int:x}'


NO_FUNCTION_RE = re.compile(r'^(?:[0-9a-fA-F]{1,8}:)?[0-9a-fA-F]{1,2}:[0-9a-fA-F]{1,2}$')


def _xid_pci(value):
    """dmesg 'NVRM: Xid (PCI:0000:1b:00)' usually omits the function; a GPU is always function 0."""
    s = value.strip() if isinstance(value, str) else ''
    return normalize_pci_bus_id(s + '.0' if NO_FUNCTION_RE.match(s) else s)


def _clean_serial(value):
    if not isinstance(value, str):
        return None
    s = value.strip()
    if s.lower() in UNAVAILABLE_SERIALS:
        return None
    return s


def _product_name(value):
    """Comparable product name: pci.ids 'GB202GL [RTX PRO 6000 ...]' and nvidia-smi
    'NVIDIA RTX PRO 6000 ...' name the same card. Keep the bracketed marketing name,
    drop a leading vendor word, fold case and spacing."""
    if not isinstance(value, str) or not value.strip():
        return None
    s = value.strip()
    m = re.search(r'\[([^\]]+)\]', s)
    if m:
        s = m.group(1)
    s = re.sub(r'^(?:nvidia(?: corporation)?)\s+', '', s.strip(), flags=re.I)
    s = re.sub(r'\s+', ' ', s).strip().casefold()
    return s or None


def _aer_delta(gpu):
    """Display-only PCIe AER increase for one GPU; never affects the verdict."""
    before = (gpu.get('baseline') or {}).get('aer')
    after = (gpu.get('after') or {}).get('aer')
    if not isinstance(before, dict) or not isinstance(after, dict):
        return None
    def delta(key):
        a, b = before.get(key), after.get(key)
        ok = isinstance(a, int) and isinstance(b, int) and not isinstance(a, bool) and not isinstance(b, bool) and b >= a
        return b - a if ok else None
    return {key: delta(key) for key in ('correctable', 'nonfatal', 'fatal', 'upstream_correctable')}


def _add_reason(reasons, code):
    if code and code not in reasons:
        reasons.append(code)


def _gpu_verdict_from_reasons(reasons):
    for code in reasons:
        if code != 'DIAG_WARN':
            return 'fail'
    if 'DIAG_WARN' in reasons:
        return 'warn'
    return 'pass'


def judge(report, expected_gpus, expected_driver_version=None):
    """Evaluate a burn-in report against expected inventory GPUs.

    Args:
        report: Parsed I3 burnin report dict.
        expected_gpus: List of inventory GPU dicts `[{pci_bus_id, serial, name}]`
            (also accepts `pci_bdf` or `pciBdf` as alias for `pci_bus_id`, and
            `model` / `model_name` as alias for `name`).
        expected_driver_version: Optional expected driver version string; can also
            be carried in `report['image']['driver_version']` or
            `report['driver']['expected_version']`.

    Returns:
        dict: `{verdict, reasons, gpus, skipped}`
    """
    if not isinstance(report, dict):
        return {'verdict': 'incomplete', 'reasons': [], 'gpus': [], 'skipped': []}

    checkpoint = report.get('checkpoint')
    if checkpoint != 'completed':
        top_reasons = []
        if checkpoint == 'failed':
            failure = report.get('failure')
            if isinstance(failure, dict) and isinstance(failure.get('reason'), str) and failure['reason'].strip():
                _add_reason(top_reasons, failure['reason'].strip())
        return {
            'verdict': 'incomplete',
            'reasons': top_reasons,
            'gpus': [],
            'skipped': [],
        }

    top_reasons = []
    skipped = []

    # 1. Driver check: open kernel module required ("Dual MIT/GPL"), and version matches image record if specified.
    driver = report.get('driver') if isinstance(report.get('driver'), dict) else {}
    image = report.get('image') if isinstance(report.get('image'), dict) else {}
    recorded_driver_ver = (
        expected_driver_version
        or driver.get('expected_version')
        or image.get('driver_version')
    )
    license_str = str(driver.get('license') or '').strip()
    driver_mismatch = (
        driver.get('open_module') is not True
        or (license_str != '' and 'MIT/GPL' not in license_str and 'Dual MIT/GPL' not in license_str)
        or not isinstance(driver.get('version'), str)
        or not driver.get('version').strip()
        or (isinstance(recorded_driver_ver, str) and recorded_driver_ver.strip() != '' and driver.get('version').strip() != recorded_driver_ver.strip())
    )
    if driver_mismatch:
        _add_reason(top_reasons, 'DRIVER_MISMATCH')

    # 2. Index expected GPUs by normalized PCI bus ID.
    expected_list = list(expected_gpus) if isinstance(expected_gpus, (list, tuple)) else []
    expected_by_pci = {}
    for exp in expected_list:
        if not isinstance(exp, dict):
            continue
        raw_pci = exp.get('pci_bus_id') or exp.get('pci_bdf') or exp.get('pciBdf') or ''
        norm_pci = normalize_pci_bus_id(raw_pci)
        if norm_pci:
            expected_by_pci[norm_pci] = exp

    observed_gpus = report.get('gpus') if isinstance(report.get('gpus'), list) else []
    observed_by_pci = {}
    for g in observed_gpus:
        if isinstance(g, dict):
            norm_pci = normalize_pci_bus_id(g.get('pci_bus_id') or '')
            if norm_pci:
                observed_by_pci[norm_pci] = g

    if len(observed_gpus) != len(expected_list) or set(observed_by_pci.keys()) != set(expected_by_pci.keys()):
        _add_reason(top_reasons, 'GPU_COUNT_MISMATCH')

    # 3. Prepare per-GPU reasons map (keyed by GPU index in observed_gpus).
    per_gpu_reasons = {i: [] for i in range(len(observed_gpus))}
    pci_to_pos = {}
    index_to_pos = {}

    for pos, gpu in enumerate(observed_gpus):
        if not isinstance(gpu, dict):
            continue
        gpu_idx = gpu.get('index', pos)
        index_to_pos[gpu_idx] = pos
        norm_pci = normalize_pci_bus_id(gpu.get('pci_bus_id') or '')
        if norm_pci:
            pci_to_pos[norm_pci] = pos

        g_reasons = per_gpu_reasons[pos]
        if driver_mismatch:
            _add_reason(g_reasons, 'DRIVER_MISMATCH')

        exp = expected_by_pci.get(norm_pci)
        if exp is None:
            _add_reason(g_reasons, 'GPU_COUNT_MISMATCH')
        else:
            exp_serial = _clean_serial(exp.get('serial'))
            obs_serial = _clean_serial(gpu.get('serial'))
            # IPA inventory runs without the NVIDIA driver and usually has no serial:
            # only two readable serials can disagree.
            if exp_serial is not None and obs_serial is not None and exp_serial != obs_serial:
                _add_reason(g_reasons, 'GPU_SERIAL_MISMATCH')
            exp_name = _product_name(exp.get('name') or exp.get('model') or exp.get('model_name'))
            obs_name = _product_name(gpu.get('name'))
            if exp_name and obs_name and exp_name != obs_name:
                _add_reason(g_reasons, 'GPU_IDENTITY_MISMATCH')
            exp_vbios = exp.get('vbios')
            obs_vbios = gpu.get('vbios')
            if isinstance(exp_vbios, str) and exp_vbios.strip() and isinstance(obs_vbios, str) and obs_vbios.strip():
                if exp_vbios.strip().lower() != obs_vbios.strip().lower():
                    _add_reason(g_reasons, 'GPU_IDENTITY_MISMATCH')

        if gpu.get('mig_mode') == 'enabled':
            _add_reason(g_reasons, 'MIG_ENABLED')

        ecc_mode = gpu.get('ecc_mode')
        baseline = gpu.get('baseline') if isinstance(gpu.get('baseline'), dict) else {}
        after = gpu.get('after') if isinstance(gpu.get('after'), dict) else {}

        # ECC rules: when ecc_mode == 'unsupported' (e.g. RTX 5090), ECC is not applicable and never fails.
        if ecc_mode != 'unsupported':
            base_vol = baseline.get('ecc_uncorrected_volatile')
            base_agg = baseline.get('ecc_uncorrected_aggregate')
            after_vol = after.get('ecc_uncorrected_volatile')
            after_agg = after.get('ecc_uncorrected_aggregate')

            if (isinstance(base_vol, int) and base_vol > 0) or (isinstance(base_agg, int) and base_agg > 0):
                _add_reason(g_reasons, 'PRE_EXISTING_ECC')

            # A baseline counter that could not be read counts as 0: after > 0 is then treated as new (fail-safe).
            base_vol_num = base_vol if isinstance(base_vol, int) else 0
            base_agg_num = base_agg if isinstance(base_agg, int) else 0
            if (isinstance(after_vol, int) and after_vol > base_vol_num) or (
                isinstance(after_agg, int) and after_agg > base_agg_num
            ):
                _add_reason(g_reasons, 'NEW_UNCORRECTED_ECC')

        # Row remap failure (baseline or after)
        if baseline.get('remap_failure') is True or after.get('remap_failure') is True:
            _add_reason(g_reasons, 'ROW_REMAP_FAILURE')

        # PCIe link degradation (after vs baseline)
        base_gen = baseline.get('pcie_gen')
        after_gen = after.get('pcie_gen')
        base_width = baseline.get('pcie_width')
        after_width = after.get('pcie_width')
        if (isinstance(base_gen, int) and isinstance(after_gen, int) and after_gen < base_gen) or (
            isinstance(base_width, int) and isinstance(after_width, int) and after_width < base_width
        ):
            _add_reason(g_reasons, 'PCIE_DEGRADED')

    # 4. Xid check (baseline vs after)
    xid_obj = report.get('xid') if isinstance(report.get('xid'), dict) else {}
    xid_base = xid_obj.get('baseline') if isinstance(xid_obj.get('baseline'), list) else []
    xid_after = xid_obj.get('after') if isinstance(xid_obj.get('after'), list) else []

    if len(xid_base) > 0:
        # Xid already present before the diag: the GPU entered the test with errors.
        _add_reason(top_reasons, 'PRE_EXISTING_XID')
        for item in xid_base:
            if isinstance(item, dict):
                pos = pci_to_pos.get(_xid_pci(item.get('gpu_pci')))
                if pos is not None:
                    _add_reason(per_gpu_reasons[pos], 'PRE_EXISTING_XID')

    base_xid_keys = [
        (_xid_pci(x.get('gpu_pci')), x.get('xid'), x.get('line'))
        for x in xid_base if isinstance(x, dict)
    ]
    remaining_base = list(base_xid_keys)
    new_xid_entries = []
    for x in xid_after:
        if not isinstance(x, dict):
            continue
        key = (_xid_pci(x.get('gpu_pci')), x.get('xid'), x.get('line'))
        if key in remaining_base:
            remaining_base.remove(key)
        else:
            new_xid_entries.append(x)

    if new_xid_entries or len(xid_after) > len(xid_base):
        _add_reason(top_reasons, 'NEW_XID')
        for x in new_xid_entries:
            pos = pci_to_pos.get(_xid_pci(x.get('gpu_pci')))
            if pos is not None:
                _add_reason(per_gpu_reasons[pos], 'NEW_XID')
            else:
                for p in per_gpu_reasons.values():
                    _add_reason(p, 'NEW_XID')

    # 5. DCGM diag results check
    diag = report.get('diag') if isinstance(report.get('diag'), dict) else {}
    diag_results = diag.get('results') if isinstance(diag.get('results'), list) else []
    for item in diag_results:
        if not isinstance(item, dict):
            continue
        status = item.get('status')
        test_name = item.get('test')
        gpu_idx = item.get('gpu_index')
        pos = index_to_pos.get(gpu_idx) if gpu_idx is not None else None

        if status in ('skip', 'not_supported'):
            skipped.append({'test': test_name, 'gpu_index': gpu_idx})
        elif status == 'fail':
            _add_reason(top_reasons, 'DIAG_FAIL')
            if pos is not None:
                _add_reason(per_gpu_reasons[pos], 'DIAG_FAIL')
            else:
                for p in per_gpu_reasons.values():
                    _add_reason(p, 'DIAG_FAIL')
        elif status == 'warn':
            _add_reason(top_reasons, 'DIAG_WARN')
            if pos is not None:
                _add_reason(per_gpu_reasons[pos], 'DIAG_WARN')
            else:
                for p in per_gpu_reasons.values():
                    _add_reason(p, 'DIAG_WARN')

    if isinstance(diag.get('exit_code'), int) and diag['exit_code'] != 0 and 'DIAG_FAIL' not in top_reasons and 'DIAG_WARN' not in top_reasons:
        _add_reason(top_reasons, 'DIAG_FAIL')
        for p in per_gpu_reasons.values():
            _add_reason(p, 'DIAG_FAIL')

    # 6. Build per-GPU verdict list and aggregate top-level reasons.
    gpu_outputs = []
    for pos, gpu in enumerate(observed_gpus):
        if not isinstance(gpu, dict):
            continue
        g_reasons = per_gpu_reasons[pos]
        for code in g_reasons:
            _add_reason(top_reasons, code)
        entry = {
            'index': gpu.get('index', pos),
            'pci_bus_id': gpu.get('pci_bus_id'),
            'serial': gpu.get('serial'),
            'verdict': _gpu_verdict_from_reasons(g_reasons),
            'reasons': list(g_reasons),
        }
        aer = _aer_delta(gpu)
        if aer is not None:
            entry['aer'] = aer
        gpu_outputs.append(entry)

    if any(code != 'DIAG_WARN' for code in top_reasons):
        overall = 'fail'
    elif 'DIAG_WARN' in top_reasons:
        overall = 'warn'
    else:
        overall = 'pass'

    return {
        'verdict': overall,
        'reasons': top_reasons,
        'gpus': gpu_outputs,
        'skipped': skipped,
    }
