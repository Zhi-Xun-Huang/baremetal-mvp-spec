"""Synthetic unit tests for aidc_inventory.erase (W-07 erase slice).

No real hardware, tools or host state are read: every probe goes through
an injected synthetic runner returning fixed fixtures. Read-only host
stdlib parsing only. Run: python -m unittest tests.test_erase -v
"""

import json
import unittest

from aidc_inventory.erase import (
    METHODS,
    parse_ata_identify,
    parse_nvme_identify,
    probe_disk,
)


def _fixture_runner(responses):
    """Synthetic runner: argv prefix -> {ok, stdout, returncode, error}."""
    def runner(argv):
        key = tuple(argv)
        if key in responses:
            return responses[key]
        for prefix, response in responses.items():
            if list(argv[:len(prefix)]) == list(prefix):
                return response
        return {'ok': False, 'stdout': '', 'returncode': None,
                'error': 'unexpected_argv:{}'.format(argv)}
    return runner


# --- synthetic hdparm -I fixtures (no real device data) ---------------------

ATA_FULL = """\
ATA device, with non-rotary media, Model: SYNTH-SSD-100
Serial Number:     SYNTHSERIAL0001
Firmware Revision: 1.0
Transport:         Serial, ATA8-AST, SATA 3.0, SATA 3.1
Standards:
...
Commands/features:
  Supported\tEnabled
  \t* \tSMART feature set
  \t* \tGeneral Purpose Logging feature set
  \t* \tSANITIZE feature set
  \t  \tBLOCK ERASE command
  \t* \tCRYPTO SCRAMBLE command
  \t  \tOVERWRITE EXT command
Security:
  Master password revision code = 0x0080
  supported
  not enabled
  not locked
  not frozen
"""

ATA_SECURITY_UNSUPPORTED = """\
Security:
  supported
  enabled
  not locked
  frozen
"""

ATA_SECURITY_NOT_SUPPORTED = """\
Security:
  not supported
"""

ATA_SECURITY_PARTIAL = """\
Security:
  supported
  frozen
"""

ATA_NO_SECURITY = """\
ATA device, Model: SYNTH-NONE
Commands/features:
  \t* \tSMART feature set
  \t* \tSANITIZE feature set
  \t* \tBLOCK ERASE command
"""

ATA_SANITIZE_BLOCK_ONLY = """\
Commands/features:
  \t* \tSANITIZE feature set
  \t* \tBLOCK ERASE command
Security:
  supported
  not enabled
  not locked
  not frozen
"""

ATA_SANITIZE_NOT = """\
Commands/features:
  \t  \tSANITIZE feature set not supported
Security:
  supported
  not enabled
  not locked
  not frozen
"""

ATA_SANITIZE_UNSTARRED = """\
Commands/features:
  \t  \tSANITIZE feature set
  \t  \tBLOCK ERASE command
  \t* \tCRYPTO SCRAMBLE command
  \t  \tOVERWRITE EXT command
Security:
  supported
  not enabled
  not locked
  not frozen
"""

ATA_FROZEN = """\
Security:
  supported
  not enabled
  not locked
  * frozen
"""

ATA_MALFORMED_SECURITY = """\
Security:
  supported
  not enabled
  locked maybe?
  not frozen
"""


# --- synthetic nvme id-ctrl JSON fixtures -----------------------------------

def _nvme_ctrl(oacs=None, fna=None, sanicap=None, nn=None, ver=None,
               extra=None, drop=()):
    """Build a synthetic nvme id-ctrl dict (stdlib int or hex-string fields)."""
    data = {}
    if oacs is not None:
        data['oacs'] = oacs
    if fna is not None:
        data['fna'] = fna
    if sanicap is not None:
        data['sanicap'] = sanicap
    if nn is not None:
        data['nn'] = nn
    if ver is not None:
        data['ver'] = ver
    if extra:
        data.update(extra)
    for key in drop:
        data.pop(key, None)
    return data


def nvme_json(**kwargs):
    return json.dumps(_nvme_ctrl(**kwargs))


