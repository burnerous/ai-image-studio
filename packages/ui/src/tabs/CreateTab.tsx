import { ArrowUpRight, Check, CheckCircle2, ChevronDown, ChevronRight, Copy, FolderPlus, Paperclip, RotateCcw, Search, SlidersHorizontal, TriangleAlert, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { BackendControls } from '../components/BackendControls';
import { ColabControls } from '../components/ColabControls';
import { BackendReadinessCard, findKrea2Engine, getHttpReadinessItems, OnboardingCard, shouldShowOnboardingCard } from '../components/Onboarding';
import type { ManageSection } from '../components/Onboarding';
import { Empty, ErrorNotice, Field, HeroGlow, SectionHeader, Thumb } from '../components/ui';
import { StudioSelect } from '../components/StudioSelect';
import type { StudioClient } from '../lib/client';
import type { Backend, CharacterEntry, CharacterPage, Settings, StudioBootstrap, StudioHealth } from '../lib/contracts';
import { useCardPointerSpotlight, useGlideIndicator } from '../lib/motion';
import { ASPECTS, buildOrder, CHARACTER_STRENGTH, defaultAspect, inventoryHasCharacter, parseOrderSeed, resolveAspect, selectStyle, supportsAspect } from '../lib/order';
import type { BackendAction, OrderDraft } from '../lib/order';
import { createPreflightCoordinator } from '../lib/preflight';
import type { PreflightViewState } from '../lib/preflight';
import type { hostActions, SubmissionResult } from '../lib/host';
import type { ThumbnailQueue } from '../lib/thumbnails';
import { usePages } from '../lib/usePages';

type Order = NonNullable<ReturnType<typeof buildOrder>>;
type Category = { type: 'all' | 'none' } | { type: 'category'; name: string };
const all: Category = { type: 'all' };
const none: Category = { type: 'none' };

const EXAMPLE_IDEA = '雨后黄昏的复古街角咖啡馆，暖色橱窗灯光映在湿润石板路上，一只橘猫蹲在窗边看雨';

export function resolveAdvancedOpen(currentOpen: boolean, prevHasValues: boolean, nextHasValues: boolean): boolean {
  return !prevHasValues && nextHasValues ? true : currentOpen;
}

export function CreateTab({
  data, health, draft, setDraft, call, queue, host, saveSettings, saveBackend, onSubmit, copy,
  inventoryStale, backendChanging, refreshing, retryBootstrap,
  probeBackend, openLaunchPage, onBackendAction, openManage, openGuide, ensureOutputDir,
  readinessDismissed = false, onDismissReadiness,
}: {
  data: StudioBootstrap; health?: StudioHealth; draft: OrderDraft; setDraft: Dispatch<SetStateAction<OrderDraft>>;
  call: StudioClient; queue: ThumbnailQueue; host: ReturnType<typeof hostActions>;
  saveSettings: (settings: Partial<Settings>) => Promise<boolean>;
  saveBackend: (backend: Backend, message?: string) => Promise<void>;
  onSubmit: (order: Order, attach: boolean, preferNew: boolean) => Promise<SubmissionResult>;
  copy: (text: string) => Promise<void>;
  inventoryStale: boolean; backendChanging: boolean; refreshing: boolean;
  retryBootstrap: (options?: { silent?: boolean; forceNew?: boolean }) => Promise<boolean>;
  probeBackend: (backendId: string) => Promise<void>; openLaunchPage: (url: string) => Promise<void>;
  onBackendAction: (backendId: string, action: BackendAction) => Promise<void>;
  openManage?: (section: ManageSection) => void;
  openGuide?: () => void;
  ensureOutputDir?: () => Promise<boolean>;
  readinessDismissed?: boolean;
  onDismissReadiness?: (backendId: string) => void;
}) {
  const { registry, inventory } = data;
  const backendId = registry.settings.active_backend_id;
  const backend = registry.backends.find(({ id }) => id === backendId);
  const manual = backend?.type === 'manual';
  const snapshot = backend && data.active_backend.id === backend.id ? data.backend_status : null;
  const readinessItems = backend ? getHttpReadinessItems({ backend, registry, health, snapshot, workflowId: draft.workflowId }) : [];
  const readinessCoversOutputDir = readinessItems.some(({ id }) => id === 'output_dir');
  const warnings = health ? [
    !manual && !readinessCoversOutputDir && !health.output_dir_available && '输出目录不可用',
    registry.settings.local_loras_dir && !health.local_loras_dir_available && '本地 LoRA 目录不可用',
  ].filter((value): value is string => Boolean(value)) : [];
  const [styleSearch, setStyleSearch] = useState('');
  const [tag, setTag] = useState('');
  const [characterSearch, setCharacterSearch] = useState('');
  const [category, setCategory] = useState<Category>(all);
  const [preferNew, setPreferNew] = useState(false);
  const [sending, setSending] = useState(false);
  const [messageUnsupported, setMessageUnsupported] = useState(false);
  const [showAdvancedSelectors, setShowAdvancedSelectors] = useState(false);
  const [charactersExpanded, setCharactersExpanded] = useState(false);
  const [creatingDir, setCreatingDir] = useState(false);
  const [probingFromChecklist, setProbingFromChecklist] = useState(false);
  const [dismissingOnboarding, setDismissingOnboarding] = useState(false);
  const [colabDrawerTrigger, setColabDrawerTrigger] = useState(0);
  const [colabLiveEndpoint, setColabLiveEndpoint] = useState<string | undefined>(undefined);
  const [preflightState, setPreflightState] = useState<PreflightViewState>({ running: false, result: null, error: '', syncWarning: '' });
  const hasAdvancedValues = Boolean((draft.seed ?? '').trim() || (draft.negativePrompt ?? '').trim());
  const [advancedOpen, setAdvancedOpen] = useState(hasAdvancedValues);
  const prevHasAdvanced = useRef(hasAdvancedValues);
  const showOnboarding = shouldShowOnboardingCard(registry);
  const colabDirectBackend = registry.backends.find(({ type, enabled }) => type === 'colab_direct' && enabled);
  const colabTunnelBackend = registry.backends.find(({ id, enabled }) => id === 'colab_tunnel' && enabled);
  const colabTarget = colabDirectBackend ? 'colab_direct' : colabTunnelBackend ? 'colab_tunnel' : null;
  const colabTargetId = colabDirectBackend?.id ?? colabTunnelBackend?.id ?? null;
  const hasLocalCharacterDir = Boolean(registry.settings.local_loras_dir.trim());
  const showCharacterPicker = hasLocalCharacterDir || draft.characters.length > 0 || charactersExpanded;
  const backendEndpointKey = backend?.type === 'http_comfy'
    ? backend.base_url
    : backend?.type === 'colab_direct'
      ? `${backend.accelerator}:${backend.high_mem}:${backend.launch_profile}:${backend.model_source}:${backend.drive_models_root}:${backend.transport}:${backend.idle_shutdown_minutes}:${backend.proxy_url ?? ''}:${colabLiveEndpoint ?? ''}`
      : '';
  const characterEndpointRef = useRef<string>(backendEndpointKey);
  const fetchCharacters = useCallback(async (page: number, signal: AbortSignal) => {
    const requestedEndpoint = backendEndpointKey;
    const result = await call('studio_list_characters', { page, pageSize: 36, backendId }, { signal });
    if (!signal.aborted) characterEndpointRef.current = requestedEndpoint;
    return result;
  }, [call, backendId, backendEndpointKey, registry.settings.local_loras_dir]);
  const characters = usePages<CharacterEntry, CharacterPage>(fetchCharacters);
  const engine = registry.engines.find(({ id }) => id === draft.engineId);
  const workflows = registry.workflows.filter(({ engine_id }) => engine_id === engine?.id);
  const activeWorkflow = workflows.find(({ id }) => id === draft.workflowId);
  const resolutions = engine?.aspect_resolutions ?? {};
  const aspect = resolveAspect(draft.aspect, activeWorkflow, resolutions);
  const seedValidation = parseOrderSeed(draft.seed);
  const isCfgOneWorkflow = engine?.family === 'krea2'
    || (activeWorkflow?.mode === 'template' && (activeWorkflow.sampling?.cfg ?? activeWorkflow.stage1?.cfg) === 1);
  const charactersMatchCurrentEndpoint = characters.page?.backendId === backendId && characterEndpointRef.current === backendEndpointKey;
  const syncedInventoryPaths = useMemo(
    () => new Set(inventory.character_loras.map((path) => path.replaceAll('\\', '/'))),
    [inventory.character_loras],
  );
  const order = buildOrder({ ...draft, aspect }, registry, inventoryStale ? null : inventory.character_loras,
    charactersMatchCurrentEndpoint ? characters.items : []);
  const callRef = useRef(call);
  callRef.current = call;
  const retryBootstrapRef = useRef(retryBootstrap);
  retryBootstrapRef.current = retryBootstrap;
  const refreshCharactersRef = useRef(characters.refresh);
  refreshCharactersRef.current = characters.refresh;
  const preflightCoordinator = useMemo(() => createPreflightCoordinator({
    call: (...args) => callRef.current(...args),
    retryBootstrap: (options) => retryBootstrapRef.current(options),
    refreshCharacters: () => refreshCharactersRef.current(),
    onChange: setPreflightState,
  }), []);
  const selectedCharKey = draft.characters.map(({ lora_rel }) => lora_rel).join('|');
  const preflight = preflightState.result;
  const preflightError = preflightState.error;
  const preflightSyncWarning = preflightState.syncWarning;
  const preflighting = preflightState.running;
  const tags = [...new Set(registry.styles.flatMap((style) => style.tags))];
  const visibleStyles = registry.styles.filter((style) =>
    (!tag || style.tags.includes(tag)) && [style.name, ...style.tags].some((value) => includes(value, styleSearch)));
  const visibleCharacters = category.type === 'none' ? [] : characters.items.filter((character) =>
    (category.type !== 'category' || character.category === category.name)
    && [character.name, character.trigger_summary, character.model_name ?? ''].some((value) => includes(value, characterSearch)));
  const canMessage = host.canMessage && !messageUnsupported;
  const global = host.surface === 'global';
  const canSubmit = Boolean(order) && !backendChanging && !sending;
  const aspectOptions = [...new Set<string>([...ASPECTS, ...Object.keys(resolutions), aspect])];
  const categoryKey = category.type === 'category' ? `category:${category.name}` : category.type;
  const aspectGlide = useGlideIndicator<HTMLDivElement>({
    activeKey: `${aspect}|${aspectOptions.join(',')}`,
    selector: '.aspect[aria-pressed="true"]',
    mode: 'pill',
  });
  const pillGlide = useGlideIndicator<HTMLDivElement>({
    activeKey: `${categoryKey}|${(characters.page?.categories ?? []).join(',')}`,
    selector: '.pill[aria-pressed="true"]',
    mode: 'pill',
  });
  const cardSpotlight = useCardPointerSpotlight();
  const update = (patch: Partial<OrderDraft>) => setDraft((current) => ({ ...current, ...patch }));

  useEffect(() => { setMessageUnsupported(false); }, [host]);
  useEffect(() => {
    setAdvancedOpen((open) => resolveAdvancedOpen(open, prevHasAdvanced.current, hasAdvancedValues));
    prevHasAdvanced.current = hasAdvancedValues;
  }, [hasAdvancedValues]);
  useEffect(() => {
    setColabLiveEndpoint(undefined);
  }, [backendId]);
  useEffect(() => {
    preflightCoordinator.invalidate();
  }, [preflightCoordinator, backendId, backendEndpointKey, draft.workflowId, draft.styleId, selectedCharKey]);
  useEffect(() => () => preflightCoordinator.dispose(), [preflightCoordinator]);

  async function handlePreflight(targetBackendId: string) {
    await preflightCoordinator.run({
      backendId: targetBackendId,
      workflowId: draft.workflowId || undefined,
      styleId: draft.styleId,
      characters: draft.characters.map(({ lora_rel }) => lora_rel),
    });
  }

  async function submit(attach: boolean) {
    if (!order || !canSubmit) return;
    setSending(true);
    try {
      const result = await onSubmit(order, attach, global || preferNew);
      if (!attach && result === 'unsupported') setMessageUnsupported(true);
    } finally {
      setSending(false);
    }
  }

  function toggleCharacter(character: CharacterEntry) {
    setDraft((current) => {
      const selected = current.characters.some(({ lora_rel }) => lora_rel === character.lora_rel);
      if (!selected && current.characters.length >= 2) return current;
      return { ...current, characters: selected ? current.characters.filter(({ lora_rel }) => lora_rel !== character.lora_rel)
        : [...current.characters, { name: character.name, lora_rel: character.lora_rel, strength: CHARACTER_STRENGTH }] };
    });
  }

  function tryExampleOrder() {
    const starterStyle = registry.styles.find(({ id }) => id === draft.styleId) ?? registry.styles[0];
    setDraft((current) => {
      const withStyle = starterStyle && !current.styleId ? selectStyle(current, starterStyle, registry) : current;
      return { ...withStyle, idea: withStyle.idea.trim() ? withStyle.idea : EXAMPLE_IDEA };
    });
  }

  function selectKrea2StarterWorkflow() {
    const krea2Engine = findKrea2Engine(registry);
    const krea2Workflow = registry.workflows.find(({ id }) => id === 'krea2_standard_api')
      ?? (krea2Engine ? registry.workflows.find(({ engine_id }) => engine_id === krea2Engine.id) : undefined);
    if (!krea2Engine || !krea2Workflow) return;
    update({
      engineId: krea2Engine.id,
      workflowId: krea2Workflow.id,
      styleId: null,
      aspect: defaultAspect(krea2Workflow, krea2Engine.aspect_resolutions),
    });
  }

  async function handleCreateOutputDir() {
    if (!ensureOutputDir || creatingDir) return;
    setCreatingDir(true);
    try { await ensureOutputDir(); }
    finally { setCreatingDir(false); }
  }

  async function handleChecklistProbe() {
    if (!backend || probingFromChecklist) return;
    setProbingFromChecklist(true);
    try { await probeBackend(backend.id); }
    finally { setProbingFromChecklist(false); }
  }

  async function handleDismissOnboarding() {
    if (dismissingOnboarding) return;
    setDismissingOnboarding(true);
    try { await saveSettings({ onboarding_dismissed: true }); }
    finally { setDismissingOnboarding(false); }
  }

  const showEngineAndWorkflow = !manual || showAdvancedSelectors;

  return <>
    {showOnboarding && <OnboardingCard
      colabTarget={colabTarget}
      busy={backendChanging || dismissingOnboarding}
      onTryExample={tryExampleOrder}
      onSwitchColab={() => { if (colabTargetId) void saveSettings({ active_backend_id: colabTargetId }); }}
      onOpenManage={(section) => openManage?.(section)}
      onOpenGuide={() => openGuide?.()}
      onDismiss={() => void handleDismissOnboarding()}
    />}
    <div className={`selector-bar${showEngineAndWorkflow ? '' : ' selector-bar-compact'}`}>
      <Field as="div" label="执行后端"><StudioSelect value={backendId} disabled={backendChanging}
        options={[
          ...(!registry.backends.some(({ id, enabled }) => id === backendId && enabled) ? [{ value: backendId, label: backendId }] : []),
          ...registry.backends.filter(({ enabled }) => enabled).map(({ id, name }) => ({ value: id, label: name })),
        ]}
        onChange={(value) => void saveSettings({ active_backend_id: value })} /></Field>
      {manual && <div className="selector-toggle">
        <button type="button" className="button text-button" aria-expanded={showAdvancedSelectors}
          onClick={() => setShowAdvancedSelectors((open) => !open)}>
          <SlidersHorizontal size={14} aria-hidden="true" />
          {showAdvancedSelectors ? '收起底模与工作流' : '展开底模与工作流（进阶）'}
        </button>
      </div>}
      {showEngineAndWorkflow && <>
        <Field as="div" label="底模引擎"><StudioSelect value={engine?.id ?? ''}
          placeholder="选择引擎"
          options={[
            ...(!engine ? [{ value: '', label: '选择引擎' }] : []),
            ...registry.engines.map(({ id, name }) => ({ value: id, label: name })),
          ]}
          onChange={(value) => {
            const selected = registry.engines.find(({ id }) => id === value);
            const workflow = registry.workflows.find(({ engine_id }) => engine_id === selected?.id);
            update({ engineId: selected?.id ?? '', workflowId: workflow?.id ?? '', styleId: null,
              aspect: resolveAspect(aspect, workflow, selected?.aspect_resolutions) });
          }} /></Field>
        <Field as="div" label="工作流"><StudioSelect value={workflows.some(({ id }) => id === draft.workflowId) ? draft.workflowId : ''}
          placeholder="选择工作流"
          options={[
            { value: '', label: '选择工作流', disabled: true },
            ...workflows.map(({ id, name }) => ({ value: id, label: name })),
          ]}
          onChange={(value) => {
            const workflow = workflows.find(({ id }) => id === value);
            update({ workflowId: workflow?.id ?? '', styleId: null, aspect: defaultAspect(workflow, engine?.aspect_resolutions) });
          }} /></Field>
      </>}
    </div>
    {backend?.type === 'colab_direct' ? <ColabControls key={backend.id} backend={backend} call={call}
      openExternalLink={openLaunchPage} copy={copy} saveBackend={saveBackend}
      drawerTrigger={colabDrawerTrigger} onDrawerTriggerHandled={() => setColabDrawerTrigger(0)}
      onRuntimeChange={setColabLiveEndpoint}
      preflightBackend={handlePreflight} preflighting={preflighting}
      backendChanging={backendChanging} retryBootstrap={retryBootstrap} /> : backend && <BackendControls key={backend.id} backend={backend}
      snapshot={snapshot} global={global}
      backendChanging={backendChanging} refreshing={refreshing} retryBootstrap={retryBootstrap}
      probeBackend={probeBackend} preflightBackend={handlePreflight} preflighting={preflighting}
      saveHttpBackend={(updated) => saveBackend(updated, '已更新服务地址。')}
      openLaunchPage={openLaunchPage} onBackendAction={onBackendAction}
      onOpenGuide={openGuide} />}
    {preflightError && <div className="notice error preflight-strip" role="alert">
      <span><TriangleAlert size={15} aria-hidden="true" />模型预检失败：{preflightError}</span>
      <button type="button" className="button icon-button text-button" aria-label="关闭预检提示" onClick={() => preflightCoordinator.clearError()}><X size={15} /></button>
    </div>}
    {preflight && <div className={`notice preflight-strip${preflight.ready && !preflightSyncWarning ? ' preflight-ok' : ' warning'}`} role="status">
      <div className="preflight-body">
        <strong className="preflight-title">
          {preflight.ready && !preflightSyncWarning ? <CheckCircle2 size={15} aria-hidden="true" /> : <TriangleAlert size={15} aria-hidden="true" />}
          {preflight.summary}
        </strong>
        {preflight.missing_nodes.length > 0 && <small>缺少节点：{preflight.missing_nodes.join('、')}</small>}
        {preflight.missing_models.length > 0 && <small>缺少底模/核心权重：{preflight.missing_models.join('、')}</small>}
        {preflight.missing_loras.length > 0 && <small>缺少 LoRA：{preflight.missing_loras.join('、')}</small>}
        {preflight.indeterminate_checks.length > 0 && <small>未能完成核验：{preflight.indeterminate_checks.join('；')}</small>}
        {preflightSyncWarning && <small>{preflightSyncWarning}</small>}
        {preflight.missing_models.length > 0 && preflight.available_checkpoints_sample.length > 0 && <small>
          检测到可用 Checkpoint 示例：{preflight.available_checkpoints_sample.join('、')}
        </small>}
        {preflight.inventory_truncated && <small>远端模型清单超出容量限制，已优先同步当前工作流与已选角色相关依赖。</small>}
      </div>
      <button type="button" className="button icon-button text-button" aria-label="关闭预检结果" onClick={() => preflightCoordinator.clearResult()}><X size={15} /></button>
    </div>}
    {backend && readinessItems.length > 0 && !readinessDismissed && <BackendReadinessCard
      backend={backend}
      items={readinessItems}
      creatingDir={creatingDir}
      probing={probingFromChecklist}
      onCreateOutputDir={() => void handleCreateOutputDir()}
      onOpenManage={(section) => openManage?.(section)}
      onSelectKrea2Workflow={selectKrea2StarterWorkflow}
      onProbe={() => void handleChecklistProbe()}
      onOpenColabDrawer={backend.type === 'colab_direct' ? () => setColabDrawerTrigger((value) => value + 1) : undefined}
      onDismiss={() => onDismissReadiness?.(backend.id)}
    />}
    {inventoryStale && <div className="notice warning" role="status">
      后端同步状态待刷新。 <button className="button text-button" disabled={refreshing || backendChanging}
        onClick={() => void retryBootstrap()}>{refreshing ? '正在刷新…' : '重试刷新'}</button>
    </div>}
    {warnings.length > 0 &&
      <div className="notice warning warning-row">
        <span><TriangleAlert size={16} aria-hidden="true" />{warnings.join(' · ')}。</span>
        <span className="button-row">
          {!manual && !health?.output_dir_available && ensureOutputDir && <button type="button" className="button"
            disabled={creatingDir} onClick={() => void handleCreateOutputDir()}>
            <FolderPlus size={14} aria-hidden="true" />{creatingDir ? '正在创建…' : '一键创建输出目录'}</button>}
          {openManage && <button type="button" className="button text-button" onClick={() => openManage('backends')}>前往「后端与路径」修改</button>}
        </span>
      </div>}
    <div className="create-layout">
      <div className="create-library">
        <section className="section">
          <SectionHeader title="画风卡片">
            <span className="section-hint">点选画风会自带对应提示词写法{manual ? '' : '与工作流'}</span>
            {draft.styleId && <button className="button text-button" onClick={() => update({ styleId: null })}>清除画风</button>}
          </SectionHeader>
          <div className="filters">
            <label className="search"><Search size={15} aria-hidden="true" /><input type="search" aria-label="搜索画风"
              placeholder="搜索画风或标签" value={styleSearch} onChange={(event) => setStyleSearch(event.target.value)} /></label>
            <StudioSelect ariaLabel="画风标签" value={tags.includes(tag) ? tag : ''}
              options={[{ value: '', label: '全部标签' }, ...tags.map((value) => ({ value, label: value }))]}
              onChange={(value) => setTag(value)} />
          </div>
          {visibleStyles.length ? <div className="card-grid style-grid" {...cardSpotlight}>
            {visibleStyles.map((style) => <button key={style.id} className="card" aria-pressed={style.id === draft.styleId}
              onClick={() => setDraft((current) => selectStyle(current, style, registry))}>
              <Thumb queue={queue} path={style.cover_image} />
              <span className="card-copy"><strong>{style.name}</strong>
                <small>{style.tags.join(' · ') || style.default_aspect}</small></span>
            </button>)}
          </div> : <Empty>{registry.styles.length ? '没有匹配的画风。' : '可在管理页创建第一张画风卡片。'}</Empty>}
        </section>
        <section className="section">
          <SectionHeader title="角色 LoRA（可选）">
            <span className="muted">{draft.characters.length} / 2</span>
          </SectionHeader>
          {!showCharacterPicker ? <div className="collapsed-feature">
            <p className="muted">未配置本地角色 LoRA 目录，不影响正常输出提示词或直接生图。</p>
            <div className="button-row">
              {openManage && <button type="button" className="button" onClick={() => openManage('backends')}>去配置角色目录</button>}
              <button type="button" className="button text-button" onClick={() => setCharactersExpanded(true)}>
                <ChevronRight size={14} aria-hidden="true" />展开查看</button>
            </div>
          </div> : <>
          <div ref={pillGlide.containerRef} className="pills glide-group" aria-label="角色分类">
            <span ref={pillGlide.indicatorRef} className="glide-pill" aria-hidden="true" />
            <button className="pill" aria-pressed={category.type === 'all'} onClick={() => setCategory(all)}>全部</button>
            {(characters.page?.categories ?? []).map((name) => <button key={name} className="pill"
              aria-pressed={category.type === 'category' && category.name === name}
              onClick={() => setCategory({ type: 'category', name })}>{name}</button>)}
            <button className="pill" aria-pressed={category.type === 'none'}
              onClick={() => { setCategory(none); update({ characters: [] }); }}>无角色</button>
          </div>
          {draft.characters.length > 0 && <div className="selected-characters">
            {draft.characters.map((item) => <div className="selected-character" key={item.lora_rel}>
              <Field label={`${item.name} · 强度 ${item.strength.toFixed(2)}`}>
                <input type="range" min="0.1" max="1.5" step="0.01" value={item.strength}
                  onChange={(event) => {
                    const strength = Number(event.target.value);
                    setDraft((current) => ({ ...current, characters: current.characters.map((entry) =>
                      entry.lora_rel === item.lora_rel ? { ...entry, strength } : entry) }));
                  }} />
              </Field>
              <button className="button text-button" aria-label={`移除${item.name}`}
                onClick={() => update({ characters: draft.characters.filter(({ lora_rel }) => lora_rel !== item.lora_rel) })}>移除</button>
            </div>)}
          </div>}
          {category.type !== 'none' && <>
            <label className="search"><Search size={15} aria-hidden="true" /><input type="search" aria-label="搜索角色"
              placeholder="搜索角色或触发词" value={characterSearch} onChange={(event) => setCharacterSearch(event.target.value)} /></label>
            {characters.error && <ErrorNotice>{characters.error} <button className="button text-button" onClick={characters.refresh}>重试</button></ErrorNotice>}
            {visibleCharacters.length > 0 && <div className="card-grid character-grid" {...cardSpotlight}>
              {visibleCharacters.map((character) => {
                const selected = draft.characters.some(({ lora_rel }) => lora_rel === character.lora_rel);
                return <button className="card character-card" key={character.lora_rel} aria-pressed={selected}
                  disabled={!selected && draft.characters.length >= 2} title={character.trigger_summary || character.name}
                  onClick={() => toggleCharacter(character)}>
                  <Thumb queue={queue} path={character.preview_path} />
                  <span className="card-copy"><strong>{character.name}</strong>
                    <small className="trigger-preview">{character.trigger_summary || character.category}</small>
                    <span className={`badge ${!inventoryStale && charactersMatchCurrentEndpoint && syncedInventoryPaths.size > 0 && (character.synced || inventoryHasCharacter(syncedInventoryPaths, character.lora_rel)) ? 'success' : ''}`}>
                      {inventoryStale || !charactersMatchCurrentEndpoint ? '待刷新'
                        : syncedInventoryPaths.size > 0 && (character.synced || inventoryHasCharacter(syncedInventoryPaths, character.lora_rel)) ? <><Check size={11} aria-hidden="true" />已同步</> : '仅本地'}</span></span>
                </button>;
              })}
            </div>}
            {!visibleCharacters.length && !characters.loading && !characters.error &&
              <Empty>{characters.hasMore ? '已加载的角色里没有匹配项，可继续加载。' : hasLocalCharacterDir ? '当前目录下没有匹配的角色 LoRA。' : '未配置本地角色目录（可在「管理 → 后端与路径」设置 local_loras_dir）。'}</Empty>}
            {characters.loading && <p className="muted status" role="status">正在加载角色…</p>}
            {characters.hasMore && <button className="button load-more" disabled={characters.loading} onClick={characters.more}>
              <ChevronDown size={16} aria-hidden="true" />加载更多</button>}
          </>}
          </>}
        </section>
      </div>
      <section className="section parameters">
        <SectionHeader title="参数与灵感" />
        <fieldset><legend>画幅</legend>
          <div ref={aspectGlide.containerRef} className="aspect-grid glide-group">
            <span ref={aspectGlide.indicatorRef} className="glide-pill" aria-hidden="true" />
            {aspectOptions.map((ratio) => {
            const size = resolutions[ratio];
            const supported = supportsAspect(ratio, resolutions);
            return <button key={ratio} className="aspect" type="button" aria-pressed={ratio === aspect}
              disabled={!supported} onClick={() => update({ aspect: ratio })}>
              <strong>{ratio}</strong><small>{size ? `${size[0]} × ${size[1]}` : supported ? '未配置像素' : '不支持'}</small>
            </button>;
          })}</div>
        </fieldset>
        <Field as="div" label="出图数量"><StudioSelect value={String(draft.count)}
          options={[1, 2, 3, 4, 5].map((count) => ({ value: String(count), label: `${count} 张` }))}
          onChange={(value) => update({ count: Number(value) })} /></Field>
        <Field label="场景 / 动作灵感"><textarea rows={5} placeholder="写下你想画的场景、动作或构图…" value={draft.idea}
          onChange={(event) => update({ idea: event.target.value })} /></Field>
        <label className="check"><input type="checkbox" checked={draft.preGenAsk}
          onChange={(event) => update({ preGenAsk: event.target.checked })} />生成前先追问 2–3 个细节</label>
        <div className="advanced-params">
          <button type="button" className="button text-button advanced-toggle" aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((open) => !open)}>
            {advancedOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
            高级参数（Seed / 负向提示词）
            {hasAdvancedValues && <span className="badge success">已设置</span>}
          </button>
          {advancedOpen && <div className="advanced-body fields">
            <Field label="固定 Seed（留空每次随机）">
              <div className="seed-row">
                <input type="text" inputMode="numeric" placeholder="留空表示随机" value={draft.seed ?? ''}
                  onChange={(event) => update({ seed: event.target.value })} />
                <button type="button" className="button" disabled={!(draft.seed ?? '').trim()}
                  onClick={() => update({ seed: '' })}><RotateCcw size={13} aria-hidden="true" />恢复随机</button>
              </div>
              {!seedValidation.ok && <small className="inline-url-error" role="alert">{seedValidation.error}</small>}
            </Field>
            <Field label="负向提示词（可选）">
              <textarea rows={2} maxLength={2000} placeholder="不希望出现的元素（如 blurry, watermark, extra fingers）"
                value={draft.negativePrompt ?? ''} onChange={(event) => update({ negativePrompt: event.target.value })} />
              {isCfgOneWorkflow && <small className="muted">当前为 CFG=1 工作流，负向提示词通常不生效，建议直接在灵感中正向描述想要的元素。</small>}
            </Field>
          </div>}
        </div>
      </section>
    </div>
    <div className="action-bar">
      <div className="action-info">
        <p>{order?.summary ?? (!seedValidation.ok ? seedValidation.error : inventoryStale ? '刷新后可继续下单。' : '请选择有效的引擎和工作流。')}</p>
        {manual && <small>提示词与配方模式：发送后 Agent 将输出可复制的英文提示词与参数，不会调用显卡生图。</small>}
        {!global && canMessage && <label className="check small">
          <input type="checkbox" checked={preferNew} onChange={(event) => setPreferNew(event.target.checked)} />{manual ? '在新对话中输出配方' : '在新对话中生图'}</label>}
        {!canMessage && <small>复制后可粘贴到对话中下单。</small>}
      </div>
      <div className="button-row">
        {host.canAttach && <button className="button" disabled={!canSubmit} onClick={() => void submit(true)}>
          <Paperclip size={16} aria-hidden="true" />附带配置到输入框</button>}
        {canMessage ? <button className="button" disabled={!canSubmit} onClick={() => { if (order) void copy(order.json); }}>
          <Copy size={15} aria-hidden="true" />复制下单 JSON</button> : <HeroGlow active={canSubmit}>
          <button className="button primary" disabled={!canSubmit} onClick={() => { if (order) void copy(order.json); }}>
            <Copy size={15} aria-hidden="true" />复制下单 JSON</button>
        </HeroGlow>}
        {canMessage && <HeroGlow active={canSubmit}>
          <button className="button primary" disabled={!canSubmit} onClick={() => void submit(false)}>
            <ArrowUpRight size={17} aria-hidden="true" />{global ? '在新对话中' : '一键'}{manual ? '输出提示词与配方' : '润色并生图'}</button>
        </HeroGlow>}
      </div>
    </div>
  </>;
}

const includes = (value: string, search: string) => value.toLowerCase().includes(search.trim().toLowerCase());
