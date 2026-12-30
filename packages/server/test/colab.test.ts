import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect, Server } from 'node:net';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, expect, it, vi } from 'vitest';
import { StudioStore, sameBackendEndpoint } from '../src/registry.js';
import { createStudioServer } from '../src/server.js';
import { backendSchema } from '../src/schema.js';
import { ColabSecretStore, protect, redactSecrets } from '../src/colab/secrets.js';
import { ColabError, ColabProtocol, JupyterSession, requestJson, type DirectBackend } from '../src/colab/protocol.js';
import { createUvColabBridge, resolveBridgeScriptPath, type ColabBridge } from '../src/colab/bridge-cli.js';
import { ColabRuntimeManager, type ColabAssignPolicy } from '../src/colab/manager.js';
import { authHeaders, Channel, connectChannel } from '../src/colab/channel.js';
import { bootstrap, launch, readWatchdog, stopTunnel, watchdog } from '../src/colab/profiles.js';
import { temporaryDirectory } from './fixtures.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const temp = temporaryDirectory();
const cleanup: (() => void)[] = [];
const image = Buffer.from([0, 255, 128, 31, 12]);
const stats = { system: { os: 'linux', python_version: '3.12' }, devices: [{ name: 'L4', type: 'cuda', vram_total: 24000000000 }] };

