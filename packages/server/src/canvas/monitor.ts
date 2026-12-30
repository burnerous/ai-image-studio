import { randomUUID } from 'node:crypto';
import { parseHttpUrl } from '../httpUrl.js';
import { parseUtf8Json } from '../json.js';
import { comfyEndpointUrl, readBoundedText } from '../probe.js';
import type { ComfyGraph } from '../schema.js';

const IDLE_CLOSE_MS = 60_000;
const QUEUE_CACHE_MS = 2_000;
const QUEUE_TIMEOUT_MS = 5_000;
const MAX_QUEUE_BYTES = 4 * 1024 * 1024;
const MAX_SNAPSHOT_GRAPH_BYTES = 256 * 1024;
const MAX_PREVIEW_BYTES = 200 * 1024;
const MAX_BLOB_BYTES = MAX_PREVIEW_BYTES + 65_544;
const MAX_WS_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_TRACKED_NODES = 500;
const MAX_TERMINAL_PROMPTS = 64;
const MAX_PREVIEW_DATA_URL_LEN = 300_000;
const MAX_ID_LEN = 128;
const TUNNEL_LIVE_MAX_BYTES = 512 * 1024;
const DATA_URL_RE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;
const RECONNECT_DELAYS_MS = [1_500, 3_000, 6_000, 15_000] as const;

function boundedId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_ID_LEN) : null;
}

export interface CanvasLivePreview {
  data_url: string;
  node_id?: string;
  prompt_id?: string;
  updated_at: string;
}

function sniffImageMime(buf: Uint8Array): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png';
  if (
    buf.length >= 12
    && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) return 'image/webp';
  return null;
}