class ParseAtaIdentifyTests(unittest.TestCase):
    """hdparm -I text parsing: tri-state Security block semantics."""

    def test_full_supported_drive(self):
        parsed = parse_ata_identify(ATA_FULL)
        self.assertEqual(parsed['security'], {
            'supported': True, 'enabled': False,
            'locked': False, 'frozen': False})
        self.assertTrue(parsed['block_present'])
        self.assertEqual(parsed['master_password_revision'], '0x0080')
        self.assertEqual(parsed['sanitize']['state'], 'supported')
        self.assertEqual(parsed['sanitize']['block_erase'], 'unknown')
        self.assertEqual(parsed['sanitize']['crypto_scatter'], 'supported')
        self.assertEqual(parsed['sanitize']['overwrite'], 'unknown')

    def test_explicit_not_supported(self):
        parsed = parse_ata_identify(ATA_SECURITY_NOT_SUPPORTED)
        self.assertIs(parsed['security']['supported'], False)
        # 'not supported' only speaks to support, not to state fields.
        self.assertIsNone(parsed['security']['enabled'])
        self.assertIsNone(parsed['security']['locked'])
        self.assertIsNone(parsed['security']['frozen'])

    def test_enabled_locked_frozen(self):
        parsed = parse_ata_identify(ATA_SECURITY_UNSUPPORTED)
        self.assertIs(parsed['security']['supported'], True)
        self.assertIs(parsed['security']['enabled'], True)
        self.assertIs(parsed['security']['locked'], False)
        self.assertIs(parsed['security']['frozen'], True)

    def test_partial_block_unknowns(self):
        parsed = parse_ata_identify(ATA_SECURITY_PARTIAL)
        self.assertIs(parsed['security']['supported'], True)
        self.assertIsNone(parsed['security']['enabled'])
        self.assertIsNone(parsed['security']['locked'])
        self.assertIs(parsed['security']['frozen'], True)

    def test_missing_security_block(self):
        parsed = parse_ata_identify(ATA_NO_SECURITY)
        self.assertFalse(parsed['block_present'])
        self.assertEqual(parsed['security'], {
            'supported': None, 'enabled': None,
            'locked': None, 'frozen': None})

    def test_empty_and_non_string_input(self):
        for text in ('', None, 12345, b'bytes'):
            parsed = parse_ata_identify(text)
            self.assertEqual(parsed['security'], {
                'supported': None, 'enabled': None,
                'locked': None, 'frozen': None})
            self.assertFalse(parsed['block_present'])

    def test_starred_frozen_line(self):
        parsed = parse_ata_identify(ATA_FROZEN)
        self.assertIs(parsed['security']['frozen'], True)

    def test_malformed_locked_line_is_unknown(self):
        parsed = parse_ata_identify(ATA_MALFORMED_SECURITY)
        self.assertIs(parsed['security']['locked'], None)

    def test_sanitize_block_only(self):
        parsed = parse_ata_identify(ATA_SANITIZE_BLOCK_ONLY)
        self.assertEqual(parsed['sanitize']['state'], 'supported')
        self.assertEqual(parsed['sanitize']['block_erase'], 'supported')
        self.assertIsNone(parsed['sanitize']['crypto_scatter'])
        self.assertIsNone(parsed['sanitize']['overwrite'])

    def test_sanitize_unstarred_state_unknown_but_modes_scanned(self):
        parsed = parse_ata_identify(ATA_SANITIZE_UNSTARRED)
        self.assertEqual(parsed['sanitize']['state'], 'unknown')
        # Unstarred sub-command lines are ambiguous -> unknown, not None.
        self.assertEqual(parsed['sanitize']['block_erase'], 'unknown')
        self.assertEqual(parsed['sanitize']['crypto_scatter'], 'supported')
        self.assertEqual(parsed['sanitize']['overwrite'], 'unknown')

    def test_sanitize_scanned_even_without_security_block(self):
        parsed = parse_ata_identify(ATA_NO_SECURITY)
        self.assertEqual(parsed['sanitize']['state'], 'supported')
        self.assertEqual(parsed['sanitize']['block_erase'], 'supported')
        self.assertFalse(parsed['block_present'])

    def test_sanitize_absent_is_unknown_not_unsupported(self):
        parsed = parse_ata_identify(ATA_SECURITY_NOT_SUPPORTED)
        self.assertEqual(parsed['sanitize']['state'], 'unknown')
        self.assertIsNone(parsed['sanitize']['block_erase'])


