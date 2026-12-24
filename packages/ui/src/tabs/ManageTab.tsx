import { FileJson, FolderPlus, Pencil, Plus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ComfyImport } from '../components/ComfyImport';
import type { ManageSection } from '../components/Onboarding';
import { backendLabels, BackendFields, EngineEditor, StyleFields, TemplateFields } from '../components/RegistryEditors';
import { EditorForm } from '../components/registryFields';
import { Dialog, Empty, ErrorNotice, Field, SectionHeader, Tabs, Thumb } from '../components/ui';
import { StudioSelect } from '../components/StudioSelect';
import { errorText, installPresetPack, listPresetPacks, StudioToolError } from '../lib/client';
import type { StudioClient } from '../lib/client';
import type {
  Backend, ComfyWorkflow, Engine, GalleryItem, GalleryPage, PresetPack, Settings, StudioHealth, StudioRegistry, Style, TemplateWorkflow,
} from '../lib/contracts';
import { runDirectionalViewTransition, useAnimatedPresence, useCardPointerSpotlight } from '../lib/motion';
import { defaultAspect } from '../lib/order';
import { uniqueStyleId } from '../lib/recipes';
import type { ThumbnailQueue } from '../lib/thumbnails';
import { usePages } from '../lib/usePages';

const sections = [
  { id: 'styles', label: '画风卡片' },
  { id: 'packs', label: '内置预设包' },
  { id: 'workflows', label: '工作流 & Comfy导入' },
  { id: 'engines', label: '底模引擎' },
  { id: 'backends', label: '后端与路径' },
] as const;

type Section = ManageSection;
type Edit =
  | { type: 'style'; value: Style; locked: boolean }
  | { type: 'workflow'; value: TemplateWorkflow; locked: boolean }
  | { type: 'engine'; value: Engine; locked: boolean }
  | { type: 'backend'; value: Backend; locked: boolean };

const sectionHints: Record<Section, string> = {
  styles: '画风卡片决定创作页的封面、提示词风格指引以及绑定的默认工作流；可在编辑时覆盖挂入你自己的 LoRA。',
  packs: '内置预设包只写入引擎、工作流与画风配置，不包含模型权重文件；Colab 跑 Krea-2 建议先在这里导入 Krea-2 进阶预设包。',
  workflows: '工作流定义具体的出图流程，支持内置模板或直接导入从 ComfyUI 导出的 workflow_api.json。',
  engines: '底模引擎定义大模型核心文件路径与支持的画幅像素表，通常无需新手手动修改。',
  backends: '执行后端决定「去哪算图」：零显卡默认提示词模式；连接本地 ComfyUI 或 Colab 后即可直连生图并保存至本机输出目录。',
};

type DeleteTarget = { type: Edit['type']; id: string; name: string };
export type Persist = (action: () => Promise<unknown>, message: string) => Promise<void>;

