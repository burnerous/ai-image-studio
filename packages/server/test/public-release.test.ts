import { mkdir, readFile, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { inspectComfyApi, parseComfyApi } from '../src/comfy.js';
import { createDefaultInventory, createDefaultRegistry } from '../src/defaults.js';
import { probeHttpBackend } from '../src/probe.js';
import { directoryAvailable, scanCharacters } from '../src/scanners.js';
import { settingsSchema } from '../src/schema.js';
import { ThumbnailService } from '../src/thumbnails.js';
import { temporaryDirectory } from './fixtures.js';

const bundle = fileURLToPath(new URL('../../../plugin-bundle/', import.meta.url));
const coversDir = join(bundle, 'assets', 'covers');
const temp = temporaryDirectory();

it('starts with only the portable, zero-LoRA starter catalog', () => {
  const registry = createDefaultRegistry();
  expect(registry.settings).toMatchObject({
    output_dir: join(homedir(), 'Pictures', 'AI-Image-Studio'), active_backend_id: 'manual', local_loras_dir: '', k2_plugin_dir: '',
  });
  expect(settingsSchema.safeParse({ ...registry.settings, output_dir: '' }).success).toBe(false);
  expect(settingsSchema.parse(registry.settings)).toEqual(registry.settings);
  const { onboarding_dismissed: _, ...legacySettings } = registry.settings;
  expect(settingsSchema.parse(legacySettings)).toMatchObject({ onboarding_dismissed: false });
  expect(registry.engines.map(({ id }) => id)).toEqual(['universal_comfy']);
  expect(registry.workflows.map(({ id, mode }) => [id, mode])).toEqual([['starter_t2i', 'comfy_api']]);
  expect(registry.styles.map(({ cover_image }) => cover_image)).toEqual([
    'french_watercolor', 'baroque_oil', 'mineral_ink', 'neon_35mm_film', 'retro_90s_cel', 'risograph_citypop',
  ].map((name) => `builtin://covers/${name}.webp`));
  expect(registry.styles.every((style) => !style.enable_trigger && !style.override_loras?.length)).toBe(true);
  expect(createDefaultInventory()).toEqual({});
  const colab = registry.backends.find(({ id }) => id === 'colab_tunnel');
  expect(colab).toMatchObject({
    id: 'colab_tunnel',
    type: 'http_comfy',
    enabled: true,
    launch_url: 'https://colab.research.google.com/github/burnerous/ai-image-studio/blob/main/plugin-bundle/notebooks/Krea2-Boot.ipynb',
  });
  expect(colab?.type === 'http_comfy' && colab.base_url.endsWith('.invalid')).toBe(true);
});

it('short-circuits HTTP probe for unconfigured .invalid placeholder endpoints', async () => {
  const colab = createDefaultRegistry().backends.find(({ id }) => id === 'colab_tunnel')!;
  let called = false;
  const result = await probeHttpBackend(colab, (async () => { called = true; throw new Error('unexpected fetch'); }) as typeof fetch);
  expect(called).toBe(false);
  expect(result).toMatchObject({ status: 'error', latency_ms: 0 });
});

it('does not fall back to the working directory when scans are disabled', async () => {
  expect(await scanCharacters('', {}, 'manual')).toEqual([]);
  expect(await directoryAvailable('')).toBe(false);
});

it('serves every bundled cover with sharp and rejects invalid cover identifiers', async () => {
  const covers = createDefaultRegistry().styles.map(({ cover_image }) => cover_image!);
  const service = new ThumbnailService(temp());
  const sources = { directories: [], covers, builtinCoverDirectories: [{ root: bundle, directory: coversDir }] };
  for (const path of covers) {
    const result = await service.get({ path, maxWidth: 160 }, sources);
    expect(result).toMatchObject({ ok: true, path, maxWidth: 160 });
    if (result.ok) {
      const metadata = await sharp(Buffer.from(result.dataUrl.split(',')[1], 'base64')).metadata();
      expect(metadata.format).toBe('webp');
      expect(Math.max(metadata.width, metadata.height)).toBeLessThanOrEqual(160);
    }
  }
  for (const path of ['builtin://covers/../logo.svg', 'builtin://covers/sub/a.webp', 'builtin://covers/sub\\a.webp',
    'builtin://covers/%2e%2e.webp', 'builtin://covers/a..b.webp', 'builtin://covers/logo.svg', 'builtin://covers/french_watercolor.webp\n']) {
    expect(await service.get({ path }, { ...sources, covers: [...covers, path] })).toEqual({ ok: false, path, error: 'path_not_allowed' });
  }
  const path = covers[0];
  const denied = await service.getBatch({ paths: [path, join(coversDir, 'french_watercolor.webp')] }, { ...sources, covers: [] });
  expect(denied.items.map((item) => item.ok)).toEqual([false, false]);
});

it('rejects built-in entries whose canonical path escapes the covers directory', async () => {
  const root = join(temp(), 'plugin');
  const covers = join(root, 'assets', 'covers');
  const outside = join(temp(), 'outside');
  await Promise.all([mkdir(covers, { recursive: true }), mkdir(outside)]);
  await symlink(outside, join(covers, 'redirect.webp'), process.platform === 'win32' ? 'junction' : 'dir');
  const path = 'builtin://covers/redirect.webp';
  const service = new ThumbnailService(temp());
  expect(await service.get({ path }, { directories: [temp()], covers: [path], builtinCoverDirectories: [{ root, directory: covers }] }))
    .toEqual({ ok: false, path, error: 'path_not_allowed' });
});

it('rejects a symlinked covers root that escapes the canonical plugin root', async () => {
  const root = join(temp(), 'plugin');
  const assets = join(root, 'assets');
  await mkdir(assets, { recursive: true });
  const directory = join(assets, 'covers');
  await symlink(coversDir, directory, process.platform === 'win32' ? 'junction' : 'dir');
  const path = 'builtin://covers/french_watercolor.webp';
  const service = new ThumbnailService(temp());
  expect(await service.get({ path }, { directories: [], covers: [path], builtinCoverDirectories: [{ root, directory }] }))
    .toEqual({ ok: false, path, error: 'path_not_allowed' });
});

it('ships inspectable API graphs, public preset metadata and a valid notebook structure', async () => {
  async function json(path: string) { return JSON.parse(await readFile(join(bundle, path), 'utf8')); }
  for (const [filename, loader, decoder] of [
    ['generic_t2i_api', 'CheckpointLoaderSimple', 'VAEDecode'],
    ['krea2_standard_api', 'UNETLoader', 'VAEDecodeTiled'],
  ]) {
    const graph = parseComfyApi(await json(`workflows/${filename}.json`));
    expect(Object.values(graph).map(({ class_type }) => class_type)).toEqual(expect.arrayContaining([loader, decoder, 'SaveImage']));
    expect(inspectComfyApi(graph).suggested_mapping).toMatchObject({
      prompt_node_id: expect.any(String), negative_prompt_node_id: expect.any(String), width_node_id: expect.any(String),
      height_node_id: expect.any(String), seed_node_id: expect.any(String), save_node_id: expect.any(String),
    });
  }
  const presets = await json('workers/presets.json');
  expect(presets).not.toHaveProperty('local_paths');
  expect(presets.drive_models_root).toBe('/content/drive/MyDrive/Krea2-Studio/models');
  expect(presets.core_models.hf_repo).toBe('Comfy-Org/Krea-2');
  expect(presets.core_models.hf_files).toHaveLength(3);
  expect(Object.keys(presets.presets).sort()).toEqual(['auroral', 'auroral_hybrid', 'baieguang', 'baieguang_auroral', 'graphic', 'raw']);
  expect(presets.presets.raw.loras).toEqual([]);
  const notebook = await json('notebooks/Krea2-Boot.ipynb');
  expect(notebook.nbformat).toBe(4);
  expect(notebook.cells.filter(({ cell_type }: { cell_type: string }) => cell_type === 'code')).toHaveLength(4);
  expect(JSON.stringify(notebook)).toContain('https://github.com/Comfy-Org/ComfyUI.git');
  for (const file of presets.core_models.hf_files) expect(JSON.stringify(notebook)).toContain(file.hf_path);
});
