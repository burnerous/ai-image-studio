import type { CanvasGroup, ComfyGraph, NodeMapping, NodePosition, NormalizedNodeDef } from '../../lib/contracts';
import { estimateNodeHeight, isLinkValue, NODE_WIDTH } from './layout';

export interface CanvasSnapshot {
  graph: ComfyGraph;
  mapping: Partial<NodeMapping>;
  positions: Record<string, NodePosition>;
  groups?: CanvasGroup[];
}

export interface HistoryState {
  past: CanvasSnapshot[];
  future: CanvasSnapshot[];
  lastCoalesceKey?: string;
  lastCoalesceAt?: number;
}

const DEFAULT_MAX_HISTORY = 50;
const COALESCE_WINDOW_MS = 800;

export function emptyHistory(): HistoryState {
  return { past: [], future: [] };
}

export function pushHistory(
  history: HistoryState,
  snapshot: CanvasSnapshot,
  options: { maxDepth?: number; coalesceKey?: string; now?: number } = {},
): HistoryState {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_HISTORY;
  const now = options.now ?? Date.now();
  const canCoalesce = Boolean(
    options.coalesceKey
    && history.past.length > 0
    && history.lastCoalesceKey === options.coalesceKey
    && history.lastCoalesceAt !== undefined
    && now - history.lastCoalesceAt <= COALESCE_WINDOW_MS,
  );
  if (canCoalesce) {
    return {
      ...history,
      future: [],
      lastCoalesceAt: now,
    };
  }
  const cloned: CanvasSnapshot = {
    graph: structuredClone(snapshot.graph),
    mapping: structuredClone(snapshot.mapping),
    positions: structuredClone(snapshot.positions),
    ...(snapshot.groups ? { groups: structuredClone(snapshot.groups) } : {}),
  };
  const past = [...history.past, cloned];
  if (past.length > maxDepth) past.splice(0, past.length - maxDepth);
  return {
    past,
    future: [],
    lastCoalesceKey: options.coalesceKey,
    lastCoalesceAt: options.coalesceKey ? now : undefined,
  };
}

export function stepUndo(
  history: HistoryState,
  current: CanvasSnapshot,
): { history: HistoryState; snapshot: CanvasSnapshot } | null {
  if (history.past.length === 0) return null;
  const previous = history.past[history.past.length - 1];
  return {
    history: {
      past: history.past.slice(0, -1),
      future: [
        {
          graph: structuredClone(current.graph),
          mapping: structuredClone(current.mapping),
          positions: structuredClone(current.positions),
          ...(current.groups ? { groups: structuredClone(current.groups) } : {}),
        },
        ...history.future,
      ].slice(0, DEFAULT_MAX_HISTORY),
    },
    snapshot: {
      graph: structuredClone(previous.graph),
      mapping: structuredClone(previous.mapping),
      positions: structuredClone(previous.positions),
      ...(previous.groups ? { groups: structuredClone(previous.groups) } : {}),
    },
  };
}

export function stepRedo(
  history: HistoryState,
  current: CanvasSnapshot,
): { history: HistoryState; snapshot: CanvasSnapshot } | null {
  if (history.future.length === 0) return null;
  const next = history.future[0];
  return {
    history: {
      past: [
        ...history.past,
        {
          graph: structuredClone(current.graph),
          mapping: structuredClone(current.mapping),
          positions: structuredClone(current.positions),
          ...(current.groups ? { groups: structuredClone(current.groups) } : {}),
        },
      ].slice(-DEFAULT_MAX_HISTORY),
      future: history.future.slice(1),
    },
    snapshot: {
      graph: structuredClone(next.graph),
      mapping: structuredClone(next.mapping),
      positions: structuredClone(next.positions),
      ...(next.groups ? { groups: structuredClone(next.groups) } : {}),
    },
  };
}

export function arePortTypesCompatible(sourceType: string, targetType: string): boolean {
  const src = sourceType.trim().toUpperCase();
  const dst = targetType.trim().toUpperCase();
  if (!src || !dst) return true;
  if (src === '*' || dst === '*' || src === 'ANY' || dst === 'ANY') return true;
  if (src === 'UNKNOWN' || dst === 'UNKNOWN' || src === 'OUT' || dst === 'OUT') return true;
  return src === dst;
}

