import { parseHttpUrl } from '../httpUrl.js';
import { parseUtf8Json } from '../json.js';
import { comfyEndpointUrl, readBoundedText } from '../probe.js';

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;
const CATALOG_TIMEOUT_MS = 15_000;
const MAX_NODE_BYTES = 2 * 1024 * 1024;
const MAX_CATALOG_BYTES = 32 * 1024 * 1024;
const MAX_CLASS_TYPES = 48;
const FETCH_CONCURRENCY = 6;
const MAX_COMBO_OPTIONS = 2_000;
const MAX_DEFS_RESPONSE_BYTES = 768 * 1024;
const MAX_SEARCH_LIMIT = 80;
const MAX_SEARCH_CATEGORIES = 30;
const MAX_SEARCH_RESPONSE_BYTES = 512 * 1024;
const MAX_CATALOG_STR_LEN = 160;
const MAX_OUTPUT_STR_LEN = 80;

export interface NodeCatalogEntry {
  class_type: string;
  display_name: string;
  category: string;
  outputs: { name: string; type: string }[];
}

export interface NodeSearchResponse {
  offline: boolean;
  reason?: string;
  total: number;
  categories: string[];
  items: NodeCatalogEntry[];
}

const link = (name: string, dataType: string, required = true): NormalizedInputSpec => ({
  name, kind: 'LINK', required, dataType,
});
const combo = (name: string, options: string[], defaultValue?: string, required = true): NormalizedInputSpec => ({
  name, kind: 'COMBO', required, dataType: 'COMBO', options, ...(defaultValue !== undefined ? { defaultValue } : {}),
});
const intSpec = (name: string, defaultValue: number, min: number, max: number, step = 1): NormalizedInputSpec => ({
  name, kind: 'INT', required: true, dataType: 'INT', defaultValue, min, max, step,
});
const floatSpec = (name: string, defaultValue: number, min: number, max: number, step = 0.05): NormalizedInputSpec => ({
  name, kind: 'FLOAT', required: true, dataType: 'FLOAT', defaultValue, min, max, step,
});
const strSpec = (name: string, defaultValue = '', multiline = false): NormalizedInputSpec => ({
  name, kind: 'STRING', required: true, dataType: 'STRING', defaultValue, multiline,
});
const SAMPLERS = ['euler', 'euler_ancestral', 'heun', 'dpmpp_2m', 'dpmpp_2m_sde', 'dpmpp_sde', 'ddim', 'uni_pc'];
const SCHEDULERS = ['simple', 'normal', 'karras', 'exponential', 'sgm_uniform', 'beta', 'ddim_uniform'];
const UPSCALE_METHODS = ['bicubic', 'bilinear', 'nearest-exact', 'area', 'bislerp'];

