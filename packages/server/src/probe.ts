import { StudioError } from './errors.js';
import { parseHttpUrl } from './httpUrl.js';
import { parseUtf8Json } from './json.js';
import type { Backend, BackendStatusEntry } from './schema.js';

const PROBE_TIMEOUT_MS = 5000;
const MAX_PROBE_BODY_BYTES = 64 * 1024;

export type HttpProbeResult = Pick<BackendStatusEntry, 'summary'> & {
  status: 'ready' | 'error';
  http_status?: number;
  latency_ms: number;
};

export function comfyEndpointUrl(baseUrl: URL, endpoint: string): URL {
  const root = new URL(baseUrl.href);
  root.search = '';
  root.hash = '';
  if (!root.pathname.endsWith('/')) root.pathname += '/';
  return new URL(endpoint.replace(/^\/+/, ''), root);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isComfySystemStats(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.system) || !Array.isArray(value.devices) || value.devices.length === 0) return false;
  const { system, devices } = value;
  const hasSystemVersion = ['comfyui_version', 'python_version', 'pytorch_version']
    .some((key) => typeof system[key] === 'string' && system[key].trim().length > 0);
  if (typeof system.os !== 'string' || system.os.trim().length === 0 || !hasSystemVersion) return false;
  return devices.every((device) => isRecord(device)
    && typeof device.name === 'string' && device.name.trim().length > 0
    && typeof device.type === 'string' && device.type.trim().length > 0
    && typeof device.vram_total === 'number' && Number.isFinite(device.vram_total) && device.vram_total >= 0);
}

export async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ text: string } | { tooLarge: true }> {
  if (!response.body) return { text: '' };
  const reader = response.body.getReader();
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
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
        return { tooLarge: true };
      }
      chunks.push(value);
    }
    signal.throwIfAborted();
    return { text: Buffer.concat(chunks).toString('utf8') };
  } finally {
    signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch {}
  }
}

export async function probeHttpBackend(
  backend: Backend, fetchImpl: typeof fetch = fetch, timeoutMs = PROBE_TIMEOUT_MS,
): Promise<HttpProbeResult> {
  if (!backend.enabled) throw new StudioError('backend_disabled', '此后端已停用。');
  if (backend.type !== 'http_comfy' && backend.type !== 'cloud_api') {
    throw new StudioError('probe_not_supported', '此后端不支持 HTTP 探测。');
  }
  const baseUrl = parseHttpUrl(backend.base_url);
  if (!baseUrl) throw new StudioError('invalid_base_url', '请为此后端配置有效的 HTTP 或 HTTPS 服务地址。');
  if (baseUrl.hostname.toLowerCase().endsWith('.invalid')) {
    return { status: 'error', summary: '尚未填写实际隧道地址，请在「管理 → 后端」更新 base_url', latency_ms: 0 };
  }
  const target = backend.type === 'http_comfy' ? comfyEndpointUrl(baseUrl, 'system_stats') : baseUrl;
  const started = performance.now();
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(target, { method: 'GET', redirect: 'manual', signal, credentials: 'omit' });
    if (backend.type === 'cloud_api' || !response.ok) {
      const latency_ms = Math.round(performance.now() - started);
      // Only response headers matter for cloud_api or non-OK responses.
      void response.body?.cancel().catch(() => {});
      return {
        status: response.ok ? 'ready' : 'error',
        summary: `HTTP ${response.status} · ${latency_ms}ms`,
        http_status: response.status,
        latency_ms,
      };
    }

    const body = await readBoundedText(response, MAX_PROBE_BODY_BYTES, signal);
    const latency_ms = Math.round(performance.now() - started);
    if ('tooLarge' in body) {
      return {
        status: 'error',
        summary: `HTTP ${response.status} · 响应体积超出探测上限`,
        http_status: response.status,
        latency_ms,
      };
    }
    let parsed: unknown;
    try {
      parsed = parseUtf8Json(body.text);
    } catch {
      return {
        status: 'error',
        summary: `HTTP ${response.status} · 响应非有效 ComfyUI system_stats`,
        http_status: response.status,
        latency_ms,
      };
    }
    if (!isComfySystemStats(parsed)) {
      return {
        status: 'error',
        summary: `HTTP ${response.status} · 响应非有效 ComfyUI system_stats`,
        http_status: response.status,
        latency_ms,
      };
    }
    return {
      status: 'ready',
      summary: `ComfyUI 服务可达 · HTTP ${response.status} · ${latency_ms}ms（未校验模型）`,
      http_status: response.status,
      latency_ms,
    };
  } catch (error) {
    const timedOut = signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
    return { status: 'error', summary: timedOut ? '连接超时 (5s)' : '连接失败', latency_ms: Math.round(performance.now() - started) };
  }
}
