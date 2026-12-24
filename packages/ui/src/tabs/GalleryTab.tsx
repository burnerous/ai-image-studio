import { ArrowDown, ArrowUpRight, Copy, RefreshCw, RotateCcw, Save, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ManageSection } from '../components/Onboarding';
import { Dialog, Empty, ErrorNotice, Field, Thumb } from '../components/ui';
import { errorText } from '../lib/client';
import type { StudioClient } from '../lib/client';
import type { GalleryDetail, GalleryItem, GalleryPage, StudioRegistry } from '../lib/contracts';
import { labelField, recipeLoras, textField } from '../lib/recipes';
import { useAnimatedPresence, useCardPointerSpotlight } from '../lib/motion';
import type { ThumbnailQueue } from '../lib/thumbnails';
import { useDebounced, usePages } from '../lib/usePages';

export function GalleryTab({ registry, call, queue, copy, reuse, saveStyle, openOriginal, openManage }: {
  registry: StudioRegistry; call: StudioClient; queue: ThumbnailQueue; copy: (text: string) => Promise<void>;
  reuse: (detail: GalleryDetail, signal: AbortSignal) => Promise<void>;
  saveStyle: (detail: GalleryDetail) => void; openOriginal: (path: string) => Promise<void>;
  openManage?: (section: ManageSection) => void;
}) {
  const [query, setQuery] = useState('');
  const [character, setCharacter] = useState('');
  const [preset, setPreset] = useState('');
  const [selected, setSelected] = useState<GalleryItem>();
  const selectedPresence = useAnimatedPresence(selected);
  const cardSpotlight = useCardPointerSpotlight();
  const search = useDebounced(query.trim());
  const characterFilter = useDebounced(character.trim());
  const presetFilter = useDebounced(preset.trim());
  const outputDir = registry.settings.output_dir;
  const activeBackend = registry.backends.find(({ id }) => id === registry.settings.active_backend_id);
  const manual = activeBackend?.type === 'manual';
  const hasFilters = Boolean(search || characterFilter || presetFilter);
  const fetch = useCallback((page: number, signal: AbortSignal) => call('studio_list_gallery', {
    page, pageSize: 24, query: search || undefined, character: characterFilter || undefined, preset: presetFilter || undefined,
  }, { signal }), [call, search, characterFilter, presetFilter, outputDir]);
  const gallery = usePages<GalleryItem, GalleryPage>(fetch);
  const characterNames = new Set(gallery.items.flatMap(({ meta }) => [textField(meta?.char_zh), textField(meta?.char)]).filter(Boolean));
  const presets = new Set([
    ...registry.workflows.flatMap((workflow) => workflow.mode === 'template' ? [workflow.preset_key] : []),
    ...gallery.items.flatMap(({ meta }) => [textField(meta?.preset), textField(meta?.preset_title)]).filter(Boolean),
  ]);
  return <section className="section gallery-section">
    <div className="gallery-toolbar">
      <Field label="搜索作品"><input type="search" value={query} placeholder="文件名、场景、提示词"
        onChange={(event) => setQuery(event.target.value)} /></Field>
      <Field label="角色"><input type="search" value={character} list="gallery-characters" placeholder="全部角色"
        onChange={(event) => setCharacter(event.target.value)} />
        <datalist id="gallery-characters">{[...characterNames].map((name) => <option key={name} value={name} />)}</datalist>
      </Field>
      <Field label="预设"><input type="search" value={preset} list="gallery-presets" placeholder="全部预设"
        onChange={(event) => setPreset(event.target.value)} />
        <datalist id="gallery-presets">{[...presets].map((name) => <option key={name} value={name} />)}</datalist>
      </Field>
      <button className="button" onClick={() => { queue.retryMissing(); gallery.refresh(); }} disabled={gallery.loading}>
        <RefreshCw size={16} />刷新</button>
    </div>
    {gallery.page && <p className="muted gallery-count">{gallery.page.total} 张作品</p>}
    {gallery.error && <ErrorNotice>{gallery.error}</ErrorNotice>}
    {gallery.items.length > 0 && <div className="card-grid gallery-grid" {...cardSpotlight}>
      {gallery.items.map((image) => <button className="card gallery-card" key={image.path} onClick={() => setSelected(image)}>
        <Thumb queue={queue} path={image.path} version={image.mtimeMs} />
        <span className="card-copy">
          <strong>{textField(image.meta?.intent_zh) || image.filename}</strong>
          <small>{[textField(image.meta?.char_zh) || textField(image.meta?.char),
            textField(image.meta?.preset_title) || textField(image.meta?.preset), labelField(image.meta?.aspect)].filter(Boolean).join(' · ') || image.filename}</small>
        </span>
      </button>)}
    </div>}
    {gallery.loading && <p className="status muted" role="status">正在加载作品…</p>}
    {!gallery.loading && !gallery.error && !gallery.items.length && <GalleryEmptyState
      hasFilters={hasFilters} manual={manual} outputDir={outputDir} openManage={openManage} />}
    {gallery.hasMore && <button className="button load-more" disabled={gallery.loading} onClick={gallery.more}><ArrowDown size={15} />加载更多</button>}
    {selectedPresence.present && <GalleryDrawer key={selectedPresence.present.path} image={selectedPresence.present}
      closing={selectedPresence.closing} call={call} queue={queue} close={() => setSelected(undefined)}
      copy={copy} reuse={reuse} saveStyle={saveStyle} openOriginal={openOriginal} />}
  </section>;
}

