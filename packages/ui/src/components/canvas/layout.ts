import type { CanvasViewport, ComfyGraph, NodeMapping, NodePosition, NormalizedNodeDef, StudioRegistry, WorkflowLayout } from '../../lib/contracts';
import type { OrderDraft } from '../../lib/order';
import { parseOrderSeed } from '../../lib/order';

export const NODE_WIDTH = 256;
export const NODE_HEADER_HEIGHT = 40;
export const NODE_PORT_ROW_HEIGHT = 22;
export const NODE_PARAM_ROW_HEIGHT = 22;
export const NODE_PADDING_BOTTOM = 12;
const COLUMN_GAP = 320;
const ROW_GAP = 36;
const MAX_DISPLAY_PARAMS = 4;

export interface CanvasEdge {
  id: string;
  sourceId: string;
  sourceSlot: number;
  targetId: string;
  targetField: string;
  targetPortIndex: number;
  dataType: string;
}

export interface NodePortInfo {
  field: string;
  dataType: string;
  connected: boolean;
}

export interface NodeOutputInfo {
  slot: number;
  name: string;
  dataType: string;
}

export type MappingBadgeKey =
  | 'prompt'
  | 'negative'
  | 'width'
  | 'height'
  | 'seed'
  | 'lora_anchor'
  | 'save';

const BADGE_LABELS: Record<MappingBadgeKey, string> = {
  prompt: '正向词',
  negative: '负向词',
  width: '宽',
  height: '高',
  seed: '种子',
  lora_anchor: 'LoRA 锚点',
  save: '保存',
};

export function portColor(dataType: string): string {
  const key = dataType.toUpperCase();
  if (key.includes('MODEL')) return '#7c9cf5';
  if (key.includes('CLIP') || key.includes('TEXT')) return '#e5b84f';
  if (key.includes('VAE')) return '#e07a9a';
  if (key.includes('CONDITION')) return '#f09a58';
  if (key.includes('LATENT')) return '#b48bf2';
  if (key.includes('IMAGE')) return '#5ec2a6';
  if (key.includes('MASK')) return '#97a6b2';
  return '#8e98a4';
}

export function isLinkValue(value: unknown): value is [string, number] {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === 'string'
    && Number.isSafeInteger(value[1]) && value[1] >= 0 && value[1] <= 1024;
}

function guessPortType(field: string, sourceClass?: string): string {
  const lower = field.toLowerCase();
  if (lower.includes('model')) return 'MODEL';
  if (lower.includes('clip')) return 'CLIP';
  if (lower.includes('vae')) return 'VAE';
  if (lower.includes('positive') || lower.includes('negative') || lower.includes('cond')) return 'CONDITIONING';
  if (lower.includes('latent') || lower.includes('sample')) return 'LATENT';
  if (lower.includes('image')) return 'IMAGE';
  if (lower.includes('mask')) return 'MASK';
  if (sourceClass) {
    if (/unet|checkpoint|lora/i.test(sourceClass)) return 'MODEL';
    if (/cliptext/i.test(sourceClass)) return 'CONDITIONING';
    if (/clip/i.test(sourceClass)) return 'CLIP';
    if (/vae.*decode/i.test(sourceClass)) return 'IMAGE';
    if (/vae/i.test(sourceClass)) return 'VAE';
    if (/sampler|latent/i.test(sourceClass)) return 'LATENT';
  }
  return 'UNKNOWN';
}

export function nodeInputPorts(node: ComfyGraph[string], def?: NormalizedNodeDef): NodePortInfo[] {
  const ports: NodePortInfo[] = [];
  const seen = new Set<string>();
  if (def) {
    for (const [field, spec] of Object.entries(def.inputs)) {
      if (spec.kind !== 'LINK') continue;
      ports.push({
        field,
        dataType: spec.dataType && spec.dataType !== 'UNKNOWN' ? spec.dataType : guessPortType(field),
        connected: isLinkValue(node.inputs[field]),
      });
      seen.add(field);
    }
  }
  for (const [field, value] of Object.entries(node.inputs)) {
    if (seen.has(field) || !isLinkValue(value)) continue;
    const spec = def?.inputs[field];
    ports.push({
      field,
      dataType: spec?.dataType && spec.dataType !== 'UNKNOWN' ? spec.dataType : guessPortType(field),
      connected: true,
    });
  }
  return ports;
}

