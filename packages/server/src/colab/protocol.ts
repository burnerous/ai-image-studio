import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ColabBridge } from './bridge-cli.js';
import { z } from 'zod';
import type { Backend } from '../schema.js';
import { authHeaders, Channel, connectChannel, requestViaProxy, resolveProxyUrl } from './channel.js';
import { ColabSecretStore, protect } from './secrets.js';

export type DirectBackend = Extract<Backend, { type: 'colab_direct' }>;
const assignment = z.object({ endpoint: z.string().regex(/^[\w.-]+$/), accelerator: z.string().optional(),
  variant: z.union([z.string(), z.number()]).optional(), machineShape: z.union([z.string(), z.number()]).optional(),
  runtimeProxyInfo: z.object({ url: z.string(), token: z.string().min(1) }).optional() });
export type Assignment = z.infer<typeof assignment>;
export class ColabError extends Error {
  constructor(readonly code: string, readonly status = 0, consent?: string, xsrfToken?: string, readonly detail?: string) {
    super(code);
    if (xsrfToken) protect(xsrfToken);
    Object.defineProperty(this, 'consent_url', { value: consent, enumerable: false });
    Object.defineProperty(this, 'xsrf_token', { value: xsrfToken, enumerable: false });
  }
  declare readonly consent_url?: string;
  declare readonly xsrf_token?: string;
  detected_gpus?: DirectBackend['accelerator'][];
  can_adopt_web?: boolean;
}

export async function requestJson(fetcher: typeof fetch, url: string, options: RequestInit = {}, proxy?: string) {
  let response: Pick<Response, 'status' | 'ok'>;
  let text: string;
  try {
    const proxyUrl = fetcher === fetch ? resolveProxyUrl(new URL(url), proxy) : undefined;
    const signal = options.signal ?? AbortSignal.timeout(30000);
    if (proxyUrl) {
      const headers = Object.fromEntries(new Headers(options.headers));
      const body = options.body == null ? undefined : String(options.body);
      const result = await requestViaProxy(url, { method: options.method, headers, body, signal }, proxyUrl);
      response = result;
      text = result.text;
    } else {
      const result = await fetcher(url, { ...options, redirect: 'error', signal });
      response = result;
      text = await result.text();
    }
    text = text.replace(/^\)\]\}'\r?\n/, '');
  } catch { throw new ColabError('CONNECTION_FAILED'); }
  if (response.status === 412) throw new ColabError('TOO_MANY_ACTIVE_RUNTIMES', 412);
  let data: Record<string, unknown>;
  try { data = z.record(z.string(), z.unknown()).parse(JSON.parse(text || '{}')); }
  catch { throw new ColabError('INVALID_RESPONSE', response.status); }
  if (!response.ok || data.error || data.success === false) {
    const err = data.error;
    const rawDetail = typeof err === 'string' ? err
      : typeof err === 'object' && err !== null && typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : typeof data.message === 'string' ? data.message : undefined;
    throw new ColabError('REQUEST_FAILED', response.status, undefined, undefined, rawDetail?.trim().slice(0, 160) || undefined);
  }
  return data;
}

