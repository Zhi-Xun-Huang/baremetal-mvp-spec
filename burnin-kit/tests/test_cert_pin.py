"""Report-server certificate pin (same contract as the IPA uploader). Loopback only, synthetic cert."""
import hashlib
import http.server
from pathlib import Path
import shutil
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from aidc_burnin.cmdline import parse_cmdline, ArgsError
from aidc_burnin.upload import Uploader

TOKEN = 'a' * 64
RUN, NODE = str(uuid.uuid4()), str(uuid.uuid4())


def cmdline(endpoint, pin=None):
    extra = f' aidc.report_ca_sha256={pin}' if pin else ''
    return (f'aidc.report_endpoint={endpoint} aidc.report_token={TOKEN} aidc.run_id={RUN} '
            f'aidc.node_uuid={NODE} aidc.level=1{extra}')


class PinArgsTests(unittest.TestCase):
    def test_pin_is_optional_and_parsed(self):
        self.assertIsNone(parse_cmdline(cmdline('https://r.invalid')).ca_sha256)
        self.assertEqual(parse_cmdline(cmdline('https://r.invalid', 'b' * 64)).ca_sha256, 'b' * 64)

    def test_bad_duplicate_or_http_pin_is_rejected(self):
        for text in (cmdline('https://r.invalid', 'B' * 64), cmdline('https://r.invalid', 'b' * 63),
                     cmdline('https://r.invalid', 'b' * 64) + ' aidc.report_ca_sha256=' + 'c' * 64,
                     cmdline('http://r.invalid', 'b' * 64)):
            with self.subTest(text=text[-80:]), self.assertRaises(ArgsError):
                parse_cmdline(text)


@unittest.skipUnless(shutil.which('openssl'), 'openssl CLI needed to make a throwaway certificate')
class PinnedTransportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        key, crt = Path(cls.tmp.name) / 'k.pem', Path(cls.tmp.name) / 'c.pem'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(key), '-out', str(crt),
                        '-days', '1', '-subj', '/CN=synthetic-report'], check=True, capture_output=True)
        cls.pin = hashlib.sha256(ssl.PEM_cert_to_DER_cert(crt.read_text())).hexdigest()
        cls.hits = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['Content-Length']))
                cls.hits.append(self.path)
                self.send_response(201); self.end_headers()

            def log_message(self, *a):
                pass

        cls.server = http.server.HTTPServer(('127.0.0.1', 0), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain(str(crt), str(key))
        cls.server.socket = ctx.wrap_socket(cls.server.socket, server_side=True)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.endpoint = f'https://127.0.0.1:{cls.server.server_address[1]}'

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown(); cls.server.server_close(); cls.tmp.cleanup()

    def report(self):
        return {'schema': 'aidc-burnin-report/v1', 'node_uuid': NODE, 'run_id': RUN, 'checkpoint': 'booted'}

    def test_matching_pin_uploads_to_self_signed_server(self):
        before = len(self.hits)
        result = Uploader(parse_cmdline(cmdline(self.endpoint, self.pin)), log=lambda s: None).upload(self.report())
        self.assertEqual((result.ok, result.status, result.attempts), (True, 201, 1))
        self.assertEqual(len(self.hits), before + 1)

    def test_wrong_pin_never_sends_and_never_retries(self):
        before, sleeps = len(self.hits), []
        result = Uploader(parse_cmdline(cmdline(self.endpoint, 'f' * 64)), sleep=sleeps.append, log=lambda s: None).upload(self.report())
        self.assertEqual((result.ok, result.reason, result.attempts), (False, 'UPLOAD_CERT_PIN_MISMATCH', 1))
        self.assertEqual((len(self.hits), sleeps), (before, []))

    def test_without_pin_self_signed_is_refused_by_default_verification(self):
        before = len(self.hits)
        result = Uploader(parse_cmdline(cmdline(self.endpoint)), sleep=lambda s: None, log=lambda s: None).upload(self.report())
        self.assertFalse(result.ok)
        self.assertEqual(len(self.hits), before)


if __name__ == '__main__':
    unittest.main()