export function nodeOutputPorts(nodeId: string, graph: ComfyGraph, def?: NormalizedNodeDef): NodeOutputInfo[] {
  const connectedSlots = new Map<number, string>();
  const node = graph[nodeId];
  for (const other of Object.values(graph)) {
    for (const [field, value] of Object.entries(other.inputs)) {
      if (isLinkValue(value) && value[0] === nodeId && !connectedSlots.has(value[1])) {
        connectedSlots.set(value[1], guessPortType(field, node?.class_type));
      }
    }
  }
  if (def && def.outputs.length > 0) {
    if (def.outputs.length <= 64) {
      return def.outputs.map((out, slot) => ({ slot, name: out.name, dataType: out.type }));
    }
    // Prioritize actually connected slots so high-numbered valid edges remain anchored accurately.
    const chosen: NodeOutputInfo[] = [];
    const seen = new Set<number>();
    for (const slot of [...connectedSlots.keys()].sort((a, b) => a - b)) {
      if (slot >= 0 && slot < def.outputs.length && chosen.length < 64) {
        const out = def.outputs[slot];
        chosen.push({ slot, name: out.name, dataType: out.type });
        seen.add(slot);
      }
    }
    for (let slot = 0; slot < def.outputs.length && chosen.length < 64; slot++) {
      if (!seen.has(slot)) {
        const out = def.outputs[slot];
        chosen.push({ slot, name: out.name, dataType: out.type });
      }
    }
    return chosen.sort((a, b) => a.slot - b.slot);
  }
  if (connectedSlots.size === 0) return [];
  // Sparse observed slots avoid unbounded 0..maxSlot allocations when defs are absent.
  return [...connectedSlots.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, 64)
    .map(([slot, type]) => ({ slot, name: type, dataType: type }));
}

export function nodeDisplayParams(node: ComfyGraph[string]): { key: string; value: string }[] {
  const rows: { key: string; value: string }[] = [];
  for (const [key, value] of Object.entries(node.inputs)) {
    if (isLinkValue(value)) continue;
    let formatted: string;
    if (typeof value === 'string') {
      const compact = value.replace(/\s+/g, ' ').trim();
      formatted = compact.length > 26 ? `${compact.slice(0, 25)}…` : compact || '（空）';
    } else if (typeof value === 'boolean') {
      formatted = value ? '开启' : '关闭';
    } else if (typeof value === 'number') {
      formatted = Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
    } else {
      formatted = JSON.stringify(value).slice(0, 24);
    }
    rows.push({ key, value: formatted });
    if (rows.length >= MAX_DISPLAY_PARAMS) break;
  }
  return rows;
}

export function estimateNodeHeight(nodeId: string, graph: ComfyGraph, defs?: Readonly<Record<string, NormalizedNodeDef>>): number {
  const node = graph[nodeId];
  if (!node) return 120;
  const def = defs?.[node.class_type];
  const inCount = nodeInputPorts(node, def).length;
  const outCount = nodeOutputPorts(nodeId, graph, def).length;
  const portRows = Math.max(inCount, outCount, 1);
  const paramRows = nodeDisplayParams(node).length;
  return NODE_HEADER_HEIGHT + 24 + portRows * NODE_PORT_ROW_HEIGHT + paramRows * NODE_PARAM_ROW_HEIGHT + NODE_PADDING_BOTTOM;
}