async function peer() {
  const sockets = new Set<Duplex>();
  const codes: string[] = [], calls: string[] = [], uploads: Buffer[] = [];
  const info = { consent: true, authReplies: 0, attempts: 0, retries: 0, session: '', token: '', input: '', kernel: '', closed: false,
    watchId: '', holdBootstrap: false, bootstrapError: '' };
  const server = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/api/kernels') {
      for await (const part of request) info.kernel += part;
      response.end(JSON.stringify({ id: 'kernel' }));
    } else response.end('{}');
  });
  server.on('upgrade', (request, socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    if (++info.attempts <= info.retries) { socket.end('HTTP/1.1 503 Unavailable\r\nConnection: close\r\n\r\n'); return; }
    const url = new URL(request.url!, `http://${request.headers.host}`);
    const session = url.searchParams.get('session_id');
    info.token = url.searchParams.get('colab-runtime-proxy-token')!;
    expect(request.headers).toMatchObject({ authorization: 'Bearer proxy-private', 'x-colab-runtime-proxy-token': 'proxy-private',
      'x-colab-client-agent': 'colab-cli', origin: url.origin });
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let pending: Buffer = Buffer.alloc(0), parent = {};
    const authHeader = { msg_type: 'colab_request', msg_id: 'drive-auth', session, version: '5.3' };
    function send(type: string, content: object, channel = 'iopub', metadata = {}) {
      const incomingHeader = type === 'colab_request' ? authHeader : { msg_type: type };
      const bytes = Buffer.from(JSON.stringify({ header: incomingHeader, parent_header: parent, channel, metadata, content }));
      const header = bytes.length < 126 ? Buffer.from([129, bytes.length]) : Buffer.from([129, 126, bytes.length >> 8, bytes.length & 255]);
      socket.write(Buffer.concat([header, bytes]));
    }
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 2) {
        const length = pending[1] & 127;
        const offset = length < 126 ? 2 : length === 126 ? 4 : 10;
        if (pending.length < offset) return;
        const size = offset === 2 ? length : offset === 4 ? pending.readUInt16BE(2) : Number(pending.readBigUInt64BE(2));
        if (pending.length < offset + 4 + size) return;
        expect(pending[1] & 128).toBe(128);
        if (pending[0] === 136) { info.closed = true; socket.end(); return; }
        const payload = pending.subarray(offset + 4, offset + 4 + size);
        for (let index = 0; index < size; index++) payload[index] ^= pending[offset + index % 4];
        pending = pending.subarray(offset + 4 + size);
        const message = JSON.parse(payload.toString());
        info.session = message.header.session;
        expect(info.session).toBe(session);
        if (message.header.msg_type === 'input_reply') {
          const value = message.content.value;
          if (typeof value === 'string') info.input = Buffer.from(value, 'base64').toString();
          else {
            expect(value).toEqual({ type: 'colab_reply', colab_msg_id: 42 });
            expect(message.parent_header).toEqual(authHeader);
            info.authReplies++;
          }
        } else {
          parent = message.header;
          const code: string = message.content.code;
          codes.push(code);
          if (info.holdBootstrap && code.includes('STUDIO_READY')) continue;
          if (info.bootstrapError && code.includes('STUDIO_READY')) {
            send('stream', { text: 'ignored output\r\nSTUDIO_STAGE: pip_install\n' });
            send('error', { ename: 'RuntimeError', evalue: info.bootstrapError });
            send('execute_reply', { status: 'error' }, 'shell');
            send('status', { execution_state: 'idle' });
            continue;
          }
          if (code === readWatchdog) send('stream', { text: info.watchId });
          if (code.includes('drive.mount(')) {
            parent = { msg_id: 'unrelated' };
            send('stream', { text: 'STUDIO_STAGE: unrelated' });
            send('colab_request', { request: { authType: 'dfs_ephemeral' } }, 'stdin', { colab_msg_id: 42 });
            parent = message.header;
            continue;
          }
          if (code.includes('studio_sync()')) { send('input_request', {}, 'stdin'); continue; }
          const match = code.match(/extend\(base64.b64decode\('([^']+)'/);
          if (match) uploads.push(Buffer.from(match[1], 'base64'));
          if (code.includes('def studio_relay')) {
            const binary = code.includes('"/view?');
            const body = binary ? image : Buffer.from(JSON.stringify(stats));
            const lines = `STUDIO_HTTP [200,"${binary ? 'image/png' : 'application/json'}"]\nSTUDIO_DATA ${body.toString('base64')}\nSTUDIO_END ${body.length}\n`;
            for (const text of [lines.slice(0, 10), lines.slice(10)]) send('stream', { text, name: 'stdout' });
          }
          if (code.includes('print(found.group())')) send('stream', { text: 'https://mock.trycloudflare.com\n' });
        }
        send('execute_reply', { status: 'ok' }, 'shell');
        send('status', { execution_state: 'idle' });
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => { for (const socket of sockets) socket.destroy(); server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error();
  const base = `http://127.0.0.1:${address.port}`;
  const vm = { endpoint: 'existing', variant: 1, machineShape: 0, accelerator: 'L4',
    runtimeProxyInfo: { url: base, token: 'proxy-private' } };
  const bridge = mockBridge(async command => {
    calls.push(command);
    if (command === 'list-assignments') return { assignments: [vm] };
    if (command === 'usage') return { balance: 12, rate: 1.25 };
    if (command === 'drive-consent') {
      if (info.consent) throw new ColabError('CONSENT_REQUIRED', 403, 'https://accounts.google.com/consent?state=display-only', 'private-xsrf');
      return {};
    }
    if (command === 'unassign') return { unassigned: true };
    throw new Error('Unexpected command');
  });
  return { bridge, info, codes, calls, uploads, base, sockets, vm };
}
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const client = { client_id: 'owned-client', client_secret: 'private-client-value' };
const email = 'studio@example.org';
const another = 'other@example.org';
const config = backendSchema.parse({ type: 'colab_direct', id: 'colab_direct', name: 'Colab' }) as DirectBackend;
const account = { email, access_token: 'private-access', refresh_token: 'private-refresh', scopes: ['email'],
  expires_at: Date.now() + 3600000, updated_at: new Date().toISOString() };
const mockStore = () => new ColabSecretStore(temp(), 'linux');
async function seeded() {
  const secrets = mockStore();
  await secrets.update(data => {
    data.oauth_client = client;
    data.accounts[email] = account;
    data.accounts[another] = { ...account, email: another };
    data.active_account = email;
  });
  return secrets;
}
function mockBridge(run: (command: string, payload: Record<string, unknown>, options?: Parameters<ColabBridge['run']>[2]) => Promise<unknown>): ColabBridge {
  return { warmed: false, checkUv: async () => ({ available: true, installCommand: 'install' }), run: run as ColabBridge['run'] };
}
const managerFor = (bridge: ColabBridge, secrets: ColabSecretStore, policy?: Partial<ColabAssignPolicy>) => {
  const manager = new ColabRuntimeManager(new StudioStore(temp()), fetch, secrets, bridge, {}, policy);
  cleanup.push(() => manager.dispose());
  return manager;
};

it('defaults to L4, compares each endpoint field and contains no bundled OAuth identity', async () => {
  expect(config).toMatchObject({ accelerator: 'L4', high_mem: false, idle_shutdown_minutes: 30, transport: 'ws_tunnel' });
  expect(backendSchema.parse({ ...config, launch_profile: 'anime25d' })).toMatchObject({ launch_profile: 'krea2' });
  for (const [key, value] of Object.entries({ accelerator: 'T4', high_mem: true, model_source: 'hf_direct',
    transport: 'cloudflared', idle_shutdown_minutes: 0, proxy_url: 'http://localhost:8080', drive_models_root: '/other' })) {
    expect(sameBackendEndpoint(config, { ...config, [key]: value })).toBe(false);
  }
  const directory = new URL('../src/colab/', import.meta.url);
  for (const name of await readdir(directory)) {
    expect(await readFile(new URL(name, directory), 'utf8')).not.toMatch(/\d{6,}-[\w-]+\.apps\.googleusercontent\.com|\.colab-cli-oauth-config|colab-vscode/);
  }
});

it('accepts only credential-free proxy origins, including IPv6', () => {
  for (const proxy_url of ['', 'https://proxy', 'http://[::1]:8080/']) expect(backendSchema.safeParse({ ...config, proxy_url }).success).toBe(true);
  for (const proxy_url of ['http://user:pass@proxy', 'https://proxy?access_token=private', 'http://proxy/#secret',
    'http://proxy/path', 'http://proxy/..', 'http://proxy?', 'http://proxy#', 'socks://proxy']) {
    expect(backendSchema.safeParse({ ...config, proxy_url }).success).toBe(false);
  }
});

it('evicts stale secrets while retaining recently protected values', () => {
  protect('obsolete-value');
  for (let index = 0; index < 300; index++) protect(`rotated-${index}-value`, 'recent-value');
  expect(redactSecrets('obsolete-value recent-value rotated-299-value')).toBe('obsolete-value [redacted] [redacted]');
});

it('serializes independent writers, enforces file mode and rejects a broken DPAPI adapter', async () => {
  await Promise.all([mockStore().update(data => { data.oauth_client = client; }),
    mockStore().update(data => { data.rclone_config = 'private-rclone'; })]);
  expect(await mockStore().read()).toMatchObject({ oauth_client: client, rclone_config: 'private-rclone' });
  const path = join(temp(), 'colab_secrets.json');
  if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
  const bad = new ColabSecretStore(join(temp(), 'bad'), 'win32', () => { throw new Error('private-value'); });
  await expect(bad.update(data => { data.oauth_client = client; })).rejects.toThrow('Cannot update protected');
  expect(await readdir(join(temp(), 'bad'))).toEqual([]);
  await mockStore().update(data => { data.oauth_client = { obsolete: true }; });
  expect((await mockStore().read()).oauth_client).toEqual({ obsolete: true });
});

it('redacts registered secrets, email, encoded headers, fields and consent redirects', async () => {
  const secrets = await seeded();
  const rclone = '[personal]\ntype = drive\ntoken = {"access_token":"hidden"}\nroot_folder_id = private-folder';
  await secrets.update(data => { data.rclone_config = rclone; });
  expect(redactSecrets(rclone)).toBe('[redacted]');
  expect(redactSecrets(encodeURIComponent(rclone))).toBe('[redacted]');
  for (const value of ['Bearer hidden', 'access_token=hidden', '"refresh_token":"hidden"', 'client_secret: hidden',
    'xsrf_token=hidden', 'xsrf-token=hidden', '"xsrfToken":"hidden"', 'nbh=hidden',
    'X-Colab-Runtime-Proxy-Token: hidden', 'X-Goog-Colab-Token: hidden', '?colab-runtime-proxy-token=hidden',
    'unauthorized_redirect_uri=https://accounts.google.com/hidden', client.client_secret, email, account.refresh_token]) {
    for (const form of [value, encodeURIComponent(value), encodeURIComponent(encodeURIComponent(value))]) {
      expect(redactSecrets(form)).not.toMatch(/hidden|private-|example.org/);
    }
  }
});

it('completes PKCE via loopback and paste without silently changing the selected account', async () => {
  let verifier: unknown, current = email;
  const bridge = mockBridge(async (command, payload) => {
    if (command === 'auth-url') {
      verifier = payload.code_verifier;
      expect(payload.mode).toBe('loopback');
      return { auth_url: 'https://accounts.google.com/?state=' + payload.state, redirect_uri: payload.redirect_uri };
    }
    expect(command).toBe('exchange-code');
    expect(payload.code_verifier).toBe(verifier);
    expect(payload.include_drive_scope).toBe(current === email);
    return { ...account, email: current, expires_in: 3600 };
  });
  const manager = managerFor(bridge, mockStore());
  const login = await manager.beginLogin();
  const params = new URL(login.auth_url).searchParams;
  expect((await fetch(`${login.redirect_uri}?code=mock&state=bad`)).status).toBe(400);
  expect((await fetch(`${login.redirect_uri}?code=mock&state=${params.get('state')}`)).status).toBe(200);
  current = another;
  await manager.beginLogin(false);
  await manager.completeLogin('pasted-code');
  expect(await manager.state()).toMatchObject({ accounts: [email, another], active_account: email, uv_available: true });
  await manager.selectAccount(another);
  expect((await manager.state()).active_account).toBe(another);
  await manager.removeAccount(another);
  expect((await manager.state()).active_account).toBeUndefined();
  await manager.beginLogin(); manager.cancelLogin();
  await expect(manager.completeLogin('expired')).rejects.toThrow('LOGIN_EXPIRED');
});

it('falls back to remote login and reports preparation only while the cold bridge runs', async () => {
  const redirect_uri = 'https://accounts.google.com/remote';
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const run = vi.fn(async () => { await gate; return { auth_url: 'https://accounts.google.com/auth', redirect_uri }; });
  const manager = managerFor(mockBridge(run), mockStore());
  const listen = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(() => { throw new Error('unavailable'); });
  try {
    const pending = manager.beginLogin();
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith('auth-url', expect.objectContaining({ mode: 'remote' }),
      expect.objectContaining({ timeoutMs: 180000 })));
    expect(await manager.state()).toMatchObject({ bridge_preparing: true, phase: 'authorizing' });
    finish();
    expect((await pending).redirect_uri).toBe(redirect_uri);
    expect((await manager.state()).bridge_preparing).toBe(false);
  } finally { finish(); listen.mockRestore(); }
});

it('uses stdin, forwards the proxy, suppresses stderr and protects nested tokens', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const child = vi.mocked(spawn);
  child.mockImplementationOnce((_file, _args, options) => actual.spawn(process.execPath, ['-e', `
    let input = '';
    process.stdin.on('data', chunk => input += chunk).on('end', () => {
      console.error('noise');
      console.log(JSON.stringify({ ok: true, data: { assignments: [{ runtimeProxyInfo: { token: 'nested-proxy' } }],
        access_token: JSON.parse(input).access_token, refresh_token: 'nested-refresh', proxy: process.env.HTTPS_PROXY } }));
    });
  `], options));
  const bridge = createUvColabBridge();
  const proxyUrl = 'http://localhost:8080';
  expect(await bridge.run('usage', { access_token: 'stdin-access' }, { proxyUrl })).toMatchObject({ proxy: proxyUrl, access_token: 'stdin-access' });
  expect(child).toHaveBeenLastCalledWith('uv', ['run', '--with', 'google-colab-cli>=0.8.1,<1.0.0', 'python', '-X', 'utf8',
    resolveBridgeScriptPath(), 'usage'], expect.objectContaining({ windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
  expect(redactSecrets('stdin-access nested-refresh nested-proxy')).toBe('[redacted] [redacted] [redacted]');
  expect(bridge.warmed).toBe(true);
  expect((await bridge.checkUv()).available).toBe(true);
});

it('refreshes once and forwards the backend proxy to control commands', async () => {
  const secrets = await seeded();
  await secrets.update(data => { data.accounts[email].expires_at = 0; });
  const run = vi.fn().mockResolvedValueOnce({ access_token: 'rotated', refresh_token: 'renewed', expires_in: 3600 })
    .mockResolvedValueOnce({ endpoint: 'vm', accelerator: 'L4' }).mockResolvedValueOnce({ unassigned: true });
  const options = { proxyUrl: 'http://localhost:8080' };
  const api = new ColabProtocol(secrets, email, mockBridge(run), options.proxyUrl);
  await api.assign({ ...config, high_mem: true });
  await api.unassign('vm');
  expect(run.mock.calls).toEqual([
    ['refresh-token', { refresh_token: account.refresh_token, scopes: account.scopes }, options],
    ['assign', { access_token: 'rotated', accelerator: 'L4', high_mem: true }, { ...options, timeoutMs: 240000 }],
    ['unassign', { access_token: 'rotated', endpoint: 'vm' }, options],
  ]);
});

it('resolves the worker and fails closed before sending input to an unavailable uv', async () => {
  expect(resolveBridgeScriptPath()).toMatch(/colab_bridge.py$/);
  const bridge = createUvColabBridge({ executable: join(temp(), 'not-installed') });
  expect((await bridge.checkUv()).available).toBe(false);
  await expect(bridge.run('usage', {}, { proxyUrl: 'https://secret@proxy' })).rejects.toThrow('INVALID_PROXY');
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  vi.mocked(spawn).mockImplementationOnce((_file, _args, options) => actual.spawn(process.execPath, ['--version'], options));
  expect((await bridge.checkUv()).available).toBe(true);
  await expect(bridge.run('usage', {})).rejects.toThrow('UV_REQUIRED');
  expect((await bridge.checkUv()).available).toBe(false);
  await expect(managerFor(bridge, mockStore()).beginLogin()).rejects.toThrow('UV_REQUIRED');
  expect(bridge.warmed).toBe(false);
});

it('retries a transient kernel POST but sends DELETE only once', async () => {
  const mock = await peer();
  const fetcher = vi.fn(fetch).mockResolvedValueOnce(new Response('{}', { status: 503 }));
  const api = new ColabProtocol(mockStore(), email, mock.bridge, undefined, fetcher);
  const session = await api.attach({ endpoint: 'existing', runtimeProxyInfo: { url: mock.base, token: 'proxy-private' } });
  expect(mock.info.kernel).toBe('{"name":"python3"}');
  fetcher.mockResolvedValueOnce(new Response('{}', { status: 503 }));
  await session.destroy();
  expect(fetcher.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'POST', 'DELETE']);
});

it('rejects proxy query parameters before kernel creation', async () => {
  const fetcher = vi.fn();
  const api = new ColabProtocol(mockStore(), email, mockBridge(vi.fn()), undefined, fetcher);
  await expect(api.attach({ endpoint: 'vm', runtimeProxyInfo: { url: 'https://proxy.example.org/?foo=bar', token: 'proxy-test' } }))
    .rejects.toThrow('INVALID_PROXY');
  expect(fetcher).not.toHaveBeenCalled();
});

it('blocks account removal while assignment has not returned a VM', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const run = vi.fn().mockResolvedValueOnce({ assignments: [] }).mockImplementationOnce(async () => {
    await pending;
    throw new ColabError('TOO_MANY_ACTIVE_RUNTIMES', 412);
  });
  const manager = managerFor(mockBridge(run), await seeded());
  const start = manager.start();
  try {
    await vi.waitFor(() => expect(run.mock.calls[1]?.[0]).toBe('assign'));
    await expect(manager.removeAccount(email)).rejects.toThrow('STOP_FIRST');
  } finally { finish(); await start; }
});

it('refuses mismatched active GPUs and quota failures without retrying other accounts or GPUs', async () => {
  let occupied = true;
  const calls: string[] = [];
  const manager = managerFor(mockBridge(async command => {
    calls.push(command);
    if (command === 'list-assignments') return { assignments: occupied ? [
      { endpoint: 'busy', accelerator: 'T4' }, { endpoint: 'busy2', accelerator: 'T4' },
      { endpoint: 'cpu', variant: 0 }, { endpoint: 'other', accelerator: 'unknown-model' },
      { endpoint: 'gpu', accelerator: 'A100' },
    ] : [] };
    throw new ColabError('TOO_MANY_ACTIVE_RUNTIMES', 412);
  }), await seeded());
  const mismatch = (await manager.start()).actionable_error;
  expect(mismatch).toMatchObject({ code: 'GPU_MISMATCH', retry_with_accounts: [another], detected_gpus: ['T4', 'NONE', 'A100'] });
  expect(mismatch?.message).toMatch(/T4、CPU、A100/);
  expect(calls).toHaveLength(1);
  occupied = false;
  expect((await manager.start()).actionable_error).toMatchObject({ code: 'TOO_MANY_ACTIVE_RUNTIMES', retry_with_gpus: expect.arrayContaining(['T4']) });
  expect(calls).toHaveLength(3);
  expect((await manager.state()).active_account).toBe(email);
});

it('reports HTTP status and redacted detail for REQUEST_FAILED assign errors', async () => {
  const cases = [
    {
      status: 503,
      detail: 'Error 503 (Service Unavailable)!!1',
      log: 'assigning: REQUEST_FAILED (HTTP 503) — Error 503 (Service Unavailable)!!1',
      message: /暂时无法分配 L4（HTTP 503）/,
    },
    {
      status: 400,
      detail: `unsupported for ${account.access_token}`,
      log: 'assigning: REQUEST_FAILED (HTTP 400) — unsupported for [redacted]',
      message: /拒绝了 L4 请求（HTTP 400）：unsupported for \[redacted\]/,
    },
    {
      status: 429,
      detail: 'rate limit',
      log: 'assigning: REQUEST_FAILED (HTTP 429) — rate limit',
      message: /请求过于频繁（HTTP 429）/,
    },
  ];
  for (const item of cases) {
    const manager = managerFor(mockBridge(async command => {
      if (command === 'list-assignments') return { assignments: [] };
      throw new ColabError('REQUEST_FAILED', item.status, undefined, undefined, item.detail);
    }), await seeded(), { maxAttempts: 1 });
    const state = await manager.start();
    expect(state.logs).toContain(item.log);
    expect(state.actionable_error?.code).toBe('REQUEST_FAILED');
    expect(state.actionable_error?.message).toMatch(item.message);
    expect(JSON.stringify(state)).not.toContain(account.access_token);
  }
});

it('combines per-call and lifetime cancellation, including during token refresh', async () => {
  const secrets = await seeded();
  const run = vi.fn().mockResolvedValueOnce({ assignments: [] }).mockResolvedValueOnce({ assignment: null });
  const lifetime = new AbortController(), attempt = new AbortController(), check = new AbortController();
  const api = new ColabProtocol(secrets, email, mockBridge(run), undefined, fetch, lifetime.signal);
  await api.list(attempt.signal);
  await api.reconcileAssign(config, 'x'.repeat(44), { signal: check.signal });
  attempt.abort();
  expect(run.mock.calls[0][2].signal.aborted).toBe(true);
  expect(run.mock.calls[1][2].signal.aborted).toBe(false);
  await secrets.update(data => { data.accounts[email].expires_at = 0; });
  run.mockImplementationOnce((_command, _payload, { signal }) => untilAborted(signal));
  const refresh = new AbortController();
  const assigning = api.assign(config, refresh.signal);
  await vi.waitFor(() => expect(run.mock.calls.at(-1)?.[0]).toBe('refresh-token'));
  refresh.abort();
  await expect(assigning).rejects.toThrow('ABORTED');
  lifetime.abort();
  expect(run.mock.calls[1][2].signal.aborted).toBe(true);
  expect(run).toHaveBeenCalledTimes(3);
});

function untilAborted(signal?: AbortSignal) {
  return new Promise<never>((_, reject) => {
    if (!signal || signal.aborted) return reject(new Error('Missing live abort signal'));
    signal.addEventListener('abort', () => reject(new ColabError('ABORTED')), { once: true });
  });
}

it('shows headless retry progress, reconciles twice, and keeps one assignment ID through the next POST', async () => {
  const mock = await peer();
  let posts = 0;
  const run = vi.fn(async (command: string, payload: Record<string, unknown>, options?: Parameters<ColabBridge['run']>[2]) => {
    if (command === 'list-assignments') return { assignments: [] };
    if (command === 'reconcile-assign') return { assignment: null };
    if (command === 'assign') {
      if (++posts === 1) throw new ColabError('REQUEST_FAILED', 503, undefined, undefined, account.access_token);
      return mock.vm;
    }
    return mock.bridge.run(command, payload, options);
  });
  const manager = managerFor(mockBridge(run), await seeded(), { maxAttempts: 2, backoffsMs: [500], jitterRatio: 0 });
  const starting = manager.start(undefined, { model_source: 'hf_direct', high_mem: true });
  await vi.waitFor(() => expect(run.mock.calls[2]?.[0]).toBe('reconcile-assign'));
  const state = await manager.snapshot();
  expect(state.phase).toBe('assigning');
  expect(state.assign_progress).toEqual({ mode: 'headless', attempt: 1, max_attempts: 2, elapsed_sec: 0,
    last_status: 503, next_retry_in_sec: 1 });
  const nbh = run.mock.calls[1][1].nbh;
  expect(nbh).toMatch(/^[A-Za-z0-9_.-]{44}$/);
  expect(JSON.stringify(state)).not.toContain(String(nbh));
  expect(JSON.stringify(state)).not.toContain(account.access_token);
  const ready = await starting;
  expect(ready.phase).toBe('ready');
  expect(ready.assign_progress).toBeUndefined();
  expect(ready.logs).toEqual(expect.arrayContaining(['assigning: attempt 1/2', 'assigning: HTTP 503, retry in 1s', 'assigning: attempt 2/2']));
  expect(run.mock.calls.slice(0, 5).map(([command]) => command)).toEqual(['list-assignments', 'assign', 'reconcile-assign', 'reconcile-assign', 'assign']);
  for (const [command, payload, options] of run.mock.calls.slice(1, 5)) {
    expect(payload).toMatchObject({ nbh, accelerator: 'L4', high_mem: true });
    if (command === 'assign') {
      expect(payload.single_attempt).toBe(true);
      expect(options?.timeoutMs).toBe(130_000);
    } else expect(payload.cleanup).toBe(false);
  }
});

it.each([1, 2])('adopts a late VM on reconciliation %i without another POST or release', async foundOn => {
  const mock = await peer();
  let checks = 0, posts = 0;
  const manager = managerFor(mockBridge(async (command, payload) => {
    if (command === 'list-assignments') return { assignments: [] };
    if (command === 'assign') { posts++; throw new ColabError('CONNECTION_FAILED'); }
    if (command === 'reconcile-assign') return { assignment: ++checks === foundOn ? mock.vm : null };
    return mock.bridge.run(command, payload);
  }), await seeded(), { backoffsMs: [1], jitterRatio: 0 });
  expect((await manager.start(undefined, { model_source: 'hf_direct' })).phase).toBe('ready');
  expect([posts, checks]).toEqual([1, foundOn]);
  expect(mock.calls).not.toContain('unassign');
});

it('bounds a blocked POST by the overall budget and checks for a late VM before giving up', async () => {
  const mock = await peer();
  const calls: string[] = [];
  const manager = managerFor(mockBridge(async (command, payload, options) => {
    calls.push(command);
    if (command === 'list-assignments') return { assignments: [] };
    if (command === 'assign') return untilAborted(options?.signal);
    if (command === 'reconcile-assign' && !payload.cleanup && !options?.signal?.aborted) return { assignment: mock.vm };
    return mock.bridge.run(command, payload);
  }), await seeded(), { maxDurationMs: 100 });
  const ready = await manager.start(undefined, { model_source: 'hf_direct' });
  expect(ready.phase).toBe('ready');
  expect(calls).toEqual(['list-assignments', 'assign', 'reconcile-assign', 'usage']);
});

it.each([400, 401, 403, 412, 429, 0])('does not reconcile or retry terminal assignment failure %i', async status => {
  const code = status === 412 ? 'TOO_MANY_ACTIVE_RUNTIMES' : status ? 'REQUEST_FAILED' : 'ABORTED';
  const run = vi.fn().mockResolvedValueOnce({ assignments: [] }).mockRejectedValue(new ColabError(code, status));
  const manager = managerFor(mockBridge(run), await seeded(), { backoffsMs: [1] });
  const state = await manager.start();
  expect(state.actionable_error?.code).toBe(code);
  expect(state.actionable_error?.can_adopt_web).toBeUndefined();
  expect(run.mock.calls.map(([command]) => command)).toEqual(['list-assignments', 'assign']);
});

it.each([502, 503, 504, 'CONNECTION_FAILED', 'BRIDGE_TIMEOUT'])('offers web adoption after exhausting %s retries', async failure => {
  let posts = 0;
  const manager = managerFor(mockBridge(async command => {
    if (command === 'list-assignments') return { assignments: [] };
    if (command === 'reconcile-assign') return { assignment: null };
    posts++;
    throw typeof failure === 'number' ? new ColabError('REQUEST_FAILED', failure) : new ColabError(failure);
  }), await seeded(), { maxAttempts: 2, backoffsMs: [1], jitterRatio: 0 });
  const state = await manager.start();
  expect(posts).toBe(2);
  expect(state.phase).toBe('error');
  expect(state.assign_progress).toBeUndefined();
  expect(state.actionable_error).toMatchObject({ can_adopt_web: true, message: expect.stringContaining('网页开卡并接管') });
  expect(state.actionable_error?.message).toContain('/tun/m/assign');
});

it.each(['bridge', 'backoff'])('cancels during a long %s and only cleans up that headless assignment', async stage => {
  let nbh: unknown, blocked = false, aborted = false;
  const cleanups: unknown[] = [];
  const manager = managerFor(mockBridge(async (command, payload, options) => {
    if (command === 'list-assignments') return { assignments: [] };
    if (command === 'assign') {
      nbh = payload.nbh;
      if (stage === 'backoff') throw new ColabError('REQUEST_FAILED', 408);
      blocked = true;
      try { return await untilAborted(options?.signal); } finally { aborted = true; }
    }
    if (command === 'reconcile-assign' && blocked) {
      cleanups.push([payload.nbh, payload.cleanup, options?.signal?.aborted]);
      return { assignment: { endpoint: 'late' } };
    }
    if (command === 'unassign') {
      cleanups.push(payload.endpoint);
      return { unassigned: true };
    }
    blocked = true;
    return { assignment: null };
  }), await seeded(), { backoffsMs: [60_000], jitterRatio: 0, cleanupBackoffsMs: [0] });
  const starting = manager.start();
  await vi.waitFor(() => expect(blocked).toBe(true));
  const state = await manager.stopRuntime();
  expect(state.phase).toBe('idle');
  expect(state.assign_progress).toBeUndefined();
  expect(state.actionable_error).toBeUndefined();
  expect(aborted).toBe(stage === 'bridge');
  await starting;
  expect(cleanups).toEqual([[nbh, false, false], 'late']);
  expect(state.logs.join(' ')).not.toMatch(/ABORTED|COLAB_FAILED/);
});

it('owns late cleanup until unassign finishes and skips an intervening superseded start', async () => {
  const mock = await peer();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  let nbh: unknown, checks = 0;
  const manager = managerFor(mockBridge(async (command, payload, options) => {
    if (command === 'list-assignments') {
      events.push('list');
      return { assignments: nbh ? [mock.vm] : [] };
    }
    if (command === 'assign') {
      nbh = payload.nbh;
      return untilAborted(options?.signal);
    }
    if (command === 'reconcile-assign') {
      events.push(payload.nbh === nbh && !payload.cleanup ? 'check' : 'unsafe');
      return { assignment: ++checks === 2 ? { endpoint: 'late' } : null };
    }
    if (command === 'unassign') {
      events.push('release ' + payload.endpoint);
      await release.promise;
      events.push('released');
      return { unassigned: true };
    }
    return mock.bridge.run(command, payload);
  }), await seeded(), { cleanupBackoffsMs: [0, 5, 5] });
  const first = manager.start();
  await vi.waitFor(() => expect(nbh).toBeTruthy());
  const stop = manager.stopRuntime().then(state => { events.push('stopped'); return state; });
  try {
    await vi.waitFor(() => expect(events).toContain('release late'));
    const superseded = manager.start(config.id, { accelerator: 'A100' });
    const next = manager.start(config.id, { model_source: 'hf_direct' });
    // A state read is a barrier for the two queued requests, even while cleanup is held.
    await manager.state(config.id);
    expect(events).toEqual(['list', 'check', 'check', 'release late']);
    release.resolve();
    expect((await stop).phase).toBe('idle');
    await Promise.all([first, superseded]);
    expect((await next).phase).toBe('ready');
    expect(events).toEqual(['list', 'check', 'check', 'release late', 'released', 'stopped', 'list']);
  } finally { release.resolve(); }
});

it('bounds cancellation cleanup even when the reconciliation request stalls', async () => {
  let posted = false, timedOut = false;
  const manager = managerFor(mockBridge(async (command, _payload, options) => {
    if (command === 'list-assignments') return { assignments: [] };
    if (command === 'assign') { posted = true; return untilAborted(options?.signal); }
    try { return await untilAborted(options?.signal); } finally { timedOut = true; }
  }), await seeded(), { cleanupBackoffsMs: [0, 1], cleanupTimeoutMs: 60 });
  const first = manager.start();
  await vi.waitFor(() => expect(posted).toBe(true));
  expect((await manager.stopRuntime(undefined, { cancelOnly: true })).phase).toBe('idle');
  expect(timedOut).toBe(true);
  await first;
});

it('lets another backend adopt during backoff and protects its VM from cancellation cleanup', async () => {
  const mock = await peer();
  const second = 'colab_second';
  await new StudioStore(temp()).updateRegistry(registry => {
    registry.backends.push({ ...config, id: second, name: 'Second' });
  });
  let lists = 0, checks = 0;
  const manager = managerFor(mockBridge(async (command, payload) => {
    if (command === 'list-assignments') return { assignments: ++lists === 1 ? [] : [mock.vm] };
    if (command === 'assign') throw new ColabError('REQUEST_FAILED', 503);
    if (command === 'reconcile-assign') return { assignment: ++checks === 1 ? null : mock.vm };
    return mock.bridge.run(command, payload);
  }), await seeded(), { backoffsMs: [60_000], jitterRatio: 0, cleanupBackoffsMs: [0] });
  const first = manager.start(config.id);
  try {
    await vi.waitFor(async () => expect((await manager.state(config.id)).assign_progress?.next_retry_in_sec).toBeGreaterThan(0));
    expect(await readdir(temp())).not.toContain('.colab-assignment.lock');
    const ready = await manager.adoptWebRuntime(second, { wait: false, model_source: 'hf_direct' });
    expect(ready.phase).toBe('ready');
    expect((await manager.stopRuntime(config.id)).phase).toBe('idle');
    expect(checks).toBe(2);
    expect(mock.calls).not.toContain('unassign');
    expect(await manager.state(second)).toMatchObject({ phase: 'ready', endpoint: ready.endpoint });
  } finally { await manager.stopRuntime(config.id); await first; }
});

it('rechecks endpoint ownership when a headless POST returns after another backend adopted it', async () => {
  const mock = await peer();
  const second = 'colab_second';
  await new StudioStore(temp()).updateRegistry(registry => { registry.backends.push({ ...config, id: second }); });
  const posted = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let lists = 0;
  const manager = managerFor(mockBridge(async (command, payload) => {
    if (command === 'list-assignments') return { assignments: ++lists === 1 ? [] : [mock.vm] };
    if (command === 'assign') { posted.resolve(); await finish.promise; return mock.vm; }
    return mock.bridge.run(command, payload);
  }), await seeded());
  const first = manager.start(config.id);
  await posted.promise;
  try {
    expect(await readdir(temp())).not.toContain('.colab-assignment.lock');
    expect((await manager.adoptWebRuntime(second, { wait: false, model_source: 'hf_direct' })).phase).toBe('ready');
  } finally { finish.resolve(); }
  expect((await first).actionable_error?.code).toBe('ALREADY_ATTACHED');
  await manager.stopRuntime(config.id);
  expect(mock.calls).toEqual(['usage']);
});

it('keeps the mismatch account and never assigns or waits if its matching VM disappears', async () => {
  const secrets = await seeded();
  await secrets.update(data => { data.accounts[another].access_token = 'account-b-access'; });
  const run = vi.fn().mockResolvedValueOnce({ assignments: [{ endpoint: 'b', accelerator: 'T4' }] })
    .mockResolvedValueOnce({ assignments: [] }).mockResolvedValueOnce({ assignments: [{ endpoint: 'other', accelerator: 'A100' }] });
  const manager = managerFor(mockBridge(run), secrets);
  const mismatch = await manager.start(undefined, { account: another });
  expect(mismatch.active_account).toBe(email);
  expect(mismatch.actionable_error).toMatchObject({ code: 'GPU_MISMATCH', detected_account: another, detected_gpus: ['T4'] });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await manager.adoptWebRuntime(undefined, { account: mismatch.actionable_error?.detected_account,
      accelerator: 'T4', wait: false, adopt_only: true });
    expect(result).toMatchObject({ phase: 'error', actionable_error: { code: 'RUNTIME_MISSING' } });
    expect(result.logs).not.toContain('waiting_web_runtime');
    expect(result.runtime).toBeUndefined();
  }
  expect(run.mock.calls.map(([name, payload]) => [name, payload.access_token])).toEqual(
    Array(3).fill(['list-assignments', 'account-b-access']));
});

it('rejects ambiguous or unknown web runtimes before attach, including duplicate exact matches', async () => {
  const t4 = { endpoint: 'a', accelerator: 'T4' };
  const run = vi.fn().mockResolvedValueOnce({ assignments: [t4, { endpoint: 'b', accelerator: 'A100' }] })
    .mockResolvedValueOnce({ assignments: [t4, { ...t4, endpoint: 'b' }] })
    .mockResolvedValueOnce({ assignments: [{ endpoint: 'c', accelerator: 'UNKNOWN' }] })
    .mockResolvedValueOnce({ assignments: [{ endpoint: 'd', variant: 1 }] });
  const manager = managerFor(mockBridge(run), await seeded());
  const ambiguous = await manager.adoptWebRuntime(undefined, { wait: false });
  expect(ambiguous.actionable_error).toMatchObject({ code: 'AMBIGUOUS_RUNTIME', detected_gpus: ['T4', 'A100'] });
  expect(ambiguous.actionable_error?.message).toMatch(/T4.*A100/);
  expect((await manager.adoptWebRuntime(undefined, { wait: false, accelerator: 'T4', adopt_only: true })).actionable_error?.code)
    .toBe('AMBIGUOUS_RUNTIME');
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await manager.adoptWebRuntime(undefined, { wait: false, accelerator: 'L4' });
    expect(result.actionable_error?.code).toBe('UNKNOWN_ACCELERATOR');
    expect(result.runtime).toBeUndefined();
  }
  expect(run.mock.calls.map(([name]) => name)).toEqual(Array(4).fill('list-assignments'));
});

