import type {
  CanvasGroup, CanvasGroupColor, ComfyGraph, NodePosition, NormalizedNodeDef,
} from '../../lib/contracts';
import {
  estimateNodeHeight, extractEdges, isLinkValue, NODE_WIDTH, nodeInputPorts, nodeOutputPorts,
} from './layout';

export interface ComfyUiNodeInput {
  name: string;
  type: string;
  link?: number | null;
  widget?: { name?: string };
}

export interface ComfyUiNodeOutput {
  name: string;
  type: string;
  links?: number[] | null;
  slot_index?: number;
}

export interface ComfyUiNode {
  id: number;
  type: string;
  pos?: [number, number] | { '0': number; '1': number };
  size?: [number, number] | { '0': number; '1': number };
  flags?: Record<string, unknown>;
  order?: number;
  mode?: number;
  title?: string;
  inputs?: ComfyUiNodeInput[];
  outputs?: ComfyUiNodeOutput[];
  widgets_values?: unknown[];
}

export interface ComfyUiGroup {
  title?: string;
  bounding?: [number, number, number, number];
  color?: string;
}

export interface ComfyUiWorkflowJson {
  last_node_id?: number;
  last_link_id?: number;
  nodes: ComfyUiNode[];
  links: unknown[];
  groups?: ComfyUiGroup[];
  config?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  version?: number;
}

const PURE_ANNOTATIONS = new Set(['Reroute', 'Note', 'MarkdownNote']);
const SKIPPED_FOR_DEFS = new Set(['Reroute', 'Note', 'MarkdownNote', 'PrimitiveNode']);
const KNOWN_PASSTHROUGH_FIELDS: Readonly<Record<string, readonly string[]>> = {
  LoraLoader: ['model', 'clip'],
  LoraLoaderModelOnly: ['model'],
  LatentUpscaleBy: ['samples'],
  LatentUpscale: ['samples'],
  KSampler: ['latent_image'],
  KSamplerAdvanced: ['latent_image'],
  ImageScale: ['image'],
  ImageScaleBy: ['image'],
  ImageUpscaleWithModel: ['image'],
};
const NON_BYPASSABLE_RE = /^(?:SaveImage|PreviewImage|SaveImageWebsocket|ImageSave)$/i;
const CONTROL_AFTER_GENERATE_VALUES = new Set(['fixed', 'increment', 'decrement', 'randomize']);
const MAX_GROUPS = 64;
const MAX_UI_NODES = 500;
const MAX_UI_LINKS = 4000;
const MAX_UI_CLASS_TYPES = 192;
const MAX_UI_WIDGETS_PER_NODE = 128;
const MAX_UI_INPUTS_PER_NODE = 128;
const MAX_CLASS_NAME_LEN = 128;
const MAX_REROUTE_HOPS = 64;
const MAX_EXPANDED_INPUT_BYTES = 900 * 1024;
const utf8Encoder = new TextEncoder();

export interface UnsupportedBypassNode {
  id: string;
  classType: string;
}

export const GROUP_EXPORT_HEX: Record<CanvasGroupColor, string> = {
  slate: '#4b5563',
  blue: '#3f789e',
  emerald: '#3f7f67',
  amber: '#a17a3a',
  violet: '#6c5899',
  rose: '#9d4f62',
};

const GROUP_PALETTE_RGB: Record<CanvasGroupColor, [number, number, number]> = {
  slate: [75, 85, 99],
  blue: [63, 120, 158],
  emerald: [63, 127, 103],
  amber: [161, 122, 58],
  violet: [108, 88, 153],
  rose: [157, 79, 98],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseHexRgb(color: string): [number, number, number] | null {
  const cleaned = color.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(cleaned)) {
    return [
      parseInt(cleaned[0] + cleaned[0], 16),
      parseInt(cleaned[1] + cleaned[1], 16),
      parseInt(cleaned[2] + cleaned[2], 16),
    ];
  }
  if (/^[0-9a-f]{6}$/i.test(cleaned)) {
    return [
      parseInt(cleaned.slice(0, 2), 16),
      parseInt(cleaned.slice(2, 4), 16),
      parseInt(cleaned.slice(4, 6), 16),
    ];
  }
  return null;
}

