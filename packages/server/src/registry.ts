import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ZodType } from 'zod';
import { createDefaultInventory, createDefaultRegistry } from './defaults.js';
import { StudioError } from './errors.js';
import { parseUtf8Json } from './json.js';
import { backendStatusEntrySchema, backendStatusesSchema, inventorySchema, registrySchema } from './schema.js';
import type { Backend, BackendStatusEntry, BackendStatuses, Registry, RemoteInventory } from './schema.js';

export function resolveDataDir(args = process.argv.slice(2), env = process.env): string {
  const prefix = '--data-dir=';
  const cliDir = args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  return resolve(cliDir || env.AI_STUDIO_DATA_DIR || env.PLUGIN_DATA || join(homedir(), '.gemini', 'ai-image-studio-data'));
}

export function hasFileError(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code);
}

export async function writeAtomic(path: string, data: string | Buffer, mode?: number): Promise<void> {
  const temporary = join(dirname(path), `.studio-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, data, { encoding: 'utf8', flag: 'wx', flush: true, mode });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readOrSeed<T>(path: string, schema: ZodType<T>, seed: () => T): Promise<T> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (!hasFileError(error, 'ENOENT')) throw error;
    const data = schema.parse(seed());
    await writeDocument(path, data);
    return data;
  }

  try {
    return schema.parse(parseUtf8Json(text));
  } catch (error) {
    throw new Error(`Invalid Studio data in ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function writeDocument(path: string, data: unknown) {
  return writeAtomic(path, `${JSON.stringify(data, null, 2)}\n`);
}

const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 5_000;

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (hasFileError(error, 'ESRCH')) return false;
    if (hasFileError(error, 'EPERM')) return true;
    throw error;
  }
}

async function recoverStaleLock(path: string): Promise<void> {
  try {
    const initial = await lstat(path);
    if (!initial.isFile() || Date.now() - initial.mtimeMs <= LOCK_STALE_MS) return;
    const owner = initial.size <= 16 ? (await readFile(path, 'utf8')).trim() : '';
    const pid = Number(owner);
    if (Number.isInteger(pid) && pid > 0 && pid <= 2_147_483_647 && processIsRunning(pid)) return;

    // A competing process may have recovered the old lock while we were examining it.
    const current = await lstat(path);
    if (current.ino === initial.ino && current.dev === initial.dev && current.birthtimeMs === initial.birthtimeMs
        && current.mtimeMs === initial.mtimeMs && current.isFile()) {
      await rm(path);
    }
  } catch (error) {
    if (!hasFileError(error, 'ENOENT', 'EBUSY', 'EPERM')) throw error;
  }
}

export async function acquireLock(path: string) {
  const deadline = performance.now() + LOCK_WAIT_MS;
  let delay = 15;
  while (true) {
    try {
      return await open(path, 'wx');
    } catch (error) {
      if (!hasFileError(error, 'EEXIST')) throw error;
      await recoverStaleLock(path);
      if (performance.now() >= deadline) throw new Error('Timed out waiting for the Studio data lock');
      await sleep(delay);
      delay = Math.min(delay * 2, 120);
    }
  }
}

export interface StudioDocuments {
  registry: Registry;
  remoteInventory: RemoteInventory;
  backendStatuses: BackendStatuses;
}

type RegistryChange = (registry: Registry, inventory: RemoteInventory, statuses: BackendStatuses) => void;
type RelatedWrite = { path: string; previous: unknown; next: unknown };

export function assertActiveBackend(registry: Registry, backendId: string): void {
  if (registry.settings.active_backend_id !== backendId) {
    throw new StudioError('backend_changed', '当前活动后端已切换，请刷新后再试。');
  }
}

export function sameBackendEndpoint(before: Backend, after: Backend): boolean {
  if (before.type === 'colab_direct' && after.type === 'colab_direct') {
    return (['accelerator', 'high_mem', 'launch_profile', 'model_source', 'drive_models_root', 'transport',
      'idle_shutdown_minutes', 'proxy_url'] as const).every(key => before[key] === after[key]);
  }
  return before.type === after.type
    && ('base_url' in before ? before.base_url : undefined) === ('base_url' in after ? after.base_url : undefined)
    && ('drive_models_root' in before ? before.drive_models_root : undefined) === ('drive_models_root' in after ? after.drive_models_root : undefined);
}

export class StudioStore {
  readonly dataDir: string;
  private readonly registryPath: string;
  private readonly inventoryPath: string;
  private readonly statusPath: string;

  constructor(dataDir: string) {
    this.dataDir = resolve(dataDir);
    this.registryPath = join(this.dataDir, 'studio_registry.json');
    this.inventoryPath = join(this.dataDir, 'remote_inventory.json');
    this.statusPath = join(this.dataDir, 'backend_status.json');
  }

