import { randomInt, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { assertSafeComfySeeds } from '../comfy.js';
import { StudioError } from '../errors.js';
import { parseHttpUrl } from '../httpUrl.js';
import { parseUtf8Json } from '../json.js';
import { comfyEndpointUrl, readBoundedText } from '../probe.js';
import { writeAtomic } from '../registry.js';
import { comfyGraphSchema, comfyPromptFields, comfySeedFields, linkedComfyNode } from '../schema.js';
import type { ComfyGraph, NodeMapping, Registry } from '../schema.js';
import { compileGraphForExecution } from './bypass.js';
import type { ComfyMonitorManager } from './monitor.js';

const PROMPT_TIMEOUT_MS = 30_000;
const HISTORY_POLL_MS = 2_500;
const HISTORY_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_RUN_BYTES = 128 * 1024 * 1024;
const MAX_ARCHIVED_IMAGES_PER_RUN = 16;
const MAX_HISTORY_BYTES = 4 * 1024 * 1024;
const MAX_QUEUE_BYTES = 4 * 1024 * 1024;
const MAX_RECENT_RUNS = 10;
const MAX_EXPOSED_RUNS = 16;
const INLINE_IMAGE_RE = /data:image\/[^,\s"]*;base64,/i;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const ALLOWED_VIEW_TYPES = new Set(['output']);

export interface CanvasRunFile {
  path: string;
  filename: string;
  meta_path: string;
  width?: number;
  height?: number;
}

export interface CanvasRunSummary {
  prompt_id: string;
  backend_id: string;
  workflow_id: string | null;
  status: 'queued' | 'running' | 'completed' | 'error' | 'interrupted';
  started_at: string;
  finished_at?: string;
  elapsed_seconds?: number;
  saved_files: CanvasRunFile[];
  seed: number | null;
  error?: string;
}

export interface InterruptResult {
  ok: true;
  interrupted_running: boolean;
  deleted_pending: boolean;
  cleared_pending: boolean;
  already_finished?: boolean;
}

interface InternalRunRecord extends CanvasRunSummary {
  baseUrl: string;
  outputDir: string;
  metadataBase: Record<string, unknown>;
  aborted: boolean;
  abortController: AbortController;
  timer?: NodeJS.Timeout;
  fetching?: Promise<void>;
  startedMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function containsInlineImage(graph: ComfyGraph): boolean {
  return INLINE_IMAGE_RE.test(JSON.stringify(graph))
    || Object.values(graph).some(({ class_type }) => /image.*base64|base64.*image/i.test(class_type));
}

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function safeExtension(filename: string): string {
  const ext = extname(filename).toLowerCase();
  return ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? ext : '.png';
}

function isValidViewFilename(value: string): boolean {
  if (!value || value.length > 256) return false;
  if (value === '.' || value === '..' || value.includes('..')) return false;
  return !/[/\\\x00-\x1f]/.test(value);
}

function isValidViewSubfolder(value: string): boolean {
  if (value === '') return true;
  if (value.length > 512) return false;
  if (/[\x00-\x1f]/.test(value)) return false;
  if (/^[/\\]/.test(value) || /^[a-zA-Z]:/.test(value)) return false;
  const parts = value.split(/[/\\]/);
  return parts.every((part) => part !== '' && part !== '.' && part !== '..');
}

function readImageDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.byteLength >= 24 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const chunkType = buffer.subarray(12, 16).toString('ascii');
    if (chunkType === 'IHDR') {
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
  }
  return null;
}

function applyRandomSeeds(graph: ComfyGraph, mapping?: Partial<NodeMapping>): number {
  const primarySeed = randomInt(1, 2 ** 31 - 1);
  let assignedPrimary = false;
  if (mapping?.seed_node_id && Object.hasOwn(graph, mapping.seed_node_id)) {
    const node = graph[mapping.seed_node_id];
    const field = mapping.seed_field && typeof node.inputs[mapping.seed_field] === 'number'
      ? mapping.seed_field
      : comfySeedFields.find((key) => typeof node.inputs[key] === 'number');
    if (field) {
      node.inputs[field] = primarySeed;
      assignedPrimary = true;
    }
  }
  for (const [id, node] of Object.entries(graph)) {
    if (!/sampler/i.test(node.class_type)) continue;
    for (const field of comfySeedFields) {
      if (typeof node.inputs[field] !== 'number') continue;
      if (id === mapping?.seed_node_id && field === mapping?.seed_field) continue;
      if (!assignedPrimary) {
        node.inputs[field] = primarySeed;
        assignedPrimary = true;
      } else {
        node.inputs[field] = node.class_type === 'KSamplerAdvanced' ? primarySeed + 1 : randomInt(1, 2 ** 31 - 1);
      }
    }
  }
  return primarySeed;
}

function extractRunMetadata(params: {
  graph: ComfyGraph;
  nodeMapping?: Partial<NodeMapping>;
  registry: Registry;
  workflowId?: string | null;
  styleId?: string | null;
  aspect?: string | null;
  characters?: readonly { name: string; lora_rel: string; strength: number }[];
  intentZh?: string;
}): { seed: number | null; meta: Record<string, unknown> } {
  const { graph, nodeMapping, registry, workflowId, styleId, aspect, characters, intentZh } = params;
  const workflow = workflowId ? registry.workflows.find((item) => item.id === workflowId) : undefined;
  const engine = workflow ? registry.engines.find((item) => item.id === workflow.engine_id) : undefined;
  const style = styleId ? registry.styles.find((item) => item.id === styleId) : undefined;

  let fullPrompt = '';
  if (nodeMapping?.prompt_node_id && Object.hasOwn(graph, nodeMapping.prompt_node_id)) {
    const val = graph[nodeMapping.prompt_node_id].inputs[nodeMapping.prompt_field ?? 'text'];
    if (typeof val === 'string') fullPrompt = val;
  }

  let negativePrompt = '';
  if (nodeMapping?.negative_prompt_node_id && Object.hasOwn(graph, nodeMapping.negative_prompt_node_id)) {
    const inputs = graph[nodeMapping.negative_prompt_node_id].inputs;
    for (const field of comfyPromptFields) {
      if (typeof inputs[field] === 'string') { negativePrompt = inputs[field]; break; }
    }
  }

  let baseWidth: number | undefined;
  let baseHeight: number | undefined;
  if (nodeMapping?.width_node_id && typeof graph[nodeMapping.width_node_id]?.inputs.width === 'number') {
    baseWidth = Number(graph[nodeMapping.width_node_id].inputs.width);
  }
  if (nodeMapping?.height_node_id && typeof graph[nodeMapping.height_node_id]?.inputs.height === 'number') {
    baseHeight = Number(graph[nodeMapping.height_node_id].inputs.height);
  }
  if (baseWidth === undefined || baseHeight === undefined) {
    const latent = Object.values(graph).find((node) => /empty.*latent/i.test(node.class_type));
    if (latent) {
      if (baseWidth === undefined && typeof latent.inputs.width === 'number') baseWidth = latent.inputs.width;
      if (baseHeight === undefined && typeof latent.inputs.height === 'number') baseHeight = latent.inputs.height;
    }
  }

  let seed: number | null = null;
  if (nodeMapping?.seed_node_id && Object.hasOwn(graph, nodeMapping.seed_node_id)) {
    const inputs = graph[nodeMapping.seed_node_id].inputs;
    const field = nodeMapping.seed_field ?? comfySeedFields.find((key) => typeof inputs[key] === 'number');
    if (field && typeof inputs[field] === 'number' && Number.isSafeInteger(inputs[field])) seed = inputs[field];
  }
  if (seed === null) {
    for (const node of Object.values(graph)) {
      if (!/sampler/i.test(node.class_type)) continue;
      for (const field of comfySeedFields) {
        if (typeof node.inputs[field] === 'number' && Number.isSafeInteger(node.inputs[field])) {
          seed = node.inputs[field];
          break;
        }
      }
      if (seed !== null) break;
    }
  }

  const loras: { name: string; strength_model: number; strength_clip: number }[] = [];
  const coreModels: Record<string, string> = {};
  for (const node of Object.values(graph)) {
    if (node.class_type === 'UNETLoader' && typeof node.inputs.unet_name === 'string') coreModels.unet = node.inputs.unet_name;
    if (node.class_type === 'CLIPLoader' && typeof node.inputs.clip_name === 'string') coreModels.clip = node.inputs.clip_name;
    if (node.class_type === 'VAELoader' && typeof node.inputs.vae_name === 'string') coreModels.vae = node.inputs.vae_name;
    if (node.class_type === 'CheckpointLoaderSimple' && typeof node.inputs.ckpt_name === 'string') coreModels.checkpoint = node.inputs.ckpt_name;
    if (/lora/i.test(node.class_type) && typeof node.inputs.lora_name === 'string') {
      const modelStrength = typeof node.inputs.strength_model === 'number' ? node.inputs.strength_model : 1;
      const clipStrength = typeof node.inputs.strength_clip === 'number' ? node.inputs.strength_clip : modelStrength;
      loras.push({ name: node.inputs.lora_name, strength_model: modelStrength, strength_clip: clipStrength });
    }
  }

  // Record latent dimensions as base_width/base_height; actual pixel output_width/height
  // are populated from downloaded image headers on archive.
  const meta: Record<string, unknown> = {
    source: 'canvas_direct',
    ...(workflow ? { workflow_id: workflow.id, preset_title: workflow.name } : workflowId ? { workflow_id: workflowId } : {}),
    ...(workflow?.mode === 'template' ? { preset: workflow.preset_key } : workflow ? { preset: workflow.id } : {}),
    ...(engine ? { engine_id: engine.id } : {}),
    ...(style ? { style_id: style.id } : {}),
    ...(aspect ? { aspect } : {}),
    ...(baseWidth !== undefined ? { base_width: baseWidth } : {}),
    ...(baseHeight !== undefined ? { base_height: baseHeight } : {}),
    ...(seed !== null ? { seed } : {}),
    ...(loras.length ? { loras } : {}),
    ...(characters?.length ? { characters: characters.map(({ name, lora_rel, strength }) => ({ name, lora_rel, strength })) } : {}),
    ...(Object.keys(coreModels).length ? { core_models: coreModels } : {}),
    ...(fullPrompt ? { full_prompt: fullPrompt } : {}),
    ...(negativePrompt ? { negative_prompt: negativePrompt } : {}),
    ...(intentZh?.trim() ? { intent_zh: intentZh.trim().slice(0, 256) } : {}),
  };
  void Object.values(graph).some((node) => linkedComfyNode(node.inputs.images) !== undefined);
  return { seed, meta };
}

async function writeBinaryAtomic(path: string, data: Buffer): Promise<void> {
  const tempPath = join(resolve(path, '..'), `.studio-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, data, { flag: 'wx', flush: true });
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readBoundedBuffer(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new StudioError('image_too_large', '成品图片超出下载体积上限。');
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

function summarizeRun(record: InternalRunRecord): CanvasRunSummary {
  return {
    prompt_id: record.prompt_id,
    backend_id: record.backend_id,
    workflow_id: record.workflow_id,
    status: record.status,
    started_at: record.started_at,
    ...(record.finished_at ? { finished_at: record.finished_at } : {}),
    ...(record.elapsed_seconds !== undefined ? { elapsed_seconds: record.elapsed_seconds } : {}),
    saved_files: record.saved_files,
    seed: record.seed,
    ...(record.error ? { error: record.error } : {}),
  };
}

function formatComfySubmitError(status: number, bodyText: string): string {
  try {
    const parsed = parseUtf8Json(bodyText);
    if (isRecord(parsed)) {
      const errObj = isRecord(parsed.error) ? parsed.error : undefined;
      const baseMsg = typeof errObj?.message === 'string' ? errObj.message : typeof parsed.error === 'string' ? parsed.error : '';
      const nodeErrors = isRecord(parsed.node_errors) ? Object.entries(parsed.node_errors).slice(0, 3) : [];
      const details = nodeErrors.flatMap(([nodeId, info]) => {
        if (!isRecord(info) || !Array.isArray(info.errors)) return [];
        const first = info.errors[0];
        const msg = isRecord(first) && typeof first.message === 'string' ? first.message : '';
        return msg ? [`#${nodeId}: ${msg}`] : [];
      });
      const combined = [baseMsg, ...details].filter(Boolean).join(' · ');
      if (combined) return `ComfyUI 拒绝提交（HTTP ${status}）：${combined.slice(0, 320)}`;
    }
  } catch {}
  return `ComfyUI 提交失败（HTTP ${status}）。`;
}

