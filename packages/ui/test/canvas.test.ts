import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultRegistry, emptyBackendInventory } from '../../server/src/defaults.js';
import {
  convertUiWorkflowToApi, exportApiGraphToUiWorkflow, exportCleanApiGraph, validateUiWorkflowLimits,
} from '../src/components/canvas/comfyUiFormat';
import {
  addNodeToGraph, arePortTypesCompatible, connectEdgeInGraph, createGroupFromSelection, deleteGroupFromList,
  deleteNodeFromGraph, disconnectEdgeInGraph, duplicateNodeInGraph, emptyHistory, fitGroupToMembers,
  MAX_GROUP_DIMENSION, nextNodeId, nodesInsideGroup, pruneMappingForDeletedNode, pushHistory, stepRedo, stepUndo, wouldCreateCycle,
} from '../src/components/canvas/graphOps';
import {
  applyDraftSyncToGraph, computeAutoLayout, isLinkValue, mergeLayout, nodeInputPorts, nodeOutputPorts, portOffsets, validateMappingForGraph,
} from '../src/components/canvas/layout';
import { isIntegerField, NodeInspector } from '../src/components/canvas/NodeInspector';
import { computeWheelZoomViewport, handleCanvasWheelEvent } from '../src/components/canvas/WorkflowCanvas';
import type { StudioClient } from '../src/lib/client';
import { extractComfyFromPng, extractComfyPromptFromPng } from '../src/lib/comfyPng';
import type { ComfyGraph, StudioBootstrap } from '../src/lib/contracts';
import { initialOrder } from '../src/lib/order';
import { ThumbnailQueue } from '../src/lib/thumbnails';
import {
  buildSyncedMetaForFields, CanvasTab, computeBackendRuntimeKey, shouldAutoExitLiveMode,
} from '../src/tabs/CanvasTab';

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  return chunk;
}

function concatBytes(parts: Uint8Array[]): ArrayBuffer {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out.buffer;
}

function makeSyntheticPng(chunks: Uint8Array[]): ArrayBuffer {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const iend = makePngChunk('IEND', new Uint8Array(0));
  return concatBytes([sig, ...chunks, iend]);
}

const sampleGraph: ComfyGraph = {
  '1': { class_type: 'UNETLoader', inputs: { unet_name: 'u.safetensors' } },
  '30': { class_type: 'CLIPTextEncode', inputs: { text: 'old prompt', clip: ['1', 0] } },
  '32': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
  '40': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['30', 0], latent_image: ['32', 0], seed: 10, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } },
  '51': { class_type: 'SaveImage', inputs: { images: ['40', 0], filename_prefix: 'test' } },
};