export const BUILTIN_CORE_NODE_DEFS: Readonly<Record<string, NormalizedNodeDef>> = {
  UNETLoader: {
    class_type: 'UNETLoader', display_name: '底模加载器 (UNET)', category: 'loaders',
    inputs: { unet_name: combo('unet_name', []), weight_dtype: combo('weight_dtype', ['default', 'fp8_e4m3fn', 'fp8_e4m3fn_fast', 'fp8_e5m2'], 'default') },
    outputs: [{ name: 'MODEL', type: 'MODEL' }],
  },
  CheckpointLoaderSimple: {
    class_type: 'CheckpointLoaderSimple', display_name: 'Checkpoint 加载器', category: 'loaders',
    inputs: { ckpt_name: combo('ckpt_name', []) },
    outputs: [{ name: 'MODEL', type: 'MODEL' }, { name: 'CLIP', type: 'CLIP' }, { name: 'VAE', type: 'VAE' }],
  },
  CLIPLoader: {
    class_type: 'CLIPLoader', display_name: 'CLIP 文本编码器加载', category: 'loaders',
    inputs: { clip_name: combo('clip_name', []), type: combo('type', ['stable_diffusion', 'sdxl', 'flux', 'krea2', 'qwen_image'], 'krea2'), device: combo('device', ['default', 'cpu'], 'default') },
    outputs: [{ name: 'CLIP', type: 'CLIP' }],
  },
  VAELoader: {
    class_type: 'VAELoader', display_name: 'VAE 加载器', category: 'loaders',
    inputs: { vae_name: combo('vae_name', []) },
    outputs: [{ name: 'VAE', type: 'VAE' }],
  },
  LoraLoader: {
    class_type: 'LoraLoader', display_name: 'LoRA 加载器', category: 'loaders',
    inputs: { model: link('model', 'MODEL'), clip: link('clip', 'CLIP'), lora_name: combo('lora_name', []), strength_model: floatSpec('strength_model', 0.8, -4, 4), strength_clip: floatSpec('strength_clip', 0.8, -4, 4) },
    outputs: [{ name: 'MODEL', type: 'MODEL' }, { name: 'CLIP', type: 'CLIP' }],
  },
  LoraLoaderModelOnly: {
    class_type: 'LoraLoaderModelOnly', display_name: 'LoRA 加载器（仅模型）', category: 'loaders',
    inputs: { model: link('model', 'MODEL'), lora_name: combo('lora_name', []), strength_model: floatSpec('strength_model', 0.8, -4, 4) },
    outputs: [{ name: 'MODEL', type: 'MODEL' }],
  },
  CLIPTextEncode: {
    class_type: 'CLIPTextEncode', display_name: 'CLIP 文本编码', category: 'conditioning',
    inputs: { text: strSpec('text', '', true), clip: link('clip', 'CLIP') },
    outputs: [{ name: 'CONDITIONING', type: 'CONDITIONING' }],
  },
  ConditioningZeroOut: {
    class_type: 'ConditioningZeroOut', display_name: '条件归零 (ZeroOut)', category: 'conditioning',
    inputs: { conditioning: link('conditioning', 'CONDITIONING') },
    outputs: [{ name: 'CONDITIONING', type: 'CONDITIONING' }],
  },
  EmptyLatentImage: {
    class_type: 'EmptyLatentImage', display_name: '空潜空间图像', category: 'latent',
    inputs: { width: intSpec('width', 1024, 64, 8192, 8), height: intSpec('height', 1024, 64, 8192, 8), batch_size: intSpec('batch_size', 1, 1, 16) },
    outputs: [{ name: 'LATENT', type: 'LATENT' }],
  },
  KSampler: {
    class_type: 'KSampler', display_name: 'K 采样器', category: 'sampling',
    inputs: {
      model: link('model', 'MODEL'), positive: link('positive', 'CONDITIONING'), negative: link('negative', 'CONDITIONING'), latent_image: link('latent_image', 'LATENT'),
      seed: intSpec('seed', 42, 0, Number.MAX_SAFE_INTEGER), steps: intSpec('steps', 8, 1, 200), cfg: floatSpec('cfg', 1, 0, 30, 0.1),
      sampler_name: combo('sampler_name', SAMPLERS, 'euler'), scheduler: combo('scheduler', SCHEDULERS, 'simple'), denoise: floatSpec('denoise', 1, 0, 1),
    },
    outputs: [{ name: 'LATENT', type: 'LATENT' }],
  },
  KSamplerAdvanced: {
    class_type: 'KSamplerAdvanced', display_name: 'K 采样器（高级）', category: 'sampling',
    inputs: {
      model: link('model', 'MODEL'), positive: link('positive', 'CONDITIONING'), negative: link('negative', 'CONDITIONING'), latent_image: link('latent_image', 'LATENT'),
      add_noise: combo('add_noise', ['enable', 'disable'], 'enable'), noise_seed: intSpec('noise_seed', 42, 0, Number.MAX_SAFE_INTEGER),
      steps: intSpec('steps', 10, 1, 200), cfg: floatSpec('cfg', 1, 0, 30, 0.1), sampler_name: combo('sampler_name', SAMPLERS, 'euler'),
      scheduler: combo('scheduler', SCHEDULERS, 'simple'), start_at_step: intSpec('start_at_step', 7, 0, 200), end_at_step: intSpec('end_at_step', 10000, 0, 10000),
      return_with_leftover_noise: combo('return_with_leftover_noise', ['disable', 'enable'], 'disable'),
    },
    outputs: [{ name: 'LATENT', type: 'LATENT' }],
  },
  LatentUpscaleBy: {
    class_type: 'LatentUpscaleBy', display_name: '潜空间按倍率放大', category: 'latent/transform',
    inputs: { samples: link('samples', 'LATENT'), upscale_method: combo('upscale_method', UPSCALE_METHODS, 'bicubic'), scale_by: floatSpec('scale_by', 1.4, 0.1, 8, 0.05) },
    outputs: [{ name: 'LATENT', type: 'LATENT' }],
  },
  LatentUpscale: {
    class_type: 'LatentUpscale', display_name: '潜空间缩放', category: 'latent/transform',
    inputs: { samples: link('samples', 'LATENT'), upscale_method: combo('upscale_method', UPSCALE_METHODS, 'bicubic'), width: intSpec('width', 1024, 64, 8192, 8), height: intSpec('height', 1024, 64, 8192, 8), crop: combo('crop', ['disabled', 'center'], 'disabled') },
    outputs: [{ name: 'LATENT', type: 'LATENT' }],
  },
  VAEDecode: {
    class_type: 'VAEDecode', display_name: 'VAE 解码', category: 'latent',
    inputs: { samples: link('samples', 'LATENT'), vae: link('vae', 'VAE') },
    outputs: [{ name: 'IMAGE', type: 'IMAGE' }],
  },
  VAEDecodeTiled: {
    class_type: 'VAEDecodeTiled', display_name: 'VAE 分块解码', category: 'latent',
    inputs: { samples: link('samples', 'LATENT'), vae: link('vae', 'VAE'), tile_size: intSpec('tile_size', 512, 64, 4096, 64), overlap: intSpec('overlap', 64, 0, 1024, 16), temporal_size: intSpec('temporal_size', 64, 8, 4096, 8), temporal_overlap: intSpec('temporal_overlap', 8, 4, 256, 4) },
    outputs: [{ name: 'IMAGE', type: 'IMAGE' }],
  },
  VAEEncode: {
    class_type: 'VAEEncode', display_name: 'VAE 编码', category: 'latent',
    inputs: { pixels: link('pixels', 'IMAGE'), vae: link('vae', 'VAE') },
    outputs: [{ name: 'LATENT', type: 'LATENT' }],
  },
  LoadImage: {
    class_type: 'LoadImage', display_name: '加载图像', category: 'image',
    inputs: { image: strSpec('image', '') },
    outputs: [{ name: 'IMAGE', type: 'IMAGE' }, { name: 'MASK', type: 'MASK' }],
  },
  SaveImage: {
    class_type: 'SaveImage', display_name: '保存图像', category: 'image',
    inputs: { images: link('images', 'IMAGE'), filename_prefix: strSpec('filename_prefix', 'studio_canvas') },
    outputs: [],
  },
  PreviewImage: {
    class_type: 'PreviewImage', display_name: '预览图像', category: 'image',
    inputs: { images: link('images', 'IMAGE') },
    outputs: [],
  },
  ControlNetLoader: {
    class_type: 'ControlNetLoader', display_name: 'ControlNet 加载器', category: 'loaders',
    inputs: { control_net_name: combo('control_net_name', []) },
    outputs: [{ name: 'CONTROL_NET', type: 'CONTROL_NET' }],
  },
  ControlNetApplyAdvanced: {
    class_type: 'ControlNetApplyAdvanced', display_name: '应用 ControlNet（高级）', category: 'conditioning/controlnet',
    inputs: {
      positive: link('positive', 'CONDITIONING'), negative: link('negative', 'CONDITIONING'), control_net: link('control_net', 'CONTROL_NET'),
      image: link('image', 'IMAGE'), strength: floatSpec('strength', 0.8, 0, 10), start_percent: floatSpec('start_percent', 0, 0, 1, 0.01), end_percent: floatSpec('end_percent', 1, 0, 1, 0.01),
      vae: link('vae', 'VAE', false),
    },
    outputs: [{ name: 'positive', type: 'CONDITIONING' }, { name: 'negative', type: 'CONDITIONING' }],
  },
  UpscaleModelLoader: {
    class_type: 'UpscaleModelLoader', display_name: '超分模型加载器', category: 'loaders',
    inputs: { model_name: combo('model_name', []) },
    outputs: [{ name: 'UPSCALE_MODEL', type: 'UPSCALE_MODEL' }],
  },
  ImageUpscaleWithModel: {
    class_type: 'ImageUpscaleWithModel', display_name: '使用模型超分放大', category: 'image/upscaling',
    inputs: { upscale_model: link('upscale_model', 'UPSCALE_MODEL'), image: link('image', 'IMAGE') },
    outputs: [{ name: 'IMAGE', type: 'IMAGE' }],
  },
  ImageScale: {
    class_type: 'ImageScale', display_name: '图像缩放', category: 'image/upscaling',
    inputs: { image: link('image', 'IMAGE'), upscale_method: combo('upscale_method', UPSCALE_METHODS, 'bicubic'), width: intSpec('width', 1024, 1, 8192), height: intSpec('height', 1024, 1, 8192), crop: combo('crop', ['disabled', 'center'], 'disabled') },
    outputs: [{ name: 'IMAGE', type: 'IMAGE' }],
  },
  ImageScaleBy: {
    class_type: 'ImageScaleBy', display_name: '图像按倍率缩放', category: 'image/upscaling',
    inputs: { image: link('image', 'IMAGE'), upscale_method: combo('upscale_method', UPSCALE_METHODS, 'bicubic'), scale_by: floatSpec('scale_by', 2, 0.05, 8, 0.05) },
    outputs: [{ name: 'IMAGE', type: 'IMAGE' }],
  },
};

