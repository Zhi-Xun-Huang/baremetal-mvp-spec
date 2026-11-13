"""I2 HTTP transport. Fixed messages only; never print provider exceptions."""
from dataclasses import dataclass
import hashlib
import http.client
import json
import ssl
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener, HTTPRedirectHandler, HTTPSHandler, ProxyHandler

MAX_BYTES = 512 * 1024
RETRY_DELAYS = (5, 15, 45)  # Three retries after the initial request.


def encode(report):
    return json.dumps(report, sort_keys=True, separators=(',', ':'), ensure_ascii=False,
                      allow_nan=False).encode('utf-8')


@dataclass(frozen=True)
class UploadResult:
    ok: bool
    attempts: int
    status: int | None
    reason: str | None


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class CertificatePinMismatch(Exception):
    """Not an OSError on purpose: urllib must not wrap it, and it is never retried."""


def pin_matches(der, pin):
    return hashlib.sha256(der or b'').hexdigest() == pin


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, *args, pin, **kwargs):
        super().__init__(*args, **kwargs)
        self._pin = pin

    def connect(self):
        super().connect()
        if not pin_matches(self.sock.getpeercert(binary_form=True), self._pin):
            self.close()
            raise CertificatePinMismatch()


class PinnedHTTPSHandler(HTTPSHandler):
    """Trust exactly the pinned leaf certificate, like the IPA uploader (no CA store, no hostname)."""
    def __init__(self, pin):
        context = ssl.create_default_context()
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
        super().__init__(context=context)
        self._pin = pin

    def https_open(self, req):
        return self.do_open(lambda host, **kw: _PinnedHTTPSConnection(host, pin=self._pin, **kw), req,
                            context=self._context)


def default_opener(args):
    handlers = [ProxyHandler({}), NoRedirect()]
    if getattr(args, 'ca_sha256', None):
        handlers.append(PinnedHTTPSHandler(args.ca_sha256))
    return build_opener(*handlers).open


class Uploader:
    def __init__(self, args, *, opener=None, sleep=time.sleep, log=print, timeout=30):
        self._args = args
        self._open = opener or default_opener(args)
        self.sleep, self.log, self.timeout = sleep, log, timeout

    def __repr__(self):
        return '<Uploader credentials redacted>'

    def upload(self, report):
        try:
            body = encode(report)
        except (ValueError, TypeError, RecursionError):
            return UploadResult(False, 0, None, 'UPLOAD_SERIALIZATION_FAILED')
        if len(body) > MAX_BYTES:
            return UploadResult(False, 0, None, 'UPLOAD_BODY_TOO_LARGE')
        token = self._args.token.reveal()
        if token.encode() in body:
            return UploadResult(False, 0, None, 'UPLOAD_BODY_CONTAINS_SECRET')
        if report.get('node_uuid') != self._args.node_uuid or report.get('run_id') != self._args.run_id:
            return UploadResult(False, 0, None, 'UPLOAD_BINDING_MISMATCH')
        url = f'{self._args.endpoint}/ipa-reports/v1/{self._args.node_uuid}/{self._args.run_id}/burnin'
        headers = {'Content-Type': 'application/json', 'X-AIDC-Report-SHA256': hashlib.sha256(body).hexdigest(),
                   'Authorization': 'Bearer ' + token}
        for attempt in range(4):
            status = None
            try:
                # A fresh request object, identical body/seq/SHA on every retry.
                response = self._open(Request(url, data=body, headers=headers, method='POST'), timeout=self.timeout)
                try:
                    status = response.status
                finally:
                    response.close()
                if 200 <= status < 300:
                    return UploadResult(True, attempt + 1, status, None)
                retry = 500 <= status < 600
            except HTTPError as error:
                status = error.code
                error.close()
                retry = 500 <= status < 600
            except CertificatePinMismatch:
                self.log('BURNIN_UPLOAD_FAILED certificate pin mismatch')
                return UploadResult(False, attempt + 1, None, 'UPLOAD_CERT_PIN_MISMATCH')
            except (URLError, OSError, TimeoutError):
                retry = True
            except Exception:
                self.log('BURNIN_UPLOAD_FAILED transport')
                return UploadResult(False, attempt + 1, None, 'UPLOAD_INTERNAL_ERROR')
            self.log('BURNIN_UPLOAD_FAILED ' + ('HTTP ' + str(status) if status is not None else 'network'))
            if not retry or attempt == 3:
                return UploadResult(False, attempt + 1, status, 'UPLOAD_FAILED')
            self.sleep(RETRY_DELAYS[attempt])
        raise AssertionError('unreachable')