describe('canvas layout and draft sync', () => {
  it('lays out upstream nodes to the left of downstream nodes and merges saved positions', () => {
    const auto = computeAutoLayout(sampleGraph);
    expect(auto['1'].x).toBeLessThan(auto['30'].x);
    expect(auto['30'].x).toBeLessThan(auto['40'].x);
    expect(auto['40'].x).toBeLessThan(auto['51'].x);

    const merged = mergeLayout(sampleGraph, {
      updated_at: '2026-12-30T00:00:00.000Z',
      nodes: { '1': { x: 999, y: 888 } },
    });
    expect(merged['1']).toEqual({ x: 999, y: 888 });
    expect(merged['51']).toEqual(auto['51']);
  });

  it('explicitly syncs order draft values into mapped graph nodes and validates broken mappings', () => {
    const registry = createDefaultRegistry();
    const draft = {
      ...initialOrder(registry),
      aspect: '16:9',
      idea: 'sunset harbor',
      seed: '777',
    };
    const mapping = {
      prompt_node_id: '30',
      prompt_field: 'text',
      width_node_id: '32',
      height_node_id: '32',
      seed_node_id: '40',
      seed_field: 'seed',
      save_node_id: '51',
    };
    const synced = applyDraftSyncToGraph(sampleGraph, mapping, draft, registry);
    expect(synced.graph['30'].inputs.text).toBe('sunset harbor');
    expect(synced.graph['32'].inputs.width).toBe(768);
    expect(synced.graph['32'].inputs.height).toBe(432);
    expect(synced.graph['40'].inputs.seed).toBe(777);
    expect(synced.syncedFields).toEqual(['正向提示词', '宽度', '高度', '种子']);

    expect(validateMappingForGraph(sampleGraph, mapping)).toEqual([]);
    expect(validateMappingForGraph(sampleGraph, { ...mapping, save_node_id: 'missing' })).toHaveLength(1);
  });

  it('handles huge or sparse output slot indices without dense allocation', () => {
    expect(isLinkValue(['1', 999999])).toBe(false);
    expect(isLinkValue(['1', -1])).toBe(false);
    const sparseGraph: ComfyGraph = {
      '1': { class_type: 'CustomNode', inputs: {} },
      '2': { class_type: 'SaveImage', inputs: { images: ['1', 12] } },
    };
    const outputs = nodeOutputPorts('1', sparseGraph);
    expect(outputs).toHaveLength(1);
    expect(outputs[0].slot).toBe(12);
    const offsets = portOffsets('1', sparseGraph);
    expect(offsets.outputs.has(12)).toBe(true);

    // P2-H: when remote def has >64 outputs, connected high-numbered slots stay prioritized
    const wideDef = {
      class_type: 'WideNode',
      display_name: 'WideNode',
      inputs: {},
      outputs: Array.from({ length: 80 }, (_, idx) => ({ name: `OUT_${idx}`, type: 'IMAGE' })),
    };
    const wideGraph: ComfyGraph = {
      '1': { class_type: 'WideNode', inputs: {} },
      '2': { class_type: 'SaveImage', inputs: { images: ['1', 75] } },
    };
    const wideOutputs = nodeOutputPorts('1', wideGraph, wideDef);
    expect(wideOutputs).toHaveLength(64);
    expect(wideOutputs.some((port) => port.slot === 75)).toBe(true);
  });
});