export function wouldCreateCycle(graph: ComfyGraph, sourceId: string, targetId: string): boolean {
  if (sourceId === targetId) return true;
  const stack = [sourceId];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === targetId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const node = graph[current];
    if (!node) continue;
    for (const value of Object.values(node.inputs)) {
      if (isLinkValue(value) && Object.hasOwn(graph, value[0])) {
        stack.push(value[0]);
      }
    }
  }
  return false;
}

export function nextNodeId(graph: ComfyGraph): string {
  let maxId = 0;
  for (const id of Object.keys(graph)) {
    if (/^\d+$/.test(id)) {
      const parsed = Number(id);
      if (Number.isSafeInteger(parsed) && parsed > maxId && parsed < Number.MAX_SAFE_INTEGER - 1) {
        maxId = parsed;
      }
    }
  }
  const preferred = maxId + 1;
  if (Number.isSafeInteger(preferred) && preferred > 0 && !Object.hasOwn(graph, String(preferred))) {
    return String(preferred);
  }
  const limit = Object.keys(graph).length + 1;
  for (let candidate = 1; candidate <= limit; candidate++) {
    if (!Object.hasOwn(graph, String(candidate))) return String(candidate);
  }
  return `n_${limit}`;
}

export function defaultInputsForDef(def?: NormalizedNodeDef): Record<string, string | number | boolean> {
  const inputs: Record<string, string | number | boolean> = {};
  if (!def) return inputs;
  for (const spec of Object.values(def.inputs)) {
    if (!spec.required || spec.kind === 'LINK') continue;
    if (spec.kind === 'COMBO') {
      inputs[spec.name] = spec.defaultValue !== undefined ? String(spec.defaultValue) : (spec.options?.[0] ?? '');
    } else if (spec.kind === 'INT' || spec.kind === 'FLOAT') {
      inputs[spec.name] = typeof spec.defaultValue === 'number' ? spec.defaultValue : (spec.min ?? 0);
    } else if (spec.kind === 'BOOLEAN') {
      inputs[spec.name] = typeof spec.defaultValue === 'boolean' ? spec.defaultValue : false;
    } else if (spec.kind === 'STRING') {
      inputs[spec.name] = typeof spec.defaultValue === 'string' ? spec.defaultValue : '';
    }
  }
  return inputs;
}

export function addNodeToGraph(
  graph: ComfyGraph,
  positions: Record<string, NodePosition>,
  params: { classType: string; displayName?: string; def?: NormalizedNodeDef; position: NodePosition },
): { graph: ComfyGraph; positions: Record<string, NodePosition>; nodeId: string } {
  const nodeId = nextNodeId(graph);
  const nextGraph = structuredClone(graph);
  const inputs = defaultInputsForDef(params.def);
  nextGraph[nodeId] = {
    class_type: params.classType,
    inputs,
    ...(params.displayName && params.displayName !== params.classType ? { _meta: { title: params.displayName } } : {}),
  };
  const nextPositions = {
    ...positions,
    [nodeId]: { x: Math.round(params.position.x), y: Math.round(params.position.y) },
  };
  return { graph: nextGraph, positions: nextPositions, nodeId };
}

export function duplicateNodeInGraph(
  graph: ComfyGraph,
  positions: Record<string, NodePosition>,
  sourceNodeId: string,
): { graph: ComfyGraph; positions: Record<string, NodePosition>; nodeId: string } | null {
  if (!Object.hasOwn(graph, sourceNodeId)) return null;
  const nodeId = nextNodeId(graph);
  const nextGraph = structuredClone(graph);
  const cloned = structuredClone(graph[sourceNodeId]);
  if (cloned._meta && Object.hasOwn(cloned._meta, 'studio_bypassed')) {
    delete cloned._meta.studio_bypassed;
    if (Object.keys(cloned._meta).length === 0) delete cloned._meta;
  }
  nextGraph[nodeId] = cloned;
  const origin = positions[sourceNodeId] ?? { x: 48, y: 48 };
  const nextPositions = {
    ...positions,
    [nodeId]: { x: origin.x + 44, y: origin.y + 44 },
  };
  return { graph: nextGraph, positions: nextPositions, nodeId };
}

