import { RefreshCw, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ColabActionableError, ColabAssignProgress, ColabPhase, ColabStartOptions, ColabStateSnapshot, DirectBackend } from '../lib/contracts';
import { StudioToolError } from '../lib/client';
import { useAnimatedPresence } from '../lib/motion';
import { COLAB_WEB_CREATE_URL, ColabDrawer, WebRuntimeGuide } from './ColabDrawer';
import type { ColabHost, ColabRun } from './ColabDrawer';
import { ColabOptions } from './ColabFields';
import { StudioSelect } from './StudioSelect';
import { Dialog } from './ui';

const phaseLabels: Record<ColabPhase, string> = {
  idle: '未启动', authorizing: '正在授权', assigning: '分配算力', waiting_web_runtime: '等待网页开卡', attaching: '连接运行时',
  bootstrapping: '准备环境', needs_drive_consent: '待授权', ready: '已就绪', stopping: '正在停止', error: '运行异常',
};

export function colabPollIntervalMs(phase?: ColabPhase): number {
  switch (phase) {
    case 'authorizing': case 'assigning': case 'waiting_web_runtime': case 'attaching': case 'bootstrapping': case 'stopping': return 3000;
    case 'ready': return 45000;
    default: return 0;
  }
}

export function colabStopAction(phase: ColabPhase | undefined, runtime: string | undefined, busy: boolean, backendChanging: boolean) {
  if (phase === 'waiting_web_runtime') return { label: '取消等待', disabled: backendChanging };
  const startup = phase === 'assigning' || phase === 'attaching' || phase === 'bootstrapping';
  if (!startup && phase !== 'ready' && phase !== 'needs_drive_consent' && !(phase === 'error' && runtime)) return;
  return { label: startup ? '取消启动并停止算力' : '停止算力', disabled: backendChanging || (busy && !startup) };
}

export function colabStopRequest(backendId: string, phase?: ColabPhase, confirmed = false) {
  if (phase === 'waiting_web_runtime') return { backendId, cancel_only: true };
  if (confirmed) return { backendId };
}

export function shouldShowColabMessage(message: string, actionableError?: ColabActionableError, pending?: ColabPhase): boolean {
  return Boolean(message && (!actionableError || pending || actionableError.message !== message));
}

export function displayedAccelerator(runtime: string | undefined, selected: DirectBackend['accelerator']) {
  const actual = runtime?.match(/^Colab (\w+)$/)?.[1];
  return actual === 'NONE' || actual === 'T4' || actual === 'L4' || actual === 'A100' ? actual : selected;
}

export function consumeColabDrawerTrigger(
  trigger: number,
  phase: ColabPhase | undefined,
  openDrawer: (mode: 'oauth' | 'drive') => void,
  onHandled?: () => void,
): boolean {
  if (trigger <= 0) return false;
  openDrawer(phase === 'needs_drive_consent' ? 'drive' : 'oauth');
  onHandled?.();
  return true;
}

async function selectAcceptedAccount(call: ColabHost['call'], result: ColabStateSnapshot, isCurrent: () => boolean, email?: string, previous?: string) {
  if (email && email !== previous && !result.actionable_error && (result.phase === 'ready' || result.phase === 'needs_drive_consent') && isCurrent()) {
    await call('studio_colab_select_account', { email });
  }
  return result;
}

export async function startWithAccount(call: ColabHost['call'], options: ColabStartOptions & { backendId: string },
  previous?: string, isCurrent = () => true) {
  const result = await call('studio_colab_start', options, { timeout: 3900000 });
  return selectAcceptedAccount(call, result, isCurrent, options.account, previous);
}

export async function adoptWithAccount(call: ColabHost['call'], options: ColabStartOptions & { backendId: string },
  previous: string | undefined, isCurrent: () => boolean) {
  const result = await call('studio_colab_adopt', { ...options, wait: false, adopt_only: true }, { timeout: 3900000 });
  return selectAcceptedAccount(call, result, isCurrent, options.account, previous);
}

