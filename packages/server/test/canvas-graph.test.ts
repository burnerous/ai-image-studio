import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { compileGraphForExecution, hasBypassedNodes } from '../src/canvas/bypass.js';
import { WorkflowLayoutStore } from '../src/canvas/layouts.js';
import { ObjectInfoCache, normalizeObjectInfoEntry } from '../src/canvas/objectInfo.js';
import { buildClonedComfyWorkflow, expandTemplateWorkflow } from '../src/canvas/templateGraph.js';
import { createDefaultRegistry } from '../src/defaults.js';
import { mergePresetPack } from '../src/presets-pack.js';
import { createStudioServer } from '../src/server.js';
import type { ComfyGraph } from '../src/schema.js';
import { temporaryDirectory } from './fixtures.js';

describe('WorkflowLayoutStore', () => {
  const temp = temporaryDirectory();

  it('persists, reloads and deletes layout coordinates independently from registry', async () => {
    const store = new WorkflowLayoutStore(temp());
    expect(await store.get('starter_t2i')).toBeNull();

    const saved = await store.save('starter_t2i', {
      viewport: { x: -40, y: 20, zoom: 0.9 },
      nodes: { '1': { x: 100, y: 120 }, '2': { x: 420, y: 120 } },
    });
    expect(saved.nodes['1']).toEqual({ x: 100, y: 120 });
    expect(saved.viewport?.zoom).toBe(0.9);
    expect(await store.get('starter_t2i')).toEqual(saved);

    expect(await store.delete('starter_t2i')).toBe(true);
    expect(await store.delete('starter_t2i')).toBe(false);
    expect(await store.get('starter_t2i')).toBeNull();
  });

  it('rejects oversized node counts', async () => {
    const store = new WorkflowLayoutStore(temp());
    const nodes: Record<string, { x: number; y: number }> = {};
    for (let i = 0; i < 501; i++) nodes[String(i)] = { x: i, y: i };
    await expect(store.save('starter_t2i', { nodes })).rejects.toThrow(/最多保存/);
  });

  it('persists sidecar node groups, rejects invalid dimensions or >64 groups, and stays compatible without groups', async () => {
    const store = new WorkflowLayoutStore(temp());
    const saved = await store.save('starter_t2i', {
      nodes: { '1': { x: 10, y: 20 } },
      groups: [{ id: 'grp_1', title: '采样区', x: 0, y: 0, width: 420, height: 300, color: 'emerald' }],
    });
    expect(saved.groups).toEqual([{ id: 'grp_1', title: '采样区', x: 0, y: 0, width: 420, height: 300, color: 'emerald' }]);
    expect((await store.get('starter_t2i'))?.groups).toHaveLength(1);

    await expect(store.save('starter_t2i', {
      nodes: {},
      groups: [{ id: 'bad', title: '太小', x: 0, y: 0, width: 40, height: 20, color: 'slate' }],
    })).rejects.toThrow();

    const tooMany = Array.from({ length: 65 }, (_, i) => ({
      id: `g_${i}`, title: `G${i}`, x: 0, y: 0, width: 200, height: 150, color: 'blue' as const,
    }));
    await expect(store.save('starter_t2i', { nodes: {}, groups: tooMany })).rejects.toThrow();

    const plain = await store.save('starter_plain', { nodes: { '1': { x: 5, y: 5 } } });
    expect(plain.groups).toBeUndefined();
  });
});