function toCatalogEntry(def: NormalizedNodeDef): NodeCatalogEntry {
  return {
    class_type: def.class_type.slice(0, MAX_CATALOG_STR_LEN),
    display_name: def.display_name.slice(0, MAX_CATALOG_STR_LEN),
    category: (def.category ?? '未分类').slice(0, MAX_CATALOG_STR_LEN),
    outputs: def.outputs.slice(0, 12).map((out) => ({
      name: out.name.slice(0, MAX_OUTPUT_STR_LEN),
      type: out.type.slice(0, MAX_OUTPUT_STR_LEN),
    })),
  };
}

function builtinCatalogEntries(): NodeCatalogEntry[] {
  return Object.values(BUILTIN_CORE_NODE_DEFS).map(toCatalogEntry);
}

function filterCatalog(
  entries: readonly NodeCatalogEntry[],
  options: { query?: string; category?: string; limit?: number },
): Pick<NodeSearchResponse, 'total' | 'categories' | 'items'> {
  const categoryCounts = new Map<string, number>();
  for (const entry of entries) {
    const top = entry.category.split('/')[0] || '未分类';
    categoryCounts.set(top, (categoryCounts.get(top) ?? 0) + 1);
  }
  const categories = [...categoryCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_SEARCH_CATEGORIES)
    .map(([name]) => name);

  const catFilter = (options.category ?? '').trim().toLowerCase();
  const queryFilter = (options.query ?? '').trim().toLowerCase();
  const matched = entries.filter((entry) => {
    if (catFilter && !entry.category.toLowerCase().startsWith(catFilter)) return false;
    if (!queryFilter) return true;
    return entry.class_type.toLowerCase().includes(queryFilter)
      || entry.display_name.toLowerCase().includes(queryFilter)
      || entry.category.toLowerCase().includes(queryFilter);
  }).sort((a, b) => {
    if (queryFilter) {
      const aExact = a.class_type.toLowerCase() === queryFilter || a.display_name.toLowerCase() === queryFilter ? 0 : 1;
      const bExact = b.class_type.toLowerCase() === queryFilter || b.display_name.toLowerCase() === queryFilter ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
    }
    return a.display_name.localeCompare(b.display_name);
  });

  const limit = Math.min(Math.max(1, options.limit ?? 40), MAX_SEARCH_LIMIT);
  const items: NodeCatalogEntry[] = [];
  let bytes = 0;
  for (const entry of matched.slice(0, limit)) {
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (items.length > 0 && bytes + entryBytes > MAX_SEARCH_RESPONSE_BYTES) break;
    items.push(entry);
    bytes += entryBytes;
  }
  return { total: matched.length, categories, items };
}