it('expires a provisional web probe on snapshot without expiring an active poll', async () => {
  const manager = managerFor(mockBridge(async () => ({ assignments: [] })), await seeded(),
    { webProbeExpiryMs: 30, webPollIntervalMs: 10 });
  expect((await manager.adoptWebRuntime(undefined, { wait: false })).phase).toBe('waiting_web_runtime');
  await vi.waitFor(async () => expect((await manager.snapshot()).phase).toBe('idle'));
  expect((await manager.state()).assign_progress).toBeUndefined();
  await manager.adoptWebRuntime(undefined, { wait: false });
  const waiting = manager.adoptWebRuntime(undefined, { wait: true });
  await vi.waitFor(async () => expect((await manager.state()).assign_progress?.attempt).toBeGreaterThan(4));
  expect((await manager.stopRuntime(undefined, { cancelOnly: true })).phase).toBe('idle');
  await waiting;
});

it('adopts a single known web GPU and requires a unique explicit match among multiple VMs', async () => {
  const mock = await peer();
  const releases: unknown[] = [];
  const manager = managerFor(mockBridge(async (command, payload) => {
    if (command === 'list-assignments') {
      const t4 = { ...mock.vm, endpoint: 't4', accelerator: 'T4' };
      return { assignments: releases.length ? [{ ...mock.vm, endpoint: 'cpu', accelerator: 'NONE' }, t4, mock.vm] : [t4] };
    }
    if (command === 'unassign') releases.push(payload.endpoint);
    return mock.bridge.run(command, payload);
  }), await seeded());
  const ready = await manager.adoptWebRuntime(undefined, { wait: false, accelerator: 'L4', model_source: 'hf_direct' });
  expect(ready).toMatchObject({ phase: 'ready', runtime: 'Colab T4' });
  expect(ready.logs.join(' ')).toMatch(/adopted_web_runtime: T4.*可关闭网页标签/);
  expect(mock.codes.join('')).toContain('STUDIO_IDLE_SHUTDOWN');
  expect((await manager.adoptWebRuntime()).actionable_error?.code).toBe('STOP_FIRST');
  expect(await manager.stopRuntime(undefined, { cancelOnly: true })).toMatchObject({ phase: 'ready', endpoint: ready.endpoint });
  expect(releases).toEqual([]);
  await manager.stopRuntime();
  expect(await manager.adoptWebRuntime(undefined, { accelerator: 'L4' })).toMatchObject({ phase: 'needs_drive_consent', runtime: 'Colab L4' });
  expect((await manager.adoptWebRuntime()).actionable_error?.code).toBe('STOP_FIRST');
  expect((await manager.stopRuntime(undefined, { cancelOnly: true })).phase).toBe('needs_drive_consent');
  await manager.stopRuntime();
  expect(releases).toEqual(['t4', 'existing']);
  expect(mock.calls).not.toContain('assign');
});

