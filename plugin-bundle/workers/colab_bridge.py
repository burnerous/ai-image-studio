import base64
import hashlib
import importlib.metadata
import importlib.resources
import io
import json
import logging
import re
import sys
import time
from contextlib import redirect_stderr, redirect_stdout, suppress
from datetime import datetime, timezone
from urllib.parse import urlsplit
from uuid import uuid4

ASSIGN_BACKOFFS = (5, 10, 20)
COLAB_SCOPE = 'https://www.googleapis.com/auth/colaboratory'
EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email'
_PROTECTED = set()
_NETWORK_ERROR_NAMES = frozenset({'RequestException', 'ProxyError', 'SSLError', 'ConnectionError', 'Timeout', 'ConnectTimeout', 'ReadTimeout', 'TransportError'})
_OAUTH_ERROR_NAMES = frozenset({'OAuth2Error', 'RefreshError'})


class Failure(Exception):
    def __init__(self, code, status=0, consent_url=None, xsrf_token=None, detail=None):
        self.result = dict(ok=False, code=code, status=status)
        if consent_url:
            self.result['consent_url'] = consent_url
        if xsrf_token:
            self.result['xsrf_token'] = xsrf_token
        if isinstance(detail, str) and detail.strip():
            self.result['detail'] = detail.strip()
        self.status = status


_SECRET_KEYS = ('code', 'code_verifier', 'state', 'access_token', 'refresh_token', 'xsrf_token', 'nbh')


def register_secrets(*values):
    for value in values:
        if isinstance(value, str) and len(value) >= 8:
            _PROTECTED.add(value)


def sanitize_text(candidate):
    if not isinstance(candidate, str):
        return None
    candidate = re.sub(r'\s+', ' ', candidate).strip()
    if not candidate:
        return None
    for secret in sorted(_PROTECTED, key=len, reverse=True):
        if secret in candidate:
            candidate = candidate.replace(secret, '[redacted]')
    for _ in range(3):
        decoded = re.sub(
            r'(?:%[0-9a-fA-F]{2})+',
            lambda match: bytes.fromhex(match.group(0).replace('%', '')).decode('utf-8', errors='replace'),
            candidate,
        )
        if decoded == candidate:
            break
        candidate = decoded
    for secret in sorted(_PROTECTED, key=len, reverse=True):
        if secret in candidate:
            candidate = candidate.replace(secret, '[redacted]')
    candidate = re.sub(r'(https?://)[^/\s@]+@', r'\1[redacted]@', candidate, flags=re.I)
    candidate = re.sub(
        r'(?<![A-Za-z0-9_-])(?:ya29\.[A-Za-z0-9._-]+|1//[A-Za-z0-9._-]+|GOCSPX-[A-Za-z0-9._-]+|\d{6,}-[\w-]+\.apps\.googleusercontent\.com)',
        '[redacted]',
        candidate,
    )
    candidate = re.sub(r'bearer\s+[^\s"\',;]+', '[redacted]', candidate, flags=re.I)
    candidate = re.sub(r'(?i)\b(?:access[_-]?token|refresh[_-]?token|client[_-]?secret|client[_-]?id|(?:x-)?colab-runtime-proxy-token|x-goog-colab-token|xsrf(?:[_-]?token)?|nbh|token|key|code_verifier|code|state)\b["\'\s+]*[:=][\s+]*(?:"[^"]*"|\'[^\']*\'|[^\s"\',;}]+)', '[redacted]', candidate)
    candidate = re.sub(r'https?://([^\s?#]+)\?[^\s#]*', r'https://\1', candidate)
    candidate = re.sub(r'[^\s"\'<>@]+@[^\s"\'<>@]+', '[redacted]', candidate)
    return candidate[:160].strip() or None


def error_detail(data, text):
    candidate = ''
    if isinstance(data, dict):
        if isinstance(data.get('outcome'), str) and data['outcome'].strip():
            candidate = data['outcome']
        else:
            err = data.get('error')
            if isinstance(err, str) and err.strip():
                candidate = err
            elif isinstance(err, dict):
                parts = [str(err[k]).strip() for k in ('reason', 'status', 'message') if isinstance(err.get(k), (str, int)) and str(err[k]).strip()]
                candidate = ': '.join(parts)
            elif isinstance(data.get('message'), str) and data['message'].strip():
                candidate = data['message']
    if not candidate and isinstance(text, str) and text.strip():
        title = re.search(r'<title[^>]*>(.*?)</title>', text, re.I | re.S)
        candidate = title.group(1) if title else re.sub(r'<[^>]+>', ' ', text)
    return sanitize_text(candidate)