describe('template expansion and cloning', () => {
  it('expands a Krea-2 template workflow with override LoRAs and character LoRAs', () => {
    const registry = createDefaultRegistry();
    mergePresetPack(registry, 'krea2_advanced', false);
    const workflow = registry.workflows.find((item) => item.id === 'krea2_baieguang');
    expect(workflow?.mode).toBe('template');
    if (!workflow || workflow.mode !== 'template') return;
    const engine = registry.engines.find((item) => item.id === workflow.engine_id)!;
    const style = registry.styles.find((item) => item.id === 'style_baieguang')!;

    const expanded = expandTemplateWorkflow(workflow, engine, {
      style: { ...style, override_loras: [{ name: 'style/custom.safetensors', strength_model: 0.7, strength_clip: 0.7 }] },
      aspect: '16:9',
      characters: [{ name: 'Alice', lora_rel: '角色lora/alice.safetensors', strength: 0.85 }],
      prompt: 'moonlit castle',
      seed: 123,
    });

    expect(expanded.graph['10'].class_type).toBe('LoraLoader');
    expect(expanded.graph['10'].inputs.lora_name).toBe('style/custom.safetensors');
    expect(expanded.graph['11'].inputs.lora_name).toBe('角色lora/alice.safetensors');
    expect(expanded.graph['30'].inputs.clip).toEqual(['11', 1]);
    expect(expanded.graph['40'].inputs.model).toEqual(['11', 0]);
    expect(expanded.graph['40'].inputs.seed).toBe(123);
    expect(expanded.graph['42'].inputs.noise_seed).toBe(124);
    expect(expanded.node_mapping.lora_chain_anchor_id).toBe('11');
    expect(expanded.node_mapping.save_node_id).toBe('51');

    const cloned = buildClonedComfyWorkflow(registry, 'krea2_baieguang', { seed: 9 });
    expect(cloned.mode).toBe('comfy_api');
    expect(cloned.id).toBe('krea2_baieguang_custom');
    expect(cloned.raw_api_json['40'].inputs.seed).toBe(9);

    // P2-06: 25 LoRAs must skip reserved node IDs (30, 31, 32, 40, ...)
    const manyChars = Array.from({ length: 25 }, (_, i) => ({
      name: `C${i}`, lora_rel: `角色lora/c${i}.safetensors`, strength: 0.8,
    }));
    const manyExpanded = expandTemplateWorkflow(workflow, engine, { characters: manyChars, prompt: 'many' });
    expect(manyExpanded.graph['30'].class_type).toBe('CLIPTextEncode');
    expect(manyExpanded.graph['31'].class_type).toBe('ConditioningZeroOut');
    expect(manyExpanded.graph['32'].class_type).toBe('EmptyLatentImage');
    expect(manyExpanded.graph['40'].class_type).toBe('KSampler');
    expect(manyExpanded.graph['50'].class_type).toMatch(/^VAEDecode/);
    expect(manyExpanded.graph['51'].class_type).toBe('SaveImage');
    const loraNodes = Object.values(manyExpanded.graph).filter((n) => n.class_type === 'LoraLoader');
    expect(loraNodes.length).toBeGreaterThanOrEqual(25);
  });
});