class ParseNvmeIdentifyTests(unittest.TestCase):
    """nvme id-ctrl JSON parsing: OACS bit1 / FNA bit2 / SANICAP bits 0-2."""

    def test_all_supported(self):
        parsed = parse_nvme_identify(_nvme_ctrl(oacs=0x2, fna=0x4, sanicap=0x7))
        self.assertEqual(parsed['format_supported'], 'supported')
        self.assertEqual(parsed['crypto_format_supported'], 'supported')
        self.assertEqual(parsed['sanitize_crypto'], 'supported')
        self.assertEqual(parsed['sanitize_block'], 'supported')
        self.assertEqual(parsed['sanitize_overwrite'], 'supported')

    def test_oacs_bit1_clear_format_unsupported(self):
        parsed = parse_nvme_identify(_nvme_ctrl(oacs=0x0))
        self.assertEqual(parsed['format_supported'], 'unsupported')
        # Guard: no format support => crypto format stays unknown.
        self.assertIsNone(parsed['crypto_format_supported'])

    def test_fna_bit2_set_crypto_format_supported(self):
        parsed = parse_nvme_identify(_nvme_ctrl(oacs=2, fna=4, sanicap=0))
        self.assertEqual(parsed['crypto_format_supported'], 'supported')

    def test_fna_bit2_clear_crypto_format_unsupported(self):
        parsed = parse_nvme_identify(_nvme_ctrl(oacs=2, fna=0, sanicap=0))
        self.assertEqual(parsed['crypto_format_supported'], 'unsupported')

    def test_missing_fields_unknown(self):
        parsed = parse_nvme_identify({})
        self.assertIsNone(parsed['format_supported'])
        self.assertIsNone(parsed['crypto_format_supported'])
        self.assertIsNone(parsed['sanitize_crypto'])
        self.assertIsNone(parsed['sanitize_block'])
        self.assertIsNone(parsed['sanitize_overwrite'])

    def test_bool_is_never_int(self):
        parsed = parse_nvme_identify(
            _nvme_ctrl(oacs=True, fna=False, sanicap=True))
        self.assertIsNone(parsed['format_supported'])
        self.assertIsNone(parsed['sanitize_crypto'])

    def test_hex_string_fields_accepted(self):
        parsed = parse_nvme_identify(
            _nvme_ctrl(oacs='0x2', fna='0x04', sanicap='0x07', nn='0x11'))
        self.assertEqual(parsed['format_supported'], 'supported')
        self.assertEqual(parsed['crypto_format_supported'], 'supported')
        self.assertEqual(parsed['sanitize_overwrite'], 'supported')
        self.assertEqual(parsed['namespace_count'], 0x11)

    def test_decimal_string_fields_accepted(self):
        parsed = parse_nvme_identify(
            _nvme_ctrl(oacs='2', fna='4', sanicap='7', nn='16'))
        self.assertEqual(parsed['format_supported'], 'supported')
        self.assertEqual(parsed['crypto_format_supported'], 'supported')
        self.assertEqual(parsed['namespace_count'], 16)

    def test_malformed_string_fields_unknown(self):
        parsed = parse_nvme_identify(
            _nvme_ctrl(oacs='two', fna='4.0', sanicap='0xzz', nn='1e3'))
        self.assertIsNone(parsed['format_supported'])
        self.assertIsNone(parsed['sanitize_crypto'])
        self.assertIsNone(parsed['namespace_count'])

    def test_malformed_container_fields_unknown(self):
        parsed = parse_nvme_identify(
            _nvme_ctrl(oacs=[2], fna={'v': 0}, sanicap='7 '))
        self.assertIsNone(parsed['format_supported'])
        self.assertIsNone(parsed['crypto_format_supported'])
        # whitespace-padded decimal is tolerated
        self.assertEqual(parsed['sanitize_block'], 'supported')
        self.assertEqual(parsed['sanitize_overwrite'], 'supported')

    def test_negative_rejected(self):
        parsed = parse_nvme_identify(
            _nvme_ctrl(oacs=-1, fna=-4, sanicap=-7))
        self.assertIsNone(parsed['format_supported'])
        self.assertIsNone(parsed['crypto_format_supported'])
        self.assertIsNone(parsed['sanitize_overwrite'])

    def test_non_dict_input(self):
        for data in (None, [], 'oacs=2', 42):
            parsed = parse_nvme_identify(data)
            self.assertIsNone(parsed['format_supported'])

    def test_float_not_accepted(self):
        parsed = parse_nvme_identify(
            _nvme_ctrl(oacs=2.0, fna=0.0, sanicap=7.0))
        self.assertIsNone(parsed['format_supported'])
        self.assertIsNone(parsed['sanitize_crypto'])


