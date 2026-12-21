import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ColabActionableError, ColabPhase, ColabStartOptions, ColabStateSnapshot, DirectBackend } from '../lib/contracts';
import { StudioToolError } from '../lib/client';
import { ColabDrawer } from './ColabDrawer';
import type { ColabHost, ColabRun } from './ColabDrawer';
import { ColabOptions } from './ColabFields';
import { Dialog } from './ui';

const phaseLabels: Record<ColabPhase, string> = {
  idle: '未启动', authorizing: '正在授权', assigning: '分配算力', attaching: '连接运行时',
  bootstrapping: '准备环境', needs_drive_consent: '待授权', ready: '已就绪', stopping: '正在停止', error: '运行异常',
};

export function colabPollIntervalMs(phase?: ColabPhase): number {
  switch (phase) {
    case 'authorizing': case 'assigning': case 'attaching': case 'bootstrapping': case 'stopping': return 3000;
    case 'ready': return 45000;
    default: return 0;
  }
}

export function colabStopAction(phase: ColabPhase | undefined, runtime: string | undefined, busy: boolean, backendChanging: boolean) {
  const startup = phase === 'assigning' || phase === 'attaching' || phase === 'bootstrapping';
  if (!startup && phase !== 'ready' && phase !== 'needs_drive_consent' && !(phase === 'error' && runtime)) return;
  return { label: startup ? '取消启动并停止算力' : '停止算力', disabled: backendChanging || (busy && !startup) };
}

export async function startWithAccount(call: ColabHost['call'], options: ColabStartOptions & { backendId: string }, previous?: string) {
  const result = await call('studio_colab_start', options, { timeout: 3900000 });
  const email = options.account;
  if (email && email !== previous && !result.actionable_error && (result.phase === 'ready' || result.phase === 'needs_drive_consent')) {
    await call('studio_colab_select_account', { email });
  }
  return result;
}

export function RetryStrip({ error, retry, disabled }: {
  error: ColabActionableError; retry: (options: ColabStartOptions) => void; disabled: boolean;
}) {
  return <div role="alert" className="notice error colab-strip">
    <span>{error.message}</span>
    {error.retry_with_gpus?.map(accelerator => <button type="button" key={accelerator} className="button"
      disabled={disabled} onClick={() => retry({ accelerator })}>换用 {accelerator === 'NONE' ? 'CPU' : accelerator} 重试</button>)}
    {error.retry_with_accounts?.map(account => <button type="button" key={account} className="button"
      disabled={disabled} onClick={() => retry({ account })}>切换账号重试 · {account}</button>)}
  </div>;
}

type Props = ColabHost & {
  backend: DirectBackend; backendChanging: boolean; retryBootstrap: () => Promise<void>;
};

