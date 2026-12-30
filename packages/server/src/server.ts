import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { assertSafeComfySeeds, hasUnsafeComfySeeds, inspectComfyApi, parseComfyApi } from './comfy.js';
import { emptyBackendInventory } from './defaults.js';
import { StudioError } from './errors.js';
import { parseHttpUrl } from './httpUrl.js';
import { compileGraphForExecution, hasBypassedNodes } from './canvas/bypass.js';
import { WorkflowLayoutStore, workflowLayoutInputSchema } from './canvas/layouts.js';
import { ComfyMonitorManager } from './canvas/monitor.js';
import type { MonitorTarget, WebSocketLike } from './canvas/monitor.js';
import { ObjectInfoCache } from './canvas/objectInfo.js';
import { CanvasRunManager } from './canvas/runner.js';
import { buildClonedComfyWorkflow, expandTemplateWorkflow } from './canvas/templateGraph.js';
import { listPresetPacks, mergePresetPack } from './presets-pack.js';
import { fitInventoryToBudget, mergeWithPreviousInventory, preflightComfyBackend } from './preflight.js';
import { probeHttpBackend } from './probe.js';
import { bridgeMessage, ColabRuntimeManager } from './colab/manager.js';
import type { ColabBridge } from './colab/bridge-cli.js';
import { ColabError } from './colab/protocol.js';
import { assertActiveBackend, hasFileError, resolveDataDir, sameBackendEndpoint, StudioStore } from './registry.js';
import type { StudioDocuments } from './registry.js';
import { directoryAvailable, forwardSlashes, galleryOptionsSchema, getGalleryMeta, scanCharacters, scanGallery } from './scanners.js';
import { backendInventorySchema, backendSchema, backendStatusEntrySchema, comfyGraphSchema, engineSchema, idSchema, nameSchema, nodeMappingSchema, pathSchema, settingsPatchSchema, styleSchema, workflowSchema } from './schema.js';
import type { BackendInventory, BackendStatusEntry, BackendStatuses, Registry, RemoteInventory, Workflow } from './schema.js';
import { ThumbnailService } from './thumbnails.js';

export const APP_RESOURCE_URI = 'ui://ai-image-studio/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';
const FALLBACK_HTML = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>AI Image Studio</title></head><body><main><h1>AI Image Studio</h1><p>The Studio interface is awaiting its first build.</p></main></body></html>';
const APP_ONLY = { ui: { visibility: ['app'] } };
const RESULT_LIMIT = 1024 * 1024;
const BOOTSTRAP_LIMIT = 100_000;
const BOOTSTRAP_DESCRIPTION = 'Loaded the Studio registry.';
const WORKFLOW_DESCRIPTION = 'Read the Studio workflow.';
const CHARACTERS_DESCRIPTION = 'Listed local character LoRAs.';
const INLINE_IMAGE = /data:image\/[^,\s"]*;base64,/i;

export interface StudioServerOptions {
  dataDir?: string;
  serverDir?: string;
  appHtmlPath?: string;
  assetsDir?: string;
  fetchImpl?: typeof fetch;
  colabBridge?: ColabBridge;
  webSocketFactory?: (url: string) => WebSocketLike;
}

function boundedError(message: string): string {
  const bytes = Buffer.alloc(2_048);
  const { written } = new TextEncoder().encodeInto(message, bytes);
  return bytes.toString('utf8', 0, written);
}

function errorResult(error: unknown): CallToolResult {
  const message = boundedError(error instanceof z.ZodError
    ? error.issues.slice(0, 12).map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('\n')
    : error instanceof Error ? error.message : String(error));
  const code = error instanceof StudioError ? error.code : error instanceof z.ZodError ? 'validation_failed' : 'studio_error';
  return { isError: true, content: [{ type: 'text', text: message }], structuredContent: { error: { code, message } } };
}

function successResult(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text }], structuredContent };
}

function resultBytes(text: string, structuredContent: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(successResult(text, structuredContent)), 'utf8');
}

function summary(registry: Registry) {
  return { backends: registry.backends.length, engines: registry.engines.length, workflows: registry.workflows.length, styles: registry.styles.length };
}

function containsInlineImage(graph: Extract<Workflow, { mode: 'comfy_api' }>['raw_api_json']) {
  return INLINE_IMAGE.test(JSON.stringify(graph))
    || Object.values(graph).some(({ class_type }) => /image.*base64|base64.*image/i.test(class_type));
}

function bootstrapRegistry(registry: Registry, omitAllGraphs = false) {
  const omitted_workflow_ids: string[] = [];
  const workflows = registry.workflows.map((workflow) => {
    if (workflow.mode !== 'comfy_api') return workflow;
    const { raw_api_json, ...definition } = workflow;
    if (!omitAllGraphs && !containsInlineImage(raw_api_json) && !hasUnsafeComfySeeds(raw_api_json, workflow.node_mapping)) {
      return workflow;
    }
    omitted_workflow_ids.push(workflow.id);
    return definition;
  });
  return omitted_workflow_ids.length ? { registry: { ...registry, workflows }, omitted_workflow_ids } : { registry };
}

function getBackend(registry: Registry, backendId = registry.settings.active_backend_id) {
  const backend = registry.backends.find(({ id }) => id === backendId);
  if (!backend) throw new StudioError('unknown_backend', `Unknown backend ${backendId}`);
  return backend;
}

function getInventory(inventory: RemoteInventory, backendId: string): BackendInventory {
  return Object.hasOwn(inventory, backendId) ? inventory[backendId] : emptyBackendInventory();
}

export function scopeColabInventory(
  backends: readonly Registry['backends'][number][],
  activeEndpoints: Readonly<Record<string, string>>,
  localInventories: ReadonlyMap<string, { endpoint: string; inventory: BackendInventory }>,
  inventory: RemoteInventory,
): RemoteInventory {
  let changed = false;
  const scoped: RemoteInventory = { ...inventory };
  for (const backend of backends) {
    if (backend.type !== 'colab_direct') continue;
    const live = activeEndpoints[backend.id];
    const entry = localInventories.get(backend.id);
    if (live && entry && entry.endpoint === live) {
      scoped[backend.id] = entry.inventory;
      changed = true;
    } else if (Object.hasOwn(scoped, backend.id)) {
      delete scoped[backend.id];
      changed = true;
    }
  }
  return changed ? scoped : inventory;
}