export function extractEdges(graph: ComfyGraph, defs?: Readonly<Record<string, NormalizedNodeDef>>): CanvasEdge[] {
  const edges: CanvasEdge[] = [];
  for (const [targetId, targetNode] of Object.entries(graph)) {
    const def = defs?.[targetNode.class_type];
    let portIndex = 0;
    for (const [field, value] of Object.entries(targetNode.inputs)) {
      if (!isLinkValue(value)) continue;
      const [sourceId, sourceSlot] = value;
      if (!Object.hasOwn(graph, sourceId)) {
        portIndex++;
        continue;
      }
      const sourceDef = defs?.[graph[sourceId].class_type];
      const dataType = sourceDef?.outputs[sourceSlot]?.type
        ?? def?.inputs[field]?.dataType
        ?? guessPortType(field, graph[sourceId].class_type);
      edges.push({
        id: `${sourceId}:${sourceSlot}->${targetId}:${field}`,
        sourceId,
        sourceSlot,
        targetId,
        targetField: field,
        targetPortIndex: portIndex,
        dataType,
      });
      portIndex++;
    }
  }
  return edges;
}

export function portOffsets(
  nodeId: string,
  graph: ComfyGraph,
  defs?: Readonly<Record<string, NormalizedNodeDef>>,
): { inputs: Map<string, number>; outputs: Map<number, number>; firstInput: number; firstOutput: number } {
  const node = graph[nodeId];
  const baseTop = NODE_HEADER_HEIGHT + 26 + NODE_PORT_ROW_HEIGHT / 2;
  const inputs = new Map<string, number>();
  const outputs = new Map<number, number>();
  if (!node) return { inputs, outputs, firstInput: baseTop, firstOutput: baseTop };
  const def = defs?.[node.class_type];
  const inPorts = nodeInputPorts(node, def);
  inPorts.forEach((port, index) => {
    inputs.set(port.field, baseTop + index * NODE_PORT_ROW_HEIGHT);
  });
  const outPorts = nodeOutputPorts(nodeId, graph, def);
  outPorts.forEach((port, index) => {
    outputs.set(port.slot, baseTop + index * NODE_PORT_ROW_HEIGHT);
  });
  return { inputs, outputs, firstInput: baseTop, firstOutput: baseTop };
}

export function mappingBadgesForNode(nodeId: string, mapping?: Partial<NodeMapping>): { key: MappingBadgeKey; label: string }[] {
  if (!mapping) return [];
  const badges: { key: MappingBadgeKey; label: string }[] = [];
  if (mapping.prompt_node_id === nodeId) badges.push({ key: 'prompt', label: BADGE_LABELS.prompt });
  if (mapping.negative_prompt_node_id === nodeId) badges.push({ key: 'negative', label: BADGE_LABELS.negative });
  if (mapping.width_node_id === nodeId) badges.push({ key: 'width', label: BADGE_LABELS.width });
  if (mapping.height_node_id === nodeId) badges.push({ key: 'height', label: BADGE_LABELS.height });
  if (mapping.seed_node_id === nodeId) badges.push({ key: 'seed', label: BADGE_LABELS.seed });
  if (mapping.lora_chain_anchor_id === nodeId) badges.push({ key: 'lora_anchor', label: BADGE_LABELS.lora_anchor });
  if (mapping.save_node_id === nodeId) badges.push({ key: 'save', label: BADGE_LABELS.save });
  return badges;
}

