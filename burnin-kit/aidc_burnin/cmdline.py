"""Kernel command line contract. Secrets are never printable objects."""
from dataclasses import dataclass, field
from pathlib import Path
import re
import shlex
from urllib.parse import urlsplit
import uuid

# Level 0 = manual mode: driver/GPU checks and nv-hostengine only, then the operator uses the
# BMC console (root autologin). The budget only covers boot to the completed checkpoint.
DEADLINES = {0: 1800, 1: 1200, 2: 2700, 3: 9000, 4: 21600}


class ArgsError(ValueError):
    def __init__(self):
        super().__init__('BURNIN_ARGS_MISSING')


class Secret:
    __slots__ = ('_value',)

    def __init__(self, value):
        self._value = value

    def __repr__(self):
        return '<Secret redacted>'

    def __str__(self):
        return '[REDACTED]'

    def reveal(self):
        """Only the uploader / in-memory redactor should use this."""
        return self._value


@dataclass(frozen=True, slots=True)
class BurninArgs:
    endpoint: str
    token: Secret = field(repr=False)
    run_id: str
    node_uuid: str
    level: int
    # Optional SHA-256 of the report server's leaf certificate (DER), same pin as IPA uploads.
    ca_sha256: str | None = None

    @property
    def manual(self):
        return self.level == 0

    @property
    def diag_timeout(self):
        return DEADLINES[self.level] - 900


def valid_endpoint(endpoint):
    try:
        u = urlsplit(endpoint)
        u.port
        return (u.scheme in ('http', 'https') and bool(u.hostname)
                and u.path in ('', '/') and u.username is None and u.password is None
                and not u.query and not u.fragment and '?' not in endpoint and '#' not in endpoint
                and not re.search(r'\s', endpoint))
    except (ValueError, TypeError):
        return False


def parse_cmdline(text):
    try:
        if not isinstance(text, str) or len(text) > 65536:
            raise ArgsError()
        wanted = {'report_endpoint', 'report_token', 'run_id', 'node_uuid', 'level'}
        values = {}
        for arg in shlex.split(text):
            key, sep, value = arg.partition('=')
            if not key.startswith('aidc.') or key[5:] not in wanted:
                continue
            key = key[5:]
            if not sep or not value or key in values:
                raise ArgsError()
            values[key] = value
        pin = None
        for arg in shlex.split(text):
            key, sep, value = arg.partition('=')
            if key == 'aidc.report_ca_sha256':
                if pin is not None or not re.fullmatch('[0-9a-f]{64}', value):
                    raise ArgsError()
                pin = value
        if set(values) != wanted or values['level'] not in ('0', '1', '2', '3', '4'):
            raise ArgsError()
        if not valid_endpoint(values['report_endpoint']) or not re.fullmatch('[0-9a-f]{64}', values['report_token']):
            raise ArgsError()
        if pin is not None and not values['report_endpoint'].startswith('https://'):
            raise ArgsError()
        for key in ('node_uuid', 'run_id'):
            if str(uuid.UUID(values[key])) != values[key]:
                raise ArgsError()
        return BurninArgs(values['report_endpoint'].rstrip('/'), Secret(values['report_token']),
                          values['run_id'], values['node_uuid'], int(values['level']), pin)
    except (ValueError, TypeError, KeyError):
        raise ArgsError() from None


def read_args(path='/proc/cmdline'):
    try:
        with Path(path).open(encoding='utf-8') as stream:
            return parse_cmdline(stream.read(65537))
    except (OSError, UnicodeError, ValueError):
        raise ArgsError() from None