function extractQueueIds(payload: unknown): { runningIds: Set<string>; pendingIds: Set<string> } {
  const runningIds = new Set<string>();
  const pendingIds = new Set<string>();
  if (!isRecord(payload)) return { runningIds, pendingIds };
  const pushIds = (list: unknown, target: Set<string>) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (Array.isArray(entry) && typeof entry[1] === 'string' && entry[1].trim()) {
        target.add(entry[1].trim());
      }
    }
  };
  pushIds(payload.queue_running, runningIds);
  pushIds(payload.queue_pending, pendingIds);
  return { runningIds, pendingIds };
}

export class CanvasRunManager {
  private readonly activeRuns = new Map<string, InternalRunRecord>();
  private readonly terminalRuns = new Map<string, InternalRunRecord[]>();
  private readonly fetchImpl: typeof fetch;
  private readonly unsubscribe: () => void;
  private disposed = false;

  constructor(monitor: ComfyMonitorManager, fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
    this.unsubscribe = monitor.onPromptEvent((event) => {
      const record = this.activeRuns.get(this.activeKey(event.backendId, event.promptId));
      if (!record || record.aborted) return;
      if (event.type === 'start') {
        record.status = 'running';
      } else if (event.type === 'error') {
        this.moveToTerminal(record, 'error', event.error ?? 'ComfyUI 执行出错。');
      } else if (event.type === 'done') {
        void this.fetchHistoryAndArchive(record);
      }
    });
    void monitor;
  }