it('returns a web probe immediately, then polls until a different GPU appears and bootstraps it', async () => {
  const mock = await peer();
  let available = false, polls = 0;
  const manager = managerFor(mockBridge(async (command, payload) => {
    if (command === 'list-assignments') {
      if (++polls === 2) throw new ColabError('REQUEST_FAILED', 503);
      return { assignments: available ? [{ ...mock.vm, accelerator: 'A100' }] : [] };
    }
    return mock.bridge.run(command, payload);
  }), await seeded(), { webPollIntervalMs: 10 });
  const options = { accelerator: 'L4', model_source: 'hf_direct' } as const;
  const probe = await manager.adoptWebRuntime(undefined, { ...options, wait: false });
  expect(probe.phase).toBe('waiting_web_runtime');
  expect(probe.assign_progress).toEqual({ mode: 'web_wait', attempt: 0, max_attempts: 0, elapsed_sec: 0 });
  const pending = manager.adoptWebRuntime(undefined, { ...options, wait: true });
  await vi.waitFor(async () => expect((await manager.snapshot()).assign_progress?.attempt).toBeGreaterThan(1));
  available = true;
  const ready = await pending;
  expect(ready).toMatchObject({ phase: 'ready', runtime: 'Colab A100' });
  expect(ready.assign_progress).toBeUndefined();
  expect(ready.logs).toContain('waiting_web_runtime: HTTP 503');
  expect(ready.logs.slice(-3)).toEqual(['attaching', 'bootstrapping', 'ready']);
  expect(mock.calls).toEqual(['usage']);
});

it('rejects adoption during bootstrap without waiting on the startup queue or replacing the VM', async () => {
  const mock = await peer();
  mock.info.holdBootstrap = true;
  const manager = managerFor(mock.bridge, await seeded());
  const starting = manager.adoptWebRuntime(undefined, { model_source: 'hf_direct' });
  await vi.waitFor(() => expect(mock.codes.join('')).toContain('STUDIO_READY'));
  const blocked = await manager.adoptWebRuntime(undefined, { wait: false, account: another });
  expect(blocked).toMatchObject({ phase: 'bootstrapping', active_account: email, actionable_error: { code: 'STOP_FIRST' } });
  expect(await manager.stopRuntime(undefined, { cancelOnly: true })).toMatchObject({ phase: 'bootstrapping', runtime: 'Colab L4' });
  expect(mock.calls).not.toContain('unassign');
  expect((await manager.stopRuntime()).phase).toBe('idle');
  await starting;
  expect(mock.calls).toEqual(['list-assignments', 'usage', 'unassign']);
});

it('switches from an in-flight headless POST to web adoption without cleaning up the newly visible VM', async () => {
  const mock = await peer();
  let entered = false, aborted = false;
  const calls: string[] = [];
  const manager = managerFor(mockBridge(async (command, payload, options) => {
    calls.push(command);
    if (command === 'list-assignments') return { assignments: aborted ? [mock.vm] : [] };
    if (command === 'assign') {
      entered = true;
      try { return await untilAborted(options?.signal); } finally { aborted = true; }
    }
    return mock.bridge.run(command, payload);
  }), await seeded());
  const pending = manager.start();
  await vi.waitFor(() => expect(entered).toBe(true));
  const next = await manager.adoptWebRuntime(undefined, { wait: false, model_source: 'hf_direct' });
  await pending;
  expect(next.phase).toBe('ready');
  expect(calls).toEqual(['list-assignments', 'assign', 'list-assignments', 'usage']);
});

it('interrupts a blocked web poll on replacement and on stop without assigning or releasing anything', async () => {
  let polls = 0, aborted = 0;
  const manager = managerFor(mockBridge(async (command, _payload, options) => {
    if (command !== 'list-assignments') throw new Error('unexpected write');
    polls++;
    try { return await untilAborted(options?.signal); } finally { aborted++; }
  }), await seeded());
  const first = manager.adoptWebRuntime();
  await vi.waitFor(() => expect(polls).toBe(1));
  const second = manager.adoptWebRuntime();
  await vi.waitFor(() => expect(polls).toBe(2));
  const state = await manager.stopRuntime(undefined, { cancelOnly: true });
  await Promise.all([first, second]);
  expect(aborted).toBe(2);
  expect(state.phase).toBe('idle');
  expect(state.assign_progress).toBeUndefined();
  expect(state.actionable_error).toBeUndefined();
});

it('times out an empty web wait with an actionable retry', async () => {
  const run = vi.fn().mockResolvedValue({ assignments: [] });
  const manager = managerFor(mockBridge(run), await seeded(), { webPollIntervalMs: 5, webWaitTimeoutMs: 100 });
  const result = await manager.adoptWebRuntime();
  expect(result).toMatchObject({ phase: 'error', actionable_error: {
    code: 'WEB_RUNTIME_TIMEOUT', can_adopt_web: true, message: expect.stringContaining('超时'),
  } });
  expect(result.assign_progress).toBeUndefined();
  expect(new Set(run.mock.calls.map(([command]) => command))).toEqual(new Set(['list-assignments']));
});

it('checks expiry even after a failed queue poll and attempts independent VM release after cleanup', () => {
  const script = watchdog(2).replaceAll('\\n', '\n');
  expect(script).toContain('except Exception:\n        pass\n    if time.monotonic() - last_activity >= 120:');
  expect(script).toMatch(/for service in \('comfy', 'tunnel'\):[\s\S]*studio_stop\(service\)[\s\S]*STUDIO_IDLE_SHUTDOWN[\s\S]*try:\s+from google.colab import runtime\s+runtime.unassign\(\)\s+except Exception:\s+pass/);
});

