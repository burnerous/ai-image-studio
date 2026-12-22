import { readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { emptyBackendInventory } from '../src/defaults.js';
import { StudioStore, resolveDataDir } from '../src/registry.js';
import { backendSchema, settingsSchema, styleSchema } from '../src/schema.js';
import { temporaryDirectory } from './fixtures.js';

describe('StudioStore', () => {
  const temp = temporaryDirectory();

  it('preserves an existing Colab registry with absolute Windows paths', async () => {
    const store = new StudioStore(temp());
    const { registry } = await store.initialize();
    const legacyBackend = { id: 'colab_drive', type: 'colab_drive', name: 'Legacy Colab', enabled: true, drive_models_root: '/drive/models' } as const;
    registry.backends = [legacyBackend];
    registry.settings = {
      output_dir: 'X:\\Studio Example\\Gallery', local_loras_dir: 'X:\\Studio Example\\loras',
      k2_plugin_dir: 'X:\\Studio Example\\Editorial', active_backend_id: legacyBackend.id,
      default_pre_gen_ask: true, onboarding_dismissed: false, dismissed_readiness_backends: [],
    };
    registry.styles[0].cover_image = 'X:\\Studio Example\\Gallery\\cover.webp';
    const file = join(temp(), 'studio_registry.json');
    const existing = JSON.stringify(registry);
    await writeFile(file, existing, 'utf8');
    expect((await new StudioStore(temp()).initialize()).registry).toEqual(registry);
    expect(await readFile(file, 'utf8')).toBe(existing);
  });

  it('defaults omitted optional settings when loading a hand-edited registry', async () => {
    const store = new StudioStore(temp());
    const { registry } = await store.initialize();
    const { local_loras_dir, k2_plugin_dir, onboarding_dismissed, dismissed_readiness_backends, ...settings } = registry.settings;
    expect([local_loras_dir, k2_plugin_dir, onboarding_dismissed, dismissed_readiness_backends]).toEqual(['', '', false, []]);
    await writeFile(join(temp(), 'studio_registry.json'), JSON.stringify({ ...registry, settings }), 'utf8');
    expect((await store.initialize()).registry.settings).toEqual({
      ...settings, local_loras_dir: '', k2_plugin_dir: '', onboarding_dismissed: false, dismissed_readiness_backends: [],
    });
  });

  it('reloads atomic UTF-8 updates and serializes overlapping edits', async () => {
    const store = new StudioStore(temp());
    await store.initialize();
    await Promise.all([
      store.updateRegistry((registry) => { registry.settings.output_dir = join(temp(), '画廊'); }),
      new StudioStore(temp()).updateRegistry((registry) => { registry.settings.default_pre_gen_ask = true; }),
      store.updateInventory((inventory) => {
        inventory.manual = { ...emptyBackendInventory(), character_loras: ['角色lora/原创故事/新角色.safetensors'] };
      }),
      store.updateBackendStatus('manual', () => ({
        status: 'ready', summary: '已就绪', source: 'agent', updated_at: '2026-12-09T06:30:00.000Z',
      })),
    ]);
    const { registry, remoteInventory, backendStatuses } = await new StudioStore(temp()).initialize();
    expect(registry.settings).toMatchObject({ output_dir: join(temp(), '画廊'), default_pre_gen_ask: true });
    expect(remoteInventory.manual.character_loras).toContain('角色lora/原创故事/新角色.safetensors');
    expect(backendStatuses.manual).toMatchObject({ status: 'ready', summary: '已就绪' });
    expect(await readdir(temp())).toEqual(['backend_status.json', 'remote_inventory.json', 'studio_registry.json']);
    expect(await readFile(join(temp(), 'studio_registry.json'), 'utf8')).toContain('画廊');
  });

  it('rejects invalid registry changes and preserves a damaged document for recovery', async () => {
    const store = new StudioStore(temp());
    const { registry } = await store.initialize();
    await expect(store.updateRegistry((draft) => { draft.engines = []; })).rejects.toThrow(/engine/i);
    expect((await store.initialize()).registry).toEqual(registry);
    const file = join(temp(), 'remote_inventory.json');
    await writeFile(file, '{broken', 'utf8');
    await expect(store.initialize()).rejects.toThrow('remote_inventory.json');
    expect(await readFile(file, 'utf8')).toBe('{broken');
  });

  it('resolves CLI, environment and home defaults in order', () => {
    const env = { AI_STUDIO_DATA_DIR: 'studio-env', PLUGIN_DATA: 'plugin-env' };
    expect(resolveDataDir(['--data-dir=cli=path'], env)).toBe(resolve('cli=path'));
    expect(resolveDataDir([], env)).toBe(resolve('studio-env'));
    expect(resolveDataDir([], { PLUGIN_DATA: 'plugin-env' })).toBe(resolve('plugin-env'));
    expect(resolveDataDir([], {})).toBe(join(homedir(), '.gemini', 'ai-image-studio-data'));
  });

  it('waits for an existing lock, recovers stale locks and releases on errors', async () => {
    const lock = join(temp(), '.lock');
    const store = new StudioStore(temp());
    await store.initialize();
    await writeFile(lock, 'another writer', { encoding: 'utf8', flag: 'wx' });
    let entered = false;
    const write = store.updateRegistry((registry) => {
      entered = true;
      registry.settings.default_pre_gen_ask = true;
    });
    try {
      await setTimeout(80);
      expect(entered).toBe(false);
    } finally {
      await rm(lock);
      await write;
    }
    expect(entered).toBe(true);
    await writeFile(lock, 'abandoned', { encoding: 'utf8', flag: 'wx' });
    const old = new Date(Date.now() - 20_000);
    await utimes(lock, old, old);
    await expect(store.updateInventory(() => { throw new Error('abort'); })).rejects.toThrow('abort');
    expect(await readdir(temp())).not.toContain('.lock');
    expect((await store.initialize()).registry.settings.default_pre_gen_ask).toBe(true);
  });

  it('rejects oversized IDs, names, paths, prompts, notes and tags', async () => {
    const { registry } = await new StudioStore(temp()).initialize();
    const style = registry.styles[0];
    for (const field of [{ id: 'a'.repeat(129) }, { name: 'n'.repeat(257) }, { cover_image: 'p'.repeat(1025) },
      { prompt_guide: 'x'.repeat(16_001) }, { tags: ['t'.repeat(129)] }, { tags: Array(65).fill('tag') }]) {
      expect(styleSchema.safeParse({ ...style, ...field }).success).toBe(false);
    }
    expect(settingsSchema.safeParse({ ...registry.settings, output_dir: 'p'.repeat(1025) }).success).toBe(false);
    expect(backendSchema.safeParse({ ...registry.backends[0], notes: 'x'.repeat(4_097) }).success).toBe(false);
  });
});
