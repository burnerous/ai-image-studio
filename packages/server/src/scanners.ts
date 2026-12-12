import { lstat, open, readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { parseUtf8Json } from './json.js';
import { hasFileError } from './registry.js';
import type { RemoteInventory } from './schema.js';

const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const characterFolder = '角色lora';
const previewSuffixes = ['.webp', '.png', '.jpg', '.jpeg', '.preview.png'];
const SIDECAR_READ_LIMIT = 512 * 1024;
const TRIGGER_SUMMARY_LIMIT = 400;

export function isImagePath(path: string): boolean {
  return imageExtensions.has(extname(path).toLowerCase());
}

export function forwardSlashes(path: string): string {
  return path.replaceAll('\\', '/');
}

async function readDirectory(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (hasFileError(error, 'ENOENT', 'ENOTDIR')) return [];
    throw error;
  }
}

async function readSidecar(path: string | undefined): Promise<string | null> {
  if (!path) return null;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > SIDECAR_READ_LIMIT) return null;
    const file = await open(path, 'r');
    try {
      const current = await file.stat();
      if (!current.isFile() || current.size > SIDECAR_READ_LIMIT) return null;
      // Read one extra byte to detect a sidecar that grows during the read.
      const buffer = Buffer.alloc(current.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) return buffer.toString('utf8', 0, length).replace(/^\uFEFF/, '');
        length += bytesRead;
      }
      return null;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (hasFileError(error, 'ENOENT', 'ENOTDIR')) return null;
    throw error;
  }
}

function parseSidecar(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const result: unknown = parseUtf8Json(text);
    return result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function triggerWords(value: unknown): string[] {
  const fields = Array.isArray(value) ? value.filter((word): word is string => typeof word === 'string') : [stringField(value) ?? ''];
  return fields.flatMap((field) => field.split(/[,，\r\n]+/).map((word) => word.trim()).filter(Boolean));
}

function summarizeTriggers(words: string[]) {
  const unique = [...new Set(words)];
  const trigger_words: string[] = [];
  let length = 0;
  for (const word of unique) {
    const added = word.length + (trigger_words.length ? 2 : 0);
    if (length + added > TRIGGER_SUMMARY_LIMIT) continue;
    trigger_words.push(word);
    length += added;
  }
  const text = unique.join(', ');
  const summary = text.length > TRIGGER_SUMMARY_LIMIT
    ? `${text.slice(0, TRIGGER_SUMMARY_LIMIT - 1).toWellFormed()}…`
    : text;
  return { trigger_words, trigger_summary: summary };
}

export interface CharacterEntry {
  name: string;
  category: string;
  lora_rel: string;
  trigger_words: string[];
  trigger_summary: string;
  model_name?: string;
  base_model?: string;
  preview_path: string | null;
  synced: boolean;
}

export async function scanCharacters(localLorasDir: string, inventory: RemoteInventory, backendId: string): Promise<CharacterEntry[]> {
  if (!localLorasDir) return [];
  const root = resolve(localLorasDir);
  const rootIsCharacterFolder = basename(root).toLowerCase() === characterFolder;
  const inventoryPaths = Object.hasOwn(inventory, backendId) ? inventory[backendId].character_loras : [];
  const syncedPaths = new Set(inventoryPaths.map(forwardSlashes));
  const matches: { path: string; siblings: Map<string, string>; characterRoot?: string }[] = [];
  let foundCharacterTree = rootIsCharacterFolder;

  async function collect(directory: string, characterRoot?: string): Promise<void> {
    const entries = await readDirectory(directory);
    const siblings = new Map(entries.filter((entry) => entry.isFile()).map(({ name }) => [name.toLowerCase(), join(directory, name)]));
    const directCharacterFolders = entries.filter((entry) => entry.isDirectory() && entry.name.toLowerCase() === characterFolder);
    if (!characterRoot && directCharacterFolders.length > 0) {
      foundCharacterTree = true;
      for (const entry of directCharacterFolders) {
        const child = join(directory, entry.name);
        await collect(child, child);
      }
      return;
    }

    for (const entry of entries) {
      if (/\.part(?:\.|$)/i.test(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await collect(path, characterRoot);
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.safetensors') {
        matches.push({ path, siblings, characterRoot });
      }
    }
  }

  await collect(root, rootIsCharacterFolder ? root : undefined);
  const characters: CharacterEntry[] = [];
  for (const { path, siblings, characterRoot } of matches) {
    if (foundCharacterTree && !characterRoot) continue;
    const info = await lstat(path).catch((error: unknown) => {
      if (hasFileError(error, 'ENOENT')) return null;
      throw error;
    });
    if (!info?.isFile() || info.size === 0) continue;

    const name = basename(path, extname(path));
    const stem = name.toLowerCase();
    const rel = forwardSlashes(relative(root, path));
    const characterRel = forwardSlashes(relative(characterRoot ?? root, path));
    const [txt, rawMetadata] = await Promise.all([
      readSidecar(siblings.get(`${stem}.txt`)), readSidecar(siblings.get(`${stem}.metadata.json`)),
    ]);
    const metadata = parseSidecar(rawMetadata);
    const civitai = metadata?.civitai as { trainedWords?: unknown } | undefined;
    const preview = previewSuffixes.map((suffix) => siblings.get(`${stem}${suffix}`)).find(Boolean);
    characters.push({
      name,
      category: characterRel.includes('/') ? characterRel.split('/')[0] : '未分类',
      lora_rel: rel,
      ...summarizeTriggers([...triggerWords(txt), ...triggerWords(civitai?.trainedWords), ...triggerWords(metadata?.trainedWords)]),
      model_name: stringField(metadata?.model_name)?.slice(0, 256).toWellFormed(),
      base_model: stringField(metadata?.base_model)?.slice(0, 256).toWellFormed(),
      preview_path: preview ?? null,
      synced: syncedPaths.has(rel) || syncedPaths.has(`${characterFolder}/${characterRel}`),
    });
  }
  return characters.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name) || a.lora_rel.localeCompare(b.lora_rel));
}

