from __future__ import annotations

import json
import secrets
import urllib.error
import urllib.request
from .security import HelperError, server_origin


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise HelperError('api_redirect_refused')


class Api:
    def __init__(self, origin: str, *, testing: bool = False):
        self.origin = server_origin(origin, testing=testing)
        self.session = None
        self.open = urllib.request.build_opener(NoRedirect()).open

    def request(self, method: str, path: str, body=None, content_type='application/json'):
        if not path.startswith('/api/stamping/') or '?' in path or '..' in path:
            raise HelperError('invalid_api_path')
        data = json.dumps(body).encode() if isinstance(body, dict) else body
        headers = {'Accept': 'application/json', 'Content-Type': content_type}
        if self.session:
            headers['Authorization'] = f'Bearer {self.session}'
        req = urllib.request.Request(self.origin + path, data=data, headers=headers, method=method)
        try:
            with self.open(req, timeout=30) as response:
                raw = response.read(10 * 1024 * 1024 + 1)
                if len(raw) > 10 * 1024 * 1024:
                    raise HelperError('api_response_too_large')
                if 'xml' in response.headers.get('Content-Type', ''):
                    return raw
                decoded = json.loads(raw)
                if decoded.get('code') != 200:
                    raise HelperError('tenafy_request_refused')
                return decoded['data']
        except (urllib.error.URLError, ValueError, TimeoutError) as exc:
            # A failed mutation may have committed. No automatic retry, even for HTTP timeouts.
            raise HelperError('tenafy_request_failed_check_job') from None

    def claim(self, ticket: str):
        result = self.request('POST', '/api/stamping/companion/claim', {'ticket': ticket})
        self.session = result['session_token']
        return result

    def event(self, status: str, **details):
        return self.request('POST', '/api/stamping/companion/events', {'status': status, **details})

    def xml(self):
        return self.request('GET', '/api/stamping/companion/xml')

    def certificate(self, data: bytes, *, reference: str, number: str, amount: str):
        boundary = 'tenafy-' + secrets.token_hex(16)
        parts = []
        for key, value in [('instrument_reference', reference), ('certificate_number', number), ('amount_paid', amount)]:
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode())
        parts += [f'--{boundary}\r\nContent-Disposition: form-data; name="certificate"; filename="certificate.pdf"\r\nContent-Type: application/pdf\r\n\r\n'.encode(), data, f'\r\n--{boundary}--\r\n'.encode()]
        return self.request('POST', '/api/stamping/companion/certificate', b''.join(parts), f'multipart/form-data; boundary={boundary}')
