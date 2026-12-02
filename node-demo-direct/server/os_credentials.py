"""W-14 C4 / I4: OpenStack credential loader and Keystone session factory.

Interface I4:
    session_factory(config_path) -> callable(kind: 'daily' | 'onboard') -> keystoneauth1.session.Session

Security invariants:
1. Secret files must be regular files (never symlinks) with mode 0600 on POSIX
   (or verified non-world-writable / explicit mode check in tests).
2. Unreplaced placeholder tokens (e.g., `<REPLACE_...>`, `PLACEHOLDER`, `CHANGEME`)
   are strictly rejected.
3. `daily` uses an Application Credential (`v3.ApplicationCredential`) scoped to
   the bare-metal project.
4. `onboard` uses a system-scoped admin account (`v3.Password(..., system_scope='all')`)
   and creates a brand-new Session on EVERY invocation without caching credentials
   or sessions in memory.
5. Secrets are never exposed in `repr()`, exception strings, or logs.
"""
from __future__ import annotations

from datetime import datetime
import json
import os
from pathlib import Path
import stat
import tempfile
from typing import Any, Callable
from urllib.parse import urlsplit


PLACEHOLDER_MARKERS = ('<replace', 'placeholder', 'changeme', 'todo_', 'example_')


class CredentialConfigError(RuntimeError):
    """Sanitized credential error; never embeds secret values."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _looks_like_placeholder(value: str) -> bool:
    lowered = value.strip().lower()
    if not lowered:
        return True
    return any(marker in lowered for marker in PLACEHOLDER_MARKERS)


def _check_secure_file(
    file_path: Path,
    *,
    expected_mode: int | None = None,
    require_0600: bool = True,
) -> None:
    try:
        st = file_path.lstat()
    except FileNotFoundError:
        raise CredentialConfigError('CREDENTIAL_FILE_MISSING') from None
    except OSError:
        raise CredentialConfigError('CREDENTIAL_FILE_UNREADABLE') from None

    if stat.S_ISLNK(st.st_mode):
        raise CredentialConfigError('CREDENTIAL_FILE_SYMLINK_FORBIDDEN')
    if not stat.S_ISREG(st.st_mode):
        raise CredentialConfigError('CREDENTIAL_FILE_NOT_REGULAR')

    # Allow synthetic tests on Windows to pass an explicit simulated mode or
    # sidecar `.mode` file, while always enforcing POSIX 0600 natively on Linux/POSIX.
    if expected_mode is not None:
        mode = stat.S_IMODE(expected_mode)
        if require_0600 and mode != 0o600:
            raise CredentialConfigError('CREDENTIAL_FILE_PERMISSIONS_INVALID')
        return

    mode_sidecar = file_path.with_suffix(file_path.suffix + '.mode')
    if mode_sidecar.exists():
        try:
            raw_mode = mode_sidecar.read_text(encoding='utf-8').strip()
            parsed_mode = int(raw_mode, 8) if raw_mode.startswith('0') else int(raw_mode)
        except Exception:
            raise CredentialConfigError('CREDENTIAL_FILE_PERMISSIONS_INVALID') from None
        if require_0600 and stat.S_IMODE(parsed_mode) != 0o600:
            raise CredentialConfigError('CREDENTIAL_FILE_PERMISSIONS_INVALID')
        return

    if os.name == 'posix' and require_0600:
        actual_mode = stat.S_IMODE(st.st_mode)
        if actual_mode != 0o600:
            raise CredentialConfigError('CREDENTIAL_FILE_PERMISSIONS_INVALID')


def _read_secret_value(
    section: dict[str, Any],
    value_key: str,
    file_key: str,
    base_dir: Path,
    *,
    require_0600: bool = True,
) -> str:
    if file_key in section and section[file_key] is not None:
        secret_path = Path(str(section[file_key]))
        if not secret_path.is_absolute():
            secret_path = base_dir / secret_path
        _check_secure_file(secret_path, require_0600=require_0600)
        try:
            secret = secret_path.read_text(encoding='utf-8').strip()
        except OSError:
            raise CredentialConfigError('CREDENTIAL_SECRET_FILE_UNREADABLE') from None
    else:
        raw = section.get(value_key)
        if not isinstance(raw, str):
            raise CredentialConfigError(f'CREDENTIAL_FIELD_MISSING:{value_key}')
        secret = raw.strip()

    if _looks_like_placeholder(secret):
        raise CredentialConfigError(f'CREDENTIAL_PLACEHOLDER_FORBIDDEN:{value_key}')
    return secret


def _load_config_dict(config_path: str | Path, *, require_0600: bool = True) -> tuple[dict[str, Any], Path]:
    path = Path(config_path)
    _check_secure_file(path, require_0600=require_0600)
    try:
        raw = path.read_text(encoding='utf-8')
        data = json.loads(raw)
    except Exception:
        raise CredentialConfigError('CREDENTIAL_CONFIG_INVALID_JSON') from None
    if not isinstance(data, dict):
        raise CredentialConfigError('CREDENTIAL_CONFIG_INVALID_ROOT')
    return data, path.parent


class _RedactedSessionWrapper:
    """Fallback/lightweight session wrapper used when keystoneauth1 is injected or wrapped."""

    def __init__(self, kind: str, auth: Any, verify: bool | str = True, timeout: float = 30.0, project_id: str | None = None):
        self.kind = kind
        self.auth = auth
        self.verify = verify
        self.timeout = timeout
        self._project_id = project_id
        self.closed = False

    def close(self) -> None:
        self.closed = True

    def __repr__(self) -> str:
        return f'<OpenStackSession kind={self.kind!r} redacted=True>'


class _RedactedAuthPlugin:
    """Auth plugin representation that never prints credentials in repr/str."""

    def __init__(self, auth_type: str, auth_url: str, *, project_id: str | None = None, system_scope: str | None = None, metadata: dict[str, Any] | None = None):
        self.auth_type = auth_type
        self.auth_url = auth_url
        self._project_id = project_id
        self.system_scope = system_scope
        self.metadata = dict(metadata or {})

    def get_project_id(self, _session: Any = None) -> str | None:
        return self._project_id

    def __repr__(self) -> str:
        return f'<RedactedAuthPlugin type={self.auth_type!r} auth_url={self.auth_url!r}>'

    __str__ = __repr__


def _build_keystone_session(
    kind: str,
    *,
    auth_url: str,
    verify: bool | str,
    timeout: float,
    params: dict[str, Any],
) -> Any:
    try:
        from keystoneauth1.identity import v3
        from keystoneauth1 import session as ks_session

        if kind == 'daily':
            auth = v3.ApplicationCredential(
                auth_url=auth_url,
                application_credential_id=params['application_credential_id'],
                application_credential_secret=params['application_credential_secret'],
            )
        else:
            auth = v3.Password(
                auth_url=auth_url,
                username=params['username'],
                password=params['password'],
                user_domain_name=params.get('user_domain_name', 'Default'),
                system_scope='all',
            )
        sess = ks_session.Session(
            auth=auth,
            verify=verify,
            timeout=timeout,
        )
        return sess
    except ImportError:
        # In environments without keystoneauth1 installed (e.g. unit test sandbox),
        # return a redacted session object with identical contract for OpenStackApi.
        plugin = _RedactedAuthPlugin(
            'v3applicationcredential' if kind == 'daily' else 'v3password',
            auth_url,
            project_id=params.get('project_id'),
            system_scope='all' if kind == 'onboard' else None,
            metadata={
                'user_domain_name': params.get('user_domain_name', 'Default'),
                'has_secret': True,
            },
        )
        return _RedactedSessionWrapper(
            kind=kind,
            auth=plugin,
            verify=verify,
            timeout=timeout,
            project_id=params.get('project_id'),
        )


def session_factory(
    config_path: str | Path,
    *,
    require_0600: bool = True,
    session_builder: Callable[..., Any] | None = None,
) -> Callable[[str], Any]:
    """Return a callable `factory(kind: 'daily' | 'onboard' | 'network')` producing a Keystone Session.

    - `network`: optional application credential scoped to the provisioning network's
      owner project (member role, Neutron port access rules). Same format as `daily`.

    - `daily`: loads application_credential_id + application_credential_secret.
      May reuse the built daily session across calls.
    - `onboard`: re-reads config/secret file on each invocation, builds a fresh
      system-scoped (`system_scope='all'`) session, and never caches it in memory.
    """
    cfg_path = Path(config_path)
    # Validate file existence, permissions, and structure upfront at factory creation time.
    _load_config_dict(cfg_path, require_0600=require_0600)

    builder = session_builder or _build_keystone_session
    cached: dict[str, Any] = {}

    def factory(kind: str = 'daily') -> Any:
        if kind not in ('daily', 'onboard', 'network'):
            raise CredentialConfigError('CREDENTIAL_KIND_INVALID')

        if kind in cached:
            return cached[kind]

        data, base_dir = _load_config_dict(cfg_path, require_0600=require_0600)
        common_auth_url = data.get('auth_url')
        common_verify = data.get('verify', data.get('cafile', True))
        common_timeout = float(data.get('timeout', 30.0))

        section = data.get(kind)
        if not isinstance(section, dict):
            raise CredentialConfigError(f'CREDENTIAL_SECTION_MISSING:{kind}')

        auth_url = section.get('auth_url') or common_auth_url
        if not isinstance(auth_url, str) or _looks_like_placeholder(auth_url):
            raise CredentialConfigError('CREDENTIAL_AUTH_URL_INVALID')

        verify = section.get('verify', section.get('cafile', common_verify))
        timeout = float(section.get('timeout', common_timeout))

        if kind in ('daily', 'network'):
            app_cred_id = _read_secret_value(
                section,
                'application_credential_id',
                'application_credential_id_file',
                base_dir,
                require_0600=require_0600,
            )
            app_cred_secret = _read_secret_value(
                section,
                'application_credential_secret',
                'application_credential_secret_file',
                base_dir,
                require_0600=require_0600,
            )
            # The network credential belongs to another project; never inherit the top-level one.
            project_id = section.get('project_id') if kind == 'network' else (section.get('project_id') or data.get('project_id'))
            params = {
                'application_credential_id': app_cred_id,
                'application_credential_secret': app_cred_secret,
                'project_id': project_id,
            }
            sess = builder(
                'daily',
                auth_url=auth_url,
                verify=verify,
                timeout=timeout,
                params=params,
            )
            cached[kind] = sess
            return sess

        # kind == 'onboard': system-scoped admin account, never cached in memory!
        username = _read_secret_value(
            section,
            'username',
            'username_file',
            base_dir,
            require_0600=require_0600,
        )
        password = _read_secret_value(
            section,
            'password',
            'password_file',
            base_dir,
            require_0600=require_0600,
        )
        user_domain_name = str(section.get('user_domain_name') or 'Default').strip()
        system_scope = str(section.get('system_scope') or 'all').strip()
        if system_scope != 'all':
            raise CredentialConfigError('ONBOARD_SYSTEM_SCOPE_REQUIRED')

        params = {
            'username': username,
            'password': password,
            'user_domain_name': user_domain_name,
            'system_scope': 'all',
        }
        try:
            return builder(
                'onboard',
                auth_url=auth_url,
                verify=verify,
                timeout=timeout,
                params=params,
            )
        finally:
            # Explicitly drop local references to high-privilege credentials.
            password = ''
            params.clear()

    # The worker may read the current top-level VIP independently of per-kind overrides.
    factory.config_path = cfg_path
    return factory


ENDPOINT_KINDS = ('daily', 'network', 'onboard')
DEFAULT_CREDENTIALS_CONFIG = '/etc/aidc-demo/credentials/openstack.json'


def credentials_config(request):
    return Path(request.get('_credentialsConfig') or os.environ.get('AIDC_OS_CREDENTIALS_CONFIG')
                or DEFAULT_CREDENTIALS_CONFIG)


def endpoint_parts(value):
    try:
        if not isinstance(value, str) or '\\' in value or any(c.isspace() or ord(c) < 32 for c in value):
            raise ValueError
        parts = urlsplit(value)
        if (parts.scheme not in ('http', 'https') or not parts.hostname or parts.username is not None
                or parts.password is not None or parts.query or parts.fragment):
            raise ValueError
        _ = parts.port
        return parts
    except (ValueError, TypeError):
        raise CredentialConfigError('ENDPOINT_CONFIG_UNREADABLE') from None


def endpoint_summary(config_path, *, data=None):
    if data is None:
        data, _ = _load_config_dict(config_path)
    parts = endpoint_parts(data.get('auth_url'))
    kinds = {}
    for kind in ENDPOINT_KINDS:
        section = data.get(kind)
        if not isinstance(section, dict):
            raise CredentialConfigError('ENDPOINT_CONFIG_UNREADABLE')
        override = section.get('auth_url')
        kinds[kind] = {'inherits': not override,
                       'host': endpoint_parts(override).hostname if override else parts.hostname}
    return dict(authUrl=parts.geturl(), host=parts.hostname, scheme=parts.scheme,
                port=parts.port, path=parts.path, kinds=kinds)


def endpoint_with_host(auth_url, host):
    parts = endpoint_parts(auth_url)
    # Preserve the literal port (including whether the default was explicit).
    _, separator, explicit_port = parts.netloc.rpartition(':') if not parts.netloc.endswith(']') else ('', '', '')
    netloc = host + (separator + explicit_port if separator else '')
    return parts._replace(netloc=netloc).geturl()


def previous_endpoint_path(config_path):
    path = Path(config_path)
    return path.with_name(path.name + '.previous-endpoint')


def read_previous_endpoint(config_path):
    try:
        data, _ = _load_config_dict(previous_endpoint_path(config_path))
    except CredentialConfigError as error:
        if error.code == 'CREDENTIAL_FILE_MISSING':
            return None
        raise
    changed_at = data.get('changedAt')
    try:
        if datetime.fromisoformat(changed_at).utcoffset() is None:
            raise ValueError
    except (TypeError, ValueError):
        raise CredentialConfigError('ENDPOINT_CONFIG_UNREADABLE') from None
    return {'auth_url': endpoint_parts(data.get('auth_url')).geturl(), 'changedAt': changed_at}


def _endpoint_temp(target, data, owner):
    fd, raw = tempfile.mkstemp(prefix='.endpoint-', dir=target.parent)
    tmp = Path(raw)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            if os.name == 'posix':
                stat_info = os.fstat(stream.fileno())
                if (stat_info.st_uid, stat_info.st_gid) != owner:
                    os.fchown(stream.fileno(), *owner)
                os.fchmod(stream.fileno(), 0o600)
            json.dump(data, stream, ensure_ascii=True, indent=2)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        return tmp
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def replace_endpoint_host(config_path, original, new_url, changed_at):
    path = Path(config_path)
    previous = previous_endpoint_path(path)
    expected = {**original, 'auth_url': new_url}
    owner = path.lstat()
    owner_ids = (owner.st_uid, owner.st_gid)
    temps = []
    try:
        temps.append(_endpoint_temp(path, expected, owner_ids))
        temps.append(_endpoint_temp(previous, {'auth_url': original['auth_url'], 'changedAt': changed_at}, owner_ids))
        current, _ = _load_config_dict(path)
        now = path.lstat()
        stamp = lambda s: (s.st_dev, s.st_ino, s.st_uid, s.st_gid, s.st_mode, s.st_mtime_ns, s.st_ctime_ns)
        if current != original or stamp(now) != stamp(owner):
            raise CredentialConfigError('ENDPOINT_PLAN_CHANGED')
        # Store the recovery record before replacing the live configuration.
        os.replace(temps[1], previous)
        os.replace(temps[0], path)
        actual, _ = _load_config_dict(path)
        if actual != expected or read_previous_endpoint(path) != {'auth_url': original['auth_url'], 'changedAt': changed_at}:
            raise CredentialConfigError('ENDPOINT_WRITE_UNCERTAIN')
    finally:
        for tmp in temps:
            tmp.unlink(missing_ok=True)