def _safe_oauth_code(exc):
    err = getattr(exc, 'error', None)
    if isinstance(err, str) and re.fullmatch(r'[a-z0-9_.-]{1,64}', err.strip(), re.I):
        return err.strip()
    for arg in getattr(exc, 'args', ()):
        if isinstance(arg, dict):
            nested = arg.get('error')
            if isinstance(nested, str) and re.fullmatch(r'[a-z0-9_.-]{1,64}', nested.strip(), re.I):
                return nested.strip()
    return None


def _network_cause_names(exc):
    root_name = type(exc).__name__
    seen = {id(exc)}
    stack = []
    for linked in (getattr(exc, '__cause__', None), getattr(exc, '__context__', None)):
        if isinstance(linked, BaseException) and id(linked) not in seen:
            stack.append((linked, 1))
    for arg in getattr(exc, 'args', ()):
        if isinstance(arg, BaseException) and id(arg) not in seen:
            stack.append((arg, 1))
    names = []
    while stack and len(names) < 2:
        current, depth = stack.pop(0)
        if id(current) in seen or depth > 4:
            continue
        seen.add(id(current))
        name = type(current).__name__
        if name not in (root_name, 'Exception', 'BaseException') and name not in names:
            names.append(name)
        for linked in (getattr(current, '__cause__', None), getattr(current, '__context__', None)):
            if isinstance(linked, BaseException) and id(linked) not in seen:
                stack.append((linked, depth + 1))
        for arg in getattr(current, 'args', ()):
            if isinstance(arg, BaseException) and id(arg) not in seen:
                stack.append((arg, depth + 1))
    return names


def exception_detail(exc, kind='other'):
    cls = type(exc).__name__
    if kind == 'oauth':
        code = _safe_oauth_code(exc)
        return (f'{cls}: {code}' if code else cls)[:160]
    if kind == 'network':
        causes = _network_cause_names(exc)
        return (f"{cls} ({', '.join(causes)})" if causes else cls)[:160]
    return cls[:160]


def _is_instance_safe(error, module_name, attr_path):
    with suppress(Exception):
        target = sys.modules.get(module_name)
        if target is None:
            return False
        for attr in attr_path:
            target = getattr(target, attr)
        return isinstance(target, type) and issubclass(target, BaseException) and isinstance(error, target)
    return False


def classify_auth_error(error):
    mro_names = {cls.__name__ for cls in type(error).__mro__}
    if _is_instance_safe(error, 'requests.exceptions', ('RequestException',)) or _is_instance_safe(error, 'requests', ('exceptions', 'RequestException')) or (mro_names & _NETWORK_ERROR_NAMES):
        return Failure('CONNECTION_FAILED', detail=exception_detail(error, 'network'))
    if _is_instance_safe(error, 'oauthlib.oauth2', ('OAuth2Error',)) or _is_instance_safe(error, 'google.auth.exceptions', ('RefreshError',)) or (mro_names & _OAUTH_ERROR_NAMES):
        raw_status = getattr(error, 'status_code', 0)
        status = raw_status if isinstance(raw_status, int) else 0
        return Failure('OAUTH_ERROR', status, detail=exception_detail(error, 'oauth'))
    return Failure('BRIDGE_FAILED', detail=exception_detail(error, 'other'))


def parse_granted_scopes(token, requested):
    if 'scope' not in token:
        return list(requested), False
    raw = token['scope']
    if isinstance(raw, str):
        items = [item for item in raw.split() if item]
    elif isinstance(raw, (list, tuple, set)):
        if not all(isinstance(item, str) for item in raw):
            raise Failure('INVALID_RESPONSE', detail='malformed scope')
        items = [item.strip() for item in raw if item.strip()]
    else:
        raise Failure('INVALID_RESPONSE', detail='malformed scope')
    if not items:
        raise Failure('MISSING_REQUIRED_SCOPE', detail='empty scope')
    return items, True


