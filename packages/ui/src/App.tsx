import { CircleAlert, CircleHelp, Images, Layers3, Palette, SlidersHorizontal, Workflow, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SetStateAction } from 'react';
import { GuideDrawer } from './components/Onboarding';
import type { ManageSection } from './components/Onboarding';
import { Dialog, ErrorNotice, Field, Tabs } from './components/ui';
import { createStudioClient, errorText } from './lib/client';
import type { StudioClient } from './lib/client';
import type { CharacterEntry, GalleryDetail, Settings, StudioBootstrap, StudioHealth, StudioRegistry, Style } from './lib/contracts';
import { attachOrder, isUnsupportedAction, openExternalLink, openOriginalInSidePane, sendBackendAction, sendOrder, useStudioHost } from './lib/host';
import type { SubmissionResult } from './lib/host';
import { cancelDirectionalViewTransition, runDirectionalViewTransition, useAnimatedPresence } from './lib/motion';
import { buildBackendAction, buildOrder, initialOrder } from './lib/order';
import type { BackendAction, OrderDraft } from './lib/order';
import { galleryToOrder, galleryToStyle, reuseNotice } from './lib/recipes';
import { ThumbnailQueue } from './lib/thumbnails';
import { CanvasTab } from './tabs/CanvasTab';
import { CreateTab } from './tabs/CreateTab';
import { GalleryTab } from './tabs/GalleryTab';
import { ManageTab } from './tabs/ManageTab';

const tabs = [
  { id: 'create', label: '创作下单台', icon: <Palette size={17} aria-hidden="true" /> },
  { id: 'manage', label: '画风与工作流管理', icon: <SlidersHorizontal size={17} aria-hidden="true" /> },
  { id: 'gallery', label: '作品画廊', icon: <Images size={17} aria-hidden="true" /> },
  { id: 'canvas', label: '工作流画布', icon: <Workflow size={17} aria-hidden="true" /> },
] as const;
type Tab = typeof tabs[number]['id'];
type Order = NonNullable<ReturnType<typeof buildOrder>>;
type StudioHost = ReturnType<typeof useStudioHost>;

interface StudioSnapshot {
  data: StudioBootstrap;
  inventoryStale: boolean;
}

export function applyGalleryReuse(
  detail: GalleryDetail,
  registry: StudioRegistry,
  library: CharacterEntry[],
  scanFailed: boolean,
  actions: {
    setDraft: (draft: OrderDraft) => void;
    changeTab: (tab: Tab) => void;
    notify: (message: string, warning?: boolean) => void;
  },
) {
  const recipe = galleryToOrder(detail, registry, library);
  actions.setDraft(recipe.draft);
  actions.changeTab('create');
  const notice = reuseNotice(recipe, scanFailed);
  actions.notify(notice.message, notice.isWarning);
  return { recipe, notice };
}

export function applySavedSettings(snapshot: StudioSnapshot, settings: Settings): StudioSnapshot {
  return {
    data: { ...snapshot.data, registry: { ...snapshot.data.registry, settings } },
    inventoryStale: snapshot.inventoryStale || snapshot.data.active_backend.id !== settings.active_backend_id,
  };
}

export async function readConfirmedBackend(backendId: string, refreshBootstrap: () => Promise<StudioBootstrap>) {
  const data = await refreshBootstrap();
  if (data.registry.settings.active_backend_id !== backendId || data.active_backend.id !== backendId) {
    throw new Error('活动后端已切换，已取消停止算力。');
  }
  return data.active_backend;
}

export function App() {
  const [attempt, setAttempt] = useState(0);
  return <Session key={attempt} reconnect={() => setAttempt((value) => value + 1)} />;
}

function Session({ reconnect }: { reconnect: () => void }) {
  const host = useStudioHost();
  const call = useMemo(() => host.app && createStudioClient(host.app), [host.app]);
  if (host.isConnected && call) return <Studio host={host} call={call} />;
  return <div className="shell">
    <Brand />
    <main className="shell-main connection">
      {(host.error || window.parent === window) ? <>
        <ErrorNotice>{host.error ? errorText(host.error) : '请从 MCP 宿主打开 AI Image Studio。'}</ErrorNotice>
        {window.parent !== window && <button className="button" onClick={reconnect}>重新连接</button>}
      </> : <p className="status" role="status">正在连接宿主…</p>}
    </main>
  </div>;
}

