import { StudioError } from './errors.js';
import { parseHttpUrl } from './httpUrl.js';
import { parseUtf8Json } from './json.js';
import { comfyEndpointUrl, readBoundedText } from './probe.js';
import { forwardSlashes } from './scanners.js';
import type { BackendInventory, Registry, Workflow } from './schema.js';

const PREFLIGHT_TIMEOUT_MS = 10_000;
const MAX_OBJECT_INFO_BYTES = 2 * 1024 * 1024;
const MAX_EXTRA_NODE_CHECKS = 24;
const MAX_INVENTORY_PATH_LENGTH = 1024;
const FETCH_CONCURRENCY = 6;
const CHECKPOINT_SAMPLE_LIMIT = 8;

const LOADER_SPECS = [
  { node: 'CheckpointLoaderSimple', field: 'ckpt_name', kind: 'ckpt' },
  { node: 'UNETLoader', field: 'unet_name', kind: 'unet' },
  { node: 'CLIPLoader', field: 'clip_name', kind: 'clip' },
  { node: 'VAELoader', field: 'vae_name', kind: 'vae' },
  { node: 'LoraLoader', field: 'lora_name', kind: 'lora' },
] as const;

type LoaderKind = (typeof LOADER_SPECS)[number]['kind'];

const STANDARD_MODEL_FIELD_BY_CLASS: Record<string, { field: string; kind: LoaderKind; target: 'model' | 'lora' }> = {
  CheckpointLoaderSimple: { field: 'ckpt_name', kind: 'ckpt', target: 'model' },
  UNETLoader: { field: 'unet_name', kind: 'unet', target: 'model' },
  CLIPLoader: { field: 'clip_name', kind: 'clip', target: 'model' },
  VAELoader: { field: 'vae_name', kind: 'vae', target: 'model' },
  LoraLoader: { field: 'lora_name', kind: 'lora', target: 'lora' },
};

const EXTRA_MODEL_FIELD_BY_CLASS: Record<string, { field: string; target: 'model' | 'lora' }> = {
  LoraLoaderModelOnly: { field: 'lora_name', target: 'lora' },
  CLIPVisionLoader: { field: 'clip_name', target: 'model' },
  IPAdapterModelLoader: { field: 'ipadapter_file', target: 'model' },
  ControlNetLoader: { field: 'control_net_name', target: 'model' },
  UpscaleModelLoader: { field: 'model_name', target: 'model' },
};

export interface PreflightResult {
  backend_id: string;
  ready: boolean;
  summary: string;
  latency_ms: number;
  checked_at: string;
  counts: {
    core_models: number;
    style_loras: number;
    character_loras: number;
    total_remote_loras: number;
    discovered_core_models: number;
  };
  inventory_truncated: boolean;
  partial_refresh: boolean;
  missing_nodes: string[];
  missing_models: string[];
  missing_loras: string[];
  indeterminate_checks: string[];
  available_checkpoints_sample: string[];
}

export interface PriorityTiers {
  tier1: {
    core_models: Set<string>;
    style_loras: Set<string>;
    character_loras: Set<string>;
  };
  tier2: {
    core_models: Set<string>;
    style_loras: Set<string>;
    character_loras: Set<string>;
  };
}

export interface PreflightRun {
  result: PreflightResult;
  rawInventory: BackendInventory;
  refreshed: {
    core_models: boolean;
    loras: boolean;
    core_complete: boolean;
  };
  priorityTiers: PriorityTiers;
}