export function computeAutoLayout(
  graph: ComfyGraph,
  defs?: Readonly<Record<string, NormalizedNodeDef>>,
): Record<string, NodePosition> {
  const nodeIds = Object.keys(graph);
  if (nodeIds.length === 0) return {};

  const deps = new Map<string, string[]>();
  const depthMemo = new Map<string, number>();
  for (const id of nodeIds) {
    const upstream: string[] = [];
    for (const value of Object.values(graph[id].inputs)) {
      if (isLinkValue(value) && Object.hasOwn(graph, value[0]) && value[0] !== id) {
        upstream.push(value[0]);
      }
    }
    deps.set(id, [...new Set(upstream)]);
  }

  function depthOf(id: string, stack = new Set<string>()): number {
    if (depthMemo.has(id)) return depthMemo.get(id)!;
    if (stack.has(id)) return 0;
    const nextStack = new Set(stack);
    nextStack.add(id);
    const upstream = deps.get(id) ?? [];
    const depth = upstream.length === 0 ? 0 : Math.max(...upstream.map((src) => depthOf(src, nextStack))) + 1;
    depthMemo.set(id, depth);
    return depth;
  }

  const columns = new Map<number, string[]>();
  for (const id of nodeIds) {
    const col = depthOf(id);
    const bucket = columns.get(col) ?? [];
    bucket.push(id);
    columns.set(col, bucket);
  }

  const positions: Record<string, NodePosition> = {};
  const sortedCols = [...columns.keys()].sort((a, b) => a - b);
  for (const col of sortedCols) {
    const bucket = columns.get(col)!;
    bucket.sort((a, b) => {
      const avg = (id: string) => {
        const up = (deps.get(id) ?? []).filter((src) => positions[src] !== undefined);
        if (up.length === 0) return Number(id) || 0;
        return up.reduce((sum, src) => sum + positions[src].y, 0) / up.length;
      };
      return avg(a) - avg(b) || a.localeCompare(b, undefined, { numeric: true });
    });
    let cursorY = 48;
    const x = 48 + col * COLUMN_GAP;
    for (const id of bucket) {
      positions[id] = { x, y: cursorY };
      cursorY += estimateNodeHeight(id, graph, defs) + ROW_GAP;
    }
  }
  return positions;
}

export function mergeLayout(
  graph: ComfyGraph,
  saved: WorkflowLayout | null,
  defs?: Readonly<Record<string, NormalizedNodeDef>>,
): Record<string, NodePosition> {
  const auto = computeAutoLayout(graph, defs);
  if (!saved) return auto;
  const merged: Record<string, NodePosition> = {};
  for (const id of Object.keys(graph)) {
    const savedPos = saved.nodes[id];
    merged[id] = savedPos && Number.isFinite(savedPos.x) && Number.isFinite(savedPos.y)
      ? { x: savedPos.x, y: savedPos.y }
      : auto[id];
  }
  return merged;
}

