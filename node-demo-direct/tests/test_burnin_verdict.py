"""W-15 T16: Synthetic unit tests for server/burnin_verdict.py."""
import copy
from pathlib import Path
import sys
import unittest

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP / 'server'))
from burnin_verdict import judge, normalize_pci_bus_id


def make_gpu(index=0, pci='00000000:1B:00.0', serial='SYN-SN-0', name='NVIDIA RTX PRO 6000 Blackwell Server Edition', ecc_mode='enabled'):
    is_ecc = ecc_mode != 'unsupported'
    snap = {
        'ecc_uncorrected_volatile': 0 if is_ecc else None,
        'ecc_uncorrected_aggregate': 0 if is_ecc else None,
        'remap_failure': False,
        'pcie_gen': 5,
        'pcie_width': 16,
        'pcie_gen_max': 5,
        'pcie_width_max': 16,
        'temp_c': 40,
        'power_limit_w': 600,
    }
    return {
        'index': index,
        'pci_bus_id': pci,
        'name': name,
        'serial': serial,
        'uuid': f'GPU-SYN-{index}',
        'vbios': '98.00.00.00.01',
        'ecc_mode': ecc_mode,
        'mig_mode': 'disabled',
        'baseline': copy.deepcopy(snap),
        'after': copy.deepcopy(snap),
    }


def make_report(*, gpus=None, diag_results=None, checkpoint='completed', failure=None):
    if gpus is None:
        gpus = [make_gpu(0, '00000000:1B:00.0', 'SYN-SN-0'), make_gpu(1, '00000000:3D:00.0', 'SYN-SN-1')]
    if diag_results is None:
        diag_results = [
            {'test': 'deployment', 'gpu_index': 0, 'status': 'pass', 'info': ''},
            {'test': 'memory', 'gpu_index': 0, 'status': 'pass', 'info': ''},
            {'test': 'memory', 'gpu_index': 1, 'status': 'pass', 'info': ''},
        ]
    return {
        'schema': 'aidc-burnin-report/v1',
        'node_uuid': 'SYN-NODE',
        'run_id': 'SYN-RUN',
        'seq': 4,
        'checkpoint': checkpoint,
        'generated_at': '2026-11-03T08:00:00Z',
        'level': 2,
        'image': {'name': 'ubuntu-24.04-burnin-live', 'version': '20261103', 'driver_version': '580.65.06'},
        'driver': {'version': '580.65.06', 'open_module': True, 'license': 'Dual MIT/GPL', 'cuda_version': '13.0'},
        'dcgm': {'version': '4.1.0'},
        'gpus': gpus,
        'xid': {'baseline': [], 'after': []},
        'diag': {
            'exit_code': 0,
            'raw_sha256': 'a' * 64,
            'raw': '{}',
            'raw_truncated': False,
            'results': diag_results,
        },
        'failure': failure,
        'timings': {'booted_at': '2026-11-03T07:55:00Z', 'diag_started_at': '2026-11-03T07:56:00Z', 'diag_finished_at': '2026-11-03T08:00:00Z'},
    }


def expected_from_gpus(gpus):
    return [{'pci_bus_id': g['pci_bus_id'], 'serial': g['serial'], 'name': g['name']} for g in gpus]