export type NormalizedInputKind = 'INT' | 'FLOAT' | 'STRING' | 'BOOLEAN' | 'COMBO' | 'LINK' | 'UNKNOWN';

export interface NormalizedInputSpec {
  name: string;
  kind: NormalizedInputKind;
  required: boolean;
  dataType: string;
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
  multiline?: boolean;
  defaultValue?: string | number | boolean;
}

export interface NormalizedNodeDef {
  class_type: string;
  display_name: string;
  category?: string;
  inputs: Record<string, NormalizedInputSpec>;
  outputs: { name: string; type: string }[];
}

export interface NodeDefsResponse {
  offline: boolean;
  reason?: string;
  defs: Record<string, NormalizedNodeDef>;
  missing_class_types: string[];
  truncated_class_types?: string[];
  fetched_at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeInputSpec(name: string, rawSpec: unknown, required: boolean): NormalizedInputSpec {
  if (!Array.isArray(rawSpec) || rawSpec.length === 0) {
    return { name, kind: 'UNKNOWN', required, dataType: 'UNKNOWN' };
  }
  const head = rawSpec[0];
  const meta = isRecord(rawSpec[1]) ? rawSpec[1] : undefined;

  if (Array.isArray(head)) {
    const options = head.filter((item): item is string | number => typeof item === 'string' || typeof item === 'number')
      .map(String)
      .slice(0, MAX_COMBO_OPTIONS);
    return {
      name,
      kind: 'COMBO',
      required,
      dataType: 'COMBO',
      options,
      ...(typeof meta?.default === 'string' || typeof meta?.default === 'number' ? { defaultValue: String(meta.default) } : {}),
    };
  }

  if (head === 'COMBO') {
    const rawOptions = Array.isArray(meta?.options) ? meta.options : [];
    const options = rawOptions.filter((item): item is string | number => typeof item === 'string' || typeof item === 'number')
      .map(String)
      .slice(0, MAX_COMBO_OPTIONS);
    return {
      name,
      kind: 'COMBO',
      required,
      dataType: 'COMBO',
      options,
      ...(typeof meta?.default === 'string' || typeof meta?.default === 'number' ? { defaultValue: String(meta.default) } : {}),
    };
  }

  if (head === 'INT' || head === 'FLOAT') {
    return {
      name,
      kind: head,
      required,
      dataType: head,
      ...(typeof meta?.min === 'number' && Number.isFinite(meta.min) ? { min: meta.min } : {}),
      ...(typeof meta?.max === 'number' && Number.isFinite(meta.max) ? { max: meta.max } : {}),
      ...(typeof meta?.step === 'number' && Number.isFinite(meta.step) && meta.step > 0 ? { step: meta.step } : {}),
      ...(typeof meta?.default === 'number' && Number.isFinite(meta.default) ? { defaultValue: meta.default } : {}),
    };
  }

  if (head === 'STRING') {
    return {
      name,
      kind: 'STRING',
      required,
      dataType: 'STRING',
      ...(typeof meta?.multiline === 'boolean' ? { multiline: meta.multiline } : {}),
      ...(typeof meta?.default === 'string' ? { defaultValue: meta.default } : {}),
    };
  }

  if (head === 'BOOLEAN') {
    return {
      name,
      kind: 'BOOLEAN',
      required,
      dataType: 'BOOLEAN',
      ...(typeof meta?.default === 'boolean' ? { defaultValue: meta.default } : {}),
    };
  }

  if (typeof head === 'string' && head.trim()) {
    return { name, kind: 'LINK', required, dataType: head.trim().toUpperCase() };
  }

  return { name, kind: 'UNKNOWN', required, dataType: 'UNKNOWN' };
}

export function normalizeObjectInfoEntry(classType: string, raw: unknown): NormalizedNodeDef | null {
  if (!isRecord(raw)) return null;
  const inputSection = isRecord(raw.input) ? raw.input : undefined;
  const required = isRecord(inputSection?.required) ? inputSection.required : {};
  const optional = isRecord(inputSection?.optional) ? inputSection.optional : {};
  const inputs: Record<string, NormalizedInputSpec> = {};

  for (const [name, spec] of Object.entries(required)) {
    inputs[name] = normalizeInputSpec(name, spec, true);
  }
  for (const [name, spec] of Object.entries(optional)) {
    if (!Object.hasOwn(inputs, name)) inputs[name] = normalizeInputSpec(name, spec, false);
  }

  const rawOutputs = Array.isArray(raw.output) ? raw.output : [];
  const rawNames = Array.isArray(raw.output_name) ? raw.output_name : [];
  const outputs = rawOutputs.slice(0, 128).map((type, index) => {
    const outType = (typeof type === 'string' ? type.trim().toUpperCase() : 'UNKNOWN').slice(0, MAX_OUTPUT_STR_LEN);
    const outName = (typeof rawNames[index] === 'string' && rawNames[index].trim() ? rawNames[index].trim() : outType).slice(0, MAX_OUTPUT_STR_LEN);
    return { name: outName, type: outType };
  });

  return {
    class_type: classType,
    display_name: (typeof raw.display_name === 'string' && raw.display_name.trim() ? raw.display_name.trim() : classType).slice(0, MAX_CATALOG_STR_LEN),
    ...(typeof raw.category === 'string' && raw.category.trim() ? { category: raw.category.trim().slice(0, MAX_CATALOG_STR_LEN) } : {}),
    inputs,
    outputs,
  };
}

interface CacheEntry {
  def: NormalizedNodeDef | null;
  expiresAt: number;
}

async function runPool<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]);
    }
  }));
  return results;
}