it('generates notebook-aligned profiles, RAM-only sync and an optional cloud watchdog', () => {
  expect(watchdog(0)).toBe('');
  expect(watchdog(2)).toContain('>= 120');
  expect(watchdog(2)).toContain('STUDIO_IDLE_SHUTDOWN');
  const krea = bootstrap({ ...config, launch_profile: 'krea2', model_source: 'rclone_fallback' });
  expect(krea).not.toMatch(/ComfyUI_IPAdapter_plus|STUDIO_NEEDS_SDXL/);
  for (const stage of ['model_source', 'comfyui_repo', 'pip_install', 'download {relative}']) {
    expect(krea).toContain(`STUDIO_STAGE: ${stage}', flush=True)`);
  }
  for (const script of [krea, launch(config)]) {
    for (const expected of ['STUDIO_STAGE: start_comfyui', '--disable-auto-launch', '--disable-all-custom-nodes', '--disable-partner-nodes']) {
      expect(script).toContain(expected);
    }
  }
  for (const expected of ['comfy-kitchen', '13492686496',
    'st_size != expected', '/dev/shm', 'finally:', 'os.unlink(name)', 'fp8_matrix_mult', 'cublas_ops', '8188/queue']) expect(krea).toContain(expected);
  expect(bootstrap(config)).toContain("drive.mount('/content/drive')");
  expect(bootstrap({ ...config, model_source: 'hf_direct', idle_shutdown_minutes: 0 })).not.toMatch(/drive.mount|STUDIO_IDLE_SHUTDOWN|rclone/);
});

it('reports the failing stage and redacted Jupyter exception in logs and the actionable error', async () => {
  const mock = await peer();
  mock.info.bootstrapError = `pip exited 1: ${account.access_token}`;
  const manager = managerFor(mock.bridge, await seeded());
  const state = await manager.start(undefined, { model_source: 'hf_direct' });
  expect(state.actionable_error).toMatchObject({ code: 'CELL_FAILED', message: 'Colab cell failed: RuntimeError: pip exited 1: [redacted]' });
  expect(state.logs).toContain('STUDIO_STAGE: pip_install');
  expect(state.logs).toContain('[error] RuntimeError: pip exited 1: [redacted]');
  expect(JSON.stringify(state)).not.toMatch(/private-access|ignored output/);
});

it.each(['dfs_ephemeral', 'unsupported'])('handles unparented Colab auth requests for %s', async authType => {
  const mock = await peer();
  const channel = await connectChannel(mock.base, 'proxy-private');
  const session = new JupyterSession(channel);
  const send = vi.spyOn(channel, 'send').mockImplementation(() => {});
  const authorize = vi.fn(async () => {});
  const stream = vi.fn();
  const task = session.execute('drive.mount()', { authorize, stream, timeout: 1000 });
  await Promise.resolve();
  const header = { msg_type: 'colab_request', msg_id: 'drive-request', version: '5.3' };
  const request = { header, parent_header: {}, channel: null, metadata: { colab_msg_id: 42, colab_request_type: null },
    content: { request: { authType }, text: null } };
  channel.receive?.(request);
  channel.receive?.(request);
  if (authType !== 'dfs_ephemeral') {
    await expect(task).rejects.toThrow('AUTH_NOT_ALLOWED');
    expect(authorize).not.toHaveBeenCalled();
    return;
  }
  const parent_header = (send.mock.calls[0][0] as { header: object }).header;
  channel.receive?.({ header: { msg_type: 'execute_reply' }, parent_header, content: { status: 'ok' } });
  channel.receive?.({ header: { msg_type: 'status' }, parent_header, content: { execution_state: 'idle' } });
  await task;
  expect(authorize).toHaveBeenCalledOnce();
  expect(stream.mock.calls).toEqual([['STUDIO_STAGE: drive_auth\n', 'stdout'], ['STUDIO_STAGE: drive_auth_ok\n', 'stdout']]);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0]).toMatchObject({ parent_header: header, header: { msg_type: 'input_reply' },
    content: { value: { type: 'colab_reply', colab_msg_id: 42 } } });
});

it.each(['retry_drive', 'fallback_rclone', 'fallback_hf'] as const)('pauses for consent, then follows only %s', async mode => {
  const mock = await peer();
  const run = vi.spyOn(mock.bridge, 'run');
  const manager = managerFor(mock.bridge, await seeded());
  const paused = await manager.start();
  expect(paused).toMatchObject({ phase: 'needs_drive_consent', consent_url: 'https://accounts.google.com/consent?state=display-only' });
  expect(JSON.stringify(paused.logs)).not.toContain('display-only');
  expect(JSON.stringify(paused)).not.toMatch(/private-xsrf|xsrf_token|driveToken/);
  expect(redactSecrets('private-xsrf')).toBe('[redacted]');
  expect(mock.codes).toHaveLength(0);
  if (mode === 'fallback_rclone') {
    expect((await manager.continueAfterDriveConsent(undefined, mode)).actionable_error?.code).toBe('RCLONE_REQUIRED');
    await manager.saveRcloneConfig('private-rclone');
  }
  mock.info.consent = false;
  const ready = await manager.continueAfterDriveConsent(undefined, mode);
  expect(ready.phase).toBe('ready');
  expect(ready.consent_url).toBeUndefined();
  expect(mock.info.authReplies).toBe(mode === 'retry_drive' ? 1 : 0);
  expect(ready.logs.includes('STUDIO_STAGE: drive_auth')).toBe(mode === 'retry_drive');
  expect(ready.logs).not.toContain('STUDIO_STAGE: unrelated');
  expect(JSON.stringify(ready)).not.toMatch(/private-xsrf|xsrf_token|driveToken/);
  const driveCalls = run.mock.calls.filter(([command]) => command === 'drive-consent').map(([, payload]) => payload);
  const precheck = { access_token: account.access_token, endpoint: 'existing', propagate: false };
  expect(driveCalls).toEqual(mode === 'retry_drive'
    ? [precheck, { ...precheck, propagate: true, xsrf_token: 'private-xsrf' }] : [precheck]);
  expect(mock.info.input).toBe(mode === 'fallback_rclone' ? 'private-rclone' : '');
  expect(mock.codes.join('')).not.toContain('private-rclone');
  expect(mock.calls).not.toContain('assign');
  expect(mock.calls).not.toContain('/consent');
  for (const file of ['studio_registry.json', 'backend_status.json']) {
    expect(await readFile(join(temp(), file), 'utf8')).not.toMatch(/example.org|display-only|private-|proxy-private/);
  }
});

it('relays JSON and binary over authenticated WS, switches and restarts without releasing, then stops', async () => {
  const mock = await peer();
  mock.info.retries = 2;
  const manager = managerFor(mock.bridge, await seeded());
  const ready = await manager.start(undefined, { model_source: 'hf_direct' });
  expect(ready).toMatchObject({ phase: 'ready', balance: 12, burn_rate: 1.25 });
  expect(mock.info).toMatchObject({ attempts: 3, token: 'proxy-private', kernel: '{"name":"python3"}' });
  expect(await (await fetch(`${ready.endpoint}/system_stats`)).json()).toEqual(stats);
  expect((await fetch(`${ready.endpoint}/upload/image`, { method: 'POST', body: image })).status).toBe(200);
  expect(Buffer.concat(mock.uploads)).toEqual(image);
  expect(Buffer.from(await (await fetch(`${ready.endpoint}/view?filename=test.png`)).arrayBuffer())).toEqual(image);
  expect((await fetch(`${ready.endpoint}/forbidden`)).status).toBe(403);
  expect((await fetch(`${ready.endpoint}/view?filename=%2e%2e%2Fsecret`)).status).toBe(403);
  expect((await fetch(`${ready.endpoint}/view?subfolder=%252e%252e%252fsecret`)).status).toBe(403);
  expect((await manager.restartComfyUI()).phase).toBe('ready');
  const saved = async () => (await new StudioStore(temp()).initialize()).registry.backends.find(item => item.id === config.id);
  expect(await manager.switchTransport(undefined, 'cloudflared')).toMatchObject({ transport: 'cloudflared', endpoint: 'https://mock.trycloudflare.com' });
  expect(await saved()).toMatchObject({ transport: 'cloudflared' });
  expect(await manager.switchTransport(undefined, 'ws_tunnel')).toMatchObject({ transport: 'ws_tunnel', endpoint: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) });
  expect(await saved()).toMatchObject({ transport: 'ws_tunnel' });
  expect(mock.codes.at(-1)).toBe(stopTunnel);
  expect(mock.calls.some(path => path.includes('unassign'))).toBe(false);
  expect((await manager.stopRuntime()).phase).toBe('idle');
  expect(mock.calls.filter(path => path.includes('unassign'))).toHaveLength(1);
  expect((await new StudioStore(temp()).initialize()).backendStatuses.colab_direct).toMatchObject({ source: 'colab_direct', status: 'stopped', burn_rate: '0.00/hr' });
  await expect(fetch(`${ready.endpoint}/queue`)).rejects.toThrow();
});

it('interrupts a blocked bootstrap and releases the VM without waiting for the cell', async () => {
  const mock = await peer();
  mock.info.holdBootstrap = true;
  const manager = managerFor(mock.bridge, await seeded());
  const starting = manager.start(undefined, { model_source: 'hf_direct' });
  await vi.waitFor(() => expect(mock.codes.join('')).toContain('STUDIO_READY'));
  expect(manager.hasActiveRuntime(config.id)).toBe(true);
  expect((await manager.stopRuntime()).phase).toBe('idle');
  await starting;
  expect(manager.hasActiveRuntime(config.id)).toBe(false);
  expect(mock.calls.filter(path => path.includes('unassign'))).toHaveLength(1);
});

it('retains the VM owner when a different account is selected or rejected', async () => {
  const mock = await peer();
  const manager = managerFor(mock.bridge, await seeded());
  await manager.refresh();
  await manager.selectAccount(another);
  expect(await manager.start(undefined, { account: another })).toMatchObject({ active_account: email, actionable_error: { code: 'STOP_FIRST' } });
});

it('resumes local marker checks for the existing watchdog on reattach', async () => {
  const mock = await peer();
  mock.info.watchId = '12345678-1234-1234-1234-123456789abc';
  const manager = managerFor(mock.bridge, await seeded());
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  try {
    expect((await manager.refresh()).phase).toBe('ready');
    await vi.advanceTimersByTimeAsync(30000);
  } finally { vi.useRealTimers(); }
  await vi.waitFor(() => expect(mock.codes.join('')).toContain('STUDIO_IDLE_SHUTDOWN' + mock.info.watchId));
  expect(mock.codes.join('')).not.toContain("studio_spawn('watch'");
});

it('refresh attaches without assignment, and disposal closes only local resources', async () => {
  const mock = await peer();
  const manager = managerFor(mock.bridge, await seeded());
  const state = await manager.refresh();
  expect(state.phase).toBe('ready');
  expect(mock.codes).toContain(stopTunnel);
  expect(mock.codes.join('')).toContain("studio_spawn('watch'");
  manager.dispose();
  await expect(fetch(`${state.endpoint}/queue`)).rejects.toThrow();
  expect(mock.calls).toEqual(['list-assignments', 'usage']);
});