function bootstrapContext(registry: Registry, inventory: RemoteInventory, statuses: BackendStatuses) {
  const backend = getBackend(registry);
  const backend_status = getBackendStatus(statuses, backend.id) ?? null;
  return { active_backend: backend, backend_status, inventory: getInventory(inventory, backend.id), counts: summary(registry) };
}

function getBackendStatus(statuses: BackendStatuses, backendId: string) {
  return Object.hasOwn(statuses, backendId) ? statuses[backendId] : undefined;
}

function projectBootstrapRegistry(registry: Registry, context: ReturnType<typeof bootstrapContext>) {
  const full = bootstrapRegistry(registry);
  return resultBytes(BOOTSTRAP_DESCRIPTION, { ...full, ...context }) < BOOTSTRAP_LIMIT ? full : bootstrapRegistry(registry, true);
}

function checkBootstrapBudget(projected: ReturnType<typeof bootstrapRegistry>, context: ReturnType<typeof bootstrapContext>) {
  const wire = JSON.stringify(successResult(BOOTSTRAP_DESCRIPTION, { ...projected, ...context }));
  if (INLINE_IMAGE.test(wire)) throw new StudioError('inline_image', 'Store Studio images as local file paths');
  if (Buffer.byteLength(wire, 'utf8') >= BOOTSTRAP_LIMIT) {
    throw new StudioError('bootstrap_too_large', 'Studio metadata and active inventory must fit in a bootstrap result smaller than 100 KB');
  }
}

function checkRegistryBudget(registry: Registry, inventory: RemoteInventory, statuses: BackendStatuses) {
  checkBootstrapBudget(bootstrapRegistry(registry, true), bootstrapContext(registry, inventory, statuses));
}

function prepareBackendStatus(
  backendId: string,
  fields: Omit<BackendStatusEntry, 'updated_at'>,
  { registry, remoteInventory, backendStatuses }: StudioDocuments,
): BackendStatusEntry {
  const updated = { ...fields, updated_at: new Date().toISOString() };
  checkRegistryBudget(registry, remoteInventory, { ...backendStatuses, [backendId]: updated });
  return updated;
}

function checkWorkflowBudget(workflow: Workflow) {
  if (resultBytes(WORKFLOW_DESCRIPTION, { workflow }) >= RESULT_LIMIT) {
    throw new StudioError('workflow_too_large', 'This workflow is too large to retrieve in one tool response');
  }
}

type SaveConflictCode = 'record_conflict' | 'workflow_conflict';

function saveRecord<T extends { id: string }>(
  records: T[], record: T, overwrite: boolean, conflictCode: SaveConflictCode,
): void {
  const index = records.findIndex(({ id }) => id === record.id);
  if (index === -1) records.push(record);
  else if (overwrite) records[index] = record;
  else {
    const kind = conflictCode === 'workflow_conflict' ? 'Workflow' : 'Record';
    throw new StudioError(conflictCode, `${kind} ${record.id} already exists. Set overwrite to true to replace it.`);
  }
}

function deleteRecord<T extends { id: string }>(records: T[], id: string): boolean {
  const index = records.findIndex((record) => record.id === id);
  if (index === -1) return false;
  records.splice(index, 1);
  return true;
}

async function getAppHtml(serverDir: string, appHtmlPath?: string): Promise<string> {
  for (const path of [appHtmlPath, resolve(serverDir, '..', 'ui', 'app.html')]) {
    if (!path) continue;
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if (!hasFileError(error, 'ENOENT', 'ENOTDIR')) throw error;
    }
  }
  return FALLBACK_HTML;
}

