import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { createBridge } from '../src/colab/bridge.js';
import { ComfyMonitorManager, parseComfyBinaryPreview } from '../src/canvas/monitor.js';
import type { WebSocketLike } from '../src/canvas/monitor.js';
import { getGalleryMeta, scanGallery } from '../src/scanners.js';
import { createStudioServer } from '../src/server.js';
import type { ComfyGraph } from '../src/schema.js';
import { temporaryDirectory } from './fixtures.js';

const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jaz0AAAAASUVORK5CYII=', 'base64');

class FakeWebSocket implements WebSocketLike {
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {}
  close() {
    this.closed = true;
    this.onclose?.({});
  }
  emitOpen() { this.onopen?.({}); }
  emitJson(payload: unknown) { this.onmessage?.({ data: JSON.stringify(payload) }); }
  emitBinary(bytes: Uint8Array) { this.onmessage?.({ data: bytes }); }
}

function makePreviewFrame(eventType: number, image: Uint8Array, meta?: Record<string, unknown>): Uint8Array {
  const metaBytes = eventType === 4 && meta ? Buffer.from(JSON.stringify(meta), 'utf8') : Buffer.alloc(0);
  const out = new Uint8Array(8 + metaBytes.byteLength + image.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, eventType, false);
  view.setUint32(4, eventType === 4 ? metaBytes.byteLength : 1, false);
  if (metaBytes.byteLength > 0) out.set(metaBytes, 8);
  out.set(image, 8 + metaBytes.byteLength);
  return out;
}

const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

const sampleGraph: ComfyGraph = {
  '30': { class_type: 'CLIPTextEncode', inputs: { text: 'starry sky', clip: ['2', 0] } },
  '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'c.safetensors' } },
  '32': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
  '40': { class_type: 'KSampler', inputs: { seed: 42, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1, positive: ['30', 0], negative: ['30', 0], latent_image: ['32', 0] } },
  '51': { class_type: 'SaveImage', inputs: { images: ['40', 0], filename_prefix: 'canvas' } },
};

describe('ComfyMonitorManager', () => {
  it('tracks websocket node progress, captures Agent queue graphs, and cleans up on dispose', async () => {
    const sockets: FakeWebSocket[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/queue')) {
        return new Response(JSON.stringify({
          queue_running: [[1, 'prompt-agent', sampleGraph]],
          queue_pending: [[2, 'prompt-next', sampleGraph]],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    });

    const monitor = new ComfyMonitorManager({
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      queueCacheMs: 0,
    });

    try {
      const first = await monitor.poll({ backendId: 'local', baseUrl: 'http://127.0.0.1:8188/comfy', mode: 'websocket' });
      expect(sockets).toHaveLength(1);
      expect(sockets[0].url).toMatch(/^ws:\/\/127\.0\.0\.1:8188\/comfy\/ws\?clientId=studio-/);
      expect(first.running_prompt_id).toBe('prompt-agent');
      expect(first.running_graph?.['40'].class_type).toBe('KSampler');
      expect(first.queue_pending_count).toBe(1);

      sockets[0].emitOpen();
      sockets[0].emitJson({ type: 'execution_start', data: { prompt_id: 'prompt-agent' } });
      sockets[0].emitJson({ type: 'executing', data: { node: '40', prompt_id: 'prompt-agent' } });
      sockets[0].emitJson({ type: 'progress', data: { value: 3, max: 8, node: '40' } });

      const active = await monitor.poll({ backendId: 'local', baseUrl: 'http://127.0.0.1:8188/comfy', mode: 'websocket' });
      expect(active.connected).toBe(true);
      expect(active.executing_node_id).toBe('40');
      expect(active.progress).toEqual({ value: 3, max: 8, node_id: '40' });

      sockets[0].emitJson({ type: 'execution_error', data: { prompt_id: 'prompt-agent', node_id: '40', exception_message: 'OOM' } });
      const failed = await monitor.poll({ backendId: 'local', baseUrl: 'http://127.0.0.1:8188/comfy', mode: 'websocket' });
      expect(failed.error).toMatchObject({ node_id: '40', message: 'OOM' });
    } finally {
      monitor.dispose();
      expect(sockets[0].closed).toBe(true);
    }
  });

  it('supports queue_polling fallback and upgrades to node-level /_studio_live stream when available', async () => {
    const wsFactory = vi.fn(() => { throw new Error('Should not open WebSocket'); });
    let liveAvailable = false;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/_studio_live') {
        if (!liveAvailable) return new Response('{}', { status: 404 });
        return new Response(JSON.stringify({
          connected: true,
          running_prompt_id: 'p1',
          executing_node_id: '40',
          progress: { value: 5, max: 8, node_id: '40' },
          cached_nodes: ['2'],
          executed_nodes: ['2', '30'],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        queue_running: [[1, 'p1', sampleGraph]],
        queue_pending: [],
      }), { status: 200 });
    });
    const monitor = new ComfyMonitorManager({ fetchImpl, webSocketFactory: wsFactory, queueCacheMs: 0 });
    try {
      const fallback = await monitor.poll({ backendId: 'colab', baseUrl: 'http://127.0.0.1:9999', mode: 'queue_polling' });
      expect(fallback.connection_mode).toBe('queue_polling');
      expect(fallback.connected).toBe(true);
      expect(fallback.live_stream).toBeUndefined();
      expect(fallback.running_prompt_id).toBe('p1');
      expect(wsFactory).not.toHaveBeenCalled();

      liveAvailable = true;
      const upgraded = await monitor.poll({ backendId: 'colab', baseUrl: 'http://127.0.0.1:9999', mode: 'queue_polling' });
      expect(upgraded.live_stream).toBe(true);
      expect(upgraded.executing_node_id).toBe('40');
      expect(upgraded.progress).toEqual({ value: 5, max: 8, node_id: '40' });
      expect(upgraded.executed_nodes).toEqual(['2', '30']);
    } finally {
      monitor.dispose();
    }
  });
});

