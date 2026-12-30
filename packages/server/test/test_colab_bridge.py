import importlib.util
import io
import json
import logging
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch


worker = Path(__file__).resolve().parents[3] / 'plugin-bundle/workers/colab_bridge.py'
spec = importlib.util.spec_from_file_location('colab_bridge', worker)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
drive = 'https://www.googleapis.com/auth/drive.file'
remote = 'https://accounts.google.com/remote'
installed = dict(client_id='fake-identity', client_secret='fake-secret', token_uri='https://example.org/token')


def response(data, status=200):
    return SimpleNamespace(status_code=status, text=")]}'\n" + json.dumps(data))


class BridgeTest(unittest.TestCase):
    def setUp(self):
        modules = {name: MagicMock() for name in ('requests', 'colab_cli.auth', 'google.auth.transport.requests',
                                                  'google.oauth2.credentials', 'google_auth_oauthlib.flow', 'keyring')}
        self.enterContext(patch.dict(sys.modules, modules))
        self.auth = modules['colab_cli.auth']
        self.auth.PUBLIC_SCOPES = ['email', drive]
        self.auth.REMOTE_REDIRECT_URI = remote
        self.request = modules['requests'].Session.return_value.__enter__.return_value.request
        self.factory = modules['google_auth_oauthlib.flow'].InstalledAppFlow.from_client_config
        self.flow = self.factory.return_value
        self.credentials = modules['google.oauth2.credentials'].Credentials
        self.resource = self.enterContext(patch.object(bridge.importlib.resources, 'files'))
        self.resource.return_value.joinpath.return_value.read_text.return_value = json.dumps({'installed': installed})
        self.enterContext(patch.object(bridge.importlib.metadata, 'version', return_value='0.8.1'))
        self.keyring = modules['keyring']

    def tearDown(self):
        self.assertEqual(self.keyring.mock_calls, [])
        self.auth.get_credentials.assert_not_called()

    def invoke(self, command, payload, *args):
        stdin = io.StringIO(payload if isinstance(payload, str) else json.dumps(payload))
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.multiple(sys, argv=['worker', command, *args], stdin=stdin, stdout=stdout, stderr=stderr):
            bridge.main()
        self.assertEqual(stderr.getvalue(), '')
        self.assertNotRegex(stdout.getvalue(), 'fake-identity|fake-secret|private-code|private-verifier')
        return json.loads(stdout.getvalue())

    def test_isolated_environment(self):
        with patch('builtins.open', side_effect=AssertionError), patch('io.open', side_effect=AssertionError):
            self.assertEqual(self.invoke('check-env', {}), {'ok': True, 'data': {'version': '0.8.1'}})
        self.resource.assert_called_once_with('colab_cli')
        self.resource.return_value.joinpath.assert_called_once_with('oauth_config.json')

    def test_stdin_only_and_clean_errors(self):
        for payload in ('{private-code', '[]'):
            self.assertFalse(self.invoke('usage', payload)['ok'])
        self.assertFalse(self.invoke('usage', {}, 'private-code')['ok'])

        def noisy(*args, **kwargs):
            print('fake-secret')
            print('private-code', file=sys.stderr)
            logging.error('private-verifier')
            raise RuntimeError('private-access private-refresh private-proxy')

        self.request.side_effect = noisy
        result = self.invoke('usage', {'access_token': 'private-access'})
        self.assertEqual(result, {'ok': False, 'code': 'CONNECTION_FAILED', 'status': 0})

    def test_pkce_and_redirects(self):
        self.flow.authorization_url.return_value = ('https://accounts.google.com/auth', 'state')
        local = 'http://127.0.0.1:3000/callback'
        for mode, uri in [('remote', remote), ('loopback', local)]:
            payload = dict(mode=mode, state='state', redirect_uri=local, include_drive_scope=mode == 'remote',
                           code_verifier='dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')
            data = self.invoke('auth-url', payload)['data']
            self.assertEqual(data['redirect_uri'], uri)
            self.assertEqual(data['scopes'], ['email', drive] if mode == 'remote' else ['email'])
            self.factory.assert_called_with({'installed': installed}, data['scopes'], autogenerate_code_verifier=False)
            self.flow.authorization_url.assert_called_with(access_type='offline', prompt='consent', state='state',
                code_challenge='E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method='S256',
                **({'token_usage': 'remote'} if mode == 'remote' else {}))

    def test_exchange_and_refresh(self):
        self.flow.fetch_token.return_value = dict(access_token='access', refresh_token='refresh', expires_in='1800')
        self.request.return_value = response({'email': 'test@example.org'})
        result = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote, code_verifier='private-verifier'))
        self.assertEqual(result['data'], dict(email='test@example.org', access_token='access', refresh_token='refresh',
                                              expires_in=1800, scopes=['email', drive]))
        self.assertEqual(self.flow.code_verifier, 'private-verifier')
        self.flow.fetch_token.assert_called_once_with(code='private-code')
        self.request.assert_called_once_with(method='GET', url='https://openidconnect.googleapis.com/v1/userinfo',
            timeout=30, allow_redirects=False, headers={'Authorization': 'Bearer access'})
        creds = self.credentials.return_value
        creds.token, creds.refresh_token, creds.expiry = 'rotated', None, None
        data = self.invoke('refresh-token', dict(refresh_token='refresh', scopes=['email']))['data']
        self.credentials.assert_called_once_with(token=None, refresh_token='refresh', scopes=['email'], **installed)
        creds.refresh.assert_called_once()
        self.assertEqual(data, dict(access_token='rotated', refresh_token='refresh', expires_in=3600))

    def test_assign_shape_xsrf_and_quota(self):
        for accelerator in ('L4', 'T4', 'NONE'):
            self.request.side_effect = [response({'token': 'xsrf'}), response({'endpoint': 'vm', 'accelerator': accelerator})]
            result = self.invoke('assign', dict(access_token='access', accelerator=accelerator, high_mem=True))
            self.assertEqual(result['data']['endpoint'], 'vm')
            first, post = [call.kwargs for call in self.request.call_args_list[-2:]]
            self.assertEqual((first['timeout'], post['timeout']), (30, 90))
            self.assertEqual(first['params'], post['params'])
            self.assertEqual(len(post['params']['nbh']), 44)
            self.assertEqual(post['params'].get('shape'), None if accelerator == 'L4' else 'hm')
            self.assertEqual(post['params']['variant'], 'DEFAULT' if accelerator == 'NONE' else 'GPU')
            self.assertEqual(post['headers']['X-Goog-Colab-Token'], 'xsrf')
            for call in (first, post):
                self.assertEqual(call['headers']['X-Colab-Client-Agent'], 'colab-cli')
            self.assertEqual(post['data'], b'{}')
            self.assertNotIn('json', post)
        self.request.reset_mock()
        self.request.side_effect = [response({'token': 'xsrf'}), response({}, 412)]
        self.assertEqual(self.invoke('assign', dict(access_token='access', accelerator='T4')),
                         dict(ok=False, code='TOO_MANY_ACTIVE_RUNTIMES', status=412))
        self.assertEqual(self.request.call_count, 2)

    def test_request_failed_includes_status_and_redacted_detail(self):
        html = '<!DOCTYPE html><html><title>Error 503 (Service Unavailable)!!1</title><body>down</body></html>'
        self.request.return_value = SimpleNamespace(status_code=503, text=html)
        self.assertEqual(self.invoke('usage', {'access_token': 'access'}),
                         dict(ok=False, code='REQUEST_FAILED', status=503, detail='Error 503 (Service Unavailable)!!1'))
        self.request.return_value = response({'error': {'reason': 'BAD_REQUEST', 'message': 'denied for test@example.org token=secret123'}}, 400)
        result = self.invoke('usage', {'access_token': 'access'})
        self.assertEqual(result['code'], 'REQUEST_FAILED')
        self.assertEqual(result['status'], 400)
        self.assertIn('BAD_REQUEST', result['detail'])
        self.assertNotRegex(result['detail'], r'test@example\.org|secret123')

    def test_assignment_identifiers_are_redacted_in_errors(self):
        detail = 'busy xsrf_token=private1 xsrf-token=private2 xsrfToken=private3 nbh=private4'
        self.request.return_value = response({'error': detail}, 400)
        result = self.invoke('usage', {'access_token': 'access'})
        self.assertEqual(result['detail'], 'busy ' + ' '.join(['[redacted]'] * 4))

    @patch.object(bridge, 'ASSIGN_BACKOFFS', (0, 0, 0))
    def test_assign_retries_with_fresh_token_and_adopts_late_endpoint(self):
        self.request.side_effect = [response({'token': 'first'}), TimeoutError(), response({'token': 'second'}),
                                    response({}, 503), response({'endpoint': 'late', 'accelerator': 'A100'})]
        result = self.invoke('assign', dict(access_token='access', accelerator='A100'))
        self.assertEqual(result['data'], {'endpoint': 'late', 'accelerator': 'A100'})
        calls = [call.kwargs for call in self.request.call_args_list]
        self.assertEqual([call['method'] for call in calls], ['GET', 'POST', 'GET', 'POST', 'GET'])
        self.assertEqual([call['headers']['X-Goog-Colab-Token'] for call in calls[1::2]], ['first', 'second'])
        self.assertEqual(len({call['params']['nbh'] for call in calls}), 1)

    @patch.object(bridge, 'ASSIGN_BACKOFFS', (0, 0, 0))
    def test_exhausted_retries_adopt_late_assignment_without_unassign(self):
        self.request.side_effect = [response({'token': 'xsrf'}), TimeoutError()] * 4 + [
            response({'endpoint': 'late'}), response({'token': 'second'}), response({}, 404)]
        self.assertEqual(self.invoke('assign', dict(access_token='access', accelerator='T4')),
                         dict(ok=True, data={'endpoint': 'late'}))
        calls = [call.kwargs for call in self.request.call_args_list]
        self.assertEqual(len(calls), 9)
        self.assertEqual(len({call['params']['nbh'] for call in calls}), 1)
        self.assertTrue(all(call['url'].endswith('/m/assign') for call in calls))

    @patch.object(bridge.time, 'sleep')
    def test_single_attempt_uses_caller_nbh_and_never_retries_or_cleans_up(self, sleep):
        payload = dict(access_token='access', accelerator='L4', nbh='a_B-0123456789..', single_attempt=True)
        self.request.side_effect = [response({'token': 'xsrf'}), response({'message': 'busy'}, 503), response({'endpoint': 'late'})]
        self.assertEqual(self.invoke('assign', payload), dict(ok=False, code='REQUEST_FAILED', status=503, detail='busy'))
        self.assertEqual([call.kwargs['method'] for call in self.request.call_args_list], ['GET', 'POST'])
        self.assertEqual(self.request.call_args.kwargs['timeout'], 90)
        self.assertEqual(self.invoke('assign', payload), dict(ok=True, data={'endpoint': 'late'}))
        self.assertEqual(self.request.call_count, 3)
        for call in self.request.call_args_list:
            self.assertEqual(call.kwargs['params']['nbh'], payload['nbh'])
        sleep.assert_not_called()

    def test_reconcile_only_releases_when_explicitly_requested(self):
        payload = dict(access_token='access', accelerator='A100', high_mem=True, nbh='x' * 64)
        vm = dict(endpoint='late', accelerator='A100', runtimeProxyInfo={'url': 'https://example.org', 'token': 'proxy'})
        self.request.side_effect = [response({'token': 'ignored'}), response({**vm, 'extra': 1}), response(vm),
                                    response({'token': 'release'}), response({})]
        self.assertEqual(self.invoke('reconcile-assign', payload)['data'], {'assignment': None})
        self.assertEqual(self.invoke('reconcile-assign', payload)['data'], {'assignment': vm})
        self.assertEqual(self.invoke('reconcile-assign', {**payload, 'cleanup': True})['data'], {'cleaned_up': True})
        calls = [call.kwargs for call in self.request.call_args_list]
        self.assertEqual([call['method'] for call in calls], ['GET'] * 4 + ['POST'])
        for call in calls[:3]:
            self.assertTrue(call['url'].endswith('/tun/m/assign'))
            self.assertEqual(call['params'], dict(authuser='0', variant='GPU', shape='hm', accelerator='A100', nbh=payload['nbh']))
        self.assertTrue(all(call['url'].endswith('/unassign/late') for call in calls[3:]))
        self.assertEqual(calls[-1]['data'], b'{}')

    def test_reject_invalid_assignment_ids_before_network_access(self):
        payload = dict(access_token='access', accelerator='L4')
        for command in ('assign', 'reconcile-assign'):
            for nbh in ('', 'a' * 15, 'a' * 65, 'a' * 16 + '/', 'a' * 16 + '\n', 42, None):
                self.assertEqual(self.invoke(command, {**payload, 'nbh': nbh})['code'], 'INVALID_NBH')
        self.assertEqual(self.invoke('reconcile-assign', payload)['code'], 'INVALID_NBH')
        self.request.assert_not_called()

    def test_consent_dry_run_preserves_google_query_only_for_allowed_hosts(self):
        params = dict(authuser='0', authtype='dfs_ephemeral', version='2', dryrun='true', propagate='true', record='false')
        for host in ('accounts.google.com', 'accounts.google.com.evil.org'):
            self.request.reset_mock()
            url = f'https://{host}/consent?state=a%20b&login_hint=test%40example.org&scope=a&scope=b&empty='
            self.request.side_effect = [response({'token': 'xsrf'}), response({'error': {
                'reason': 'CONSENT_REQUIRED', 'metadata': {'unauthorized_redirect_uri': url + '#fragment'}}}, 403)]
            result = self.invoke('drive-consent', dict(access_token='access', endpoint='vm', propagate=False))
            self.assertEqual(result['code'], 'CONSENT_REQUIRED')
            self.assertEqual(result['status'], 403)
            self.assertEqual(result['xsrf_token'], 'xsrf')
            self.assertEqual(result.get('consent_url'), url if host == 'accounts.google.com' else None)
            first, dry = [call.kwargs for call in self.request.call_args_list]
            self.assertEqual([first['method'], dry['method']], ['GET', 'POST'])
            self.assertEqual([first['params'], dry['params']], [params, params])
            self.assertEqual(dry['headers']['X-Goog-Colab-Token'], 'xsrf')
            self.assertEqual(dry['files'], {'file_id': (None, 'empty.ipynb')})

    def test_drive_consent_distinguishes_empty_and_required_redirects(self):
        payload = dict(access_token='access', endpoint='vm', propagate=True)
        success = {'success': True, 'unauthorized_redirect_uri': ''}
        self.request.side_effect = [response({'token': 'xsrf'}), response(success), response(success)]
        self.assertEqual(self.invoke('drive-consent', payload), {'ok': True, 'data': {'propagated': True}})
        self.assertEqual([call.kwargs['params']['dryrun'] for call in self.request.call_args_list[1:]], ['true', 'false'])

        url = 'https://accounts.google.com/consent?state=required'
        self.request.side_effect = [response({'token': 'xsrf'}), response({'success': False, 'unauthorized_redirect_uri': url})]
        self.assertEqual(self.invoke('drive-consent', payload),
                         dict(ok=False, code='CONSENT_REQUIRED', status=200, consent_url=url, xsrf_token='xsrf'))

    def test_drive_retry_uses_saved_token_without_precheck(self):
        self.request.return_value = response({'success': True})
        result = self.invoke('drive-consent', dict(access_token='access', endpoint='vm', propagate=True, xsrf_token='tok-1'))
        self.assertEqual(result, {'ok': True, 'data': {'propagated': True}})
        self.request.assert_called_once()
        post = self.request.call_args.kwargs
        self.assertEqual(post['method'], 'POST')
        self.assertEqual(post['params']['dryrun'], 'false')
        self.assertEqual(post['headers']['X-Goog-Colab-Token'], 'tok-1')
        self.assertEqual(post['files'], {'file_id': (None, 'empty.ipynb')})

    def test_drive_retry_refreshes_rejected_token(self):
        url = 'https://accounts.google.com/consent?state=new'
        self.request.side_effect = [response({}, 403), response({'token': 'tok-2'}),
                                    response({'unauthorized_redirect_uri': url}, 403)]
        result = self.invoke('drive-consent', dict(access_token='access', endpoint='vm', propagate=True, xsrf_token='tok-1'))
        self.assertEqual(result, dict(ok=False, code='CONSENT_REQUIRED', status=403, consent_url=url, xsrf_token='tok-2'))
        self.assertEqual([call.kwargs['method'] for call in self.request.call_args_list], ['POST', 'GET', 'POST'])
        self.assertEqual(self.request.call_args.kwargs['headers']['X-Goog-Colab-Token'], 'tok-2')

    def test_drive_multipart_and_endpoint_validation(self):
        for command in ('unassign', 'keep-alive', 'drive-consent'):
            self.assertFalse(self.invoke(command, dict(access_token='access', endpoint='../vm'))['ok'])
        self.request.assert_not_called()
        self.request.return_value = SimpleNamespace(status_code=200, text='')
        self.assertEqual(self.invoke('keep-alive', dict(access_token='access', endpoint='vm-1')), {'ok': True, 'data': {'alive': True}})
        keep = self.request.call_args.kwargs
        self.assertEqual(keep['method'], 'GET')
        self.assertEqual(keep['url'], 'https://colab.research.google.com/tun/m/vm-1/keep-alive/')
        self.assertEqual(keep['params'], {'authuser': '0'})
        self.assertEqual(keep['headers']['X-Colab-Tunnel'], 'Google')
        self.assertEqual(keep['headers']['X-Colab-Client-Agent'], 'colab-cli')
        self.assertEqual(keep['timeout'], 15)
        self.request.reset_mock()
        self.request.side_effect = [response({'token': 'xsrf'}), response({'success': True}), response({'success': True})]
        self.assertTrue(self.invoke('drive-consent', dict(access_token='access', endpoint='vm', propagate=True))['ok'])
        first, dry, real = [call.kwargs for call in self.request.call_args_list]
        params = dict(authuser='0', authtype='dfs_ephemeral', version='2', dryrun='true', propagate='true', record='false')
        self.assertEqual([first['method'], dry['method'], real['method']], ['GET', 'POST', 'POST'])
        self.assertEqual([first['params'], dry['params'], real['params']], [params, params, {**params, 'dryrun': 'false'}])
        for post in (dry, real):
            self.assertEqual(post['headers']['X-Goog-Colab-Token'], 'xsrf')
            self.assertEqual(post['files'], {'file_id': (None, 'empty.ipynb')})

    def test_usage_and_assignments(self):
        vm = dict(endpoint='vm', variant=1, machineShape=0, runtimeProxyInfo=dict(url='https://example.org', token='proxy'))
        self.request.side_effect = [response(dict(currentBalance='4', consumptionRateHourly='1.5')),
                                    response({'assignments': [{**vm, 'unneeded': True}]})]
        self.assertEqual(self.invoke('usage', {'access_token': 'access'})['data'], dict(balance=4, rate=1.5))
        self.assertEqual(self.invoke('list-assignments', {'access_token': 'access'})['data'], {'assignments': [vm]})
        for call in self.request.call_args_list:
            self.assertEqual(call.kwargs['headers']['Authorization'], 'Bearer access')
            self.assertEqual(call.kwargs['params'], {'authuser': '0'})
            self.assertFalse(call.kwargs['allow_redirects'])

    def test_exchange_clears_scope_and_persists_granted_scopes(self):
        colab_scope = 'https://www.googleapis.com/auth/colaboratory'
        email_scope = 'https://www.googleapis.com/auth/userinfo.email'
        extra_scope = 'https://www.googleapis.com/auth/accounts.reauth'
        self.auth.PUBLIC_SCOPES = ['openid', email_scope, colab_scope, drive]
        self.request.return_value = response({'email': 'test@example.org'})

        def fetch_list(**kwargs):
            self.assertIsNone(self.flow.oauth2session.scope)
            return dict(access_token='access', refresh_token='refresh', expires_in=3600,
                        scope=['openid', email_scope, colab_scope, extra_scope])

        self.flow.oauth2session.scope = list(self.auth.PUBLIC_SCOPES)
        self.flow.fetch_token.side_effect = fetch_list
        result = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote, code_verifier='private-verifier'))
        self.assertTrue(result['ok'])
        self.assertEqual(result['data']['scopes'], ['openid', email_scope, colab_scope, extra_scope])
        self.assertEqual(self.flow.oauth2session.scope, ['openid', email_scope, colab_scope, extra_scope])

        def fetch_str(**kwargs):
            self.assertIsNone(self.flow.oauth2session.scope)
            return dict(access_token='access', refresh_token='refresh', expires_in=3600,
                        scope=f'openid {email_scope} {colab_scope}')

        self.flow.oauth2session.scope = list(self.auth.PUBLIC_SCOPES)
        self.flow.fetch_token.side_effect = fetch_str
        result_str = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote, code_verifier='private-verifier'))
        self.assertTrue(result_str['ok'])
        self.assertEqual(result_str['data']['scopes'], ['openid', email_scope, colab_scope])

    def test_exchange_requires_colab_and_email_scopes(self):
        colab_scope = 'https://www.googleapis.com/auth/colaboratory'
        email_scope = 'https://www.googleapis.com/auth/userinfo.email'
        self.auth.PUBLIC_SCOPES = ['openid', email_scope, colab_scope, drive]
        self.flow.fetch_token.return_value = dict(access_token='access', refresh_token='refresh', expires_in=3600,
                                                  scope=['openid', email_scope])
        missing_colab = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote, code_verifier='private-verifier'))
        self.assertEqual(missing_colab, dict(ok=False, code='MISSING_REQUIRED_SCOPE', status=0, detail='missing: colaboratory'))

        self.flow.fetch_token.return_value = dict(access_token='access', refresh_token='refresh', expires_in=3600,
                                                  scope=['openid', email_scope, colab_scope])
        self.request.return_value = response({})
        missing_email = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote, code_verifier='private-verifier'))
        self.assertEqual(missing_email, dict(ok=False, code='MISSING_REQUIRED_SCOPE', status=0, detail='missing: userinfo.email'))

    def test_exchange_handles_omitted_empty_malformed_and_short_email_scopes(self):
        colab_scope = 'https://www.googleapis.com/auth/colaboratory'
        email_scope = 'https://www.googleapis.com/auth/userinfo.email'
        self.auth.PUBLIC_SCOPES = ['openid', email_scope, colab_scope, drive]
        self.request.return_value = response({'email': 'test@example.org'})

        # Omitted scope falls back to requested scopes (RFC 6749).
        self.flow.fetch_token.return_value = dict(access_token='access', refresh_token='refresh', expires_in=3600)
        omitted = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote, code_verifier='private-verifier'))
        self.assertTrue(omitted['ok'])
        self.assertEqual(omitted['data']['scopes'], self.auth.PUBLIC_SCOPES)

        # Explicit empty or whitespace-only scope must fail instead of falling back.
        for empty in ('', '   ', []):
            self.flow.fetch_token.return_value = dict(access_token='access', refresh_token='refresh', expires_in=3600, scope=empty)
            res = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote, code_verifier='private-verifier'))
            self.assertEqual(res, dict(ok=False, code='MISSING_REQUIRED_SCOPE', status=0, detail='empty scope'))

        # Malformed scope entries must fail with INVALID_RESPONSE.
        for bad in (None, [None, 123], 42, {'a': 1}):
            self.flow.fetch_token.return_value = dict(access_token='access', refresh_token='refresh', expires_in=3600, scope=bad)
            res = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote, code_verifier='private-verifier'))
            self.assertEqual(res, dict(ok=False, code='INVALID_RESPONSE', status=0, detail='malformed scope'))

        # Short 'email' in requested scopes is also enforced.
        self.auth.PUBLIC_SCOPES = ['email', drive]
        self.flow.fetch_token.return_value = dict(access_token='access', refresh_token='refresh', expires_in=3600, scope=[drive])
        missing_short_email = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote, code_verifier='private-verifier'))
        self.assertEqual(missing_short_email, dict(ok=False, code='MISSING_REQUIRED_SCOPE', status=0, detail='missing: userinfo.email'))

    def test_sanitize_text_redacts_client_id_google_tokens_and_lowercase_encoding(self):
        bridge._PROTECTED.clear()
        bridge.register_secrets('private/secret-val')
        try:
            raw = (
                'client_id=123456-abc.apps.googleusercontent.com '
                'ya29.partial-token 1//refresh-part GOCSPX-secretpart '
                'private%2fsecret-val user@example.org'
            )
            cleaned = bridge.sanitize_text(raw)
            self.assertIsNotNone(cleaned)
            self.assertNotRegex(
                cleaned,
                r'123456-abc|ya29\.|1//refresh|GOCSPX-|private|secret-val|user@example\.org',
            )
        finally:
            bridge._PROTECTED.clear()

    def test_auth_errors_are_classified_and_redacted(self):
        class RequestException(Exception):
            pass

        class ProxyError(RequestException):
            pass

        class OAuth2Error(Exception):
            error = 'invalid_grant'
            description = 'denied for user@example.org abc123 private-refresh-prefix https://proxyuser:proxypass@127.0.0.1:7890?code=private-code'
            status_code = 400

        class RefreshError(Exception):
            pass

        inner = ConnectionRefusedError('abc123 client_id=123456-abc.apps.googleusercontent.com private%2fsecret')
        net_exc = ProxyError('HTTPSConnectionPool via https://proxyuser:proxypass@127.0.0.1:7890 abc123 ya29.secret')
        net_exc.__cause__ = inner
        self.flow.fetch_token.side_effect = net_exc
        net_err = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote, code_verifier='private-verifier'))
        self.assertEqual(net_err, dict(ok=False, code='CONNECTION_FAILED', status=0, detail='ProxyError (ConnectionRefusedError)'))

        self.flow.fetch_token.side_effect = OAuth2Error()
        oauth_err = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote, code_verifier='private-verifier'))
        self.assertEqual(oauth_err, dict(ok=False, code='OAUTH_ERROR', status=400, detail='OAuth2Error: invalid_grant'))

        creds = self.credentials.return_value
        creds.refresh.side_effect = RefreshError('private-refresh expired for user@example.org abc123', {'error': 'invalid_grant'})
        refresh_err = self.invoke('refresh-token', dict(refresh_token='private-refresh', scopes=['email']))
        self.assertEqual(refresh_err, dict(ok=False, code='OAUTH_ERROR', status=0, detail='RefreshError: invalid_grant'))

        creds.refresh.side_effect = RefreshError('private-refresh unlabeled-secret')
        refresh_plain = self.invoke('refresh-token', dict(refresh_token='private-refresh', scopes=['email']))
        self.assertEqual(refresh_plain, dict(ok=False, code='OAUTH_ERROR', status=0, detail='RefreshError'))

        creds.refresh.side_effect = RequestException('proxy timeout https://proxyuser:proxypass@127.0.0.1:7890 abc123')
        refresh_net = self.invoke('refresh-token', dict(refresh_token='private-refresh', scopes=['email']))
        self.assertEqual(refresh_net, dict(ok=False, code='CONNECTION_FAILED', status=0, detail='RequestException'))

    def test_unhandled_exception_returns_redacted_bridge_failed_detail(self):
        self.factory.side_effect = RuntimeError(
            'boom fake-identity fake-secret private-code private-verifier private-access private-refresh abc123 '
            'client_id=123456-abc.apps.googleusercontent.com https://proxyuser:proxypass@127.0.0.1:7890 user@example.org'
        )
        result = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote,
                                                   code_verifier='private-verifier',
                                                   access_token='private-access',
                                                   refresh_token='private-refresh'))
        self.assertEqual(result, dict(ok=False, code='BRIDGE_FAILED', status=0, detail='RuntimeError'))

        self.factory.side_effect = None
        self.resource.return_value.joinpath.return_value.read_text.side_effect = RuntimeError(
            'early private-code abc123 private%2fsecret'
        )
        early = self.invoke('exchange-code', dict(code='private-code', redirect_uri=remote,
                                                  code_verifier='private-verifier',
                                                  access_token='private-access',
                                                  refresh_token='private-refresh'))
        self.assertEqual(early, dict(ok=False, code='BRIDGE_FAILED', status=0, detail='RuntimeError'))