def consent_url(data):
    if isinstance(data, list):
        data = dict(enumerate(data))
    if not isinstance(data, dict):
        return None
    for key, value in data.items():
        if isinstance(value, str) and re.fullmatch(r'(?:unauthorized_?)?redirect_?uri|consent_?url', str(key), re.I):
            if len(value) > 8192 or re.search(r'[\s\\\x00-\x1f\x7f-\x9f]', value):
                continue
            with suppress(ValueError):
                url = urlsplit(value)
                if url.scheme == 'https' and url.netloc in ('accounts.google.com', 'colab.research.google.com', 'drive.google.com'):
                    return value.partition('#')[0]
        if found := consent_url(value):
            return found


def request(session, url, drive=False, timeout=30, **kwargs):
    try:
        response = session.request(url=url, timeout=timeout, allow_redirects=False, **kwargs)
    except Exception:
        raise Failure('CONNECTION_FAILED') from None
    status = response.status_code
    if status == 412:
        raise Failure('TOO_MANY_ACTIVE_RUNTIMES', status)
    text = re.sub(r"^\)\]\}'\r?\n", '', response.text)
    try:
        data = json.loads(text or '{}')
    except ValueError:
        data = None
    if drive and not (isinstance(data, dict) and data.get('success') is True):
        uri = consent_url(data)
        if uri or re.search(r'CONSENT_REQUIRED', text, re.I):
            raise Failure('CONSENT_REQUIRED', status, uri)
    if not 200 <= status < 300:
        raise Failure('REQUEST_FAILED', status, detail=error_detail(data, text))
    if not isinstance(data, dict):
        raise Failure('INVALID_RESPONSE', status)
    if data.get('error') or (not drive and data.get('success') is False):
        raise Failure('REQUEST_FAILED', status, detail=error_detail(data, text))
    return data


def endpoint_id(value):
    if not isinstance(value, str) or value in ('.', '..') or not re.fullmatch(r'[\w.-]+', value, re.ASCII):
        raise Failure('INVALID_ENDPOINT')
    return value


def assignment(data):
    result = {'endpoint': endpoint_id(data.get('endpoint'))}
    for key in ('accelerator', 'variant', 'machineShape'):
        if key in data:
            result[key] = data[key]
    if info := data.get('runtimeProxyInfo'):
        result['runtimeProxyInfo'] = {'url': info['url'], 'token': info['token']}
    return result


