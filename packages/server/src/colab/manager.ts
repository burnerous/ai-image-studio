import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquireLock, sameBackendEndpoint, StudioStore } from '../registry.js';
import type { Backend } from '../schema.js';
import { createBridge } from './bridge.js';
import { ColabLogin } from './login.js';
import { bootstrap, launch, readWatchdog, resumeWatchdog, startTunnel, stopComfy, stopTunnel } from './profiles.js';
import { ColabError, ColabProtocol, type DirectBackend, type JupyterSession } from './protocol.js';
import { ColabSecretStore, redactSecrets } from './secrets.js';
import { createUvColabBridge, type ColabBridge } from './bridge-cli.js';

export function bridgeMessage(code: string) {
  if (code === 'UV_REQUIRED') return '请先安装 uv，然后在 Colab 运行抽屉中重新检测。';
  if (code === 'BRIDGE_MISSING') return '缺少 workers/colab_bridge.py，请重新安装完整的 Studio 插件。';
}

function formatColabError(code: string, status: number, detail: string, accelerator: DirectBackend['accelerator'], lastCellError?: string) {
  const bridged = bridgeMessage(code);
  if (bridged) return bridged;
  if (code === 'GPU_MISMATCH') return 'Existing runtime does not match the requested GPU. Choose explicitly.';
  if (code === 'CELL_FAILED' && lastCellError) return `Colab cell failed: ${redactSecrets(lastCellError).slice(0, 180)}`;
  if (code === 'STOP_FIRST') return '请先停止当前 Colab 实例，再切换账号或运行设置。';
  if (code === 'TOO_MANY_ACTIVE_RUNTIMES') return 'Stop another runtime or select a different account.';
  if (code === 'REQUEST_FAILED') {
    const gpu = accelerator === 'NONE' ? 'CPU' : accelerator;
    if (status === 502 || status === 503 || status === 504) {
      const suffix = detail && !/\bError 50[234]\b/i.test(detail) ? `（${detail}）` : '';
      return `Colab 暂时无法分配 ${gpu}（HTTP ${status}）${suffix}：当前算力池可能无空闲卡，或新账号需先在浏览器打开 colab.research.google.com 确认条款。请稍后重试或换用其他 GPU。`;
    }
    if (status === 400) return `Colab 拒绝了 ${gpu} 请求（HTTP 400）${detail ? `：${detail}` : '：当前账号可能无该型号配额，请换用其他 GPU 重试。'}`;
    if (status === 401 || status === 403) return `Colab 拒绝访问（HTTP ${status}）${detail ? `：${detail}` : '：请检查账号授权、代理出口或重新登录 Google。'}`;
    if (status === 429) return 'Colab 请求过于频繁（HTTP 429），请稍等片刻后重试。';
    return `Colab 请求失败${status ? `（HTTP ${status}）` : ''}${detail ? `：${detail}` : '。'}`;
  }
  return `Colab: ${code.replaceAll('_', ' ').toLowerCase()}.`;
}

export type { DirectBackend } from './protocol.js';
export type ColabPhase = 'idle' | 'authorizing' | 'assigning' | 'attaching' | 'bootstrapping' | 'needs_drive_consent' | 'ready' | 'stopping' | 'error';
export type DriveMode = 'retry_drive' | 'fallback_rclone' | 'fallback_hf';
export type ColabStartOptions = Partial<Pick<DirectBackend, 'accelerator' | 'high_mem' | 'launch_profile' | 'model_source' | 'transport'>> & { account?: string };
export type ColabActionableError = { code: string; message: string; retry_with_gpus?: DirectBackend['accelerator'][]; retry_with_accounts?: string[] };
export type ColabStateSnapshot = {
  backendId: string; phase: ColabPhase; logs: string[]; accounts: string[]; active_account?: string;
  uv_available: boolean; uv_install_command?: string; bridge_preparing?: boolean;
  has_rclone_config: boolean; endpoint?: string; consent_url?: string;
  actionable_error?: ColabActionableError; runtime?: string; balance?: number; burn_rate?: number;
  transport?: DirectBackend['transport']; model_source?: DirectBackend['model_source'];
};
export type ColabReconnectOptions = { renewMs?: number; retryDelaysMs?: number[] };
const DEFAULT_RENEW_MS = 45 * 60 * 1000;
const DEFAULT_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
type Runtime = {
  lastCellError?: string;
  driveToken?: string;
  id: string; phase: ColabPhase; logs: string[]; base: DirectBackend; config: DirectBackend;
  api?: ColabProtocol; vm?: string; session?: JupyterSession; bridge?: Awaited<ReturnType<typeof createBridge>>;
  url?: string; consent?: string; error?: ColabActionableError; balance?: number; rate?: number; monitor?: NodeJS.Timeout; launchId?: string;
  renewTimer?: NodeJS.Timeout; reconnecting?: Promise<JupyterSession | undefined>;
};