describe('colab bridge allowlist', () => {
  it('allows POST /interrupt and GET /_studio_live through the local loopback bridge', async () => {
    const execute = vi.fn(async (_code: string, options?: { stream?: (text: string, name: string) => void }) => {
      options?.stream?.('STUDIO_HTTP [200, "application/json"]\n', 'stdout');
      options?.stream?.('STUDIO_DATA e30=\n', 'stdout');
      options?.stream?.('STUDIO_END 2\n', 'stdout');
      return '';
    });
    const bridge = await createBridge({ execute });
    try {
      const res = await fetch(`${bridge.url}/interrupt`, { method: 'POST' });
      expect(res.status).toBe(200);
      const liveRes = await fetch(`${bridge.url}/_studio_live`, { method: 'GET' });
      expect(liveRes.status).toBe(200);
      expect(execute).toHaveBeenCalledTimes(2);
    } finally {
      bridge.close();
    }
  });
});

describe('Canvas direct run, interrupt and gallery archiving', () => {
  const temp = temporaryDirectory();

  it('rejects manual backends and archives completed runs into output_dir with Gallery-compatible metadata', async () => {
    const outputDir = temp();
    let submittedSeed: number | undefined;
    const sockets: FakeWebSocket[] = [];

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/prompt' && init?.method === 'POST') {
        const payload = JSON.parse(String(init.body)) as { prompt: ComfyGraph };
        submittedSeed = payload.prompt['40'].inputs.seed as number;
        return new Response(JSON.stringify({ prompt_id: 'abc12345' }), { status: 200 });
      }
      if (url.pathname === '/queue' && init?.method === 'POST') {
        return new Response('{}', { status: 200 });
      }
      if (url.pathname === '/queue') {
        return new Response(JSON.stringify({ queue_running: [], queue_pending: [] }), { status: 200 });
      }
      if (url.pathname === '/history/abc12345') {
        return new Response(JSON.stringify({
          abc12345: {
            status: { status_str: 'success' },
            outputs: { '51': { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } },
          },
        }), { status: 200 });
      }
      if (url.pathname === '/view') {
        return new Response(tinyPng, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      if (url.pathname === '/interrupt' && init?.method === 'POST') {
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const server = await createStudioServer({
      dataDir: temp(),
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'canvas-runtime-test', version: '1.0.0' });

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      await client.callTool({ name: 'studio_update_settings', arguments: { settings: { output_dir: outputDir } } });

      // Manual backend cannot run directly.
      const rejected = await client.callTool({
        name: 'studio_canvas_run',
        arguments: { graph: sampleGraph, seedMode: 'as_is' },
      });
      expect(rejected.isError).toBe(true);

      // Switch to an enabled http_comfy backend.
      await client.callTool({
        name: 'studio_save_backend',
        arguments: { backend: { id: 'local_comfy', name: 'Local', type: 'http_comfy', enabled: true, base_url: 'http://127.0.0.1:8188' }, overwrite: true },
      });
      await client.callTool({ name: 'studio_update_settings', arguments: { settings: { active_backend_id: 'local_comfy' } } });

      await client.callTool({ name: 'studio_canvas_poll_status', arguments: { backendId: 'local_comfy' } });
      expect(sockets).toHaveLength(1);

      const runRes = await client.callTool({
        name: 'studio_canvas_run',
        arguments: {
          backendId: 'local_comfy',
          graph: sampleGraph,
          nodeMapping: { prompt_node_id: '30', prompt_field: 'text', width_node_id: '32', height_node_id: '32', seed_node_id: '40', seed_field: 'seed', save_node_id: '51' },
          aspect: '1:1',
          seedMode: 'randomize',
          intentZh: '星空测试',
        },
      });
      expect(runRes.isError).not.toBe(true);
      expect(submittedSeed).toBeTypeOf('number');
      expect(submittedSeed).not.toBe(42);

      // Signal completion through WebSocket and wait for archiving.
      sockets[0].emitJson({ type: 'execution_success', data: { prompt_id: 'abc12345' } });
      let savedPath = '';
      for (let i = 0; i < 30; i++) {
        await sleep(50);
        const poll = await client.callTool({ name: 'studio_canvas_poll_status', arguments: { backendId: 'local_comfy' } });
        const runs = (poll.structuredContent as { recent_runs: { status: string; saved_files: { path: string }[] }[] }).recent_runs;
        if (runs[0]?.status === 'completed' && runs[0].saved_files.length === 1) {
          savedPath = runs[0].saved_files[0].path;
          break;
        }
      }
      expect(savedPath).toMatch(/canvas_.*\.png$/);
      expect(await readFile(savedPath)).toEqual(tinyPng);

      const gallery = await scanGallery(outputDir, {});
      expect(gallery.total).toBe(1);
      const detail = await getGalleryMeta(outputDir, gallery.items[0].path);
      expect(detail.meta).toMatchObject({
        source: 'canvas_direct',
        prompt_id: 'abc12345',
        aspect: '1:1',
        base_width: 512,
        base_height: 512,
        output_width: 1,
        output_height: 1,
        seed: submittedSeed,
        full_prompt: 'starry sky',
        intent_zh: '星空测试',
      });

      const interrupted = await client.callTool({ name: 'studio_canvas_interrupt', arguments: { backendId: 'local_comfy' } });
      expect(interrupted.isError).not.toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('targets pending deletion / clearPending without sending /interrupt and keeps >10 active runs alive', async () => {
    const outputDir = temp();
    let seq = 0;
    const interruptCalls: string[] = [];
    const queuePosts: unknown[] = [];
    const sockets: FakeWebSocket[] = [];
    const pendingSet = new Set<string>(['pend-1']);

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/prompt' && init?.method === 'POST') {
        seq++;
        return new Response(JSON.stringify({ prompt_id: `job-${seq}` }), { status: 200 });
      }
      if (url.pathname === '/queue' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { delete?: string[]; clear?: boolean };
        queuePosts.push(body);
        if (body.delete) body.delete.forEach((id) => pendingSet.delete(id));
        if (body.clear) pendingSet.clear();
        return new Response('{}', { status: 200 });
      }
      if (url.pathname === '/queue') {
        return new Response(JSON.stringify({
          queue_running: [[1, 'running-other', sampleGraph]],
          queue_pending: [...pendingSet].map((id, idx) => [idx + 2, id, sampleGraph]),
        }), { status: 200 });
      }
      if (url.pathname === '/interrupt' && init?.method === 'POST') {
        interruptCalls.push(String(init.body ?? ''));
        return new Response('{}', { status: 200 });
      }
      if (url.pathname === '/history/job-1') {
        return new Response(JSON.stringify({
          'job-1': {
            status: { status_str: 'success' },
            outputs: {
              '51': {
                images: [
                  { filename: 'preview.png', subfolder: '', type: 'temp' },
                  { filename: '../escape.png', subfolder: '', type: 'output' },
                  { filename: 'real.png', subfolder: 'sub/ok', type: 'output' },
                ],
              },
            },
          },
        }), { status: 200 });
      }
      if (url.pathname === '/view') {
        return new Response(tinyPng, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('{}', { status: 404 });
    });

    const server = await createStudioServer({
      dataDir: temp(),
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'canvas-regression-test', version: '1.0.0' });

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      await client.callTool({ name: 'studio_update_settings', arguments: { settings: { output_dir: outputDir } } });
      await client.callTool({
        name: 'studio_save_backend',
        arguments: { backend: { id: 'local_comfy', name: 'Local', type: 'http_comfy', enabled: true, base_url: 'http://127.0.0.1:8188' }, overwrite: true },
      });
      await client.callTool({ name: 'studio_update_settings', arguments: { settings: { active_backend_id: 'local_comfy' } } });
      await client.callTool({ name: 'studio_canvas_poll_status', arguments: { backendId: 'local_comfy' } });

      // P1-02: deleting a pending prompt or clearing queue never calls POST /interrupt
      const delRes = await client.callTool({ name: 'studio_canvas_interrupt', arguments: { backendId: 'local_comfy', promptId: 'pend-1' } });
      expect(delRes.structuredContent).toMatchObject({ ok: true, deleted_pending: true, interrupted_running: false });
      const finishedRes = await client.callTool({ name: 'studio_canvas_interrupt', arguments: { backendId: 'local_comfy', promptId: 'already-gone' } });
      expect(finishedRes.structuredContent).toMatchObject({ ok: true, already_finished: true, interrupted_running: false });
      const clearRes = await client.callTool({ name: 'studio_canvas_interrupt', arguments: { backendId: 'local_comfy', clearPending: true } });
      expect(clearRes.structuredContent).toMatchObject({ ok: true, cleared_pending: true, interrupted_running: false });
      expect(interruptCalls).toHaveLength(0);
      expect(queuePosts).toEqual([{ delete: ['pend-1'] }, { clear: true }]);

      // P1-06: submit 12 active jobs — job-1 must NOT be evicted and must archive only valid type=output images
      for (let i = 0; i < 12; i++) {
        const res = await client.callTool({ name: 'studio_canvas_run', arguments: { backendId: 'local_comfy', graph: sampleGraph } });
        expect(res.isError).not.toBe(true);
      }
      sockets[0].emitJson({ type: 'execution_success', data: { prompt_id: 'job-1' } });
      let job1Files = 0;
      for (let i = 0; i < 30; i++) {
        await sleep(50);
        const poll = await client.callTool({ name: 'studio_canvas_poll_status', arguments: { backendId: 'local_comfy' } });
        const runs = (poll.structuredContent as { recent_runs: { prompt_id: string; status: string; saved_files: { path: string }[] }[] }).recent_runs;
        const job1 = runs.find((r) => r.prompt_id === 'job-1');
        if (job1?.status === 'completed') {
          job1Files = job1.saved_files.length;
          break;
        }
      }
      expect(job1Files).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('omits oversized live running_graph snapshots without breaking poll_status', async () => {
    const hugeGraph: ComfyGraph = {
      '30': { class_type: 'CLIPTextEncode', inputs: { text: 'a'.repeat(300_000) } },
    };
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      queue_running: [[1, 'big-job', hugeGraph]],
      queue_pending: [],
    }), { status: 200 }));
    const monitor = new ComfyMonitorManager({ fetchImpl, webSocketFactory: () => new FakeWebSocket('ws://x'), queueCacheMs: 0 });
    try {
      const snap = await monitor.poll({ backendId: 'local', baseUrl: 'http://127.0.0.1:8188', mode: 'websocket' });
      expect(snap.running_prompt_id).toBe('big-job');
      expect(snap.running_graph).toBeNull();
      expect(snap.running_graph_omitted).toBe(true);
    } finally {
      monitor.dispose();
    }
  });

  it('reconciles clearPending against remote queue so already-running jobs keep archiving, and keeps interrupts idempotent during /view download', async () => {
    const outputDir = temp();
    const sockets: FakeWebSocket[] = [];
    let submitSeq = 0;
    let releaseView!: () => void;
    let viewStartedResolve!: () => void;
    const viewStarted = new Promise<void>((resolve) => { viewStartedResolve = resolve; });
    let pendingList: string[] = [];
    let runningList: string[] = [];

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/prompt' && init?.method === 'POST') {
        submitSeq++;
        return new Response(JSON.stringify({ prompt_id: `r-${submitSeq}` }), { status: 200 });
      }
      if (url.pathname === '/queue' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { clear?: boolean };
        if (body.clear) pendingList = [];
        return new Response('{}', { status: 200 });
      }
      if (url.pathname === '/queue') {
        return new Response(JSON.stringify({
          queue_running: runningList.map((id, i) => [i + 1, id, sampleGraph]),
          queue_pending: pendingList.map((id, i) => [i + 10, id, sampleGraph]),
        }), { status: 200 });
      }
      if (url.pathname === '/interrupt' && init?.method === 'POST') {
        return new Response('{}', { status: 200 });
      }
      if (url.pathname === '/history/r-1') {
        return new Response(JSON.stringify({
          'r-1': { status: { status_str: 'success' }, outputs: { '51': { images: [{ filename: 'out.webp', subfolder: '', type: 'output' }] } } },
        }), { status: 200 });
      }
      if (url.pathname === '/history/r-2') {
        return new Response(JSON.stringify({
          'r-2': { status: { status_str: 'success' }, outputs: { '51': { images: [{ filename: 'slow.png', subfolder: '', type: 'output' }] } } },
        }), { status: 200 });
      }
      if (url.pathname === '/view' && url.searchParams.get('filename') === 'out.webp') {
        return new Response(Buffer.from('RIFF0000WEBPVP8 '), { status: 200, headers: { 'Content-Type': 'image/webp' } });
      }
      if (url.pathname === '/view' && url.searchParams.get('filename') === 'slow.png') {
        viewStartedResolve();
        await new Promise<void>((resolve) => {
          releaseView = resolve;
          init?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        return new Response(tinyPng, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('{}', { status: 404 });
    });

    const server = await createStudioServer({
      dataDir: temp(),
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'canvas-round2-test', version: '1.0.0' });

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      await client.callTool({ name: 'studio_update_settings', arguments: { settings: { output_dir: outputDir } } });
      await client.callTool({
        name: 'studio_save_backend',
        arguments: { backend: { id: 'local_comfy', name: 'Local', type: 'http_comfy', enabled: true, base_url: 'http://127.0.0.1:8188' }, overwrite: true },
      });
      await client.callTool({ name: 'studio_update_settings', arguments: { settings: { active_backend_id: 'local_comfy' } } });
      await client.callTool({ name: 'studio_canvas_poll_status', arguments: { backendId: 'local_comfy' } });

      // P1-A: r-1 is locally 'queued' but already running remotely -> clearPending must NOT terminate r-1
      await client.callTool({ name: 'studio_canvas_run', arguments: { backendId: 'local_comfy', graph: sampleGraph } });
      runningList = ['r-1'];
      pendingList = [];
      await client.callTool({ name: 'studio_canvas_interrupt', arguments: { backendId: 'local_comfy', clearPending: true } });
      sockets[0].emitJson({ type: 'execution_success', data: { prompt_id: 'r-1' } });
      let r1Meta: Record<string, unknown> | null = null;
      for (let i = 0; i < 30; i++) {
        await sleep(50);
        const poll = await client.callTool({ name: 'studio_canvas_poll_status', arguments: { backendId: 'local_comfy' } });
        const runs = (poll.structuredContent as { recent_runs: { prompt_id: string; status: string; saved_files: { meta_path: string }[] }[] }).recent_runs;
        const r1 = runs.find((r) => r.prompt_id === 'r-1');
        if (r1?.status === 'completed' && r1.saved_files.length === 1) {
          r1Meta = JSON.parse(await readFile(r1.saved_files[0].meta_path, 'utf8')) as Record<string, unknown>;
          break;
        }
      }
      expect(r1Meta).not.toBeNull();
      // P2-E: non-PNG WebP omits fabricated output_width/output_height while keeping base_width/base_height
      expect(r1Meta).toMatchObject({ base_width: 512, base_height: 512 });
      expect(r1Meta?.output_width).toBeUndefined();
      expect(r1Meta?.output_height).toBeUndefined();

      // P2-G: interrupt r-2 mid-/view download -> single interrupted terminal record, no completed overwrite
      await client.callTool({ name: 'studio_canvas_run', arguments: { backendId: 'local_comfy', graph: sampleGraph } });
      runningList = ['r-2'];
      sockets[0].emitJson({ type: 'execution_success', data: { prompt_id: 'r-2' } });
      await viewStarted;
      await client.callTool({ name: 'studio_canvas_interrupt', arguments: { backendId: 'local_comfy', promptId: 'r-2' } });
      releaseView?.();
      await sleep(100);
      const finalPoll = await client.callTool({ name: 'studio_canvas_poll_status', arguments: { backendId: 'local_comfy' } });
      const r2Records = (finalPoll.structuredContent as { recent_runs: { prompt_id: string; status: string; saved_files: unknown[] }[] }).recent_runs
        .filter((r) => r.prompt_id === 'r-2');
      expect(r2Records).toHaveLength(1);
      expect(r2Records[0].status).toBe('interrupted');
      expect(r2Records[0].saved_files).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('live latent preview parsing and propagation', () => {
  it('parses event type 1 and type 4 frames, rejects non-image and oversized payloads', () => {
    const t1Jpeg = parseComfyBinaryPreview(makePreviewFrame(1, tinyJpeg));
    expect(t1Jpeg?.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);

    const t1Png = parseComfyBinaryPreview(makePreviewFrame(1, tinyPng));
    expect(t1Png?.dataUrl.startsWith('data:image/png;base64,')).toBe(true);

    const t4 = parseComfyBinaryPreview(makePreviewFrame(4, tinyJpeg, { display_node_id: '40', prompt_id: 'p-4' }));
    expect(t4).toMatchObject({ nodeId: '40', promptId: 'p-4' });
    expect(t4?.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);

    expect(parseComfyBinaryPreview(makePreviewFrame(1, new Uint8Array([1, 2, 3, 4, 5])))).toBeNull();

    const oversized = new Uint8Array(200 * 1024 + 1);
    oversized.set([0xff, 0xd8, 0xff]);
    expect(parseComfyBinaryPreview(makePreviewFrame(1, oversized))).toBeNull();
  });

  it('captures WS binary preview during execution and clears it on completion', async () => {
    const sockets: FakeWebSocket[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      queue_running: [[1, 'p-live', sampleGraph]],
      queue_pending: [],
    }), { status: 200 }));
    const monitor = new ComfyMonitorManager({
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      queueCacheMs: 0,
    });
    try {
      await monitor.poll({ backendId: 'local', baseUrl: 'http://127.0.0.1:8188', mode: 'websocket' });
      sockets[0].emitOpen();
      sockets[0].emitJson({ type: 'executing', data: { node: '40', prompt_id: 'p-live' } });
      sockets[0].emitBinary(makePreviewFrame(1, tinyJpeg));

      const running = await monitor.poll({ backendId: 'local', baseUrl: 'http://127.0.0.1:8188', mode: 'websocket' });
      expect(running.preview?.node_id).toBe('40');
      expect(running.preview?.data_url.startsWith('data:image/jpeg;base64,')).toBe(true);

      sockets[0].emitJson({ type: 'execution_success', data: { prompt_id: 'p-live' } });
      const done = await monitor.poll({ backendId: 'local', baseUrl: 'http://127.0.0.1:8188', mode: 'websocket' });
      expect(done.preview).toBeUndefined();
    } finally {
      monitor.dispose();
    }
  });

  it('ingests valid /_studio_live preview on ws_tunnel only while executing', async () => {
    let executingNode: string | null = '40';
    const dataUrl = `data:image/jpeg;base64,${Buffer.from(tinyJpeg).toString('base64')}`;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/_studio_live') {
        return new Response(JSON.stringify({
          connected: true,
          running_prompt_id: 'p-tun',
          executing_node_id: executingNode,
          progress: executingNode ? { value: 2, max: 8, node_id: '40' } : null,
          preview: { data_url: dataUrl, node_id: '40', prompt_id: 'p-tun', updated_at: '2026-12-30T00:00:00Z' },
          cached_nodes: [],
          executed_nodes: [],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        queue_running: executingNode ? [[1, 'p-tun', sampleGraph]] : [],
        queue_pending: [],
      }), { status: 200 });
    });
    const monitor = new ComfyMonitorManager({ fetchImpl, queueCacheMs: 0 });
    try {
      const active = await monitor.poll({ backendId: 'colab', baseUrl: 'http://127.0.0.1:9999', mode: 'queue_polling' });
      expect(active.preview?.data_url).toBe(dataUrl);
      expect(active.preview?.node_id).toBe('40');

      executingNode = null;
      const idle = await monitor.poll({ backendId: 'colab', baseUrl: 'http://127.0.0.1:9999', mode: 'queue_polling' });
      expect(idle.preview).toBeUndefined();
    } finally {
      monitor.dispose();
    }
  });

  it('keeps clientId consistent, blocks tunnel prompt resurrection, ignores delayed queue and mismatched/fake previews', async () => {
    const events: { type: string; promptId: string }[] = [];
    const sockets: FakeWebSocket[] = [];
    let releaseQueue!: () => void;
    let queueCalls = 0;
    let queueActive = true;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/queue') {
        queueCalls++;
        if (queueCalls === 1) {
          await new Promise<void>((resolve) => { releaseQueue = resolve; });
          return new Response(JSON.stringify({ queue_running: [[1, 'p-old', sampleGraph]], queue_pending: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({
          queue_running: queueActive ? [[1, 'p-new', sampleGraph]] : [],
          queue_pending: [],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const monitor = new ComfyMonitorManager({
      fetchImpl,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      queueCacheMs: 0,
    });
    monitor.onPromptEvent((ev) => events.push({ type: ev.type, promptId: ev.promptId }));

    try {
      const preClientId = monitor.getClientId('local');
      const pollPromise = monitor.poll({ backendId: 'local', baseUrl: 'http://127.0.0.1:8188', mode: 'websocket' });
      expect(sockets[0].url).toContain(`clientId=${preClientId}`);
      sockets[0].emitOpen();
      sockets[0].emitJson({ type: 'execution_start', data: { prompt_id: 'p-new' } });
      sockets[0].emitJson({ type: 'executing', data: { node: '40', prompt_id: 'p-new' } });
      // Mismatched Type 4 preview for p-old must be rejected during p-new
      sockets[0].emitBinary(makePreviewFrame(4, tinyJpeg, { display_node_id: '40', prompt_id: 'p-old' }));
      // Delayed /queue response carrying p-old must NOT overwrite p-new
      releaseQueue();
      const active = await pollPromise;
      expect(active.running_prompt_id).toBe('p-new');
      expect(active.preview).toBeUndefined();

      // Interruption clears executing node & preview
      sockets[0].emitBinary(makePreviewFrame(1, tinyJpeg));
      expect((await monitor.poll({ backendId: 'local', baseUrl: 'http://127.0.0.1:8188', mode: 'websocket' })).preview).toBeDefined();
      queueActive = false;
      sockets[0].emitJson({ type: 'execution_interrupted', data: { prompt_id: 'p-new' } });
      // Late Type 1 frame while idle must be ignored
      sockets[0].emitBinary(makePreviewFrame(1, tinyJpeg));
      const interrupted = await monitor.poll({ backendId: 'local', baseUrl: 'http://127.0.0.1:8188', mode: 'websocket' });
      expect(interrupted.running_prompt_id).toBeNull();
      expect(interrupted.preview).toBeUndefined();
      expect(events.filter((e) => e.promptId === 'p-new' && e.type === 'done')).toHaveLength(1);
    } finally {
      monitor.dispose();
    }

    // Tunnel: active matching queue prompt + executing node genuinely exercises MIME rejection
    let seenClientId = '';
    let tunnelPhase: 'spoofed' | 'done' | 'stale_a' | 'error_upgrade' = 'spoofed';
    const tunnelEvents: { type: string; promptId: string }[] = [];
    const badMimeUrl = `data:image/jpeg;base64,${Buffer.from('not-a-jpeg-image').toString('base64')}`;
    const tunnelFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/_studio_live') {
        seenClientId = url.searchParams.get('clientId') ?? '';
        if (tunnelPhase === 'spoofed') {
          return new Response(JSON.stringify({
            connected: true,
            updated_at: 100,
            running_prompt_id: 'p-live-bad',
            executing_node_id: '40',
            preview: { data_url: badMimeUrl, node_id: '40', prompt_id: 'p-live-bad' },
            cached_nodes: [],
            executed_nodes: [],
          }), { status: 200 });
        }
        if (tunnelPhase === 'done') {
          return new Response(JSON.stringify({
            connected: true,
            updated_at: 110,
            running_prompt_id: 'p-done',
            executing_node_id: null,
            preview: null,
            cached_nodes: [],
            executed_nodes: ['40'],
          }), { status: 200 });
        }
        if (tunnelPhase === 'stale_a') {
          return new Response(JSON.stringify({
            connected: true,
            updated_at: 120,
            running_prompt_id: 'p-a',
            executing_node_id: '40',
            preview: null,
            cached_nodes: [],
            executed_nodes: [],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          connected: true,
          updated_at: 130,
          running_prompt_id: null,
          executing_node_id: null,
          error: { prompt_id: 'p-err', node_id: '40', message: 'CUDA OOM' },
          cached_nodes: [],
          executed_nodes: [],
        }), { status: 200 });
      }
      if (tunnelPhase === 'spoofed') {
        return new Response(JSON.stringify({ queue_running: [[1, 'p-live-bad', sampleGraph]], queue_pending: [] }), { status: 200 });
      }
      if (tunnelPhase === 'stale_a') {
        return new Response(JSON.stringify({ queue_running: [[1, 'p-b', sampleGraph]], queue_pending: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ queue_running: [], queue_pending: [] }), { status: 200 });
    });
    const tMonitor = new ComfyMonitorManager({ fetchImpl: tunnelFetch, queueCacheMs: 0 });
    tMonitor.onPromptEvent((ev) => tunnelEvents.push({ type: ev.type, promptId: ev.promptId }));
    try {
      const cid = tMonitor.getClientId('colab');
      const spoofedSnap = await tMonitor.poll({ backendId: 'colab', baseUrl: 'http://127.0.0.1:9999', mode: 'queue_polling' });
      expect(seenClientId).toBe(cid);
      expect(spoofedSnap.running_prompt_id).toBe('p-live-bad');
      expect(spoofedSnap.executing_node_id).toBe('40');
      expect(spoofedSnap.preview).toBeUndefined();

      tunnelPhase = 'done';
      const doneSnap = await tMonitor.poll({ backendId: 'colab', baseUrl: 'http://127.0.0.1:9999', mode: 'queue_polling' });
      expect(doneSnap.running_prompt_id).toBeNull();
      expect(doneSnap.preview).toBeUndefined();

      // R2-P1-04: Queue B + stale watcher A keeps B's prompt and graph
      tunnelPhase = 'stale_a';
      const bSnap = await tMonitor.poll({ backendId: 'colab', baseUrl: 'http://127.0.0.1:9999', mode: 'queue_polling' });
      expect(bSnap.running_prompt_id).toBe('p-b');
      expect(bSnap.running_graph).not.toBeNull();

      // R2-P1-03: Empty queue infers done for p-b, then watcher error upgrades to error event
      const errMonitor = new ComfyMonitorManager({
        fetchImpl: vi.fn<typeof fetch>(async (input) => {
          const url = new URL(String(input));
          if (url.pathname === '/_studio_live') {
            return new Response(JSON.stringify({
              connected: true,
              updated_at: errPhase === 'run' ? 10 : 20,
              running_prompt_id: errPhase === 'run' ? 'p-err' : null,
              executing_node_id: errPhase === 'run' ? '40' : null,
              error: errPhase === 'err' ? { prompt_id: 'p-err', node_id: '40', message: 'CUDA OOM' } : null,
              cached_nodes: [],
              executed_nodes: [],
            }), { status: 200 });
          }
          return new Response(JSON.stringify({
            queue_running: errPhase === 'run' ? [[1, 'p-err', sampleGraph]] : [],
            queue_pending: [],
          }), { status: 200 });
        }),
        queueCacheMs: 0,
      });
      const errEvents: { type: string; promptId: string }[] = [];
      let errPhase: 'run' | 'err' = 'run';
      errMonitor.onPromptEvent((ev) => errEvents.push({ type: ev.type, promptId: ev.promptId }));
      try {
        await errMonitor.poll({ backendId: 'c2', baseUrl: 'http://127.0.0.1:9999', mode: 'queue_polling' });
        errPhase = 'err';
        const errSnap = await errMonitor.poll({ backendId: 'c2', baseUrl: 'http://127.0.0.1:9999', mode: 'queue_polling' });
        expect(errSnap.error?.message).toBe('CUDA OOM');
        expect(errEvents.some((e) => e.promptId === 'p-err' && e.type === 'error')).toBe(true);
      } finally {
        errMonitor.dispose();
      }
    } finally {
      tMonitor.dispose();
    }

    // R2-P1-05 & R2-P2-02: Late WS completion of A does not clear B; mismatched node preview rejected; reverse Blob order keeps newest
    const ws2: FakeWebSocket[] = [];
    const wsMon = new ComfyMonitorManager({
      fetchImpl: vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ queue_running: [[1, 'p-b', sampleGraph]], queue_pending: [] }), { status: 200 })),
      webSocketFactory: (url) => { const s = new FakeWebSocket(url); ws2.push(s); return s; },
      queueCacheMs: 60_000,
    });
    try {
      await wsMon.poll({ backendId: 'w2', baseUrl: 'http://127.0.0.1:8188', mode: 'websocket' });
      ws2[0].emitOpen();
      ws2[0].emitJson({ type: 'execution_start', data: { prompt_id: 'p-b' } });
      ws2[0].emitJson({ type: 'executing', data: { node: '40', prompt_id: 'p-b' } });
      // Late completion for p-a must NOT clear p-b
      ws2[0].emitJson({ type: 'execution_success', data: { prompt_id: 'p-a' } });
      // Mismatched node_id preview must be rejected
      ws2[0].emitBinary(makePreviewFrame(4, tinyJpeg, { display_node_id: '30', prompt_id: 'p-b' }));
      const afterLate = await wsMon.poll({ backendId: 'w2', baseUrl: 'http://127.0.0.1:8188', mode: 'websocket' });
      expect(afterLate.running_prompt_id).toBe('p-b');
      expect(afterLate.executing_node_id).toBe('40');
      expect(afterLate.preview).toBeUndefined();

      // Reverse-order async Blob frames keep newest frame
      let resolveOld!: (buf: ArrayBuffer) => void;
      const oldFrame = makePreviewFrame(1, tinyJpeg);
      const newFrame = makePreviewFrame(1, tinyPng);
      const oldBuf = new Uint8Array(oldFrame).buffer;
      const newBuf = new Uint8Array(newFrame).buffer;
      const fakeOldBlob = new Blob([oldBuf]);
      Object.defineProperty(fakeOldBlob, 'arrayBuffer', {
        value: () => new Promise<ArrayBuffer>((resolve) => { resolveOld = resolve; }),
      });
      const fakeNewBlob = new Blob([newBuf]);
      ws2[0].onmessage?.({ data: fakeOldBlob });
      ws2[0].onmessage?.({ data: fakeNewBlob });
      await sleep(20);
      resolveOld(oldBuf);
      await sleep(20);
      const blobSnap = await wsMon.poll({ backendId: 'w2', baseUrl: 'http://127.0.0.1:8188', mode: 'websocket' });
      expect(blobSnap.preview?.data_url.startsWith('data:image/png;base64,')).toBe(true);
    } finally {
      wsMon.dispose();
    }

    // Bridge: passes validated clientId to watcher script and rejects invalid clientId
    const execute = vi.fn(async (_code: string, options?: { stream?: (text: string, name: string) => void }) => {
      options?.stream?.('STUDIO_HTTP [200, "application/json"]\n', 'stdout');
      options?.stream?.('STUDIO_DATA e30=\n', 'stdout');
      options?.stream?.('STUDIO_END 2\n', 'stdout');
      return '';
    });
    const bridge = await createBridge({ execute });
    try {
      const ok = await fetch(`${bridge.url}/_studio_live?clientId=studio-1234abcd`);
      expect(ok.status).toBe(200);
      expect(String(execute.mock.calls[0]?.[0])).toContain('"studio-1234abcd"');
      const bad = await fetch(`${bridge.url}/_studio_live?clientId=bad;id`);
      expect(bad.status).toBe(403);
    } finally {
      bridge.close();
    }
  });
});
