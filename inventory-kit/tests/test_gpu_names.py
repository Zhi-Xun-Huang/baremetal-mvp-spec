"""Synthetic GPU model-name tests; no commands or hardware are accessed."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from aidc_inventory import collector

BDF = '0000:81:00.0'
PCI = {'pci_bdf': BDF, 'vendor_id': '10de', 'device_id': '0001',
       'subsystem_vendor_id': '10de', 'subsystem_device_id': '0002',
       'pci_class': '030200', 'driver': None}
NAMES = ('Slot:\t0000:81:00.0\nClass:\t3D controller [0302]\n'
         'Vendor:\tSynthetic Vendor [10de]\n'
         'Device:\tSynthetic Chip [Synthetic GPU model] [0001]\n\n')


class GpuNames(unittest.TestCase):
    def section(self, names=NAMES, smi=None, driver=None, pci_error='tool_missing'):
        calls = []
        def runner(argv):
            calls.append(argv)
            stdout = smi if Path(argv[0]).name == 'nvidia-smi' else names
            return {'ok': stdout is not None, 'stdout': stdout or '',
                    'error': None if stdout is not None else ('tool_missing' if Path(argv[0]).name == 'nvidia-smi' else pci_error),
                    'returncode': 0 if stdout is not None else None}
        with patch.object(collector, '_iter_pci_display', return_value=([(BDF, Path('synthetic'), '030200')], [])), \
             patch.object(collector, '_pci_common', side_effect=lambda *a: ({**PCI,'driver':driver}, [])):
            section, status, errors = collector._gpu_section(Path('synthetic'), runner)
        return section, status, errors, calls

    def test_local_database_names_without_driver_or_nvidia_smi(self):
        section, status, errors, calls = self.section()
        gpu = section['devices'][0]
        self.assertEqual(gpu['model_name'], 'Synthetic Chip [Synthetic GPU model]')
        self.assertEqual(gpu['vendor_name'], 'Synthetic Vendor')
        self.assertEqual(gpu['model_name_source'], 'local-pci-ids')
        self.assertIsNone(gpu['nvidia'])
        self.assertEqual(gpu['vendor_id'], '10de')
        self.assertEqual(gpu['pci_bdf'], BDF)
        self.assertEqual(status, 'partial')
        self.assertIn('nvidia_smi_tool_missing', errors)
        self.assertIn(list(collector._LSPCI_ARGV), calls)

    def test_smi_model_takes_priority_and_avoids_optional_lspci_call(self):
        section, _, _, calls = self.section(smi='00000000:81:00.0, Synthetic Driver Model, GPU-SYN, SERIAL-SYN, 8192\n')
        gpu = section['devices'][0]
        self.assertEqual(gpu['model_name'], 'Synthetic Driver Model')
        self.assertEqual(gpu['model_name_source'], 'nvidia-smi')
        self.assertEqual(gpu['nvidia']['memory_total_mib'], 8192)
        self.assertEqual(len(calls), 1)

    def test_wrong_bus_vendor_or_device_cannot_enrich_a_different_gpu(self):
        for text in (NAMES.replace(BDF, '0000:82:00.0'),
                     NAMES.replace('[10de]', '[1002]'), NAMES.replace('[0001]', '[ffff]')):
            with self.subTest(text=text):
                section, _, _, _ = self.section(names=text)
                gpu = section['devices'][0]
                self.assertIsNone(gpu['model_name'])
                self.assertIsNone(gpu['vendor_name'])

    def test_missing_name_tool_does_not_invent_model_or_remove_gpu(self):
        section, status, _, _ = self.section(names=None)
        self.assertEqual(len(section['devices']), 1)
        self.assertIsNone(section['devices'][0]['model_name'])
        self.assertIsNone(section['devices'][0]['model_name_source'])
        self.assertEqual(status, 'partial')

    def test_bound_driver_without_name_is_partial_and_records_missing_tool(self):
        section,status,errors,_=self.section(names=None,driver='nvidia')
        self.assertEqual(status,'partial')
        self.assertEqual(section['devices'][0]['status'],'partial')
        self.assertIn('lspci_tool_missing',errors)
        self.assertIn(BDF+':model_name_unknown',errors)
        self.assertIsNone(section['devices'][0]['nvidia'])

    def test_lspci_failure_is_distinct_from_unknown_database_name(self):
        _,status,failed,_=self.section(names=None,driver='amdgpu',pci_error='timeout')
        self.assertEqual(status,'partial');self.assertIn('lspci_query_failed',failed)
        self.assertNotIn('lspci_tool_missing',failed)
        _,status,unknown,_=self.section(names=NAMES.replace('Synthetic Chip [Synthetic GPU model]','Device'),driver='nvidia')
        self.assertEqual(status,'partial');self.assertIn(BDF+':model_name_unknown',unknown)
        self.assertNotIn('lspci_query_failed',unknown);self.assertNotIn('lspci_tool_missing',unknown)

    def test_one_successful_smi_row_does_not_complete_a_different_unknown_gpu(self):
        second='0000:82:00.0'
        def runner(argv):
            text=(BDF+', Synthetic Driver GPU, GPU-SYN, SERIAL-SYN, 8192\n') if Path(argv[0]).name=='nvidia-smi' else ''
            return {'ok':True,'stdout':text,'error':None,'returncode':0}
        with patch.object(collector,'_iter_pci_display',return_value=([(b,Path('synthetic'),'030200') for b in (BDF,second)],[])), \
             patch.object(collector,'_pci_common',side_effect=lambda path,sys,bdf:({**PCI,'pci_bdf':bdf,'driver':'nvidia'},[])):
            section,status,errors=collector._gpu_section(Path('synthetic'),runner)
        self.assertEqual(status,'partial')
        self.assertEqual([d['status'] for d in section['devices']],['complete','partial'])
        self.assertIn(second+':nvidia_smi_row_missing',errors)
        self.assertIn(second+':model_name_unknown',errors)

    def test_smi_unknown_serial_uuid_and_memory_are_null_not_placeholder_strings(self):
        for token in ('N/A','[N/A]','unknown','[Not Supported]',''):
            with self.subTest(token=token):
                section,_,_,_=self.section(smi=BDF+', Synthetic Driver GPU, '+token+', '+token+', [N/A]\n')
                nvidia=section['devices'][0]['nvidia']
                self.assertIsNone(nvidia['serial']);self.assertIsNone(nvidia['uuid'])
                self.assertIsNone(nvidia['memory_total_mib'])
                self.assertEqual(nvidia['model_name'],'Synthetic Driver GPU')

    def test_quoted_csv_names_keep_commas_and_unknown_smi_name_falls_back_to_pci(self):
        section,_,_,_=self.section(smi=BDF+', "Synthetic Driver, GPU", GPU-SYN, SERIAL-SYN, 8192\n')
        self.assertEqual(section['devices'][0]['model_name'],'Synthetic Driver, GPU')
        section,_,_,_=self.section(smi=BDF+', [N/A], GPU-SYN, SERIAL-SYN, 8192\n')
        self.assertIsNone(section['devices'][0]['nvidia'])
        self.assertEqual(section['devices'][0]['model_name_source'],'local-pci-ids')

    def test_duplicate_and_malformed_records_do_not_provide_names(self):
        invalid = (NAMES + NAMES, NAMES.replace('Device:\t', 'Device:\tbad\x00'),
                   NAMES.replace('Device:\t', 'Vendor:\tOther [10de]\nDevice:\t'),
                   NAMES.replace('Synthetic Chip [Synthetic GPU model]', 'Device 0001'),
                   NAMES.replace('Synthetic Chip [Synthetic GPU model]', 'Device'),
                   NAMES.replace('Synthetic Chip [Synthetic GPU model]', 'Unknown device'),
                   NAMES.replace('Synthetic Vendor', 'Vendor'),
                   NAMES.replace('Synthetic Vendor', 'Unknown vendor'),
                   NAMES.replace(' [0001]', ''))
        for text in invalid:
            with self.subTest(text=text):
                self.assertEqual(collector._parse_pci_names(text), {})

    def test_fixed_readonly_allowlist_has_no_network_lookup_flags(self):
        self.assertIn(collector._LSPCI_ARGV, collector.DEFAULT_RUNNER_ALLOWLIST)
        self.assertIn(('/bin/lspci', '-D', '-vmm', '-nn'), collector.DEFAULT_RUNNER_ALLOWLIST)
        self.assertIn(('/usr/sbin/lspci', '-D', '-vmm', '-nn'), collector.DEFAULT_RUNNER_ALLOWLIST)
        self.assertIn(('/sbin/lspci', '-D', '-vmm', '-nn'), collector.DEFAULT_RUNNER_ALLOWLIST)
        for argv in (('/usr/bin/lspci', '-q'), ('/usr/bin/lspci', '-xxxx'),
                     ('/usr/bin/lspci', '-D', '-vmm', '-nn', '-s', BDF)):
            self.assertEqual(collector.default_runner(argv)['error'], 'argv_not_allowed')

    def test_fixed_sbin_fallback_is_selected_without_path_search_or_real_execution(self):
        from aidc_inventory import erase
        with patch.object(collector.os.path,'isfile',side_effect=lambda path:path=='/usr/sbin/lspci'), \
             patch.object(erase,'_execute_readonly',return_value={'ok':True,'stdout':'','error':None,'returncode':0}) as execute:
            result=collector.default_runner(collector._LSPCI_ARGV)
        self.assertTrue(result['ok'])
        self.assertEqual(execute.call_args.args[0],['/usr/sbin/lspci','-D','-vmm','-nn'])


if __name__ == '__main__':
    unittest.main()
