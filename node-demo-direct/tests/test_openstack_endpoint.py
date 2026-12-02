from copy import deepcopy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

import openstack_endpoint as endpoint
import os_credentials
import remote


class EndpointTests(unittest.TestCase):
    original = 'https://192.168.10.20:5000/identity/v3'
    host = '192.168.10.30'

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.config = Path(folder.name) / 'openstack.json'
        self.data = {
            'auth_url': self.original, 'verify': False, 'profileExtra': {'keep': [1, 2]},
            'daily': {'application_credential_id': 'synthetic-daily', 'application_credential_secret': 'SYNTHETIC-DAILY-SECRET'},
            'network': {'application_credential_id': 'synthetic-network', 'application_credential_secret': 'SYNTHETIC-NET-SECRET'},
            'onboard': {'username': 'synthetic-admin', 'password': 'SYNTHETIC-ADMIN-PASSWORD'},
        }
        self.write_config()
        self.tokens, self.reads, self.urls = [], [], []
        self.failed_kind = self.mismatch = self.api_failure = self.catalog_failure = None
        self.pool = {'start': '192.168.10.40', 'end': '192.168.10.100'}
        self.fixed_ips = []
        builder = patch.object(os_credentials, '_build_keystone_session', side_effect=self.session)
        builder.start()
        self.addCleanup(builder.stop)

    def write_config(self):
        self.config.write_text(json.dumps(self.data), encoding='utf-8')
        self.config.chmod(0o600)

    def session(self, kind, *, auth_url, verify, timeout, params):
        scope = 'network' if params.get('application_credential_id') == 'synthetic-network' else kind
        self.urls.append((scope, auth_url))
        host = urlsplit(auth_url).hostname

        def get_token():
            self.tokens.append(scope)
            if self.failed_kind == scope:
                raise RuntimeError('SYNTHETIC-PROVIDER-SECRET')
            return 'SYNTHETIC-KEYSTONE-TOKEN'

        def get_access(_):
            if self.catalog_failure:
                raise RuntimeError('SYNTHETIC-PROVIDER-SECRET')
            rows = []
            for service, port in zip(endpoint.SERVICES, (5000, 6385, 9696, 9292)):
                target = '192.168.10.99' if service == self.mismatch else host
                rows.append(dict(type=service, endpoints=[dict(interface='internal', url=f'https://{target}:{port}/')]))
            rows[0]['endpoints'].append(dict(interface='public', url='https://user:SYNTHETIC-URL-SECRET@invalid.local'))
            return SimpleNamespace(service_catalog=SimpleNamespace(catalog=rows))

        def get(url, *, params, redirect):
            self.assertEqual(redirect, 0)
            path = urlsplit(url).path
            self.reads.append((scope, path, params))
            if self.api_failure == path:
                raise RuntimeError('SYNTHETIC-PROVIDER-SECRET')
            return SimpleNamespace(json=lambda: {
                '/v1/nodes': {'nodes': []},
                '/v2.0/networks/net': {'network': {'id': 'net'}},
                '/v2.0/subnets': {'subnets': [{'network_id': 'net', 'ip_version': 4, 'allocation_pools': [self.pool]}]},
                '/v2.0/ports': {'ports': [{'fixed_ips': self.fixed_ips}]},
            }[path])

        return SimpleNamespace(get_token=get_token, get=get, auth=SimpleNamespace(get_access=get_access, auth_url=auth_url))

    def invoke(self, action, **request):
        return remote.run({'profile': {'network': 'net'}, 'action': 'openstack-endpoint-' + action,
                           '_credentialsConfig': str(self.config), **request},
                          api=None, engine=None, emit=lambda _: None)

    def apply(self, **fields):
        return self.invoke('apply', **{'host': self.host, 'expectedAuthUrl': self.original,
                                      'expiresAtMs': int(datetime.now(timezone.utc).timestamp() * 1000) + 120_000, **fields})['result']

    def assert_no_write(self, result, code):
        self.assertFalse(result['ok'], result)
        self.assertEqual(result['errors'][0]['code'], code)
        self.assertNotIn('SYNTHETIC-', json.dumps(result))
        self.assertEqual(json.loads(self.config.read_text(encoding='utf-8')), self.data)
        self.assertFalse(os_credentials.previous_endpoint_path(self.config).exists())

    def test_summary_and_catalog_expose_only_address_metadata(self):
        view = self.invoke('read')['view']
        self.assertEqual(view['authUrl'], self.original)
        self.assertEqual((view['scheme'], view['port'], view['path']), ('https', 5000, '/identity/v3'))
        self.assertEqual(view['kinds'], {kind: {'inherits': True, 'host': '192.168.10.20'} for kind in endpoint.KINDS})
        self.assertNotIn('SYNTHETIC-', json.dumps(view))
        self.assertEqual({entry['service'] for entry in view['catalog']}, set(endpoint.SERVICES))
        self.assertTrue(view['canEdit'])
        self.catalog_failure = True
        view = self.invoke('read')['view']
        self.assertEqual(view['catalog'], [])
        self.assertEqual(view['warnings'][0]['code'], 'ENDPOINT_CATALOG_UNREADABLE')
        self.assertNotIn('SYNTHETIC-', json.dumps(view))

    def test_explicit_section_auth_urls_require_manual_change(self):
        for host in ('192.168.10.20', '192.168.10.21'):
            with self.subTest(host=host):
                self.data['network']['auth_url'] = f'https://{host}:5000/v3'
                self.write_config()
                view = self.invoke('read')['view']
                self.assertFalse(view['canEdit'])
                self.assertEqual(view['kinds']['network'], {'inherits': False, 'host': host})
                self.assert_no_write(self.apply(), 'ENDPOINT_MANUAL_REQUIRED')

    def test_invalid_nonprivate_and_unchanged_input(self):
        for value, code in [
            ('https://keystone.internal', 'ENDPOINT_HOST_INVALID'), ('192.168.1.2:5000', 'ENDPOINT_HOST_INVALID'),
            ('127.0.0.1', 'ENDPOINT_HOST_NOT_PRIVATE'), ('169.254.1.2', 'ENDPOINT_HOST_NOT_PRIVATE'),
            ('224.0.0.1', 'ENDPOINT_HOST_NOT_PRIVATE'), ('192.168.10.20', 'ENDPOINT_UNCHANGED'),
        ]:
            with self.subTest(value=value):
                self.assert_no_write(self.invoke('preview', host=value)['result'], code)
        self.assertEqual(self.tokens, [])

    def test_internal_hostnames_require_private_dns_answers_before_auth(self):
        with patch.object(endpoint.socket, 'getaddrinfo', return_value=[(0, 0, 0, '', ('127.0.0.1', 0))]):
            self.assert_no_write(self.invoke('preview', host='keystone.internal')['result'], 'ENDPOINT_HOST_NOT_PRIVATE')
        self.assertEqual(self.tokens, [])
        with patch.object(endpoint.socket, 'getaddrinfo', return_value=[(0, 0, 0, '', ('10.0.0.2', 0))]):
            result = self.invoke('preview', host='Keystone.Internal')['result']
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['after']['authUrl'], 'https://keystone.internal:5000/identity/v3')
        self.assertFalse(os_credentials.previous_endpoint_path(self.config).exists())

    def test_failed_authentication_never_writes_or_returns_provider_detail(self):
        for kind in endpoint.KINDS:
            with self.subTest(kind=kind):
                self.failed_kind = kind
                result = self.apply()
                self.assert_no_write(result, 'ENDPOINT_AUTH_FAILED')
                self.assertEqual(result['errors'][0]['kind'], kind)

    def test_failed_catalog_api_and_occupied_vip_never_write(self):
        self.mismatch = 'image'
        result = self.apply()
        self.assert_no_write(result, 'ENDPOINT_CATALOG_MISMATCH')
        self.assertEqual(result['errors'][0]['services'], ['image'])
        self.mismatch = None
        self.api_failure = '/v1/nodes'
        self.assert_no_write(self.apply(), 'ENDPOINT_API_UNREACHABLE')
        self.api_failure = '/v2.0/networks/net'
        self.assert_no_write(self.apply(), 'ENDPOINT_API_UNREACHABLE')
        self.api_failure = None
        self.pool['start'] = self.host
        self.assert_no_write(self.apply(), 'ENDPOINT_VIP_IN_POOL')
        self.pool['start'] = '192.168.10.40'
        self.fixed_ips = [{'ip_address': self.host}]
        self.assert_no_write(self.apply(), 'ENDPOINT_VIP_IN_USE')

    def test_preview_and_apply_recheck_then_only_change_top_level_url(self):
        result = self.invoke('preview', host=self.host)['result']
        self.assertTrue(result['ok'], result)
        self.assertEqual(self.tokens, list(endpoint.KINDS))
        self.assertEqual(self.reads[:2], [('daily', '/v1/nodes', {'limit': 1}), ('daily', '/v2.0/networks/net', None)])
        self.assertEqual(json.loads(self.config.read_text(encoding='utf-8')), self.data)
        saved = self.apply()
        self.assertTrue(saved['ok'], saved)
        self.assertEqual(self.tokens, list(endpoint.KINDS) * 2)
        expected = deepcopy(self.data)
        expected['auth_url'] = result['after']['authUrl']
        self.assertEqual(json.loads(self.config.read_text(encoding='utf-8')), expected)
        previous = os_credentials.previous_endpoint_path(self.config)
        self.assertEqual(json.loads(previous.read_text(encoding='utf-8')), {'auth_url': self.original, 'changedAt': saved['changedAt']})
        if os.name == 'posix':
            self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
            self.assertEqual(previous.stat().st_mode & 0o777, 0o600)
            self.assertEqual(self.config.stat().st_uid, previous.stat().st_uid)
        fresh = os_credentials.session_factory(self.config)
        for kind in endpoint.KINDS:
            self.assertEqual(fresh(kind).auth.auth_url, expected['auth_url'])
        self.assertEqual(self.invoke('read')['view']['host'], self.host)

    def test_restore_rechecks_credentials_and_restores_only_the_previous_host(self):
        updated = self.apply()
        self.assertTrue(updated['ok'], updated)
        self.failed_kind = 'onboard'
        result = self.invoke('restore', confirmation='RESTORE 192.168.10.20')['result']
        self.assertEqual(result['errors'][0]['code'], 'ENDPOINT_AUTH_FAILED')
        self.assertEqual(json.loads(self.config.read_text(encoding='utf-8'))['auth_url'], updated['after']['authUrl'])
        self.failed_kind = None
        self.assertEqual(self.invoke('restore', confirmation='RESTORE wrong')['result']['errors'][0]['code'], 'ENDPOINT_PLAN_CHANGED')
        self.assertTrue(self.invoke('restore', confirmation='RESTORE 192.168.10.20')['result']['ok'])
        self.assertEqual(json.loads(self.config.read_text(encoding='utf-8')), self.data)

    def test_expired_or_drifted_plan_writes_nothing(self):
        self.assert_no_write(self.apply(expectedAuthUrl='https://192.168.10.25:5000/identity/v3'), 'ENDPOINT_PLAN_CHANGED')
        self.assert_no_write(self.apply(expiresAtMs=1), 'ENDPOINT_PLAN_EXPIRED')

    def test_failed_readback_is_uncertain_and_never_retries_replace(self):
        actual = os_credentials.read_previous_endpoint
        with patch.object(os_credentials, 'read_previous_endpoint', side_effect=lambda path: {**actual(path), 'changedAt': 'wrong'}) as read:
            result = self.apply()
        self.assertEqual(result['errors'][0]['code'], 'ENDPOINT_WRITE_UNCERTAIN')
        read.assert_called_once()
        self.assertEqual(self.tokens, list(endpoint.KINDS))