it('routes kernel creation and deletion through a local CONNECT proxy', async () => {
  const mock = await peer();
  const proxy = createServer();
  const authorities: string[] = [];
  proxy.on('connect', (request, downstream) => {
    authorities.push(request.url!);
    const upstream = connect(Number(new URL(mock.base).port), '127.0.0.1', () => {
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      downstream.pipe(upstream).pipe(downstream);
    });
    cleanup.push(() => { upstream.destroy(); downstream.destroy(); });
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => { proxy.close(); });
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error();
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  const url = 'http://runtime.invalid/api/kernels';
  const body = '{"name":"python3"}';
  expect(await requestJson(fetch, url, { method: 'POST', body }, proxyUrl)).toEqual({ id: 'kernel' });
  expect(mock.info.kernel).toBe(body);
  expect(await requestJson(fetch, url + '/kernel', { method: 'DELETE' }, proxyUrl)).toEqual({});
  expect(authorities).toEqual(['runtime.invalid:80', 'runtime.invalid:80']);
});

it('preserves HTTPS default-port Host header, IPv6 TLS SNI handling, and header semantics over a CONNECT proxy', async () => {
  const seen: { host?: string; rawHeaders: string[]; headers: Record<string, string | string[] | undefined>; method?: string; url?: string }[] = [];
  const upstreamServer = createServer((request, response) => {
    seen.push({ host: request.headers.host, rawHeaders: [...request.rawHeaders], headers: { ...request.headers }, method: request.method, url: request.url });
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ id: 'kernel-https' }));
  });
  await new Promise<void>(resolve => upstreamServer.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => { upstreamServer.close(); });
  const upstreamPort = (upstreamServer.address() as { port: number }).port;

  const authorities: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (request, downstream) => {
    authorities.push(request.url!);
    const upstream = connect(upstreamPort, '127.0.0.1', () => {
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      downstream.pipe(upstream).pipe(downstream);
    });
    cleanup.push(() => { upstream.destroy(); downstream.destroy(); });
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => { proxy.close(); });
  const proxyPort = (proxy.address() as { port: number }).port;
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;

  const tlsCalls: { host?: string; servername?: string }[] = [];
  const tlsSpy = vi.spyOn(tls, 'connect').mockImplementation(((options: tls.ConnectionOptions) => {
    tlsCalls.push({ host: options.host, servername: options.servername });
    return options.socket as unknown as tls.TLSSocket;
  }) as typeof tls.connect);
  try {
    // 1. Default-port HTTPS WITHOUT any caller-supplied host header (directly guards against Node's auto :80 bug)
    const defaultPortUrl = 'https://8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev/api/kernels';
    const headers = { ...authHeaders('proxy-private'), Accept: 'application/json', 'Content-Type': 'application/json' };
    expect(await requestJson(fetch, defaultPortUrl, { method: 'POST', headers, body: '{"name":"python3"}' }, proxyUrl))
      .toEqual({ id: 'kernel-https' });

    // 2. Caller-supplied spoofed host header is stripped and replaced with target.host; duplicate mixed-case tuples combine
    expect(await requestJson(fetch, defaultPortUrl, {
      method: 'POST',
      headers: [['host', 'spoofed.invalid'], ['Accept', 'application/json'], ['accept', 'text/plain']],
      body: '{}',
    }, proxyUrl)).toEqual({ id: 'kernel-https' });

    // 3. Custom port preserves explicit port in Host and CONNECT authority; Headers instance works
    const customPortUrl = 'https://runtime.invalid:8443/api/kernels';
    expect(await requestJson(fetch, customPortUrl, {
      method: 'POST',
      headers: new Headers({ Accept: 'application/json' }),
      body: '{}',
    }, proxyUrl)).toEqual({ id: 'kernel-https' });

    // 4. IPv6 literal keeps brackets in CONNECT/Host but omits TLS SNI servername
    const ipv6Url = 'https://[2001:db8::1]:8443/api/kernels';
    expect(await requestJson(fetch, ipv6Url, { method: 'POST', headers: { Accept: 'application/json' }, body: '{}' }, proxyUrl))
      .toEqual({ id: 'kernel-https' });
  } finally {
    tlsSpy.mockRestore();
  }

  expect(authorities).toEqual([
    '8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev:443',
    '8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev:443',
    'runtime.invalid:8443',
    '[2001:db8::1]:8443',
  ]);
  expect(tlsCalls).toEqual([
    { host: '8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev', servername: '8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev' },
    { host: '8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev', servername: '8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev' },
    { host: 'runtime.invalid', servername: 'runtime.invalid' },
    { host: '2001:db8::1', servername: undefined },
  ]);
  expect(seen[0].host).toBe('8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev');
  expect(seen[0].rawHeaders).toEqual(expect.arrayContaining([
    'Host', '8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev',
    'X-Colab-Client-Agent', 'colab-cli',
    'X-Colab-Runtime-Proxy-Token', 'proxy-private',
    'Accept', 'application/json',
  ]));
  expect(seen[0].rawHeaders.filter(h => h.toLowerCase() === 'host')).toHaveLength(1);
  expect(seen[1].host).toBe('8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev');
  expect(seen[1].rawHeaders.filter(h => h.toLowerCase() === 'host')).toHaveLength(1);
  expect(seen[1].headers.accept).toBe('application/json, text/plain');
  expect(seen[1].rawHeaders).toContain('Accept');
  expect(seen[2].host).toBe('runtime.invalid:8443');
  expect(seen[3].host).toBe('[2001:db8::1]:8443');
});

it('surfaces redacted path and body summary on non-JSON INVALID_RESPONSE errors safely in linear time', async () => {
  protect('super-secret-proxy-token');
  const plainFetcher = (async () => new Response('404 page not found for super-secret-proxy-token\n', { status: 404 })) as typeof fetch;
  let caught: unknown;
  try {
    await requestJson(plainFetcher, 'https://8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev/api/kernels?colab-runtime-proxy-token=super-secret-proxy-token');
  } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(ColabError);
  const err = caught as ColabError;
  expect(err.code).toBe('INVALID_RESPONSE');
  expect(err.status).toBe(404);
  expect(err.detail).toContain('https://8080-gpu-t4-s-demo.us-central1.prod.r.colab.dev/api/kernels');
  expect(err.detail).toContain('404 page not found');
  expect(err.detail).not.toContain('super-secret-proxy-token');
  expect(err.detail).not.toContain('?');

  const htmlFetcher = (async () => new Response('<html><head><title>502 Bad Gateway</title></head><body>oops</body></html>', { status: 502 })) as typeof fetch;
  await expect(requestJson(htmlFetcher, 'https://runtime.invalid/api/kernels'))
    .rejects.toMatchObject({ code: 'INVALID_RESPONSE', status: 502, detail: 'https://runtime.invalid/api/kernels | 502 Bad Gateway' });

  // Malformed HTML with many unclosed '<' finishes in linear time and long URL preserves suffix
  const malformed = '<'.repeat(50_000) + ' oops';
  const startedAt = performance.now();
  const longHost = `https://${'a'.repeat(120)}.prod.r.colab.dev/api/kernels`;
  const malformedFetcher = (async () => new Response(malformed, { status: 502 })) as typeof fetch;
  let malformedErr: ColabError | undefined;
  try { await requestJson(malformedFetcher, longHost); } catch (error) { malformedErr = error as ColabError; }
  expect(performance.now() - startedAt).toBeLessThan(1000);
  expect(malformedErr?.code).toBe('INVALID_RESPONSE');
  expect(malformedErr?.detail).toContain('/api/kernels');
  expect([...(malformedErr?.detail ?? '')].length).toBeLessThanOrEqual(160);

  // Surrogate-pair emoji truncation never emits unpaired surrogates and respects the 160-codepoint budget
  const emojiFetcher = (async () => new Response('404 ' + '😀'.repeat(100), { status: 404 })) as typeof fetch;
  let emojiErr: ColabError | undefined;
  try { await requestJson(emojiFetcher, longHost); } catch (error) { emojiErr = error as ColabError; }
  expect(emojiErr?.detail).toContain('/api/kernels');
  expect(emojiErr?.detail).toContain('404 😀');
  expect([...(emojiErr?.detail ?? '')].length).toBeLessThanOrEqual(160);
  expect(emojiErr?.detail?.isWellFormed()).toBe(true);

  const mock = await peer();
  const manager = new ColabRuntimeManager(
    new StudioStore(temp()),
    (async () => new Response('404 page not found\n', { status: 404 })) as typeof fetch,
    await seeded(),
    mock.bridge,
  );
  cleanup.push(() => manager.dispose());
  const state = await manager.start(undefined, { model_source: 'hf_direct' });
  expect(state.phase).toBe('error');
  expect(state.actionable_error?.code).toBe('INVALID_RESPONSE');
  expect(state.actionable_error?.message).toContain('HTTP 404');
  expect(state.actionable_error?.message).toContain('404 page not found');
  expect(state.logs.some(line => line.includes('INVALID_RESPONSE (HTTP 404)') && line.includes('404 page not found'))).toBe(true);
});

it('bypasses the proxy for loopback and echoes the server Close payload in a masked frame', async () => {
  const mock = await peer();
  const channel = await connectChannel(mock.base, 'proxy-private', 'http://127.0.0.1:1');
  const [socket] = mock.sockets;
  const echo = new Promise<Buffer>(resolve => socket.once('data', resolve));
  socket.write(Buffer.from([136, 4, 3, 232, 79, 75]));
  const packet = await echo;
  expect(packet.subarray(0, 2)).toEqual(Buffer.from([136, 132]));
  expect([...packet.subarray(6)].map((value, index) => value ^ packet[index + 2])).toEqual([3, 232, 79, 75]);
  expect(channel.closed).toBe(true);
});

it.each([{ frame: [129, 126, 0, 2, 123, 125] }, { frame: [129, 3, 34, 255, 34] }])('rejects non-minimal length or invalid UTF-8: $frame', async ({ frame }) => {
  const mock = await peer();
  const channel = await connectChannel(mock.base, 'proxy-private');
  const closed = new Promise<void>(resolve => { channel.disconnected = resolve; });
  const [socket] = mock.sockets;
  socket.write(Buffer.from(frame));
  await closed;
  expect(channel.closed).toBe(true);
});

it('sends periodic WebSocket ping keepalive frames and stops them on close', async () => {
  const written: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      written.push(Buffer.from(chunk));
      callback();
    },
  });

  const channel = new Channel(socket, 'keepalive-session', Buffer.alloc(0), 25);
  await new Promise(resolve => setTimeout(resolve, 90));
  const pings = written.filter(buf => buf.length === 6 && buf[0] === 0x89 && buf[1] === 0x80);
  expect(pings.length).toBeGreaterThanOrEqual(2);

  socket.push(Buffer.from([0x8a, 0x00]));
  expect(channel.closed).toBe(false);

  channel.close();
  const countAtClose = written.length;
  await new Promise(resolve => setTimeout(resolve, 80));
  expect(written.length).toBe(countAtClose);
});

