import { createHash } from 'node:crypto';
import { mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { hasFileError, writeAtomic } from './registry.js';
import { isImagePath } from './scanners.js';

export const THUMBNAIL_BASE64_BUDGET = 650 * 1024;
const BATCH_PATH_BUDGET = 128 * 1024;
const THUMBNAIL_QUALITY = 78;
const BUILTIN_SCHEME = 'builtin:';
const BUILTIN_COVERS = 'builtin://covers/';
const MAX_SOURCE_BYTES = Math.floor(THUMBNAIL_BASE64_BUDGET / 4) * 3;
const imageMimes = new Map([
  ['.webp', 'image/webp'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
]);

export type ThumbnailResult = {
  ok: true;
  path: string;
  dataUrl: string;
  bytes: number;
  maxWidth: number;
  cached: boolean;
} | {
  ok: false;
  path: string;
  error: { code: string; message: string } | 'path_not_allowed' | 'sharp_unavailable';
};

export interface ThumbnailBatchResult {
  items: ThumbnailResult[];
  truncated: boolean;
  remainingPaths: string[];
}

export interface ThumbnailSources {
  directories: string[];
  covers: string[];
  builtinCoverDirectories?: { root: string; directory: string }[];
}

type ThumbnailFailure = Extract<ThumbnailResult, { ok: false }>;
type CanonicalImage = { path: string; canonical: string };

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

async function canonicalPaths(paths: string[]): Promise<string[]> {
  const results = await Promise.all(paths.filter(Boolean).map(async (path) => {
    try {
      return await realpath(path);
    } catch (error) {
      if (hasFileError(error, 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EINVAL', 'ELOOP')) return null;
      throw error;
    }
  }));
  return results.filter((path) => path !== null);
}

function isWithin(root: string, path: string): boolean {
  const difference = relative(root, path);
  return difference !== '' && difference !== '..' && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}

async function canonicalBuiltinRoots(sources: NonNullable<ThumbnailSources['builtinCoverDirectories']>) {
  const candidates = await Promise.all(sources.map(async ({ root, directory }) => {
    const [canonicalRoot, canonicalDir] = await canonicalPaths([root, directory]);
    if (!canonicalRoot || !canonicalDir) return undefined;
    return isWithin(canonicalRoot, canonicalDir) ? canonicalDir : null;
  }));
  return { roots: candidates.filter((directory) => typeof directory === 'string'), rejected: candidates.includes(null) };
}

async function createAuthorization(sources: ThumbnailSources) {
  const [roots, coverPaths, builtinRoots] = await Promise.all([
    canonicalPaths(sources.directories),
    canonicalPaths(sources.covers.filter((path) => !path.startsWith(BUILTIN_SCHEME))),
    canonicalBuiltinRoots(sources.builtinCoverDirectories ?? []),
  ]);
  const covers = new Set(coverPaths.map(pathKey));
  const isAllowed = (path: string) => covers.has(pathKey(path)) || roots.some((root) => isWithin(root, path));
  const builtinCovers = new Set(sources.covers);
  return async (path: string) => {
    if (!path.startsWith(BUILTIN_SCHEME)) return authorize(path, path, isAllowed);
    const filename = path.slice(BUILTIN_COVERS.length);
    if (!path.startsWith(BUILTIN_COVERS) || !builtinCovers.has(path) || !filename || /[^a-zA-Z0-9._-]/.test(filename)
      || filename.includes('..') || !imageMimes.has(extname(filename).toLowerCase())) {
      return { ok: false, path, error: 'path_not_allowed' } as const;
    }
    for (const root of builtinRoots.roots) {
      const image = await authorize(path, join(root, filename), (canonical) => pathKey(dirname(canonical)) === pathKey(root));
      if ('canonical' in image || typeof image.error === 'string' || image.error.code !== 'source_missing') return image;
    }
    if (builtinRoots.rejected) return { ok: false, path, error: 'path_not_allowed' } as const;
    return failure(path, 'source_missing', 'Bundled cover was not found');
  };
}

function failure(path: string, code: string, message: string): ThumbnailFailure {
  return { ok: false, path, error: { code, message } };
}

async function authorize(path: string, source: string, isAllowed: (path: string) => boolean): Promise<CanonicalImage | ThumbnailFailure> {
  if (!isImagePath(path)) return failure(path, 'unsupported_extension', 'Use a PNG, JPEG or WebP image');
  let canonical: string;
  try {
    canonical = await realpath(source);
  } catch (error) {
    if (hasFileError(error, 'ENOENT', 'ENOTDIR')) return failure(path, 'source_missing', 'Image file was not found');
    return { ok: false, path, error: 'path_not_allowed' };
  }
  if (!isAllowed(canonical)) return { ok: false, path, error: 'path_not_allowed' };
  return { path, canonical };
}

function encodedBytes(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

async function readSmallImage({ path, canonical }: CanonicalImage, size: number, maxWidth: number): Promise<ThumbnailResult> {
  if (size > MAX_SOURCE_BYTES) return { ok: false, path, error: 'sharp_unavailable' };
  const mime = imageMimes.get(extname(path).toLowerCase());
  if (!mime) return failure(path, 'unsupported_extension', 'Use a PNG, JPEG or WebP image');
  const file = await open(canonical, 'r');
  try {
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read({ buffer, offset, length: buffer.length - offset });
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const current = await file.stat();
    if (current.size > MAX_SOURCE_BYTES || offset > MAX_SOURCE_BYTES) return { ok: false, path, error: 'sharp_unavailable' };
    if (offset !== size || current.size !== size) {
      return failure(path, 'source_changed', 'Image changed while reading its thumbnail. Retry the request.');
    }
    return { ok: true, path, dataUrl: `data:${mime};base64,${buffer.subarray(0, offset).toString('base64')}`,
      bytes: offset, maxWidth, cached: false };
  } finally {
    await file.close();
  }
}

export class ThumbnailService {
  private readonly cacheDir: string;
  private sharpLoader?: Promise<typeof import('sharp')['default'] | undefined>;

  constructor(dataDir: string) {
    this.cacheDir = join(dataDir, 'cache', 'thumbnails');
  }

  async get({ path, maxWidth }: { path: string; maxWidth?: number }, sources: ThumbnailSources): Promise<ThumbnailResult> {
    const authorizeImage = await createAuthorization(sources);
    const image = await authorizeImage(path);
    return 'canonical' in image ? this.render(image, maxWidth) : image;
  }

  private async render({ path, canonical }: CanonicalImage, maxWidth = 320): Promise<ThumbnailResult> {
    if (!Number.isFinite(maxWidth)) return failure(path, 'invalid_width', 'maxWidth must be a finite number');
    const width = Math.max(64, Math.min(640, Math.round(maxWidth)));
    try {
      const source = await stat(canonical);
      if (!source.isFile()) return failure(path, 'source_missing', 'Image file was not found');
      this.sharpLoader ??= import('sharp').then(({ default: sharp }) => {
        if (process.platform === 'win32') sharp.cache({ files: 0 });
        return sharp;
      }, () => undefined);
      const sharp = await this.sharpLoader;
      if (!sharp) return await readSmallImage({ path, canonical }, source.size, width);
      const key = createHash('sha256').update(JSON.stringify([canonical, source.mtimeMs, source.size, width, THUMBNAIL_QUALITY]), 'utf8').digest('hex');
      const cachedPath = join(this.cacheDir, `${key}.webp`);
      let webp = await readFile(cachedPath).catch((error: unknown) => {
        if (hasFileError(error, 'ENOENT')) return null;
        throw error;
      });
      const cached = webp !== null;
      if (!webp) {
        webp = await sharp(canonical).rotate()
          .resize({ width, height: width, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: THUMBNAIL_QUALITY }).toBuffer();
        const current = await stat(canonical);
        if (current.mtimeMs !== source.mtimeMs || current.size !== source.size) {
          return failure(path, 'source_changed', 'Image changed while generating its thumbnail. Retry the request.');
        }
        if (encodedBytes(webp.length) <= THUMBNAIL_BASE64_BUDGET) {
          await mkdir(this.cacheDir, { recursive: true });
          await writeAtomic(cachedPath, webp);
        }
      }
      if (encodedBytes(webp.length) > THUMBNAIL_BASE64_BUDGET) {
        return failure(path, 'thumbnail_too_large', 'Request a smaller maxWidth for this image');
      }
      return { ok: true, path, dataUrl: `data:image/webp;base64,${webp.toString('base64')}`, bytes: webp.length, maxWidth: width, cached };
    } catch (error) {
      if (hasFileError(error, 'ENOENT', 'ENOTDIR')) return failure(path, 'source_missing', 'Image file was not found');
      return failure(path, 'thumbnail_failed', 'The image could not be decoded or its thumbnail could not be cached');
    }
  }

  async getBatch({ paths, maxWidth }: { paths: string[]; maxWidth?: number }, sources: ThumbnailSources): Promise<ThumbnailBatchResult> {
    // Reserve room for both per-image metadata and the retry list within the MCP result limit.
    if (paths.length > 256 || Buffer.byteLength(JSON.stringify(paths), 'utf8') > BATCH_PATH_BUDGET) {
      throw new Error('Split the thumbnail request into smaller batches');
    }
    const items: ThumbnailResult[] = [];
    const remainingPaths: string[] = [];
    const authorizeImage = await createAuthorization(sources);
    const images = await Promise.all(paths.map(authorizeImage));
    let remainingBytes = THUMBNAIL_BASE64_BUDGET;
    for (const image of images) {
      if (!('canonical' in image)) {
        items.push(image);
        continue;
      }
      if (remainingPaths.length > 0) {
        remainingPaths.push(image.path);
        continue;
      }
      const item = await this.render(image, maxWidth);
      if (item.ok) {
        const size = encodedBytes(item.bytes);
        if (size > remainingBytes) {
          remainingPaths.push(image.path);
          continue;
        }
        remainingBytes -= size;
      }
      items.push(item);
    }
    return { items, truncated: remainingPaths.length > 0, remainingPaths };
  }
}