describe('bypass compilation', () => {
  it('short-circuits single and chained bypassed passthrough nodes', () => {
    const graph: ComfyGraph = {
      '1': { class_type: 'UNETLoader', inputs: { unet_name: 'u.safetensors' } },
      '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'c.safetensors' } },
      '3': { class_type: 'VAELoader', inputs: { vae_name: 'v.safetensors' } },
      '10': {
        class_type: 'LoraLoader',
        inputs: { model: ['1', 0], clip: ['2', 0], lora_name: 'a.safetensors', strength_model: 1, strength_clip: 1 },
        _meta: { studio_bypassed: true },
      },
      '30': { class_type: 'CLIPTextEncode', inputs: { text: 'cat', clip: ['10', 1] } },
      '40': { class_type: 'KSampler', inputs: { model: ['10', 0], positive: ['30', 0], negative: ['30', 0], latent_image: ['32', 0], seed: 1, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } },
      '32': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
      '41': { class_type: 'LatentUpscaleBy', inputs: { samples: ['40', 0], upscale_method: 'bicubic', scale_by: 1.4 }, _meta: { studio_bypassed: true } },
      '42': { class_type: 'KSamplerAdvanced', inputs: { model: ['10', 0], positive: ['30', 0], negative: ['30', 0], latent_image: ['41', 0], add_noise: 'enable', noise_seed: 2, steps: 10, cfg: 1, sampler_name: 'euler', scheduler: 'simple', start_at_step: 7, end_at_step: 10000, return_with_leftover_noise: 'disable' }, _meta: { studio_bypassed: true } },
      '50': { class_type: 'VAEDecode', inputs: { samples: ['42', 0], vae: ['3', 0] } },
      '51': { class_type: 'SaveImage', inputs: { images: ['50', 0], filename_prefix: 'out' } },
    };

    expect(hasBypassedNodes(graph)).toBe(true);
    const compiled = compileGraphForExecution(graph);
    expect(compiled.bypassedNodeIds.sort()).toEqual(['10', '41', '42']);
    expect(compiled.graph['10']).toBeUndefined();
    expect(compiled.graph['41']).toBeUndefined();
    expect(compiled.graph['42']).toBeUndefined();
    expect(compiled.graph['30'].inputs.clip).toEqual(['2', 0]);
    expect(compiled.graph['40'].inputs.model).toEqual(['1', 0]);
    expect(compiled.graph['50'].inputs.samples).toEqual(['40', 0]);
    expect(hasBypassedNodes(compiled.graph)).toBe(false);
    // Original graph remains untouched
    expect(graph['10']._meta?.studio_bypassed).toBe(true);
  });

  it('rejects bypassing SaveImage nodes', () => {
    const graph: ComfyGraph = {
      '50': { class_type: 'VAEDecode', inputs: {} },
      '51': { class_type: 'SaveImage', inputs: { images: ['50', 0] }, _meta: { studio_bypassed: true } },
    };
    expect(() => compileGraphForExecution(graph)).toThrow(/不能绕过/);
  });
});