export class ColabRuntimeManager extends ColabLogin {
  private runtimes = new Map<string, Runtime>();
  private tails = new Map<string, Promise<unknown>>();
  private stopping = new Set<string>();
  private lifetime = new AbortController();
  private preparing = false;
  private readonly renewMs: number;
  private readonly retryDelaysMs: number[];
  constructor(private store: StudioStore, private fetcher: typeof fetch = fetch, secrets = new ColabSecretStore(store.dataDir),
    bridge: ColabBridge = createUvColabBridge(), reconnect: ColabReconnectOptions = {}) {
    super(secrets, bridge);
    this.renewMs = reconnect.renewMs ?? DEFAULT_RENEW_MS;
    this.retryDelaysMs = reconnect.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }
  override async beginLogin(includeDrive = true, backendId?: string) {
    const backend = await this.backend(backendId);
    if (this.preparing) throw new ColabError('LOGIN_BUSY');
    this.preparing = !this.bridge.warmed;
    try { return await super.beginLogin(includeDrive, backend.proxy_url); }
    finally { this.preparing = false; }
  }
  override async completeLogin(input: string, backendId?: string) {
    return super.completeLogin(input, (await this.backend(backendId)).proxy_url);
  }
  async saveRcloneConfig(value: string) {
    await this.secrets.update(data => { data.rclone_config = value.trim() ? value : undefined; });
    return { ok: true };
  }
  override async removeAccount(email: string) {
    if ([...this.runtimes.values()].some(runtime => runtime.api?.email === email && this.hasActiveRuntime(runtime.id))) {
      throw new ColabError('STOP_FIRST');
    }
    return super.removeAccount(email);
  }
  private async backend(backendId?: string) {
    const { registry } = await this.store.initialize();
    const active = registry.backends.find(item => item.id === registry.settings.active_backend_id);
    const id = backendId ?? (active?.type === 'colab_direct' ? active.id : 'colab_direct');
    const backend = registry.backends.find(item => item.id === id);
    if (backend?.type !== 'colab_direct') throw new ColabError('INVALID_BACKEND');
    return backend;
  }
  hasActiveRuntime(id: string) {
    return this.tails.has(id) || !!this.runtimes.get(id)?.vm;
  }
  activeEndpoints(backends: Backend[]) {
    const result: Record<string, string> = {};
    for (const backend of backends) {
      const runtime = this.runtimes.get(backend.id);
      if (backend.enabled && runtime?.phase === 'ready' && runtime.url && sameBackendEndpoint(runtime.base, backend)) result[backend.id] = runtime.url;
    }
    return result;
  }
  async state(backendId?: string): Promise<ColabStateSnapshot> {
    const backend = await this.backend(backendId);
    const runtime = this.runtimes.get(backend.id);
    const data = await this.secrets.read();
    const uv = await this.bridge.checkUv();
    const phase = runtime?.phase ?? 'idle';
    return { backendId: backend.id, phase: this.authorizing && phase === 'idle' ? 'authorizing' : phase,
      logs: [...(runtime?.logs ?? [])], accounts: Object.keys(data.accounts), active_account: runtime?.vm ? runtime.api?.email : data.active_account,
      uv_available: uv.available, uv_install_command: uv.available ? undefined : uv.installCommand,
      bridge_preparing: this.preparing, has_rclone_config: Boolean(data.rclone_config),
      endpoint: this.activeEndpoints([backend])[backend.id], consent_url: phase === 'needs_drive_consent' ? runtime?.consent : undefined,
      actionable_error: runtime?.error, runtime: runtime?.vm ? `Colab ${runtime.config.accelerator}` : undefined,
      balance: runtime?.balance, burn_rate: runtime?.rate, transport: runtime?.config.transport, model_source: runtime?.config.model_source };
  }
  async snapshot(id?: string) {
    const state = await this.state(id);
    if (state.phase === 'idle' && state.active_account && !this.runtimes.has(state.backendId)) {
      const { backendStatuses } = await this.store.initialize();
      if (backendStatuses[state.backendId]?.status === 'ready') return this.refresh(state.backendId);
    }
    return state;
  }
  private log(runtime: Runtime, line: string) {
    runtime.logs.push(redactSecrets(line).slice(0, 240));
    if (runtime.logs.length > 200) runtime.logs.shift();
  }
  private async phase(runtime: Runtime, phase: ColabPhase) {
    runtime.phase = phase;
    this.log(runtime, phase);
    const status = phase === 'idle' ? 'stopped' : phase === 'ready' || phase === 'error' ? phase : 'starting';
    const label = `Colab ${runtime.config.accelerator}`;
    const balance = runtime.balance === undefined ? '' : ` · ${runtime.balance.toFixed(2)} CU`;
    await this.store.updateBackendStatus(runtime.id, (_previous, { registry }) => {
      const current = registry.backends.find(backend => backend.id === runtime.id);
      if (!current || !sameBackendEndpoint(runtime.base, current)) return undefined;
      return { source: 'colab_direct', status, runtime: label, summary: `${label} · ${phase}${balance}`,
        burn_rate: phase === 'idle' ? '0.00/hr' : runtime.rate === undefined ? undefined : `${runtime.rate.toFixed(2)}/hr`,
        updated_at: new Date().toISOString() };
    });
  }
  private async operate(id: string | undefined, work: (runtime: Runtime, backend: DirectBackend) => Promise<void>) {
    const key = (await this.backend(id)).id;
    const task = (this.tails.get(key) ?? Promise.resolve()).then(async () => {
      this.lifetime.signal.throwIfAborted();
      const backend = await this.backend(key);
      const runtime: Runtime = this.runtimes.get(backend.id) ?? { id: backend.id, base: backend, config: backend, phase: 'idle', logs: [] };
      this.runtimes.set(runtime.id, runtime);
      runtime.error = undefined;
      try { await work(runtime, backend); }
      catch (error) {
        if (this.lifetime.signal.aborted) throw new ColabError('DISPOSED');
        if (error instanceof ColabError && error.code === 'CONSENT_REQUIRED' && runtime.config.model_source === 'drive_first' && runtime.vm) {
          runtime.consent = error.consent_url;
          runtime.driveToken = error.xsrf_token;
          await this.phase(runtime, 'needs_drive_consent');
        } else {
          const code = error instanceof ColabError ? error.code : 'COLAB_FAILED';
          const status = error instanceof ColabError && error.status ? error.status : 0;
          const detail = error instanceof ColabError && error.detail ? redactSecrets(error.detail).trim().slice(0, 160) : '';
          this.log(runtime, `${runtime.phase}: ${code}${status ? ` (HTTP ${status})` : ''}${detail ? ` — ${detail}` : ''}`);
          const accounts = Object.keys((await this.secrets.read()).accounts).filter(email => email !== runtime.api?.email);
          runtime.error = { code, message: formatColabError(code, status, detail, runtime.config.accelerator, runtime.lastCellError),
            retry_with_gpus: (['L4', 'T4', 'A100', 'NONE'] as const).filter(gpu => gpu !== runtime.config.accelerator), retry_with_accounts: accounts };
          if (runtime.phase !== 'ready' && runtime.phase !== 'needs_drive_consent') await this.phase(runtime, 'error');
        }
      }
      return this.state(runtime.id);
    });
    const tail = task.catch(() => undefined);
    this.tails.set(key, tail);
    try { return await task; }
    finally { if (this.tails.get(key) === tail) this.tails.delete(key); }
  }
  start(backendId?: string, options: ColabStartOptions = {}) {
    return this.connect(backendId, options, false);
  }
  refresh(backendId?: string) { return this.connect(backendId, {}, true); }
  private async discover(runtime: Runtime, api: ColabProtocol, refresh: boolean) {
    const path = join(this.store.dataDir, '.colab-assignment.lock');
    const lock = await acquireLock(path);
    try {
      await lock.writeFile(`${process.pid}\n`);
      const active = await api.list();
      if (this.stopping.has(runtime.id)) return;
      const gpu = (item: typeof active[number]) => item.accelerator || (item.variant === 'GPU' || item.variant === 1 ? 'UNKNOWN' : 'NONE');
      let vm = active.find(item => runtime.vm ? item.endpoint === runtime.vm : gpu(item) === runtime.config.accelerator);
      if (!vm && active.length) throw new ColabError('GPU_MISMATCH');
      if (!vm && runtime.vm) throw new ColabError('RUNTIME_MISSING');
      if (!vm && refresh) return;
      if (!vm) {
        await this.phase(runtime, 'assigning');
        if (this.stopping.has(runtime.id)) return;
        this.lifetime.signal.throwIfAborted();
        vm = await api.assign(runtime.config);
      }
      if ([...this.runtimes.values()].some(other => other !== runtime && other.vm === vm.endpoint)) throw new ColabError('ALREADY_ATTACHED');
      runtime.vm = vm.endpoint;
      if (gpu(vm) !== runtime.config.accelerator) throw new ColabError('GPU_MISMATCH');
      return vm;
    } finally { await lock.close(); await rm(path, { force: true }); }
  }
  private connect(id: string | undefined, options: ColabStartOptions, refresh: boolean) {
    return this.operate(id, async (runtime, backend) => {
      if (!backend.enabled) throw new ColabError('BACKEND_DISABLED');
      const data = await this.secrets.read();
      const { account, ...overrides } = options;
      const email = account ?? data.active_account;
      if (!email || !data.accounts[email]) throw new ColabError('LOGIN_REQUIRED');
      if (runtime.vm && runtime.api?.email !== email) throw new ColabError('STOP_FIRST');
      if (runtime.phase === 'ready' || runtime.phase === 'needs_drive_consent') {
        if (!sameBackendEndpoint(runtime.base, backend) || Object.entries(overrides).some(([key, value]) => runtime.config[key as keyof DirectBackend] !== value)) throw new ColabError('STOP_FIRST');
        return;
      }
      runtime.base = backend;
      runtime.config = { ...backend, ...overrides };
      const api = runtime.api = new ColabProtocol(this.secrets, email, this.bridge, backend.proxy_url, this.fetcher, this.lifetime.signal);
      const vm = await this.discover(runtime, api, refresh);
      if (!vm || this.stopping.has(runtime.id)) return;
      await this.phase(runtime, 'attaching');
      const usage = await api.usage().catch(() => undefined);
      runtime.balance = Number.isFinite(usage?.balance) ? usage?.balance : undefined;
      runtime.rate = Number.isFinite(usage?.rate) ? usage?.rate : undefined;
      await runtime.session?.destroy();
      if (this.stopping.has(runtime.id)) return;
      this.lifetime.signal.throwIfAborted();
      const session = await api.attach(vm, backend.proxy_url, this.lifetime.signal);
      if (this.lifetime.signal.aborted || this.stopping.has(runtime.id)) { session.close(); return; }
      this.bindSession(runtime, session);
      if (refresh) {
        await session.execute("import urllib.request\nwith urllib.request.urlopen('http://127.0.0.1:8188/system_stats',timeout=5) as result: result.read(1)");
        const minutes = runtime.config.idle_shutdown_minutes;
        if (minutes) {
          const saved = (await session.execute(readWatchdog)).trim();
          if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(saved)) runtime.launchId = saved;
          else {
            runtime.launchId = randomUUID();
            await session.execute(resumeWatchdog(minutes, runtime.launchId));
          }
        }
        await this.transport(runtime, runtime.config.transport);
      } else await this.boot(runtime);
    });
  }
  private async boot(runtime: Runtime, restart = false) {
    runtime.lastCellError = undefined;
    const { config, session, api, vm } = runtime;
    if (!session || !api || !vm) throw new ColabError('NOT_STARTED');
    await this.phase(runtime, 'bootstrapping');
    const drive = !restart && config.model_source === 'drive_first';
    let pendingToken = drive ? runtime.driveToken : undefined;
    runtime.driveToken = undefined;
    if (drive && !pendingToken) await api.drive(vm);
    let input: string | undefined;
    if (!restart && config.model_source === 'rclone_fallback') {
      const conf = (await this.secrets.read()).rclone_config;
      if (!conf) throw new ColabError('RCLONE_REQUIRED');
      input = Buffer.from(conf).toString('base64');
    }
    runtime.launchId = randomUUID();
    await session.execute(restart ? launch(config, runtime.launchId) : bootstrap(config, runtime.launchId), { timeout: 3600000, input,
      authorize: drive ? () => {
        const token = pendingToken;
        pendingToken = undefined;
        return api.drive(vm, true, token);
      } : undefined, stream: text => {
        for (const raw of text.split(/\r?\n/)) {
          const line = raw.trim();
          if (line.startsWith('[error]')) {
            runtime.lastCellError = line.replace(/^\[error\]\s*/, '').trim();
            this.log(runtime, line);
          } else if (line.startsWith('STUDIO_STAGE:') || line.includes('STUDIO_READY')) this.log(runtime, line);
        }
      } });
    await this.transport(runtime, config.transport);
  }
  private bindSession(runtime: Runtime, session: JupyterSession) {
    runtime.session = session;
    session.onDisconnect = () => {
      if (runtime.session !== session) return;
      if (this.lifetime.signal.aborted || this.stopping.has(runtime.id) || runtime.phase !== 'ready') {
        this.detach(runtime);
        return;
      }
      void this.recoverSession(runtime, session, 'disconnect');
    };
  }
  private scheduleRenew(runtime: Runtime, session: JupyterSession, delayMs = this.renewMs) {
    clearTimeout(runtime.renewTimer);
    runtime.renewTimer = undefined;
    if (delayMs <= 0 || this.lifetime.signal.aborted || this.stopping.has(runtime.id) || runtime.phase !== 'ready') return;
    runtime.renewTimer = setTimeout(() => {
      if (runtime.session === session && runtime.phase === 'ready') void this.recoverSession(runtime, session, 'renew');
    }, delayMs).unref();
  }
  private recoverSession(runtime: Runtime, staleSession: JupyterSession, reason: 'renew' | 'disconnect'): Promise<JupyterSession | undefined> {
    if (runtime.reconnecting) return runtime.reconnecting;
    const active = () => !this.lifetime.signal.aborted && !this.stopping.has(runtime.id)
      && runtime.phase === 'ready' && runtime.session === staleSession && Boolean(runtime.api && runtime.vm);
    const task = (async (): Promise<JupyterSession | undefined> => {
      if (!active()) return undefined;
      const api = runtime.api!;
      const endpoint = runtime.vm!;
      const attempts = reason === 'renew' ? [0] : [0, ...this.retryDelaysMs];
      for (const delay of attempts) {
        if (delay > 0) {
          try { await sleep(delay, undefined, { signal: this.lifetime.signal }); }
          catch { return undefined; }
        }
        if (!active()) return undefined;
        try {
          const list = await api.list();
          if (!active()) return undefined;
          const vm = list.find(item => item.endpoint === endpoint);
          if (!vm) throw new ColabError('RUNTIME_MISSING');
          const next = await api.attach(vm, runtime.config.proxy_url, this.lifetime.signal);
          if (!active()) { await next.destroy().catch(() => undefined); return undefined; }
          this.bindSession(runtime, next);
          this.log(runtime, reason === 'renew' ? 'session_refreshed' : 'session_reconnected');
          this.scheduleRenew(runtime, next);
          if (runtime.config.idle_shutdown_minutes) {
            clearTimeout(runtime.monitor);
            this.monitor(runtime, next);
          }
          void (reason === 'renew' ? staleSession.drainAndDestroy() : staleSession.destroy()).catch(() => undefined);
          return next;
        } catch (error) {
          if (error instanceof ColabError && error.code === 'RUNTIME_MISSING') break;
          if (reason === 'renew') {
            const detail = error instanceof ColabError ? error.code : error instanceof Error ? error.message : 'UNKNOWN';
            this.log(runtime, `session_refresh_deferred: ${detail}`);
            this.scheduleRenew(runtime, staleSession, Math.min(this.renewMs, 60_000));
            return runtime.session;
          }
        }
      }
      if (active()) {
        this.log(runtime, 'session_reconnect_failed');
        this.detach(runtime);
        await this.phase(runtime, 'error').catch(() => undefined);
      }
      return undefined;
    })().finally(() => {
      if (runtime.reconnecting === task) runtime.reconnecting = undefined;
    });
    runtime.reconnecting = task;
    return task;
  }
  private detach(runtime: Runtime) {
    clearTimeout(runtime.monitor);
    clearTimeout(runtime.renewTimer);
    runtime.renewTimer = undefined;
    runtime.bridge?.close();
    runtime.bridge = undefined;
    runtime.url = undefined;
  }
  private async transport(runtime: Runtime, mode: DirectBackend['transport']) {
    const session = runtime.session!;
    this.detach(runtime);
    this.lifetime.signal.throwIfAborted();
    if (mode === 'cloudflared') {
      const url = (await session.execute(startTunnel, { timeout: 120000 })).trim();
      if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(url)) throw new ColabError('TUNNEL_FAILED');
      runtime.url = url;
    } else {
      await session.execute(stopTunnel);
      runtime.bridge = await createBridge(async () => {
        if (runtime.reconnecting) await runtime.reconnecting.catch(() => undefined);
        return runtime.phase === 'ready' ? runtime.session : undefined;
      });
      runtime.url = runtime.bridge.url;
    }
    if (this.lifetime.signal.aborted) { this.detach(runtime); return; }
    runtime.config.transport = mode;
    if (runtime.base.transport !== mode) {
      await this.store.updateRegistry(registry => {
        const current = registry.backends.find(item => item.id === runtime.id);
        if (current?.type !== 'colab_direct' || !sameBackendEndpoint(runtime.base, current)) throw new ColabError('BACKEND_CHANGED');
        current.transport = mode;
      });
      runtime.base = { ...runtime.base, transport: mode };
    }
    await this.phase(runtime, 'ready');
    this.scheduleRenew(runtime, session);
    if (runtime.config.idle_shutdown_minutes) this.monitor(runtime, session);
  }
  private monitor(runtime: Runtime, session: JupyterSession) {
    const launchId = runtime.launchId;
    if (!launchId) return;
    const active = () => !this.lifetime.signal.aborted && runtime.phase === 'ready' && runtime.session === session && launchId === runtime.launchId;
    if (!active()) return;
    runtime.monitor = setTimeout(async () => {
      try {
        const result = await session.execute(`from pathlib import Path
marker = Path('/content/.studio-idle.log')
if marker.exists() and 'STUDIO_IDLE_SHUTDOWN${launchId}' in marker.read_text(): print('STUDIO_IDLE_SHUTDOWN')`);
        if (!active()) return;
        if (result.trim() === 'STUDIO_IDLE_SHUTDOWN') {
          this.log(runtime, 'STUDIO_IDLE_SHUTDOWN');
          await this.stopRuntime(runtime.id);
          return;
        }
      } catch { if (!active()) return; }
      this.monitor(runtime, session);
    }, 30000).unref();
  }
  continueAfterDriveConsent(id: string | undefined, mode: DriveMode) {
    return this.operate(id, async runtime => {
      if (runtime.phase !== 'needs_drive_consent') throw new ColabError('NOT_WAITING');
      if (mode === 'fallback_rclone' && !(await this.secrets.read()).rclone_config) throw new ColabError('RCLONE_REQUIRED');
      runtime.consent = undefined;
      if (mode !== 'retry_drive') runtime.driveToken = undefined;
      runtime.config.model_source = mode === 'retry_drive' ? 'drive_first' : mode === 'fallback_rclone' ? 'rclone_fallback' : 'hf_direct';
      await this.boot(runtime);
    });
  }
  restartComfyUI(id?: string) {
    return this.operate(id, async runtime => {
      if (runtime.phase !== 'ready') throw new ColabError('NOT_STARTED');
      this.detach(runtime);
      await this.boot(runtime, true);
    });
  }
  switchTransport(id: string | undefined, mode: DirectBackend['transport']) {
    return this.operate(id, async runtime => {
      if (runtime.phase !== 'ready') throw new ColabError('NOT_STARTED');
      await this.phase(runtime, 'attaching');
      await this.transport(runtime, mode);
    });
  }
  async stopRuntime(id?: string) {
    const backend = await this.backend(id);
    const pending = this.runtimes.get(backend.id);
    this.stopping.add(backend.id);
    if (pending?.phase === 'bootstrapping' || pending?.phase === 'attaching') pending.session?.close();
    return this.operate(backend.id, async runtime => {
      this.stopping.delete(backend.id);
      runtime.lastCellError = undefined;
      await this.phase(runtime, 'stopping');
      this.detach(runtime);
      runtime.consent = undefined;
      runtime.driveToken = undefined;
      if (runtime.session) {
        await runtime.session.execute(`${stopTunnel}\n${stopComfy}`, { timeout: 35000 }).catch(() => undefined);
        await runtime.session.destroy();
        runtime.session = undefined;
      }
      if (runtime.vm && runtime.api) await runtime.api.unassign(runtime.vm);
      runtime.vm = undefined;
      runtime.launchId = undefined;
      runtime.api = undefined;
      runtime.rate = 0;
      await this.phase(runtime, 'idle');
    });
  }
  dispose() {
    this.lifetime.abort();
    this.cancelLogin();
    for (const runtime of this.runtimes.values()) {
      this.detach(runtime);
      runtime.session?.close();
    }
  }
}