export function computeFitViewport(
  positions: Readonly<Record<string, NodePosition>>,
  graph: ComfyGraph,
  containerWidth: number,
  containerHeight: number,
  defs?: Readonly<Record<string, NormalizedNodeDef>>,
): CanvasViewport {
  const entries = Object.entries(positions).filter(([id]) => Object.hasOwn(graph, id));
  if (entries.length === 0 || containerWidth <= 0 || containerHeight <= 0) {
    return { x: 24, y: 24, zoom: 1 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [id, pos] of entries) {
    const h = estimateNodeHeight(id, graph, defs);
    minX = Math.min(minX, pos.x);
    minY = Math.min(minY, pos.y);
    maxX = Math.max(maxX, pos.x + NODE_WIDTH);
    maxY = Math.max(maxY, pos.y + h);
  }
  const pad = 48;
  const contentW = Math.max(1, maxX - minX + pad * 2);
  const contentH = Math.max(1, maxY - minY + pad * 2);
  const zoom = Math.min(1.15, Math.max(0.28, Math.min(containerWidth / contentW, containerHeight / contentH)));
  const x = (containerWidth - (maxX - minX) * zoom) / 2 - minX * zoom;
  const y = (containerHeight - (maxY - minY) * zoom) / 2 - minY * zoom;
  return { x: Math.round(x), y: Math.round(y), zoom: Math.round(zoom * 1000) / 1000 };
}

export function applyDraftSyncToGraph(
  graph: ComfyGraph,
  mapping: Partial<NodeMapping>,
  draft: OrderDraft,
  registry: StudioRegistry,
): { graph: ComfyGraph; syncedFields: string[] } {
  const next = structuredClone(graph);
  const syncedFields: string[] = [];
  const engine = registry.engines.find(({ id }) => id === draft.engineId);
  const dims = engine?.aspect_resolutions[draft.aspect];

  const idea = draft.idea.trim();
  if (idea && mapping.prompt_node_id && Object.hasOwn(next, mapping.prompt_node_id)) {
    const field = mapping.prompt_field ?? 'text';
    if (typeof next[mapping.prompt_node_id].inputs[field] === 'string') {
      next[mapping.prompt_node_id].inputs[field] = idea;
      syncedFields.push('正向提示词');
    }
  }

  const negative = draft.negativePrompt.trim();
  if (negative && mapping.negative_prompt_node_id && Object.hasOwn(next, mapping.negative_prompt_node_id)) {
    const inputs = next[mapping.negative_prompt_node_id].inputs;
    const negField = ['text', 'prompt', 'negative_prompt', 'text_g', 'text_l'].find((key) => typeof inputs[key] === 'string');
    if (negField) {
      inputs[negField] = negative;
      syncedFields.push('负向提示词');
    }
  }

  if (dims) {
    if (mapping.width_node_id && Object.hasOwn(next, mapping.width_node_id)
        && typeof next[mapping.width_node_id].inputs.width === 'number') {
      next[mapping.width_node_id].inputs.width = dims[0];
      syncedFields.push('宽度');
    }
    if (mapping.height_node_id && Object.hasOwn(next, mapping.height_node_id)
        && typeof next[mapping.height_node_id].inputs.height === 'number') {
      next[mapping.height_node_id].inputs.height = dims[1];
      syncedFields.push('高度');
    }
  }

  const parsedSeed = parseOrderSeed(draft.seed);
  if (parsedSeed.ok && parsedSeed.value !== null && mapping.seed_node_id && Object.hasOwn(next, mapping.seed_node_id)) {
    const inputs = next[mapping.seed_node_id].inputs;
    const field = mapping.seed_field ?? ['seed', 'noise_seed'].find((key) => typeof inputs[key] === 'number');
    if (field && typeof inputs[field] === 'number') {
      inputs[field] = parsedSeed.value;
      syncedFields.push('种子');
    }
  }

  return { graph: next, syncedFields };
}

export function validateMappingForGraph(graph: ComfyGraph, mapping: Partial<NodeMapping>): string[] {
  const issues: string[] = [];
  if (!mapping.prompt_node_id || !Object.hasOwn(graph, mapping.prompt_node_id)) {
    issues.push('缺少有效的正向提示词节点绑定。');
  } else {
    const field = mapping.prompt_field ?? '';
    if (!field || typeof graph[mapping.prompt_node_id].inputs[field] !== 'string') {
      issues.push(`正向提示词节点 #${mapping.prompt_node_id} 缺少文本字段 ${field || '(未选择)'}。`);
    }
  }
  if (mapping.negative_prompt_node_id && !Object.hasOwn(graph, mapping.negative_prompt_node_id)) {
    issues.push(`负向提示词节点 #${mapping.negative_prompt_node_id} 已不存在。`);
  }
  if (mapping.width_node_id && typeof graph[mapping.width_node_id]?.inputs.width !== 'number') {
    issues.push(`宽度节点 #${mapping.width_node_id} 缺少数值 width 字段。`);
  }
  if (mapping.height_node_id && typeof graph[mapping.height_node_id]?.inputs.height !== 'number') {
    issues.push(`高度节点 #${mapping.height_node_id} 缺少数值 height 字段。`);
  }
  if (mapping.seed_node_id) {
    const node = graph[mapping.seed_node_id];
    const fields = mapping.seed_field ? [mapping.seed_field] : ['seed', 'noise_seed'];
    const ok = node && fields.some((field) => typeof node.inputs[field] === 'number' && Number.isSafeInteger(node.inputs[field]));
    if (!ok) issues.push(`种子节点 #${mapping.seed_node_id} 缺少安全整数种子字段。`);
  }
  if (mapping.lora_chain_anchor_id && !Object.hasOwn(graph, mapping.lora_chain_anchor_id)) {
    issues.push(`LoRA 锚点节点 #${mapping.lora_chain_anchor_id} 已不存在。`);
  }
  if (mapping.save_node_id && !Object.hasOwn(graph, mapping.save_node_id)) {
    issues.push(`保存图片节点 #${mapping.save_node_id} 已不存在。`);
  }
  return issues;
}