export interface PreflightOptions {
  backendId: string;
  baseUrl: string;
  registry: Registry;
  workflowId?: string;
  styleId?: string | null;
  characters?: string[];
  localCharacterRels?: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxNodeBytes?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePath(value: string): string {
  return forwardSlashes(value).trim();
}

function isValidInventoryPath(value: string): boolean {
  return value.length > 0 && value.length <= MAX_INVENTORY_PATH_LENGTH;
}

type ChoiceExtraction =
  | { state: 'ok'; choices: string[] }
  | { state: 'invalid_schema' };

function extractChoices(payload: unknown, nodeName: string, fieldName: string): ChoiceExtraction {
  if (!isRecord(payload) || !isRecord(payload[nodeName])) return { state: 'invalid_schema' };
  const node = payload[nodeName];
  const input = isRecord(node.input) ? node.input : undefined;
  const required = isRecord(input?.required) ? input.required : undefined;
  const optional = isRecord(input?.optional) ? input.optional : undefined;
  const spec = required?.[fieldName] ?? optional?.[fieldName];
  if (!Array.isArray(spec) || spec.length === 0) return { state: 'invalid_schema' };
  let raw: unknown[];
  if (Array.isArray(spec[0])) {
    raw = spec[0];
  } else if (spec[0] === 'COMBO' && isRecord(spec[1]) && Array.isArray(spec[1].options)) {
    raw = spec[1].options;
  } else {
    return { state: 'invalid_schema' };
  }
  const seen = new Set<string>();
  const choices: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return { state: 'invalid_schema' };
    const normalized = normalizePath(item);
    if (!isValidInventoryPath(normalized)) return { state: 'invalid_schema' };
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    choices.push(normalized);
  }
  return { state: 'ok', choices };
}

type NodeFetchOutcome =
  | { state: 'ok'; data: Record<string, unknown> }
  | { state: 'missing' }
  | { state: 'error'; status?: number; timedOut?: boolean; tooLarge?: boolean; reason?: string };

async function fetchObjectInfo(
  rootUrl: URL,
  nodeName: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxBytes: number,
): Promise<NodeFetchOutcome> {
  const target = comfyEndpointUrl(rootUrl, `object_info/${encodeURIComponent(nodeName)}`);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(target, { method: 'GET', redirect: 'manual', signal, credentials: 'omit' });
    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      return { state: 'missing' };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { state: 'error', status: response.status, reason: `HTTP ${response.status}` };
    }
    const body = await readBoundedText(response, maxBytes, signal);
    if ('tooLarge' in body) return { state: 'error', status: response.status, tooLarge: true, reason: '响应超出体积上限' };
    let parsed: unknown;
    try {
      parsed = parseUtf8Json(body.text);
    } catch {
      return { state: 'error', status: response.status, reason: 'JSON 格式无效' };
    }
    if (!isRecord(parsed)) return { state: 'error', status: response.status, reason: '响应结构无效' };
    if (!Object.hasOwn(parsed, nodeName)) return { state: 'missing' };
    if (!isRecord(parsed[nodeName])) return { state: 'error', status: response.status, reason: '节点结构无效' };
    return { state: 'ok', data: parsed };
  } catch (error) {
    const timedOut = signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
    return { state: 'error', timedOut, reason: timedOut ? '请求超时' : '网络异常' };
  }
}