class BurninVerdictTests(unittest.TestCase):
    def test_pci_bus_id_normalization_handles_leading_zeros_and_case(self):
        self.assertEqual(normalize_pci_bus_id('00000000:1B:00.0'), '0000:1b:00.0')
        self.assertEqual(normalize_pci_bus_id('0000:1b:00.0'), '0000:1b:00.0')
        self.assertEqual(normalize_pci_bus_id('1B:00.0'), '0000:1b:00.0')

    def test_pass_with_different_pci_bus_id_formatting_and_5090_ecc_unsupported_plus_skipped(self):
        gpus = [
            make_gpu(0, '00000000:1B:00.0', 'SYN-5090-0', 'NVIDIA GeForce RTX 5090', ecc_mode='unsupported'),
            make_gpu(1, '00000000:3D:00.0', 'SYN-5090-1', 'NVIDIA GeForce RTX 5090', ecc_mode='unsupported'),
        ]
        diag_results = [
            {'test': 'memory', 'gpu_index': 0, 'status': 'pass', 'info': ''},
            {'test': 'memory', 'gpu_index': 1, 'status': 'pass', 'info': ''},
            {'test': 'pcie', 'gpu_index': 0, 'status': 'skip', 'info': 'Skipped on GeForce'},
            {'test': 'nvlink', 'gpu_index': 1, 'status': 'not_supported', 'info': 'Not supported'},
        ]
        report = make_report(gpus=gpus, diag_results=diag_results)
        # Expected inventory uses 4-digit domain and lowercase hex
        expected = [
            {'pci_bus_id': '0000:1b:00.0', 'serial': 'SYN-5090-0', 'name': 'NVIDIA GeForce RTX 5090'},
            {'pci_bus_id': '0000:3d:00.0', 'serial': 'SYN-5090-1', 'name': 'NVIDIA GeForce RTX 5090'},
        ]
        res = judge(report, expected)
        self.assertEqual(res['verdict'], 'pass')
        self.assertEqual(res['reasons'], [])
        self.assertEqual([g['verdict'] for g in res['gpus']], ['pass', 'pass'])
        self.assertEqual(res['skipped'], [
            {'test': 'pcie', 'gpu_index': 0},
            {'test': 'nvlink', 'gpu_index': 1},
        ])

    def test_non_completed_checkpoints_return_incomplete(self):
        expected = expected_from_gpus(make_report()['gpus'])
        diag_running = make_report(checkpoint='diag_running')
        res_running = judge(diag_running, expected)
        self.assertEqual(res_running['verdict'], 'incomplete')
        self.assertEqual(res_running['reasons'], [])

        failed_rep = make_report(checkpoint='failed', failure={'reason': 'MIG_ENABLED', 'detail': 'MIG active'})
        res_failed = judge(failed_rep, expected)
        self.assertEqual(res_failed['verdict'], 'incomplete')
        self.assertEqual(res_failed['reasons'], ['MIG_ENABLED'])

    def test_inventory_mismatch_count_and_serial(self):
        report = make_report()
        expected_more = expected_from_gpus(report['gpus']) + [
            {'pci_bus_id': '0000:8a:00.0', 'serial': 'SYN-SN-2', 'name': 'NVIDIA RTX PRO 6000 Blackwell Server Edition'}
        ]
        res_missing = judge(report, expected_more)
        self.assertEqual(res_missing['verdict'], 'fail')
        self.assertIn('GPU_COUNT_MISMATCH', res_missing['reasons'])

        expected_bad_serial = expected_from_gpus(report['gpus'])
        expected_bad_serial[1]['serial'] = 'DIFFERENT-SERIAL'
        res_serial = judge(report, expected_bad_serial)
        self.assertEqual(res_serial['verdict'], 'fail')
        self.assertIn('GPU_SERIAL_MISMATCH', res_serial['reasons'])
        self.assertEqual(res_serial['gpus'][0]['verdict'], 'pass')
        self.assertEqual(res_serial['gpus'][1]['verdict'], 'fail')
        self.assertEqual(res_serial['gpus'][1]['reasons'], ['GPU_SERIAL_MISMATCH'])

    def test_driver_mismatch_proprietary_or_version_drift(self):
        report = make_report()
        expected = expected_from_gpus(report['gpus'])
        report['driver']['open_module'] = False
        res = judge(report, expected)
        self.assertEqual(res['verdict'], 'fail')
        self.assertIn('DRIVER_MISMATCH', res['reasons'])

        report2 = make_report()
        report2['driver']['version'] = '575.00.00'
        res2 = judge(report2, expected)
        self.assertEqual(res2['verdict'], 'fail')
        self.assertIn('DRIVER_MISMATCH', res2['reasons'])

    def test_baseline_ecc_and_row_remap_failures(self):
        report = make_report()
        expected = expected_from_gpus(report['gpus'])
        report['gpus'][0]['baseline']['ecc_uncorrected_aggregate'] = 2
        res = judge(report, expected)
        self.assertEqual(res['verdict'], 'fail')
        self.assertIn('PRE_EXISTING_ECC', res['reasons'])
        self.assertIn('PRE_EXISTING_ECC', res['gpus'][0]['reasons'])

        report_remap = make_report()
        report_remap['gpus'][1]['baseline']['remap_failure'] = True
        res_remap = judge(report_remap, expected)
        self.assertEqual(res_remap['verdict'], 'fail')
        self.assertIn('ROW_REMAP_FAILURE', res_remap['reasons'])
        self.assertIn('ROW_REMAP_FAILURE', res_remap['gpus'][1]['reasons'])

    def test_after_new_ecc_new_xid_and_pcie_degraded(self):
        # 1. NEW_UNCORRECTED_ECC
        report_ecc = make_report()
        expected = expected_from_gpus(report_ecc['gpus'])
        report_ecc['gpus'][0]['after']['ecc_uncorrected_volatile'] = 1
        res_ecc = judge(report_ecc, expected)
        self.assertEqual(res_ecc['verdict'], 'fail')
        self.assertIn('NEW_UNCORRECTED_ECC', res_ecc['reasons'])
        self.assertEqual(res_ecc['gpus'][0]['verdict'], 'fail')
        self.assertEqual(res_ecc['gpus'][1]['verdict'], 'pass')

        # 2. NEW_XID
        report_xid = make_report()
        report_xid['xid']['after'] = [{'gpu_pci': '0000:3d:00.0', 'xid': 79, 'line': 'NVRM: Xid (PCI:0000:3d:00): 79'}]
        res_xid = judge(report_xid, expected)
        self.assertEqual(res_xid['verdict'], 'fail')
        self.assertIn('NEW_XID', res_xid['reasons'])
        self.assertEqual(res_xid['gpus'][0]['verdict'], 'pass')
        self.assertEqual(res_xid['gpus'][1]['verdict'], 'fail')
        self.assertIn('NEW_XID', res_xid['gpus'][1]['reasons'])

        # 3. PCIE_DEGRADED
        report_pcie = make_report()
        report_pcie['gpus'][1]['after']['pcie_width'] = 8
        res_pcie = judge(report_pcie, expected)
        self.assertEqual(res_pcie['verdict'], 'fail')
        self.assertIn('PCIE_DEGRADED', res_pcie['reasons'])
        self.assertIn('PCIE_DEGRADED', res_pcie['gpus'][1]['reasons'])

    def test_diag_warn_and_diag_fail(self):
        # Warn only -> overall warn
        report_warn = make_report(diag_results=[
            {'test': 'memory', 'gpu_index': 0, 'status': 'pass', 'info': ''},
            {'test': 'targeted_power', 'gpu_index': 1, 'status': 'warn', 'info': 'throttled slightly'},
        ])
        expected = expected_from_gpus(report_warn['gpus'])
        res_warn = judge(report_warn, expected)
        self.assertEqual(res_warn['verdict'], 'warn')
        self.assertEqual(res_warn['reasons'], ['DIAG_WARN'])
        self.assertEqual(res_warn['gpus'][0]['verdict'], 'pass')
        self.assertEqual(res_warn['gpus'][1]['verdict'], 'warn')

        # Warn + Fail -> overall fail
        report_fail = make_report(diag_results=[
            {'test': 'diagnostic', 'gpu_index': 0, 'status': 'fail', 'info': 'error'},
            {'test': 'targeted_power', 'gpu_index': 1, 'status': 'warn', 'info': 'warn'},
        ])
        res_fail = judge(report_fail, expected)
        self.assertEqual(res_fail['verdict'], 'fail')
        self.assertIn('DIAG_FAIL', res_fail['reasons'])
        self.assertIn('DIAG_WARN', res_fail['reasons'])
        self.assertEqual(res_fail['gpus'][0]['verdict'], 'fail')
        self.assertEqual(res_fail['gpus'][1]['verdict'], 'warn')


