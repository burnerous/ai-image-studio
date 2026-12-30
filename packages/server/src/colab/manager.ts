import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquireLock, sameBackendEndpoint, StudioStore } from '../registry.js';
import type { Backend } from '../schema.js';
import { createBridge } from './bridge.js';
import { ColabLogin } from './login.js';
import { bootstrap, launch, readWatchdog, resumeWatchdog, startTunnel, stopComfy, stopTunnel } from './profiles.js';
import { ColabError, ColabProtocol, type Assignment, type DirectBackend, type JupyterSession } from './protocol.js';
import { ColabSecretStore, redactSecrets } from './secrets.js';
import { createUvColabBridge, type ColabBridge } from './bridge-cli.js';

export function bridgeMessage(code: string) {
  if (code === 'UV_REQUIRED') return '请先安装 uv，然后在 Colab 运行抽屉中重新检测。';
  if (code === 'BRIDGE_MISSING') return '缺少 workers/colab_bridge.py，请重新安装完整的 Studio 插件。';
}

function formatColabError(code: string, status: number, detail: string, accelerator?: DirectBackend['accelerator'], lastCellError?: string, detected?: DirectBackend['accelerator'][]) {
  const bridged = bridgeMessage(code);
  if (bridged) return bridged;
  if (code === 'GPU_MISMATCH' || code === 'AMBIGUOUS_RUNTIME') {
    const found = detected?.length ? detected.map(gpuLabel).join('、') : '未知型号';
    if (code === 'AMBIGUOUS_RUNTIME') return `检测到多个运行时（${found}），无法确定要接管的笔记本。请选择仅有一个运行时的型号，或在 Colab 中关闭多余的运行时。`;
    return `检测到运行中的 ${found}，与所选的 ${gpuLabel(accelerator ?? 'L4')} 不匹配。请直接接管已有运行时，或先在 Colab 中停止它再重试。`;
  }
  if (code === 'UNKNOWN_ACCELERATOR') return '无法识别运行时的加速器型号，已取消接管。请在 Colab 网页中检查运行时类型。';
  if (code === 'RUNTIME_MISSING') return '找不到所选账号和型号的运行时。请在 Colab 网页中确认它仍在运行。';
  if (code === 'WEB_RUNTIME_TIMEOUT') return '等待网页开卡超时。请确认网页使用同一 Google 账号，选择 GPU 并点击「连接」，再试「网页开卡并接管」。';
  if (code === 'LOGIN_BUSY') return '正在准备 Google 登录环境，请稍候。';
  if (code === 'LOGIN_EXPIRED') return '本次登录会话已过期或被取消，请重新点击「一键登录 Google」。';
  if (code === 'INVALID_CALLBACK') return '回调地址或授权码无效，请重新发起登录或确认粘贴内容完整。';
  if (code === 'INVALID_PROXY') return '代理地址格式无效，请使用不含账号密码的 http:// 或 https:// 代理源地址。';
  if (code === 'MISSING_REQUIRED_SCOPE') return `Google 授权缺少必要权限${detail ? `（${detail}）` : ''}，请重新登录并勾选 Colab 与邮箱权限。`;
  if (code === 'MISSING_REFRESH_TOKEN') return 'Google 未返回刷新令牌，请重新点击「一键登录 Google」并在授权页重新确认。';
  if (code === 'SECRETS_WRITE_FAILED') return '无法加密保存 Google 登录凭据（DPAPI 或本地文件写入失败），请检查系统凭据环境与数据目录权限。';
  if (code === 'OAUTH_ERROR') return `Google 授权失败${detail ? `：${detail}` : ''}。请重新发起登录。`;
  if (code === 'CONNECTION_FAILED') return detail ? `无法连接 Google / Colab，请检查网络或代理设置（${detail}）。` : '无法连接 Colab，请检查网络或代理设置。';
  if (code === 'BRIDGE_FAILED') return `Colab 桥接组件执行失败${detail ? `：${detail}` : ''}。请检查 uv 环境、代理设置或抽屉日志。`;
  if (code === 'BRIDGE_TIMEOUT') return '等待 Colab 响应超时。';
  if (code === 'CELL_FAILED' && lastCellError) return `Colab cell failed: ${redactSecrets(lastCellError).slice(0, 180)}`;
  if (code === 'STOP_FIRST') return '请先停止当前 Colab 实例，再切换账号或运行设置。';
  if (code === 'TOO_MANY_ACTIVE_RUNTIMES') return 'Stop another runtime or select a different account.';
  if (code === 'INVALID_RESPONSE') {
    return `Colab 返回了非预期的响应${status ? `（HTTP ${status}）` : ''}${detail ? `：${detail}。` : '。'}请检查代理设置或稍后重试。`;
  }
  if (code === 'REQUEST_FAILED') {
    if (accelerator === undefined) {
      if (status === 502 || status === 503 || status === 504) {
        return `Google / Colab 服务暂时不可用（HTTP ${status}）${detail ? `：${detail}` : ''}，请稍后重试或检查代理设置。`;
      }
      if (status === 400) return `Google / Colab 拒绝了请求（HTTP 400）${detail ? `：${detail}` : ''}。`;
      if (status === 401 || status === 403) return `Google / Colab 拒绝访问（HTTP ${status}）${detail ? `：${detail}` : '：请检查账号授权、代理出口或重新登录 Google。'}`;
      if (status === 429) return 'Google / Colab 请求过于频繁（HTTP 429），请稍等片刻后重试。';
      return `Google / Colab 请求失败${status ? `（HTTP ${status}）` : ''}${detail ? `：${detail}` : '。'}`;
    }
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

export function formatColabToolError(error: unknown): string {
  const code = error instanceof ColabError ? error.code : 'COLAB_FAILED';
  const status = error instanceof ColabError && error.status ? error.status : 0;
  const detail = error instanceof ColabError && error.detail ? redactSecrets(error.detail).trim().slice(0, 160) : '';
  return bridgeMessage(code) ?? formatColabError(code, status, detail);
}

export type { DirectBackend } from './protocol.js';
export type ColabPhase = 'idle' | 'authorizing' | 'assigning' | 'waiting_web_runtime' | 'attaching' | 'bootstrapping' | 'needs_drive_consent' | 'ready' | 'stopping' | 'error';
export type DriveMode = 'retry_drive' | 'fallback_rclone' | 'fallback_hf';
export type ColabStartOptions = Partial<Pick<DirectBackend, 'accelerator' | 'high_mem' | 'launch_profile' | 'model_source' | 'transport'>> & { account?: string };
export type ColabActionableError = {
  code: string; message: string; retry_with_gpus?: DirectBackend['accelerator'][]; retry_with_accounts?: string[];
  detected_gpus?: DirectBackend['accelerator'][]; detected_account?: string; can_adopt_web?: boolean;
};
export type ColabAssignProgress = {
  mode: 'headless' | 'web_wait'; attempt: number; max_attempts: number; elapsed_sec: number;
  next_retry_in_sec?: number; last_status?: number; detail?: string;
};
export type ColabStateSnapshot = {
  backendId: string; phase: ColabPhase; logs: string[]; accounts: string[]; active_account?: string;
  uv_available: boolean; uv_install_command?: string; bridge_preparing?: boolean;
  has_rclone_config: boolean; endpoint?: string; consent_url?: string;
  actionable_error?: ColabActionableError; assign_progress?: ColabAssignProgress; runtime?: string; balance?: number; burn_rate?: number;
  transport?: DirectBackend['transport']; model_source?: DirectBackend['model_source'];
};
export type ColabReconnectOptions = { renewMs?: number; retryDelaysMs?: number[]; keepAliveMs?: number };
const DEFAULT_RENEW_MS = 45 * 60 * 1000;
const DEFAULT_KEEP_ALIVE_MS = 5 * 60 * 1000;
const DEFAULT_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
const DEFAULT_ASSIGN_POLICY = {
  maxAttempts: 8, maxDurationMs: 180_000, backoffsMs: [4_000, 8_000, 14_000, 20_000, 25_000],
  jitterRatio: 0.2, webPollIntervalMs: 3_000, webWaitTimeoutMs: 300_000, webProbeExpiryMs: 15_000,
  cleanupBackoffsMs: [0, 500, 1_500], cleanupTimeoutMs: 10_000,
};
export type ColabAssignPolicy = typeof DEFAULT_ASSIGN_POLICY;
type Accelerator = DirectBackend['accelerator'];
type ConnectMode = 'start' | 'refresh' | 'web' | 'adopt_only';
const gpuLabel = (gpu: Accelerator) => gpu === 'NONE' ? 'CPU' : gpu;
function gpu(item: Assignment) {
  return item.accelerator || (item.variant === 'GPU' || item.variant === 1 ? 'UNKNOWN' : 'NONE');
}
function isAccelerator(value: string): value is Accelerator {
  return ['NONE', 'T4', 'L4', 'A100'].includes(value);
}
function pickWebRuntime(active: Assignment[], preferred: Accelerator | undefined, exact: boolean) {
  const matches = active.filter(item => gpu(item) === preferred);
  if (matches.length === 1) return matches[0];
  if (exact && !matches.length) throw new ColabError('RUNTIME_MISSING');
  if (active.length > 1) throw mismatch(active, 'AMBIGUOUS_RUNTIME');
  if (active.length && !isAccelerator(gpu(active[0]))) throw new ColabError('UNKNOWN_ACCELERATOR');
  return active[0];
}
function mismatch(active: Assignment[], code = 'GPU_MISMATCH') {
  const error = new ColabError(code);
  error.detected_gpus = [...new Set(active.map(gpu).filter(isAccelerator))];
  return error;
}
function retryable(error: unknown): error is ColabError {
  return error instanceof ColabError && (error.code === 'CONNECTION_FAILED' || error.code === 'BRIDGE_TIMEOUT'
    || (error.code === 'REQUEST_FAILED' && [408, 502, 503, 504].includes(error.status)));
}
type Runtime = {
  startupAbort?: AbortController; assignProgress?: ColabAssignProgress; assignStartedAt?: number; retryAt?: number;
  probeExpiresAt?: number;
  lastCellError?: string;
  driveToken?: string;
  id: string; phase: ColabPhase; logs: string[]; base: DirectBackend; config: DirectBackend;
  api?: ColabProtocol; vm?: string; session?: JupyterSession; bridge?: Awaited<ReturnType<typeof createBridge>>;
  url?: string; consent?: string; error?: ColabActionableError; balance?: number; rate?: number; monitor?: NodeJS.Timeout; launchId?: string;
  renewTimer?: NodeJS.Timeout; reconnecting?: Promise<JupyterSession | undefined>;
  keepAliveTimer?: NodeJS.Timeout; keepAliveAbort?: AbortController;
};

export class ColabRuntimeManager extends ColabLogin {
  private runtimes = new Map<string, Runtime>();
  private loginLogs = new Map<string, string[]>();
  private loginErrors = new Map<string, ColabActionableError>();
  private tails = new Map<string, Promise<unknown>>();
  private acquisitionGen = new Map<string, number>();
  private requestOrder: Promise<unknown> = Promise.resolve();
  private releasing = new Set<string>();
  private stopping = new Set<string>();
  private lifetime = new AbortController();
  private preparingGen = 0;
  private readonly renewMs: number;
  private readonly keepAliveMs: number;
  private readonly retryDelaysMs: number[];
  private readonly assignPolicy: ColabAssignPolicy;
  constructor(private store: StudioStore, private fetcher: typeof fetch = fetch, secrets = new ColabSecretStore(store.dataDir),
    bridge: ColabBridge = createUvColabBridge(), reconnect: ColabReconnectOptions = {}, assignPolicy: Partial<ColabAssignPolicy> = {}) {
    super(secrets, bridge);
    this.renewMs = reconnect.renewMs ?? DEFAULT_RENEW_MS;
    this.keepAliveMs = reconnect.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
    this.retryDelaysMs = reconnect.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.assignPolicy = { ...DEFAULT_ASSIGN_POLICY, ...assignPolicy };
  }
  private isAuthRuntimeError(runtime?: Runtime) {
    return Boolean(runtime && !runtime.vm && !this.tails.has(runtime.id) && runtime.phase === 'error' && runtime.error?.code === 'LOGIN_REQUIRED');
  }
  private appendLog(backendId: string, line: string) {
    const text = redactSecrets(line).slice(0, 240);
    const runtime = this.runtimes.get(backendId);
    if (runtime) {
      runtime.logs.push(text);
      if (runtime.logs.length > 200) runtime.logs.shift();
      return;
    }
    const entries = this.loginLogs.get(backendId) ?? [];
    entries.push(text);
    if (entries.length > 200) entries.shift();
    this.loginLogs.set(backendId, entries);
  }
  protected override async onLoginSuccess(backendId: string | undefined, gen: number) {
    if (!backendId || !this.isCurrentLoginGen(gen)) return;
    this.loginErrors.delete(backendId);
    this.appendLog(backendId, 'login: ok');
    const runtime = this.runtimes.get(backendId);
    if (runtime && this.isAuthRuntimeError(runtime)) {
      runtime.error = undefined;
      try {
        await this.phase(runtime, 'idle');
      } catch {
        runtime.phase = 'idle';
        this.appendLog(backendId, 'login: status_sync_failed');
      }
    } else if (runtime && runtime.phase === 'idle') {
      runtime.error = undefined;
    }
  }
  protected override onLoginFailure(backendId: string | undefined, error: unknown, source: 'begin' | 'loopback' | 'manual', gen: number) {
    if (!this.isCurrentLoginGen(gen)) return;
    const key = backendId ?? 'colab_direct';
    const code = error instanceof ColabError ? error.code : 'COLAB_FAILED';
    const status = error instanceof ColabError && error.status ? error.status : 0;
    const detail = error instanceof ColabError && error.detail ? redactSecrets(error.detail).trim().slice(0, 160) : '';
    this.appendLog(key, `login (${source}): ${code}${status ? ` (HTTP ${status})` : ''}${detail ? ` — ${detail}` : ''}`);
    this.loginErrors.set(key, { code, message: formatColabError(code, status, detail) });
  }
  override async beginLogin(includeDrive = true, backendId?: string) {
    if (this.preparingGen !== 0) throw new ColabError('LOGIN_BUSY');
    const gen = this.nextLoginGen();
    if (!this.bridge.warmed) this.preparingGen = gen;
    let targetBackendId: string | undefined;
    try {
      const backend = await this.backend(backendId);
      targetBackendId = backend.id;
      if (!this.isCurrentLoginGen(gen)) throw new ColabError('LOGIN_EXPIRED');
      this.loginErrors.delete(backend.id);
      return await super.beginLogin(includeDrive, backend.proxy_url, backend.id, gen);
    } catch (error) {
      if (targetBackendId && this.isCurrentLoginGen(gen)) this.onLoginFailure(targetBackendId, error, 'begin', gen);
      throw error;
    } finally { if (this.preparingGen === gen) this.preparingGen = 0; }
  }
  override async completeLogin(input: string, backendId?: string) {
    if (backendId !== undefined) {
      const backend = await this.backend(backendId);
      return super.completeLogin(input, undefined, backend.id);
    }
    const pendingId = this.pendingLoginBackendId;
    if (pendingId !== undefined) return super.completeLogin(input, undefined, pendingId);
    const backend = await this.backend();
    return super.completeLogin(input, backend.proxy_url, backend.id);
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
    if (runtime?.phase === 'waiting_web_runtime' && !runtime.vm && !runtime.startupAbort && !this.tails.has(runtime.id)
        && runtime.probeExpiresAt !== undefined && performance.now() >= runtime.probeExpiresAt) {
      runtime.api = undefined;
      await this.phase(runtime, 'idle');
    }
    const data = await this.secrets.read();
    const uv = await this.bridge.checkUv();
    const phase = runtime?.phase ?? 'idle';
    const authorizing = this.isAuthorizing(backend.id);
    const loginError = this.loginErrors.get(backend.id);
    const effectivePhase: ColabPhase = authorizing && (phase === 'idle' || this.isAuthRuntimeError(runtime)) ? 'authorizing' : phase;
    const actionableError = loginError ?? (authorizing && this.isAuthRuntimeError(runtime) ? undefined : runtime?.error);
    return { backendId: backend.id, phase: effectivePhase,
      logs: [...(runtime?.logs ?? this.loginLogs.get(backend.id) ?? [])], accounts: Object.keys(data.accounts),
      active_account: runtime?.vm || runtime?.assignProgress ? runtime.api?.email : data.active_account,
      uv_available: uv.available, uv_install_command: uv.available ? undefined : uv.installCommand,
      bridge_preparing: this.preparingGen !== 0, has_rclone_config: Boolean(data.rclone_config),
      endpoint: this.activeEndpoints([backend])[backend.id], consent_url: phase === 'needs_drive_consent' ? runtime?.consent : undefined,
      actionable_error: actionableError, runtime: runtime?.vm ? `Colab ${runtime.config.accelerator}` : undefined,
      assign_progress: runtime?.assignProgress && {
        ...runtime.assignProgress,
        ...(runtime.assignStartedAt !== undefined && { elapsed_sec: Math.floor((performance.now() - runtime.assignStartedAt) / 1000) }),
        ...(runtime.retryAt !== undefined && { next_retry_in_sec: Math.max(0, Math.ceil((runtime.retryAt - performance.now()) / 1000)) }),
      },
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
    runtime.probeExpiresAt = undefined;
    if (phase !== 'assigning' && phase !== 'waiting_web_runtime') {
      runtime.assignProgress = undefined;
      runtime.assignStartedAt = runtime.retryAt = undefined;
    }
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
  private registerRequest(backendId?: string) {
    // Resolve the default backend in request order. Concurrent registry reads can finish out of order.
    // Only registration is shared. Each backend has its own operation queue.
    const request = this.requestOrder.then(async () => {
      const id = backendId ?? (await this.backend()).id;
      const generation = (this.acquisitionGen.get(id) ?? 0) + 1;
      this.acquisitionGen.set(id, generation);
      return { id, generation };
    });
    this.requestOrder = request.catch(() => undefined);
    return request;
  }
  private async operate(id: string | undefined, work: (runtime: Runtime, backend: DirectBackend) => Promise<void>, generation?: number) {
    const key = id ?? (await this.backend()).id;
    const task = (this.tails.get(key) ?? Promise.resolve()).then(async () => {
      this.lifetime.signal.throwIfAborted();
      const backend = await this.backend(key);
      if (generation !== undefined && this.acquisitionGen.get(key) !== generation) return this.state(key);
      const runtime: Runtime = this.runtimes.get(backend.id) ?? {
        id: backend.id, base: backend, config: backend, phase: 'idle', logs: this.loginLogs.get(backend.id) ?? [],
      };
      this.loginLogs.delete(backend.id);
      this.loginErrors.delete(runtime.id);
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
          const detected = error instanceof ColabError ? error.detected_gpus : undefined;
          const canAdopt = error instanceof ColabError && error.can_adopt_web;
          let message = formatColabError(code, status, detail, runtime.config.accelerator, runtime.lastCellError, detected);
          if (canAdopt && code !== 'WEB_RUNTIME_TIMEOUT') message += ' Google 的 /tun/m/assign 在分配 L4/A100 时常返回 HTTP 503，建议改用「网页开卡并接管」。';
          runtime.error = { code, message, ...(detected && { detected_gpus: detected, detected_account: runtime.api?.email }),
            ...(canAdopt && { can_adopt_web: true }),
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
  async start(backendId?: string, options: ColabStartOptions = {}) {
    const { id, generation } = await this.registerRequest(backendId);
    return this.connect(id, options, 'start', generation);
  }
  refresh(backendId?: string) { return this.connect(backendId, {}, 'refresh'); }
  async adoptWebRuntime(backendId?: string, { wait = true, adopt_only = false, ...options }: ColabStartOptions & { wait?: boolean; adopt_only?: boolean } = {}) {
    const { id, generation } = await this.registerRequest(backendId);
    const pending = this.runtimes.get(id);
    if (pending?.vm) {
      return { ...await this.state(id), actionable_error: { code: 'STOP_FIRST',
        message: formatColabError('STOP_FIRST', 0, '', pending.config.accelerator) } };
    }
    // Interrupt acquisition before queuing behind it. A switch must leave late VMs available to list().
    pending?.startupAbort?.abort('web');
    return this.connect(id, options, adopt_only ? 'adopt_only' : 'web', generation, wait);
  }
  private async assignHeadless(runtime: Runtime, api: ColabProtocol, signal: AbortSignal) {
    const { maxAttempts, maxDurationMs, backoffsMs, jitterRatio } = this.assignPolicy;
    const { config } = runtime;
    const nbh = randomUUID().replaceAll('-', '_') + '........';
    const claim = (vm: Assignment) => this.withAssignmentLock(() => this.claim(runtime, vm, signal, false));
    await this.phase(runtime, 'assigning');
    const start = runtime.assignStartedAt = performance.now();
    const remaining = () => maxDurationMs - (performance.now() - start);
    const deadline = AbortSignal.timeout(maxDurationMs);
    const attemptSignal = AbortSignal.any([signal, deadline]);
    let last: ColabError | undefined;
    const reconcile = async () => {
      try {
        const result = await api.reconcileAssign(config, nbh, { signal });
        return 'assignment' in result ? result.assignment : null;
      } catch (error) {
        if (!retryable(error)) throw error;
        this.log(runtime, `reconcile-assign: ${error.code}${error.status ? ` (HTTP ${error.status})` : ''}`);
      }
    };
    let attempted = false;
    try {
      for (let attempt = 1; attempt <= maxAttempts && remaining() > 0 && !deadline.aborted; attempt++) {
        signal.throwIfAborted();
        runtime.assignProgress = { mode: 'headless', attempt, max_attempts: maxAttempts, elapsed_sec: 0,
          ...(last?.status && { last_status: last.status }) };
        this.log(runtime, `assigning: attempt ${attempt}/${maxAttempts}`);
        try {
          attempted = true;
          const assigned = await api.assignOnce(config, nbh, attemptSignal);
          return await claim(assigned);
        } catch (error) {
          signal.throwIfAborted();
          if (retryable(error)) last = error;
          else if (deadline.aborted && error instanceof ColabError && error.code === 'ABORTED') last = new ColabError('BRIDGE_TIMEOUT');
          else throw error;
        }
        runtime.assignProgress.last_status = last.status || undefined;
        const found = await reconcile();
        if (found) return await claim(found);
        if (attempt >= maxAttempts || remaining() <= 0) break;
        const base = backoffsMs[Math.min(attempt - 1, backoffsMs.length - 1)] ?? 0;
        const delay = Math.min(remaining(), Math.round(base * (1 + jitterRatio * (2 * Math.random() - 1))));
        runtime.retryAt = performance.now() + delay;
        this.log(runtime, `assigning: ${last.status ? `HTTP ${last.status}` : last.code}, retry in ${Math.ceil(delay / 1000)}s`);
        await sleep(delay, undefined, { signal });
        runtime.retryAt = undefined;
        const late = await reconcile();
        if (late) return await claim(late);
      }
      last ??= new ColabError('BRIDGE_TIMEOUT');
      if (last.status !== 408) last.can_adopt_web = true;
      throw last;
    } finally {
      runtime.retryAt = undefined;
      if (attempted && signal.reason === 'stop' && !runtime.vm) await this.cleanupCancelledAssignment(runtime, api, nbh);
    }
  }
  private async withAssignmentLock<T>(work: () => T | Promise<T>): Promise<T> {
    const path = join(this.store.dataDir, '.colab-assignment.lock');
    const lock = await acquireLock(path);
    try {
      await lock.writeFile(`${process.pid}\n`);
      return await work();
    } finally { await lock.close(); await rm(path, { force: true }); }
  }
  private async cleanupCancelledAssignment(runtime: Runtime, api: ColabProtocol, nbh: string) {
    // Stay on this backend's queue until the last lookup/release settles, using a fresh, bounded signal.
    const { cleanupBackoffsMs, cleanupTimeoutMs } = this.assignPolicy;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(cleanupTimeoutMs)]);
    for (const delay of cleanupBackoffsMs) {
      try {
        if (delay) await sleep(delay, undefined, { signal });
        const result = await api.reconcileAssign(runtime.config, nbh, { signal });
        if (!('assignment' in result) || !result.assignment) continue;
        const { endpoint } = result.assignment;
        const reserved = await this.withAssignmentLock(() => {
          signal.throwIfAborted();
          if (this.releasing.has(endpoint) || [...this.runtimes.values()].some(other => other.vm === endpoint)) return false;
          this.releasing.add(endpoint);
          return true;
        });
        if (!reserved) return;
        try { await api.unassign(endpoint, signal); }
        finally { this.releasing.delete(endpoint); }
        return;
      } catch (error) {
        this.log(runtime, 'reconcile-assign: cleanup failed');
        if (signal.aborted || !retryable(error)) return;
      }
    }
  }
  private claim(runtime: Runtime, vm: Assignment, signal: AbortSignal, web: boolean) {
    signal.throwIfAborted();
    if (this.releasing.has(vm.endpoint) || [...this.runtimes.values()].some(other => other !== runtime && other.vm === vm.endpoint)) {
      throw new ColabError('ALREADY_ATTACHED');
    }
    const actual = gpu(vm);
    if (web) {
      if (!isAccelerator(actual)) throw new ColabError('UNKNOWN_ACCELERATOR');
      runtime.config.accelerator = actual;
      this.log(runtime, `adopted_web_runtime: ${actual}（可关闭网页标签，停止算力/空闲超时将自动释放）`);
    }
    runtime.vm = vm.endpoint;
    if (!web && actual !== runtime.config.accelerator) throw mismatch([vm]);
    return vm;
  }
  private async discover(runtime: Runtime, api: ColabProtocol, mode: ConnectMode, signal: AbortSignal, preferred?: Accelerator) {
    const existing = await this.withAssignmentLock(async () => {
      const active = await api.list(signal);
      signal.throwIfAborted();
      if (mode === 'web' || mode === 'adopt_only') {
        const vm = pickWebRuntime(active, preferred, mode === 'adopt_only');
        return vm && this.claim(runtime, vm, signal, true);
      }
      const vm = active.find(item => runtime.vm ? item.endpoint === runtime.vm : gpu(item) === runtime.config.accelerator);
      if (vm) return this.claim(runtime, vm, signal, false);
      if (active.length) throw mismatch(active);
      if (runtime.vm) throw new ColabError('RUNTIME_MISSING');
    });
    if (existing || mode !== 'start') return existing;
    signal.throwIfAborted();
    return this.assignHeadless(runtime, api, signal);
  }
  private async waitForWeb(runtime: Runtime, api: ColabProtocol, signal: AbortSignal, preferred: Accelerator | undefined, wait: boolean) {
    const { webPollIntervalMs, webWaitTimeoutMs } = this.assignPolicy;
    if (!wait) {
      const vm = await this.discover(runtime, api, 'web', signal, preferred);
      if (vm) return vm;
    }
    runtime.assignProgress = { mode: 'web_wait', attempt: 0, max_attempts: 0, elapsed_sec: 0 };
    runtime.assignStartedAt = undefined;
    await this.phase(runtime, 'waiting_web_runtime');
    if (!wait) {
      runtime.probeExpiresAt = performance.now() + this.assignPolicy.webProbeExpiryMs;
      return;
    }
    runtime.assignStartedAt = performance.now();
    const timeout = AbortSignal.timeout(webWaitTimeoutMs);
    const poll = AbortSignal.any([signal, timeout]);
    try {
      while (!poll.aborted) {
        runtime.assignProgress.attempt++;
        // Release the assignment lock between polls so other backends can still start.
        try {
          const vm = await this.discover(runtime, api, 'web', poll, preferred);
          if (vm) return vm;
        } catch (error) {
          if (!retryable(error)) throw error;
          this.log(runtime, `waiting_web_runtime: ${error.status ? `HTTP ${error.status}` : error.code}`);
        }
        await sleep(webPollIntervalMs, undefined, { signal: poll });
      }
    } catch (error) {
      if (!timeout.aborted) throw error;
    }
    signal.throwIfAborted();
    const error = new ColabError('WEB_RUNTIME_TIMEOUT');
    error.can_adopt_web = true;
    throw error;
  }
  private connect(id: string | undefined, options: ColabStartOptions, mode: ConnectMode, generation?: number, wait = true) {
    return this.operate(id, async (runtime, backend) => {
      if (!backend.enabled) throw new ColabError('BACKEND_DISABLED');
      if (this.stopping.has(runtime.id)) return;
      if ((mode === 'web' || mode === 'adopt_only') && runtime.vm) throw new ColabError('STOP_FIRST');
      const startup = runtime.startupAbort = new AbortController();
      const signal = AbortSignal.any([this.lifetime.signal, startup.signal]);
      let api: ColabProtocol;
      let vm: Assignment | undefined;
      try {
        const data = await this.secrets.read();
        signal.throwIfAborted();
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
        api = runtime.api = new ColabProtocol(this.secrets, email, this.bridge, backend.proxy_url, this.fetcher, this.lifetime.signal);
        vm = mode === 'web' ? await this.waitForWeb(runtime, api, signal, options.accelerator, wait)
          : await this.discover(runtime, api, mode, signal, runtime.config.accelerator);
      } catch (error) {
        if (startup.signal.aborted) return;
        throw error;
      } finally { runtime.startupAbort = undefined; }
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
      if (mode === 'refresh') {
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
    }, generation);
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
  private scheduleKeepAlive(runtime: Runtime, api: ColabProtocol, endpoint: string) {
    clearTimeout(runtime.keepAliveTimer);
    runtime.keepAliveTimer = undefined;
    runtime.keepAliveAbort?.abort();
    runtime.keepAliveAbort = undefined;
    const active = () => !this.lifetime.signal.aborted && !this.stopping.has(runtime.id)
      && runtime.phase === 'ready' && runtime.api === api && runtime.vm === endpoint;
    if (this.keepAliveMs <= 0 || !active()) return;
    runtime.keepAliveTimer = setTimeout(async () => {
      if (!active()) return;
      const controller = new AbortController();
      runtime.keepAliveAbort = controller;
      try { await api.keepAlive(endpoint, controller.signal); }
      catch (error) {
        if (!controller.signal.aborted && active()) {
          const detail = error instanceof ColabError ? error.code : error instanceof Error ? error.message : 'UNKNOWN';
          this.log(runtime, `keep_alive_deferred: ${detail}`);
        }
      } finally {
        if (runtime.keepAliveAbort === controller) runtime.keepAliveAbort = undefined;
      }
      if (active()) this.scheduleKeepAlive(runtime, api, endpoint);
    }, this.keepAliveMs).unref();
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
    clearTimeout(runtime.keepAliveTimer);
    runtime.keepAliveTimer = undefined;
    runtime.keepAliveAbort?.abort();
    runtime.keepAliveAbort = undefined;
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
    if (runtime.api && runtime.vm) this.scheduleKeepAlive(runtime, runtime.api, runtime.vm);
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
  async stopRuntime(id?: string, { cancelOnly = false }: { cancelOnly?: boolean } = {}) {
    const backend = await this.registerRequest(id);
    const pending = this.runtimes.get(backend.id);
    if (cancelOnly) {
      // A stale "cancel wait" click must never interrupt attachment or release a claimed VM.
      if (!pending || pending.vm || (!pending.startupAbort && pending.phase !== 'assigning' && pending.phase !== 'waiting_web_runtime')) {
        return this.state(backend.id);
      }
      pending.startupAbort?.abort('stop');
      return this.operate(backend.id, async runtime => {
        if (runtime.vm || (runtime.phase !== 'assigning' && runtime.phase !== 'waiting_web_runtime')) return;
        runtime.api = undefined;
        await this.phase(runtime, 'idle');
      });
    }
    this.stopping.add(backend.id);
    pending?.startupAbort?.abort('stop');
    pending?.keepAliveAbort?.abort();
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
