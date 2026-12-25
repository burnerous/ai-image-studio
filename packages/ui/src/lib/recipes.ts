import { objectOf } from './client';
import type { CharacterEntry, GalleryDetail, Lora, StudioRegistry, Style } from './contracts';
import { CHARACTER_STRENGTH, defaultAspect, initialOrder, isStyleCompatible, parseOrderSeed, resolveAspect } from './order';
import type { OrderDraft } from './order';

export type RestoredStyleStatus = 'restored' | 'none' | 'missing' | 'incompatible' | 'workflow_missing';

export const textField = (value: unknown) => typeof value === 'string' ? value.trim() : '';
export const labelField = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? String(value) : textField(value);

const normalize = (value: string) => value.replaceAll('\\', '/').toLowerCase();
const basename = (value: string) => normalize(value).split('/').at(-1) ?? '';

export function recipeLoras(meta: GalleryDetail['meta']): Lora[] {
  const list = meta?.loras ?? meta?.lora_stack;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item: unknown) => {
    const lora = objectOf(item);
    const name = textField(lora?.name ?? lora?.lora_rel);
    if (!name) return [];
    const model = lora?.strength_model ?? lora?.strength;
    const clip = lora?.strength_clip ?? lora?.strength;
    const strength_model = typeof model === 'number' && Number.isFinite(model) ? model : CHARACTER_STRENGTH;
    const strength_clip = typeof clip === 'number' && Number.isFinite(clip) ? clip : strength_model;
    return [{ name, strength_model, strength_clip }];
  });
}

export function uniqueStyleId(registry: StudioRegistry) {
  const existing = new Set(registry.styles.map(({ id }) => id));
  let suffix = 1;
  while (existing.has(`style_${suffix}`)) suffix++;
  return `style_${suffix}`;
}

function bindings(meta: GalleryDetail['meta'], registry: StudioRegistry) {
  const id = textField(meta?.workflow_id);
  const preset = normalize(textField(meta?.preset));
  const title = normalize(textField(meta?.preset_title));
  const engineId = textField(meta?.engine_id);
  const styleId = textField(meta?.style_id);
  const style = registry.styles.find(({ id }) => id === styleId);
  const eligible = registry.workflows.filter((workflow) => !engineId || workflow.engine_id === engineId);
  const workflow = id
    ? eligible.find((item) => item.id === id)
    : eligible.find((item) => preset && (
        normalize(item.id) === preset || (item.mode === 'template' && normalize(item.preset_key) === preset)
      ))
      ?? eligible.find((item) => title && normalize(item.name) === title)
      ?? (preset || title ? undefined : eligible.find(({ id }) => id === style?.workflow_id) ?? eligible[0]);
  const workflowMissing = Boolean((id || preset || title) && !workflow);
  const engine = registry.engines.find((item) => item.id === (workflow?.engine_id ?? engineId)) ?? registry.engines[0];
  const compatibleStyle = style && isStyleCompatible(style, engine?.id, workflow?.id) ? style : undefined;
  const styleStatus: RestoredStyleStatus = !styleId
    ? 'none'
    : !style ? 'missing'
    : workflowMissing ? 'workflow_missing'
    : compatibleStyle ? 'restored' : 'incompatible';
  const recordedAspect = textField(meta?.aspect);
  const aspect = /^[1-9]\d*:[1-9]\d*$/.test(recordedAspect) ? recordedAspect : compatibleStyle?.default_aspect;
  return {
    workflowId: workflow?.id ?? '',
    engineId: engine?.id ?? '',
    styleId: compatibleStyle?.id ?? null,
    styleStatus,
    styleMissing: styleStatus !== 'none' && styleStatus !== 'restored',
    aspect: aspect ?? defaultAspect(workflow, engine?.aspect_resolutions),
    orderAspect: resolveAspect(aspect ?? '', workflow, engine?.aspect_resolutions),
    workflowMissing,
    enableTrigger: typeof meta?.trigger_prefix === 'string'
      ? Boolean(textField(meta.trigger_prefix)) : Boolean(workflow?.mode === 'template' && workflow.enable_trigger),
  };
}