export async function adoptWeb({ call, openExternalLink }: Pick<ColabHost, 'call' | 'openExternalLink'>,
  options: ColabStartOptions & { backendId: string }, onWaiting: (state: ColabStateSnapshot) => boolean) {
  // Even the first probe can run the full bootstrap if a VM is already available.
  const probe = await call('studio_colab_adopt', { ...options, wait: false }, { timeout: 3900000 });
  if (probe.phase !== 'waiting_web_runtime' || !onWaiting(probe)) return probe;
  void openExternalLink(COLAB_WEB_CREATE_URL).catch(() => undefined);
  return call('studio_colab_adopt', { ...options, wait: true }, { timeout: 3900000 });
}

export function AssignStrip({ progress, accelerator, adoptWeb, disabled }: {
  progress?: ColabAssignProgress; accelerator: DirectBackend['accelerator']; adoptWeb: () => void; disabled: boolean;
}) {
  const gpu = accelerator === 'NONE' ? 'CPU' : accelerator;
  const details = [
    progress?.last_status && `上次 HTTP ${progress.last_status}`,
    progress?.next_retry_in_sec !== undefined && `${progress.next_retry_in_sec} 秒后重试`,
  ].filter(Boolean).join('，');
  return <div className="notice colab-strip" role="status">
    <span>{progress ? `第 ${progress.attempt}/${progress.max_attempts} 次尝试分配 ${gpu}` : `正在申请 ${gpu}`}
      {details && `（${details}）`}{progress && ` · 已用 ${progress.elapsed_sec} 秒`}</span>
    <button type="button" className="button" disabled={disabled} onClick={adoptWeb}>改用网页开卡并接管</button>
  </div>;
}

export function RetryStrip({ error, retry, adoptWeb, adoptOnly, disabled }: {
  error: ColabActionableError; retry: (options: ColabStartOptions) => void; adoptWeb: () => void;
  adoptOnly: (accelerator: DirectBackend['accelerator'], account?: string) => void; disabled: boolean;
}) {
  return <div role="alert" className="notice error colab-strip">
    <span>{error.message}</span>
    {error.detected_gpus?.map(accelerator => <button type="button" key={accelerator} className="button primary"
      disabled={disabled} onClick={() => adoptOnly(accelerator, error.detected_account)}>直接接管运行中的 {accelerator === 'NONE' ? 'CPU' : accelerator}</button>)}
    {error.can_adopt_web && <button type="button" className="button primary" disabled={disabled} onClick={adoptWeb}>网页开卡并接管</button>}
    {error.retry_with_gpus?.filter(gpu => !error.detected_gpus?.includes(gpu)).map(accelerator => <button type="button" key={accelerator} className="button"
      disabled={disabled} onClick={() => retry({ accelerator })}>换用 {accelerator === 'NONE' ? 'CPU' : accelerator} 重试</button>)}
    {error.retry_with_accounts?.map(account => <button type="button" key={account} className="button"
      disabled={disabled} onClick={() => retry({ account })}>切换账号重试 · {account}</button>)}
  </div>;
}

type Props = ColabHost & {
  backend: DirectBackend; backendChanging: boolean;
  retryBootstrap: (options?: { silent?: boolean; forceNew?: boolean }) => Promise<boolean>;
  drawerTrigger?: number;
  onDrawerTriggerHandled?: () => void;
  onRuntimeChange?: (endpoint: string | undefined) => void;
  preflightBackend?: (backendId: string) => Promise<void>;
  preflighting?: boolean;
};