  private activeKey(backendId: string, promptId: string): string {
    return `${backendId}::${promptId}`;
  }

  private moveToTerminal(record: InternalRunRecord, status: 'completed' | 'error' | 'interrupted', error?: string): void {
    const key = this.activeKey(record.backend_id, record.prompt_id);
    if (this.disposed || this.activeRuns.get(key) !== record) return;
    if (record.timer) { clearTimeout(record.timer); record.timer = undefined; }
    if (status === 'interrupted') {
      record.aborted = true;
      record.abortController.abort();
    }
    record.status = status;
    record.finished_at = new Date().toISOString();
    record.elapsed_seconds = Math.round((Date.now() - record.startedMs) / 100) / 10;
    if (error !== undefined) record.error = error.slice(0, 400);
    this.activeRuns.delete(key);
    const list = this.terminalRuns.get(record.backend_id) ?? [];
    list.unshift(record);
    while (list.length > MAX_RECENT_RUNS) list.pop();
    this.terminalRuns.set(record.backend_id, list);
  }

  private isRecordStillActive(record: InternalRunRecord): boolean {
    return !this.disposed && !record.aborted && !record.abortController.signal.aborted
      && this.activeRuns.get(this.activeKey(record.backend_id, record.prompt_id)) === record;
  }

  private schedulePoll(record: InternalRunRecord): void {
    if (this.disposed || record.aborted) return;
    if (record.status !== 'queued' && record.status !== 'running') return;
    if (Date.now() - record.startedMs > HISTORY_TIMEOUT_MS) {
      this.moveToTerminal(record, 'error', '等待 ComfyUI 出图结果超时（15 分钟）。');
      return;
    }
    if (record.timer) clearTimeout(record.timer);
    record.timer = setTimeout(() => {
      record.timer = undefined;
      void this.fetchHistoryAndArchive(record).then(() => {
        if (record.status === 'queued' || record.status === 'running') this.schedulePoll(record);
      });
    }, HISTORY_POLL_MS);
    record.timer.unref?.();
  }