class ControlPlane:
    def __init__(self, session, access_token):
        self.session = session
        self.headers = {'Accept': 'application/json', 'Authorization': f'Bearer {access_token}',
                        'X-Colab-Client-Agent': 'colab-cli'}

    def call(self, route, params=None, initial=None, multipart=False, timeout=30, extra_headers=None):
        headers = self.headers.copy()
        if extra_headers:
            headers.update(extra_headers)
        body = {}
        if initial is not None:
            if not initial.get('token'):
                raise Failure('MISSING_XSRF')
            headers['X-Goog-Colab-Token'] = initial['token']
            body = {'files': {'file_id': (None, 'empty.ipynb')}} if multipart else {'data': b'{}'}
        return request(self.session, 'https://colab.research.google.com/tun/m/' + route,
                       drive=route.startswith('credentials-propagation/'), headers=headers, timeout=timeout,
                       method='POST' if body else 'GET', params={'authuser': '0', **(params or {})}, **body)

    def unassign(self, endpoint):
        route = 'unassign/' + endpoint_id(endpoint)
        try:
            self.call(route, initial=self.call(route))
        except Failure as error:
            if error.status != 404:
                raise
        return {'unassigned': True}

    def keep_alive(self, endpoint):
        self.call(endpoint_id(endpoint) + '/keep-alive/', timeout=15, extra_headers={'X-Colab-Tunnel': 'Google'})
        return {'alive': True}

    @staticmethod
    def assign_params(accelerator, high_mem, nbh):
        if accelerator not in ('NONE', 'T4', 'L4', 'A100'):
            raise Failure('INVALID_ACCELERATOR')
        if not isinstance(nbh, str) or not re.fullmatch(r'[A-Za-z0-9_.-]{16,64}', nbh):
            raise Failure('INVALID_NBH')
        params = {'nbh': nbh, 'variant': 'DEFAULT'}
        if accelerator != 'NONE':
            params.update(variant='GPU', accelerator=accelerator)
        if high_mem and accelerator != 'L4':
            params['shape'] = 'hm'
        return params

    def reconcile_assign(self, accelerator, high_mem, nbh, cleanup=False):
        data = self.call('assign', self.assign_params(accelerator, high_mem, nbh))
        if not data.get('endpoint'):
            return {'assignment': None}
        if cleanup:
            self.unassign(data['endpoint'])
            return {'cleaned_up': True}
        return {'assignment': assignment(data)}

    def assign(self, accelerator, high_mem=False, nbh=None, single_attempt=False):
        if nbh is None:
            nbh = str(uuid4()).replace('-', '_') + '........'
        params = self.assign_params(accelerator, high_mem, nbh)
        initial = self.call('assign', params)
        if initial.get('endpoint'):
            return assignment(initial)
        if not initial.get('token'):
            raise Failure('MISSING_XSRF')
        if single_attempt:
            return assignment(self.call('assign', params, initial, timeout=90))
        try:
            for attempt in range(len(ASSIGN_BACKOFFS) + 1):
                try:
                    return assignment(self.call('assign', params, initial, timeout=90))
                except Failure as error:
                    retryable = error.result.get('code') == 'CONNECTION_FAILED' or error.status in (408, 502, 503, 504)
                    if not retryable or attempt == len(ASSIGN_BACKOFFS):
                        raise
                    delay = ASSIGN_BACKOFFS[attempt]
                    if delay:
                        time.sleep(delay)
                    initial = self.call('assign', params)
                    if initial.get('endpoint'):
                        return assignment(initial)
        except Exception as error:
            if isinstance(error, Failure) and 400 <= error.status < 500 and error.status != 408:
                raise
            for delay in (0, 0.35, 1.2):
                if delay:
                    time.sleep(delay)
                with suppress(Failure):
                    found = self.call('assign', params)
                    if found.get('endpoint'):
                        return assignment(found)
            raise

    def drive(self, endpoint, propagate, xsrf_token=None):
        route = 'credentials-propagation/' + endpoint_id(endpoint)
        params = dict(authtype='dfs_ephemeral', version='2', dryrun='true', propagate='true', record='false')
        if propagate and xsrf_token:
            try:
                result = self.call(route, {**params, 'dryrun': 'false'}, {'token': xsrf_token}, multipart=True)
            except Failure:
                pass
            else:
                if result.get('success') is False:
                    raise Failure('DRIVE_FAILED')
                return {'propagated': True}
        initial = self.call(route, params)
        try:
            check = self.call(route, params, initial, multipart=True)
        except Failure as err:
            if err.result.get('code') == 'CONSENT_REQUIRED':
                raise Failure('CONSENT_REQUIRED', err.status, err.result.get('consent_url'), xsrf_token=initial.get('token')) from None
            raise
        if check.get('success') is not True:
            if url := consent_url(check):
                raise Failure('CONSENT_REQUIRED', 200, url, xsrf_token=initial.get('token'))
            raise Failure('DRIVE_FAILED')
        if propagate:
            result = self.call(route, {**params, 'dryrun': 'false'}, initial, multipart=True)
            if result.get('success') is False:
                raise Failure('DRIVE_FAILED')
        return {'propagated': propagate}