export function ColabControls({ backend, backendChanging, retryBootstrap, ...host }: Props) {
  const { call } = host;
  const backendId = backend.id;
  const [state, setState] = useState<ColabStateSnapshot>();
  const [drawer, setDrawer] = useState<'oauth' | 'drive'>();
  const [confirmStop, setConfirmStop] = useState(false);
  const [loginUrl, setLoginUrl] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<ColabPhase>();
  const [quick, setQuick] = useState({ accelerator: backend.accelerator, launch_profile: backend.launch_profile });
  const previous = useRef<ColabStateSnapshot | undefined>(undefined);
  const operation = useRef(0);
  const sequence = useRef(0);
  const mounted = useRef(false);
  const bootstrap = useRef(retryBootstrap);
  useEffect(() => { bootstrap.current = retryBootstrap; }, [retryBootstrap]);
  useEffect(() => {
    setQuick({ accelerator: backend.accelerator, launch_profile: backend.launch_profile });
  }, [backend.accelerator, backend.launch_profile]);

  const accept = useCallback((next: ColabStateSnapshot) => {
    if (!mounted.current || next.backendId !== backendId) return;
    const last = previous.current;
    previous.current = next;
    setState(next);
    if (next.phase !== 'authorizing') setLoginUrl('');
    if (last && (last.phase !== next.phase || last.transport !== next.transport) &&
      (next.phase === 'idle' || next.phase === 'ready')) void bootstrap.current();
  }, [backendId]);

  const refresh = useCallback(async () => {
    const ticket = ++sequence.current;
    try {
      const next = await call('studio_colab_state', { backendId });
      if (sequence.current === ticket) accept(next);
    } catch {
      if (mounted.current && ticket === sequence.current) setMessage('无法读取 Colab 状态，请刷新重试。');
    }
  }, [accept, backendId, call]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; sequence.current++; };
  }, [refresh]);

  const phase = state?.phase;
  const interval = colabPollIntervalMs(pending ?? phase);
  useEffect(() => {
    if (!interval) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await refresh();
      if (!cancelled) timer = setTimeout(poll, interval);
    }
    timer = setTimeout(poll, interval);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [interval, refresh]);

  const run: ColabRun = async (action, nextPhase) => {
    if (backendChanging || (busy && nextPhase !== 'stopping')) return;
    const ticket = ++operation.current;
    sequence.current++;
    setMessage('');
    setBusy(true);
    setPending(nextPhase);
    try {
      const result = await action();
      if (!mounted.current || ticket !== operation.current) return;
      sequence.current++;
      if (result) accept(result);
      else await refresh();
    } catch (error) {
      if (mounted.current && ticket === operation.current) {
        setMessage(error instanceof StudioToolError && (error.code === 'UV_REQUIRED' || error.code === 'BRIDGE_MISSING')
          ? error.message : '操作未完成，请检查配置和运行状态后重试。');
        await refresh();
      }
    } finally {
      if (mounted.current && ticket === operation.current) { setPending(undefined); setBusy(false); }
    }
  };

  const locked = backendChanging || busy || !backend.enabled;
  const ready = phase === 'ready';
  const waiting = phase === 'needs_drive_consent';
  const canStart = phase === 'idle' || phase === 'error';
  const account = state?.active_account;
  const shown = pending === 'stopping' || (pending && colabPollIntervalMs(phase) !== 3000) ? pending : phase;
  const stop = colabStopAction(shown, state?.runtime, busy, backendChanging);
  const summary = backendChanging ? '正在切换后端' : state?.runtime ?? backend.name;
  const detail = ready ? (state?.transport === 'cloudflared' ? '公网隧道' : '认证 WS') :
    waiting ? 'Drive 授权暂停' : state && !state.uv_available ? '需先安装 uv' : state && !state.accounts.length ? '尚未登录' : '';
  const selectAccount = (email: string) => run(async () => {
    await call('studio_colab_select_account', { email });
  });
  function start(overrides: ColabStartOptions = {}) {
    const selected = overrides.account ?? account;
    if (!selected) return;
    const accelerator = overrides.accelerator ?? quick.accelerator;
    run(async () => {
      setQuick({ ...quick, accelerator });
      return startWithAccount(call, { backendId, account: selected, accelerator, launch_profile: quick.launch_profile,
        model_source: backend.model_source, transport: backend.transport, high_mem: backend.high_mem }, account);
    }, 'assigning');
  }
  return <section className="backend-bar colab-bar" aria-label="Colab 运行控制">
    <div className="backend-snapshot" role="status">
      <span className="backend-pill" data-status={shown === 'error' || shown === 'ready' || shown === 'idle' ? shown : 'starting'}>
        {shown ? phaseLabels[shown] : '读取状态'}</span>
      <span className="backend-summary" title={summary}>{summary}{detail && ` · ${detail}`}</span>
      {state?.balance != null && <span>{state.balance.toFixed(2)} CU</span>}
      {state?.burn_rate != null && <span>{state.burn_rate.toFixed(2)}/hr</span>}
      <button type="button" className="button icon-button" aria-label="刷新 Colab 状态" disabled={locked}
        onClick={() => { setMessage(''); void refresh(); }}><RefreshCw size={14} /></button>
    </div>
    <div className="backend-buttons">
      {!!state?.accounts.length && <select aria-label="Google 账号" value={account ?? ''} disabled={locked || !canStart || !!state.runtime}
        onChange={event => selectAccount(event.target.value)}>
        <option value="" disabled>选择账号</option>
        {state.accounts.map(email => <option key={email}>{email}</option>)}
      </select>}
      {(['accelerator', 'launch_profile'] as const).map(field => <ColabOptions key={field} compact field={field}
        disabled={locked || !canStart} value={{ ...backend, ...quick }} patch={fields => setQuick({ ...quick, ...fields })} />)}
      {state && (!state.uv_available || !state.accounts.length
        ? <button type="button" className="button primary" onClick={() => setDrawer('oauth')}>{state.uv_available ? '登录 Google' : '安装 uv 引导'}</button>
        : canStart && <button type="button" className="button primary" disabled={locked || !account}
          onClick={() => start()}>一键启动</button>)}
      {stop && <button type="button" className="button backend-stop" disabled={stop.disabled}
        onClick={() => setConfirmStop(true)}>{stop.label}</button>}
      <button type="button" className="button" disabled={!state} aria-label="运行抽屉" aria-expanded={!!drawer} aria-haspopup="dialog"
        onClick={() => setDrawer(drawer ? undefined : waiting ? 'drive' : 'oauth')}>运行抽屉
        {(waiting || !!state?.logs.length) && <span className="colab-badge">{waiting ? '!' : state?.logs.length}</span>}
      </button>
    </div>
    {message && <div className="notice warning colab-strip" role="alert">{message}</div>}
    {state?.actionable_error && <RetryStrip error={state.actionable_error} retry={start} disabled={locked || !canStart} />}
    {waiting && <div className="notice warning colab-strip">
      请在浏览器完成 Google Drive 官方授权，再重试挂载。
      <button type="button" className="button" onClick={() => setDrawer('drive')}>查看授权选项</button>
    </div>}
    {drawer && state && <ColabDrawer {...host} {...{ backend, state, message, run, loginUrl, setLoginUrl }}
      busy={locked} focusDrive={drawer === 'drive'} onClose={() => setDrawer(undefined)} />}
    {confirmStop && <Dialog title="确认停止算力？" onClose={() => setConfirmStop(false)}>
      <p>将停止 {summary} 并释放运行时。正在生成的任务会中断，临时 SSD 上的文件也会丢失。</p>
      <div className="button-row backend-confirm">
        <button className="button" type="button" autoFocus onClick={() => setConfirmStop(false)}>取消</button>
        <button className="button danger" type="button" disabled={!stop || stop.disabled} onClick={() => {
          setConfirmStop(false);
          run(() => call('studio_colab_stop', { backendId }, { timeout: 180000 }), 'stopping');
        }}>确认停止算力</button>
      </div>
    </Dialog>}
  </section>;
}
