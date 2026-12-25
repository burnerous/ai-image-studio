import type { Backend, BackendAction, BackendActionPayload, CharacterEntry, StudioRegistry, Style, WorkflowSummary } from './contracts';

export type { BackendAction } from './contracts';

export const ASPECTS = ['16:9', '3:2', '4:3', '1:1', '4:5', '3:4', '2:3', '9:16'] as const;
export const CHARACTER_STRENGTH = 0.8;

export interface SelectedCharacter {
  name: string;
  lora_rel: string;
  strength: number;
}

export interface OrderDraft {
  engineId: string;
  workflowId: string;
  styleId: string | null;
  characters: SelectedCharacter[];
  aspect: string;
  count: number;
  preGenAsk: boolean;
  idea: string;
  seed: string;
  negativePrompt: string;
}

const MAX_SAFE_SEED = BigInt(Number.MAX_SAFE_INTEGER);

export function parseOrderSeed(raw: string | undefined): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: 'Seed 必须为非负整数（留空则每次随机）。' };
  }
  if (BigInt(trimmed) > MAX_SAFE_SEED) {
    return { ok: false, error: `Seed 超出安全整数上限（最大 ${Number.MAX_SAFE_INTEGER}）。` };
  }
  return { ok: true, value: Number(trimmed) };
}

type Resolutions = Record<string, [number, number]>;

export function supportsAspect(aspect: string, resolutions: Resolutions = {}) {
  return Object.keys(resolutions).length === 0 || Object.hasOwn(resolutions, aspect);
}

export function defaultAspect(workflow: WorkflowSummary | undefined, resolutions: Resolutions = {}) {
  const preferred = workflow?.mode === 'template' ? workflow.default_aspect : undefined;
  if (preferred && supportsAspect(preferred, resolutions)) return preferred;
  return ASPECTS.find((aspect) => Object.hasOwn(resolutions, aspect))
    || Object.keys(resolutions)[0]
    || '4:3';
}

export function resolveAspect(preferred: string, workflow: WorkflowSummary | undefined, resolutions?: Resolutions) {
  return preferred && supportsAspect(preferred, resolutions) ? preferred : defaultAspect(workflow, resolutions);
}

export function isStarterStyle(style: Pick<Style, 'engine_id' | 'workflow_id'>) {
  return style.engine_id === 'universal_comfy' && style.workflow_id === 'starter_t2i';
}

export function isStyleCompatible(
  style: Pick<Style, 'engine_id' | 'workflow_id'>,
  engineId: string | undefined,
  workflowId: string | undefined,
) {
  return Boolean(engineId && workflowId)
    && (isStarterStyle(style) || (style.engine_id === engineId && style.workflow_id === workflowId));
}

export function selectStyle(draft: OrderDraft, style: Style, registry: StudioRegistry): OrderDraft {
  const keepWorkflow = isStarterStyle(style) && draft.workflowId !== style.workflow_id
    && registry.workflows.some(({ id, engine_id }) => id === draft.workflowId && engine_id === draft.engineId);
  const engineId = keepWorkflow ? draft.engineId : style.engine_id;
  const workflowId = keepWorkflow ? draft.workflowId : style.workflow_id;
  const engine = registry.engines.find(({ id }) => id === engineId);
  const workflow = registry.workflows.find(({ id }) => id === workflowId);
  return {
    ...draft, engineId, workflowId, styleId: style.id,
    aspect: resolveAspect(style.default_aspect, workflow, engine?.aspect_resolutions),
  };
}

export function initialOrder(registry: StudioRegistry): OrderDraft {
  const workflow = registry.workflows[0];
  const engine = registry.engines.find(({ id }) => id === workflow?.engine_id) ?? registry.engines[0];
  return {
    engineId: engine?.id ?? '', workflowId: workflow?.id ?? '', styleId: null,
    characters: [], aspect: defaultAspect(workflow, engine?.aspect_resolutions),
    count: 1, preGenAsk: registry.settings.default_pre_gen_ask, idea: '', seed: '', negativePrompt: '',
  };
}

