import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { expect, it } from 'vitest';
import { StudioStore } from '../src/registry.js';
import { THUMBNAIL_BASE64_BUDGET } from '../src/thumbnails.js';
import { temporaryDirectory } from './fixtures.js';

const temp = temporaryDirectory();

async function buildBundle(directory: string) {
  const bundle = join(directory, 'dist', 'server', 'studio.mjs');
  const builder = fileURLToPath(new URL('../build.mjs', import.meta.url));
  await promisify(execFile)(process.execPath, [builder, bundle]);
  return bundle;
}

it('serves original covers when sharp cannot load, but rejects images over the encoded budget', async () => {
  const bundle = await buildBundle(temp());
  expect(await readFile(bundle, 'utf8')).toMatch(/import\(["']sharp["']\)/);
  const loader = join(temp(), 'hide-sharp.mjs');
  await writeFile(loader, `import fs from 'node:fs/promises';
  import { registerHooks, syncBuiltinESMExports } from 'node:module';
  const open = fs.open;
  fs.open = async (path, ...args) => {
    const file = await open(path, ...args);
    if (typeof path === 'string' && path.endsWith('small.png')) {
      const read = file.read.bind(file);
      file.read = (options) => read({ ...options, length: Math.min(options.length ?? options.buffer.length, 7) });
    }
    return file;
  };
  syncBuiltinESMExports();
  registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'sharp') throw new Error('sharp is unavailable in this distribution');
    return next(specifier, context);
  } });`, 'utf8');
  const gallery = join(temp(), 'gallery');
  const image = join(gallery, 'large.png');
  await mkdir(gallery);
  await writeFile(image, '');
  await truncate(image, Math.floor(THUMBNAIL_BASE64_BUDGET / 4) * 3 + 1);
  const assets = fileURLToPath(new URL('../../../plugin-bundle/assets', import.meta.url));
  const stagedAssets = join(temp(), 'assets');
  await cp(assets, stagedAssets, { recursive: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jaz0AAAAASUVORK5CYII=', 'base64');
  const small = join(gallery, 'small.png');
  await writeFile(small, png);
  const store = new StudioStore(temp());
  const registry = await store.updateRegistry(({ settings }) => { settings.output_dir = gallery; });

  const client = new Client({ name: 'bundle-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', pathToFileURL(loader).href, bundle, `--data-dir=${temp()}`], stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools).toHaveLength(36);
    const bootstrap = await client.callTool({ name: 'studio_bootstrap', arguments: {} });
    expect(bootstrap.isError).not.toBe(true);
    expect((await client.callTool({ name: 'studio_get_thumbnail', arguments: { path: image } })).structuredContent)
      .toMatchObject({ ok: false, path: image, error: 'sharp_unavailable' });
    expect((await client.callTool({ name: 'studio_get_thumbnail', arguments: { path: small } })).structuredContent)
      .toMatchObject({ ok: true, path: small, cached: false, bytes: png.length, dataUrl: `data:image/png;base64,${png.toString('base64')}` });
    const coverPaths = registry.styles.map(({ cover_image }) => cover_image!);
    const response = await client.callTool({ name: 'studio_get_thumbnail', arguments: { paths: coverPaths, maxWidth: 160 } });
    expect(response.isError).not.toBe(true);
    const covers = await Promise.all(coverPaths.map(async (path) => {
      const bytes = await readFile(join(stagedAssets, 'covers', path.split('/').at(-1)!));
      return { ok: true, path, maxWidth: 160, bytes: bytes.length, cached: false, dataUrl: `data:image/webp;base64,${bytes.toString('base64')}` };
    }));
    expect(response.structuredContent).toEqual({ items: covers, truncated: false, remainingPaths: [] });
  } catch (error) {
    if (stderr) throw new Error(stderr.trim(), { cause: error });
    throw error;
  } finally {
    await client.close();
  }
}, 15_000);

it('serializes competing inventory writes from two independent stdio servers', async () => {
  const bundle = await buildBundle(temp());
  const clients = ['first', 'second'].map((name) => new Client({ name, version: '1.0.0' }));
  const lock = join(temp(), '.lock');
  const store = new StudioStore(temp());
  await store.initialize();
  try {
    await Promise.all(clients.map((client) => client.connect(new StdioClientTransport({
      command: process.execPath, args: [bundle, `--data-dir=${temp()}`],
    }))));
    await writeFile(lock, `${process.pid}\n`, { encoding: 'utf8', flag: 'wx' });
    let finished = 0;
    const updates = Promise.all(clients.map(async (client, i) => {
      const result = await client.callTool({ name: 'update_remote_inventory', arguments: {
        backendId: 'manual', inventory: { core_models: [`independent-${i}.safetensors`] },
      } });
      finished++;
      return result;
    }));
    try {
      await sleep(100);
      expect(finished).toBe(0);
    } finally {
      await rm(lock);
      for (const result of await updates) expect(result.isError).not.toBe(true);
    }
    const { remoteInventory } = await store.initialize();
    expect(remoteInventory.manual.core_models).toEqual(expect.arrayContaining([
      'independent-0.safetensors', 'independent-1.safetensors',
    ]));
  } finally {
    await Promise.all(clients.map((client) => client.close()));
  }
}, 15_000);