function nearestGroupColor(rawColor: string | undefined): CanvasGroupColor {
  if (!rawColor) return 'slate';
  const rgb = parseHexRgb(rawColor);
  if (!rgb) return 'slate';
  let best: CanvasGroupColor = 'slate';
  let bestDist = Infinity;
  for (const [key, ref] of Object.entries(GROUP_PALETTE_RGB) as [CanvasGroupColor, [number, number, number]][]) {
    const dr = rgb[0] - ref[0];
    const dg = rgb[1] - ref[1];
    const db = rgb[2] - ref[2];
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      best = key;
    }
  }
  return best;
}

function readNodePos(pos: ComfyUiNode['pos']): NodePosition | null {
  if (Array.isArray(pos) && pos.length >= 2 && Number.isFinite(pos[0]) && Number.isFinite(pos[1])) {
    return { x: Math.round(pos[0]), y: Math.round(pos[1]) };
  }
  if (isRecord(pos) && typeof pos['0'] === 'number' && Number.isFinite(pos['0']) && typeof pos['1'] === 'number' && Number.isFinite(pos['1'])) {
    return { x: Math.round(pos['0']), y: Math.round(pos['1']) };
  }
  return null;
}

export function isComfyUiWorkflow(value: unknown): value is ComfyUiWorkflowJson {
  return isRecord(value) && Array.isArray(value.nodes) && Array.isArray(value.links);
}

export function validateUiWorkflowLimits(ui: ComfyUiWorkflowJson): void {
  if (ui.nodes.length > MAX_UI_NODES) {
    throw new Error(`工作流节点数超出上限（最多 ${MAX_UI_NODES} 个）。`);
  }
  if (ui.links.length > MAX_UI_LINKS) {
    throw new Error(`工作流连线数超出上限（最多 ${MAX_UI_LINKS} 条）。`);
  }
  const seenNodeIds = new Set<number>();
  const classTypes = new Set<string>();
  for (const node of ui.nodes) {
    if (!isRecord(node) || typeof node.id !== 'number' || !Number.isSafeInteger(node.id)) {
      throw new Error('工作流包含无效的节点 ID。');
    }
    if (seenNodeIds.has(node.id)) {
      throw new Error(`工作流存在重复节点 ID：${node.id}`);
    }
    seenNodeIds.add(node.id);
    if (typeof node.type !== 'string' || !node.type.trim() || node.type.length > MAX_CLASS_NAME_LEN) {
      throw new Error(`节点 #${node.id} 的类型名称无效或过长。`);
    }
    if (Array.isArray(node.widgets_values) && node.widgets_values.length > MAX_UI_WIDGETS_PER_NODE) {
      throw new Error(`节点 #${node.id} 的参数数量超出上限（最多 ${MAX_UI_WIDGETS_PER_NODE} 项）。`);
    }
    if (Array.isArray(node.inputs) && node.inputs.length > MAX_UI_INPUTS_PER_NODE) {
      throw new Error(`节点 #${node.id} 的输入槽数量超出上限（最多 ${MAX_UI_INPUTS_PER_NODE} 项）。`);
    }
    if (!SKIPPED_FOR_DEFS.has(node.type)) {
      classTypes.add(node.type);
    }
  }
  if (classTypes.size > MAX_UI_CLASS_TYPES) {
    throw new Error(`工作流节点类型种类超出上限（最多 ${MAX_UI_CLASS_TYPES} 种）。`);
  }
  const seenLinkIds = new Set<number>();
  for (const entry of ui.links) {
    if (!Array.isArray(entry) || entry.length < 5) continue;
    const linkId = entry[0];
    if (typeof linkId !== 'number' || !Number.isSafeInteger(linkId)) {
      throw new Error('工作流包含无效的连线 ID。');
    }
    if (seenLinkIds.has(linkId)) {
      throw new Error(`工作流存在重复连线 ID：${linkId}`);
    }
    seenLinkIds.add(linkId);
  }
}

export function extractUiClassTypes(ui: ComfyUiWorkflowJson): string[] {
  const types = new Set<string>();
  for (const node of ui.nodes) {
    if (!isRecord(node) || typeof node.type !== 'string') continue;
    const type = node.type.trim();
    if (!type || type.length > MAX_CLASS_NAME_LEN || SKIPPED_FOR_DEFS.has(type)) continue;
    types.add(type);
  }
  return [...types].slice(0, MAX_UI_CLASS_TYPES);
}

type ResolvedOrigin =
  | { kind: 'link'; link: [string, number] }
  | { kind: 'primitive'; value: string | number | boolean }
  | null;