  private async serial<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(this.dataDir, { recursive: true });
    const path = join(this.dataDir, '.lock');
    const lock = await acquireLock(path);
    try {
      await lock.writeFile(`${process.pid}\n`, 'utf8');
      return await operation();
    } finally {
      try {
        await lock.close();
      } finally {
        await rm(path, { force: true });
      }
    }
  }

  private async readDocuments(): Promise<StudioDocuments> {
    const registry = await readOrSeed(this.registryPath, registrySchema, createDefaultRegistry);
    const remoteInventory = await readOrSeed(this.inventoryPath, inventorySchema, createDefaultInventory);
    const backendStatuses = await readOrSeed(this.statusPath, backendStatusesSchema, () => ({}));
    return { registry, remoteInventory, backendStatuses };
  }

  runSerialized<T>(operation: () => Promise<T>): Promise<T> {
    return this.serial(operation);
  }

  readRegistryUnlocked(): Promise<Registry> {
    return readOrSeed(this.registryPath, registrySchema, createDefaultRegistry);
  }

  initialize() {
    return this.serial(() => this.readDocuments());
  }

  private async writeRegistry(registry: Registry | undefined, related: RelatedWrite[]): Promise<void> {
    const committed: RelatedWrite[] = [];
    try {
      // Invalidate related entries first so an interrupted write cannot publish stale data for the new registry.
      for (const change of related) {
        await writeDocument(change.path, change.next);
        committed.push(change);
      }
      if (registry) await writeDocument(this.registryPath, registry);
    } catch (error) {
      const rollback = await Promise.allSettled(committed.map(({ path, previous }) => writeDocument(path, previous)));
      const failures = rollback.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
      if (failures.length) throw new AggregateError([error, ...failures], 'Studio could not roll back related registry changes');
      throw error;
    }
  }

  updateRegistry(
    change: RegistryChange,
    validate?: RegistryChange,
    options?: { afterCommit?: (updated: Registry) => Promise<void> },
  ): Promise<Registry> {
    return this.serial(async () => {
      const { registry, remoteInventory, backendStatuses } = await this.readDocuments();
      const previousBackends = new Map(registry.backends.map((backend) => [backend.id, { ...backend }]));
      change(registry, remoteInventory, backendStatuses);
      const updated = registrySchema.parse(registry);
      const changedIds = updated.backends.filter((backend) => {
        const previous = previousBackends.get(backend.id);
        return previous && !sameBackendEndpoint(previous, backend);
      }).map(({ id }) => id);
      const staleStatusIds = changedIds.filter((id) => Object.hasOwn(backendStatuses, id));
      const staleInventoryIds = changedIds.filter((id) => Object.hasOwn(remoteInventory, id));
      const related: RelatedWrite[] = [];
      const statuses = { ...backendStatuses };
      if (staleStatusIds.length) {
        for (const id of staleStatusIds) delete statuses[id];
        related.push({ path: this.statusPath, previous: backendStatuses, next: statuses });
      }
      const inventory = { ...remoteInventory };
      if (staleInventoryIds.length) {
        for (const id of staleInventoryIds) delete inventory[id];
        related.push({ path: this.inventoryPath, previous: remoteInventory, next: inventory });
      }
      validate?.(updated, inventory, statuses);
      await this.writeRegistry(updated, related);
      if (options?.afterCommit) await options.afterCommit(updated);
      return updated;
    });
  }

  updateInventory(change: (inventory: RemoteInventory, registry: Registry, statuses: BackendStatuses) => void): Promise<RemoteInventory> {
    return this.serial(async () => {
      const { registry, remoteInventory, backendStatuses } = await this.readDocuments();
      change(remoteInventory, registry, backendStatuses);
      const updated = inventorySchema.parse(remoteInventory);
      await writeDocument(this.inventoryPath, updated);
      return updated;
    });
  }

  updateBackendStatus(
    backendId: string,
    updater: (previous: BackendStatusEntry | undefined, documents: StudioDocuments) => BackendStatusEntry | undefined,
    { activeOnly = false } = {},
  ): Promise<BackendStatusEntry | undefined> {
    return this.serial(async () => {
      const documents = await this.readDocuments();
      const { registry, backendStatuses } = documents;
      if (activeOnly) assertActiveBackend(registry, backendId);
      if (!registry.backends.some(({ id }) => id === backendId)) {
        throw new StudioError('unknown_backend', `Unknown backend ${backendId}`);
      }
      const previous = Object.hasOwn(backendStatuses, backendId) ? backendStatuses[backendId] : undefined;
      const proposal = updater(previous, documents);
      if (proposal === undefined) return undefined;
      const updated = backendStatusEntrySchema.parse(proposal);
      await writeDocument(this.statusPath, { ...backendStatuses, [backendId]: updated });
      return updated;
    });
  }

  deleteBackend(id: string): Promise<boolean> {
    return this.serial(async () => {
      const { registry, remoteInventory, backendStatuses } = await this.readDocuments();
      const backends = registry.backends.filter((backend) => backend.id !== id);
      const deleted = backends.length !== registry.backends.length;
      const updated = registrySchema.parse({ ...registry, backends });
      const related: RelatedWrite[] = [];
      for (const [path, entries] of [[this.inventoryPath, remoteInventory], [this.statusPath, backendStatuses]] as const) {
        if (!Object.hasOwn(entries, id)) continue;
        const remaining = { ...entries };
        delete remaining[id];
        related.push({ path, previous: entries, next: remaining });
      }
      await this.writeRegistry(deleted ? updated : undefined, related);
      return deleted;
    });
  }
}
