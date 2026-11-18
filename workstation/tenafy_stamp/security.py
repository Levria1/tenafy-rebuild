from __future__ import annotations

import json
import os
import re
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


class HelperError(Exception):
    """Only diagnostic codes are shown/logged, never Playwright exception payloads."""


def server_origin(value: str, *, testing: bool = False) -> str:
    u = urlsplit(value)
    local_test = testing and u.scheme == 'http' and u.hostname in ('127.0.0.1', 'localhost')
    if (not (u.scheme == 'https' or local_test) or not u.hostname or u.username or u.password
            or u.path not in ('', '/') or u.query or u.fragment):
        raise HelperError('invalid_server_origin')
    return f'{u.scheme}://{u.netloc}'.rstrip('/')


def launch_ticket(uri: str) -> str:
    u = urlsplit(uri)
    q = parse_qs(u.query, keep_blank_values=True)
    if (u.scheme != 'tenafy-stamp' or u.netloc != 'run' or u.path not in ('', '/')
            or u.fragment or set(q) != {'ticket'} or len(q['ticket']) != 1):
        raise HelperError('invalid_launch_link')
    token = q['ticket'][0]
    if len(token) > 4096 or not re.fullmatch(r'[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', token):
        raise HelperError('invalid_launch_ticket')
    return token


def state_dir() -> Path:
    if os.name != 'nt':
        raise HelperError('windows_workstation_required')
    root = Path(os.environ['LOCALAPPDATA']) / 'TenafyStamp'
    root.mkdir(parents=True, exist_ok=True)
    return root


def vault(origin: str):
    if os.name != 'nt':
        raise HelperError('windows_credential_vault_required')
    # Never accept a plaintext fallback keyring selected by environment/config.
    from keyring.backends.Windows import WinVaultKeyring
    return WinVaultKeyring(), f'Tenafy Stamp/{origin}'


def save_credentials(origin: str, tin: str, password: str) -> None:
    if not tin.strip() or not password:
        raise HelperError('credentials_required')
    backend, service = vault(origin)
    backend.set_password(service, 'etax', json.dumps({'tin': tin.strip(), 'password': password}))


def credentials(origin: str) -> dict:
    backend, service = vault(origin)
    raw = backend.get_password(service, 'etax')
    if not raw:
        raise HelperError('credentials_not_configured')
    v = json.loads(raw)
    if not isinstance(v, dict) or not all(isinstance(v.get(k), str) and v[k] for k in ('tin', 'password')):
        raise HelperError('credentials_not_configured')
    return v


def trusted_portal(url: str, *, testing: bool = False) -> bool:
    u = urlsplit(url)
    if testing and u.scheme == 'http' and u.hostname in ('localhost', '127.0.0.1'):
        return True
    return (u.scheme == 'https' and not u.username and not u.password and u.port in (None, 443)
            and (u.hostname == 'etax.ird.gov.hk' or (u.hostname or '').endswith('.etax.ird.gov.hk')))
