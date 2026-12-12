import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { StudioClient } from './client';
import type { ThumbnailBatchResult, ThumbnailResult } from './contracts';

export const THUMBNAIL_BATCH_SIZE = 10;
export type ThumbnailFetcher = (paths: string[], maxWidth: number) => Promise<ThumbnailBatchResult>;

export async function fetchThumbnailBatches(
  paths: Iterable<string>, maxWidth: number, fetch: ThumbnailFetcher, emit: (path: string, result?: ThumbnailResult) => void,
) {
  const unique = [...new Set(paths)];
  for (let start = 0; start < unique.length; start += THUMBNAIL_BATCH_SIZE) {
    let batch = unique.slice(start, start + THUMBNAIL_BATCH_SIZE);
    while (batch.length) {
      try {
        const result = await fetch(batch, maxWidth);
        const items = new Map(result.items.map((item) => [item.path, item]));
        const deferred = new Set(result.truncated ? result.remainingPaths : []);
        const next = batch.filter((path) => !items.has(path) && deferred.has(path));
        if (next.length === batch.length) {
          // A response that never makes progress must not keep the queue busy forever.
          for (const path of batch) emit(path);
          break;
        }
        for (const path of batch) if (items.has(path) || !deferred.has(path)) emit(path, items.get(path));
        batch = next;
      } catch {
        for (const path of batch) emit(path);
        break;
      }
    }
  }
}

interface Thumbnail {
  state: 'pending' | 'ready' | 'missing';
  url?: string;
}
const pending: Thumbnail = { state: 'pending' };
const missing: Thumbnail = { state: 'missing' };
const supportedImage = /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+=*$/;

export class ThumbnailQueue {
  private cache = new Map<string, Thumbnail>();
  private listeners = new Map<string, Set<() => void>>();
  private queued = new Map<number, Map<string, Set<string>>>();
  private scheduled = false;
  private busy = false;

  constructor(private readonly call: StudioClient) {}

  read(path: string, width: number, version?: number) {
    return this.cache.get(thumbnailKey(path, width, version)) ?? pending;
  }

  subscribe(key: string, listener: () => void) {
    const listeners = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  private set(key: string, value: Thumbnail) {
    this.cache.set(key, value);
    this.listeners.get(key)?.forEach((notify) => notify());
  }

  request(path: string, width: number, version?: number) {
    const key = thumbnailKey(path, width, version);
    if (!this.cache.has(key)) {
      this.cache.set(key, pending);
      const paths = this.queued.get(width) ?? new Map<string, Set<string>>();
      const versions = paths.get(path) ?? new Set<string>();
      versions.add(key);
      paths.set(path, versions);
      this.queued.set(width, paths);
    }
    if (this.scheduled || this.busy || this.queued.size === 0) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      void this.drain();
    });
  }

  private async drain() {
    this.busy = true;
    try {
      while (this.queued.size) {
        const [width, paths] = this.queued.entries().next().value!;
        this.queued.delete(width);
        await fetchThumbnailBatches(paths.keys(), width, (paths, maxWidth) =>
          this.call('studio_get_thumbnail', { paths, maxWidth }), (path, result) => {
          const image: Thumbnail = result?.ok && supportedImage.test(result.dataUrl)
            ? { state: 'ready', url: result.dataUrl } : missing;
          for (const key of paths.get(path) ?? []) this.set(key, image);
        });
      }
    } finally {
      this.busy = false;
    }
  }

  retryMissing() {
    for (const [key, value] of this.cache) {
      if (value.state !== 'missing') continue;
      this.cache.delete(key);
      if (!this.listeners.has(key)) continue;
      const [width, path, version] = JSON.parse(key) as [number, string, number | null];
      this.request(path, width, version ?? undefined);
      this.listeners.get(key)?.forEach((notify) => notify());
    }
  }
}

const thumbnailKey = (path: string, width: number, version?: number) => JSON.stringify([width, path, version ?? null]);

export function useThumbnails(queue: ThumbnailQueue, path: string | null | undefined, width = 320, version?: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [visiblePath, setVisiblePath] = useState<string>();
  const key = path ? thumbnailKey(path, width, version) : '';
  useEffect(() => {
    if (!key || !ref.current) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisiblePath(key);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
      setVisiblePath(key);
      observer.disconnect();
    }, { rootMargin: '100px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [key]);
  useEffect(() => {
    if (path && visiblePath === key) queue.request(path, width, version);
  }, [key, path, queue, version, visiblePath, width]);
  const thumbnail = useSyncExternalStore(
    (notify) => key ? queue.subscribe(key, notify) : () => {},
    () => path ? queue.read(path, width, version) : missing,
    () => path ? pending : missing,
  );
  return { ref, thumbnail };
}
