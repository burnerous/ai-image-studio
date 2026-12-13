import { StudioError } from './errors.js';
import { parseHttpUrl } from './httpUrl.js';
import type { Backend, BackendStatusEntry } from './schema.js';

export type HttpProbeResult = Pick<BackendStatusEntry, 'summary'> & {
  status: 'ready' | 'error';
  http_status?: number;
  latency_ms: number;
};

export async function probeHttpBackend(backend: Backend, fetchImpl: typeof fetch = fetch): Promise<HttpProbeResult> {
  if (!backend.enabled) throw new StudioError('backend_disabled', '此后端已停用。');
  if (backend.type !== 'http_comfy' && backend.type !== 'cloud_api') {
    throw new StudioError('probe_not_supported', '此后端不支持 HTTP 探测。');
  }
  const baseUrl = parseHttpUrl(backend.base_url);
  if (!baseUrl) throw new StudioError('invalid_base_url', '请为此后端配置有效的 HTTP 或 HTTPS 服务地址。');
  if (baseUrl.hostname.toLowerCase().endsWith('.invalid')) {
    return { status: 'error', summary: '尚未填写实际隧道地址，请在「管理 → 后端」更新 base_url', latency_ms: 0 };
  }
  const target = backend.type === 'http_comfy' ? new URL('/system_stats', baseUrl) : baseUrl;
  const started = performance.now();
  const signal = AbortSignal.timeout(5000);
  try {
    const response = await fetchImpl(target, { method: 'GET', redirect: 'manual', signal, credentials: 'omit' });
    const latency_ms = Math.round(performance.now() - started);
    // Only response headers matter. Release the body without reading it or delaying the result.
    void response.body?.cancel().catch(() => {});
    return { status: response.ok ? 'ready' : 'error', summary: `HTTP ${response.status} · ${latency_ms}ms`,
      http_status: response.status, latency_ms };
  } catch (error) {
    const timedOut = signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
    return { status: 'error', summary: timedOut ? '连接超时 (5s)' : '连接失败', latency_ms: Math.round(performance.now() - started) };
  }
}