def execute(command, payload):
    import requests
    from colab_cli.auth import PUBLIC_SCOPES, REMOTE_REDIRECT_URI
    from google.auth.transport.requests import Request
    from google.oauth2.credentials import Credentials
    from google_auth_oauthlib.flow import InstalledAppFlow

    res = importlib.resources.files('colab_cli').joinpath('oauth_config.json')
    client_config = json.loads(res.read_text(encoding='utf-8'))
    installed = client_config['installed']
    register_secrets(installed.get('client_id'), installed.get('client_secret'))
    if command == 'check-env':
        return {'version': importlib.metadata.version('google-colab-cli')}
    scopes = list(PUBLIC_SCOPES)
    if payload.get('include_drive_scope') is False:
        scopes = [scope for scope in scopes if scope != 'https://www.googleapis.com/auth/drive.file']
    with requests.Session() as session:
        if command in ('auth-url', 'exchange-code'):
            flow = InstalledAppFlow.from_client_config(client_config, scopes, autogenerate_code_verifier=False)
            remote = command == 'auth-url' and payload.get('mode') == 'remote'
            flow.redirect_uri = REMOTE_REDIRECT_URI if remote else payload['redirect_uri']
            verifier = payload['code_verifier']
            if command == 'auth-url':
                digest = hashlib.sha256(verifier.encode('ascii')).digest()
                challenge = base64.urlsafe_b64encode(digest).rstrip(b'=').decode('ascii')
                url, _ = flow.authorization_url(access_type='offline', prompt='consent', state=payload['state'],
                    code_challenge=challenge, code_challenge_method='S256', **({'token_usage': 'remote'} if remote else {}))
                return dict(auth_url=url, redirect_uri=flow.redirect_uri, scopes=scopes)
            flow.code_verifier = verifier
            flow.oauth2session.scope = None
            try:
                token = flow.fetch_token(code=payload['code'])
            except Exception as error:
                raise classify_auth_error(error) from None
            granted_scopes, explicit_scope = parse_granted_scopes(token, scopes)
            flow.oauth2session.scope = granted_scopes
            register_secrets(token.get('access_token'), token.get('refresh_token'))
            if explicit_scope:
                granted_set = set(granted_scopes)
                missing = []
                if COLAB_SCOPE in scopes and COLAB_SCOPE not in granted_set:
                    missing.append('colaboratory')
                if (EMAIL_SCOPE in scopes or 'email' in scopes) and not ({EMAIL_SCOPE, 'email'} & granted_set):
                    missing.append('userinfo.email')
                if missing:
                    raise Failure('MISSING_REQUIRED_SCOPE', detail='missing: ' + ', '.join(missing))
            user = request(session, 'https://openidconnect.googleapis.com/v1/userinfo', method='GET',
                           headers={'Authorization': 'Bearer ' + token['access_token']})
            email = user.get('email')
            if not isinstance(email, str) or not email.strip():
                raise Failure('MISSING_REQUIRED_SCOPE', detail='missing: userinfo.email')
            return dict(email=email.strip(), access_token=token['access_token'], refresh_token=token.get('refresh_token'),
                        expires_in=int(token.get('expires_in', 3600)), scopes=granted_scopes)
        if command == 'refresh-token':
            refresh = payload['refresh_token']
            creds = Credentials(token=None, refresh_token=refresh, scopes=payload.get('scopes'),
                                **{key: installed[key] for key in ('client_id', 'client_secret', 'token_uri')})
            try:
                creds.refresh(Request(session=session))
            except Exception as error:
                raise classify_auth_error(error) from None
            now = datetime.now(timezone.utc)
            remaining = int((creds.expiry.replace(tzinfo=timezone.utc) - now).total_seconds()) if creds.expiry else 3600
            return dict(access_token=creds.token, refresh_token=creds.refresh_token or refresh, expires_in=remaining)
        api = ControlPlane(session, payload['access_token'])
        if command == 'usage':
            data = api.call('ccu-info')
            return dict(balance=float(data['currentBalance']), rate=float(data['consumptionRateHourly']))
        if command == 'list-assignments':
            return {'assignments': [assignment(item) for item in api.call('assignments')['assignments']]}
        if command == 'assign':
            if 'nbh' in payload and payload['nbh'] is None:
                raise Failure('INVALID_NBH')
            return api.assign(payload['accelerator'], payload.get('high_mem') is True,
                              payload.get('nbh'), payload.get('single_attempt') is True)
        if command == 'reconcile-assign':
            return api.reconcile_assign(payload['accelerator'], payload.get('high_mem') is True,
                                        payload.get('nbh'), payload.get('cleanup') is True)
        if command == 'unassign':
            return api.unassign(payload['endpoint'])
        if command == 'keep-alive':
            return api.keep_alive(payload['endpoint'])
        if command == 'drive-consent':
            return api.drive(payload['endpoint'], payload.get('propagate') is True, payload.get('xsrf_token'))
        raise Failure('INVALID_COMMAND')


def main():
    _PROTECTED.clear()
    previous = logging.root.manager.disable
    logging.disable(logging.CRITICAL)
    with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
        try:
            if len(sys.argv) != 2:
                raise Failure('INVALID_COMMAND')
            raw = sys.stdin.read()
            payload = json.loads(raw or '{}')
            if not isinstance(payload, dict):
                raise Failure('INVALID_INPUT')
            register_secrets(*(payload.get(key) for key in _SECRET_KEYS))
            output = json.dumps(dict(ok=True, data=execute(sys.argv[1], payload)), allow_nan=False)
        except Failure as error:
            output = json.dumps(error.result)
        except Exception as error:
            output = json.dumps(dict(ok=False, code='BRIDGE_FAILED', status=0, detail=exception_detail(error)))
        finally:
            _PROTECTED.clear()
            logging.disable(previous)
    print(output)


if __name__ == '__main__':
    main()