export function ManageTab({
  registry, health, call, queue, persist, saveSettings, styleSeed, notify, openExternal,
  section: controlledSection, onSectionChange, ensureOutputDir,
}: {
  registry: StudioRegistry; health?: StudioHealth; call: StudioClient; queue: ThumbnailQueue; persist: Persist;
  saveSettings: (settings: Partial<Settings>) => Promise<boolean>; styleSeed: Style | null;
  notify: (text: string, isError?: boolean) => void;
  openExternal: (url: string) => Promise<void>;
  section?: Section;
  onSectionChange?: (section: Section) => void;
  ensureOutputDir?: () => Promise<boolean>;
}) {
  const [internalSection, setInternalSection] = useState<Section>('styles');
  const section = controlledSection ?? internalSection;
  const [editor, setEditor] = useState<Edit | null>(() => styleSeed ? { type: 'style', value: styleSeed, locked: false } : null);
  const [importer, setImporter] = useState<{ existing?: ComfyWorkflow }>();
  const [deletion, setDeletion] = useState<DeleteTarget>();
  const [coverPicker, setCoverPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const manageBodyRef = useRef<HTMLDivElement>(null);
  const pendingSectionRef = useRef<Section>(section);
  useEffect(() => { pendingSectionRef.current = section; }, [section]);
  const editorPresence = useAnimatedPresence(editor);
  const coverPickerPresence = useAnimatedPresence(coverPicker && editor?.type === 'style' ? true : null);
  const importerPresence = useAnimatedPresence(importer);
  const deletionPresence = useAnimatedPresence(deletion);
  const activeId = registry.settings.active_backend_id;
  const startingWorkflow = registry.workflows[0];
  const startingEngine = registry.engines.find(({ id }) => id === startingWorkflow?.engine_id) ?? registry.engines[0];

  function openEditor(edit: Edit) {
    setError('');
    setEditor(edit);
  }

  function changeSection(value: Section) {
    const currentTarget = pendingSectionRef.current;
    if (value === currentTarget) return;
    const fromIndex = sections.findIndex(({ id }) => id === currentTarget);
    const toIndex = sections.findIndex(({ id }) => id === value);
    const direction = toIndex >= fromIndex ? 'forward' : 'backward';
    pendingSectionRef.current = value;
    runDirectionalViewTransition(direction, () => {
      if (onSectionChange) onSectionChange(value);
      else setInternalSection(value);
      setError('');
    }, manageBodyRef.current, 'manage');
  }

  async function transaction(action: () => Promise<unknown>, message: string, complete?: () => void) {
    setBusy(true);
    setError('');
    try {
      await persist(action, message);
      complete?.();
    } catch (error) {
      setError(error instanceof StudioToolError && error.code === 'record_conflict'
        ? '此 ID 已被其他面板使用，请为新记录填写其他 ID。' : errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function save(edit: Edit) {
    const { id } = edit.value;
    const records = { style: registry.styles, workflow: registry.workflows, engine: registry.engines, backend: registry.backends };
    if (!edit.locked && records[edit.type].some((record) => record.id === id)) {
      setError('此 ID 已存在。可编辑现有记录，或为新记录填写其他 ID。');
      return;
    }
    const action = () => {
      switch (edit.type) {
        case 'style': return call('studio_save_style', { style: edit.value, overwrite: edit.locked });
        case 'workflow': return call('studio_save_workflow', { workflow: edit.value, overwrite: edit.locked });
        case 'engine': return call('studio_save_engine', { engine: edit.value, overwrite: edit.locked });
        case 'backend': return call('studio_save_backend', { backend: edit.value, overwrite: edit.locked });
      }
    };
    await transaction(action, '已保存配置。', () => setEditor(null));
  }

  async function remove() {
    if (!deletion) return;
    const { id, type } = deletion;
    const action = () => {
      switch (type) {
        case 'style': return call('studio_delete_style', { id });
        case 'workflow': return call('studio_delete_workflow', { id });
        case 'engine': return call('studio_delete_engine', { id });
        case 'backend': return call('studio_delete_backend', { id });
      }
    };
    await transaction(action, '已提交删除。', () => setDeletion(undefined));
  }

  async function inspectGraph(id: string) {
    setBusy(true);
    setError('');
    try {
      const { workflow } = await call('studio_get_workflow', { id });
      if (workflow.mode !== 'comfy_api') throw new Error('这项工作流已不再是 ComfyUI API 类型。');
      setImporter({ existing: workflow });
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  function askDelete(type: Edit['type'], record: { id: string; name: string }) {
    setError('');
    setDeletion({ type, id: record.id, name: record.name });
  }

  const form = { busy, error, onCancel: () => { setError(''); setEditor(null); } };
  return <>
    <Tabs className="sub-tabs" label="配置分类" prefix="manage" items={sections} value={section} onChange={changeSection} />
    <div ref={manageBodyRef} className="manage-body" role="tabpanel" id={`manage-panel-${section}`} aria-labelledby={`manage-tab-${section}`}>
      <p className="muted manage-intro">{sectionHints[section]}</p>
      {error && !editor && !deletion && <ErrorNotice>{error}</ErrorNotice>}
      {section === 'styles' && <section className="section">
        <SectionHeader title="画风卡片"><button className="button primary" onClick={() => openEditor({ type: 'style', locked: false, value: {
          id: uniqueStyleId(registry), name: '', engine_id: startingEngine?.id ?? '', workflow_id: startingWorkflow?.id ?? '',
          default_aspect: defaultAspect(startingWorkflow, startingEngine?.aspect_resolutions), enable_trigger: false,
          tags: [], prompt_guide: '', cover_image: null, override_loras: null,
        } })}><Plus size={16} />新建画风</button></SectionHeader>
        {!registry.styles.length && <Empty>还没有画风卡片。</Empty>}
        {registry.styles.length > 0 && <div className="record-list">{registry.styles.map((style) => <RecordRow key={style.id}
          name={style.name} subtitle={[style.default_aspect, registry.workflows.find(({ id }) => id === style.workflow_id)?.name,
            ...style.tags].filter(Boolean).join(' · ')}
          leading={<Thumb queue={queue} path={style.cover_image} width={160} />}
          edit={() => openEditor({ type: 'style', value: style, locked: true })} remove={() => askDelete('style', style)} />)}</div>}
      </section>}
      {section === 'packs' && <PresetPacks call={call} registry={registry} persist={persist} openExternal={openExternal} />}
      {section === 'workflows' && <section className="section">
        <SectionHeader title="工作流"><div className="button-row">
          <button className="button" disabled={busy} onClick={() => openEditor({ type: 'workflow', locked: false, value: {
            id: '', name: '', engine_id: startingEngine?.id ?? '', mode: 'template', preset_key: '',
          } })}><Plus size={16} />新建模板</button>
          <button className="button primary" disabled={busy} onClick={() => setImporter({})}><FileJson size={16} />导入 ComfyUI</button>
        </div></SectionHeader>
        {!registry.workflows.length && <Empty>还没有工作流。</Empty>}
        {registry.workflows.length > 0 && <div className="record-list">{registry.workflows.map((workflow) => <RecordRow key={workflow.id}
          name={workflow.name} subtitle={workflow.mode === 'template' ? `模板 · ${workflow.preset_key}` : `ComfyUI API · ${workflow.engine_id}`}
          editLabel={workflow.mode === 'comfy_api' ? '查看 API 图与映射' : undefined} disabled={busy}
          edit={() => workflow.mode === 'template'
            ? openEditor({ type: 'workflow', value: workflow, locked: true }) : void inspectGraph(workflow.id)}
          remove={() => askDelete('workflow', workflow)} />)}</div>}
      </section>}
      {section === 'engines' && <section className="section">
        <SectionHeader title="底模引擎"><button className="button primary" onClick={() => openEditor({ type: 'engine', locked: false, value: {
          id: '', name: '', family: '', core_models: {}, aspect_resolutions: {},
        } })}><Plus size={16} />新建引擎</button></SectionHeader>
        {!registry.engines.length && <Empty>还没有底模引擎。</Empty>}
        {registry.engines.length > 0 && <div className="record-list">{registry.engines.map((engine) => <RecordRow key={engine.id}
          name={engine.name} subtitle={`${engine.family} · ${Object.keys(engine.aspect_resolutions).length} 项画幅`}
          edit={() => openEditor({ type: 'engine', value: engine, locked: true })} remove={() => askDelete('engine', engine)} />)}</div>}
      </section>}
      {section === 'backends' && <div className="manage-split">
        <section className="section">
          <SectionHeader title="执行后端"><button className="button primary" disabled={busy} onClick={() => openEditor({
            type: 'backend', locked: false, value: { id: '', name: '', type: 'manual', enabled: true },
          })}><Plus size={16} />新建后端</button></SectionHeader>
          <div className="record-list">{registry.backends.map((backend) => {
            const active = activeId === backend.id;
            return <RecordRow key={backend.id} name={backend.name}
              subtitle={`${backendLabels[backend.type]} · ${active ? '当前后端' : backend.enabled ? '已启用' : '已停用'}`}
              edit={() => openEditor({ type: 'backend', value: backend, locked: true })}
              remove={active ? undefined : () => askDelete('backend', backend)} disabled={busy}>
              <button className="button" disabled={active || busy} title={active ? '切换后端后可停用' : undefined}
                onClick={() => void transaction(() => call('studio_save_backend', { backend: { ...backend, enabled: !backend.enabled } }),
                  backend.enabled ? '已停用后端。' : '已启用后端。')}>{backend.enabled ? '停用' : '启用'}</button>
            </RecordRow>;
          })}</div>
          <p className="muted">切换到其他已启用的后端后，可以停用或删除当前后端。</p>
        </section>
        <SettingsPanel registry={registry} health={health} save={saveSettings} notify={notify} ensureOutputDir={ensureOutputDir} />
      </div>}
    </div>
    {editorPresence.present && <Dialog drawer closing={editorPresence.closing} title={`${editorPresence.present.locked ? '编辑' : '新建'}${{
      style: '画风卡片', workflow: '模板工作流', engine: '底模引擎', backend: '执行后端',
    }[editorPresence.present.type]}`} onClose={() => { if (!busy) form.onCancel(); }}>
      {editorPresence.present.type === 'engine' ? <EngineEditor engine={editorPresence.present.value} locked={editorPresence.present.locked}
        form={{ ...form, busy: busy || editorPresence.closing }}
        save={(value) => { if (editor && !editorPresence.closing) void save({ ...editor, type: 'engine', value }); }} /> :
        <EditorForm {...form} busy={busy || editorPresence.closing} onSubmit={() => { if (editor && !editorPresence.closing) void save(editor); }}>
          {editorPresence.present.type === 'style' && <StyleFields value={editorPresence.present.value} locked={editorPresence.present.locked} registry={registry} queue={queue}
            change={(value) => { if (!editorPresence.closing) setEditor((cur) => cur?.type === 'style' ? { ...cur, value } : cur); }}
            pickCover={() => { if (!editorPresence.closing) setCoverPicker(true); }} />}
          {editorPresence.present.type === 'workflow' && <TemplateFields value={editorPresence.present.value} locked={editorPresence.present.locked} registry={registry}
            change={(value) => { if (!editorPresence.closing) setEditor((cur) => cur?.type === 'workflow' ? { ...cur, value } : cur); }} />}
          {editorPresence.present.type === 'backend' && <BackendFields value={editorPresence.present.value} locked={editorPresence.present.locked} active={activeId === editorPresence.present.value.id}
            change={(value) => { if (!editorPresence.closing) setEditor((cur) => cur?.type === 'backend' ? { ...cur, value } : cur); }} />}
        </EditorForm>}
    </Dialog>}
    {coverPickerPresence.present && <CoverPicker call={call} queue={queue} closing={coverPickerPresence.closing} close={() => setCoverPicker(false)}
      pick={(path) => {
        if (!coverPicker || coverPickerPresence.closing) return;
        setEditor((current) => current?.type === 'style' ? { ...current, value: { ...current.value, cover_image: path } } : current);
        setCoverPicker(false);
      }} />}
    {importerPresence.present && <ComfyImport call={call} registry={registry} existing={importerPresence.present.existing} closing={importerPresence.closing} onClose={() => setImporter(undefined)}
      onSave={async (value) => {
        if (!importer || importerPresence.closing) return;
        await persist(() => call('studio_import_comfy_api', value), '已保存 ComfyUI 工作流。');
        setImporter(undefined);
      }} />}
    {deletionPresence.present && <Dialog title="确认删除" closing={deletionPresence.closing} onClose={() => { if (!busy) setDeletion(undefined); }}>
      <p>删除「{deletionPresence.present.name}」？</p>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="button-row editor-actions">
        <button type="button" className="button" disabled={busy || deletionPresence.closing} onClick={() => { setDeletion(undefined); setError(''); }}>取消</button>
        <button type="button" className="button danger" disabled={busy || deletionPresence.closing} onClick={() => { if (deletion && !deletionPresence.closing) void remove(); }}>删除</button>
      </div>
    </Dialog>}
  </>;
}

function RecordRow({ name, subtitle, edit, remove, editLabel = '编辑', leading, disabled, children }: {
  name: string; subtitle: string; edit: () => void; remove?: () => void; editLabel?: string; leading?: ReactNode;
  disabled?: boolean; children?: ReactNode;
}) {
  return <div className="record">
    {leading}
    <div className="record-copy"><strong>{name}</strong><small>{subtitle}</small></div>
    <div className="record-actions">
      {children}
      <button className="button icon-button" disabled={disabled} title={editLabel} aria-label={`${editLabel} ${name}`} onClick={edit}><Pencil size={16} /></button>
      {remove && <button className="button icon-button" disabled={disabled} title="删除" aria-label={`删除 ${name}`} onClick={remove}><Trash2 size={16} /></button>}
    </div>
  </div>;
}

function PresetPacks({ call, registry, persist, openExternal }: {
  call: StudioClient; registry: StudioRegistry; persist: Persist; openExternal: (url: string) => Promise<void>;
}) {
  const [packs, setPacks] = useState<PresetPack[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void listPresetPacks(call, controller.signal).then(({ packs }) => {
      if (!controller.signal.aborted) setPacks(packs);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(errorText(failure));
    });
    return () => controller.abort();
  }, [call, registry, retry]);

  async function install(packId: string) {
    setBusy(true);
    setError('');
    setResult('');
    try {
      await persist(async () => {
        const { counts, installed, conflicts } = await installPresetPack(call, packId);
        const { added, skipped } = Object.values(counts).reduce((totals, count) => ({
          added: totals.added + count.added, skipped: totals.skipped + count.skipped,
        }), { added: 0, skipped: 0 });
        setResult(`新增 ${added} 项，跳过 ${skipped} 项。${installed ? '' : ' 部分记录与现有配置不兼容，未覆盖。'}`);
        if (conflicts.length) setError(conflicts.join(' '));
      }, '已提交预设包导入，现有配置未被覆盖。');
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return <section className="section fields">
    <SectionHeader title="内置预设包" />
    {error && <ErrorNotice>{error} <button className="button" onClick={() => { setError(''); setRetry(retry + 1); }}>重试加载</button></ErrorNotice>}
    {result && <p className="status" role="status">{result}</p>}
    {!packs && !error && <p className="status" role="status">正在加载预设包…</p>}
    {packs?.map((pack) => <article key={pack.id} className="fields">
      <SectionHeader title={pack.name}><button className="button primary" disabled={busy || pack.installed}
        onClick={() => void install(pack.id)}>{pack.installed ? '已安装' : busy ? '正在导入…' : '导入预设包'}</button></SectionHeader>
      <p>{pack.description}</p>
      <small>{pack.counts.engines} 个引擎 · {pack.counts.workflows} 套工作流 · {pack.counts.styles} 个画风</small>
      {pack.required_loras.length > 0 && <details>
        <summary>第三方 LoRA 清单（仅部分风格需要，不随包下载）</summary>
        <ul>{pack.required_loras.map(({ path, source_url }) => <li key={path}>
          <code>{path}</code>{source_url && <button type="button" className="button text-button"
            onClick={() => void openExternal(source_url)}>查看来源</button>}
        </li>)}</ul>
        <p>放到执行后端的 ComfyUI <code>models/loras</code> 下，保留清单中的相对路径。</p>
      </details>}
    </article>)}
  </section>;
}

const pathFields = [
  ['output_dir', '作品输出目录', 'output_dir_available'],
  ['local_loras_dir', '本地 LoRA 目录', 'local_loras_dir_available'],
  ['k2_plugin_dir', 'K2 插件目录', 'k2_plugin_dir_available'],
] as const;

function SettingsPanel({ registry, health, save, notify, ensureOutputDir }: {
  registry: StudioRegistry; health?: StudioHealth; save: (settings: Partial<Settings>) => Promise<boolean>;
  notify: (text: string, error?: boolean) => void;
  ensureOutputDir?: () => Promise<boolean>;
}) {
  const [saving, setSaving] = useState(false);
  const [creatingDir, setCreatingDir] = useState(false);
  async function apply(settings: Partial<Settings>) {
    setSaving(true);
    try { await save(settings); }
    finally { setSaving(false); }
  }
  async function createOutputDir() {
    if (!ensureOutputDir || creatingDir) return;
    setCreatingDir(true);
    try { await ensureOutputDir(); }
    finally { setCreatingDir(false); }
  }

  return <section className="section fields">
    <SectionHeader title="路径与默认值" />
    {pathFields.map(([key, label, available]) => <PathSetting key={key} label={label} value={registry.settings[key]}
      optional={key !== 'output_dir'} unavailable={health?.[available] === false}
      action={key === 'output_dir' && health?.output_dir_available === false && ensureOutputDir
        ? <button type="button" className="button" disabled={creatingDir} onClick={() => void createOutputDir()}>
          <FolderPlus size={14} aria-hidden="true" />{creatingDir ? '正在创建…' : '一键创建该目录'}</button>
        : undefined}
      save={async (value) => {
        if (!value && key === 'output_dir') { notify('作品输出目录不能为空。', true); return false; }
        return save({ [key]: value });
      }} />)}
    <Field as="div" label="当前后端"><StudioSelect value={registry.settings.active_backend_id} disabled={saving}
      options={registry.backends.filter(({ enabled }) => enabled).map(({ id, name }) => ({ value: id, label: name }))}
      onChange={(value) => void apply({ active_backend_id: value })} /></Field>
    <label className="check"><input type="checkbox" disabled={saving} checked={registry.settings.default_pre_gen_ask}
      onChange={(event) => void apply({ default_pre_gen_ask: event.target.checked })} />默认在生成前追问</label>
  </section>;
}

function PathSetting({ value, label, optional, unavailable, action, save }: {
  value: string; label: string; optional: boolean; unavailable: boolean; action?: ReactNode; save: (value: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  async function commit() {
    const next = draft?.trim();
    if (next === undefined || next === value || saving) return;
    setSaving(true);
    try { if (await save(next)) setDraft((current) => current?.trim() === next ? undefined : current); }
    finally { setSaving(false); }
  }
  return <Field label={<>{label}{unavailable && value && <span className="path-warning"> · 目录不可用</span>}</>}>
    <input maxLength={1024} value={draft ?? value} disabled={saving} aria-describedby="path-save-help"
      placeholder={optional ? '可选，留空跳过扫描' : undefined}
      onChange={(event) => setDraft(event.target.value)} onBlur={() => void commit()}
      onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
    {action && <div className="path-action">{action}</div>}
    {label === pathFields[0][1] && <small id="path-save-help">按 Enter 或离开输入框保存路径。</small>}
  </Field>;
}

function CoverPicker({ call, queue, close, pick, closing }: {
  call: StudioClient; queue: ThumbnailQueue; close: () => void; pick: (path: string) => void; closing?: boolean;
}) {
  const fetch = useCallback((page: number, signal: AbortSignal) => call('studio_list_gallery', { page, pageSize: 18 }, { signal }), [call]);
  const gallery = usePages<GalleryItem, GalleryPage>(fetch);
  const cardSpotlight = useCardPointerSpotlight();
  return <Dialog title="从最近作品选择封面" closing={closing} onClose={close}>
    {gallery.error && <ErrorNotice>{gallery.error}</ErrorNotice>}
    {gallery.loading && <p className="status" role="status">正在加载作品…</p>}
    {!gallery.loading && !gallery.items.length && !gallery.error && <Empty>作品目录暂无可选图片。</Empty>}
    <div className="card-grid gallery-grid" {...cardSpotlight}>{gallery.items.map((image) => <button className="card" key={image.path} onClick={() => pick(image.path)}>
      <Thumb queue={queue} path={image.path} version={image.mtimeMs} /><span className="card-copy"><strong>{image.filename}</strong></span>
    </button>)}</div>
    {gallery.hasMore && <button className="button load-more" disabled={gallery.loading} onClick={gallery.more}>加载更多</button>}
  </Dialog>;
}