export function convertUiWorkflowToApi(
  ui: ComfyUiWorkflowJson,
  defs: Readonly<Record<string, NormalizedNodeDef>>,
): {
  graph: ComfyGraph;
  positions: Record<string, NodePosition>;
  groups: CanvasGroup[];
  warnings: string[];
  unsupportedBypassNodes: UnsupportedBypassNode[];
} {
  validateUiWorkflowLimits(ui);

  const linkMap = new Map<number, [number, number, number, number, string]>();
  for (const entry of ui.links) {
    if (!Array.isArray(entry) || entry.length < 5) continue;
    const [linkId, originId, originSlot, targetId, targetSlot, linkType] = entry;
    if (
      typeof linkId !== 'number' || !Number.isSafeInteger(linkId)
      || typeof originId !== 'number' || !Number.isSafeInteger(originId)
      || typeof originSlot !== 'number' || !Number.isSafeInteger(originSlot) || originSlot < 0
      || typeof targetId !== 'number' || !Number.isSafeInteger(targetId)
      || typeof targetSlot !== 'number' || !Number.isSafeInteger(targetSlot)
    ) continue;
    linkMap.set(linkId, [originId, originSlot, targetId, targetSlot, typeof linkType === 'string' ? linkType : 'ANY']);
  }

  const nodeById = new Map<number, ComfyUiNode>();
  for (const node of ui.nodes) {
    nodeById.set(node.id, node);
  }

  const resolvedCache = new Map<number, ResolvedOrigin>();
  function resolveOrigin(startLinkId: number): ResolvedOrigin {
    if (resolvedCache.has(startLinkId)) return resolvedCache.get(startLinkId)!;
    const trail: number[] = [];
    const seen = new Set<number>();
    let currentLinkId: number | null = startLinkId;
    let outcome: ResolvedOrigin = null;

    for (let hop = 0; hop <= MAX_REROUTE_HOPS && currentLinkId !== null; hop++) {
      if (resolvedCache.has(currentLinkId)) {
        outcome = resolvedCache.get(currentLinkId)!;
        break;
      }
      if (seen.has(currentLinkId)) {
        outcome = null;
        break;
      }
      seen.add(currentLinkId);
      trail.push(currentLinkId);

      const link = linkMap.get(currentLinkId);
      if (!link) { outcome = null; break; }
      const [originId, originSlot] = link;
      const originNode = nodeById.get(originId);
      if (!originNode) { outcome = null; break; }

      if (originNode.type === 'Reroute') {
        const upstreamLink = originNode.inputs?.[0]?.link;
        currentLinkId = typeof upstreamLink === 'number' && Number.isSafeInteger(upstreamLink) ? upstreamLink : null;
        continue;
      }
      if (originNode.type === 'PrimitiveNode') {
        const raw = Array.isArray(originNode.widgets_values) ? originNode.widgets_values[0] : undefined;
        outcome = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean')
          ? { kind: 'primitive', value: raw }
          : null;
        break;
      }
      if (PURE_ANNOTATIONS.has(originNode.type) || originNode.mode === 2) {
        outcome = null;
        break;
      }
      outcome = { kind: 'link', link: [String(originId), originSlot] };
      break;
    }

    for (const id of trail) resolvedCache.set(id, outcome);
    return outcome;
  }

  const graph: ComfyGraph = {};
  const positions: Record<string, NodePosition> = {};
  const warnings: string[] = [];
  const unsupportedBypassNodes: UnsupportedBypassNode[] = [];
  let expandedBytes = 0;

  function chargeValue(value: string | number | boolean | [string, number]): void {
    expandedBytes += typeof value === 'string' ? utf8Encoder.encode(value).byteLength + 8 : 24;
    if (expandedBytes > MAX_EXPANDED_INPUT_BYTES) {
      throw new Error('展开后的工作流参数体积超出 900 KiB 安全上限。');
    }
  }

  for (const node of nodeById.values()) {
    const idStr = String(node.id);
    if (PURE_ANNOTATIONS.has(node.type) || node.type === 'PrimitiveNode') continue;
    if (node.mode === 2) {
      warnings.push(`已跳过静音节点 #${idStr} (${node.type})。`);
      continue;
    }

    const inputs: Record<string, string | number | boolean | [string, number]> = {};
    if (Array.isArray(node.inputs)) {
      for (const inp of node.inputs) {
        if (!isRecord(inp) || typeof inp.name !== 'string' || typeof inp.link !== 'number') continue;
        const resolved = resolveOrigin(inp.link);
        if (!resolved) continue;
        const val = resolved.kind === 'link' ? resolved.link : resolved.value;
        chargeValue(val);
        inputs[inp.name] = val;
      }
    }

    const meta: { title?: string; studio_bypassed?: boolean; studio_seed_control?: string } = {};
    const widgets = Array.isArray(node.widgets_values) ? node.widgets_values : [];
    const def = defs[node.type];
    if (widgets.length > 0) {
      if (def) {
        const widgetSpecs = Object.values(def.inputs).filter((spec) => spec.kind !== 'LINK');
        const linkedWidgetCount = widgetSpecs.filter((spec) => Object.hasOwn(inputs, spec.name)).length;
        // Support external UI workflows that omit widget slots for converted/linked inputs.
        const skipLinkedSlots = linkedWidgetCount > 0 && widgets.length < widgetSpecs.length;
        let wi = 0;
        for (const spec of widgetSpecs) {
          const isLinked = Object.hasOwn(inputs, spec.name);
          if (skipLinkedSlots && isLinked) {
            if (
              (spec.name === 'seed' || spec.name === 'noise_seed')
              && wi < widgets.length
              && typeof widgets[wi] === 'string'
              && CONTROL_AFTER_GENERATE_VALUES.has(widgets[wi] as string)
            ) {
              wi++;
            }
            continue;
          }
          if (wi >= widgets.length) break;
          const val = widgets[wi++];
          if (!isLinked && val !== null && val !== undefined) {
            if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
              chargeValue(val);
              inputs[spec.name] = val;
            }
          }
          if (
            (spec.name === 'seed' || spec.name === 'noise_seed')
            && wi < widgets.length
            && typeof widgets[wi] === 'string'
            && CONTROL_AFTER_GENERATE_VALUES.has(widgets[wi] as string)
          ) {
            meta.studio_seed_control = widgets[wi++] as string;
          }
        }
      } else {
        warnings.push(`节点 #${idStr} (${node.type}) 缺少节点定义，未能自动还原 ${widgets.length} 个参数；连接 ComfyUI 后端后重新导入可完整转换。`);
      }
    }

    if (typeof node.title === 'string' && node.title.trim() && node.title.trim() !== node.type) {
      meta.title = node.title.trim().slice(0, 120);
    }
    if (node.mode === 4) {
      if (Object.hasOwn(KNOWN_PASSTHROUGH_FIELDS, node.type)) {
        meta.studio_bypassed = true;
      } else {
        unsupportedBypassNodes.push({ id: idStr, classType: node.type });
        warnings.push(`节点 #${idStr} (${node.type}) 在原工作流中处于绕过状态，暂不支持自动透传。`);
      }
    }

    graph[idStr] = {
      class_type: node.type,
      inputs,
      ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
    };
    const pos = readNodePos(node.pos);
    if (pos) positions[idStr] = pos;
  }

  if (Object.keys(graph).length === 0) {
    throw new Error('工作流 JSON 中未找到可导入的执行节点。');
  }

  const groups: CanvasGroup[] = [];
  if (Array.isArray(ui.groups)) {
    ui.groups.slice(0, MAX_GROUPS).forEach((raw, idx) => {
      if (!isRecord(raw) || !Array.isArray(raw.bounding) || raw.bounding.length < 4) return;
      const [bx, by, bw, bh] = raw.bounding;
      if (
        typeof bx !== 'number' || !Number.isFinite(bx)
        || typeof by !== 'number' || !Number.isFinite(by)
        || typeof bw !== 'number' || !Number.isFinite(bw)
        || typeof bh !== 'number' || !Number.isFinite(bh)
      ) return;
      const rawTitle = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 80) : `分组 ${idx + 1}`;
      groups.push({
        id: `grp_${idx + 1}`,
        title: rawTitle,
        x: Math.round(bx),
        y: Math.round(by),
        width: Math.min(8000, Math.max(120, Math.round(bw))),
        height: Math.min(8000, Math.max(80, Math.round(bh))),
        color: nearestGroupColor(typeof raw.color === 'string' ? raw.color : undefined),
      });
    });
  }

  return { graph, positions, groups, warnings, unsupportedBypassNodes };
}