async function runPool<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function isCharacterLoraPath(rel: string, localCharLower: ReadonlySet<string>): boolean {
  const lower = rel.toLowerCase();
  if (/(?:^|\/)角色lora\//.test(lower)) return true;
  if (localCharLower.has(lower)) return true;
  if (localCharLower.has(`角色lora/${lower}`)) return true;
  return false;
}

function hasRemoteCharacter(remoteLoras: ReadonlySet<string>, rel: string): boolean {
  const normalized = normalizePath(rel);
  if (!normalized) return false;
  return remoteLoras.has(normalized)
    || (!normalized.startsWith('角色lora/') && remoteLoras.has(`角色lora/${normalized}`));
}

function templateRequiredNodes(
  workflow: Extract<Workflow, { mode: 'template' }>,
  engine: Registry['engines'][number] | undefined,
  effectiveLoraCount: number,
  characterCount: number,
): string[] {
  const nodes = new Set<string>(['CLIPTextEncode', 'ConditioningZeroOut', 'EmptyLatentImage', 'KSampler', 'SaveImage']);
  if (typeof engine?.core_models.unet === 'string' && engine.core_models.unet.trim()) nodes.add('UNETLoader');
  if (typeof engine?.core_models.clip === 'string' && engine.core_models.clip.trim()) nodes.add('CLIPLoader');
  if (typeof engine?.core_models.vae === 'string' && engine.core_models.vae.trim()) nodes.add('VAELoader');
  if (effectiveLoraCount > 0 || characterCount > 0) nodes.add('LoraLoader');
  if (workflow.stage2 || workflow.upscale) {
    nodes.add('LatentUpscaleBy');
    nodes.add('KSamplerAdvanced');
  }
  nodes.add(workflow.vae_decode_tiled?.enabled ? 'VAEDecodeTiled' : 'VAEDecode');
  return [...nodes];
}

function addCharacterVariants(target: Set<string>, rel: string) {
  const normalized = normalizePath(rel);
  if (!normalized) return;
  target.add(normalized);
  if (!normalized.startsWith('角色lora/')) target.add(`角色lora/${normalized}`);
}

function collectPriorityTiers(
  registry: Registry,
  workflow: Workflow | undefined,
  engine: Registry['engines'][number] | undefined,
  effectiveStyleLoras: readonly { name: string }[],
  localCharacterRels: readonly string[],
  selectedCharacters: readonly string[],
): PriorityTiers {
  const tier1 = { core_models: new Set<string>(), style_loras: new Set<string>(), character_loras: new Set<string>() };
  const tier2 = { core_models: new Set<string>(), style_loras: new Set<string>(), character_loras: new Set<string>() };

  // Tier 1: active workflow's effective models/LoRAs + currently selected characters.
  if (workflow?.mode === 'template') {
    for (const key of ['unet', 'clip', 'vae'] as const) {
      const value = engine?.core_models[key];
      if (typeof value === 'string' && value.trim()) tier1.core_models.add(normalizePath(value));
    }
  } else if (workflow?.mode === 'comfy_api') {
    for (const node of Object.values(workflow.raw_api_json)) {
      const std = STANDARD_MODEL_FIELD_BY_CLASS[node.class_type];
      if (std && std.target === 'model') {
        const value = node.inputs[std.field];
        if (typeof value === 'string' && value.trim()) tier1.core_models.add(normalizePath(value));
      }
    }
  }
  for (const lora of effectiveStyleLoras) {
    const normalized = normalizePath(lora.name);
    if (normalized) tier1.style_loras.add(normalized);
  }
  for (const rel of selectedCharacters) addCharacterVariants(tier1.character_loras, rel);

  // Tier 2: all other configured registry dependencies + local character library.
  for (const entry of registry.engines) {
    for (const key of ['unet', 'clip', 'vae'] as const) {
      const value = entry.core_models[key];
      if (typeof value === 'string' && value.trim()) tier2.core_models.add(normalizePath(value));
    }
  }
  for (const entry of registry.workflows) {
    if (entry.mode === 'template') {
      for (const lora of entry.loras ?? []) tier2.style_loras.add(normalizePath(lora.name));
    } else {
      for (const node of Object.values(entry.raw_api_json)) {
        const std = STANDARD_MODEL_FIELD_BY_CLASS[node.class_type];
        if (!std) continue;
        const val = node.inputs[std.field];
        if (typeof val !== 'string' || !val.trim()) continue;
        if (std.target === 'model') tier2.core_models.add(normalizePath(val));
        else tier2.style_loras.add(normalizePath(val));
      }
    }
  }
  for (const entry of registry.styles) {
    for (const lora of entry.override_loras ?? []) tier2.style_loras.add(normalizePath(lora.name));
  }
  for (const rel of localCharacterRels) addCharacterVariants(tier2.character_loras, rel);

  return { tier1, tier2 };
}

export function mergeWithPreviousInventory(
  previous: BackendInventory,
  discovered: BackendInventory,
  refreshed: PreflightRun['refreshed'],
): BackendInventory {
  const unique = (items: string[]) => [...new Set(items.map(normalizePath).filter(isValidInventoryPath))];
  return {
    core_models: refreshed.core_complete
      ? unique(discovered.core_models)
      : refreshed.core_models
        ? unique([...discovered.core_models, ...previous.core_models])
        : unique(previous.core_models),
    style_loras: refreshed.loras ? unique(discovered.style_loras) : unique(previous.style_loras),
    character_loras: refreshed.loras ? unique(discovered.character_loras) : unique(previous.character_loras),
  };
}

export function fitInventoryToBudget(
  raw: BackendInventory,
  tiers: PriorityTiers,
  maxAdditionalBytes: number,
): { inventory: BackendInventory; truncated: boolean } {
  const partition = (items: string[], first: ReadonlySet<string>, second: ReadonlySet<string>) => {
    const t1: string[] = [];
    const t2: string[] = [];
    const t3: string[] = [];
    for (const item of items) {
      if (!isValidInventoryPath(item)) continue;
      if (first.has(item)) t1.push(item);
      else if (second.has(item)) t2.push(item);
      else t3.push(item);
    }
    return { t1, t2, t3 };
  };

  const buckets = {
    core_models: partition(raw.core_models, tiers.tier1.core_models, tiers.tier2.core_models),
    character_loras: partition(raw.character_loras, tiers.tier1.character_loras, tiers.tier2.character_loras),
    style_loras: partition(raw.style_loras, tiers.tier1.style_loras, tiers.tier2.style_loras),
  };
  const inventory: BackendInventory = { core_models: [], style_loras: [], character_loras: [] };
  const budget = Math.max(0, maxAdditionalBytes);
  let addedBytes = 0;
  let truncated = false;

  const tryPush = (key: keyof BackendInventory, item: string): boolean => {
    const entryBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + (inventory[key].length > 0 ? 1 : 0);
    if (addedBytes + entryBytes > budget) {
      truncated = true;
      return false;
    }
    inventory[key].push(item);
    addedBytes += entryBytes;
    return true;
  };

  const order: (keyof BackendInventory)[] = ['character_loras', 'core_models', 'style_loras'];
  for (const tierKey of ['t1', 't2', 't3'] as const) {
    for (const key of order) {
      for (const item of buckets[key][tierKey]) {
        if (!tryPush(key, item) && tierKey === 't3') break;
      }
    }
  }
  return { inventory, truncated };
}

export async function preflightComfyBackend(options: PreflightOptions): Promise<PreflightRun> {
  const {
    backendId, baseUrl, registry, workflowId, styleId,
    characters = [], localCharacterRels = [],
    fetchImpl = fetch, timeoutMs = PREFLIGHT_TIMEOUT_MS, maxNodeBytes = MAX_OBJECT_INFO_BYTES,
  } = options;
  const parsedUrl = parseHttpUrl(baseUrl);
  if (!parsedUrl) throw new StudioError('invalid_base_url', '请为此后端配置有效的 HTTP 或 HTTPS 服务地址。');
  if (parsedUrl.hostname.toLowerCase().endsWith('.invalid')) {
    throw new StudioError('placeholder_url', '尚未填写实际服务地址，请先更新 base_url 后再执行模型预检。');
  }

  const workflow = workflowId !== undefined ? registry.workflows.find(({ id }) => id === workflowId) : undefined;
  if (workflowId !== undefined && !workflow) {
    throw new StudioError('unknown_workflow', `未找到工作流 ${workflowId}，请刷新配置后重试。`);
  }
  const engine = workflow ? registry.engines.find(({ id }) => id === workflow.engine_id) : undefined;
  const style = styleId ? registry.styles.find(({ id }) => id === styleId) : undefined;

  const isStarterStyle = Boolean(style && style.engine_id === 'universal_comfy' && style.workflow_id === 'starter_t2i');
  const styleApplies = Boolean(workflow && style && (isStarterStyle || (style.engine_id === workflow.engine_id && style.workflow_id === workflow.id)));
  const styleOverridesLoras = Boolean(styleApplies && Array.isArray(style?.override_loras));
  const effectiveStyleLoras: { name: string }[] = !workflow
    ? []
    : styleOverridesLoras
      ? (style?.override_loras ?? [])
      : workflow.mode === 'template'
        ? (workflow.loras ?? [])
        : Object.values(workflow.raw_api_json).flatMap((node) => {
          const std = STANDARD_MODEL_FIELD_BY_CLASS[node.class_type];
          const extra = EXTRA_MODEL_FIELD_BY_CLASS[node.class_type];
          const field = std?.target === 'lora' ? std.field : extra?.target === 'lora' ? extra.field : undefined;
          if (!field) return [];
          const val = node.inputs[field];
          return typeof val === 'string' && val.trim() ? [{ name: val }] : [];
        });

  const started = performance.now();
  const loaderNodeSet = new Set<string>(LOADER_SPECS.map(({ node }) => node));
  const extraNodes: string[] = [];
  const uncheckedNodes: string[] = [];
  const templateNodes = workflow?.mode === 'template'
    ? templateRequiredNodes(workflow, engine, effectiveStyleLoras.length, characters.length)
    : [];

  if (workflow?.mode === 'comfy_api') {
    const seen = new Set<string>();
    for (const node of Object.values(workflow.raw_api_json)) {
      if (loaderNodeSet.has(node.class_type) || seen.has(node.class_type)) continue;
      seen.add(node.class_type);
      if (extraNodes.length < MAX_EXTRA_NODE_CHECKS) extraNodes.push(node.class_type);
      else uncheckedNodes.push(node.class_type);
    }
  } else if (workflow?.mode === 'template') {
    for (const nodeName of templateNodes) {
      if (!loaderNodeSet.has(nodeName)) extraNodes.push(nodeName);
    }
  }

  const allNodes = [...LOADER_SPECS.map(({ node }) => node), ...extraNodes];
  const outcomes = await runPool(allNodes, FETCH_CONCURRENCY, (node) =>
    fetchObjectInfo(parsedUrl, node, fetchImpl, timeoutMs, maxNodeBytes));
  const outcomeByNode = new Map(allNodes.map((node, index) => [node, outcomes[index]]));

  const loaderOutcomes = LOADER_SPECS.map(({ node }) => outcomeByNode.get(node)!);
  const anyReachable = outcomes.some((outcome) => outcome.state === 'ok');
  if (!anyReachable) {
    const firstError = loaderOutcomes.find((outcome): outcome is Extract<NodeFetchOutcome, { state: 'error' }> => outcome.state === 'error');
    const detail = firstError?.timedOut
      ? '连接超时，未能读取 ComfyUI /object_info'
      : firstError?.status
        ? `ComfyUI 返回 HTTP ${firstError.status}，未能读取模型清单`
        : '无法连接 ComfyUI /object_info，请确认服务已启动或节点服务正常';
    throw new StudioError('preflight_unreachable', detail);
  }

  const choicesByKind = new Map<LoaderKind, string[]>();
  const loaderStateByKind = new Map<LoaderKind, 'ok' | 'missing' | 'error'>();
  const loaderErrorReason = new Map<LoaderKind, string>();

  for (const spec of LOADER_SPECS) {
    const outcome = outcomeByNode.get(spec.node)!;
    if (outcome.state === 'ok') {
      const extracted = extractChoices(outcome.data, spec.node, spec.field);
      if (extracted.state === 'ok') {
        loaderStateByKind.set(spec.kind, 'ok');
        choicesByKind.set(spec.kind, extracted.choices);
      } else {
        loaderStateByKind.set(spec.kind, 'error');
        loaderErrorReason.set(spec.kind, `${spec.node} schema 无效`);
      }
    } else if (outcome.state === 'missing') {
      loaderStateByKind.set(spec.kind, 'missing');
    } else {
      loaderStateByKind.set(spec.kind, 'error');
      loaderErrorReason.set(spec.kind, `${spec.node}（${outcome.reason ?? '请求失败'}）`);
    }
  }

  const coreKinds: LoaderKind[] = ['ckpt', 'unet', 'clip', 'vae'];
  const coreLoadedCount = coreKinds.filter((kind) => loaderStateByKind.get(kind) === 'ok').length;
  const coreErrorCount = coreKinds.filter((kind) => loaderStateByKind.get(kind) === 'error').length;
  const loraRefreshed = loaderStateByKind.get('lora') === 'ok';
  const refreshed = {
    core_models: coreLoadedCount > 0,
    core_complete: coreLoadedCount > 0 && coreErrorCount === 0,
    loras: loraRefreshed,
  };
  const partial_refresh = coreErrorCount > 0 || loaderStateByKind.get('lora') === 'error';

  const coreModelsSet = new Set<string>();
  for (const kind of coreKinds) {
    for (const item of choicesByKind.get(kind) ?? []) coreModelsSet.add(item);
  }
  const allRemoteLoras = choicesByKind.get('lora') ?? [];
  const localCharLower = new Set<string>();
  for (const rel of [...localCharacterRels, ...characters]) {
    const lower = normalizePath(rel).toLowerCase();
    if (!lower) continue;
    localCharLower.add(lower);
    if (lower.startsWith('角色lora/')) localCharLower.add(lower.slice('角色lora/'.length));
  }
  const styleLoras: string[] = [];
  const characterLoras: string[] = [];
  for (const lora of allRemoteLoras) {
    if (isCharacterLoraPath(lora, localCharLower)) characterLoras.push(lora);
    else styleLoras.push(lora);
  }
  const rawInventory: BackendInventory = {
    core_models: [...coreModelsSet],
    style_loras: styleLoras,
    character_loras: characterLoras,
  };

  const remoteByKind = new Map<LoaderKind, Set<string>>([
    ['ckpt', new Set(choicesByKind.get('ckpt') ?? [])],
    ['unet', new Set(choicesByKind.get('unet') ?? [])],
    ['clip', new Set(choicesByKind.get('clip') ?? [])],
    ['vae', new Set(choicesByKind.get('vae') ?? [])],
    ['lora', new Set(allRemoteLoras)],
  ]);

  const missingNodes = new Set<string>();
  const missingModels = new Set<string>();
  const missingLoras = new Set<string>();
  const indeterminate = new Set<string>();

  const verifyModelWithLoader = (value: unknown, kind: LoaderKind, target: Set<string>) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const normalized = normalizePath(value);
    const state = loaderStateByKind.get(kind);
    if (state === 'ok') {
      if (!remoteByKind.get(kind)!.has(normalized)) target.add(normalized);
    } else if (state === 'missing') {
      const nodeName = LOADER_SPECS.find((spec) => spec.kind === kind)!.node;
      missingNodes.add(nodeName);
    } else {
      indeterminate.add(loaderErrorReason.get(kind) ?? `${kind} 加载器校验失败`);
    }
  };

  if (workflow?.mode === 'comfy_api') {
    for (const node of Object.values(workflow.raw_api_json)) {
      const outcome = outcomeByNode.get(node.class_type);
      if (outcome?.state === 'missing') {
        missingNodes.add(node.class_type);
        continue;
      }
      if (outcome?.state === 'error') {
        indeterminate.add(`${node.class_type}（${outcome.reason ?? '请求失败'}）`);
        continue;
      }

      const std = STANDARD_MODEL_FIELD_BY_CLASS[node.class_type];
      if (std) {
        if (std.target === 'lora' && styleOverridesLoras) continue;
        verifyModelWithLoader(node.inputs[std.field], std.kind, std.target === 'lora' ? missingLoras : missingModels);
        continue;
      }

      const extraSpec = EXTRA_MODEL_FIELD_BY_CLASS[node.class_type];
      if (extraSpec && outcome?.state === 'ok') {
        if (extraSpec.target === 'lora' && styleOverridesLoras) continue;
        const val = node.inputs[extraSpec.field];
        if (typeof val === 'string' && val.trim()) {
          const extracted = extractChoices(outcome.data, node.class_type, extraSpec.field);
          if (extracted.state === 'ok') {
            const normalized = normalizePath(val);
            if (!new Set(extracted.choices).has(normalized)) {
              (extraSpec.target === 'lora' ? missingLoras : missingModels).add(normalized);
            }
          } else {
            indeterminate.add(`${node.class_type}.${extraSpec.field} 无法解析选项列表`);
          }
        }
      }
    }
    if (uncheckedNodes.length > 0) {
      indeterminate.add(`超出 24 个节点校验上限，未校验 ${uncheckedNodes.length} 个节点（${uncheckedNodes.slice(0, 4).join('、')}${uncheckedNodes.length > 4 ? '…' : ''}）`);
    }
  } else if (workflow?.mode === 'template') {
    for (const nodeName of templateNodes) {
      const outcome = outcomeByNode.get(nodeName);
      if (outcome?.state === 'missing') missingNodes.add(nodeName);
      else if (outcome?.state === 'error') indeterminate.add(`${nodeName}（${outcome.reason ?? '请求失败'}）`);
    }
    verifyModelWithLoader(engine?.core_models.unet, 'unet', missingModels);
    verifyModelWithLoader(engine?.core_models.clip, 'clip', missingModels);
    verifyModelWithLoader(engine?.core_models.vae, 'vae', missingModels);
  }

  // Validate effective style LoRAs (for template or comfy_api with override_loras) + selected characters.
  const lorasToCheck = workflow?.mode === 'comfy_api' && !styleOverridesLoras ? [] : effectiveStyleLoras;
  if (lorasToCheck.length > 0 || characters.length > 0) {
    const loraState = loaderStateByKind.get('lora');
    if (loraState === 'ok') {
      const remoteLoras = remoteByKind.get('lora')!;
      for (const lora of lorasToCheck) {
        const normalized = normalizePath(lora.name);
        if (normalized && !remoteLoras.has(normalized)) missingLoras.add(normalized);
      }
      for (const rel of characters) {
        const normalized = normalizePath(rel);
        if (normalized && !hasRemoteCharacter(remoteLoras, normalized)) missingLoras.add(normalized);
      }
    } else if (loraState === 'missing') {
      missingNodes.add('LoraLoader');
    } else {
      indeterminate.add(loaderErrorReason.get('lora') ?? 'LoraLoader 校验失败');
    }
  }

  if (partial_refresh) {
    for (const kind of [...coreKinds, 'lora'] as const) {
      if (loaderStateByKind.get(kind) === 'error') {
        indeterminate.add(loaderErrorReason.get(kind) ?? `${kind} 同步失败`);
      }
    }
  }

  const latency_ms = Math.round(performance.now() - started);
  const missing_nodes = [...missingNodes];
  const missing_models = [...missingModels];
  const missing_loras = [...missingLoras];
  const indeterminate_checks = [...indeterminate];
  const ready = missing_nodes.length === 0
    && missing_models.length === 0
    && missing_loras.length === 0
    && indeterminate_checks.length === 0;

  const issues = [
    missing_nodes.length ? `缺 ${missing_nodes.length} 个节点` : '',
    missing_models.length ? `缺 ${missing_models.length} 个底模` : '',
    missing_loras.length ? `缺 ${missing_loras.length} 个 LoRA` : '',
    indeterminate_checks.length ? `${indeterminate_checks.length} 项未能核验` : '',
  ].filter(Boolean).join('、');

  const summary = !workflow
    ? (ready
      ? `已同步远端清单（未指定工作流）· 发现 ${rawInventory.core_models.length} 底模 / ${allRemoteLoras.length} LoRA · ${latency_ms}ms`
      : `清单同步未完整（${issues}）· 已保留未刷新类别的原有清单 · ${latency_ms}ms`)
    : (ready
      ? `当前工作流依赖已就绪 · 发现 ${rawInventory.core_models.length} 底模 / ${allRemoteLoras.length} LoRA · ${latency_ms}ms`
      : `预检未完全通过（${issues}）· ${partial_refresh ? '已保留未刷新类别的原有清单' : '已同步远端清单'} · ${latency_ms}ms`);

  return {
    result: {
      backend_id: backendId,
      ready,
      summary,
      latency_ms,
      checked_at: new Date().toISOString(),
      counts: {
        core_models: rawInventory.core_models.length,
        style_loras: rawInventory.style_loras.length,
        character_loras: rawInventory.character_loras.length,
        total_remote_loras: allRemoteLoras.length,
        discovered_core_models: rawInventory.core_models.length,
      },
      inventory_truncated: false,
      partial_refresh,
      missing_nodes,
      missing_models,
      missing_loras,
      indeterminate_checks,
      available_checkpoints_sample: (choicesByKind.get('ckpt') ?? []).slice(0, CHECKPOINT_SAMPLE_LIMIT),
    },
    rawInventory,
    refreshed,
    priorityTiers: collectPriorityTiers(registry, workflow, engine, effectiveStyleLoras, localCharacterRels, characters),
  };
}
