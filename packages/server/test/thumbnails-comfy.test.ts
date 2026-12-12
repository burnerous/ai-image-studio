import { randomBytes } from 'node:crypto';
import { readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { inspectComfyApi } from '../src/comfy.js';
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
});