function characterForPath(value: string, library: CharacterEntry[]): CharacterEntry | undefined {
  const path = normalize(value);
  if (!path) return undefined;
  const matches = library.filter(({ lora_rel }) => {
    const rel = normalize(lora_rel);
    return path === rel || (path.includes('/') ? path.endsWith('/' + rel) || rel.endsWith('/' + path) : basename(rel) === path);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function characterForName(value: string, library: CharacterEntry[]): CharacterEntry | undefined {
  if (!value) return undefined;
  const matches = library.filter(({ name }) => normalize(name) === normalize(value));
  return matches.length === 1 ? matches[0] : undefined;
}

function splitCharacterNames(value: unknown) {
  return textField(value).split(/\s*(?:[,，、+;；]| & )\s*/).filter(Boolean);
}

function extractSafeSeed(value: unknown): { seed: string; unsafe: boolean } {
  if (value === undefined || value === null || value === '') return { seed: '', unsafe: false };
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= 0) return { seed: String(value), unsafe: false };
    return { seed: '', unsafe: true };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return { seed: '', unsafe: false };
    const parsed = parseOrderSeed(trimmed);
    return parsed.ok && parsed.value !== null ? { seed: String(parsed.value), unsafe: false } : { seed: '', unsafe: true };
  }
  return { seed: '', unsafe: true };
}

export function galleryToOrder(image: GalleryDetail, registry: StudioRegistry, library: CharacterEntry[]) {
  const meta = image.meta;
  const binding = bindings(meta, registry);
  const selected = new Map<string, OrderDraft['characters'][number]>();
  let unresolved = false;
  function add({ name, lora_rel }: CharacterEntry, weight?: unknown) {
    if (selected.has(lora_rel)) return;
    const strength = typeof weight === 'number' && Number.isFinite(weight) ? weight : CHARACTER_STRENGTH;
    selected.set(lora_rel, { name, lora_rel, strength: Math.min(1.5, Math.max(0.1, strength)) });
  }

  if (Array.isArray(meta?.characters)) {
    for (const entry of meta.characters.map(objectOf)) {
      const path = textField(entry?.lora_rel);
      const match = path ? characterForPath(path, library) : characterForName(textField(entry?.name), library);
      if (match) add(match, entry?.strength);
      else unresolved = true;
    }
  } else {
    for (const lora of recipeLoras(meta)) {
      const match = characterForPath(lora.name, library);
      if (match) add(match, lora.strength_model);
      else if (/(^|\/)角色lora\//.test(normalize(lora.name))) unresolved = true;
    }
    // Legacy sidecars can supply the same characters in two languages.
    const localized = splitCharacterNames(meta?.char_zh);
    const names = splitCharacterNames(meta?.char);
    for (let i = 0; i < Math.max(localized.length, names.length); i++) {
      const match = characterForName(localized[i] ?? '', library) ?? characterForName(names[i] ?? '', library);
      if (match) add(match);
      else unresolved = true;
    }
  }

  const { seed, unsafe: seedUnsafe } = extractSafeSeed(meta?.seed);
  const negativePrompt = textField(meta?.negative_prompt ?? meta?.neg_prompt);
  const draft: OrderDraft = {
    ...initialOrder(registry), engineId: binding.engineId, workflowId: binding.workflowId, styleId: binding.styleId, aspect: binding.orderAspect,
    characters: [...selected.values()].slice(0, 2),
    idea: textField(meta?.intent_zh) || textField(meta?.full_prompt),
    seed,
    negativePrompt,
  };
  return {
    draft, workflowMissing: binding.workflowMissing,
    styleMissing: binding.styleMissing,
    styleStatus: binding.styleStatus,
    charactersPartial: unresolved || selected.size > 2,
    seedRestored: Boolean(seed),
    seedUnsafe,
  };
}

export function reuseNotice(
  recipe: Pick<ReturnType<typeof galleryToOrder>, 'workflowMissing' | 'styleStatus' | 'charactersPartial'> & {
    seedRestored?: boolean;
    seedUnsafe?: boolean;
  },
  scanFailed = false,
): { message: string; isWarning: boolean } {
  const warnings = [
    recipe.styleStatus === 'workflow_missing'
      ? '历史工作流未注册，无法恢复历史画风。请选择工作流和画风。'
      : recipe.workflowMissing ? '历史工作流未注册，请选择工作流。' : '',
    recipe.styleStatus === 'missing'
      ? '历史画风已删除或未注册，请在下单台重新选择画风。'
      : recipe.styleStatus === 'incompatible'
        ? '历史画风与当前工作流不兼容，请在下单台重新选择画风。'
        : '',
    scanFailed ? '读取角色库失败，请检查角色选择。' : recipe.charactersPartial ? '部分角色未匹配，请在下单台补选。' : '',
    recipe.seedUnsafe ? '原图 Seed 超出安全整数范围，已重置为随机。' : '',
  ].filter(Boolean);
  const fallback = recipe.seedRestored
    ? '已载入作品配方（含原图 Seed，可在高级参数中清除以恢复随机）。'
    : '已载入作品配方。';
  return { message: warnings.join(' ') || fallback, isWarning: warnings.length > 0 };
}

export function galleryToStyle(image: GalleryDetail, registry: StudioRegistry): Style {
  const meta = image.meta;
  const binding = bindings(meta, registry);
  return {
    id: uniqueStyleId(registry), name: (textField(meta?.preset_title) || image.filename.replace(/\.[^.]+$/, '')).slice(0, 256).toWellFormed(),
    engine_id: binding.engineId, workflow_id: binding.workflowId,
    default_aspect: binding.aspect, enable_trigger: binding.enableTrigger, tags: [],
    cover_image: image.path,
    override_loras: meta ? recipeLoras(meta) : null,
    prompt_guide: textField(meta?.full_prompt).slice(0, 16_000).toWellFormed(),
  };
}