export function deleteNodeFromGraph(
  graph: ComfyGraph,
  positions: Record<string, NodePosition>,
  nodeId: string,
): { ok: true; graph: ComfyGraph; positions: Record<string, NodePosition> } | { ok: false; reason: string } {
  if (!Object.hasOwn(graph, nodeId)) return { ok: false, reason: '节点不存在。' };
  if (Object.keys(graph).length <= 1) {
    return { ok: false, reason: '工作流至少需保留 1 个节点。' };
  }
  const nextGraph = structuredClone(graph);
  delete nextGraph[nodeId];
  for (const node of Object.values(nextGraph)) {
    for (const [field, value] of Object.entries(node.inputs)) {
      if (isLinkValue(value) && value[0] === nodeId) {
        delete node.inputs[field];
      }
    }
  }
  const nextPositions = { ...positions };
  delete nextPositions[nodeId];
  return { ok: true, graph: nextGraph, positions: nextPositions };
}

export function connectEdgeInGraph(
  graph: ComfyGraph,
  params: {
    sourceId: string;
    sourceSlot: number;
    targetId: string;
    targetField: string;
    sourceType: string;
    targetType: string;
  },
): { ok: true; graph: ComfyGraph } | { ok: false; reason: string } {
  if (!Object.hasOwn(graph, params.sourceId) || !Object.hasOwn(graph, params.targetId)) {
    return { ok: false, reason: '源节点或目标节点不存在。' };
  }
  if (params.sourceId === params.targetId) {
    return { ok: false, reason: '不能将节点连接到自身。' };
  }
  if (!arePortTypesCompatible(params.sourceType, params.targetType)) {
    return { ok: false, reason: `端口类型不兼容：${params.sourceType} → ${params.targetType}` };
  }
  if (wouldCreateCycle(graph, params.sourceId, params.targetId)) {
    return { ok: false, reason: '该连线会形成循环依赖，已阻止连接。' };
  }
  const nextGraph = structuredClone(graph);
  nextGraph[params.targetId].inputs[params.targetField] = [params.sourceId, params.sourceSlot];
  return { ok: true, graph: nextGraph };
}

export function disconnectEdgeInGraph(
  graph: ComfyGraph,
  targetId: string,
  targetField: string,
): ComfyGraph {
  if (!Object.hasOwn(graph, targetId)) return graph;
  const nextGraph = structuredClone(graph);
  if (isLinkValue(nextGraph[targetId].inputs[targetField])) {
    delete nextGraph[targetId].inputs[targetField];
  }
  return nextGraph;
}

export const MAX_CANVAS_GROUPS = 64;
export const MAX_GROUP_DIMENSION = 8000;

export function pruneMappingForDeletedNode(mapping: Partial<NodeMapping>, nodeId: string): Partial<NodeMapping> {
  const next: Partial<NodeMapping> = { ...mapping };
  if (next.prompt_node_id === nodeId) {
    delete next.prompt_node_id;
    delete next.prompt_field;
  }
  if (next.negative_prompt_node_id === nodeId) delete next.negative_prompt_node_id;
  if (next.width_node_id === nodeId) delete next.width_node_id;
  if (next.height_node_id === nodeId) delete next.height_node_id;
  if (next.seed_node_id === nodeId) {
    delete next.seed_node_id;
    delete next.seed_field;
  }
  if (next.lora_chain_anchor_id === nodeId) delete next.lora_chain_anchor_id;
  if (next.save_node_id === nodeId) delete next.save_node_id;
  return next;
}

export function nextGroupId(groups: readonly CanvasGroup[]): string {
  const existing = new Set(groups.map((g) => g.id));
  let idx = groups.length + 1;
  while (existing.has(`grp_${idx}`)) idx++;
  return `grp_${idx}`;
}

