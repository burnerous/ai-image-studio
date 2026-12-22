import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect, Server } from 'node:net';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, expect, it, vi } from 'vitest';
import { StudioStore, sameBackendEndpoint } from '../src/registry.js';
import { createStudioServer } from '../src/server.js';
import { backendSchema } from '../src/schema.js';
import { ColabSecretStore, protect, redactSecrets } from '../src/colab/secrets.js';
import { ColabError, ColabProtocol, JupyterSession, requestJson, type DirectBackend } from '../src/colab/protocol.js';
import { createUvColabBridge, resolveBridgeScriptPath, type ColabBridge } from '../src/colab/bridge-cli.js';
import { ColabRuntimeManager } from '../src/colab/manager.js';
import { Channel, connectChannel } from '../src/colab/channel.js';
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
      'x-colab-client-agent': 'ai-image-studio', origin: url.origin });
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
  const bridge = mockBridge(async command => {
    calls.push(command);
    if (command === 'list-assignments') return { assignments: [{ endpoint: 'existing', variant: 1, machineShape: 0,
      accelerator: 'L4', runtimeProxyInfo: { url: base, token: 'proxy-private' } }] };
    if (command === 'usage') return { balance: 12, rate: 1.25 };
    if (command === 'drive-consent') {
      if (info.consent) throw new ColabError('CONSENT_REQUIRED', 403, 'https://accounts.google.com/consent?state=display-only', 'private-xsrf');
      return {};
    }
    if (command === 'unassign') return { unassigned: true };
    throw new Error('Unexpected command');
  });
  return { bridge, info, codes, calls, uploads, base, sockets };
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
function mockBridge(run: (command: string, payload: Record<string, unknown>) => Promise<unknown>): ColabBridge {
  return { warmed: false, checkUv: async () => ({ available: true, installCommand: 'install' }), run: run as ColabBridge['run'] };
}
const managerFor = (bridge: ColabBridge, secrets: ColabSecretStore) => {
  const manager = new ColabRuntimeManager(new StudioStore(temp()), fetch, secrets, bridge);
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
    if (command === 'list-assignments') return { assignments: occupied ? [{ endpoint: 'busy', accelerator: 'T4' }] : [] };
    throw new ColabError('TOO_MANY_ACTIVE_RUNTIMES', 412);
  }), await seeded());
  expect((await manager.start()).actionable_error).toMatchObject({ code: 'GPU_MISMATCH', retry_with_accounts: [another] });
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
    }), await seeded());
    const state = await manager.start();
    expect(state.logs).toContain(item.log);
    expect(state.actionable_error?.code).toBe('REQUEST_FAILED');
    expect(state.actionable_error?.message).toMatch(item.message);
    expect(JSON.stringify(state)).not.toContain(account.access_token);
  }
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
  } finally { await connection.close(); await server.close(); }
}, 30000);