export function ColabControls({
  backend, backendChanging, retryBootstrap, drawerTrigger = 0, onDrawerTriggerHandled, onRuntimeChange, preflightBackend, preflighting = false, ...host
}: Props) {
  const { call } = host;
  const backendId = backend.id;
  const [state, setState] = useState<ColabStateSnapshot>();
  const [drawer, setDrawer] = useState<'oauth' | 'drive'>();
  const [confirmStop, setConfirmStop] = useState(false);
  const drawerPayload = useMemo(() => (drawer && state ? { mode: drawer, state } : null), [drawer, state]);
  const drawerPresence = useAnimatedPresence(drawerPayload);
  const confirmStopPresence = useAnimatedPresence(confirmStop ? true : null);
  const [loginUrl, setLoginUrl] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<ColabPhase>();
  const [quick, setQuick] = useState({ accelerator: backend.accelerator, launch_profile: backend.launch_profile });
  const startingAccount = useRef<{ selected: string; previous?: string } | undefined>(undefined);
  const previous = useRef<ColabStateSnapshot | undefined>(undefined);
  const operation = useRef(0);
  const sequence = useRef(0);
  const mounted = useRef(false);
  const bootstrap = useRef(retryBootstrap);
  useEffect(() => { bootstrap.current = retryBootstrap; }, [retryBootstrap]);
  useEffect(() => {
    setQuick({ accelerator: backend.accelerator, launch_profile: backend.launch_profile });
  }, [backend.accelerator, backend.launch_profile]);
  const onTriggerHandled = useRef(onDrawerTriggerHandled);
  useEffect(() => { onTriggerHandled.current = onDrawerTriggerHandled; }, [onDrawerTriggerHandled]);
  const onRuntimeChangeRef = useRef(onRuntimeChange);
  useEffect(() => { onRuntimeChangeRef.current = onRuntimeChange; }, [onRuntimeChange]);
  useEffect(() => {
    consumeColabDrawerTrigger(drawerTrigger, state?.phase, setDrawer, onTriggerHandled.current);
  }, [drawerTrigger]);

  const accept = useCallback((next: ColabStateSnapshot) => {
    if (!mounted.current || next.backendId !== backendId) return;
    const last = previous.current;
    previous.current = next;
    setState(next);
    if (next.phase !== 'authorizing') setLoginUrl('');
    onRuntimeChangeRef.current?.(next.phase === 'ready' ? next.endpoint : undefined);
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
    const switching = nextPhase === 'waiting_web_runtime' && shown === 'assigning';
    if (backendChanging || (busy && nextPhase !== 'stopping' && !switching)) return;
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
        setMessage(error instanceof StudioToolError && error.message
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
  const canStart = !pending && (phase === 'idle' || phase === 'error');
  const account = state?.active_account;
  const displayed = { ...backend, ...quick, accelerator: displayedAccelerator(state?.runtime, quick.accelerator) };
  const shown = pending === 'stopping' || (pending === 'waiting_web_runtime' && phase === 'assigning')
    || (pending && colabPollIntervalMs(phase) !== 3000) ? pending : phase;
  const stop = colabStopAction(shown, state?.runtime, busy, backendChanging);
  const summary = backendChanging ? '正在切换后端' : state?.runtime ?? backend.name;
  const detail = ready ? (state?.transport === 'cloudflared' ? '公网隧道' : '认证 WS') :
    waiting ? 'Drive 授权暂停' : state && !state.uv_available ? '需先安装 uv' : state && !state.accounts.length ? '尚未登录' : '';
  const selectAccount = (email: string) => run(async () => {
    await call('studio_colab_select_account', { email });
  });
  function startOptions(selected: string, accelerator = quick.accelerator) {
    return { backendId, account: selected, accelerator, launch_profile: quick.launch_profile,
      model_source: backend.model_source, transport: backend.transport, high_mem: backend.high_mem };
  }
  function currentTicket() {
    const ticket = operation.current;
    return () => mounted.current && ticket === operation.current;
  }
  function start(overrides: ColabStartOptions = {}) {
    const selected = overrides.account ?? account;
    if (!selected) return;
    const accelerator = overrides.accelerator ?? quick.accelerator;
    run(async () => {
      startingAccount.current = { selected, previous: account };
      setQuick({ ...quick, accelerator });
      return startWithAccount(call, startOptions(selected, accelerator), account, currentTicket());
    }, 'assigning');
  }
  function adoptOnly(accelerator: DirectBackend['accelerator'], detectedAccount?: string) {
    const selected = detectedAccount ?? account;
    if (!selected) return;
    run(() => adoptWithAccount(call, startOptions(selected, accelerator), account, currentTicket()), 'attaching');
  }
  function startWeb() {
    const switching = pending === 'assigning' ? startingAccount.current : undefined;
    const selected = switching?.selected ?? account;
    if (!selected) return;
    run(async () => {
      const current = currentTicket();
      const result = await adoptWeb(host, startOptions(selected), probe => {
        if (!current()) return false;
        sequence.current++;
        accept(probe);
        return true;
      });
      return selectAcceptedAccount(call, result, current, selected, switching ? switching.previous : account);
    }, 'waiting_web_runtime');
  }
  function requestStop(confirmed = false) {
    const request = colabStopRequest(backendId, shown, confirmed);
    if (!request) return setConfirmStop(true);
    run(() => call('studio_colab_stop', request, { timeout: 180000 }), 'stopping');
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
      {!!state?.accounts.length && <StudioSelect compact ariaLabel="Google 账号" value={account ?? ''}
        disabled={locked || !canStart || !!state.runtime}
        placeholder="选择账号"
        options={[
          { value: '', label: '选择账号', disabled: true },
          ...state.accounts.map((email) => ({ value: email, label: email })),
        ]}
        onChange={(value) => selectAccount(value)} />}
      {(['accelerator', 'launch_profile'] as const).map(field => <ColabOptions key={field} compact field={field}
        disabled={locked || !canStart} value={displayed} patch={fields => setQuick({ ...quick, ...fields })} />)}
      {state && (!state.uv_available || !state.accounts.length
        ? <button type="button" className="button primary" onClick={() => setDrawer('oauth')}>{state.uv_available ? '登录 Google' : '安装 uv 引导'}</button>
        : canStart && <>
          <button type="button" className="button primary" disabled={locked || !account} onClick={() => start()}>一键启动</button>
          <button type="button" className="button" disabled={locked || !account || !!state.runtime}
            onClick={startWeb}>网页开卡接管</button>
        </>)}
      {ready && preflightBackend && <button type="button" className="button" disabled={locked || preflighting}
        onClick={() => void preflightBackend(backendId)}>
        <ShieldCheck size={13} aria-hidden="true" />{preflighting ? '正在预检…' : '模型预检'}
      </button>}
      {stop && <button type="button" className="button backend-stop" disabled={stop.disabled}
        onClick={() => requestStop()}>{stop.label}</button>}
      <button type="button" className="button" disabled={!state} aria-label="运行抽屉" aria-expanded={!!drawer} aria-haspopup="dialog"
        onClick={() => setDrawer(drawer ? undefined : waiting ? 'drive' : 'oauth')}>运行抽屉
        {(waiting || !!state?.logs.length) && <span className="colab-badge">{waiting ? '!' : state?.logs.length}</span>}
      </button>
    </div>
    {shouldShowColabMessage(message, state?.actionable_error, pending) &&
      <div className="notice warning colab-strip" role="alert">{message}</div>}
    {shown === 'assigning' && <AssignStrip progress={state?.assign_progress} accelerator={quick.accelerator}
      disabled={backendChanging} adoptWeb={startWeb} />}
    {shown === 'waiting_web_runtime' && phase === 'waiting_web_runtime' &&
      <WebRuntimeGuide {...host} elapsed={state?.assign_progress?.elapsed_sec} />}
    {!pending && state?.actionable_error && <RetryStrip error={state.actionable_error} retry={start} adoptWeb={startWeb}
      adoptOnly={adoptOnly} disabled={locked || !canStart} />}
    {waiting && <div className="notice warning colab-strip">
      请在浏览器完成 Google Drive 官方授权，再重试挂载。
      <button type="button" className="button" onClick={() => setDrawer('drive')}>查看授权选项</button>
    </div>}
    {drawerPresence.present && <ColabDrawer {...host} {...{ backend, state: state ?? drawerPresence.present.state, message, run, loginUrl, setLoginUrl }}
      busy={locked || drawerPresence.closing} focusDrive={drawerPresence.present.mode === 'drive'} closing={drawerPresence.closing} onClose={() => setDrawer(undefined)} />}
    {confirmStopPresence.present && <Dialog title="确认停止算力？" closing={confirmStopPresence.closing} onClose={() => setConfirmStop(false)}>
      <p>将停止 {summary} 并释放运行时。正在生成的任务会中断，临时 SSD 上的文件也会丢失。</p>
      <div className="button-row backend-confirm">
        <button className="button" type="button" autoFocus disabled={confirmStopPresence.closing} onClick={() => setConfirmStop(false)}>取消</button>
        <button className="button danger" type="button" disabled={!stop || stop.disabled || confirmStopPresence.closing} onClick={() => {
          if (!confirmStop || confirmStopPresence.closing) return;
          setConfirmStop(false);
          requestStop(true);
        }}>确认停止算力</button>
      </div>
    </Dialog>}
  </section>;
}