export function GalleryEmptyState({ hasFilters, manual, outputDir, openManage }: {
  hasFilters: boolean; manual: boolean; outputDir: string; openManage?: (section: ManageSection) => void;
}) {
  return <Empty>
    {hasFilters ? '没有匹配当前筛选条件的作品。'
      : manual ? <>当前处于「提示词与配方模式」，不会在本机生成图片。连接本地 ComfyUI 或 Google Colab 生图后，成品与配方会自动出现在这里。
        {openManage && <> <button type="button" className="button text-button" onClick={() => openManage('backends')}>去配置出图后端</button></>}
      </>
        : `输出目录（${outputDir}）暂时还没有作品。完成一次生图后点击右上角「刷新」即可查看并一键复用配方。`}
  </Empty>;
}

function GalleryDrawer({ image, call, queue, close, copy, reuse, saveStyle, openOriginal, closing }: {
  image: GalleryItem; call: StudioClient; queue: ThumbnailQueue; close: () => void; copy: (text: string) => Promise<void>;
  reuse: (detail: GalleryDetail, signal: AbortSignal) => Promise<void>;
  saveStyle: (detail: GalleryDetail) => void; openOriginal: (path: string) => Promise<void>; closing?: boolean;
}) {
  const [detail, setDetail] = useState<GalleryDetail>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const reuseRequest = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => reuseRequest.current?.abort(), []);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');
  const openErrorPresence = useAnimatedPresence(openError || null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void call('studio_get_gallery_meta', { path: image.path }, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setDetail(data); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setError(errorText(error)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [call, image.path, revision]);

  const fullMeta = detail?.meta;
  const meta = fullMeta ?? image.meta;
  const loras = recipeLoras(fullMeta ?? null);
  const intent = textField(meta?.intent_zh);
  const prompt = typeof fullMeta?.full_prompt === 'string' ? fullMeta.full_prompt : '';
  const width = labelField(meta?.output_width ?? fullMeta?.width ?? fullMeta?.base_width);
  const height = labelField(meta?.output_height ?? fullMeta?.height ?? fullMeta?.base_height);
  const elapsed = labelField(fullMeta?.elapsed_seconds);
  const stats = [
    ['分辨率', width && height ? `${width} × ${height}` : ''],
    ['耗时', elapsed ? `${elapsed} 秒` : ''],
    ['预设', labelField(meta?.preset_title ?? meta?.preset)],
    ['画幅', labelField(meta?.aspect)],
    ['Seed', labelField(fullMeta?.seed)],
    ['Seed 2', labelField(fullMeta?.seed2)],
  ].filter(([, value]) => value);

  async function useRecipe() {
    if (!detail || reuseRequest.current) return;
    const request = new AbortController();
    reuseRequest.current = request;
    setBusy(true);
    try { await reuse(detail, request.signal); }
    finally {
      if (!request.signal.aborted) {
        reuseRequest.current = null;
        setBusy(false);
      }
    }
  }

  function closeDrawer() {
    reuseRequest.current?.abort();
    close();
  }

  async function showOriginal() {
    setOpening(true);
    setOpenError('');
    try { await openOriginal(image.path); }
    catch (error) { setOpenError(errorText(error)); }
    finally { setOpening(false); }
  }

  return <Dialog title="作品详情" onClose={closeDrawer} drawer closing={closing}>
    <div className="detail-media"><Thumb queue={queue} path={image.path} width={640} version={detail?.mtimeMs ?? image.mtimeMs} fit="contain" /></div>
    <div className="detail-heading"><h3>{intent || image.filename}</h3>{intent && <small>{image.filename}</small>}</div>
    {loading && <p className="muted status" role="status">正在读取作品配方…</p>}
    {error && <ErrorNotice>{error} <button className="button text-button" onClick={() => setRevision((value) => value + 1)}>重试</button></ErrorNotice>}
    {detail && !detail.meta && <p className="notice">此作品没有可读取的配方，可用作新画风的封面。</p>}
    {stats.length > 0 && <dl className="stats">{stats.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
    {loras.length > 0 && <div className="detail-stack"><h4>LoRA 栈</h4><ul className="pills">
      {loras.map(({ name, strength_model, strength_clip }, index) => <li className="badge" title={name} key={`${name}-${index}`}>
        {name} · {strength_model}/{strength_clip}</li>)}
    </ul></div>}
    {prompt && <section className="detail-prompt">
      <div className="section-head"><h4>完整英文提示词</h4><button className="button" onClick={() => void copy(prompt)}><Copy size={15} />复制</button></div>
      <pre>{prompt}</pre>
    </section>}
    <div className="detail-actions">
      <button className="button primary" disabled={!detail?.meta || busy || closing} onClick={() => { if (!closing) void useRecipe(); }}>
        <RotateCcw size={16} />复用同款配方到下单台</button>
      <button className="button" disabled={!detail || busy || closing} onClick={() => { if (detail && !closing) saveStyle(detail); }}><Save size={16} />一键存为新画风卡片</button>
      <button className="button" disabled={opening || closing} onClick={() => { if (!closing) void showOriginal(); }}>
        <ArrowUpRight size={17} />在侧边栏打开原图</button>
    </div>
    {openErrorPresence.present && <div className="toast error" data-closing={openErrorPresence.closing ? 'true' : undefined}><span role="alert">{openErrorPresence.present}</span>
      <button className="button icon-button" aria-label="关闭通知" onClick={() => setOpenError('')}><X size={16} /></button>
    </div>}
  </Dialog>;
}