class BurninVerdictReviewFixes(unittest.TestCase):
    """T17 review: Xid attribution without PCI function, pre-existing Xid, identity mismatch, MIG."""

    def gpu_reasons(self, res, index):
        return next(g for g in res['gpus'] if g['index'] == index)['reasons']

    def test_new_xid_without_pci_function_is_attributed_to_one_gpu(self):
        report = make_report()
        report['xid']['after'] = [{'gpu_pci': '0000:3d:00', 'xid': 79, 'line': 'NVRM: Xid (PCI:0000:3d:00): 79'}]
        res = judge(report, expected_from_gpus(report['gpus']))
        self.assertEqual(res['verdict'], 'fail')
        self.assertIn('NEW_XID', self.gpu_reasons(res, 1))
        self.assertNotIn('NEW_XID', self.gpu_reasons(res, 0))

    def test_xid_present_before_diag_is_pre_existing_not_new(self):
        report = make_report()
        line = {'gpu_pci': '0000:1b:00', 'xid': 48, 'line': 'NVRM: Xid (PCI:0000:1b:00): 48'}
        report['xid'] = {'baseline': [line], 'after': [dict(line)]}
        res = judge(report, expected_from_gpus(report['gpus']))
        self.assertEqual(res['verdict'], 'fail')
        self.assertIn('PRE_EXISTING_XID', res['reasons'])
        self.assertNotIn('NEW_XID', res['reasons'])
        self.assertIn('PRE_EXISTING_XID', self.gpu_reasons(res, 0))

    def test_model_or_vbios_change_is_identity_not_count_mismatch(self):
        report = make_report()
        expected = expected_from_gpus(report['gpus'])
        expected[0]['name'] = 'NVIDIA GeForce RTX 5090'
        res = judge(report, expected)
        self.assertEqual(res['verdict'], 'fail')
        self.assertIn('GPU_IDENTITY_MISMATCH', self.gpu_reasons(res, 0))
        self.assertNotIn('GPU_COUNT_MISMATCH', res['reasons'] + self.gpu_reasons(res, 0))

    def test_mig_enabled_in_completed_report_fails(self):
        report = make_report()
        report['gpus'][1]['mig_mode'] = 'enabled'
        res = judge(report, expected_from_gpus(report['gpus']))
        self.assertEqual(res['verdict'], 'fail')
        self.assertIn('MIG_ENABLED', self.gpu_reasons(res, 1))


    def test_driverless_inventory_matches_same_card_by_bus_name(self):
        # Real aidchela01 case: IPA has no NVIDIA driver, so no serial; name comes from pci.ids.
        gpu = make_gpu(0, '00000000:A8:00.0', 'SYN-SN-0')
        report = make_report(gpus=[gpu], diag_results=[{'test': 'deployment', 'gpu_index': 0, 'status': 'pass', 'info': ''}])
        expected = [{'pci_bus_id': '0000:a8:00.0', 'serial': None, 'name': 'GB202GL [RTX PRO 6000 Blackwell Server Edition]'}]
        res = judge(report, expected)
        self.assertEqual(res['verdict'], 'pass', res)
        self.assertEqual(res['gpus'][0]['reasons'], [])
        expected[0]['name'] = 'GB100 [B200]'
        self.assertIn('GPU_IDENTITY_MISMATCH', judge(report, expected)['gpus'][0]['reasons'])
        expected[0]['name'] = 'NVIDIA RTX PRO 6000 Blackwell Server Edition'
        expected[0]['serial'] = 'OTHER-SN'
        self.assertIn('GPU_SERIAL_MISMATCH', judge(report, expected)['gpus'][0]['reasons'])
    def test_aer_increase_is_display_only_and_never_changes_the_verdict(self):
        gpus = [make_gpu()]
        gpus[0]['baseline']['aer'] = {'correctable': 10, 'nonfatal': 0, 'fatal': 0, 'upstream_correctable': 1}
        gpus[0]['after']['aer'] = {'correctable': 3703, 'nonfatal': 2, 'fatal': 0, 'upstream_correctable': 5}
        result = judge(make_report(gpus=gpus), expected_from_gpus(gpus))
        self.assertEqual(result['verdict'], 'pass')
        self.assertEqual(result['gpus'][0]['verdict'], 'pass')
        self.assertEqual(result['gpus'][0]['aer'],
                         {'correctable': 3693, 'nonfatal': 2, 'fatal': 0, 'upstream_correctable': 4})

    def test_reports_without_aer_keep_the_previous_gpu_shape(self):
        gpus = [make_gpu()]
        self.assertNotIn('aer', judge(make_report(gpus=gpus), expected_from_gpus(gpus))['gpus'][0])


if __name__ == '__main__':
    unittest.main()