describe('extractComfyPromptFromPng', () => {
  const enc = new TextEncoder();

  it('extracts tEXt prompt metadata and iTXt prompt metadata', async () => {
    const promptStr = JSON.stringify(sampleGraph);
    const tExtPng = makeSyntheticPng([makePngChunk('tEXt', enc.encode(`prompt\0${promptStr}`))]);
    expect((await extractComfyPromptFromPng(tExtPng)).promptJson).toBe(promptStr);

    const iTxtPng = makeSyntheticPng([makePngChunk('iTXt', enc.encode(`prompt\0\0\0\0\0${promptStr}`))]);
    expect((await extractComfyPromptFromPng(iTxtPng)).promptJson).toBe(promptStr);
  });

  it('enforces bounded decompression for compressed iTXt prompt chunks', async () => {
    const huge = JSON.stringify({ '1': { class_type: 'CLIPTextEncode', inputs: { text: 'a'.repeat(1_200_000) } } });
    const compressed = new Uint8Array(
      await new Response(new Blob([huge]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer(),
    );
    const header = enc.encode('prompt\0\x01\0\0\0');
    const payload = new Uint8Array(header.length + compressed.length);
    payload.set(header, 0);
    payload.set(compressed, header.length);
    const png = makeSyntheticPng([makePngChunk('iTXt', payload)]);
    await expect(extractComfyPromptFromPng(png)).rejects.toThrow(/1 MiB/);
  });

  it('rejects non-PNG files and PNGs without workflow prompt chunks', async () => {
    await expect(extractComfyPromptFromPng(enc.encode('not-a-png').buffer)).rejects.toThrow(/有效的 PNG/);
    await expect(extractComfyPromptFromPng(makeSyntheticPng([]))).rejects.toThrow(/未找到有效的 ComfyUI API 工作流/);
  });
});

describe('NodeInspector FLOAT editing', () => {
  it('uses float step for explicit FLOAT specs or cfg/strength fields even when holding integer 1', () => {
    const html = renderToStaticMarkup(createElement(NodeInspector, {
      nodeId: '40',
      graph: sampleGraph,
      def: {
        class_type: 'KSampler',
        display_name: 'KSampler',
        inputs: {
          cfg: { name: 'cfg', kind: 'FLOAT', required: true, dataType: 'FLOAT', step: 0.1 },
          steps: { name: 'steps', kind: 'INT', required: true, dataType: 'INT', step: 1 },
        },
        outputs: [{ name: 'LATENT', type: 'LATENT' }],
      },
      inventory: emptyBackendInventory(),
      readOnly: false,
      offlineDefs: false,
      onSelectNode: vi.fn(),
      onUpdateInput: vi.fn(),
      onToggleBypass: vi.fn(),
      onUpdateMapping: vi.fn(),
    }));
    expect(html).toContain('step="0.1"');
    expect(html).toContain('step="1"');

    const offlineHtml = renderToStaticMarkup(createElement(NodeInspector, {
      nodeId: '40',
      graph: sampleGraph,
      inventory: emptyBackendInventory(),
      readOnly: false,
      offlineDefs: true,
      onSelectNode: vi.fn(),
      onUpdateInput: vi.fn(),
      onToggleBypass: vi.fn(),
      onUpdateMapping: vi.fn(),
    }));
    expect(offlineHtml).toContain('step="0.05"');
    expect(isIntegerField('cfg', 1, { name: 'cfg', kind: 'FLOAT', required: true, dataType: 'FLOAT' })).toBe(false);
    expect(isIntegerField('strength_model', 1)).toBe(false);
    expect(isIntegerField('steps', 8)).toBe(true);
    expect(isIntegerField('seed', 42)).toBe(true);
  });
});

describe('CanvasTab lifecycle helpers', () => {
  it('changes runtime key on same-ID HTTP endpoint edit, auto-exits empty live mode, and scopes synced metadata', () => {
    const a = { id: 'local', name: 'Local', type: 'http_comfy' as const, enabled: true, base_url: 'http://127.0.0.1:8188' };
    const b = { ...a, base_url: 'http://127.0.0.1:8189' };
    expect(computeBackendRuntimeKey(a)).not.toBe(computeBackendRuntimeKey(b));

    expect(shouldAutoExitLiveMode(true, null)).toBe(true);
    expect(shouldAutoExitLiveMode(true, { running_graph: null })).toBe(true);
    expect(shouldAutoExitLiveMode(true, { running_graph: sampleGraph })).toBe(false);

    const registry = createDefaultRegistry();
    const draft = { ...initialOrder(registry), aspect: '16:9', idea: 'moonlight' };
    expect(buildSyncedMetaForFields(['种子'], draft)).toBeNull();
    expect(buildSyncedMetaForFields(['宽度', '高度'], draft)).toEqual({ aspect: '16:9' });
    expect(buildSyncedMetaForFields(['正向提示词'], draft)).toEqual({ intentZh: 'moonlight' });
  });
});

describe('L2 graph operations and undo/redo history', () => {
  it('supports adding, duplicating, deleting with dangling-link cleanup, and prevents deleting last node', () => {
    const added = addNodeToGraph(sampleGraph, { '1': { x: 10, y: 20 } }, {
      classType: 'LoraLoader',
      displayName: 'LoRA 加载器',
      def: {
        class_type: 'LoraLoader',
        display_name: 'LoRA 加载器',
        inputs: {
          model: { name: 'model', kind: 'LINK', required: true, dataType: 'MODEL' },
          clip: { name: 'clip', kind: 'LINK', required: true, dataType: 'CLIP' },
          lora_name: { name: 'lora_name', kind: 'COMBO', required: true, dataType: 'COMBO', options: ['a.safetensors'] },
          strength_model: { name: 'strength_model', kind: 'FLOAT', required: true, dataType: 'FLOAT', defaultValue: 0.8 },
        },
        outputs: [{ name: 'MODEL', type: 'MODEL' }, { name: 'CLIP', type: 'CLIP' }],
      },
      position: { x: 200, y: 300 },
    });
    expect(added.graph[added.nodeId].inputs).toEqual({ lora_name: 'a.safetensors', strength_model: 0.8 });

    // Unconnected LINK slots are exposed for drag-connecting.
    const loraPorts = nodeInputPorts(added.graph[added.nodeId], {
      class_type: 'LoraLoader',
      display_name: 'LoRA',
      inputs: {
        model: { name: 'model', kind: 'LINK', required: true, dataType: 'MODEL' },
        clip: { name: 'clip', kind: 'LINK', required: true, dataType: 'CLIP' },
      },
      outputs: [],
    });
    expect(loraPorts).toEqual([
      { field: 'model', dataType: 'MODEL', connected: false },
      { field: 'clip', dataType: 'CLIP', connected: false },
    ]);

    const dup = duplicateNodeInGraph(added.graph, added.positions, added.nodeId)!;
    expect(dup.nodeId).not.toBe(added.nodeId);
    expect(dup.positions[dup.nodeId].x).toBe(244);

    const deleted = deleteNodeFromGraph(dup.graph, dup.positions, '30');
    expect(deleted.ok).toBe(true);
    if (deleted.ok) {
      expect(deleted.graph['30']).toBeUndefined();
      expect(deleted.graph['40'].inputs.positive).toBeUndefined();
    }

    const single = { '1': sampleGraph['1'] };
    expect(deleteNodeFromGraph(single, {}, '1').ok).toBe(false);
  });

  it('validates port compatibility and cycles on connect, and supports disconnect + undo/redo coalescing', () => {
    expect(arePortTypesCompatible('MODEL', 'MODEL')).toBe(true);
    expect(arePortTypesCompatible('MODEL', 'IMAGE')).toBe(false);
    expect(wouldCreateCycle(sampleGraph, '40', '30')).toBe(true);

    const badType = connectEdgeInGraph(sampleGraph, {
      sourceId: '30', sourceSlot: 0, targetId: '40', targetField: 'model', sourceType: 'CONDITIONING', targetType: 'MODEL',
    });
    expect(badType.ok).toBe(false);

    const badCycle = connectEdgeInGraph(sampleGraph, {
      sourceId: '40', sourceSlot: 0, targetId: '30', targetField: 'clip', sourceType: 'ANY', targetType: 'ANY',
    });
    expect(badCycle.ok).toBe(false);

    const ok = connectEdgeInGraph(sampleGraph, {
      sourceId: '30', sourceSlot: 0, targetId: '40', targetField: 'negative', sourceType: 'CONDITIONING', targetType: 'CONDITIONING',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.graph['40'].inputs.negative).toEqual(['30', 0]);
      const cut = disconnectEdgeInGraph(ok.graph, '40', 'negative');
      expect(cut['40'].inputs.negative).toBeUndefined();
    }

    let hist = emptyHistory();
    const s1 = { graph: sampleGraph, mapping: {}, positions: {} };
    const s2 = { graph: structuredClone(sampleGraph), mapping: {}, positions: {} };
    s2.graph['30'].inputs.text = 'edit 1';
    const s3 = { graph: structuredClone(sampleGraph), mapping: {}, positions: {} };
    s3.graph['30'].inputs.text = 'edit 2';

    hist = pushHistory(hist, s1, { coalesceKey: 'input:30:text', now: 1000 });
    hist = pushHistory(hist, s2, { coalesceKey: 'input:30:text', now: 1200 });
    expect(hist.past).toHaveLength(1);
    const undone = stepUndo(hist, s3)!;
    expect(undone.snapshot.graph['30'].inputs.text).toBe('old prompt');
    const redone = stepRedo(undone.history, undone.snapshot)!;
    expect(redone.snapshot.graph['30'].inputs.text).toBe('edit 2');
  });
});

describe('CanvasTab SSR rendering', () => {
  const call = vi.fn<StudioClient>();

  function renderCanvas(mode: 'manual' | 'http' | 'template') {
    const registry = createDefaultRegistry();
    if (mode === 'http') {
      registry.backends.push({ id: 'local', name: 'Local', type: 'http_comfy', enabled: true, base_url: 'http://127.0.0.1:8188' });
      registry.settings.active_backend_id = 'local';
    }
    if (mode === 'template') {
      registry.workflows.unshift({
        id: 'tpl_test', name: '模板测试', engine_id: 'universal_comfy', mode: 'template', preset_key: 'raw',
      });
    }
    const active = registry.backends.find(({ id }) => id === registry.settings.active_backend_id)!;
    const data: StudioBootstrap = {
      registry,
      active_backend: active,
      backend_status: null,
      inventory: emptyBackendInventory(),
      counts: { backends: registry.backends.length, engines: registry.engines.length, workflows: registry.workflows.length, styles: registry.styles.length },
    };
    const draft = initialOrder(registry);
    return renderToStaticMarkup(createElement(CanvasTab, {
      data, draft, call, queue: new ThumbnailQueue(call), copy: vi.fn(), global: false,
      backendChanging: false, refreshing: false, retryBootstrap: vi.fn().mockResolvedValue(true),
      saveSettings: vi.fn().mockResolvedValue(true), saveBackend: vi.fn(), probeBackend: vi.fn(),
      openLaunchPage: vi.fn(), onBackendAction: vi.fn(), persist: vi.fn(), notify: vi.fn(),
      openOriginal: vi.fn(), openGallery: vi.fn(), openManage: vi.fn(),
    }));
  }

  it('renders cleanly for manual, http_comfy and template workflow modes', () => {
    const manualHtml = renderCanvas('manual');
    expect(manualHtml).toContain('运行画布');
    expect(manualHtml).toContain('打开原版 ComfyUI');
    expect(manualHtml).toContain('导入 JSON / PNG');

    const httpHtml = renderCanvas('http');
    expect(httpHtml).toContain('在线探测');
    expect(httpHtml).toContain('从下单台同步参数');

    const tplHtml = renderCanvas('template');
    expect(tplHtml).toContain('克隆为自定义节点图');
    expect(tplHtml).toContain('模板只读');
  });
});

describe('canvas wheel zoom gating', () => {
  it('scrolls page when inactive, zooms when clicked active or holding Ctrl/Meta', () => {
    const base = { x: 100, y: 50, zoom: 1 };
    const rect = { left: 20, top: 10 };

    const plainPrevent = vi.fn();
    const plain = handleCanvasWheelEvent(
      { ctrlKey: false, metaKey: false, clientX: 220, clientY: 110, deltaY: -100, preventDefault: plainPrevent },
      rect,
      base,
      false,
    );
    expect(plainPrevent).not.toHaveBeenCalled();
    expect(plain).toEqual({ handled: false, next: null });

    const activePrevent = vi.fn();
    const activeZoomed = handleCanvasWheelEvent(
      { ctrlKey: false, metaKey: false, clientX: 220, clientY: 110, deltaY: -100, preventDefault: activePrevent },
      rect,
      base,
      true,
    );
    expect(activePrevent).toHaveBeenCalledTimes(1);
    expect(activeZoomed.handled).toBe(true);
    expect(activeZoomed.next).not.toBeNull();
    expect(activeZoomed.next!.zoom).toBeGreaterThan(base.zoom);
    expect(activeZoomed.next!.x).toBe(Math.round(200 - (200 - 100) * (activeZoomed.next!.zoom / base.zoom)));
    expect(activeZoomed.next!.y).toBe(Math.round(100 - (100 - 50) * (activeZoomed.next!.zoom / base.zoom)));

    const clampedPrevent = vi.fn();
    const clamped = handleCanvasWheelEvent(
      { ctrlKey: false, metaKey: false, clientX: 220, clientY: 110, deltaY: -100, preventDefault: clampedPrevent },
      rect,
      { x: 0, y: 0, zoom: 2 },
      true,
    );
    expect(clampedPrevent).toHaveBeenCalledTimes(1);
    expect(clamped).toEqual({ handled: true, next: null });

    const ctrlPrevent = vi.fn();
    const ctrlZoomed = handleCanvasWheelEvent(
      { ctrlKey: true, metaKey: false, clientX: 220, clientY: 110, deltaY: -100, preventDefault: ctrlPrevent },
      rect,
      base,
      false,
    );
    expect(ctrlPrevent).toHaveBeenCalledTimes(1);
    expect(ctrlZoomed.handled).toBe(true);
    expect(ctrlZoomed.next!.zoom).toBeGreaterThan(base.zoom);

    expect(computeWheelZoomViewport(base, 200, 100, 0, true)).toBeNull();
    expect(computeWheelZoomViewport(base, 200, 100, -100, false)).toBeNull();
  });
});

describe('L3 PNG workflow fallback, UI format conversion and groups', () => {
  it('extracts workflow fallback from PNG when prompt chunk is absent and prefers prompt when both exist', async () => {
    const enc = new TextEncoder();
    const uiChunk = makePngChunk('tEXt', enc.encode('workflow\0{"nodes":[],"links":[]}'));
    const apiChunk = makePngChunk('tEXt', enc.encode('prompt\0{"1":{"class_type":"SaveImage","inputs":{}}}'));

    const uiOnly = await extractComfyFromPng(makeSyntheticPng([uiChunk]));
    expect(uiOnly.kind).toBe('ui');

    const both = await extractComfyFromPng(makeSyntheticPng([uiChunk, apiChunk]));
    expect(both.kind).toBe('api');
  });

  it('converts ComfyUI UI JSON (Reroute, Note, mode=4 bypass, control_after_generate) and round-trips cleanly', () => {
    const kSamplerDef = {
      class_type: 'KSampler', display_name: 'K 采样器',
      inputs: {
        model: { name: 'model', kind: 'LINK' as const, required: true, dataType: 'MODEL' },
        positive: { name: 'positive', kind: 'LINK' as const, required: true, dataType: 'CONDITIONING' },
        negative: { name: 'negative', kind: 'LINK' as const, required: true, dataType: 'CONDITIONING' },
        latent_image: { name: 'latent_image', kind: 'LINK' as const, required: true, dataType: 'LATENT' },
        seed: { name: 'seed', kind: 'INT' as const, required: true, dataType: 'INT' },
        steps: { name: 'steps', kind: 'INT' as const, required: true, dataType: 'INT' },
        cfg: { name: 'cfg', kind: 'FLOAT' as const, required: true, dataType: 'FLOAT' },
        sampler_name: { name: 'sampler_name', kind: 'COMBO' as const, required: true, dataType: 'COMBO', options: ['euler'] },
        scheduler: { name: 'scheduler', kind: 'COMBO' as const, required: true, dataType: 'COMBO', options: ['simple'] },
        denoise: { name: 'denoise', kind: 'FLOAT' as const, required: true, dataType: 'FLOAT' },
      },
      outputs: [{ name: 'LATENT', type: 'LATENT' }],
    };

    const uiJson = {
      nodes: [
        { id: 1, type: 'UNETLoader', pos: [40, 60] as [number, number], outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }], widgets_values: ['u.safetensors'] },
        { id: 2, type: 'LoraLoader', pos: [260, 60] as [number, number], mode: 4, inputs: [{ name: 'model', type: 'MODEL', link: 1 }], outputs: [{ name: 'MODEL', type: 'MODEL', links: [2] }] },
        { id: 9, type: 'Reroute', pos: [460, 60] as [number, number], inputs: [{ name: '', type: '*', link: 2 }], outputs: [{ name: '', type: 'MODEL', links: [3] }] },
        { id: 10, type: 'Note', pos: [40, 300] as [number, number], widgets_values: ['说明'] },
        {
          id: 40, type: 'KSampler', pos: [620, 80] as [number, number],
          inputs: [{ name: 'model', type: 'MODEL', link: 3 }],
          outputs: [{ name: 'LATENT', type: 'LATENT', links: [] }],
          widgets_values: [777, 'randomize', 12, 1.5, 'euler', 'simple', 0.9],
        },
        { id: 99, type: 'UnknownCustomNode', pos: [900, 80] as [number, number], widgets_values: ['a', 'b'] },
      ],
      links: [
        [1, 1, 0, 2, 0, 'MODEL'],
        [2, 2, 0, 9, 0, 'MODEL'],
        [3, 9, 0, 40, 0, 'MODEL'],
      ],
      groups: [{ title: '采样组', bounding: [20, 20, 800, 400] as [number, number, number, number], color: '#3f7f67' }],
    };

    const converted = convertUiWorkflowToApi(uiJson, { KSampler: kSamplerDef });
    expect(converted.graph['9']).toBeUndefined();
    expect(converted.graph['10']).toBeUndefined();
    expect(converted.graph['2']._meta?.studio_bypassed).toBe(true);
    expect(converted.graph['40'].inputs.model).toEqual(['2', 0]);
    expect(converted.graph['40'].inputs.seed).toBe(777);
    expect(converted.graph['40'].inputs.steps).toBe(12);
    expect(converted.graph['40'].inputs.cfg).toBe(1.5);
    expect(converted.graph['40'].inputs.denoise).toBe(0.9);
    expect(converted.positions['40']).toEqual({ x: 620, y: 80 });
    expect(converted.groups[0]).toMatchObject({ title: '采样组', color: 'emerald' });
    expect(converted.warnings.some((w) => w.includes('UnknownCustomNode'))).toBe(true);

    const exportedUi = exportApiGraphToUiWorkflow(converted.graph, converted.positions, converted.groups, { KSampler: kSamplerDef });
    const roundTripped = convertUiWorkflowToApi(exportedUi, { KSampler: kSamplerDef });
    expect(roundTripped.graph['40'].inputs.model).toEqual(['2', 0]);
    expect(roundTripped.graph['40'].inputs.seed).toBe(777);
    expect(roundTripped.graph['40'].inputs.steps).toBe(12);
    expect(roundTripped.positions['40']).toEqual({ x: 620, y: 80 });
    expect(roundTripped.groups[0].title).toBe('采样组');

    const cleanApi = exportCleanApiGraph(converted.graph);
    expect(cleanApi['2']).toBeUndefined();
    expect(cleanApi['40'].inputs.model).toEqual(['1', 0]);

    // P1-09: PrimitiveNode -> Reroute -> consumer propagates literal value
    const primUi = {
      nodes: [
        { id: 1, type: 'PrimitiveNode', pos: [0, 0] as [number, number], outputs: [{ name: 'INT', type: 'INT', links: [1] }], widgets_values: [42] },
        { id: 2, type: 'Reroute', pos: [100, 0] as [number, number], inputs: [{ name: '', type: '*', link: 1 }], outputs: [{ name: '', type: 'INT', links: [2] }] },
        { id: 40, type: 'KSampler', pos: [240, 0] as [number, number], inputs: [{ name: 'seed', type: 'INT', link: 2 }], widgets_values: [0, 'fixed', 16, 2.5, 'euler', 'simple', 0.8] },
      ],
      links: [
        [1, 1, 0, 2, 0, 'INT'],
        [2, 2, 0, 40, 0, 'INT'],
      ],
    };
    const primApi = convertUiWorkflowToApi(primUi, { KSampler: kSamplerDef });
    expect(primApi.graph['40'].inputs.seed).toBe(42);
    expect(primApi.graph['40'].inputs.steps).toBe(16);
    expect(primApi.graph['40'].inputs.cfg).toBe(2.5);

    // P1-08: linked seed widget round-trips without shifting subsequent parameters
    const linkedGraph: ComfyGraph = {
      '1': { class_type: 'UNETLoader', inputs: { unet_name: 'u.safetensors' } },
      '40': { class_type: 'KSampler', inputs: { model: ['1', 0], seed: ['1', 0], steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } },
    };
    const linkedUi = exportApiGraphToUiWorkflow(linkedGraph, {}, [], { KSampler: kSamplerDef });
    const reimportedLinked = convertUiWorkflowToApi(linkedUi, { KSampler: kSamplerDef });
    expect(reimportedLinked.graph['40'].inputs.seed).toEqual(['1', 0]);
    expect(reimportedLinked.graph['40'].inputs.steps).toBe(20);
    expect(reimportedLinked.graph['40'].inputs.cfg).toBe(7);

    // P1-07: duplicate IDs rejected by preflight validator
    expect(() => validateUiWorkflowLimits({
      nodes: [{ id: 1, type: 'SaveImage' }, { id: 1, type: 'SaveImage' }],
      links: [],
    })).toThrow(/重复节点 ID/);

    // R2-P1-06: Primitive fan-out hitting 900 KiB expanded budget throws before serialization
    const bigPrim = 'A'.repeat(40_000);
    const fanOutNodes = Array.from({ length: 25 }, (_, i) => ({
      id: i + 10, type: 'CLIPTextEncode', inputs: [{ name: 'text', type: 'STRING', link: i + 1 }],
    }));
    const fanOutLinks = Array.from({ length: 25 }, (_, i) => [i + 1, 1, 0, i + 10, 0, 'STRING']);
    expect(() => convertUiWorkflowToApi({
      nodes: [{ id: 1, type: 'PrimitiveNode', widgets_values: [bigPrim] }, ...fanOutNodes],
      links: fanOutLinks,
    }, {})).toThrow(/900 KiB/);

    // R2-P1-07 & R2-P1-08: unsupported mode=4 flagged; external omitted linked widget & increment seed control preserved
    const extUi = {
      nodes: [
        { id: 1, type: 'UNETLoader', outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }], widgets_values: ['u.safetensors'] },
        { id: 2, type: 'CustomBypassTarget', mode: 4, widgets_values: [] },
        {
          id: 40, type: 'KSampler',
          inputs: [{ name: 'model', type: 'MODEL', link: 1 }, { name: 'seed', type: 'INT', link: 2 }],
          widgets_values: [15, 3.5, 'euler', 'simple', 0.7],
        },
        { id: 3, type: 'PrimitiveNode', outputs: [{ name: 'INT', type: 'INT', links: [2] }], widgets_values: [99] },
        {
          id: 41, type: 'KSampler',
          widgets_values: [555, 'increment', 20, 4.0, 'euler', 'simple', 1.0],
        },
      ],
      links: [[1, 1, 0, 40, 0, 'MODEL'], [2, 3, 0, 40, 1, 'INT']],
    };
    const extApi = convertUiWorkflowToApi(extUi, { KSampler: kSamplerDef });
    expect(extApi.unsupportedBypassNodes).toEqual([{ id: '2', classType: 'CustomBypassTarget' }]);
    expect(extApi.graph['40'].inputs.seed).toBe(99);
    expect(extApi.graph['40'].inputs.steps).toBe(15);
    expect(extApi.graph['40'].inputs.cfg).toBe(3.5);
    expect(extApi.graph['41']._meta?.studio_seed_control).toBe('increment');
    const reExported = exportApiGraphToUiWorkflow(extApi.graph, {}, [], { KSampler: kSamplerDef });
    const node41 = reExported.nodes.find((n) => n.id === 41);
    expect(node41?.widgets_values?.[0]).toBe(555);
    expect(node41?.widgets_values?.[1]).toBe('increment');

    // R2-P1-09: safe-integer boundary does not hang nextNodeId or exportApiGraphToUiWorkflow
    const boundaryGraph: ComfyGraph = {
      [String(Number.MAX_SAFE_INTEGER)]: { class_type: 'SaveImage', inputs: {} },
    };
    const allocated = nextNodeId(boundaryGraph);
    expect(allocated).toBe('1');
    const boundaryExport = exportApiGraphToUiWorkflow(boundaryGraph, {}, [], {});
    expect(boundaryExport.nodes[0].id).toBe(1);
  });

  it('falls back to valid workflow chunk after nonempty invalid prompt object', async () => {
    const enc = new TextEncoder();
    const badPrompt = makePngChunk('tEXt', enc.encode('prompt\0{"metadata":"not an API graph"}'));
    const goodWorkflow = makePngChunk('tEXt', enc.encode('workflow\0{"nodes":[],"links":[]}'));
    const extracted = await extractComfyFromPng(makeSyntheticPng([badPrompt, goodWorkflow]));
    expect(extracted.kind).toBe('ui');
  });

  it('supports node group creation, membership detection, fit, delete, undo/redo, clamping and mapping prune', () => {
    const positions = { '1': { x: 40, y: 80 }, '30': { x: 360, y: 80 }, '51': { x: 1600, y: 80 } };
    const created = createGroupFromSelection(sampleGraph, positions, ['1', '30'], [], { x: 0, y: 0 });
    expect(nodesInsideGroup(created, sampleGraph, positions)).toEqual(['1', '30']);

    const widened = { ...created, width: 1200, height: 600 };
    const fitted = fitGroupToMembers(widened, sampleGraph, positions)!;
    expect(fitted.width).toBeLessThan(widened.width);
    expect(deleteGroupFromList([created], created.id)).toEqual([]);

    const far = createGroupFromSelection(sampleGraph, { '1': { x: 0, y: 0 }, '51': { x: 12000, y: 0 } }, ['1', '51'], [], { x: 0, y: 0 });
    expect(far.width).toBeLessThanOrEqual(MAX_GROUP_DIMENSION);

    const pruned = pruneMappingForDeletedNode({ prompt_node_id: '30', prompt_field: 'text', seed_node_id: '40', seed_field: 'seed' }, '30');
    expect(pruned.prompt_node_id).toBeUndefined();
    expect(pruned.prompt_field).toBeUndefined();
    expect(pruned.seed_node_id).toBe('40');

    let hist = emptyHistory();
    hist = pushHistory(hist, { graph: sampleGraph, mapping: {}, positions, groups: [] });
    const undone = stepUndo(hist, { graph: sampleGraph, mapping: {}, positions, groups: [created] })!;
    expect(undone.snapshot.groups).toEqual([]);
    const redone = stepRedo(undone.history, undone.snapshot)!;
    expect(redone.snapshot.groups).toEqual([created]);
  });
});