export class ObjectInfoCache {
  private readonly cache = new Map<string, Map<string, CacheEntry>>();
  private readonly catalogCache = new Map<string, { entries: NodeCatalogEntry[]; expiresAt: number }>();
  private readonly fetchImpl: typeof fetch;
  private readonly ttlMs: number;

  constructor(fetchImpl: typeof fetch = fetch, ttlMs = DEFAULT_TTL_MS) {
    this.fetchImpl = fetchImpl;
    this.ttlMs = ttlMs;
  }

  private bucket(key: string): Map<string, CacheEntry> {
    let map = this.cache.get(key);
    if (!map) {
      map = new Map<string, CacheEntry>();
      this.cache.set(key, map);
    }
    return map;
  }

  async fetchDefs(params: {
    backendId: string;
    baseUrl: string;
    classTypes: readonly string[];
    refresh?: boolean;
  }): Promise<NodeDefsResponse> {
    const parsedUrl = parseHttpUrl(params.baseUrl);
    if (!parsedUrl || parsedUrl.hostname.toLowerCase().endsWith('.invalid')) {
      const fallbackDefs: Record<string, NormalizedNodeDef> = {};
      for (const classType of params.classTypes) {
        if (Object.hasOwn(BUILTIN_CORE_NODE_DEFS, classType)) fallbackDefs[classType] = BUILTIN_CORE_NODE_DEFS[classType];
      }
      return {
        offline: true,
        reason: '后端地址未配置或为占位域名，已进入离线参数模式。',
        defs: fallbackDefs,
        missing_class_types: [],
        fetched_at: new Date().toISOString(),
      };
    }

    const uniqueTypes = [...new Set(params.classTypes.map((name) => name.trim()).filter(Boolean))].slice(0, MAX_CLASS_TYPES);
    const cacheKey = `${params.backendId}::${parsedUrl.href}`;
    const store = this.bucket(cacheKey);
    const now = Date.now();
    const defs: Record<string, NormalizedNodeDef> = {};
    const missing: string[] = [];
    const toFetch: string[] = [];

    for (const classType of uniqueTypes) {
      const cached = store.get(classType);
      if (!params.refresh && cached && cached.expiresAt > now) {
        if (cached.def) defs[classType] = cached.def;
        else missing.push(classType);
      } else {
        toFetch.push(classType);
      }
    }

    let okCount = 0;
    let errorCount = 0;
    let lastError = '';

    const outcomes = await runPool(toFetch, FETCH_CONCURRENCY, async (classType) => {
      const target = comfyEndpointUrl(parsedUrl, `object_info/${encodeURIComponent(classType)}`);
      const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
      try {
        const response = await this.fetchImpl(target, { method: 'GET', redirect: 'manual', signal, credentials: 'omit' });
        if (response.status === 404) {
          void response.body?.cancel().catch(() => {});
          return { classType, state: 'missing' as const };
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          return { classType, state: 'error' as const, reason: `HTTP ${response.status}` };
        }
        const body = await readBoundedText(response, MAX_NODE_BYTES, signal);
        if ('tooLarge' in body) {
          return { classType, state: 'error' as const, reason: '节点定义超出体积上限' };
        }
        let parsed: unknown;
        try {
          parsed = parseUtf8Json(body.text);
        } catch {
          return { classType, state: 'error' as const, reason: 'JSON 格式无效' };
        }
        if (!isRecord(parsed) || !Object.hasOwn(parsed, classType)) {
          return { classType, state: 'missing' as const };
        }
        const normalized = normalizeObjectInfoEntry(classType, parsed[classType]);
        if (!normalized) return { classType, state: 'error' as const, reason: '节点 schema 无效' };
        return { classType, state: 'ok' as const, def: normalized };
      } catch (error) {
        const timedOut = signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
        return { classType, state: 'error' as const, reason: timedOut ? '请求超时' : '网络异常' };
      }
    });

    for (const outcome of outcomes) {
      if (outcome.state === 'ok') {
        okCount++;
        defs[outcome.classType] = outcome.def;
        store.set(outcome.classType, { def: outcome.def, expiresAt: now + this.ttlMs });
      } else if (outcome.state === 'missing') {
        okCount++;
        missing.push(outcome.classType);
        store.set(outcome.classType, { def: null, expiresAt: now + this.ttlMs });
      } else {
        errorCount++;
        lastError = outcome.reason;
      }
    }

    const boundedDefs: Record<string, NormalizedNodeDef> = {};
    const truncated: string[] = [];
    let totalBytes = 0;
    for (const [classType, def] of Object.entries(defs)) {
      const entryBytes = Buffer.byteLength(JSON.stringify({ [classType]: def }), 'utf8');
      if (totalBytes + entryBytes > MAX_DEFS_RESPONSE_BYTES) {
        truncated.push(classType);
        continue;
      }
      boundedDefs[classType] = def;
      totalBytes += entryBytes;
    }

    const offline = toFetch.length > 0 && okCount === 0 && errorCount > 0 && Object.keys(defs).length === 0;
    if (offline) {
      for (const classType of uniqueTypes) {
        if (!Object.hasOwn(boundedDefs, classType) && Object.hasOwn(BUILTIN_CORE_NODE_DEFS, classType)) {
          boundedDefs[classType] = BUILTIN_CORE_NODE_DEFS[classType];
        }
      }
    }
    return {
      offline,
      ...(offline ? { reason: `未能读取远端 /object_info（${lastError || '连接失败'}），已降级为离线模式。` } : {}),
      defs: boundedDefs,
      missing_class_types: missing,
      ...(truncated.length > 0 ? { truncated_class_types: truncated } : {}),
      fetched_at: new Date().toISOString(),
    };
  }