describe('ObjectInfoCache', () => {
  it('normalizes classic and COMBO object_info schemas and degrades gracefully offline', async () => {
    const normalized = normalizeObjectInfoEntry('KSampler', {
      display_name: 'KSampler',
      input: {
        required: {
          model: ['MODEL'],
          seed: ['INT', { min: 0, max: 99999, default: 1 }],
          sampler_name: [['euler', 'dpmpp_2m']],
          scheduler: ['COMBO', { options: ['simple', 'karras'], default: 'simple' }],
        },
      },
      output: ['LATENT'],
      output_name: ['LATENT'],
    });
    expect(normalized?.inputs.sampler_name).toMatchObject({ kind: 'COMBO', options: ['euler', 'dpmpp_2m'] });
    expect(normalized?.inputs.scheduler).toMatchObject({ kind: 'COMBO', options: ['simple', 'karras'], defaultValue: 'simple' });
    expect(normalized?.inputs.seed).toMatchObject({ kind: 'INT', min: 0, max: 99999 });
    expect(normalized?.outputs).toEqual([{ name: 'LATENT', type: 'LATENT' }]);

    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'));
    const cache = new ObjectInfoCache(fetchImpl);
    const offline = await cache.fetchDefs({ backendId: 'b', baseUrl: 'http://127.0.0.1:8188', classTypes: ['KSampler'] });
    expect(offline.offline).toBe(true);
    expect(offline.defs.KSampler?.class_type).toBe('KSampler');

    const offlineCatalog = await cache.searchNodes({ backendId: 'b', baseUrl: '', query: 'lora', category: 'loaders' });
    expect(offlineCatalog.offline).toBe(true);
    expect(offlineCatalog.items.some((item) => item.class_type === 'LoraLoader')).toBe(true);

    const onlineFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      CustomBlur: { display_name: 'Custom Blur', category: 'image/post', input: { required: { image: ['IMAGE'] } }, output: ['IMAGE'] },
      KSampler: { display_name: 'KSampler', category: 'sampling', input: { required: {} }, output: ['LATENT'] },
    }), { status: 200 }));
    const onlineCache = new ObjectInfoCache(onlineFetch);
    const onlineRes = await onlineCache.searchNodes({ backendId: 'b', baseUrl: 'http://127.0.0.1:8188', query: 'blur' });
    expect(onlineRes.offline).toBe(false);
    expect(onlineRes.items.map((item) => item.class_type)).toEqual(['CustomBlur']);

    const hugeFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      HugeNode: {
        display_name: 'D'.repeat(1000),
        category: 'c'.repeat(1000),
        input: { required: {} },
        output: ['IMAGE'],
        output_name: ['O'.repeat(1000)],
      },
    }), { status: 200 }));
    const hugeCache = new ObjectInfoCache(hugeFetch);
    const hugeRes = await hugeCache.searchNodes({ backendId: 'b', baseUrl: 'http://127.0.0.1:8188', query: 'huge' });
    expect(hugeRes.items[0].display_name.length).toBeLessThanOrEqual(160);
    expect(hugeRes.items[0].category.length).toBeLessThanOrEqual(160);
    expect(hugeRes.items[0].outputs[0].name.length).toBeLessThanOrEqual(80);

    // Aggregate catalog byte budget truncates large multi-item payloads well under MCP limits.
    const manyObj: Record<string, unknown> = {};
    for (let i = 0; i < 80; i++) {
      manyObj[`N${i}`] = {
        display_name: `D${i}_${'X'.repeat(160)}`,
        category: `cat/${'Y'.repeat(160)}`,
        input: { required: {} },
        output: Array.from({ length: 12 }, () => 'IMAGE'),
        output_name: Array.from({ length: 12 }, (_, j) => `O${j}_${'Z'.repeat(80)}`),
      };
    }
    const manyCache = new ObjectInfoCache(vi.fn<typeof fetch>(async () => new Response(JSON.stringify(manyObj), { status: 200 })));
    const manyRes = await manyCache.searchNodes({ backendId: 'b', baseUrl: 'http://127.0.0.1:8188', limit: 80 });
    expect(Buffer.byteLength(JSON.stringify(manyRes), 'utf8')).toBeLessThan(550 * 1024);
  });
});