function Brand({ onOpenGuide }: { onOpenGuide?: () => void }) {
  return <div className="brand">
    <div className="brand-mark">
      <span className="brand-icon"><Layers3 size={19} strokeWidth={1.65} aria-hidden="true" /></span>
      <h1>AI Image Studio</h1>
    </div>
    {onOpenGuide && <button type="button" className="button guide-trigger" onClick={onOpenGuide}>
      <CircleHelp size={15} aria-hidden="true" />使用指南</button>}
  </div>;
}

function Studio({ host, call }: { host: StudioHost; call: StudioClient }) {
  const [tab, setTab] = useState<Tab>('create');
  const [manageSection, setManageSection] = useState<ManageSection>('styles');
  const [guideOpen, setGuideOpen] = useState(false);
  const [canvasDirty, setCanvasDirty] = useState(false);
  const [pendingNav, setPendingNav] = useState<(() => void) | null>(null);
  const [dismissedReadinessBackends, setDismissedReadinessBackends] = useState<string[]>([]);
  const [snapshot, setSnapshot] = useState<StudioSnapshot>();
  const latest = useRef<StudioSnapshot | undefined>(undefined);
  const data = snapshot?.data;
  const [backendChanging, setBackendChanging] = useState(false);
  const backendWrites = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const bootstrapInFlight = useRef<Promise<boolean> | null>(null);
  const [health, setHealth] = useState<StudioHealth>();
  const [startupError, setStartupError] = useState('');
  const [draft, setDraft] = useState<OrderDraft | null>(null);
  const [styleSeed, setStyleSeed] = useState<Style | null>(null);
  const [toast, setToast] = useState<{ text: string; error: boolean } | null>(null);
  const [copyText, setCopyText] = useState<string | null>(null);
  const queue = useMemo(() => new ThumbnailQueue(call), [call]);
  const pendingWrite = useRef<Promise<void>>(Promise.resolve());
  const main = useRef<HTMLElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const pendingTabRef = useRef<Tab>(tab);
  useEffect(() => { pendingTabRef.current = tab; }, [tab]);
  const guidePresence = useAnimatedPresence(guideOpen ? true : null);
  const toastPresence = useAnimatedPresence(toast);
  const copyPresence = useAnimatedPresence(copyText);

  const notify = useCallback((text: string, error = false) => setToast({ text, error }), []);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), toast.error ? 8000 : 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const publish = useCallback((next: StudioSnapshot) => {
    latest.current = next;
    setSnapshot(next);
  }, []);

  const refreshBootstrap = useCallback(async (signal?: AbortSignal) => {
    const data = await call('studio_bootstrap', {}, { signal });
    if (!signal?.aborted) publish({ data, inventoryStale: data.active_backend.id !== data.registry.settings.active_backend_id });
    return data;
  }, [call, publish]);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const results = await Promise.allSettled([
      refreshBootstrap(signal),
      call('open_studio', {}, { signal }),
    ] as const);
    if (signal?.aborted) return;
    const [bootstrap, paths] = results;
    if (bootstrap.status === 'rejected') throw bootstrap.reason;
    if (paths.status === 'fulfilled') setHealth(paths.value.health);
    else {
      setHealth(undefined);
      notify('未能检查本机目录状态。', true);
    }
  }, [call, notify, refreshBootstrap]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal).catch((error: unknown) => {
      if (!controller.signal.aborted) setStartupError(errorText(error));
    });
    return () => controller.abort();
  }, [refresh]);

  const afterPendingWrites = useCallback(<T,>(action: () => Promise<T>) => {
    const write = pendingWrite.current.then(action);
    pendingWrite.current = write.then(() => {}, () => {});
    return write;
  }, []);

  const persist = useCallback((action: () => Promise<unknown>, message: string) =>
    afterPendingWrites(async () => {
      await action();
      try {
        await refresh();
        queue.retryMissing();
        notify(message);
      } catch (error) {
        if (latest.current) publish({ ...latest.current, inventoryStale: true });
        notify(`${message} 重新读取配置失败：${errorText(error)}`, true);
      }
    }), [afterPendingWrites, notify, queue, refresh]);

  async function retryBootstrap(options?: { silent?: boolean; forceNew?: boolean }): Promise<boolean> {
    const existing = bootstrapInFlight.current;
    if (existing && !options?.forceNew) return existing;
    const execute = async (): Promise<boolean> => {
      setRefreshing(true);
      try {
        await afterPendingWrites(() => refreshBootstrap());
        if (!options?.silent) notify('已刷新后端状态。');
        return true;
      } catch (error) {
        if (latest.current) publish({ ...latest.current, inventoryStale: true });
        notify(errorText(error), true);
        return false;
      } finally {
        setRefreshing(false);
      }
    };
    const promise = existing ? existing.then(() => execute(), () => execute()) : execute();
    bootstrapInFlight.current = promise;
    try {
      return await promise;
    } finally {
      if (bootstrapInFlight.current === promise) bootstrapInFlight.current = null;
    }
  }

  async function saveSettings(settings: Partial<Settings>) {
    const changesBackend = settings.active_backend_id !== undefined;
    if (changesBackend) {
      backendWrites.current++;
      setBackendChanging(true);
    }
    try {
      await persist(async () => {
        const { settings: committed } = await call('studio_update_settings', { settings });
        if (latest.current) publish(applySavedSettings(latest.current, committed));
      }, '已保存设置。');
      if (settings.default_pre_gen_ask !== undefined) {
        const preGenAsk = settings.default_pre_gen_ask;
        setDraft((current) => current ? { ...current, preGenAsk } : current);
      }
      return true;
    } catch (error) {
      notify(errorText(error), true);
      return false;
    } finally {
      if (changesBackend && --backendWrites.current === 0) setBackendChanging(false);
    }
  }

  function performChangeTab(destination: Tab) {
    const currentTarget = pendingTabRef.current;
    if (destination === currentTarget) return;
    const fromIndex = tabs.findIndex(({ id }) => id === currentTarget);
    const toIndex = tabs.findIndex(({ id }) => id === destination);
    const direction = toIndex >= fromIndex ? 'forward' : 'backward';
    pendingTabRef.current = destination;
    runDirectionalViewTransition(direction, () => {
      setStyleSeed(null);
      setTab(destination);
    }, workspace.current);
    main.current?.scrollTo({ top: 0 });
  }

  function changeTab(destination: Tab) {
    if (destination === pendingTabRef.current) return;
    if (pendingTabRef.current === 'canvas' && canvasDirty) {
      setPendingNav(() => () => { setCanvasDirty(false); performChangeTab(destination); });
      return;
    }
    performChangeTab(destination);
  }

  function performOpenManage(section: ManageSection, seed: Style | null = null) {
    const currentTarget = pendingTabRef.current;
    const fromIndex = tabs.findIndex(({ id }) => id === currentTarget);
    const toIndex = tabs.findIndex(({ id }) => id === 'manage');
    const direction = toIndex >= fromIndex ? 'forward' : 'backward';
    const commit = () => {
      setStyleSeed(seed);
      setManageSection(section);
      setTab('manage');
    };
    if (currentTarget !== 'manage') {
      pendingTabRef.current = 'manage';
      runDirectionalViewTransition(direction, commit, workspace.current);
    } else {
      cancelDirectionalViewTransition('workspace');
      commit();
    }
    main.current?.scrollTo({ top: 0 });
  }

  function openManage(section: ManageSection, seed: Style | null = null) {
    if (pendingTabRef.current === 'canvas' && canvasDirty) {
      setPendingNav(() => () => { setCanvasDirty(false); performOpenManage(section, seed); });
      return;
    }
    performOpenManage(section, seed);
  }

  async function ensureOutputDir() {
    try {
      const result = await afterPendingWrites(() => call('studio_ensure_output_dir', {}));
      setHealth(result.health);
      notify(result.created ? '已创建作品输出目录。' : '作品输出目录已就绪。');
      return true;
    } catch (error) {
      notify(errorText(error), true);
      return false;
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      notify('已复制。');
    } catch {
      setCopyText(text);
    }
  }

  async function openLaunchPage(url: string) {
    const result = await openExternalLink(url, host.app ?? null, host.actions.canOpenLinks);
    if (result.ok) return;
    if (result.reason === 'invalid_url') notify('启动页链接需要使用无凭据的 HTTP 或 HTTPS 地址。', true);
    else await copy(url);
  }

  async function probeBackend(backendId: string) {
    try {
      const result = await call('studio_probe_backend', { backendId });
      await afterPendingWrites(async () => {
        const current = latest.current;
        if (!current || current.data.registry.settings.active_backend_id !== result.backend_id) return;
        if (result.stale || current.data.active_backend.id !== result.backend_id) {
          await refreshBootstrap();
          return;
        }
        const { status, summary, updated_at } = result;
        const previous = current.data.backend_status;
        if (previous && Date.parse(previous.updated_at) > Date.parse(updated_at)) return;
        publish({ ...current, data: { ...current.data, backend_status: { status, summary, updated_at, source: 'http_probe' } } });
      });
    } catch (error) {
      notify(errorText(error), true);
    }
  }

  async function onBackendAction(backendId: string, action: BackendAction) {
    try {
      const backend = action === 'stop'
        ? await afterPendingWrites(() => readConfirmedBackend(backendId, refreshBootstrap))
        : latest.current?.data.registry.backends.find(({ id }) => id === backendId);
      if (!backend?.enabled || backendWrites.current || latest.current?.data.registry.settings.active_backend_id !== backendId) return;
      const command = buildBackendAction(backend, action);
      const result = await sendBackendAction(host.app ?? null, command.message, host.actions);
      if (result === 'unsupported') await copy(command.json);
      else notify(host.actions.surface === 'global' ? '已发送到新对话。' : '已发送后端指令。');
    } catch (error) {
      notify(errorText(error), true);
    }
  }

  async function submit(order: Order, attach: boolean, preferNew: boolean): Promise<SubmissionResult> {
    const current = latest.current;
    if (!host.app || !current || backendWrites.current || current.inventoryStale
      || order.payload.studio_order_v1.backend_id !== current.data.registry.settings.active_backend_id) return 'failed';
    if (attach ? !host.actions.canAttach : !host.actions.canMessage) return 'unsupported';
    try {
      if (attach) {
        await attachOrder(host.app, order, host.actions);
        notify('已附带下单配置。');
      } else {
        await sendOrder(host.app, order.message, host.actions.surface, preferNew);
        notify(host.actions.surface === 'global' || preferNew ? '已发送到新对话。' : '已发送下单消息。');
      }
      return 'sent';
    } catch (error) {
      notify(errorText(error), true);
      return isUnsupportedAction(error) ? 'unsupported' : 'failed';
    }
  }

  async function reuse(detail: GalleryDetail, signal: AbortSignal) {
    if (!data || signal.aborted) return;
    const library: CharacterEntry[] = [];
    let scanFailed = false;
    try {
      for (let page = 1; !signal.aborted; page++) {
        const characters = await call('studio_list_characters', {
          page, pageSize: 200, backendId: data.registry.settings.active_backend_id,
        }, { signal });
        library.push(...characters.items);
        if (!characters.hasMore || characters.items.length === 0) break;
      }
    } catch {
      scanFailed = true;
    }
    if (signal.aborted) return;
    applyGalleryReuse(detail, latest.current?.data.registry ?? data.registry, library, scanFailed, {
      setDraft, changeTab, notify,
    });
  }

  function saveStyle(detail: GalleryDetail) {
    if (!data) return;
    openManage('styles', galleryToStyle(detail, data.registry));
  }

  async function openOriginal(path: string) {
    if (!host.app) return;
    await openOriginalInSidePane(host.app, path);
  }

  function dismissReadiness(backendId: string) {
    setDismissedReadinessBackends((current) => current.includes(backendId) ? current : [...current, backendId]);
    const saved = latest.current?.data.registry.settings.dismissed_readiness_backends ?? [];
    if (saved.includes(backendId)) return;
    void saveSettings({ dismissed_readiness_backends: [...new Set([...saved, backendId])].slice(-64) });
  }

  function changeDraft(update: SetStateAction<OrderDraft>) {
    if (!data) return;
    const registry = data.registry;
    setDraft((current) => typeof update === 'function' ? update(current ?? initialOrder(registry)) : update);
  }

  return <div className="shell">
    <header className="app-header">
      <Brand onOpenGuide={() => setGuideOpen(true)} />
      <Tabs items={tabs} value={tab} onChange={changeTab} label="工作台" prefix="studio" className="main-tabs" />
    </header>
    <main ref={main} className="shell-main">
      <div ref={workspace} className="workspace" role="tabpanel" id={`studio-panel-${tab}`} aria-labelledby={`studio-tab-${tab}`}>
        {!data && (startupError ? <div className="section">
          <ErrorNotice>{startupError}</ErrorNotice>
          <button className="button" onClick={() => {
            setStartupError('');
            void refresh().catch((error: unknown) => setStartupError(errorText(error)));
          }}>重试</button>
        </div> : <p className="status muted" role="status">正在加载工作台…</p>)}
        {snapshot && tab === 'create' && <CreateTab data={snapshot.data} health={health} draft={draft ?? initialOrder(snapshot.data.registry)}
          setDraft={changeDraft} call={call} queue={queue} host={host.actions} saveSettings={saveSettings} onSubmit={submit} copy={copy}
          saveBackend={(backend, message = '已保存 Colab 设置。') => persist(() => call('studio_save_backend', { backend, overwrite: true }), message)}
          probeBackend={probeBackend} openLaunchPage={openLaunchPage} onBackendAction={onBackendAction}
          inventoryStale={snapshot.inventoryStale} backendChanging={backendChanging} refreshing={refreshing} retryBootstrap={retryBootstrap}
          openManage={openManage} openGuide={() => setGuideOpen(true)} ensureOutputDir={ensureOutputDir}
          readinessDismissed={
            dismissedReadinessBackends.includes(snapshot.data.registry.settings.active_backend_id)
            || (snapshot.data.registry.settings.dismissed_readiness_backends ?? []).includes(snapshot.data.registry.settings.active_backend_id)
          }
          onDismissReadiness={dismissReadiness} />}
        {data && tab === 'manage' && <ManageTab registry={data.registry} health={health} call={call} queue={queue}
          persist={persist} saveSettings={saveSettings} styleSeed={styleSeed} notify={notify} openExternal={openLaunchPage}
          section={manageSection} onSectionChange={setManageSection} ensureOutputDir={ensureOutputDir} />}
        {data && tab === 'gallery' && <GalleryTab registry={data.registry} call={call} queue={queue}
          copy={copy} reuse={reuse} saveStyle={saveStyle} openOriginal={openOriginal} openManage={openManage} />}
        {snapshot && tab === 'canvas' && <CanvasTab data={snapshot.data} draft={draft ?? initialOrder(snapshot.data.registry)}
          call={call} queue={queue} copy={copy} global={host.actions.surface === 'global'}
          backendChanging={backendChanging} refreshing={refreshing} retryBootstrap={retryBootstrap}
          saveSettings={saveSettings}
          saveBackend={(backend, message = '已保存 Colab 设置。') => persist(() => call('studio_save_backend', { backend, overwrite: true }), message)}
          probeBackend={probeBackend} openLaunchPage={openLaunchPage} onBackendAction={onBackendAction}
          persist={persist} notify={notify} openOriginal={openOriginal}
          openGallery={() => changeTab('gallery')} openManage={openManage} onDirtyChange={setCanvasDirty} />}
      </div>
    </main>
    {guidePresence.present && <GuideDrawer
      onboardingDismissed={Boolean(data?.registry.settings.onboarding_dismissed)}
      closing={guidePresence.closing}
      onClose={() => setGuideOpen(false)}
      onOpenManage={openManage}
      onReopenOnboarding={() => void saveSettings({ onboarding_dismissed: false })}
    />}
    {toastPresence.present && <div className={`toast ${toastPresence.present.error ? 'error' : ''}`}
      data-closing={toastPresence.closing ? 'true' : undefined}>
      {toastPresence.present.error && <CircleAlert size={17} aria-hidden="true" />}
      <span role={toastPresence.present.error ? 'alert' : 'status'}>{toastPresence.present.text}</span>
      <button className="button icon-button" aria-label="关闭通知" onClick={() => setToast(null)}><X size={16} /></button>
    </div>}
    {copyPresence.present !== null && <Dialog title="手动复制" closing={copyPresence.closing} onClose={() => setCopyText(null)}>
      <Field label="宿主限制了剪贴板写入，请复制以下内容。">
        <textarea className="code-input" readOnly rows={10} value={copyPresence.present} autoFocus onFocus={(event) => event.currentTarget.select()} />
      </Field>
    </Dialog>}
    {pendingNav && <Dialog title="工作流画布有未保存的修改" onClose={() => setPendingNav(null)}>
      <p>离开工作流画布将放弃尚未保存的节点参数修改，确定继续吗？</p>
      <div className="button-row">
        <button type="button" className="button" onClick={() => setPendingNav(null)}>留下继续编辑</button>
        <button type="button" className="button danger" onClick={() => {
          const action = pendingNav;
          setPendingNav(null);
          action();
        }}>放弃修改并离开</button>
      </div>
    </Dialog>}
  </div>;
}