it('auto-reconnects on unexpected WS drop and keeps the same local bridge endpoint alive', async () => {
  const mock = await peer();
  const store = new StudioStore(temp());
  await store.updateRegistry(registry => { registry.settings.active_backend_id = config.id; });
  const manager = new ColabRuntimeManager(store, fetch, await seeded(), mock.bridge, { renewMs: 0, retryDelaysMs: [20, 40] });
  cleanup.push(() => manager.dispose());

  const ready = await manager.start(config.id, { model_source: 'hf_direct' });
  expect(ready.phase).toBe('ready');
  const bridgeUrl = ready.endpoint!;
  expect(mock.info.attempts).toBe(1);

  // Simulate Colab proxy kicking the expired WS socket.
  for (const socket of [...mock.sockets]) socket.destroy();

  // Request sent to the same local bridge URL seamlessly waits for reconnect and succeeds.
  const response = await fetch(`${bridgeUrl}/system_stats`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(stats);

  const after = await manager.state(config.id);
  expect(after.phase).toBe('ready');
  expect(after.endpoint).toBe(bridgeUrl);
  expect(after.logs).toContain('session_reconnected');
  expect(mock.info.attempts).toBeGreaterThanOrEqual(2);
});

it('proactively renews the Colab session before token expiry without dropping ready state', async () => {
  const mock = await peer();
  const store = new StudioStore(temp());
  await store.updateRegistry(registry => { registry.settings.active_backend_id = config.id; });
  const manager = new ColabRuntimeManager(store, fetch, await seeded(), mock.bridge, { renewMs: 60, retryDelaysMs: [20] });
  cleanup.push(() => manager.dispose());

  const ready = await manager.start(config.id, { model_source: 'hf_direct' });
  expect(ready.phase).toBe('ready');
  const bridgeUrl = ready.endpoint!;

  await vi.waitFor(async () => {
    const after = await manager.state(config.id);
    expect(after.phase).toBe('ready');
    expect(after.endpoint).toBe(bridgeUrl);
    expect(after.logs).toContain('session_refreshed');
    expect(mock.info.attempts).toBeGreaterThanOrEqual(2);
  }, { timeout: 3000 });

  const response = await fetch(`${bridgeUrl}/system_stats`);
  expect(response.status).toBe(200);
});

it('transitions to error and tears down bridge when the remote VM is gone on disconnect', async () => {
  const mock = await peer();
  let vmAlive = true;
  const wrappedBridge = mockBridge(async (command, payload) => {
    if (command === 'list-assignments' && !vmAlive) return { assignments: [] };
    return mock.bridge.run(command, payload);
  });
  const store = new StudioStore(temp());
  await store.updateRegistry(registry => { registry.settings.active_backend_id = config.id; });
  const manager = new ColabRuntimeManager(store, fetch, await seeded(), wrappedBridge, { renewMs: 0, retryDelaysMs: [20] });
  cleanup.push(() => manager.dispose());

  const ready = await manager.start(config.id, { model_source: 'hf_direct' });
  expect(ready.phase).toBe('ready');

  vmAlive = false;
  for (const socket of [...mock.sockets]) socket.destroy();

  await vi.waitFor(async () => {
    const after = await manager.state(config.id);
    expect(after.phase).toBe('error');
    expect(after.endpoint).toBeUndefined();
    expect(after.logs).toContain('session_reconnect_failed');
  }, { timeout: 3000 });
});

it('sends periodic control-plane keep-alive pings while ready, tolerates transient errors, and stops on shutdown', async () => {
  const mock = await peer();
  let keepAliveCalls = 0;
  const wrappedBridge = mockBridge(async (command, payload) => {
    if (command === 'keep-alive') {
      keepAliveCalls++;
      if (keepAliveCalls === 1) throw new ColabError('CONNECTION_FAILED');
      return { alive: true };
    }
    return mock.bridge.run(command, payload);
  });
  const store = new StudioStore(temp());
  await store.updateRegistry(registry => { registry.settings.active_backend_id = config.id; });
  const manager = new ColabRuntimeManager(store, fetch, await seeded(), wrappedBridge, { renewMs: 0, keepAliveMs: 30 });
  cleanup.push(() => manager.dispose());

  const ready = await manager.start(config.id, { model_source: 'hf_direct' });
  expect(ready.phase).toBe('ready');

  await vi.waitFor(async () => {
    expect(keepAliveCalls).toBeGreaterThanOrEqual(2);
    const snapshot = await manager.state(config.id);
    expect(snapshot.phase).toBe('ready');
    expect(snapshot.logs).toContain('keep_alive_deferred: CONNECTION_FAILED');
  }, { timeout: 3000 });

  await manager.stopRuntime(config.id);
  const afterStop = keepAliveCalls;
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(keepAliveCalls).toBe(afterStop);
});

it('keeps secrets out of MCP responses and exposes only the ready bridge to the model', async () => {
  const mock = await peer();
  const store = new StudioStore(temp());
  await store.updateRegistry(registry => { registry.settings.active_backend_id = config.id; });
  const secrets = new ColabSecretStore(temp());
  await secrets.update(data => { data.accounts[email] = account; data.active_account = email; });
  if (process.platform === 'win32') expect(await readFile(join(temp(), 'colab_secrets.json'), 'utf8')).not.toMatch(/private-|example.org/);
  const server = await createStudioServer({ dataDir: temp(), colabBridge: mock.bridge });
  const connection = new Client({ name: 'colab-test', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(right), connection.connect(left)]);
  const call = async (name: string, args = {}) => (await connection.callTool({ name, arguments: args })).structuredContent as Record<string, unknown>;
  try {
    const probeFields = { backend_id: config.id, updated_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) };
    expect(await call('studio_probe_backend')).toMatchObject({ ...probeFields, latency_ms: 0, status: 'error', summary: 'Colab 运行时未启动，请先在面板点击「一键启动」' });
    expect(await call('studio_colab_state')).toMatchObject({ uv_available: true });
    expect(await call('studio_colab_save_rclone_config', { rclone_config: 'private-rclone' })).toEqual({ ok: true });
    const state = await call('studio_colab_state');
    expect(JSON.stringify(state)).not.toMatch(/private-|owned-client/);
    const started = await call('studio_colab_start', { model_source: 'hf_direct' });
    expect(started?.phase).toBe('ready');
    expect(await call('studio_colab_adopt', { backendId: config.id, wait: false, accelerator: 'T4' }))
      .toMatchObject({ phase: 'ready', actionable_error: { code: 'STOP_FIRST' } });
    const result = await connection.callTool({ name: 'get_studio_config', arguments: {} });
    const model = result.structuredContent;
    expect(model).toHaveProperty('colab_active_endpoints', { colab_direct: started?.endpoint });
    const content = result.content[0];
    if (content.type !== 'text') throw new Error('Expected configuration text');
    expect(JSON.parse(content.text).colab_active_endpoints).toEqual({ colab_direct: started?.endpoint });
    expect(content.text).not.toMatch(/private-|example\.org|owned-client|proxy-private|access_token|refresh_token|xsrf_token|client_secret/i);
    expect(JSON.stringify(model)).not.toMatch(/private-|example.org|owned-client|proxy-private/);
    expect(await call('studio_probe_backend')).toMatchObject({ ...probeFields, latency_ms: expect.any(Number), status: 'ready' });
    const blocked = { error: { code: 'STOP_FIRST', message: '请先停止运行中的 Colab 实例，再修改类型、停用或删除此后端。' } };
    expect(await call('studio_delete_backend', { id: config.id })).toMatchObject(blocked);
    for (const backend of [{ ...config, enabled: false }, { id: config.id, name: 'Manual', type: 'manual' }]) {
      expect(await call('studio_save_backend', { backend, overwrite: true })).toMatchObject(blocked);
    }
    expect((await store.initialize()).registry.backends.find(item => item.id === config.id)).toMatchObject({ type: 'colab_direct', enabled: true });
    expect(await call('studio_colab_stop')).toMatchObject({ phase: 'idle' });
    expect(await call('studio_colab_adopt', { account: email, accelerator: 'T4', wait: false, adopt_only: true }))
      .toMatchObject({ phase: 'error', actionable_error: { code: 'RUNTIME_MISSING' } });
    const adopted = await call('studio_colab_adopt', {
      backendId: config.id, account: email, wait: false, accelerator: 'T4', high_mem: true,
      launch_profile: 'krea2', model_source: 'hf_direct', transport: 'ws_tunnel',
    });
    expect(adopted).toMatchObject({ phase: 'ready', runtime: 'Colab L4', model_source: 'hf_direct', transport: 'ws_tunnel' });
    expect(JSON.stringify(adopted)).not.toMatch(/private-|proxy-private|access_token|refresh_token|xsrf_token|client_secret|runtimeProxyInfo|nbh/);
    expect(await call('studio_colab_stop', { backendId: config.id, cancel_only: true }))
      .toMatchObject({ phase: 'ready', endpoint: adopted.endpoint });
    expect(await call('studio_colab_stop')).toMatchObject({ phase: 'idle' });
    expect(mock.calls.filter(command => command === 'unassign')).toHaveLength(2);
    expect(mock.calls).not.toContain('assign');
  } finally { await connection.close(); await server.close(); }
}, 30000);

it('records sanitized loopback and manual login failures without losing phase=idle', async () => {
  let failMode: 'scope' | 'oauth' | 'missing_refresh' | 'ok' = 'scope';
  const bridge = mockBridge(async (command, payload) => {
    if (command === 'auth-url') {
      return { auth_url: 'https://accounts.google.com/?state=' + payload.state, redirect_uri: payload.redirect_uri };
    }
    if (failMode === 'scope') {
      throw new ColabError('BRIDGE_FAILED', 0, undefined, undefined, 'Warning: Scope has changed for user@example.org token=private-tok');
    }
    if (failMode === 'missing_refresh') {
      return { email, access_token: 'private-acc', expires_in: 3600, scopes: ['email'] };
    }
    return { email, access_token: 'private-acc', refresh_token: 'private-ref', expires_in: 3600, scopes: ['email'] };
  });
  const manager = managerFor(bridge, mockStore());

  const first = await manager.beginLogin();
  const state1 = new URL(first.auth_url).searchParams.get('state')!;
  expect((await fetch(`${first.redirect_uri}?code=secret-auth-code&state=${state1}`)).status).toBe(400);
  const afterLoopback = await manager.state();
  expect(afterLoopback.phase).toBe('idle');
  expect(afterLoopback.logs.some(line => line.includes('login (loopback): BRIDGE_FAILED') && line.includes('Warning: Scope has changed'))).toBe(true);
  expect(afterLoopback.actionable_error?.code).toBe('BRIDGE_FAILED');
  expect(afterLoopback.actionable_error?.message).toContain('Colab 桥接组件执行失败');
  expect(afterLoopback.actionable_error?.retry_with_gpus).toBeUndefined();
  expect(JSON.stringify(afterLoopback)).not.toMatch(/user@example\.org|private-tok|secret-auth-code/);

  const second = await manager.beginLogin();
  expect((await manager.state()).actionable_error).toBeUndefined();
  const state2 = new URL(second.auth_url).searchParams.get('state')!;
  expect((await fetch(`${second.redirect_uri}?error=access_denied&error_description=cancelled&state=${state2}`)).status).toBe(400);
  const afterDeny = await manager.state();
  expect(afterDeny.phase).toBe('idle');
  expect(afterDeny.logs.some(line => line.includes('login (loopback): OAUTH_ERROR') && line.includes('access_denied'))).toBe(true);
  expect(afterDeny.actionable_error?.code).toBe('OAUTH_ERROR');
  expect(afterDeny.actionable_error?.message).toContain('access_denied');
  await expect(manager.completeLogin('after-denial-code')).rejects.toThrow('LOGIN_EXPIRED');

  failMode = 'missing_refresh';
  await manager.beginLogin();
  await expect(manager.completeLogin('manual-secret-code')).rejects.toThrow('MISSING_REFRESH_TOKEN');
  const afterMissingRefresh = await manager.state();
  expect(afterMissingRefresh.logs.some(line => line.includes('login (manual): MISSING_REFRESH_TOKEN'))).toBe(true);
  expect(afterMissingRefresh.actionable_error?.code).toBe('MISSING_REFRESH_TOKEN');

  failMode = 'ok';
  await manager.beginLogin();
  await manager.completeLogin('manual-ok-code');
  const afterOk = await manager.state();
  expect(afterOk.actionable_error).toBeUndefined();
  expect(afterOk.logs.at(-1)).toBe('login: ok');
});

it('binds pending login to its originating backend and proxy and scopes authorizing per backend', async () => {
  const store = new StudioStore(temp());
  const backendB = backendSchema.parse({
    type: 'colab_direct', id: 'colab_b', name: 'Colab B', proxy_url: 'http://127.0.0.1:9999',
  }) as DirectBackend;
  await store.updateRegistry(registry => {
    const first = registry.backends.find((item): item is DirectBackend => item.id === config.id);
    if (first) first.proxy_url = 'http://127.0.0.1:7890';
    registry.backends.push(backendB);
  });
  const exchangeProxies: (string | undefined)[] = [];
  const bridge = mockBridge(async (command, payload, options) => {
    if (command === 'auth-url') {
      return { auth_url: 'https://accounts.google.com/?state=' + payload.state, redirect_uri: payload.redirect_uri };
    }
    exchangeProxies.push(options?.proxyUrl);
    return { email, access_token: 'acc-a', refresh_token: 'ref-a', expires_in: 3600, scopes: ['email'] };
  });
  const manager = new ColabRuntimeManager(store, fetch, mockStore(), bridge);
  cleanup.push(() => manager.dispose());

  await manager.beginLogin(true, config.id);
  expect((await manager.state(config.id)).phase).toBe('authorizing');
  expect((await manager.state('colab_b')).phase).toBe('idle');

  await expect(manager.completeLogin('wrong-backend-code', 'colab_b')).rejects.toThrow('LOGIN_EXPIRED');
  expect(exchangeProxies).toEqual([]);
  expect((await manager.state('colab_b')).actionable_error).toBeUndefined();
  expect((await manager.state(config.id)).actionable_error).toBeUndefined();
  expect((await manager.state(config.id)).phase).toBe('authorizing');

  await store.updateRegistry(registry => { registry.settings.active_backend_id = 'colab_b'; });
  await manager.completeLogin('right-backend-code');
  expect(exchangeProxies).toEqual(['http://127.0.0.1:7890']);
  expect((await manager.state(config.id)).logs.at(-1)).toBe('login: ok');
  expect((await manager.state('colab_b')).logs).toEqual([]);
});