  private async fetchQueueIds(baseUrl: URL): Promise<{ runningIds: Set<string>; pendingIds: Set<string> } | null> {
    const signal = AbortSignal.timeout(5_000);
    try {
      const response = await this.fetchImpl(comfyEndpointUrl(baseUrl, 'queue'), {
        method: 'GET', redirect: 'manual', signal, credentials: 'omit',
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const body = await readBoundedText(response, MAX_QUEUE_BYTES, signal);
      if ('tooLarge' in body) return null;
      return extractQueueIds(parseUtf8Json(body.text));
    } catch {
      return null;
    }
  }

  private async fetchHistoryAndArchive(record: InternalRunRecord): Promise<void> {
    if (this.disposed || record.aborted || record.fetching) return record.fetching;
    if (record.status !== 'queued' && record.status !== 'running') return;
    const task = (async () => {
      const target = comfyEndpointUrl(new URL(record.baseUrl), `history/${encodeURIComponent(record.prompt_id)}`);
      const signal = AbortSignal.any([record.abortController.signal, AbortSignal.timeout(15_000)]);
      let historyEntry: Record<string, unknown> | undefined;
      try {
        const response = await this.fetchImpl(target, { method: 'GET', redirect: 'manual', signal, credentials: 'omit' });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          return;
        }
        const body = await readBoundedText(response, MAX_HISTORY_BYTES, signal);
        if ('tooLarge' in body) {
          this.moveToTerminal(record, 'error', '历史记录响应超出体积上限。');
          return;
        }
        const parsed = parseUtf8Json(body.text);
        if (isRecord(parsed) && isRecord(parsed[record.prompt_id])) {
          historyEntry = parsed[record.prompt_id] as Record<string, unknown>;
        }
      } catch {
        return;
      }
      if (!historyEntry || !this.isRecordStillActive(record)) return;

      const status = isRecord(historyEntry.status) ? historyEntry.status : undefined;
      if (status?.status_str === 'error') {
        const msgs = Array.isArray(status.messages) ? status.messages : [];
        const errMsg = msgs.map((entry) => Array.isArray(entry) && entry[0] === 'execution_error' && isRecord(entry[1])
          ? String(entry[1].exception_message ?? '')
          : '').find(Boolean);
        this.moveToTerminal(record, 'error', errMsg || 'ComfyUI 执行出错。');
        return;
      }

      const outputs = isRecord(historyEntry.outputs) ? Object.values(historyEntry.outputs) : [];
      const images: { filename: string; subfolder: string; type: string }[] = [];
      for (const nodeOut of outputs) {
        if (!isRecord(nodeOut) || !Array.isArray(nodeOut.images)) continue;
        for (const item of nodeOut.images) {
          if (!isRecord(item) || typeof item.filename !== 'string') continue;
          const filename = item.filename.trim();
          const subfolder = typeof item.subfolder === 'string' ? item.subfolder.trim() : '';
          const type = typeof item.type === 'string' && item.type.trim() ? item.type.trim().toLowerCase() : 'output';
          if (!ALLOWED_VIEW_TYPES.has(type)) continue;
          if (!isValidViewFilename(filename) || !isValidViewSubfolder(subfolder)) continue;
          images.push({ filename, subfolder, type });
          if (images.length >= MAX_ARCHIVED_IMAGES_PER_RUN) break;
        }
        if (images.length >= MAX_ARCHIVED_IMAGES_PER_RUN) break;
      }

      if (images.length === 0) {
        this.moveToTerminal(record, 'completed');
        return;
      }

      const elapsed = Math.round((Date.now() - record.startedMs) / 100) / 10;
      const now = new Date();
      const stamp = formatTimestamp(now);
      const shortId = record.prompt_id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || 'run';
      const saved: CanvasRunFile[] = [];
      let totalDownloaded = 0;

      try {
        await mkdir(record.outputDir, { recursive: true });
        for (let idx = 0; idx < images.length; idx++) {
          if (!this.isRecordStillActive(record)) return;
          const img = images[idx];
          const remaining = MAX_TOTAL_RUN_BYTES - totalDownloaded;
          if (remaining <= 0) break;
          const viewUrl = comfyEndpointUrl(new URL(record.baseUrl), 'view');
          viewUrl.searchParams.set('filename', img.filename);
          viewUrl.searchParams.set('subfolder', img.subfolder);
          viewUrl.searchParams.set('type', img.type);
          const dlSignal = AbortSignal.any([record.abortController.signal, AbortSignal.timeout(60_000)]);
          const response = await this.fetchImpl(viewUrl, { method: 'GET', redirect: 'manual', signal: dlSignal, credentials: 'omit' });
          if (!response.ok) {
            void response.body?.cancel().catch(() => {});
            throw new StudioError('download_failed', `拉取成品图失败（HTTP ${response.status}）。`);
          }
          const buffer = await readBoundedBuffer(response, Math.min(MAX_IMAGE_BYTES, remaining), dlSignal);
          if (!this.isRecordStillActive(record)) return;
          totalDownloaded += buffer.byteLength;
          // Only record output_width/output_height when verified from the actual image header.
          const actualDims = readImageDimensions(buffer);
          const ext = safeExtension(img.filename);
          const stem = `canvas_${stamp}_${shortId}_${idx + 1}`;
          const imagePath = join(record.outputDir, `${stem}${ext}`);
          const metaPath = join(record.outputDir, `${stem}_meta.json`);
          await writeBinaryAtomic(imagePath, buffer);
          if (!this.isRecordStillActive(record)) return;
          const fullMeta = {
            ...record.metadataBase,
            ...(actualDims ? { output_width: actualDims.width, output_height: actualDims.height } : {}),
            prompt_id: record.prompt_id,
            elapsed_seconds: elapsed,
            created_at: now.toISOString(),
            remote_filename: img.filename,
          };
          await writeAtomic(metaPath, `${JSON.stringify(fullMeta, null, 2)}\n`);
          saved.push({
            path: imagePath,
            filename: `${stem}${ext}`,
            meta_path: metaPath,
            ...(actualDims ? { width: actualDims.width, height: actualDims.height } : {}),
          });
        }
      } catch (error) {
        if (!this.isRecordStillActive(record)) return;
        this.moveToTerminal(record, 'error', error instanceof Error ? error.message : '保存成品图失败。');
        return;
      }

      if (!this.isRecordStillActive(record)) return;
      record.saved_files = saved;
      this.moveToTerminal(record, 'completed');
    })();
    record.fetching = task;
    try {
      await task;
    } finally {
      record.fetching = undefined;
    }
  }

  async submitRun(params: {
    backendId: string;
    baseUrl: string;
    clientId?: string;
    registry: Registry;
    graph: ComfyGraph;
    nodeMapping?: Partial<NodeMapping>;
    workflowId?: string | null;
    styleId?: string | null;
    aspect?: string | null;
    characters?: readonly { name: string; lora_rel: string; strength: number }[];
    seedMode?: 'as_is' | 'randomize';
    intentZh?: string;
  }): Promise<CanvasRunSummary> {
    const parsedUrl = parseHttpUrl(params.baseUrl);
    if (!parsedUrl || parsedUrl.hostname.toLowerCase().endsWith('.invalid')) {
      throw new StudioError('backend_unavailable', '当前后端地址无效或未启动，请先连接可用的 ComfyUI 后端。');
    }

    const validatedGraph = comfyGraphSchema.parse(params.graph);
    if (containsInlineImage(validatedGraph)) {
      throw new StudioError('inline_image', '工作流包含内联 base64 图片，无法直接提交运行。');
    }
    assertSafeComfySeeds(validatedGraph, undefined, undefined, params.nodeMapping);

    const { graph: compiled } = compileGraphForExecution(validatedGraph);
    if (params.seedMode === 'randomize') {
      applyRandomSeeds(compiled, params.nodeMapping);
    }
    assertSafeComfySeeds(compiled, undefined, undefined, params.nodeMapping);

    const { seed, meta } = extractRunMetadata({
      graph: compiled,
      nodeMapping: params.nodeMapping,
      registry: params.registry,
      workflowId: params.workflowId,
      styleId: params.styleId,
      aspect: params.aspect,
      characters: params.characters,
      intentZh: params.intentZh,
    });

    const submitUrl = comfyEndpointUrl(parsedUrl, 'prompt');
    const signal = AbortSignal.timeout(PROMPT_TIMEOUT_MS);
    const response = await this.fetchImpl(submitUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: compiled, client_id: params.clientId ?? `studio-${randomUUID()}` }),
      redirect: 'manual',
      signal,
      credentials: 'omit',
    });
    const body = await readBoundedText(response, 512 * 1024, signal);
    if (!response.ok) {
      throw new StudioError('comfy_submit_failed', formatComfySubmitError(response.status, 'tooLarge' in body ? '' : body.text));
    }
    if ('tooLarge' in body) {
      throw new StudioError('comfy_submit_failed', 'ComfyUI 提交响应超出体积上限。');
    }
    let parsed: unknown;
    try {
      parsed = parseUtf8Json(body.text);
    } catch {
      throw new StudioError('comfy_submit_failed', 'ComfyUI 返回了无效的提交响应。');
    }
    const promptId = isRecord(parsed) && typeof parsed.prompt_id === 'string' && parsed.prompt_id.trim()
      ? parsed.prompt_id.trim()
      : '';
    if (!promptId) {
      throw new StudioError('comfy_submit_failed', 'ComfyUI 响应中缺少 prompt_id。');
    }

    const record: InternalRunRecord = {
      prompt_id: promptId,
      backend_id: params.backendId,
      workflow_id: params.workflowId ?? null,
      status: 'queued',
      started_at: new Date().toISOString(),
      startedMs: Date.now(),
      saved_files: [],
      seed,
      baseUrl: parsedUrl.href,
      outputDir: params.registry.settings.output_dir,
      metadataBase: meta,
      aborted: false,
      abortController: new AbortController(),
    };
    this.activeRuns.set(this.activeKey(params.backendId, promptId), record);
    this.schedulePoll(record);
    return summarizeRun(record);
  }

  async interrupt(
    target: { backendId: string; baseUrl: string },
    options: { promptId?: string; clearPending?: boolean } = {},
  ): Promise<InterruptResult> {
    const parsedUrl = parseHttpUrl(target.baseUrl);
    if (!parsedUrl || parsedUrl.hostname.toLowerCase().endsWith('.invalid')) {
      throw new StudioError('backend_unavailable', '当前后端不可用，无法发送中断指令。');
    }

    // 1. Clear pending queue only — reconcile against remote snapshots before and after
    // so a job that started executing remotely is never dropped from local tracking.
    if (options.clearPending && !options.promptId) {
      const before = await this.fetchQueueIds(parsedUrl);
      const response = await this.fetchImpl(comfyEndpointUrl(parsedUrl, 'queue'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear: true }),
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        credentials: 'omit',
      });
      void response.body?.cancel().catch(() => {});
      if (!response.ok) {
        throw new StudioError('queue_clear_failed', `清空排队任务失败（HTTP ${response.status}）。`);
      }
      const after = await this.fetchQueueIds(parsedUrl);
      if (before && after) {
        for (const record of [...this.activeRuns.values()]) {
          if (record.backend_id !== target.backendId) continue;
          if (before.pendingIds.has(record.prompt_id)
              && !after.runningIds.has(record.prompt_id)
              && !after.pendingIds.has(record.prompt_id)) {
            this.moveToTerminal(record, 'interrupted');
          }
        }
      }
      return { ok: true, interrupted_running: false, deleted_pending: false, cleared_pending: true };
    }

    // 2. Targeted action for a specific promptId.
    if (options.promptId) {
      const queueIds = await this.fetchQueueIds(parsedUrl);
      if (queueIds) {
        if (queueIds.pendingIds.has(options.promptId)) {
          const response = await this.fetchImpl(comfyEndpointUrl(parsedUrl, 'queue'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ delete: [options.promptId] }),
            redirect: 'manual',
            signal: AbortSignal.timeout(10_000),
            credentials: 'omit',
          });
          void response.body?.cancel().catch(() => {});
          if (!response.ok) {
            throw new StudioError('queue_delete_failed', `取消排队任务失败（HTTP ${response.status}）。`);
          }
          const after = await this.fetchQueueIds(parsedUrl);
          const rec = this.activeRuns.get(this.activeKey(target.backendId, options.promptId));
          if (rec && (!after || (!after.runningIds.has(options.promptId) && !after.pendingIds.has(options.promptId)))) {
            this.moveToTerminal(rec, 'interrupted');
          }
          return { ok: true, interrupted_running: false, deleted_pending: true, cleared_pending: false };
        }
        if (!queueIds.runningIds.has(options.promptId)) {
          return { ok: true, interrupted_running: false, deleted_pending: false, cleared_pending: false, already_finished: true };
        }
      }

      const interruptRes = await this.fetchImpl(comfyEndpointUrl(parsedUrl, 'interrupt'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt_id: options.promptId }),
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        credentials: 'omit',
      });
      void interruptRes.body?.cancel().catch(() => {});
      if (!interruptRes.ok) {
        throw new StudioError('interrupt_failed', `发送中断请求失败（HTTP ${interruptRes.status}）。`);
      }
      const rec = this.activeRuns.get(this.activeKey(target.backendId, options.promptId));
      if (rec) this.moveToTerminal(rec, 'interrupted');
      return { ok: true, interrupted_running: true, deleted_pending: false, cleared_pending: false };
    }

    // 3. No promptId: interrupt only currently running task(s), never queued ones.
    const queueIds = await this.fetchQueueIds(parsedUrl);
    const interruptRes = await this.fetchImpl(comfyEndpointUrl(parsedUrl, 'interrupt'), {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      credentials: 'omit',
    });
    void interruptRes.body?.cancel().catch(() => {});
    if (!interruptRes.ok) {
      throw new StudioError('interrupt_failed', `发送中断请求失败（HTTP ${interruptRes.status}）。`);
    }
    for (const record of [...this.activeRuns.values()]) {
      if (record.backend_id !== target.backendId) continue;
      if (queueIds ? queueIds.runningIds.has(record.prompt_id) : record.status === 'running') {
        this.moveToTerminal(record, 'interrupted');
      }
    }
    return { ok: true, interrupted_running: true, deleted_pending: false, cleared_pending: false };
  }

  recentRuns(backendId: string): CanvasRunSummary[] {
    const active = [...this.activeRuns.values()]
      .filter((item) => item.backend_id === backendId)
      .sort((a, b) => b.startedMs - a.startedMs);
    const terminal = this.terminalRuns.get(backendId) ?? [];
    // Always keep every active run internally; bound only the exposed poll snapshot.
    return [...active, ...terminal].slice(0, MAX_EXPOSED_RUNS).map(summarizeRun);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    for (const record of this.activeRuns.values()) {
      record.aborted = true;
      record.abortController.abort();
      if (record.timer) { clearTimeout(record.timer); record.timer = undefined; }
    }
    this.activeRuns.clear();
    this.terminalRuns.clear();
  }
}