class ProbeDiskAtaTests(unittest.TestCase):
    """probe_disk against synthetic hdparm runner (injected, read-only)."""

    def test_ata_supported_unfrozen(self):
        seen = []
        def runner(argv):
            seen.append(list(argv))
            return {'ok': True, 'stdout': ATA_FULL,
                    'returncode': 0, 'error': None}
        result = probe_disk(
            {'path': '/dev/sda', 'transport': 'sata'}, runner)
        self.assertEqual(result['status'], 'complete')
        self.assertEqual(result['transport'], 'sata')
        self.assertEqual(result['methods']['ata_security_erase'], 'supported')
        self.assertEqual(result['methods']['ata_sanitize_block_erase'], 'unknown')
        self.assertEqual(result['methods']['ata_sanitize_crypto_erase'], 'supported')
        self.assertEqual(result['security'], {
            'supported': True, 'enabled': False,
            'locked': False, 'frozen': False})
        self.assertEqual(result['errors'], [])
        self.assertEqual(seen, [['hdparm', '-I', '/dev/sda']])
        self.assertFalse(result['erase_executed'])
        self.assertFalse(result['qualified'])
        self.assertIn('ata_identify', result['evidence'])

    def test_ata_security_not_supported(self):
        runner = _fixture_runner({('hdparm', '-I', '/dev/sdb'):
                                  {'ok': True, 'stdout': ATA_SECURITY_NOT_SUPPORTED,
                                   'returncode': 0, 'error': None}})
        result = probe_disk({'path': '/dev/sdb', 'transport': 'ata'}, runner)
        self.assertEqual(result['methods']['ata_security_erase'], 'unsupported')
        # No sanitize evidence in fixture -> stays unknown, not unsupported.
        self.assertEqual(result['methods']['ata_sanitize_block_erase'], 'unknown')
        self.assertEqual(result['methods']['ata_sanitize_crypto_erase'], 'unknown')

    def test_ata_sanitize_block_erase_evidence(self):
        runner = _fixture_runner({('hdparm', '-I', '/dev/sdc'):
                                  {'ok': True, 'stdout': ATA_SANITIZE_BLOCK_ONLY,
                                   'returncode': 0, 'error': None}})
        result = probe_disk({'path': '/dev/sdc', 'transport': 'ata'}, runner)
        self.assertEqual(result['methods']['ata_security_erase'], 'supported')
        self.assertEqual(result['methods']['ata_sanitize_block_erase'], 'supported')
        self.assertEqual(result['methods']['ata_sanitize_crypto_erase'], 'unknown')

    def test_ata_sanitize_not_listed_unsupported(self):
        runner = _fixture_runner({('hdparm', '-I', '/dev/sdd'):
                                  {'ok': True, 'stdout': ATA_SANITIZE_NOT,
                                   'returncode': 0, 'error': None}})
        result = probe_disk({'path': '/dev/sdd', 'transport': 'ata'}, runner)
        self.assertEqual(result['methods']['ata_sanitize_block_erase'], 'unsupported')
        self.assertEqual(result['methods']['ata_sanitize_crypto_erase'], 'unsupported')

    def test_ata_frozen_warns_not_downgrades(self):
        runner = _fixture_runner({('hdparm', '-I', '/dev/sde'):
                                  {'ok': True, 'stdout': ATA_FROZEN,
                                   'returncode': 0, 'error': None}})
        result = probe_disk({'path': '/dev/sde', 'transport': 'ata'}, runner)
        self.assertEqual(result['methods']['ata_security_erase'], 'supported')
        self.assertIs(result['security']['frozen'], True)
        self.assertTrue(any('frozen' in w for w in result['warnings']))

    def test_hdparm_tool_missing_all_unknown(self):
        runner = _fixture_runner({('hdparm', '-I', '/dev/sdf'):
                                  {'ok': False, 'stdout': '',
                                   'returncode': None,
                                   'error': 'tool_missing:hdparm'}})
        result = probe_disk({'path': '/dev/sdf', 'transport': 'ata'}, runner)
        self.assertEqual(result['status'], 'unavailable')
        for method in ('ata_security_erase', 'ata_sanitize_block_erase',
                       'ata_sanitize_crypto_erase'):
            self.assertEqual(result['methods'][method], 'unknown')
        self.assertEqual(result['errors'][0]['reason'], 'tool_missing:hdparm')

    def test_hdparm_failure_is_unavailable_not_unsupported(self):
        runner = _fixture_runner({('hdparm', '-I', '/dev/sda'):
                                  {'ok': False, 'stdout': '',
                                   'returncode': 1, 'error': 'exit_1'}})
        result = probe_disk({'path': '/dev/sda', 'transport': 'ata'}, runner)
        self.assertEqual(result['status'], 'unavailable')
        self.assertEqual(result['methods']['ata_security_erase'], 'unknown')

    def test_hdparm_garbage_output_no_security_block(self):
        runner = _fixture_runner({('hdparm', '-I', '/dev/sda'):
                                  {'ok': True, 'stdout': 'not hdparm output\n',
                                   'returncode': 0, 'error': None}})
        result = probe_disk({'path': '/dev/sda', 'transport': 'ata'}, runner)
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['methods']['ata_security_erase'], 'unknown')
        self.assertTrue(any('security_block_absent' in e['reason']
                            for e in result['errors']))