export function inventoryHasCharacter(paths: ReadonlySet<string>, lora: string): boolean {
  const relative = lora.replaceAll('\\', '/');
  return paths.has(relative) || (!relative.startsWith('角色lora/') && paths.has(`角色lora/${relative}`));
}

export function buildOrder(draft: OrderDraft, registry: StudioRegistry, inventory: string[] | null, loaded: CharacterEntry[] = []) {
  const backend = registry.backends.find(({ id, enabled }) => enabled && id === registry.settings.active_backend_id);
  const engine = registry.engines.find(({ id }) => id === draft.engineId);
  const workflow = registry.workflows.find(({ id, engine_id }) => id === draft.workflowId && engine_id === draft.engineId);
  const parsedSeed = parseOrderSeed(draft.seed);
  if (!inventory || !backend || !engine || !workflow || !supportsAspect(draft.aspect, engine.aspect_resolutions) || !parsedSeed.ok) return null;

  const paths = new Set(inventory.map((path) => path.replaceAll('\\', '/')));
  const known = new Map(loaded.map((entry) => [entry.lora_rel, entry.synced]));
  const style = registry.styles.find((style) => style.id === draft.styleId
    && isStyleCompatible(style, engine.id, workflow.id));
  const negativePrompt = (draft.negativePrompt ?? '').trim();
  const payload = {
    studio_order_v1: {
      backend_id: backend.id,
      engine_id: engine.id,
      workflow_id: workflow.id,
      style_id: style?.id ?? null,
      characters: draft.characters.map(({ name, lora_rel, strength }) => ({
        name, lora_rel, strength,
        synced_on_backend: paths.size > 0 && (inventoryHasCharacter(paths, lora_rel) || Boolean(known.get(lora_rel))),
      })),
      aspect: draft.aspect,
      count: draft.count,
      pre_gen_ask: draft.preGenAsk,
      user_idea: draft.idea.trim(),
      ...(parsedSeed.value !== null ? { seed: parsedSeed.value } : {}),
      ...(negativePrompt ? { negative_prompt: negativePrompt } : {}),
    },
  };
  const names = draft.characters.map(({ name }) => name).join('、') || '无角色';
  const manual = backend.type === 'manual';
  const summary = `${style?.name ?? workflow.name} · ${names} · ${draft.aspect} · ${draft.count} ${manual ? '份配方' : '张'}${parsedSeed.value !== null ? ` · Seed ${parsedSeed.value}` : ''}`;
  const operation = manual ? '输出英文提示词与配方，不提交生图任务' : '润色英文提示词并生图';
  const extras = [
    draft.preGenAsk ? '生成前先追问 2–3 个细节' : '',
    parsedSeed.value !== null ? `固定 Seed ${parsedSeed.value}` : '',
    negativePrompt ? '含自定义负向提示词' : '',
  ].filter(Boolean);
  const description = `请根据 AI Image Studio 配置${operation}。\n${summary}\n后端：${backend.name}${extras.length ? ` · ${extras.join(' · ')}` : ''}${payload.studio_order_v1.user_idea ? `\n灵感：${payload.studio_order_v1.user_idea}` : ''}${negativePrompt ? `\n负向提示词：${negativePrompt}` : ''}`;
  const json = JSON.stringify(payload);
  return { payload, summary, json, message: `${description}\n\n\`\`\`json\n${json}\n\`\`\`` };
}

export function buildBackendAction(backend: Pick<Backend, 'id' | 'type' | 'name'>, action: BackendAction) {
  const payload: BackendActionPayload = {
    studio_backend_action_v1: { action, backend_id: backend.id, backend_type: backend.type, backend_name: backend.name },
  };
  const name = backend.name.replace(/\s+/g, ' ').trim();
  const summary = {
    warmup: `请检查并预热「${name}」。`,
    status: `请只读检查「${name}」的当前状态。`,
    stop: `请说明如何在宿主停止「${name}」的算力，不要自动停机。`,
  }[action];
  const json = JSON.stringify(payload);
  return { payload, summary, json, message: `${summary}仅在确认实际状态后用 update_backend_status 更新。\n\n\`\`\`json\n${json}\n\`\`\`` };
}