export const galleryOptionsSchema = z.object({
  page: z.int().min(1).default(1),
  pageSize: z.int().min(1).max(100).default(20),
  character: z.string().optional(),
  preset: z.string().optional(),
  query: z.string().optional(),
});

interface GalleryImage {
  path: string;
  filename: string;
  mtimeMs: number;
  size: number;
}

const gallerySummaryFields = ['intent_zh', 'char', 'char_zh', 'preset', 'preset_title', 'aspect', 'output_width', 'output_height'] as const;
type GallerySummary = Partial<Record<(typeof gallerySummaryFields)[number], string | number>>;

async function galleryMetadata(path: string) {
  const stem = basename(path, extname(path));
  return parseSidecar(await readSidecar(join(dirname(path), `${stem}_meta.json`)));
}

function gallerySummary(meta: Record<string, unknown> | null): GallerySummary | null {
  if (meta === null) return null;
  const summary: GallerySummary = {};
  for (const key of gallerySummaryFields) {
    const value = meta[key];
    if (typeof value === 'string') summary[key] = value.slice(0, 256);
    if (typeof value === 'number') summary[key] = value;
  }
  return summary;
}

async function galleryImage(path: string): Promise<GalleryImage | null> {
  try {
    const info = await lstat(path);
    return info.isFile() ? { path, filename: basename(path), mtimeMs: info.mtimeMs, size: info.size } : null;
  } catch (error) {
    if (hasFileError(error, 'ENOENT', 'ENOTDIR')) return null;
    throw error;
  }
}

function searchText(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export async function scanGallery(outputDir: string, options: z.input<typeof galleryOptionsSchema>) {
  const { page, pageSize, character, preset, query } = galleryOptionsSchema.parse(options);
  const root = resolve(outputDir);
  const images: GalleryImage[] = [];
  for (const entry of await readDirectory(root)) {
    if (entry.isFile() && isImagePath(entry.name)) {
      const image = await galleryImage(join(root, entry.name));
      if (image) images.push(image);
    }
  }
  images.sort((a, b) => b.mtimeMs - a.mtimeMs || a.filename.localeCompare(b.filename));

  const characterFilter = searchText(character);
  const presetFilter = searchText(preset);
  const queryFilter = searchText(query);
  const start = (page - 1) * pageSize;
  const items: (GalleryImage & { meta: GallerySummary | null })[] = [];
  let total = 0;
  if (characterFilter || presetFilter || queryFilter) {
    for (const image of images) {
      const meta = await galleryMetadata(image.path);
      if (characterFilter && ![meta?.char, meta?.char_zh].some((value) => searchText(value).includes(characterFilter))) continue;
      if (presetFilter && ![meta?.preset, meta?.preset_title].some((value) => searchText(value) === presetFilter)) continue;
      if (queryFilter && ![image.filename, meta?.intent_zh, meta?.char, meta?.char_zh, meta?.preset, meta?.preset_title, meta?.full_prompt]
        .some((value) => searchText(value).includes(queryFilter))) continue;
      if (total >= start && items.length < pageSize) items.push({ ...image, meta: gallerySummary(meta) });
      total++;
    }
  } else {
    total = images.length;
    for (const image of images.slice(start, start + pageSize)) {
      items.push({ ...image, meta: gallerySummary(await galleryMetadata(image.path)) });
    }
  }
  return { items, total, page, pageSize };
}

export async function getGalleryMeta(outputDir: string, path: string) {
  const root = resolve(outputDir);
  const file = resolve(root, path);
  const rel = relative(root, file);
  if (isAbsolute(rel) || rel !== basename(rel) || !isImagePath(file) || !rel) {
    throw new Error('Select an image directly inside the configured gallery');
  }
  const image = await galleryImage(file);
  if (!image) throw new Error('Gallery image was not found');
  return { ...image, meta: await galleryMetadata(file) };
}

export async function directoryAvailable(path: string): Promise<boolean> {
  if (!path) return false;
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (hasFileError(error, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM')) return false;
    throw error;
  }
}