export async function createStudioServer(options: StudioServerOptions = {}): Promise<McpServer> {
  const store = new StudioStore(options.dataDir ?? resolveDataDir());
  await store.initialize();
  const layoutStore = new WorkflowLayoutStore(store.dataDir, (op) => store.runSerialized(op));
  const objectInfo = new ObjectInfoCache(options.fetchImpl);
  const monitor = new ComfyMonitorManager({ fetchImpl: options.fetchImpl, webSocketFactory: options.webSocketFactory });
  const runner = new CanvasRunManager(monitor, options.fetchImpl);
  const thumbnails = new ThumbnailService(store.dataDir);
  const server = new McpServer({ name: 'ai-image-studio', version: '1.0.0' });
  const colab = new ColabRuntimeManager(store, options.fetchImpl, undefined, options.colabBridge);
  const colabInventories = new Map<string, { endpoint: string; inventory: BackendInventory }>();
  const liveRemoteInventory = (registry: Registry, inventory: RemoteInventory) =>
    scopeColabInventory(registry.backends, colab.activeEndpoints(registry.backends), colabInventories, inventory);
  server.server.onclose = () => {
    colabInventories.clear();
    runner.dispose();
    monitor.dispose();
    objectInfo.clear();
    return colab.dispose();
  };
  const serverDir = options.serverDir ?? dirname(fileURLToPath(import.meta.url));
  const pluginRoot = resolve(serverDir, '..', '..');
  const devBundleRoot = resolve(serverDir, '..', '..', '..', 'plugin-bundle');
  const builtinCoverDirectories = options.assetsDir
    ? [{ root: dirname(resolve(options.assetsDir)), directory: resolve(options.assetsDir, 'covers') }]
    : [pluginRoot, devBundleRoot].map((root) => ({ root, directory: resolve(root, 'assets', 'covers') }));
  const appHtmlPath = options.appHtmlPath ?? process.env.AI_STUDIO_APP_HTML;
  const resourceMeta = { ui: { prefersBorder: false } };

  server.registerResource('AI Image Studio', APP_RESOURCE_URI, { mimeType: APP_MIME_TYPE, _meta: resourceMeta }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: APP_MIME_TYPE, _meta: resourceMeta, text: await getAppHtml(serverDir, appHtmlPath) }],
  }));

  function tool<Args>(
    name: string,
    description: string,
    inputSchema: StandardSchemaWithJSON<unknown, Args>,
    run: (args: Args) => Record<string, unknown> | Promise<Record<string, unknown>>,
    metadata: Record<string, unknown> | null = APP_ONLY,
    limit = RESULT_LIMIT,
    textMode: 'description' | 'json' = 'description',
  ) {
    // The SDK formats schema issues before invoking handlers. Bound those errors as well.
    const standard = inputSchema['~standard'];
    const boundedInput: typeof inputSchema = { '~standard': {
      ...standard,
      async validate(value) {
        const result = await standard.validate(value);
        if (!result.issues) return result;
        const message = result.issues.slice(0, 12).map((issue) => {
          const path = issue.path?.map((part) => String(typeof part === 'object' ? part.key : part)).join('.');
          return path ? `${path}: ${issue.message}` : issue.message;
        }).join('\n');
        return { issues: [{ message: boundedError(message) }] };
      },
    } };
    server.registerTool(name, { description, inputSchema: boundedInput, ...(metadata ? { _meta: metadata } : {}) }, async (args) => {
      try {
        const result = await run(args);
        if (textMode === 'json') {
          const jsonText = JSON.stringify(result);
          if (resultBytes(jsonText, result) < limit) return successResult(jsonText, result);
        }
        if (resultBytes(description, result) >= limit) {
          throw new StudioError('result_too_large', `The ${name} result exceeds its ${limit}-byte budget`);
        }
        return successResult(description, result);
      } catch (error) {
        if (name.startsWith('studio_colab_')) {
          const code = error instanceof ColabError ? error.code : 'COLAB_FAILED';
          return errorResult(new StudioError(code, bridgeMessage(code) ?? `Colab: ${code}`));
        }
        return errorResult(error);
      }
    });
  }

  async function checkHealth(settings: Registry['settings']) {
    const [output_dir_available, local_loras_dir_available, k2_plugin_dir_available] = await Promise.all([
      directoryAvailable(settings.output_dir), directoryAvailable(settings.local_loras_dir), directoryAvailable(settings.k2_plugin_dir),
    ]);
    return { output_dir_available, local_loras_dir_available, k2_plugin_dir_available };
  }

  tool('open_studio', 'Opened AI Image Studio.', z.object({ backendId: idSchema.optional() }), async ({ backendId }) => {
    const { registry } = await store.initialize();
    return {
      schema_version: registry.schema_version, active_backend: getBackend(registry, backendId), counts: summary(registry),
      health: await checkHealth(registry.settings),
    };
  }, {
    ui: { resourceUri: APP_RESOURCE_URI },
    'com.google.antigravity/ui': { entrypoints: [
      { type: 'aux_pane', title: 'AI Image Studio' }, { type: 'global', title: 'AI Image Studio' },
    ] },
  });

  tool('studio_ensure_output_dir', 'Created the configured Studio output directory.', z.object({}), async () => {
    const { registry } = await store.initialize();
    const outputDir = registry.settings.output_dir;
    let existed = false;
    try {
      const info = await stat(outputDir);
      if (!info.isDirectory()) {
        throw new StudioError('output_dir_not_directory', '输出路径已存在且不是文件夹，请在「后端与路径」修改为其他目录。');
      }
      existed = true;
    } catch (error) {
      if (!hasFileError(error, 'ENOENT')) throw error;
      await mkdir(outputDir, { recursive: true });
    }
    return { output_dir: outputDir, created: !existed, health: await checkHealth(registry.settings) };
  });

  const colabTarget = z.object({ backendId: idSchema.optional() });
  const transportSchema = z.enum(['ws_tunnel', 'cloudflared']);
  const accountSchema = z.object({ email: z.email() });
  tool('studio_colab_state', 'Read Colab state.', colabTarget, ({ backendId }) => colab.snapshot(backendId));
  tool('studio_colab_save_rclone_config', 'Save or clear authorized rclone configuration.',
    z.object({ rclone_config: z.string().max(262144) }), input => colab.saveRcloneConfig(input.rclone_config));
  tool('studio_colab_begin_login', 'Begin Google sign-in.', colabTarget.extend({ include_drive_scope: z.boolean().optional() }),
    input => colab.beginLogin(input.include_drive_scope, input.backendId));
  tool('studio_colab_complete_login', 'Complete Google sign-in.', colabTarget.extend({ callback_or_code: z.string().max(16384) }),
    input => colab.completeLogin(input.callback_or_code, input.backendId));
  tool('studio_colab_select_account', 'Select a Colab account.', accountSchema, input => colab.selectAccount(input.email));
  tool('studio_colab_remove_account', 'Remove a Colab account.', accountSchema, input => colab.removeAccount(input.email));
  const colabStart = colabTarget.extend({
    accelerator: z.enum(['NONE', 'T4', 'L4', 'A100']).optional(), high_mem: z.boolean().optional(),
    launch_profile: z.enum(['krea2']).optional(),
    model_source: z.enum(['drive_first', 'rclone_fallback', 'hf_direct']).optional(),
    transport: transportSchema.optional(), account: z.email().optional(),
  });
  tool('studio_colab_start', 'Attach or start Colab.', colabStart, ({ backendId, ...options }) => colab.start(backendId, options));
  tool('studio_colab_adopt', 'Adopt a running Colab runtime or wait for one from the web.',
    colabStart.extend({ wait: z.boolean().optional(), adopt_only: z.boolean().optional() }),
    ({ backendId, ...options }) => colab.adoptWebRuntime(backendId, options));
  tool('studio_colab_continue_drive', 'Continue Colab setup.', colabTarget.extend({
    mode: z.enum(['retry_drive', 'fallback_rclone', 'fallback_hf']),
  }), input => colab.continueAfterDriveConsent(input.backendId, input.mode));
  tool('studio_colab_restart_comfy', 'Restart ComfyUI.', colabTarget, input => colab.restartComfyUI(input.backendId));
  tool('studio_colab_switch_transport', 'Switch Colab transport.', colabTarget.extend({ transport: transportSchema }),
    input => colab.switchTransport(input.backendId, input.transport));
  tool('studio_colab_stop', 'Cancel acquisition only or stop and release Colab.',
    colabTarget.extend({ cancel_only: z.boolean().optional() }),
    async (input) => {
      const snapshot = await colab.stopRuntime(input.backendId, { cancelOnly: input.cancel_only });
      if (!input.cancel_only) colabInventories.delete(snapshot.backendId);
      return snapshot;
    });

  tool('get_studio_config', 'Read the Studio configuration.', z.object({}), async () => {
    const { registry, remoteInventory, backendStatuses } = await store.initialize();
    const scopedInventory = liveRemoteInventory(registry, remoteInventory);
    const context = bootstrapContext(registry, scopedInventory, backendStatuses);
    const projected = projectBootstrapRegistry(registry, context);
    const endpoints = colab.activeEndpoints(registry.backends);
    const metadata = { remote_inventory: scopedInventory, backend_statuses: backendStatuses,
      ...(Object.keys(endpoints).length && { colab_active_endpoints: endpoints }) };
    const full = { ...projected, ...metadata };
    if (resultBytes(JSON.stringify(full), full) < RESULT_LIMIT) return full;
    return { ...bootstrapRegistry(registry, true), ...metadata };
  }, null, RESULT_LIMIT, 'json');

  tool('update_remote_inventory', 'Updated the backend inventory.', z.object({
    backendId: idSchema,
    inventory: backendInventorySchema.partial(),
    mode: z.enum(['merge', 'replace']).default('merge'),
  }), async ({ backendId, inventory, mode }) => {
    const initial = await store.initialize();
    const initialBackend = getBackend(initial.registry, backendId);
    if (initialBackend.type === 'colab_direct') {
      const liveColab = colab.activeEndpoints([initialBackend])[initialBackend.id];
      const existing = colabInventories.get(backendId);
      const previous = mode === 'merge' && liveColab && existing?.endpoint === liveColab
        ? existing.inventory
        : emptyBackendInventory();
      const merge = (key: keyof BackendInventory) => [...new Set([...previous[key], ...(inventory[key] ?? [])].map(forwardSlashes))];
      const next = backendInventorySchema.parse({
        core_models: merge('core_models'),
        style_loras: merge('style_loras'),
        character_loras: merge('character_loras'),
      });
      if (backendId === initial.registry.settings.active_backend_id) {
        const scoped = { ...liveRemoteInventory(initial.registry, initial.remoteInventory), [backendId]: next };
        checkRegistryBudget(initial.registry, scoped, initial.backendStatuses);
      }
      if (liveColab) colabInventories.set(backendId, { endpoint: liveColab, inventory: next });
      else colabInventories.delete(backendId);
      return {
        backend_id: backendId, mode,
        counts: { core_models: next.core_models.length, style_loras: next.style_loras.length, character_loras: next.character_loras.length },
        updated_at: new Date().toISOString(),
      };
    }
    const updated = await store.updateInventory((draft, registry, statuses) => {
      getBackend(registry, backendId);
      const previous = mode === 'merge' ? getInventory(draft, backendId) : emptyBackendInventory();
      const merge = (key: keyof BackendInventory) => [...new Set([...previous[key], ...(inventory[key] ?? [])].map(forwardSlashes))];
      draft[backendId] = { core_models: merge('core_models'), style_loras: merge('style_loras'), character_loras: merge('character_loras') };
      if (backendId === registry.settings.active_backend_id) {
        checkRegistryBudget(registry, draft, statuses);
      }
    });
    const { core_models, style_loras, character_loras } = updated[backendId];
    return {
      backend_id: backendId, mode,
      counts: { core_models: core_models.length, style_loras: style_loras.length, character_loras: character_loras.length },
      updated_at: new Date().toISOString(),
    };
  }, null);

  tool('update_backend_status', 'Updated the backend status snapshot.',
    backendStatusEntrySchema.omit({ updated_at: true }).extend({ backendId: idSchema }), async ({ backendId, ...fields }) => {
      const updated = await store.updateBackendStatus(backendId, (_previous, documents) => prepareBackendStatus(backendId, fields, documents));
      return { backend_id: backendId, ...updated };
    }, null);

  tool('studio_probe_backend', 'Probed the HTTP backend.', z.object({ backendId: idSchema.optional() }), async ({ backendId }) => {
    const { registry, backendStatuses } = await store.initialize();
    if (backendId !== undefined) assertActiveBackend(registry, backendId);
    const backend = getBackend(registry, backendId);
    const before = getBackendStatus(backendStatuses, backend.id);
    if (backend.type === 'colab_direct') {
      const base_url = colab.activeEndpoints([backend])[backend.id];
      const result = base_url ? await probeHttpBackend({ ...backend, type: 'http_comfy', base_url }, options.fetchImpl)
        : { status: 'error', summary: 'Colab 运行时未启动，请先在面板点击「一键启动」', latency_ms: 0 };
      return { backend_id: backend.id, ...result, updated_at: new Date().toISOString() };
    }
    const probe = await probeHttpBackend(backend, options.fetchImpl);
    const saved = await store.updateBackendStatus(backend.id, (previous, documents) => {
      const current = getBackend(documents.registry, backend.id);
      if (!sameBackendEndpoint(backend, current)) throw new StudioError('backend_changed', '后端配置已更改，请重新探测。');
      // Compare the fields too in case two updates share the same millisecond timestamp.
      if (previous?.updated_at !== before?.updated_at || JSON.stringify(previous) !== JSON.stringify(before)) return undefined;
      return prepareBackendStatus(backend.id, { status: probe.status, summary: probe.summary, source: 'http_probe' }, documents);
    }, { activeOnly: true });
    if (!saved) return { backend_id: backend.id, stale: true, latency_ms: probe.latency_ms };
    return { backend_id: backend.id, ...probe, updated_at: saved.updated_at };
  });

  tool('studio_preflight_backend', 'Preflighted the ComfyUI backend and synced remote inventory.', z.object({
    backendId: idSchema.optional(),
    workflowId: idSchema.optional(),
    styleId: idSchema.nullable().optional(),
    characters: z.array(pathSchema).max(8).optional(),
  }), async ({ backendId, workflowId, styleId, characters }) => {
    const { registry, remoteInventory } = await store.initialize();
    if (backendId !== undefined) assertActiveBackend(registry, backendId);
    const backend = getBackend(registry, backendId);
    if (!backend.enabled) throw new StudioError('backend_disabled', '此后端已停用。');
    let baseUrl: string;
    if (backend.type === 'colab_direct') {
      const endpoint = colab.activeEndpoints([backend])[backend.id];
      if (!endpoint) throw new StudioError('colab_not_ready', 'Colab 运行时未启动，请先在面板点击「一键启动」。');
      baseUrl = endpoint;
    } else if (backend.type === 'http_comfy') {
      baseUrl = backend.base_url;
    } else {
      throw new StudioError('preflight_not_supported', '此后端不支持 ComfyUI 模型预检。');
    }
    const localCharacters = registry.settings.local_loras_dir
      ? await scanCharacters(registry.settings.local_loras_dir, remoteInventory, backend.id).catch(() => [])
      : [];
    const run = await preflightComfyBackend({
      backendId: backend.id,
      baseUrl,
      registry,
      workflowId,
      styleId,
      characters,
      localCharacterRels: localCharacters.map(({ lora_rel }) => lora_rel),
      fetchImpl: options.fetchImpl,
    });
    let fitted = { inventory: run.rawInventory, truncated: false };
    if (backend.type === 'colab_direct') {
      const currentDocs = await store.initialize();
      assertActiveBackend(currentDocs.registry, backend.id);
      const current = getBackend(currentDocs.registry, backend.id);
      if (!sameBackendEndpoint(backend, current)) throw new StudioError('backend_changed', '后端配置已更改，请重新预检。');
      const liveEndpoint = colab.activeEndpoints([current])[backend.id];
      if (!liveEndpoint || liveEndpoint !== baseUrl) {
        throw new StudioError('backend_changed', 'Colab 运行时已变更或停止，请重新预检。');
      }
      const existing = colabInventories.get(backend.id);
      const previous = existing?.endpoint === baseUrl ? existing.inventory : emptyBackendInventory();
      const merged = mergeWithPreviousInventory(previous, run.rawInventory, run.refreshed);
      const emptyDraft = { ...liveRemoteInventory(currentDocs.registry, currentDocs.remoteInventory), [backend.id]: emptyBackendInventory() };
      const baseWire = JSON.stringify(successResult(
        BOOTSTRAP_DESCRIPTION,
        { ...bootstrapRegistry(currentDocs.registry, true), ...bootstrapContext(currentDocs.registry, emptyDraft, currentDocs.backendStatuses) },
      ));
      const rawHeadroom = Math.max(0, BOOTSTRAP_LIMIT - Buffer.byteLength(baseWire, 'utf8') - 1);
      const editReserve = Math.min(2_048, Math.floor(rawHeadroom / 2));
      const remainingBytes = Math.max(0, rawHeadroom - editReserve);
      fitted = fitInventoryToBudget(merged, run.priorityTiers, remainingBytes);
      checkRegistryBudget(currentDocs.registry, { ...emptyDraft, [backend.id]: fitted.inventory }, currentDocs.backendStatuses);
      colabInventories.set(backend.id, { endpoint: baseUrl, inventory: fitted.inventory });
    } else {
      await store.updateInventory((draft, currentRegistry, statuses) => {
        assertActiveBackend(currentRegistry, backend.id);
        const current = getBackend(currentRegistry, backend.id);
        if (!sameBackendEndpoint(backend, current)) throw new StudioError('backend_changed', '后端配置已更改，请重新预检。');
        const previous = getInventory(draft, backend.id);
        const merged = mergeWithPreviousInventory(previous, run.rawInventory, run.refreshed);
        const emptyDraft = { ...draft, [backend.id]: emptyBackendInventory() };
        const baseWire = JSON.stringify(successResult(
          BOOTSTRAP_DESCRIPTION,
          { ...bootstrapRegistry(currentRegistry, true), ...bootstrapContext(currentRegistry, emptyDraft, statuses) },
        ));
        const rawHeadroom = Math.max(0, BOOTSTRAP_LIMIT - Buffer.byteLength(baseWire, 'utf8') - 1);
        // Reserve up to 2 KiB for subsequent settings/status updates without discarding small inventories when headroom is tight.
        const editReserve = Math.min(2_048, Math.floor(rawHeadroom / 2));
        const remainingBytes = Math.max(0, rawHeadroom - editReserve);
        fitted = fitInventoryToBudget(merged, run.priorityTiers, remainingBytes);
        draft[backend.id] = fitted.inventory;
        checkRegistryBudget(currentRegistry, draft, statuses);
      });
    }
    const persistedTotalLoras = fitted.inventory.style_loras.length + fitted.inventory.character_loras.length;
    const summary = fitted.truncated
      ? `${run.result.summary}（按预算同步 ${fitted.inventory.core_models.length} 底模 / ${persistedTotalLoras} LoRA）`
      : run.result.summary;
    return {
      ...run.result,
      summary,
      inventory_truncated: fitted.truncated,
      counts: {
        ...run.result.counts,
        core_models: fitted.inventory.core_models.length,
        style_loras: fitted.inventory.style_loras.length,
        character_loras: fitted.inventory.character_loras.length,
      },
    };
  });

  tool('studio_bootstrap', BOOTSTRAP_DESCRIPTION, z.object({}), async () => {
    const { registry, remoteInventory, backendStatuses } = await store.initialize();
    const scopedInventory = liveRemoteInventory(registry, remoteInventory);
    const context = bootstrapContext(registry, scopedInventory, backendStatuses);
    const projected = projectBootstrapRegistry(registry, context);
    checkBootstrapBudget(projected, context);
    return { ...projected, ...context };
  }, APP_ONLY, BOOTSTRAP_LIMIT);

  tool('studio_list_characters', CHARACTERS_DESCRIPTION, z.object({
    backendId: idSchema.optional(), page: z.int().min(1).default(1), pageSize: z.int().min(1).max(200).default(60),
  }), async ({ backendId, page, pageSize }) => {
    const { registry, remoteInventory } = await store.initialize();
    const backend = getBackend(registry, backendId);
    const scopedInventory = liveRemoteInventory(registry, remoteInventory);
    const characters = await scanCharacters(registry.settings.local_loras_dir, scopedInventory, backend.id);
    const total = characters.length;
    const categories = [...new Set(characters.map(({ category }) => category))];
    const metadata = { backendId: backend.id, total, categories };
    // Pick a size that is safe for every page of this library so advancing by page never skips entries.
    const emptyPage = { ...metadata, items: [], page: Number.MAX_SAFE_INTEGER, pageSize: 200, hasMore: false };
    const available = RESULT_LIMIT - resultBytes(CHARACTERS_DESCRIPTION, emptyPage) - 1;
    const largestItem = characters.reduce((largest, item) => Math.max(largest, Buffer.byteLength(JSON.stringify(item), 'utf8') + 1), 1);
    const effectiveSize = Math.min(pageSize, Math.max(1, Math.floor(available / largestItem)));
    const start = (page - 1) * effectiveSize;
    const items = characters.slice(start, start + effectiveSize);
    return { ...metadata, items, page, pageSize: effectiveSize, hasMore: start + items.length < total };
  });

  tool('studio_get_thumbnail', 'Requested image thumbnails.', z.object({
    path: pathSchema.optional(), paths: z.array(pathSchema).min(1).max(256).optional(), maxWidth: z.number().optional(),
  }).refine(({ path, paths }) => Boolean(path) !== Boolean(paths), 'Provide either path or paths'), async ({ path, paths, maxWidth }) => {
    const { registry } = await store.initialize();
    const sources = {
      directories: [registry.settings.output_dir, registry.settings.local_loras_dir].filter(Boolean),
      covers: registry.styles.flatMap(({ cover_image }) => cover_image ? [cover_image] : []),
      builtinCoverDirectories,
    };
    if (paths) return { ...await thumbnails.getBatch({ paths, maxWidth }, sources) };
    if (!path) throw new StudioError('missing_path', 'Provide an image path');
    return thumbnails.get({ path, maxWidth }, sources);
  });

  tool('studio_list_preset_packs', 'Listed built-in Studio preset packs.', z.object({}), async () => {
    const { registry } = await store.initialize();
    return { packs: listPresetPacks(registry) };
  });
  tool('studio_install_preset_pack', 'Imported a built-in Studio preset pack.', z.object({
    packId: idSchema, overwrite: z.boolean().default(false),
  }), async ({ packId, overwrite }) => {
    let result!: ReturnType<typeof mergePresetPack>;
    await store.updateRegistry((registry) => { result = mergePresetPack(registry, packId, overwrite); }, checkRegistryBudget);
    return result;
  });

  const byId = z.object({ id: idSchema });
  const overwriteExisting = z.boolean().default(true);
  const save = async <T extends { id: string }>(
    records: (registry: Registry) => T[], record: T, overwrite: boolean, conflictCode: SaveConflictCode = 'record_conflict',
  ) => {
    await store.updateRegistry((registry) => saveRecord(records(registry), record, overwrite, conflictCode), checkRegistryBudget);
    return { id: record.id, saved: true };
  };
  const remove = async <T extends { id: string }>(records: (registry: Registry) => T[], id: string) => {
    let deleted = false;
    await store.updateRegistry((registry) => { deleted = deleteRecord(records(registry), id); });
    return { id, deleted };
  };

  tool('studio_save_style', 'Saved the Studio style.', z.object({ style: styleSchema, overwrite: overwriteExisting }),
    ({ style, overwrite }) => save((registry) => registry.styles, style, overwrite));
  tool('studio_delete_style', 'Processed the style deletion.', byId, ({ id }) => remove((registry) => registry.styles, id));
  tool('studio_save_workflow', 'Saved the Studio workflow.', z.object({ workflow: workflowSchema, overwrite: overwriteExisting }), ({ workflow, overwrite }) => {
    if (workflow.mode === 'comfy_api') {
      assertSafeComfySeeds(workflow.raw_api_json, undefined, undefined, workflow.node_mapping);
      if (hasBypassedNodes(workflow.raw_api_json)) {
        compileGraphForExecution(workflow.raw_api_json);
      }
    }
    checkWorkflowBudget(workflow);
    return save((registry) => registry.workflows, workflow, overwrite);
  });
  tool('studio_delete_workflow', 'Processed the workflow deletion.', byId, async ({ id }) => {
    let deleted = false;
    await store.updateRegistry(
      (registry) => { deleted = deleteRecord(registry.workflows, id); },
      undefined,
      { afterCommit: async () => { if (deleted) await layoutStore.deleteUnlocked(id).catch(() => undefined); } },
    );
    return { id, deleted };
  });
  tool('studio_get_workflow', WORKFLOW_DESCRIPTION, byId, async ({ id }) => {
    const { registry } = await store.initialize();
    const workflow = registry.workflows.find((entry) => entry.id === id);
    if (!workflow) throw new StudioError('unknown_workflow', `Unknown workflow ${id}`);
    if (workflow.mode === 'comfy_api') {
      assertSafeComfySeeds(workflow.raw_api_json, undefined, undefined, workflow.node_mapping);
      if (containsInlineImage(workflow.raw_api_json)) {
        throw new StudioError('inline_image', 'Workflow contains inline images. Replace them with file references and re-import the workflow.');
      }
    }
    checkWorkflowBudget(workflow);
    if (workflow.mode === 'comfy_api' && hasBypassedNodes(workflow.raw_api_json)) {
      try {
        const compiled = compileGraphForExecution(workflow.raw_api_json);
        const withExec = { workflow, executable_graph: compiled.graph };
        if (resultBytes(JSON.stringify(withExec), withExec) < RESULT_LIMIT) {
          return withExec;
        }
      } catch {
        // Fall through to omission envelope check below.
      }
      const omitted = { workflow, executable_graph_omitted: true };
      if (resultBytes(JSON.stringify(omitted), omitted) < RESULT_LIMIT || resultBytes(WORKFLOW_DESCRIPTION, omitted) < RESULT_LIMIT) {
        return omitted;
      }
    }
    return { workflow };
  }, null, RESULT_LIMIT, 'json');
  tool('studio_save_engine', 'Saved the Studio engine.', z.object({ engine: engineSchema, overwrite: overwriteExisting }),
    ({ engine, overwrite }) => save((registry) => registry.engines, engine, overwrite));
  tool('studio_delete_engine', 'Processed the engine deletion.', byId, ({ id }) => remove((registry) => registry.engines, id));
  function requireStopped(id: string) {
    if (colab.hasActiveRuntime(id)) throw new StudioError('STOP_FIRST', '请先停止运行中的 Colab 实例，再修改类型、停用或删除此后端。');
  }
  tool('studio_save_backend', 'Saved the Studio backend.', z.object({ backend: backendSchema, overwrite: overwriteExisting }),
    ({ backend, overwrite }) => save((registry) => {
      if (backend.type !== 'colab_direct' || !backend.enabled) requireStopped(backend.id);
      return registry.backends;
    }, backend, overwrite));
  tool('studio_delete_backend', 'Processed the backend deletion.', byId, async ({ id }) => {
    requireStopped(id);
    colabInventories.delete(id);
    return { id, deleted: await store.deleteBackend(id) };
  });

  const rawApiJson = z.union([z.string().min(1), comfyGraphSchema]);
  tool('studio_inspect_comfy_api', 'Inspected the ComfyUI API workflow.', z.object({ raw_api_json: rawApiJson }),
    ({ raw_api_json }) => inspectComfyApi(raw_api_json));
  tool('studio_import_comfy_api', 'Imported the ComfyUI API workflow.', z.object({
    id: idSchema, name: nameSchema, engine_id: idSchema, node_mapping: nodeMappingSchema,
    raw_api_json: rawApiJson, mode: z.literal('comfy_api').optional(), overwrite: z.boolean().default(false),
  }), async ({ overwrite, ...workflow }) => {
    const raw_api_json = parseComfyApi(workflow.raw_api_json, workflow.node_mapping);
    const normalized = workflowSchema.parse({ ...workflow, mode: 'comfy_api', raw_api_json });
    if (normalized.mode === 'comfy_api' && hasBypassedNodes(normalized.raw_api_json)) {
      compileGraphForExecution(normalized.raw_api_json);
    }
    checkWorkflowBudget(normalized);
    return save((registry) => registry.workflows, normalized, overwrite, 'workflow_conflict');
  });

  tool('studio_list_gallery', 'Listed the Studio gallery.', galleryOptionsSchema, async (options) => {
    const { registry } = await store.initialize();
    return scanGallery(registry.settings.output_dir, options);
  });
  tool('studio_get_gallery_meta', 'Read the gallery image metadata.', z.object({ path: pathSchema }), async ({ path }) => {
    const { registry } = await store.initialize();
    return getGalleryMeta(registry.settings.output_dir, path);
  });
  tool('studio_update_settings', 'Updated the Studio settings.', z.object({ settings: settingsPatchSchema }), async ({ settings }) => {
    const updated = await store.updateRegistry((registry) => { Object.assign(registry.settings, settings); }, checkRegistryBudget);
    return { settings: updated.settings };
  });

  function resolveCanvasTarget(registry: Registry, backendId?: string): { target: MonitorTarget | null; reason?: string } {
    const backend = getBackend(registry, backendId);
    if (!backend.enabled) return { target: null, reason: '当前后端已停用，画布处于离线编辑模式。' };
    if (backend.type === 'http_comfy') {
      const parsed = parseHttpUrl(backend.base_url);
      if (!parsed || parsed.hostname.toLowerCase().endsWith('.invalid')) {
        return { target: null, reason: '尚未填写实际 ComfyUI 服务地址，画布处于离线编辑模式。' };
      }
      return { target: { backendId: backend.id, baseUrl: parsed.href, mode: 'websocket' } };
    }
    if (backend.type === 'colab_direct') {
      const endpoint = colab.activeEndpoints([backend])[backend.id];
      if (!endpoint) return { target: null, reason: 'Colab 运行时未启动，请先点击「一键启动」。' };
      const mode = backend.transport === 'cloudflared' ? 'websocket' : 'queue_polling';
      return { target: { backendId: backend.id, baseUrl: endpoint, mode } };
    }
    return { target: null, reason: '当前后端不是 ComfyUI 类型，画布处于离线预览/编辑模式。' };
  }

  const canvasCharacterSchema = z.object({
    name: nameSchema,
    lora_rel: pathSchema,
    strength: z.number().finite().min(0).max(2),
  });

  tool('studio_canvas_get_layout', 'Read saved node layout coordinates.', z.object({ workflowId: idSchema }), async ({ workflowId }) => {
    return { workflow_id: workflowId, layout: await layoutStore.get(workflowId) };
  });

  tool('studio_canvas_save_layout', 'Saved node layout coordinates.', z.object({
    workflowId: idSchema,
    layout: workflowLayoutInputSchema,
  }), async ({ workflowId, layout }) => {
    return store.runSerialized(async () => {
      const registry = await store.readRegistryUnlocked();
      if (!registry.workflows.some((item) => item.id === workflowId)) {
        throw new StudioError('unknown_workflow', `工作流 ${workflowId} 不存在，无法保存布局。`);
      }
      return { workflow_id: workflowId, layout: await layoutStore.saveUnlocked(workflowId, layout) };
    });
  });

  tool('studio_canvas_expand_template', 'Expanded a template workflow into a ComfyUI API graph.', z.object({
    workflowId: idSchema,
    styleId: idSchema.nullable().optional(),
    aspect: z.string().max(32).optional(),
    characters: z.array(canvasCharacterSchema).max(8).optional(),
    prompt: z.string().max(16_000).optional(),
    seed: z.int().nonnegative().optional(),
    enableHires: z.boolean().optional(),
  }), async ({ workflowId, styleId, aspect, characters, prompt, seed, enableHires }) => {
    const { registry } = await store.initialize();
    const workflow = registry.workflows.find((item) => item.id === workflowId);
    if (!workflow) throw new StudioError('unknown_workflow', `未找到工作流 ${workflowId}。`);
    if (workflow.mode !== 'template') throw new StudioError('not_template_workflow', '只有模板工作流需要展开。');
    const engine = registry.engines.find((item) => item.id === workflow.engine_id);
    if (!engine) throw new StudioError('unknown_engine', `未找到底模引擎 ${workflow.engine_id}。`);
    const style = styleId ? registry.styles.find((item) => item.id === styleId) : undefined;
    const expanded = expandTemplateWorkflow(workflow, engine, { style, aspect, characters, prompt, seed, enableHires });
    return { workflow_id: workflowId, ...expanded };
  });

  tool('studio_canvas_clone_template', 'Cloned a template workflow into an editable ComfyUI API workflow.', z.object({
    workflowId: idSchema,
    id: idSchema.optional(),
    name: nameSchema.optional(),
    styleId: idSchema.nullable().optional(),
    aspect: z.string().max(32).optional(),
    characters: z.array(canvasCharacterSchema).max(8).optional(),
    prompt: z.string().max(16_000).optional(),
    seed: z.int().nonnegative().optional(),
  }), async ({ workflowId, id, name, styleId, aspect, characters, prompt, seed }) => {
    let created!: Extract<Workflow, { mode: 'comfy_api' }>;
    await store.updateRegistry((registry) => {
      const style = styleId ? registry.styles.find((item) => item.id === styleId) : undefined;
      created = buildClonedComfyWorkflow(registry, workflowId, { id, name, style, aspect, characters, prompt, seed });
      assertSafeComfySeeds(created.raw_api_json, undefined, undefined, created.node_mapping);
      checkWorkflowBudget(created);
      registry.workflows.push(created);
    }, checkRegistryBudget);
    return { id: created.id, name: created.name, workflow: created };
  });

  tool('studio_canvas_node_defs', 'Fetched normalized ComfyUI node definitions.', z.object({
    backendId: idSchema.optional(),
    classTypes: z.array(nameSchema).max(48),
    refresh: z.boolean().optional(),
  }), async ({ backendId, classTypes, refresh }) => {
    const { registry } = await store.initialize();
    const { target, reason } = resolveCanvasTarget(registry, backendId);
    if (!target) {
      const res = await objectInfo.fetchDefs({ backendId: registry.settings.active_backend_id, baseUrl: '', classTypes });
      return { ...res, reason: reason ?? res.reason };
    }
    const res = await objectInfo.fetchDefs({ backendId: target.backendId, baseUrl: target.baseUrl, classTypes, refresh });
    return { ...res };
  });

  tool('studio_canvas_search_nodes', 'Searched ComfyUI node catalog with offline core fallback.', z.object({
    backendId: idSchema.optional(),
    query: z.string().max(128).optional(),
    category: z.string().max(128).optional(),
    limit: z.int().min(1).max(80).default(40),
    refresh: z.boolean().optional(),
  }), async ({ backendId, query, category, limit, refresh }) => {
    const { registry } = await store.initialize();
    const backend = getBackend(registry, backendId);
    const { target, reason } = resolveCanvasTarget(registry, backend.id);
    const res = await objectInfo.searchNodes({
      backendId: target?.backendId ?? backend.id,
      baseUrl: target?.baseUrl ?? '',
      query,
      category,
      limit,
      refresh,
    });
    return { ...res, ...(target ? {} : reason ? { reason } : {}) };
  });

  tool('studio_canvas_poll_status', 'Read live ComfyUI execution status.', z.object({
    backendId: idSchema.optional(),
  }), async ({ backendId }) => {
    const { registry } = await store.initialize();
    const backend = getBackend(registry, backendId);
    const { target, reason } = resolveCanvasTarget(registry, backend.id);
    const snapshot = await monitor.poll(target, reason);
    let payload: Record<string, unknown> = { ...snapshot, backend_id: backend.id, recent_runs: runner.recentRuns(backend.id) };
    if (resultBytes('Read live ComfyUI execution status.', payload) >= RESULT_LIMIT - 8_192) {
      payload = { ...payload, running_graph: null, running_graph_omitted: true };
    }
    if (resultBytes('Read live ComfyUI execution status.', payload) >= RESULT_LIMIT - 8_192) {
      payload = { ...payload, preview: null };
    }
    if (resultBytes('Read live ComfyUI execution status.', payload) >= RESULT_LIMIT - 8_192) {
      payload = { ...payload, cached_nodes: [], executed_nodes: [], recent_runs: [] };
    }
    if (resultBytes('Read live ComfyUI execution status.', payload) >= RESULT_LIMIT - 8_192) {
      payload = {
        backend_id: backend.id,
        connection_mode: snapshot.connection_mode,
        connected: snapshot.connected,
        queue_running_count: snapshot.queue_running_count,
        queue_pending_count: snapshot.queue_pending_count,
        running_prompt_id: null,
        running_graph: null,
        running_graph_omitted: true,
        executing_node_id: null,
        progress: null,
        cached_nodes: [],
        executed_nodes: [],
        error: null,
        recent_runs: [],
        updated_at: snapshot.updated_at,
        reason: '状态载荷超出传输上限，已降级显示。',
      };
    }
    return payload;
  });

  tool('studio_canvas_run', 'Submitted a ComfyUI workflow run directly from the canvas.', z.object({
    backendId: idSchema.optional(),
    workflowId: idSchema.nullable().optional(),
    graph: comfyGraphSchema,
    nodeMapping: nodeMappingSchema.partial().optional(),
    styleId: idSchema.nullable().optional(),
    aspect: z.string().max(32).optional(),
    characters: z.array(canvasCharacterSchema).max(8).optional(),
    seedMode: z.enum(['as_is', 'randomize']).default('randomize'),
    intentZh: z.string().max(256).optional(),
  }), async ({ backendId, workflowId, graph, nodeMapping, styleId, aspect, characters, seedMode, intentZh }) => {
    const { registry } = await store.initialize();
    if (backendId !== undefined) assertActiveBackend(registry, backendId);
    const { target, reason } = resolveCanvasTarget(registry, backendId);
    if (!target) throw new StudioError('backend_unavailable', reason ?? '当前后端不支持直接运行 ComfyUI 工作流。');
    const run = await runner.submitRun({
      backendId: target.backendId,
      baseUrl: target.baseUrl,
      clientId: monitor.getClientId(target.backendId),
      registry,
      graph,
      nodeMapping,
      workflowId,
      styleId,
      aspect,
      characters,
      seedMode,
      intentZh,
    });
    return { run };
  });

  tool('studio_canvas_interrupt', 'Interrupted the running ComfyUI task or cleared queue entries.', z.object({
    backendId: idSchema.optional(),
    promptId: z.string().min(1).max(128).optional(),
    clearPending: z.boolean().optional(),
  }), async ({ backendId, promptId, clearPending }) => {
    const { registry } = await store.initialize();
    if (backendId !== undefined) assertActiveBackend(registry, backendId);
    const { target, reason } = resolveCanvasTarget(registry, backendId);
    if (!target) throw new StudioError('backend_unavailable', reason ?? '当前后端不可用。');
    const res = await runner.interrupt({ backendId: target.backendId, baseUrl: target.baseUrl }, { promptId, clearPending });
    return { ...res };
  });

  return server;
}