class ProbeDiskNvmeTests(unittest.TestCase):
    """probe_disk against synthetic nvme runner (injected, read-only)."""

    def test_nvme_all_methods(self):
        runner = _fixture_runner({('nvme', 'id-ctrl', '/dev/nvme0', '-o', 'json'):
                                  {'ok': True, 'stdout': nvme_json(
                                      oacs=0x2, fna=0x4, sanicap=0x7, nn=1),
                                   'returncode': 0, 'error': None}})
        result = probe_disk(
            {'path': '/dev/nvme0n1', 'transport': 'nvme'}, runner)
        self.assertEqual(result['status'], 'complete')
        self.assertEqual(result['methods']['nvme_format_user_data_erase'], 'supported')
        self.assertEqual(result['methods']['nvme_format_crypto_erase'], 'supported')
        self.assertEqual(result['methods']['nvme_sanitize_block_erase'], 'supported')
        self.assertEqual(result['methods']['nvme_sanitize_crypto_erase'], 'supported')
        self.assertEqual(result['methods']['nvme_sanitize_overwrite'], 'supported')
        self.assertEqual(result['warnings'], ['scope_controller_wide'])

    def test_nvme_crypto_format_guarded_by_format_support(self):
        # OACS bit1 clear but FNA bit2 would claim crypto: guard keeps unknown.
        runner = _fixture_runner({('nvme', 'id-ctrl', '/dev/nvme1', '-o', 'json'):
                                  {'ok': True, 'stdout': nvme_json(
                                      oacs=0x0, fna=0x0, sanicap=0x0, nn=1),
                                   'returncode': 0, 'error': None}})
        result = probe_disk(
            {'path': '/dev/nvme1n1', 'transport': 'nvme'}, runner)
        self.assertEqual(result['methods']['nvme_format_user_data_erase'], 'unsupported')
        self.assertEqual(result['methods']['nvme_format_crypto_erase'], 'unknown')

    def test_nvme_multi_namespace_warning(self):
        runner = _fixture_runner({('nvme', 'id-ctrl', '/dev/nvme2', '-o', 'json'):
                                  {'ok': True, 'stdout': nvme_json(
                                      oacs=0x2, fna=0x4, sanicap=0x7, nn=4),
                                   'returncode': 0, 'error': None}})
        result = probe_disk(
            {'path': '/dev/nvme2n1', 'transport': 'nvme'}, runner)
        self.assertTrue(any('multiple_namespaces' in w for w in result['warnings']))
        self.assertTrue(any('scope_controller_wide' in w for w in result['warnings']))

    def test_nvme_invalid_json_is_unavailable(self):
        runner = _fixture_runner({('nvme', 'id-ctrl', '/dev/nvme0', '-o', 'json'):
                                  {'ok': True, 'stdout': '{oops',
                                   'returncode': 0, 'error': None}})
        result = probe_disk(
            {'path': '/dev/nvme0n1', 'transport': 'nvme'}, runner)
        self.assertEqual(result['status'], 'unavailable')
        self.assertEqual(result['methods']['nvme_format_user_data_erase'], 'unknown')
        self.assertTrue(any('invalid_json' in e['reason'] for e in result['errors']))

    def test_nvme_id_ctrl_missing_fields_partial(self):
        runner = _fixture_runner({('nvme', 'id-ctrl', '/dev/nvme0', '-o', 'json'):
                                  {'ok': True, 'stdout': nvme_json(nn=1),
                                   'returncode': 0, 'error': None}})
        result = probe_disk(
            {'path': '/dev/nvme0n1', 'transport': 'nvme'}, runner)
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['methods']['nvme_format_user_data_erase'], 'unknown')
        self.assertEqual(result['methods']['nvme_sanitize_overwrite'], 'unknown')

    def test_nvme_tool_missing(self):
        runner = _fixture_runner({('nvme', 'id-ctrl', '/dev/nvme0', '-o', 'json'):
                                  {'ok': False, 'stdout': '',
                                   'returncode': None,
                                   'error': 'tool_missing:nvme'}})
        result = probe_disk(
            {'path': '/dev/nvme0n1', 'transport': 'nvme'}, runner)
        self.assertEqual(result['status'], 'unavailable')
        for method in ('nvme_format_user_data_erase', 'nvme_format_crypto_erase',
                       'nvme_sanitize_block_erase', 'nvme_sanitize_crypto_erase',
                       'nvme_sanitize_overwrite'):
            self.assertEqual(result['methods'][method], 'unknown')
        self.assertEqual(result['errors'][0]['reason'], 'tool_missing:nvme')


