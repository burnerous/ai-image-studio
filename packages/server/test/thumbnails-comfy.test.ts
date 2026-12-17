import { randomBytes } from 'node:crypto';
import { readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { inspectComfyApi, parseComfyApi } from '../src/comfy.js';
import { ThumbnailService, THUMBNAIL_BASE64_BUDGET } from '../src/thumbnails.js';
import { comfyGraph, temporaryDirectory } from './fixtures.js';

describe('thumbnail caching', () => {
  const temp = temporaryDirectory();

  it('encodes real WebP, caches by source attributes and invalidates on mtime or size changes', async () => {
    const path = join(temp(), '封面.png');
    const image = await sharp({ create: { width: 512, height: 256, channels: 3, background: '#334488' } }).png().toBuffer();
    await writeFile(path, image);
    const service = new ThumbnailService(temp());
    const sources = { directories: [temp()], covers: [] };
    const first = await service.get({ path }, sources);
    expect(first).toMatchObject({ ok: true, cached: false, maxWidth: 320 });
    if (!first.ok) throw new Error(typeof first.error === 'string' ? first.error : first.error.message);
    const webp = Buffer.from(first.dataUrl.split(',')[1], 'base64');
    expect(await sharp(webp).metadata()).toMatchObject({ format: 'webp', width: 320, height: 160 });
    expect(first.bytes).toBe(webp.length);
    console.info(`sample WebP: ${webp.length} bytes`);
    expect(await service.get({ path }, sources)).toEqual({ ...first, cached: true });
    await utimes(path, 500, 500);
    expect(await service.get({ path }, sources)).toMatchObject({ ok: true, cached: false });
    await writeFile(path, Buffer.concat([image, Buffer.from([0])]));
    await utimes(path, 500, 500);
    expect(await service.get({ path }, sources)).toMatchObject({ ok: true, cached: false });
    expect(await readdir(join(temp(), 'cache', 'thumbnails'))).toHaveLength(3);
    expect(await service.get({ path, maxWidth: 5 }, sources)).toMatchObject({ ok: true, maxWidth: 64 });
  });

  it('truncates large batches below the wire budget and reports invalid inputs', async () => {
    const path = join(temp(), 'noise.png');
    const png = await sharp(randomBytes(640 * 640 * 3), { raw: { width: 640, height: 640, channels: 3 } }).png().toBuffer();
    await writeFile(path, png);
    const service = new ThumbnailService(temp());
    const sources = { directories: [temp()], covers: [] };
    const paths = Array<string>(8).fill(path);
    const batch = await service.getBatch({ paths, maxWidth: 1000 }, sources);
    expect(batch.truncated).toBe(true);
    expect(batch.items.length).toBeGreaterThan(0);
    expect(batch.remainingPaths).toEqual(paths.slice(batch.items.length));
    expect(batch.items.every((item) => item.ok && item.maxWidth === 640)).toBe(true);
    const base64Bytes = batch.items.reduce((bytes, item) => bytes + (item.ok ? item.dataUrl.split(',')[1].length : 0), 0);
    expect(base64Bytes).toBeLessThanOrEqual(THUMBNAIL_BASE64_BUDGET);
    expect(Buffer.byteLength(JSON.stringify(batch), 'utf8')).toBeLessThan(1024 * 1024);
    expect(await service.get({ path: join(temp(), 'missing.webp') }, sources)).toMatchObject({ ok: false, error: { code: 'source_missing' } });
    expect(await service.get({ path: join(temp(), 'invalid.txt') }, sources)).toMatchObject({ ok: false, error: { code: 'unsupported_extension' } });
    const invalid = join(temp(), 'invalid.jpg');
    await writeFile(invalid, 'invalid image', 'utf8');
    expect(await service.get({ path: invalid }, sources)).toMatchObject({ ok: false, error: { code: 'thumbnail_failed' } });
  });
});

describe('ComfyUI API workflow inspection', () => {
  it('summarizes nodes and suggests positive, negative, dimensions, seed, LoRA and save mappings', () => {
    const report = inspectComfyApi(JSON.stringify(comfyGraph));
    expect(report.nodes).toHaveLength(6);
    expect(report.nodes.find(({ id }) => id === '8')).toMatchObject({ class_type: 'CLIPTextEncode', title: 'Positive prompt', input_fields: ['text'] });
    expect(report.suggested_mapping).toEqual({
      prompt_node_id: '8', prompt_field: 'text', negative_prompt_node_id: '4', width_node_id: '10',
      height_node_id: '10', seed_node_id: '12', seed_field: 'seed', lora_chain_anchor_id: '13', save_node_id: '16',
    });
    expect(report.candidates.prompt).toContainEqual({ node_id: '8', field: 'text' });
    expect(() => inspectComfyApi({ nodes: [] })).toThrow();
    expect(() => inspectComfyApi('not json')).toThrow(/JSON/i);
  });

  it('allows BOM-prefixed safe seeds and rejects unsafe integer seeds with raw decimal details', () => {
    for (const field of ['seed', 'noise_seed'] as const) {
      const makeRaw = (rawSeed: string, bom = false) => {
        const json = JSON.stringify({
          '8': { class_type: 'CLIPTextEncode', inputs: { text: 'portrait' } },
          '12': { class_type: field === 'seed' ? 'KSampler' : 'RandomNoise', inputs: { [field]: '__SEED__' } },
        }).replace('"__SEED__"', rawSeed);
        return bom ? `\uFEFF${json}` : json;
      };

      expect(parseComfyApi(makeRaw('0', true))['12'].inputs[field]).toBe(0);
      expect(parseComfyApi(makeRaw('9007199254740991', true))['12'].inputs[field]).toBe(9007199254740991);
      expect(() => parseComfyApi(makeRaw('9007199254740992'))).toThrow(/9007199254740992/);
      expect(() => inspectComfyApi(makeRaw('9007199254740993', true))).toThrow(/9007199254740993/);
    }
  });

  it.each(['9007199254740991.1', '1e-400', '1.25', '9.007199254740993e15', '-9007199254740993'])
    ('rejects the raw seed token %s and reports it exactly', (seed) => {
      const raw = `{"12":{"class_type":"KSampler","inputs":{"seed":${seed}}}}`;
      expect(() => parseComfyApi(raw)).toThrow(expect.objectContaining({
        code: 'unsafe_seed_integer', message: expect.stringContaining(`"seed" has unsafe integer seed ${seed} `),
      }));
    });

  it('allows legitimate float weights including 0.0, 1.0, and 1e0 while still rejecting rounded seed fields', () => {
    const weightGraph = (weight: string) => `{"12":{"class_type":"CustomNode","inputs":{"seed_weight":${weight}}}}`;
    for (const [token, expected] of [['0.25', 0.25], ['0.0', 0], ['1.0', 1], ['1e0', 1], ['1', 1]] as const) {
      expect(parseComfyApi(weightGraph(token))['12'].inputs.seed_weight).toBe(expected);
    }

    const customIntermediary = (seed: string) => JSON.stringify({
      '1': { class_type: 'PrimitiveInt', inputs: { value: '__SEED__' } },
      '9': { class_type: 'CustomIntermediary', inputs: { input_seed: ['1', 0], weight: 0.25 } },
      '12': { class_type: 'KSampler', inputs: { seed: ['9', 0] } },
    }).replace('"__SEED__"', seed);
    expect(parseComfyApi(customIntermediary('42'))['1'].inputs.value).toBe(42);
    expect(() => parseComfyApi(customIntermediary('9007199254740993'))).toThrow(expect.objectContaining({
      code: 'unsafe_seed_integer', message: expect.stringContaining('9007199254740993'),
    }));

    const linkedWeightIntermediary = (seed: string) => JSON.stringify({
      '1': { class_type: 'PrimitiveInt', inputs: { value: '__SEED__' } },
      '96': { class_type: 'PrimitiveFloat', inputs: { value: 0.25 } },
      '9': { class_type: 'CustomIntermediary', inputs: { input_seed: ['1', 0], weight: ['96', 0] } },
      '12': { class_type: 'KSampler', inputs: { seed: ['9', 0] } },
    }).replace('"__SEED__"', seed);
    expect(parseComfyApi(linkedWeightIntermediary('42'))['1'].inputs.value).toBe(42);
    expect(() => parseComfyApi(linkedWeightIntermediary('9007199254740993'))).toThrow(expect.objectContaining({
      code: 'unsafe_seed_integer', message: expect.stringContaining('9007199254740993'),
    }));

    const heuristicSeedGraph = (seed: string) => `{"12":{"class_type":"CustomNode","inputs":{"random_seed":${seed}}}}`;
    for (const bad of ['9007199254740991.1', '1e-400', '1.25', '1.2500000000000000000001']) {
      expect(() => parseComfyApi(heuristicSeedGraph(bad))).toThrow(expect.objectContaining({
        code: 'unsafe_seed_integer', message: expect.stringContaining(`"random_seed" has unsafe integer seed ${bad} `),
      }));
    }
  });

  it.each([
    ['PrimitiveInt', 'value'],
    ['INTConstant', 'int'],
    ['Seed', 'seed'],
    ['CustomConstant', 'constant'],
  ])('validates %s.%s through reroutes and includes the seed consumer in diagnostics', (class_type, field) => {
    const raw = JSON.stringify({
      '1': { class_type, inputs: { [field]: '__SEED__' } },
      '12': { class_type: 'KSampler', inputs: { seed: ['98', 0] } },
      '98': { class_type: 'Reroute', inputs: { input: ['99', 0] } },
      '99': { class_type: 'Reroute', inputs: { anything: ['1', 0] } },
    });
    expect(parseComfyApi(raw.replace('"__SEED__"', '9007199254740991'))['1'].inputs[field]).toBe(9007199254740991);
    for (const seed of ['9007199254740993', '1e-400']) {
      expect(() => parseComfyApi(raw.replace('"__SEED__"', seed))).toThrow(expect.objectContaining({
        code: 'unsafe_seed_integer',
        message: expect.stringContaining(`Node 12 field "seed" links to node 1 field "${field}" with unsafe integer seed ${seed} `),
      }));
    }
  });

  it('validates multi-input switch branches and inline branch literals while skipping control links', () => {
    const switchGraph = (seed: string) => JSON.stringify({
      '12': { class_type: 'KSampler', inputs: { seed: ['90', 0] } },
      '90': { class_type: 'ComfySwitchNode', inputs: { switch: ['97', 0], on_true: ['99', 0], on_false: ['98', 0] } },
      '97': { class_type: 'PrimitiveFloat', inputs: { value: 0.5 } },
      '98': { class_type: 'PrimitiveInt', inputs: { value: 42 } },
      '99': { class_type: 'PrimitiveInt', inputs: { value: '__SEED__' } },
    }).replace('"__SEED__"', seed);

    expect(parseComfyApi(switchGraph('9007199254740991'))['99'].inputs.value).toBe(9007199254740991);
    expect(() => parseComfyApi(switchGraph('9007199254740993'))).toThrow(expect.objectContaining({
      code: 'unsafe_seed_integer',
      message: expect.stringContaining('Node 12 field "seed" links to node 99 field "value" with unsafe integer seed 9007199254740993'),
    }));

    const inlineSwitch = JSON.stringify({
      '12': { class_type: 'KSampler', inputs: { seed: ['90', 0] } },
      '90': { class_type: 'ComfySwitchNode', inputs: { switch: true, on_true: '__SEED__', on_false: 42 } },
    }).replace('"__SEED__"', '9007199254740993');
    expect(() => parseComfyApi(inlineSwitch)).toThrow(expect.objectContaining({
      code: 'unsafe_seed_integer',
      message: expect.stringContaining('Node 12 field "seed" links to node 90 field "on_true" with unsafe integer seed 9007199254740993'),
    }));
  });

  it('terminates seed validation for cyclic reroute links', () => {
    const graph = {
      '12': { class_type: 'KSampler', inputs: { seed: ['98', 0] } },
      '98': { class_type: 'Reroute', inputs: { input: ['99', 0] } },
      '99': { class_type: 'Reroute', inputs: { input: ['98', 0] } },
    };
    expect(parseComfyApi(graph)).toEqual(graph);
  });
});