function placeholderForSpec(spec: NormalizedNodeDef['inputs'][string]): string | number | boolean | null {
  if (spec.defaultValue !== undefined) return spec.defaultValue;
  if (spec.kind === 'INT' || spec.kind === 'FLOAT') return spec.min ?? 0;
  if (spec.kind === 'BOOLEAN') return false;
  if (spec.kind === 'STRING' || spec.kind === 'COMBO') return '';
  return null;
}

export function exportApiGraphToUiWorkflow(
  graph: ComfyGraph,
  positions: Readonly<Record<string, NodePosition>>,
  groups: readonly CanvasGroup[],
  defs: Readonly<Record<string, NormalizedNodeDef>>,
): ComfyUiWorkflowJson {
  const idMap = new Map<string, number>();
  const usedIds = new Set<number>();
  const nodeKeys = Object.keys(graph);
  for (const nodeId of nodeKeys) {
    if (/^\d+$/.test(nodeId)) {
      const parsed = Number(nodeId);
      if (Number.isSafeInteger(parsed) && parsed > 0 && parsed < Number.MAX_SAFE_INTEGER - 1 && !usedIds.has(parsed)) {
        idMap.set(nodeId, parsed);
        usedIds.add(parsed);
      }
    }
  }
  let freeCursor = 1;
  for (const nodeId of nodeKeys) {
    if (!idMap.has(nodeId)) {
      while (usedIds.has(freeCursor) && freeCursor <= nodeKeys.length + 1) freeCursor++;
      idMap.set(nodeId, freeCursor);
      usedIds.add(freeCursor);
      freeCursor++;
    }
  }
  const lastNodeId = usedIds.size > 0 ? Math.max(...usedIds) : 0;

  const edges = extractEdges(graph, defs);
  const links: [number, number, number, number, number, string][] = [];
  const incomingLinkId = new Map<string, number>();
  const outgoingLinkIds = new Map<string, number[]>();
  const inputSlotIndex = new Map<string, number>();

  for (const [nodeId, node] of Object.entries(graph)) {
    const inPorts = nodeInputPorts(node, defs[node.class_type]);
    inPorts.forEach((port, idx) => inputSlotIndex.set(`${nodeId}:${port.field}`, idx));
  }

  let nextLinkId = 1;
  for (const edge of edges) {
    const originUiId = idMap.get(edge.sourceId);
    const targetUiId = idMap.get(edge.targetId);
    if (originUiId === undefined || targetUiId === undefined) continue;
    const linkId = nextLinkId++;
    const targetSlot = inputSlotIndex.get(`${edge.targetId}:${edge.targetField}`) ?? edge.targetPortIndex;
    links.push([linkId, originUiId, edge.sourceSlot, targetUiId, targetSlot, edge.dataType]);
    incomingLinkId.set(`${edge.targetId}:${edge.targetField}`, linkId);
    const outKey = `${edge.sourceId}:${edge.sourceSlot}`;
    const list = outgoingLinkIds.get(outKey) ?? [];
    list.push(linkId);
    outgoingLinkIds.set(outKey, list);
  }

  const nodes: ComfyUiNode[] = Object.entries(graph).map(([nodeId, node], order) => {
    const uiId = idMap.get(nodeId)!;
    const def = defs[node.class_type];
    const pos = positions[nodeId] ?? { x: 48 + order * 300, y: 48 };
    const inPorts = nodeInputPorts(node, def);
    const outPorts = nodeOutputPorts(nodeId, graph, def);
    const widgetsValues: unknown[] = [];

    if (def) {
      // Emit a slot for every non-LINK input (placeholder if linked or missing optional)
      // so ComfyUI and round-trip imports never shift subsequent widget positions.
      for (const spec of Object.values(def.inputs)) {
        if (spec.kind === 'LINK') continue;
        const raw = node.inputs[spec.name];
        if (isLinkValue(raw)) {
          widgetsValues.push(placeholderForSpec(spec));
        } else if (raw !== undefined) {
          widgetsValues.push(raw);
        } else {
          widgetsValues.push(null);
        }
        if (spec.name === 'seed' || spec.name === 'noise_seed') {
          const savedControl = node._meta?.studio_seed_control;
          widgetsValues.push(
            typeof savedControl === 'string' && CONTROL_AFTER_GENERATE_VALUES.has(savedControl) ? savedControl : 'fixed',
          );
        }
      }
    } else {
      for (const [field, raw] of Object.entries(node.inputs)) {
        if (isLinkValue(raw)) continue;
        widgetsValues.push(raw);
        if (field === 'seed' || field === 'noise_seed') {
          const savedControl = node._meta?.studio_seed_control;
          widgetsValues.push(
            typeof savedControl === 'string' && CONTROL_AFTER_GENERATE_VALUES.has(savedControl) ? savedControl : 'fixed',
          );
        }
      }
    }

    const title = typeof node._meta?.title === 'string' && node._meta.title.trim()
      ? node._meta.title.trim()
      : undefined;

    return {
      id: uiId,
      type: node.class_type,
      pos: [Math.round(pos.x), Math.round(pos.y)],
      size: [NODE_WIDTH, estimateNodeHeight(nodeId, graph, defs)],
      flags: {},
      order,
      mode: node._meta?.studio_bypassed === true ? 4 : 0,
      ...(title ? { title } : {}),
      inputs: inPorts.map((port) => {
        const spec = def?.inputs[port.field];
        const isConvertedWidget = Boolean(spec && spec.kind !== 'LINK');
        return {
          name: port.field,
          type: port.dataType,
          ...(isConvertedWidget ? { widget: { name: port.field } } : {}),
          link: incomingLinkId.get(`${nodeId}:${port.field}`) ?? null,
        };
      }),
      outputs: outPorts.map((port) => ({
        name: port.name,
        type: port.dataType,
        slot_index: port.slot,
        links: outgoingLinkIds.get(`${nodeId}:${port.slot}`) ?? [],
      })),
      widgets_values: widgetsValues,
    };
  });

  const uiGroups: ComfyUiGroup[] = groups.slice(0, MAX_GROUPS).map((group) => ({
    title: group.title,
    bounding: [Math.round(group.x), Math.round(group.y), Math.round(group.width), Math.round(group.height)],
    color: GROUP_EXPORT_HEX[group.color],
  }));

  return {
    last_node_id: lastNodeId,
    last_link_id: nextLinkId - 1,
    nodes,
    links,
    groups: uiGroups,
    config: {},
    extra: { ds: { scale: 1, offset: [0, 0] } },
    version: 0.4,
  };
}