class ProbeDiskNegativeTests(unittest.TestCase):
    """Unknown transports, bad disks, injection-path failures."""

    def test_sas_transport_unknown_not_unsupported(self):
        runner = _fixture_runner({})
        result = probe_disk(
            {'path': '/dev/sdz', 'transport': 'sas'}, runner)
        self.assertEqual(result['status'], 'unavailable')
        self.assertEqual(result['transport'], 'sas')
        for value in result['methods'].values():
            self.assertEqual(value, 'unknown')
        self.assertTrue(any('transport_unsupported_for_probe' in e['reason']
                            for e in result['errors']))

    def test_usb_transport_unknown(self):
        result = probe_disk(
            {'path': '/dev/sdb', 'transport': 'usb'}, _fixture_runner({}))
        self.assertEqual(result['status'], 'unavailable')
        for value in result['methods'].values():
            self.assertEqual(value, 'unknown')

    def test_unknown_transport_string(self):
        result = probe_disk(
            {'path': '/dev/sdb', 'transport': 'fc'}, _fixture_runner({}))
        self.assertEqual(result['transport'], 'fc')
        self.assertEqual(result['status'], 'unavailable')
        for value in result['methods'].values():
            self.assertEqual(value, 'unknown')

    def test_missing_transport_defaults_unknown(self):
        result = probe_disk({'path': '/dev/sda'}, _fixture_runner({}))
        self.assertEqual(result['transport'], 'unknown')

    def test_unrecognized_device_path_never_probed(self):
        seen = []
        def runner(argv):
            seen.append(list(argv))
            return {'ok': True, 'stdout': ATA_FULL,
                    'returncode': 0, 'error': None}
        cases = [
            ('/dev/disk/by-id/scsi-XYZ', 'unrecognized_device_path'),
            ('/dev/mmcblk0', 'unrecognized_device_path'),
            ('/dev/nvme0', 'unrecognized_device_path'),
            ('../../etc/passwd', 'unrecognized_device_path'),
            ('/dev/sda1', 'unrecognized_device_path'),
            ('/dev/loop0', 'unrecognized_device_path'),
            ('', 'invalid_device_path'),
            (None, 'missing_device_path'),
        ]
        for path, expected_reason in cases:
            result = probe_disk({'path': path, 'transport': 'ata'}, runner)
            self.assertEqual(result['status'], 'unavailable', path)
            self.assertEqual(result['evidence'], {}, path)
            self.assertEqual(result['errors'][0]['reason'],
                             expected_reason, path)
        self.assertEqual(seen, [])

    def test_non_dict_disk(self):
        for disk in (None, '/dev/sda', 7):
            result = probe_disk(disk, _fixture_runner({}))
            self.assertEqual(result['status'], 'unavailable')
            for value in result['methods'].values():
                self.assertEqual(value, 'unknown')

    def test_runner_crash_becomes_error(self):
        def runner(argv):
            raise RuntimeError('boom')
        result = probe_disk(
            {'path': '/dev/sda', 'transport': 'ata'}, runner)
        self.assertEqual(result['status'], 'unavailable')
        self.assertTrue(result['errors'][0]['reason'].startswith('runner_error:'))
        for value in result['methods'].values():
            self.assertEqual(value, 'unknown')

    def test_runner_bad_result_shape(self):
        result = probe_disk(
            {'path': '/dev/sda', 'transport': 'ata'}, lambda argv: 'ok')
        self.assertEqual(result['status'], 'unavailable')
        self.assertTrue(result['errors'][0]['reason'].startswith('runner_error:'))

    def test_runner_oversized_output_rejected(self):
        runner = _fixture_runner({('hdparm', '-I', '/dev/sda'):
                                  {'ok': True, 'stdout': 'x' * (65 * 1024),
                                   'returncode': 0, 'error': None}})
        result = probe_disk({'path': '/dev/sda', 'transport': 'ata'}, runner)
        self.assertEqual(result['status'], 'unavailable')
        self.assertTrue(any('output_too_large' in e['reason']
                            for e in result['errors']))

    def test_runner_empty_stdout_rejected(self):
        runner = _fixture_runner({('hdparm', '-I', '/dev/sda'):
                                  {'ok': True, 'stdout': '',
                                   'returncode': 0, 'error': None}})
        result = probe_disk({'path': '/dev/sda', 'transport': 'ata'}, runner)
        self.assertEqual(result['status'], 'unavailable')
        self.assertTrue(any('empty_output' in e['reason']
                            for e in result['errors']))