export function parseComfyBinaryPreview(bytes: Uint8Array): { dataUrl: string; nodeId?: string; promptId?: string } | null {
  if (bytes.byteLength < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eventType = view.getUint32(0, false);
  const second = view.getUint32(4, false);
  let imageBytes: Uint8Array;
  let nodeId: string | undefined;
  let promptId: string | undefined;

  if (eventType === 1) {
    imageBytes = bytes.subarray(8);
  } else if (eventType === 4) {
    const metaLen = second;
    if (metaLen > 65_536 || 8 + metaLen >= bytes.byteLength) return null;
    try {
      const metaText = Buffer.from(bytes.buffer, bytes.byteOffset + 8, metaLen).toString('utf8');
      const meta = parseUtf8Json(metaText);
      if (isRecord(meta)) {
        const rawNode = boundedId(meta.display_node_id) ?? boundedId(meta.node_id);
        if (rawNode) nodeId = rawNode;
        const rawPid = boundedId(meta.prompt_id);
        if (rawPid) promptId = rawPid;
      }
    } catch {}
    imageBytes = bytes.subarray(8 + metaLen);
  } else {
    return null;
  }

  if (imageBytes.byteLength === 0 || imageBytes.byteLength > MAX_PREVIEW_BYTES) return null;
  const mime = sniffImageMime(imageBytes);
  if (!mime) return null;
  const b64 = Buffer.from(imageBytes.buffer, imageBytes.byteOffset, imageBytes.byteLength).toString('base64');
  return {
    dataUrl: `data:${mime};base64,${b64}`,
    ...(nodeId ? { nodeId } : {}),
    ...(promptId ? { promptId } : {}),
  };
}

export type CanvasConnectionMode = 'websocket' | 'queue_polling' | 'offline';

export interface WebSocketMessageEventLike {
  data: unknown;
}

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export interface CanvasPromptError {
  prompt_id?: string;
  node_id?: string;
  node_type?: string;
  message: string;
}

export interface CanvasStatusSnapshot {
  backend_id: string;
  connection_mode: CanvasConnectionMode;
  connected: boolean;
  live_stream?: boolean;
  queue_running_count: number;
  queue_pending_count: number;
  running_prompt_id: string | null;
  running_graph: ComfyGraph | null;
  running_graph_omitted?: boolean;
  executing_node_id: string | null;
  progress: { value: number; max: number; node_id?: string } | null;
  preview?: CanvasLivePreview | null;
  cached_nodes: string[];
  executed_nodes: string[];
  error: CanvasPromptError | null;
  updated_at: string;
  reason?: string;
}

export interface PromptLifecycleEvent {
  backendId: string;
  type: 'start' | 'done' | 'error';
  promptId: string;
  error?: string;
}

type PromptEventListener = (event: PromptLifecycleEvent) => void;

export interface MonitorTarget {
  backendId: string;
  baseUrl: string;
  mode: 'websocket' | 'queue_polling';
}

interface BackendMonitorState {
  backendId: string;
  baseUrl: string;
  mode: 'websocket' | 'queue_polling';
  clientId: string;
  socket: WebSocketLike | null;
  connected: boolean;
  liveStream: boolean;
  reconnectAttempt: number;
  reconnectTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
  lastPollAt: number;
  lastQueueAt: number;
  queueInFlight: Promise<void> | null;
  queueRunningCount: number;
  queuePendingCount: number;
  runningPromptId: string | null;
  runningGraph: ComfyGraph | null;
  executingNodeId: string | null;
  progress: { value: number; max: number; node_id?: string } | null;
  preview: CanvasLivePreview | null;
  executionSeq: number;
  previewSeq: number;
  lastAppliedPreviewSeq: number;
  terminalPrompts: Map<string, 'done' | 'error'>;
  lastTunnelUpdatedAt: number;
  cachedNodes: Set<string>;
  executedNodes: Set<string>;
  error: CanvasPromptError | null;
  reason?: string;
  updatedAt: string;
  disposed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toWebSocketUrl(baseUrl: string, clientId: string): string {
  const url = comfyEndpointUrl(new URL(baseUrl), 'ws');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('clientId', clientId);
  return url.href;
}

function extractQueueGraph(entry: unknown): { promptId: string | null; graph: ComfyGraph | null } {
  if (!Array.isArray(entry)) return { promptId: null, graph: null };
  const promptId = boundedId(entry[1]);
  const rawGraph = entry[2];
  if (isRecord(rawGraph) && Object.keys(rawGraph).length > 0) {
    const valid = Object.values(rawGraph).every((node) => isRecord(node) && typeof node.class_type === 'string' && isRecord(node.inputs));
    return { promptId, graph: valid ? rawGraph as ComfyGraph : null };
  }
  return { promptId, graph: null };
}

function defaultWebSocketFactory(url: string): WebSocketLike {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('Current Node runtime does not provide WebSocket');
  }
  return new globalThis.WebSocket(url) as unknown as WebSocketLike;
}

export class ComfyMonitorManager {
  private readonly states = new Map<string, BackendMonitorState>();
  private readonly clientIds = new Map<string, string>();
  private readonly listeners = new Set<PromptEventListener>();
  private readonly fetchImpl: typeof fetch;
  private readonly wsFactory: (url: string) => WebSocketLike;
  private readonly idleCloseMs: number;
  private readonly queueCacheMs: number;
  private disposed = false;

  constructor(options: {
    fetchImpl?: typeof fetch;
    webSocketFactory?: (url: string) => WebSocketLike;
    idleCloseMs?: number;
    queueCacheMs?: number;
  } = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.wsFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.idleCloseMs = options.idleCloseMs ?? IDLE_CLOSE_MS;
    this.queueCacheMs = options.queueCacheMs ?? QUEUE_CACHE_MS;
  }

  onPromptEvent(listener: PromptEventListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: PromptLifecycleEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch {}
    }
  }

  getClientId(backendId: string): string {
    const existing = this.states.get(backendId)?.clientId ?? this.clientIds.get(backendId);
    if (existing) {
      this.clientIds.set(backendId, existing);
      return existing;
    }
    const created = `studio-${randomUUID()}`;
    this.clientIds.set(backendId, created);
    return created;
  }

  private addBounded(set: Set<string>, id: string): void {
    if (set.size < MAX_TRACKED_NODES) set.add(id);
  }

  private markTerminal(state: BackendMonitorState, promptId: string | null, type: 'done' | 'error', error?: string): void {
    if (!promptId) return;
    const prev = state.terminalPrompts.get(promptId);
    if (prev === type || prev === 'error') return;
    if (!prev && state.terminalPrompts.size >= MAX_TERMINAL_PROMPTS) {
      const oldest = state.terminalPrompts.keys().next().value;
      if (oldest !== undefined) state.terminalPrompts.delete(oldest);
    }
    state.terminalPrompts.set(promptId, type);
    this.emit({ backendId: state.backendId, type, promptId, ...(error ? { error } : {}) });
  }

  private clearActiveExecution(state: BackendMonitorState): void {
    state.executingNodeId = null;
    state.progress = null;
    state.preview = null;
    state.executionSeq++;
    state.lastAppliedPreviewSeq = state.previewSeq;
  }

  private clearTunnelTransient(state: BackendMonitorState): void {
    state.liveStream = false;
    state.executingNodeId = null;
    state.progress = null;
    state.preview = null;
  }

  private acceptPreview(
    state: BackendMonitorState,
    parsed: { dataUrl: string; nodeId?: string; promptId?: string },
    frameSeq: number,
    updatedAt?: string,
  ): boolean {
    if (!state.runningPromptId || !state.executingNodeId) return false;
    if (parsed.promptId && parsed.promptId !== state.runningPromptId) return false;
    if (parsed.nodeId && parsed.nodeId !== state.executingNodeId) return false;
    if (frameSeq < state.lastAppliedPreviewSeq) return false;
    state.lastAppliedPreviewSeq = frameSeq;
    const nodeId = parsed.nodeId ?? state.executingNodeId;
    const promptId = parsed.promptId ?? state.runningPromptId;
    state.preview = {
      data_url: parsed.dataUrl,
      node_id: nodeId,
      prompt_id: promptId,
      updated_at: updatedAt && updatedAt.trim() ? updatedAt : new Date().toISOString(),
    };
    state.updatedAt = state.preview.updated_at;
    return true;
  }

  private touchIdle(state: BackendMonitorState): void {
    state.lastPollAt = Date.now();
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      if (Date.now() - state.lastPollAt >= this.idleCloseMs) {
        this.teardownState(state);
        if (this.states.get(state.backendId) === state) this.states.delete(state.backendId);
      }
    }, this.idleCloseMs + 100);
    state.idleTimer.unref?.();
  }

  private teardownState(state: BackendMonitorState): void {
    state.disposed = true;
    state.connected = false;
    this.clearActiveExecution(state);
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    const socket = state.socket;
    state.socket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try { socket.close(); } catch {}
    }
  }

  private ensureState(target: MonitorTarget): BackendMonitorState {
    const existing = this.states.get(target.backendId);
    if (existing && !existing.disposed && existing.baseUrl === target.baseUrl && existing.mode === target.mode) {
      return existing;
    }
    if (existing) this.teardownState(existing);

    const state: BackendMonitorState = {
      backendId: target.backendId,
      baseUrl: target.baseUrl,
      mode: target.mode,
      clientId: this.getClientId(target.backendId),
      socket: null,
      connected: false,
      liveStream: false,
      reconnectAttempt: 0,
      reconnectTimer: null,
      idleTimer: null,
      lastPollAt: Date.now(),
      lastQueueAt: 0,
      queueInFlight: null,
      queueRunningCount: 0,
      queuePendingCount: 0,
      runningPromptId: null,
      runningGraph: null,
      executingNodeId: null,
      progress: null,
      preview: null,
      executionSeq: 0,
      previewSeq: 0,
      lastAppliedPreviewSeq: 0,
      terminalPrompts: new Map(),
      lastTunnelUpdatedAt: 0,
      cachedNodes: new Set(),
      executedNodes: new Set(),
      error: null,
      updatedAt: new Date().toISOString(),
      disposed: false,
    };
    this.states.set(target.backendId, state);
    if (target.mode === 'websocket') this.connectSocket(state);
    return state;
  }

  private resetExecution(state: BackendMonitorState, promptId: string | null): void {
    if (state.runningPromptId !== promptId) {
      state.cachedNodes.clear();
      state.executedNodes.clear();
      state.runningGraph = null;
      state.error = null;
      this.clearActiveExecution(state);
    }
    state.runningPromptId = promptId;
    state.updatedAt = new Date().toISOString();
  }

  private connectSocket(state: BackendMonitorState): void {
    if (this.disposed || state.disposed || state.mode !== 'websocket' || state.socket) return;
    let socket: WebSocketLike;
    try {
      socket = this.wsFactory(toWebSocketUrl(state.baseUrl, state.clientId));
    } catch {
      state.connected = false;
      state.reason = 'WebSocket 连接初始化失败，已使用队列轮询兜底。';
      this.scheduleReconnect(state);
      return;
    }
    state.socket = socket;
    try { (socket as unknown as { binaryType?: string }).binaryType = 'arraybuffer'; } catch {}
    socket.onopen = () => {
      if (state.disposed || state.socket !== socket) return;
      state.connected = true;
      state.reconnectAttempt = 0;
      state.reason = undefined;
      state.updatedAt = new Date().toISOString();
      void this.syncQueue(state, true);
    };
    socket.onmessage = (event) => {
      if (state.disposed || state.socket !== socket) return;
      if (typeof event.data === 'string') {
        if (event.data.length > MAX_WS_TEXT_BYTES) return;
        this.handleWsMessage(state, event.data);
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        this.handleBinaryMessage(state, new Uint8Array(event.data), ++state.previewSeq);
        return;
      }
      if (ArrayBuffer.isView(event.data)) {
        this.handleBinaryMessage(state, new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength), ++state.previewSeq);
        return;
      }
      if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
        if (event.data.size > MAX_BLOB_BYTES) return;
        const seq = state.executionSeq;
        const frameSeq = ++state.previewSeq;
        void event.data.arrayBuffer().then((buf) => {
          if (state.disposed || state.socket !== socket || state.executionSeq !== seq || frameSeq < state.lastAppliedPreviewSeq) return;
          this.handleBinaryMessage(state, new Uint8Array(buf), frameSeq);
        }).catch(() => {});
      }
    };
    socket.onerror = () => {
      if (state.disposed || state.socket !== socket) return;
      state.connected = false;
      this.clearActiveExecution(state);
      state.reason = '实时进度连接中断，正在自动重连…';
      state.updatedAt = new Date().toISOString();
    };
    socket.onclose = () => {
      if (state.disposed || state.socket !== socket) return;
      state.socket = null;
      state.connected = false;
      this.clearActiveExecution(state);
      state.updatedAt = new Date().toISOString();
      this.scheduleReconnect(state);
    };
  }

  private scheduleReconnect(state: BackendMonitorState): void {
    if (this.disposed || state.disposed || state.reconnectTimer) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(state.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    state.reconnectAttempt++;
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      this.connectSocket(state);
    }, delay);
    state.reconnectTimer.unref?.();
  }

  private handleBinaryMessage(state: BackendMonitorState, bytes: Uint8Array, frameSeq: number): void {
    const parsed = parseComfyBinaryPreview(bytes);
    if (!parsed) return;
    this.acceptPreview(state, parsed, frameSeq);
  }

  private handleWsMessage(state: BackendMonitorState, raw: string): void {
    let payload: unknown;
    try {
      payload = parseUtf8Json(raw);
    } catch {
      return;
    }
    if (!isRecord(payload) || typeof payload.type !== 'string') return;
    const data = isRecord(payload.data) ? payload.data : {};
    const promptId = boundedId(data.prompt_id);

    switch (payload.type) {
      case 'status': {
        const execInfo = isRecord(data.status) && isRecord(data.status.exec_info) ? data.status.exec_info : undefined;
        if (typeof execInfo?.queue_remaining === 'number' && execInfo.queue_remaining >= 0) {
          if (execInfo.queue_remaining === 0) {
            state.queueRunningCount = 0;
            state.queuePendingCount = 0;
          }
          void this.syncQueue(state, true);
        }
        break;
      }
      case 'execution_start': {
        if (promptId && !state.terminalPrompts.has(promptId)) {
          this.resetExecution(state, promptId);
          this.emit({ backendId: state.backendId, type: 'start', promptId });
          void this.syncQueue(state, true);
        }
        break;
      }
      case 'execution_cached': {
        if (promptId && state.terminalPrompts.has(promptId)) break;
        if (promptId && promptId !== state.runningPromptId) this.resetExecution(state, promptId);
        if (Array.isArray(data.nodes)) {
          for (const nodeId of data.nodes) {
            const safeNode = boundedId(nodeId);
            if (safeNode) {
              this.addBounded(state.cachedNodes, safeNode);
              this.addBounded(state.executedNodes, safeNode);
            }
          }
        }
        break;
      }
      case 'executing': {
        const nextNode = boundedId(data.node);
        if (nextNode) {
          if (promptId && state.terminalPrompts.has(promptId)) break;
          if (promptId && promptId !== state.runningPromptId) this.resetExecution(state, promptId);
          if (state.executingNodeId && state.executingNodeId !== nextNode) {
            this.addBounded(state.executedNodes, state.executingNodeId);
            state.preview = null;
            state.lastAppliedPreviewSeq = state.previewSeq;
          }
          state.executingNodeId = nextNode;
          state.progress = null;
          if (!state.runningGraph) void this.syncQueue(state, true);
        } else if (data.node === null) {
          if (promptId && state.runningPromptId && promptId !== state.runningPromptId) {
            this.markTerminal(state, promptId, 'done');
            break;
          }
          const finishedId = promptId ?? state.runningPromptId;
          if (state.executingNodeId) this.addBounded(state.executedNodes, state.executingNodeId);
          state.runningPromptId = null;
          state.runningGraph = null;
          this.clearActiveExecution(state);
          this.markTerminal(state, finishedId, 'done');
          void this.syncQueue(state, true);
        }
        break;
      }
      case 'executed': {
        if (promptId && state.runningPromptId && promptId !== state.runningPromptId) break;
        const safeNode = boundedId(data.node);
        if (safeNode) {
          this.addBounded(state.executedNodes, safeNode);
        }
        break;
      }
      case 'progress': {
        if (promptId && state.runningPromptId && promptId !== state.runningPromptId) break;
        const value = typeof data.value === 'number' && Number.isFinite(data.value) ? data.value : undefined;
        const max = typeof data.max === 'number' && Number.isFinite(data.max) && data.max > 0 ? data.max : undefined;
        const pNode = boundedId(data.node);
        if (value !== undefined && max !== undefined) {
          state.progress = {
            value,
            max,
            ...(pNode ? { node_id: pNode } : {}),
          };
          if (pNode && !state.executingNodeId && state.runningPromptId) state.executingNodeId = pNode;
        }
        break;
      }
      case 'execution_success':
      case 'execution_interrupted': {
        if (promptId && state.runningPromptId && promptId !== state.runningPromptId) {
          this.markTerminal(state, promptId, 'done');
          break;
        }
        const finishedId = promptId ?? state.runningPromptId;
        if (state.executingNodeId) this.addBounded(state.executedNodes, state.executingNodeId);
        state.runningPromptId = null;
        state.runningGraph = null;
        this.clearActiveExecution(state);
        this.markTerminal(state, finishedId, 'done');
        void this.syncQueue(state, true);
        break;
      }
      case 'execution_error': {
        const message = typeof data.exception_message === 'string' && data.exception_message.trim()
          ? data.exception_message.trim().slice(0, 400)
          : 'ComfyUI 执行出错。';
        const errNodeId = boundedId(data.node_id);
        const errNodeType = boundedId(data.node_type);
        if (promptId && state.runningPromptId && promptId !== state.runningPromptId) {
          this.markTerminal(state, promptId, 'error', message);
          break;
        }
        const failedId = promptId ?? state.runningPromptId;
        state.error = {
          ...(failedId ? { prompt_id: failedId } : {}),
          ...(errNodeId ? { node_id: errNodeId } : {}),
          ...(errNodeType ? { node_type: errNodeType } : {}),
          message,
        };
        state.runningPromptId = null;
        state.runningGraph = null;
        this.clearActiveExecution(state);
        this.markTerminal(state, failedId, 'error', message);
        void this.syncQueue(state, true);
        break;
      }
    }
    state.updatedAt = new Date().toISOString();
  }

  private async syncQueue(state: BackendMonitorState, force = false): Promise<void> {
    if (this.disposed || state.disposed) return;
    if (!force && Date.now() - state.lastQueueAt < this.queueCacheMs) return;
    if (state.queueInFlight) return state.queueInFlight;
    const task = (async () => {
      const target = comfyEndpointUrl(new URL(state.baseUrl), 'queue');
      const signal = AbortSignal.timeout(QUEUE_TIMEOUT_MS);
      const startSeq = state.executionSeq;
      try {
        const response = await this.fetchImpl(target, { method: 'GET', redirect: 'manual', signal, credentials: 'omit' });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          if (state.mode === 'queue_polling') state.connected = false;
          state.reason = `读取队列失败（HTTP ${response.status}）`;
          return;
        }
        const body = await readBoundedText(response, MAX_QUEUE_BYTES, signal);
        if ('tooLarge' in body) {
          state.reason = '队列响应超出体积上限';
          return;
        }
        const parsed = parseUtf8Json(body.text);
        if (!isRecord(parsed)) return;
        const running = Array.isArray(parsed.queue_running) ? parsed.queue_running : [];
        const pending = Array.isArray(parsed.queue_pending) ? parsed.queue_pending : [];

        // Discard stale responses superseded by newer WS/lifecycle events BEFORE touching counters or cache timestamps.
        if (state.executionSeq !== startSeq) {
          state.updatedAt = new Date().toISOString();
          return;
        }

        state.queueRunningCount = running.length;
        state.queuePendingCount = pending.length;
        state.lastQueueAt = Date.now();
        if (state.mode === 'queue_polling') {
          state.connected = true;
          state.reason = undefined;
        }

        const prevPromptId = state.runningPromptId;
        if (running.length > 0) {
          const extracted = extractQueueGraph(running[0]);
          if (extracted.promptId && extracted.promptId !== prevPromptId && !state.terminalPrompts.has(extracted.promptId)) {
            this.resetExecution(state, extracted.promptId);
            if (state.mode === 'queue_polling') {
              this.emit({ backendId: state.backendId, type: 'start', promptId: extracted.promptId });
            }
          }
          if (extracted.graph && extracted.promptId && extracted.promptId === state.runningPromptId) {
            state.runningGraph = extracted.graph;
          }
        } else {
          if (prevPromptId) {
            state.runningPromptId = null;
            state.runningGraph = null;
            this.clearActiveExecution(state);
            if (state.mode === 'queue_polling') {
              this.markTerminal(state, prevPromptId, 'done');
            }
          } else {
            state.runningGraph = null;
            state.preview = null;
          }
        }
        state.updatedAt = new Date().toISOString();
      } catch (error) {
        if (state.mode === 'queue_polling') state.connected = false;
        const timedOut = signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
        state.reason = timedOut ? '队列查询超时' : '无法连接到 ComfyUI 队列接口';
        state.updatedAt = new Date().toISOString();
      } finally {
        state.queueInFlight = null;
      }
    })();
    state.queueInFlight = task;
    return task;
  }

  private async syncTunnelLive(state: BackendMonitorState): Promise<void> {
    if (this.disposed || state.disposed || state.mode !== 'queue_polling') return;
    const signal = AbortSignal.timeout(3_000);
    const startSeq = state.executionSeq;
    try {
      const target = comfyEndpointUrl(new URL(state.baseUrl), '_studio_live');
      target.searchParams.set('clientId', state.clientId);
      const response = await this.fetchImpl(target, { method: 'GET', redirect: 'manual', signal, credentials: 'omit' });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        this.clearTunnelTransient(state);
        return;
      }
      const body = await readBoundedText(response, TUNNEL_LIVE_MAX_BYTES, signal);
      if ('tooLarge' in body) {
        this.clearTunnelTransient(state);
        return;
      }
      const live = parseUtf8Json(body.text);
      if (!isRecord(live) || live.connected !== true) {
        this.clearTunnelTransient(state);
        return;
      }
      if (state.executionSeq !== startSeq) return;
      if (typeof live.updated_at === 'number' && Number.isFinite(live.updated_at)) {
        if (live.updated_at < state.lastTunnelUpdatedAt) return;
        state.lastTunnelUpdatedAt = live.updated_at;
      }
      state.liveStream = true;

      const liveExecNode = boundedId(live.executing_node_id);
      const livePromptId = boundedId(live.running_prompt_id);

      // Reconcile authoritative watcher errors first so they can upgrade an inferred empty-queue 'done'.
      if (isRecord(live.error) && typeof live.error.message === 'string') {
        const errPromptId = boundedId(live.error.prompt_id);
        const errNodeId = boundedId(live.error.node_id);
        const errNodeType = boundedId(live.error.node_type);
        const message = live.error.message.slice(0, 400);
        if (!state.runningPromptId || !errPromptId || errPromptId === state.runningPromptId) {
          state.error = {
            ...(errPromptId ? { prompt_id: errPromptId } : {}),
            ...(errNodeId ? { node_id: errNodeId } : {}),
            ...(errNodeType ? { node_type: errNodeType } : {}),
            message,
          };
        }
        if (errPromptId) this.markTerminal(state, errPromptId, 'error', message);
      }

      // Reject an entire stale watcher snapshot if the authoritative queue reports a different running prompt.
      if (state.queueRunningCount > 0 && state.runningPromptId && livePromptId && livePromptId !== state.runningPromptId) {
        return;
      }
      // Reject terminal watcher snapshots completely (never repopulate executingNodeId or preview).
      if (livePromptId && state.terminalPrompts.has(livePromptId)) {
        state.executingNodeId = null;
        state.progress = null;
        state.preview = null;
        return;
      }
      // Do not resurrect a finished prompt when the queue is empty and nothing is executing.
      if (state.queueRunningCount === 0 && !liveExecNode) {
        state.executingNodeId = null;
        state.progress = null;
        state.preview = null;
        return;
      }

      const prevNode = state.executingNodeId;
      if (livePromptId && livePromptId !== state.runningPromptId && state.queueRunningCount === 0) {
        this.resetExecution(state, livePromptId);
        this.emit({ backendId: state.backendId, type: 'start', promptId: livePromptId });
      }
      if (prevNode && liveExecNode !== prevNode) {
        state.preview = null;
        state.lastAppliedPreviewSeq = state.previewSeq;
      }
      state.executingNodeId = liveExecNode;

      if (state.executingNodeId && isRecord(live.progress) && typeof live.progress.value === 'number' && typeof live.progress.max === 'number' && live.progress.max > 0) {
        const pNode = boundedId(live.progress.node_id);
        state.progress = {
          value: live.progress.value,
          max: live.progress.max,
          ...(pNode ? { node_id: pNode } : {}),
        };
      } else {
        state.progress = null;
      }

      let previewAccepted = false;
      if (
        state.runningPromptId !== null
        && state.executingNodeId !== null
        && isRecord(live.preview)
        && typeof live.preview.data_url === 'string'
        && live.preview.data_url.length <= MAX_PREVIEW_DATA_URL_LEN
      ) {
        const match = DATA_URL_RE.exec(live.preview.data_url);
        if (match) {
          const declaredMime = match[1];
          const decoded = Buffer.from(match[2], 'base64');
          if (decoded.byteLength > 0 && decoded.byteLength <= MAX_PREVIEW_BYTES && sniffImageMime(decoded) === declaredMime) {
            const previewNodeId = boundedId(live.preview.node_id) ?? undefined;
            const previewPromptId = boundedId(live.preview.prompt_id) ?? undefined;
            previewAccepted = this.acceptPreview(
              state,
              { dataUrl: live.preview.data_url, nodeId: previewNodeId, promptId: previewPromptId },
              ++state.previewSeq,
              typeof live.preview.updated_at === 'string' ? live.preview.updated_at : undefined,
            );
          }
        }
      }
      if (!previewAccepted) state.preview = null;

      if (Array.isArray(live.cached_nodes)) {
        state.cachedNodes = new Set(live.cached_nodes.map(boundedId).filter((id): id is string => id !== null).slice(0, MAX_TRACKED_NODES));
      }
      if (Array.isArray(live.executed_nodes)) {
        state.executedNodes = new Set(live.executed_nodes.map(boundedId).filter((id): id is string => id !== null).slice(0, MAX_TRACKED_NODES));
      }
      if (prevNode && state.executingNodeId === null && state.runningPromptId && !isRecord(live.error)) {
        const doneId = state.runningPromptId;
        state.runningPromptId = null;
        this.markTerminal(state, doneId, 'done');
      }
    } catch {
      this.clearTunnelTransient(state);
    }
  }

  async poll(target: MonitorTarget | null, offlineReason?: string): Promise<CanvasStatusSnapshot> {
    if (!target || !parseHttpUrl(target.baseUrl) || new URL(target.baseUrl).hostname.toLowerCase().endsWith('.invalid')) {
      return {
        backend_id: target?.backendId ?? '',
        connection_mode: 'offline',
        connected: false,
        queue_running_count: 0,
        queue_pending_count: 0,
        running_prompt_id: null,
        running_graph: null,
        executing_node_id: null,
        progress: null,
        cached_nodes: [],
        executed_nodes: [],
        error: null,
        updated_at: new Date().toISOString(),
        reason: offlineReason ?? '当前后端不支持实时监控，画布处于离线编辑模式。',
      };
    }

    const state = this.ensureState(target);
    this.touchIdle(state);
    await this.syncQueue(state, false);
    if (state.mode === 'queue_polling') await this.syncTunnelLive(state);

    let runningGraph = state.runningGraph;
    let runningGraphOmitted = false;
    if (runningGraph && Buffer.byteLength(JSON.stringify(runningGraph), 'utf8') > MAX_SNAPSHOT_GRAPH_BYTES) {
      runningGraph = null;
      runningGraphOmitted = true;
    }

    return {
      backend_id: state.backendId,
      connection_mode: state.mode,
      connected: state.connected,
      ...(state.liveStream ? { live_stream: true } : {}),
      queue_running_count: state.queueRunningCount,
      queue_pending_count: state.queuePendingCount,
      running_prompt_id: state.runningPromptId,
      running_graph: runningGraph,
      ...(runningGraphOmitted ? { running_graph_omitted: true } : {}),
      executing_node_id: state.executingNodeId,
      progress: state.progress,
      ...(state.preview ? { preview: state.preview } : {}),
      cached_nodes: [...state.cachedNodes].slice(0, 500),
      executed_nodes: [...state.executedNodes].slice(0, 500),
      error: state.error,
      updated_at: state.updatedAt,
      ...(state.reason ? { reason: state.reason } : {}),
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const state of this.states.values()) this.teardownState(state);
    this.states.clear();
    this.clientIds.clear();
    this.listeners.clear();
  }
}