  async searchNodes(params: {
    backendId: string;
    baseUrl: string;
    query?: string;
    category?: string;
    limit?: number;
    refresh?: boolean;
  }): Promise<NodeSearchResponse> {
    const parsedUrl = parseHttpUrl(params.baseUrl);
    if (!parsedUrl || parsedUrl.hostname.toLowerCase().endsWith('.invalid')) {
      return {
        offline: true,
        reason: '当前处于离线模式，仅展示内置核心 ComfyUI 节点。',
        ...filterCatalog(builtinCatalogEntries(), params),
      };
    }

    const cacheKey = `${params.backendId}::${parsedUrl.href}`;
    const now = Date.now();
    const cached = this.catalogCache.get(cacheKey);
    if (!params.refresh && cached && cached.expiresAt > now) {
      return { offline: false, ...filterCatalog(cached.entries, params) };
    }

    const target = comfyEndpointUrl(parsedUrl, 'object_info');
    const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(target, { method: 'GET', redirect: 'manual', signal, credentials: 'omit' });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return {
          offline: true,
          reason: `读取远端节点目录失败（HTTP ${response.status}），已回落为内置核心节点库。`,
          ...filterCatalog(builtinCatalogEntries(), params),
        };
      }
      const body = await readBoundedText(response, MAX_CATALOG_BYTES, signal);
      if ('tooLarge' in body) {
        return {
          offline: true,
          reason: '远端 /object_info 超出 32 MiB 预算，已回落为内置核心节点库。',
          ...filterCatalog(builtinCatalogEntries(), params),
        };
      }
      const parsed = parseUtf8Json(body.text);
      if (!isRecord(parsed)) {
        return {
          offline: true,
          reason: '远端 /object_info 格式无效，已回落为内置核心节点库。',
          ...filterCatalog(builtinCatalogEntries(), params),
        };
      }
      const store = this.bucket(cacheKey);
      const entries: NodeCatalogEntry[] = [];
      for (const [classType, raw] of Object.entries(parsed)) {
        const normalized = normalizeObjectInfoEntry(classType, raw);
        if (!normalized) continue;
        store.set(classType, { def: normalized, expiresAt: now + this.ttlMs });
        entries.push(toCatalogEntry(normalized));
      }
      this.catalogCache.set(cacheKey, { entries, expiresAt: now + this.ttlMs });
      return { offline: false, ...filterCatalog(entries, params) };
    } catch (error) {
      const timedOut = signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
      return {
        offline: true,
        reason: `${timedOut ? '读取节点目录超时' : '无法连接远端节点目录'}，已回落为内置核心节点库。`,
        ...filterCatalog(builtinCatalogEntries(), params),
      };
    }
  }

  getCached(backendId: string, baseUrl: string): Record<string, NormalizedNodeDef> {
    const parsedUrl = parseHttpUrl(baseUrl);
    if (!parsedUrl) return {};
    const store = this.cache.get(`${backendId}::${parsedUrl.href}`);
    if (!store) return {};
    const now = Date.now();
    const defs: Record<string, NormalizedNodeDef> = {};
    for (const [classType, entry] of store) {
      if (entry.expiresAt > now && entry.def) defs[classType] = entry.def;
    }
    return defs;
  }

  clear(backendId?: string): void {
    if (!backendId) {
      this.cache.clear();
      this.catalogCache.clear();
      return;
    }
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${backendId}::`)) this.cache.delete(key);
    }
    for (const key of [...this.catalogCache.keys()]) {
      if (key.startsWith(`${backendId}::`)) this.catalogCache.delete(key);
    }
  }
}