export class ColabProtocol {
  constructor(private store: ColabSecretStore, readonly email: string, private bridge: ColabBridge,
    private proxyUrl?: string, private fetcher: typeof fetch = fetch, private signal?: AbortSignal) {}
  private async access(signal?: AbortSignal) {
    const data = await this.store.read();
    const account = data.accounts[this.email];
    if (!account) throw new ColabError('LOGIN_REQUIRED');
    if (account.expires_at > Date.now() + 60000) return account.access_token;
    const tokens = await this.bridge.run<{ access_token: string; refresh_token: string; expires_in: number }>('refresh-token',
      { refresh_token: account.refresh_token, scopes: account.scopes }, { proxyUrl: this.proxyUrl, signal });
    protect(tokens.access_token, tokens.refresh_token);
    await this.store.update(current => {
      if (current.accounts[this.email]?.refresh_token !== account.refresh_token) throw new Error();
      Object.assign(current.accounts[this.email], { access_token: tokens.access_token, refresh_token: tokens.refresh_token,
        expires_at: Date.now() + tokens.expires_in * 1000, updated_at: new Date().toISOString() });
    });
    return tokens.access_token;
  }
  private async call<T>(command: string, params: Record<string, unknown> = {}, timeoutMs?: number, signal?: AbortSignal) {
    const combined = signal && this.signal ? AbortSignal.any([this.signal, signal]) : signal ?? this.signal;
    if (combined?.aborted) throw new ColabError('ABORTED');
    const access_token = await this.access(combined);
    if (combined?.aborted) throw new ColabError('ABORTED');
    return this.bridge.run<T>(command, { access_token, ...params },
      { proxyUrl: this.proxyUrl, signal: combined, ...(timeoutMs !== undefined && { timeoutMs }) });
  }
  async list(signal?: AbortSignal) {
    const data = await this.call<{ assignments: unknown }>('list-assignments', {}, undefined, signal);
    const parsed = assignment.array().safeParse(data.assignments);
    if (!parsed.success) throw new ColabError('INVALID_ASSIGNMENTS');
    return parsed.data;
  }
  usage() { return this.call<{ balance: number; rate: number }>('usage'); }
  async assign(config: DirectBackend, signal?: AbortSignal) {
    return assignment.parse(await this.call('assign', { accelerator: config.accelerator, high_mem: config.high_mem }, 240_000, signal));
  }
  async assignOnce(config: DirectBackend, nbh: string, signal?: AbortSignal) {
    return assignment.parse(await this.call('assign', {
      accelerator: config.accelerator, high_mem: config.high_mem, nbh, single_attempt: true,
    }, 130_000, signal));
  }
  async reconcileAssign(config: DirectBackend, nbh: string, { cleanup = false, signal }: { cleanup?: boolean; signal?: AbortSignal } = {}) {
    const data = await this.call('reconcile-assign', {
      accelerator: config.accelerator, high_mem: config.high_mem, nbh, cleanup,
    }, undefined, signal);
    return z.union([z.object({ assignment: assignment.nullable() }), z.object({ cleaned_up: z.literal(true) })]).parse(data);
  }
  async unassign(endpoint: string, signal?: AbortSignal) { await this.call('unassign', { endpoint }, undefined, signal); }
  async keepAlive(endpoint: string, signal?: AbortSignal) { await this.call('keep-alive', { endpoint }, 30_000, signal); }
  async drive(endpoint: string, propagate = false, xsrfToken?: string) {
    await this.call('drive-consent', { endpoint, propagate, ...(xsrfToken && { xsrf_token: xsrfToken }) });
  }
  async attach(runtime: Assignment, proxy?: string, signal?: AbortSignal) {
    const info = runtime.runtimeProxyInfo;
    if (!info) throw new ColabError('MISSING_PROXY');
    protect(info.token);
    const url = new URL(info.url);
    if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' ||
      (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw new ColabError('INVALID_PROXY');
    url.pathname = url.pathname.replace(/\/+$/, '') + '/api/kernels';
    if (url.origin === 'https://colab.research.google.com') url.searchParams.set('authuser', '0');
    else url.searchParams.delete('authuser');
    const headers = authHeaders(info.token);
    const backoffs = [500, 1500];
    let kernel;
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(30000);
      try {
        kernel = await requestJson(this.fetcher, url.href, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
          body: '{"name":"python3"}', signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, proxy);
        break;
      } catch (error) {
        if (attempt >= backoffs.length || !(error instanceof ColabError) ||
          (error.code !== 'CONNECTION_FAILED' && ![408, 502, 503, 504].includes(error.status))) throw error;
        await sleep(backoffs[attempt], undefined, { signal });
      }
    }
    if (typeof kernel.id !== 'string' || !/^[\w-]+$/.test(kernel.id)) throw new ColabError('INVALID_KERNEL');
    url.pathname += `/${kernel.id}`;
    const kernelUrl = url.href;
    const release = () => requestJson(this.fetcher, kernelUrl, { method: 'DELETE', headers }, proxy).catch(() => undefined);
    url.pathname += '/channels';
    try { return new JupyterSession(await connectChannel(url.href, info.token, proxy, signal), release); }
    catch (error) { await release(); throw error; }
  }
}

const incoming = z.object({ channel: z.string().nullish(), header: z.object({ msg_type: z.string() }).passthrough(),
  parent_header: z.object({ msg_id: z.string().nullish(), session: z.string().nullish() }).nullish(),
  metadata: z.object({ colab_request_type: z.string().nullish(), colab_msg_id: z.union([z.string(), z.number()]).nullish() }).nullish(),
  content: z.object({ name: z.string().nullish(), text: z.string().nullish(), execution_state: z.string().nullish(),
    ename: z.string().nullish(), evalue: z.string().nullish(),
    status: z.string().nullish(), request: z.unknown().optional() }).nullish() });
export type ExecuteOptions = { timeout?: number; authorize?: () => Promise<void>; input?: string;
  stream?: (text: string, name: 'stdout' | 'stderr') => void };
