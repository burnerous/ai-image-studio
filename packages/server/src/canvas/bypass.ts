import { StudioError } from '../errors.js';
import { isComfySaveNode, linkedComfyNode } from '../schema.js';
import type { ComfyGraph } from '../schema.js';

type ComfyNode = ComfyGraph[string];
type LinkRef = [string, number];

const NON_BYPASSABLE_RE = /^(?:SaveImage|PreviewImage|SaveImageWebsocket|ImageSave)$/i;

// Deterministic passthrough allowlist shared across UI, runner and studio_get_workflow
// so bypass compilation never depends on transient remote /object_info cache state.
export const KNOWN_PASSTHROUGH: Readonly<Record<string, readonly string[]>> = {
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

function readLink(value: unknown): LinkRef | undefined {
  if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string'
      || !Number.isSafeInteger(value[1]) || value[1] < 0 || value[1] > 1024) {
    return undefined;
  }
  return [value[0], value[1]];
}

export function isNodeBypassed(node: ComfyNode): boolean {
  return node._meta?.studio_bypassed === true;
}

export function hasBypassedNodes(graph: ComfyGraph): boolean {
  return Object.values(graph).some(isNodeBypassed);
}

function passthroughFieldForSlot(node: ComfyNode, slotIndex: number): string | undefined {
  const known = KNOWN_PASSTHROUGH[node.class_type];
  if (!known) return undefined;
  const field = known[slotIndex];
  return field && readLink(node.inputs[field]) ? field : undefined;
}

export function canBypassNode(node: ComfyNode): { ok: true } | { ok: false; reason: string } {
  if (NON_BYPASSABLE_RE.test(node.class_type) || (/save.?image/i.test(node.class_type) && isComfySaveNode(node))) {
    return { ok: false, reason: '保存或预览输出节点不支持绕过。' };
  }
  const known = KNOWN_PASSTHROUGH[node.class_type];
  if (!known) {
    return { ok: false, reason: 'Phase 1 仅支持绕过内置确定性透传节点（LoRA / 采样 / 放大等），确保离线与保存后可读。' };
  }
  const hasUpstream = known.some((field) => linkedComfyNode(node.inputs[field]) !== undefined);
  return hasUpstream ? { ok: true } : { ok: false, reason: '缺少可透传的上游连线。' };
}

export function compileGraphForExecution(
  graph: ComfyGraph,
): { graph: ComfyGraph; bypassedNodeIds: string[] } {
  const bypassedSet = new Set(Object.entries(graph).filter(([, node]) => isNodeBypassed(node)).map(([id]) => id));
  if (bypassedSet.size === 0) {
    return { graph: structuredClone(graph), bypassedNodeIds: [] };
  }

  for (const id of bypassedSet) {
    const node = graph[id];
    if (NON_BYPASSABLE_RE.test(node.class_type)) {
      throw new StudioError('invalid_bypass', `节点 #${id}（${node.class_type}）是输出节点，不能绕过。`);
    }
    if (!Object.hasOwn(KNOWN_PASSTHROUGH, node.class_type)) {
      throw new StudioError('invalid_bypass', `节点 #${id}（${node.class_type}）暂不支持确定性绕过，请先取消绕过。`);
    }
  }

  function resolveLink(link: LinkRef, trail = new Set<string>()): LinkRef {
    const [targetId, slotIndex] = link;
    if (!bypassedSet.has(targetId)) return [targetId, slotIndex];
    const visitKey = `${targetId}:${slotIndex}`;
    if (trail.has(visitKey)) {
      throw new StudioError('invalid_bypass', `绕过节点链检测到循环引用（#${targetId}）。`);
    }
    const targetNode = graph[targetId];
    if (!targetNode) return [targetId, slotIndex];
    const nextTrail = new Set(trail);
    nextTrail.add(visitKey);
    const field = passthroughFieldForSlot(targetNode, slotIndex);
    if (!field) {
      throw new StudioError(
        'invalid_bypass',
        `节点 #${targetId}（${targetNode.class_type}）输出槽 ${slotIndex} 没有可直通的上游连线，无法绕过。`,
      );
    }
    const upstream = readLink(targetNode.inputs[field]);
    if (!upstream) {
      throw new StudioError('invalid_bypass', `节点 #${targetId}（${targetNode.class_type}）字段 ${field} 未连接上游节点，无法绕过。`);
    }
    return resolveLink(upstream, nextTrail);
  }

  const compiled: ComfyGraph = {};
  for (const [id, node] of Object.entries(graph)) {
    if (bypassedSet.has(id)) continue;
    const cloned = structuredClone(node);
    for (const [field, value] of Object.entries(cloned.inputs)) {
      const link = readLink(value);
      if (link && bypassedSet.has(link[0])) {
        cloned.inputs[field] = resolveLink(link);
      }
    }
    if (cloned._meta && Object.hasOwn(cloned._meta, 'studio_bypassed')) {
      delete cloned._meta.studio_bypassed;
      if (Object.keys(cloned._meta).length === 0) delete cloned._meta;
    }
    compiled[id] = cloned;
  }

  if (Object.keys(compiled).length === 0) {
    throw new StudioError('invalid_bypass', '不能绕过工作流中的全部节点。');
  }

  return { graph: compiled, bypassedNodeIds: [...bypassedSet] };
}