it('recovers from a LOGIN_REQUIRED runtime error through beginLogin failure and success', async () => {
  let failExchange = true;
  const bridge = mockBridge(async (command, payload) => {
    if (command === 'auth-url') return { auth_url: 'https://accounts.google.com/?state=' + payload.state, redirect_uri: payload.redirect_uri };
    if (failExchange) throw new ColabError('OAUTH_ERROR', 400, undefined, undefined, 'OAuth2Error: invalid_grant');
    return { email, access_token: 'acc-rec', refresh_token: 'ref-rec', expires_in: 3600, scopes: ['email'] };
  });
  const manager = managerFor(bridge, mockStore());

  const failedStart = await manager.start();
  expect(failedStart.phase).toBe('error');
  expect(failedStart.actionable_error?.code).toBe('LOGIN_REQUIRED');

  await manager.beginLogin();
  const during = await manager.state();
  expect(during.phase).toBe('authorizing');
  expect(during.actionable_error).toBeUndefined();

  await expect(manager.completeLogin('bad-code')).rejects.toThrow('OAUTH_ERROR');
  const afterFail = await manager.state();
  expect(afterFail.actionable_error?.code).toBe('OAUTH_ERROR');

  failExchange = false;
  await manager.beginLogin();
  await manager.completeLogin('good-code');
  const afterSuccess = await manager.state();
  expect(afterSuccess.phase).toBe('idle');
  expect(afterSuccess.actionable_error).toBeUndefined();
  expect(afterSuccess.accounts).toEqual([email]);
});

it('ignores stale beginLogin failures after a newer warmed login supersedes it', async () => {
  let releaseFirst!: () => void;
  let calls = 0;
  const bridge: ColabBridge = {
    warmed: true,
    checkUv: async () => ({ available: true, installCommand: 'install' }),
    run: (async (_command: string, payload: Record<string, unknown>) => {
      const idx = ++calls;
      if (idx === 1) await new Promise<void>(resolve => { releaseFirst = resolve; });
      return { auth_url: 'https://accounts.google.com/?state=' + payload.state, redirect_uri: payload.redirect_uri };
    }) as ColabBridge['run'],
  };
  const manager = managerFor(bridge, mockStore());

  const first = manager.beginLogin();
  await vi.waitFor(() => expect(calls).toBe(1));
  const second = await manager.beginLogin();
  expect(second.auth_url).toBeTruthy();
  releaseFirst();
  await expect(first).rejects.toThrow('LOGIN_EXPIRED');
  const snapshot = await manager.state();
  expect(snapshot.phase).toBe('authorizing');
  expect(snapshot.actionable_error).toBeUndefined();
});

it('preserves previous scopes when reauthorizing without a new refresh token', async () => {
  const secrets = mockStore();
  await secrets.update(data => {
    data.accounts[email] = {
      email,
      scopes: ['openid', 'email', 'https://www.googleapis.com/auth/colaboratory'],
      access_token: 'old-acc',
      refresh_token: 'old-ref',
      expires_at: 0,
      updated_at: new Date().toISOString(),
    };
    data.active_account = email;
  });
  const bridge = mockBridge(async (command, payload) => {
    if (command === 'auth-url') return { auth_url: 'https://accounts.google.com/?state=' + payload.state, redirect_uri: payload.redirect_uri };
    return { email, access_token: 'new-acc', expires_in: 3600, scopes: ['openid', 'email', 'https://www.googleapis.com/auth/colaboratory', 'extra.scope'] };
  });
  const manager = managerFor(bridge, secrets);
  await manager.beginLogin();
  await manager.completeLogin('reauth-code');
  const stored = (await secrets.read()).accounts[email];
  expect(stored.refresh_token).toBe('old-ref');
  expect(stored.access_token).toBe('new-acc');
  expect(stored.scopes).toEqual(['openid', 'email', 'https://www.googleapis.com/auth/colaboratory']);
});

it('surfaces SECRETS_WRITE_FAILED when DPAPI persistence throws during login', async () => {
  const badSecrets = new ColabSecretStore(join(temp(), 'dpapi-fail'), 'win32', () => { throw new Error('DPAPI boom'); });
  const bridge = mockBridge(async (command, payload) => {
    if (command === 'auth-url') return { auth_url: 'https://accounts.google.com/?state=' + payload.state, redirect_uri: payload.redirect_uri };
    return { email, access_token: 'private-acc', refresh_token: 'private-ref', expires_in: 3600, scopes: ['email'] };
  });
  const manager = managerFor(bridge, badSecrets);
  await manager.beginLogin();
  await expect(manager.completeLogin('dpapi-code')).rejects.toThrow('SECRETS_WRITE_FAILED');
  const snapshot = await manager.state();
  expect(snapshot.actionable_error?.code).toBe('SECRETS_WRITE_FAILED');
  expect(snapshot.actionable_error?.message).toContain('DPAPI');
});

it('scrubs client_id and Google token prefixes in redactSecrets and drops truncated stderr leading lines', async () => {
  const raw = 'client_id=123456-abc.apps.googleusercontent.com ya29.part-token 1//part-ref GOCSPX-part-secret';
  expect(redactSecrets(raw)).not.toMatch(/123456-abc|ya29\.|1\/\/part|GOCSPX-/);

  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const child = vi.mocked(spawn);

  child.mockImplementationOnce((_file, _args, options) => actual.spawn(process.execPath, ['-e', `
    process.stderr.write('x'.repeat(9000) + 'partial-secret-fragment');
    process.exit(2);
  `], options));
  const bridge = createUvColabBridge();
  await expect(bridge.run('exchange-code', { code: 'private-code-value' })).rejects.toMatchObject({
    code: 'BRIDGE_FAILED', detail: 'uv exit 2',
  });

  child.mockImplementationOnce((_file, _args, options) => actual.spawn(process.execPath, ['-e', `
    process.stderr.write('x'.repeat(9000) + 'partial-secret-fragment\\nerror: real failure\\n');
    process.exit(2);
  `], options));
  let caught: ColabError | undefined;
  try { await bridge.run('exchange-code', { code: 'private-code-value' }); }
  catch (error) { caught = error as ColabError; }
  expect(caught?.code).toBe('BRIDGE_FAILED');
  expect(caught?.detail).toBe('error: real failure');
});

it('captures redacted stderr tail when uv bridge exits non-zero', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  vi.mocked(spawn).mockImplementationOnce((_file, _args, options) => actual.spawn(process.execPath, ['-e', `
    process.stderr.write('noise line\\n');
    process.stderr.write('error: Failed to download via https://proxyuser:proxypass@127.0.0.1:7890 code=private-code-value\\n');
    process.exit(2);
  `], options));
  const bridge = createUvColabBridge();
  let caught: unknown;
  try { await bridge.run('exchange-code', { code: 'private-code-value' }); }
  catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(ColabError);
  const err = caught as ColabError;
  expect(err.code).toBe('BRIDGE_FAILED');
  expect(err.detail).toContain('Failed to download via');
  expect(err.detail).not.toMatch(/proxyuser|proxypass|private-code-value/);
});

it('formats HTTP 503 during auth without GPU allocation advice and formats studio_colab_complete_login errors', async () => {
  const bridge = mockBridge(async command => {
    if (command === 'auth-url') throw new ColabError('REQUEST_FAILED', 503, undefined, undefined, 'Service Unavailable');
    throw new ColabError('BRIDGE_FAILED', 0, undefined, undefined, 'detail');
  });
  const server = await createStudioServer({ dataDir: temp(), colabBridge: bridge });
  const connection = new Client({ name: 'colab-login-err-test', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(right), connection.connect(left)]);
  try {
    const begin = await connection.callTool({ name: 'studio_colab_begin_login', arguments: {} });
    expect(begin.isError).toBe(true);
    const beginStructured = begin.structuredContent as { error?: { code?: string; message?: string } };
    expect(beginStructured.error?.code).toBe('REQUEST_FAILED');
    expect(beginStructured.error?.message).toContain('Google / Colab 服务暂时不可用');
    expect(beginStructured.error?.message).not.toContain('无法分配 L4');

    const result = await connection.callTool({ name: 'studio_colab_complete_login', arguments: { callback_or_code: 'abc' } });
    expect(result.isError).toBe(true);
    const structured = result.structuredContent as { error?: { code?: string; message?: string } };
    expect(structured.error?.code).toBe('LOGIN_EXPIRED');
    expect(structured.error?.message).toContain('本次登录会话已过期');
  } finally { await connection.close(); await server.close(); }
});

it('prevents a delayed checkUv in an older beginLogin from cancelling a newer session', async () => {
  let releaseFirstCheck!: () => void;
  let checks = 0;
  const bridge: ColabBridge = {
    warmed: true,
    checkUv: async () => {
      if (++checks === 1) await new Promise<void>(resolve => { releaseFirstCheck = resolve; });
      return { available: true, installCommand: 'install' };
    },
    run: (async (command: string, payload: Record<string, unknown>) => {
      if (command === 'auth-url') return { auth_url: 'https://accounts.google.com/?state=' + payload.state, redirect_uri: payload.redirect_uri };
      return { email, access_token: 'acc-second', refresh_token: 'ref-second', expires_in: 3600, scopes: ['email'] };
    }) as ColabBridge['run'],
  };
  const manager = managerFor(bridge, mockStore());

  const first = manager.beginLogin();
  await vi.waitFor(() => expect(checks).toBe(1));
  const second = await manager.beginLogin();
  releaseFirstCheck();
  await expect(first).rejects.toThrow('LOGIN_EXPIRED');

  const state = new URL(second.auth_url).searchParams.get('state')!;
  expect((await fetch(`${second.redirect_uri}?code=ok-second&state=${state}`)).status).toBe(200);
  const snapshot = await manager.state();
  expect(snapshot.accounts).toEqual([email]);
  expect(snapshot.actionable_error).toBeUndefined();
  expect(snapshot.logs.at(-1)).toBe('login: ok');
});

it('keeps login successful when post-commit backend status sync fails during LOGIN_REQUIRED recovery', async () => {
  const store = new StudioStore(temp());
  const secrets = mockStore();
  const bridge = mockBridge(async (command, payload) => {
    if (command === 'auth-url') return { auth_url: 'https://accounts.google.com/?state=' + payload.state, redirect_uri: payload.redirect_uri };
    return { email, access_token: 'acc-sync', refresh_token: 'ref-sync', expires_in: 3600, scopes: ['email'] };
  });
  const manager = new ColabRuntimeManager(store, fetch, secrets, bridge);
  cleanup.push(() => manager.dispose());

  const failedStart = await manager.start();
  expect(failedStart.phase).toBe('error');
  expect(failedStart.actionable_error?.code).toBe('LOGIN_REQUIRED');

  const spy = vi.spyOn(store, 'updateBackendStatus').mockRejectedValueOnce(new Error('registry busy'));
  try {
    await manager.beginLogin();
    await expect(manager.completeLogin('sync-code')).resolves.toEqual({ ok: true });
  } finally { spy.mockRestore(); }

  expect((await secrets.read()).accounts[email]?.refresh_token).toBe('ref-sync');
  const snapshot = await manager.state();
  expect(snapshot.phase).toBe('idle');
  expect(snapshot.actionable_error).toBeUndefined();
  expect(snapshot.logs).toContain('login: ok');
  expect(snapshot.logs).toContain('login: status_sync_failed');
  expect(snapshot.logs.some(line => line.includes('COLAB_FAILED'))).toBe(false);
});