class ProbeDiskArbitraryCountTests(unittest.TestCase):
    """Per-disk API: N disks probed independently, no six-disk policy."""

    def test_twelve_disks_each_probed(self):
        disks = []
        for index in range(12):
            if index % 2 == 0:
                disks.append({'path': '/dev/sd{}'.format('abcdefghijk'[index]),
                              'transport': 'sata'})
            else:
                disks.append({'path': '/dev/nvme{}n1'.format(index),
                              'transport': 'nvme'})
        def runner(argv):
            if argv[0] == 'hdparm':
                return {'ok': True, 'stdout': ATA_FULL,
                        'returncode': 0, 'error': None}
            return {'ok': True, 'stdout': nvme_json(oacs=0x2, fna=0x4,
                                                    sanicap=0x7, nn=1),
                    'returncode': 0, 'error': None}
        results = [probe_disk(disk, runner) for disk in disks]
        self.assertEqual(len(results), 12)
        self.assertEqual(sum(1 for r in results if r['status'] == 'complete'), 12)
        sd_results = [r for r in results if r['transport'] == 'sata']
        nvme_results = [r for r in results if r['transport'] == 'nvme']
        self.assertEqual(len(sd_results), 6)
        self.assertEqual(len(nvme_results), 6)
        for result in sd_results:
            self.assertEqual(result['methods']['ata_security_erase'], 'supported')
        for result in nvme_results:
            self.assertEqual(result['methods']['nvme_sanitize_overwrite'], 'supported')