export function nodesInsideGroup(
  group: CanvasGroup,
  graph: ComfyGraph,
  positions: Readonly<Record<string, NodePosition>>,
  defs?: Readonly<Record<string, NormalizedNodeDef>>,
): string[] {
  const inside: string[] = [];
  for (const nodeId of Object.keys(graph)) {
    const pos = positions[nodeId];
    if (!pos) continue;
    const cx = pos.x + NODE_WIDTH / 2;
    const cy = pos.y + estimateNodeHeight(nodeId, graph, defs) / 2;
    if (cx >= group.x && cx <= group.x + group.width && cy >= group.y && cy <= group.y + group.height) {
      inside.push(nodeId);
    }
  }
  return inside;
}

export function createGroupFromSelection(
  graph: ComfyGraph,
  positions: Readonly<Record<string, NodePosition>>,
  selectedIds: readonly string[],
  existingGroups: readonly CanvasGroup[],
  fallbackCenter: NodePosition,
  defs?: Readonly<Record<string, NormalizedNodeDef>>,
): CanvasGroup {
  const valid = selectedIds.filter((id) => Object.hasOwn(graph, id) && positions[id]);
  const id = nextGroupId(existingGroups);
  const title = `分组 ${existingGroups.length + 1}`;
  if (valid.length === 0) {
    return {
      id,
      title,
      x: Math.round(fallbackCenter.x - 240),
      y: Math.round(fallbackCenter.y - 160),
      width: 480,
      height: 320,
      color: 'blue',
    };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const nodeId of valid) {
    const pos = positions[nodeId];
    const h = estimateNodeHeight(nodeId, graph, defs);
    minX = Math.min(minX, pos.x);
    minY = Math.min(minY, pos.y);
    maxX = Math.max(maxX, pos.x + NODE_WIDTH);
    maxY = Math.max(maxY, pos.y + h);
  }
  const padX = 28;
  const padTop = 48;
  const padBottom = 28;
  return {
    id,
    title,
    x: Math.round(minX - padX),
    y: Math.round(minY - padTop),
    width: Math.min(MAX_GROUP_DIMENSION, Math.max(280, Math.round(maxX - minX + padX * 2))),
    height: Math.min(MAX_GROUP_DIMENSION, Math.max(180, Math.round(maxY - minY + padTop + padBottom))),
    color: 'blue',
  };
}

export function fitGroupToMembers(
  group: CanvasGroup,
  graph: ComfyGraph,
  positions: Readonly<Record<string, NodePosition>>,
  defs?: Readonly<Record<string, NormalizedNodeDef>>,
): CanvasGroup | null {
  const members = nodesInsideGroup(group, graph, positions, defs);
  if (members.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const nodeId of members) {
    const pos = positions[nodeId];
    const h = estimateNodeHeight(nodeId, graph, defs);
    minX = Math.min(minX, pos.x);
    minY = Math.min(minY, pos.y);
    maxX = Math.max(maxX, pos.x + NODE_WIDTH);
    maxY = Math.max(maxY, pos.y + h);
  }
  const padX = 28;
  const padTop = 48;
  const padBottom = 28;
  return {
    ...group,
    x: Math.round(minX - padX),
    y: Math.round(minY - padTop),
    width: Math.min(MAX_GROUP_DIMENSION, Math.max(180, Math.round(maxX - minX + padX * 2))),
    height: Math.min(MAX_GROUP_DIMENSION, Math.max(120, Math.round(maxY - minY + padTop + padBottom))),
  };
}

export function updateGroupInList(
  groups: readonly CanvasGroup[],
  groupId: string,
  patch: Partial<Omit<CanvasGroup, 'id'>>,
): CanvasGroup[] {
  return groups.map((group) => (group.id === groupId ? { ...group, ...patch } : group));
}

export function deleteGroupFromList(groups: readonly CanvasGroup[], groupId: string): CanvasGroup[] {
  return groups.filter((group) => group.id !== groupId);
}