export class JupyterSession {
  private tail: Promise<unknown> = Promise.resolve();
  onDisconnect?: () => void;
  constructor(private channel: Channel, private release?: () => Promise<unknown>) {
    channel.disconnected = () => { channel.receive?.(null); this.onDisconnect?.(); };
  }
  close() { this.onDisconnect = undefined; this.channel.close(); }
  async destroy() { this.close(); await this.release?.(); }
  async drainAndDestroy() {
    this.onDisconnect = undefined;
    await this.tail.catch(() => undefined);
    await this.destroy();
  }
  execute(code: string, options: ExecuteOptions = {}) {
    const task = this.tail.then(() => this.run(code, options));
    this.tail = task.catch(() => undefined);
    return task;
  }
  private run(code: string, options: ExecuteOptions) {
    const session = this.channel.session;
    const message = (channel: string, msg_type: string, content: unknown) => ({ channel, content, metadata: {}, parent_header: {},
      header: { msg_type, session, msg_id: randomUUID(), username: 'studio', version: '5.3', date: new Date().toISOString() } });
    const request = message('shell', 'execute_request', { code, silent: false, store_history: false, user_expressions: {}, allow_stdin: true, stop_on_error: true });
    return new Promise<string>((resolve, reject) => {
      let output = '', idle = false, reply = false, failed = false, finished = false;
      const pending = new Set<string | number>();
      let input = options.input;
      const timer = setTimeout(() => finish(new ColabError('EXECUTION_TIMEOUT')), options.timeout ?? 60000);
      const finish = (error?: unknown) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.channel.receive = undefined;
        if (error) reject(error); else resolve(output);
      };
      const check = () => { if (idle && reply && !pending.size) finish(failed ? new ColabError('CELL_FAILED') : undefined); };
      this.channel.receive = raw => {
        if (!raw) return finish(new ColabError('DISCONNECTED'));
        const parsed = incoming.safeParse(raw);
        if (!parsed.success) return;
        const { header, parent_header: parent, channel, content, metadata } = parsed.data;
        const type = header.msg_type;
        if (type === 'colab_request' && metadata?.colab_msg_id != null
          && (!metadata.colab_request_type || metadata.colab_request_type === 'request_auth')) {
          const colab_msg_id = metadata.colab_msg_id;
          if (pending.has(colab_msg_id)) return;
          pending.add(colab_msg_id);
          const respond = (error?: unknown) => {
            if (finished) return;
            pending.delete(colab_msg_id);
            const value = { type: 'colab_reply', colab_msg_id, ...(error ? { error: 'Authorization failed' } : {}) };
            if (!error) options.stream?.('STUDIO_STAGE: drive_auth_ok\n', 'stdout');
            this.channel.send({ ...message('stdin', 'input_reply', { value }), parent_header: header });
            if (error) finish(error); else check();
          };
          const req = content?.request;
          const authType = typeof req === 'object' && req !== null ? (req as { authType?: unknown }).authType : undefined;
          const auth = authType === 'dfs_ephemeral' && options.authorize;
          void Promise.resolve().then(() => {
            if (!auth) throw new ColabError('AUTH_NOT_ALLOWED');
            options.stream?.('STUDIO_STAGE: drive_auth\n', 'stdout');
            return auth();
          }).then(() => respond(), respond).catch(finish);
          return;
        }
        if (parent?.msg_id !== request.header.msg_id || (parent?.session && parent.session !== session)) return;
        if (channel === 'stdin' && type === 'input_request' && input !== undefined) {
          this.channel.send(message('stdin', 'input_reply', { value: input }));
          input = undefined;
        }
        if (type === 'stream' && channel === 'iopub' && content?.text) {
          if (options.stream) {
            try { options.stream(content.text, content.name === 'stderr' ? 'stderr' : 'stdout'); }
            catch (error) { return finish(error); }
          } else output += content.text;
          if (output.length > 8 << 20) return finish(new ColabError('OUTPUT_LIMIT'));
        }
        if (type === 'status' && content?.execution_state === 'idle') idle = true;
        if (type === 'execute_reply') { reply = true; failed ||= content?.status !== 'ok'; }
        if (type === 'error') {
          failed = true;
          try { options.stream?.(`[error] ${content?.ename ?? 'Error'}: ${content?.evalue ?? ''}\n`, 'stderr'); }
          catch (error) { return finish(error); }
        }
        check();
      };
      try { this.channel.send(request); } catch (error) { finish(error); }
    });
  }
}