describe('MCP canvas graph tools', () => {
  const temp = temporaryDirectory();

  it('clones templates, cleans sidecar layouts on delete, and returns executable_graph for bypassed workflows', async () => {
    const server = await createStudioServer({ dataDir: temp() });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'canvas-graph-test', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      await client.callTool({ name: 'studio_install_preset_pack', arguments: { packId: 'krea2_advanced' } });

      const expanded = await client.callTool({ name: 'studio_canvas_expand_template', arguments: { workflowId: 'krea2_baieguang' } });
      expect(expanded.isError).not.toBe(true);

      const cloned = await client.callTool({ name: 'studio_canvas_clone_template', arguments: { workflowId: 'krea2_baieguang', id: 'custom_bg' } });
      expect(cloned.isError).not.toBe(true);
      const workflow = (cloned.structuredContent as { workflow: Extract<import('../src/schema.js').Workflow, { mode: 'comfy_api' }> }).workflow;

      await client.callTool({
        name: 'studio_canvas_save_layout',
        arguments: { workflowId: 'custom_bg', layout: { nodes: { '1': { x: 10, y: 20 } } } },
      });

      const bypassedWorkflow = structuredClone(workflow);
      bypassedWorkflow.raw_api_json['41']._meta = { studio_bypassed: true };
      bypassedWorkflow.raw_api_json['42']._meta = { studio_bypassed: true };
      await client.callTool({ name: 'studio_save_workflow', arguments: { workflow: bypassedWorkflow, overwrite: true } });

      const fetched = await client.callTool({ name: 'studio_get_workflow', arguments: { id: 'custom_bg' } });
      const executable = (fetched.structuredContent as { executable_graph?: ComfyGraph }).executable_graph;
      expect(executable).toBeDefined();
      expect(executable?.['41']).toBeUndefined();
      expect(executable?.['50'].inputs.samples).toEqual(['40', 0]);

      await client.callTool({ name: 'studio_delete_workflow', arguments: { id: 'custom_bg' } });
      const layoutAfter = await client.callTool({ name: 'studio_canvas_get_layout', arguments: { workflowId: 'custom_bg' } });
      expect((layoutAfter.structuredContent as { layout: unknown }).layout).toBeNull();

      // P2-05: layout save rejects nonexistent workflow IDs
      const orphanLayout = await client.callTool({
        name: 'studio_canvas_save_layout',
        arguments: { workflowId: 'custom_bg', layout: { nodes: { '1': { x: 0, y: 0 } } } },
      });
      expect(orphanLayout.isError).toBe(true);

      // P1-03: saving a workflow with a non-allowlisted bypassed node is rejected
      const badBypass = structuredClone(workflow);
      badBypass.id = 'bad_bypass_wf';
      badBypass.raw_api_json['30']._meta = { studio_bypassed: true };
      const badSave = await client.callTool({ name: 'studio_save_workflow', arguments: { workflow: badBypass, overwrite: true } });
      expect(badSave.isError).toBe(true);

      // P1-05: oversized workflow with bypassed node remains readable via studio_get_workflow
      const largeWorkflow = structuredClone(workflow);
      largeWorkflow.id = 'large_bypass_wf';
      largeWorkflow.raw_api_json['30'].inputs.text = 'x'.repeat(600_000);
      largeWorkflow.raw_api_json['41']._meta = { studio_bypassed: true };
      largeWorkflow.raw_api_json['42']._meta = { studio_bypassed: true };
      const largeSave = await client.callTool({ name: 'studio_save_workflow', arguments: { workflow: largeWorkflow, overwrite: true } });
      expect(largeSave.isError).not.toBe(true);
      const largeGet = await client.callTool({ name: 'studio_get_workflow', arguments: { id: 'large_bypass_wf' } });
      expect(largeGet.isError).not.toBe(true);
      expect(largeGet.structuredContent).toMatchObject({ executable_graph_omitted: true });
      expect((largeGet.structuredContent as { workflow: { id: string } }).workflow.id).toBe('large_bypass_wf');

      // P2-I: studio_import_comfy_api rejects unsupported bypass markers consistently with save
      const badImportGraph = structuredClone(workflow.raw_api_json);
      badImportGraph['30']._meta = { studio_bypassed: true };
      const badImport = await client.callTool({
        name: 'studio_import_comfy_api',
        arguments: {
          id: 'bad_import_wf', name: 'Bad Import', engine_id: workflow.engine_id,
          node_mapping: workflow.node_mapping, raw_api_json: JSON.stringify(badImportGraph), overwrite: true,
        },
      });
      expect(badImport.isError).toBe(true);

      // P2-D: concurrent delete and save_layout serialize atomically without leaving ghost layouts
      const raceWf = structuredClone(workflow);
      raceWf.id = 'race_layout_wf';
      await client.callTool({ name: 'studio_save_workflow', arguments: { workflow: raceWf, overwrite: true } });
      await Promise.all([
        client.callTool({ name: 'studio_delete_workflow', arguments: { id: 'race_layout_wf' } }),
        client.callTool({ name: 'studio_canvas_save_layout', arguments: { workflowId: 'race_layout_wf', layout: { nodes: { '1': { x: 5, y: 5 } } } } }),
      ]);
      const raceLayout = await client.callTool({ name: 'studio_canvas_get_layout', arguments: { workflowId: 'race_layout_wf' } });
      expect((raceLayout.structuredContent as { layout: unknown }).layout).toBeNull();
    } finally {
      await client.close();
      await server.close();
    }
  });
});