export function exportCleanApiGraph(graph: ComfyGraph): ComfyGraph {
  const bypassedSet = new Set(
    Object.entries(graph).filter(([, node]) => node._meta?.studio_bypassed === true).map(([id]) => id),
  );
  if (bypassedSet.size === 0) {
    const cloned = structuredClone(graph);
    for (const node of Object.values(cloned)) {
      if (!node._meta) continue;
      delete node._meta.studio_bypassed;
      delete node._meta.studio_seed_control;
      if (Object.keys(node._meta).length === 0) delete node._meta;
    }
    return cloned;
  }

  for (const id of bypassedSet) {
    const node = graph[id];
    if (NON_BYPASSABLE_RE.test(node.class_type)) {
      throw new Error(`节点 #${id}（${node.class_type}）是输出节点，不能绕过导出。`);
    }
    if (!Object.hasOwn(KNOWN_PASSTHROUGH_FIELDS, node.class_type)) {
      throw new Error(`节点 #${id}（${node.class_type}）暂不支持确定性绕过导出，请先取消绕过。`);
    }
  }

  function resolveLink(start: [string, number]): [string, number] {
    let current = start;
    const seen = new Set<string>();
    while (bypassedSet.has(current[0])) {
      const key = `${current[0]}:${current[1]}`;
      if (seen.has(key)) throw new Error(`绕过节点链检测到循环引用（#${current[0]}）。`);
      seen.add(key);
      const target = graph[current[0]];
      if (!target) return current;
      const fields = KNOWN_PASSTHROUGH_FIELDS[target.class_type];
      const field = fields?.[current[1]];
      if (!field) {
        throw new Error(`节点 #${current[0]}（${target.class_type}）输出槽 ${current[1]} 无法直通绕过。`);
      }
      const upstream = target.inputs[field];
      if (!isLinkValue(upstream)) {
        throw new Error(`节点 #${current[0]}（${target.class_type}）字段 ${field} 未连接上游节点，无法绕过导出。`);
      }
      current = [upstream[0], upstream[1]];
    }
    return current;
  }

  const compiled: ComfyGraph = {};
  for (const [id, node] of Object.entries(graph)) {
    if (bypassedSet.has(id)) continue;
    const cloned = structuredClone(node);
    for (const [field, value] of Object.entries(cloned.inputs)) {
      if (isLinkValue(value) && bypassedSet.has(value[0])) {
        cloned.inputs[field] = resolveLink(value);
      }
    }
    if (cloned._meta) {
      delete cloned._meta.studio_bypassed;
      delete cloned._meta.studio_seed_control;
      if (Object.keys(cloned._meta).length === 0) delete cloned._meta;
    }
    compiled[id] = cloned;
  }
  if (Object.keys(compiled).length === 0) {
    throw new Error('不能绕过工作流中的全部节点。');
  }
  return compiled;
}
