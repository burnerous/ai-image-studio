import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanCharacters, scanGallery, getGalleryMeta } from '../src/scanners.js';
import { temporaryDirectory, writeJson } from './fixtures.js';

describe('scanners', () => {
  const temp = temporaryDirectory();

  it('scans completed character LoRAs and resolves only actual sibling previews', async () => {
    const category = join(temp(), '角色lora', '原创故事');
    const nested = join(category, '套装');
    await mkdir(nested, { recursive: true });
    await mkdir(join(temp(), 'Krea'));
    const write = (dir: string, file: string, text = 'fixture') => writeFile(join(dir, file), text, 'utf8');
    await Promise.all([
      write(category, '星灯旅人.safetensors'), write(category, '下载中.safetensors.part'),
      write(category, '下载中.part.safetensors'), write(category, '空文件.safetensors', ''),
      write(category, '星灯旅人.preview.png'), write(nested, '新装.SAFETENSORS'),
      write(temp(), 'unrelated.webp'), write(join(temp(), 'Krea'), '风格.safetensors'),
      write(category, '星灯旅人.txt', '\uFEFFstarlantern, blue veil\r\nsoft light'),
      writeJson(join(category, '星灯旅人.metadata.json'), {
        civitai: { trainedWords: ['starlantern', 'blue hair'] }, trainedWords: ['starry dress'],
        model_name: 'Starlantern', base_model: 'Krea 2', preview_url: 'X:/foreign/never.png',
      }),
      writeJson(join(nested, '新装.metadata.json'), { preview_url: join(temp(), 'unrelated.webp') }),
    ]);
    const inventory = {
      main: { core_models: [], style_loras: [], character_loras: ['角色lora\\原创故事\\星灯旅人.safetensors'] },
      other: { core_models: [], style_loras: [], character_loras: ['角色lora/原创故事/套装/新装.SAFETENSORS'] },
    };
    const main = await scanCharacters(temp(), inventory, 'main');
    expect(main).toHaveLength(2);
    expect(main).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: '星灯旅人', category: '原创故事', lora_rel: '角色lora/原创故事/星灯旅人.safetensors',
        trigger_words: ['starlantern', 'blue veil', 'soft light', 'blue hair', 'starry dress'],
        model_name: 'Starlantern', base_model: 'Krea 2', preview_path: join(category, '星灯旅人.preview.png'), synced: true }),
      expect.objectContaining({ name: '新装', category: '原创故事', lora_rel: '角色lora/原创故事/套装/新装.SAFETENSORS', preview_path: null, synced: false }),
    ]));
    expect((await scanCharacters(temp(), inventory, 'other')).filter(({ synced }) => synced).map(({ name }) => name)).toEqual(['新装']);
    expect((await scanCharacters(join(temp(), '角色lora'), inventory, 'main'))
      .find(({ name }) => name === '星灯旅人')).toMatchObject({ lora_rel: '原创故事/星灯旅人.safetensors', synced: true });
  });

  it('sorts, filters and pages gallery files while tolerating missing or broken sidecars', async () => {
    const meta = {
      intent_zh: '月下散步', char: 'Starlantern', char_zh: '星灯旅人', image_file: 'middle.png',
      preset: 'baieguang', preset_title: '白垩光', aspect: '16:9', output_width: 1984, output_height: 1120,
      seed: 123, seed2: 456, loras: [{ name: 'shore.safetensors' }], full_prompt: 'moonlit garden',
      elapsed_seconds: 7.2, runtime: 'colab', trigger_prefix: 'baka', core_models: { clip: 'krea2' }, extra: true,
    };
    for (const [index, name] of ['old.JPG', 'middle.png', 'new.webp', 'skipped.png.part'].entries()) {
      const file = join(temp(), name);
      await writeFile(file, 'fixture', 'utf8');
      await utimes(file, 100 + index, 100 + index);
    }
    await writeJson(join(temp(), 'middle_meta.json'), meta);
    await writeFile(join(temp(), 'old_meta.json'), '{broken', 'utf8');
    const first = await scanGallery(temp(), { page: 1, pageSize: 2 });
    expect(first.items.map(({ filename }) => filename)).toEqual(['new.webp', 'middle.png']);
    expect(first).toMatchObject({ total: 3, page: 1, pageSize: 2 });
    expect(first.items[0].meta).toBeNull();
    expect((await scanGallery(temp(), { page: 2, pageSize: 2 })).items).toMatchObject([{ filename: 'old.JPG', meta: null }]);
    for (const filters of [{ character: '星灯旅人' }, { character: 'STARLANTERN' }, { preset: 'baieguang' }, { query: 'moonlit' }]) {
      expect((await scanGallery(temp(), filters)).items.map(({ filename }) => filename)).toEqual(['middle.png']);
    }
    expect((await scanGallery(temp(), { character: '星灯旅人', preset: 'raw' })).total).toBe(0);
    expect((await getGalleryMeta(temp(), join(temp(), 'middle.png'))).meta).toEqual(meta);
    expect((await scanGallery(join(temp(), 'missing'), {})).items).toEqual([]);
  });

  it('skips gallery sidecars strictly above 512 KiB, including in the detail view', async () => {
    const path = join(temp(), 'sample.png');
    const sidecar = join(temp(), 'sample_meta.json');
    const json = '{"char":"A"}';
    await writeFile(path, 'fixture', 'utf8');
    await writeFile(sidecar, json.padEnd(512 * 1024, ' '), 'utf8');
    expect((await getGalleryMeta(temp(), path)).meta).toEqual({ char: 'A' });
    await writeFile(sidecar, json.padEnd(512 * 1024 + 1, ' '), 'utf8');
    expect((await getGalleryMeta(temp(), path)).meta).toBeNull();
    expect((await scanGallery(temp(), {})).items).toMatchObject([{ filename: 'sample.png', meta: null }]);
  });
});