class ContractInvariantsTests(unittest.TestCase):
    """Structural contract invariants independent of fixtures."""

    def test_method_set_matches_contract(self):
        self.assertEqual(set(METHODS), {
            'ata_security_erase', 'ata_sanitize_block_erase',
            'ata_sanitize_crypto_erase', 'nvme_format_user_data_erase',
            'nvme_format_crypto_erase', 'nvme_sanitize_block_erase',
            'nvme_sanitize_crypto_erase', 'nvme_sanitize_overwrite'})

    def test_every_result_has_full_method_and_security_maps(self):
        runner = _fixture_runner({})
        for disk in ({'path': '/dev/sda', 'transport': 'ata'},
                     {'path': '/dev/nvme0n1', 'transport': 'nvme'},
                     {'path': '/dev/sdb', 'transport': 'usb'}):
            result = probe_disk(disk, runner)
            self.assertEqual(set(result['methods']), set(METHODS))
            self.assertEqual(set(result['security']),
                             {'supported', 'enabled', 'locked', 'frozen'})
            for value in result['methods'].values():
                self.assertIn(value, ('supported', 'unsupported', 'unknown'))
            for value in result['security'].values():
                self.assertIn(value, (True, False, None))
            self.assertIn(result['status'],
                          ('complete', 'partial', 'unavailable'))
            self.assertFalse(result['erase_executed'])
            self.assertFalse(result['qualified'])
            self.assertIsInstance(result['warnings'], list)
            self.assertIsInstance(result['errors'], list)
            self.assertIsInstance(result['evidence'], dict)

    def test_evidence_is_bounded_parsed_not_raw(self):
        runner = _fixture_runner({('hdparm', '-I', '/dev/sda'):
                                  {'ok': True, 'stdout': ATA_FULL,
                                   'returncode': 0, 'error': None}})
        result = probe_disk({'path': '/dev/sda', 'transport': 'ata'}, runner)
        raw_stdout = ATA_FULL
        serial = 'SYNTHSERIAL0001'
        self.assertIn('ata_identify', result['evidence'])
        evidence_text = json.dumps(result['evidence'])
        self.assertNotIn(serial, evidence_text)
        self.assertNotIn(raw_stdout, evidence_text)
        self.assertNotIn('Model:', evidence_text)

    def test_no_destructive_argv_ever_issued(self):
        banned = ('format', 'sanitize ', 'sanitize-', 'security-',
                  'blkdiscard', 'wipefs', 'dd', 'unlock', 'erase')
        issued = []
        def runner(argv):
            issued.append(list(argv))
            if argv[0] == 'hdparm':
                return {'ok': True, 'stdout': ATA_FULL,
                        'returncode': 0, 'error': None}
            return {'ok': True, 'stdout': nvme_json(oacs=0x2, fna=0x4,
                                                    sanicap=0x7, nn=1),
                    'returncode': 0, 'error': None}
        for disk in ({'path': '/dev/sda', 'transport': 'ata'},
                     {'path': '/dev/nvme0n1', 'transport': 'nvme'}):
            probe_disk(disk, runner)
        self.assertEqual(len(issued), 2)
        for argv in issued:
            argv_text = ' '.join(argv)
            for token in banned:
                self.assertNotIn(token, argv_text)
            self.assertIn(argv[0], ('hdparm', 'nvme'))

    def test_default_runner_none_device_never_invokes(self):
        # probe_disk with default runner: reject before any subprocess.
        result = probe_disk({'path': '/dev/disk/by-id/x'})
        self.assertEqual(result['status'], 'unavailable')
        self.assertEqual(result['evidence'], {})


if __name__ == '__main__':
    unittest.main()
