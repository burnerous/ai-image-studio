import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStudioServer, scopeColabInventory } from '../src/server.js';
import { probeHttpBackend } from '../src/probe.js';
import { StudioStore } from '../src/registry.js';
import { backendSchema } from '../src/schema.js';
import { comfyGraph, temporaryDirectory } from './fixtures.js';

const uri = 'ui://ai-image-studio/app.html';
const appOnly = [
  'studio_colab_state', 'studio_colab_save_rclone_config', 'studio_colab_begin_login',
  'studio_colab_complete_login', 'studio_colab_select_account', 'studio_colab_remove_account', 'studio_colab_start',
  'studio_colab_adopt', 'studio_colab_continue_drive', 'studio_colab_restart_comfy', 'studio_colab_switch_transport', 'studio_colab_stop',
  'studio_bootstrap', 'studio_list_characters', 'studio_get_thumbnail', 'studio_save_style', 'studio_delete_style',
  'studio_save_workflow', 'studio_delete_workflow', 'studio_inspect_comfy_api', 'studio_import_comfy_api',
  'studio_save_engine', 'studio_delete_engine', 'studio_save_backend', 'studio_delete_backend',
  'studio_list_gallery', 'studio_get_gallery_meta', 'studio_update_settings', 'studio_probe_backend', 'studio_preflight_backend',
  'studio_list_preset_packs', 'studio_install_preset_pack', 'studio_ensure_output_dir',
  'studio_canvas_get_layout', 'studio_canvas_save_layout', 'studio_canvas_expand_template',
  'studio_canvas_clone_template', 'studio_canvas_node_defs', 'studio_canvas_search_nodes', 'studio_canvas_poll_status',
  'studio_canvas_run', 'studio_canvas_interrupt',
];

describe('backend launch URL', () => {
  it('preserves optional HTTP(S) launch URLs and accepts a cleared field', () => {
    const manual = { id: 'manual', name: 'Manual', type: 'manual' };
    expect(backendSchema.parse(manual)).not.toHaveProperty('launch_url');
    for (const launch_url of ['', 'https://example.test/launch', 'http://localhost:8188']) {
      expect(backendSchema.parse({ ...manual, launch_url })).toHaveProperty('launch_url', launch_url);
    }
  });

  it('rejects malformed, oversized and non-HTTP launch URLs', () => {
    for (const launch_url of ['javascript:alert(1)', 'file:///test', 'data:text/plain,test',
      'ftp://example.test', 'https:example.test', 'https://', `https://example.test/${'a'.repeat(1024)}`]) {
      expect(backendSchema.safeParse({ id: 'manual', name: 'Manual', type: 'manual', launch_url }).success, launch_url).toBe(false);
    }
  });

  it.each(['http://user:pass@example.test', 'https://user@example.test', 'https://:pass@example.test', 'http:example.test'])
    ('rejects unsafe launch and base URLs (%s)', (url) => {
      for (const type of ['http_comfy', 'cloud_api']) {
        const backend = { id: 'test', name: 'Test', type, base_url: 'https://example.test' };
        expect(backendSchema.safeParse({ ...backend, launch_url: url }).success).toBe(false);
        expect(backendSchema.safeParse({ ...backend, base_url: url }).success).toBe(false);
      }
    });
});

describe('AI Image Studio over MCP', () => {
  const temp = temporaryDirectory();
  let server: Awaited<ReturnType<typeof createStudioServer>>;
  let client: Client;
  const fetchImpl = vi.fn<typeof fetch>();

  beforeEach(async () => {
    const store = new StudioStore(temp());
    await store.initialize();
    await store.updateRegistry(({ settings }) => {
      settings.output_dir = temp();
      settings.local_loras_dir = temp();
      settings.k2_plugin_dir = temp();
    });
    fetchImpl.mockReset().mockRejectedValue(new Error('Unexpected test request'));
    await startServer();
  });

  async function startServer() {
    server = await createStudioServer({
      dataDir: temp(), serverDir: join(temp(), 'dist'), assetsDir: join(temp(), 'assets'),
      appHtmlPath: join(temp(), 'dev.html'), fetchImpl,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'studio-test', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  }

  afterEach(async () => {
    await client?.close();
    await server?.close();
  });

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(result.content).toMatchObject([{ type: 'text' }]);
    expect(result.structuredContent).toBeDefined();
    return { ...result, structuredContent: result.structuredContent as Record<string, unknown> };
  }

  it.each([
    ['style', 'styles', {
      id: 'parallel-style', name: 'first', engine_id: 'universal_comfy', workflow_id: 'starter_t2i',
      default_aspect: '4:5', enable_trigger: false, tags: [], prompt_guide: '',
    }],
    ['workflow', 'workflows', {
      id: 'parallel-workflow', name: 'first', engine_id: 'universal_comfy', mode: 'template', preset_key: 'raw',
    }],
    ['engine', 'engines', {
      id: 'parallel-engine', name: 'first', family: 'test', core_models: {}, aspect_resolutions: {},
    }],
    ['backend', 'backends', {
      id: 'parallel-backend', name: 'first', type: 'manual', enabled: true,
    }],
  ] as const)('rejects concurrent create-only saves for %s and keeps default updates compatible', async (kind, group, record) => {
    const name = 'studio_save_' + kind;
    const attempts = [record, { ...record, name: 'second' }];
    const results = await Promise.all(attempts.map((entry) =>
      client.callTool({ name, arguments: { [kind]: entry, overwrite: false } })));
    const winner = results.findIndex((result) => !result.isError);
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(results[1 - winner]).toMatchObject({
      isError: true, structuredContent: { error: { code: 'record_conflict', message: expect.stringContaining(record.id) } },
    });
    expect((await call('studio_bootstrap')).structuredContent).toMatchObject({
      registry: { [group]: expect.arrayContaining([expect.objectContaining({ id: record.id, name: attempts[winner].name })]) },
    });
    await call(name, { [kind]: { ...record, name: 'updated' } });
    expect((await call('studio_bootstrap')).structuredContent).toMatchObject({
      registry: { [group]: expect.arrayContaining([expect.objectContaining({ id: record.id, name: 'updated' })]) },
    });
  });

  it('exposes the exact tools and entrypoint visibility and serves the UI resource', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual([
      ...appOnly, 'open_studio', 'get_studio_config', 'studio_get_workflow', 'update_remote_inventory', 'update_backend_status',
    ].sort());
    expect(tools.find(({ name }) => name === 'open_studio')).toMatchObject({
      _meta: { ui: { resourceUri: uri }, 'com.google.antigravity/ui': { entrypoints: [
        { type: 'aux_pane', title: 'AI Image Studio' }, { type: 'global', title: 'AI Image Studio' },
      ] } },
    });
    for (const name of appOnly) {
      expect(tools.find((tool) => tool.name === name)?._meta).toEqual({ ui: { visibility: ['app'] } });
    }
    for (const name of ['get_studio_config', 'studio_get_workflow', 'update_remote_inventory', 'update_backend_status']) {
      expect(tools.find((tool) => tool.name === name)?._meta?.ui).toBeUndefined();
    }
    expect((await client.listResources()).resources).toMatchObject([{ uri, mimeType: 'text/html;profile=mcp-app', _meta: { ui: { prefersBorder: false } } }]);
    expect((await client.readResource({ uri })).contents).toMatchObject([{
      uri, mimeType: 'text/html;profile=mcp-app', text: expect.stringContaining('<!doctype html>'), _meta: { ui: { prefersBorder: false } },
    }]);
    await mkdir(join(temp(), 'ui'));
    await writeFile(join(temp(), 'ui', 'app.html'), '<!doctype html><title>Bundled UI</title>', 'utf8');
    expect((await client.readResource({ uri }, { cacheMode: 'bypass' })).contents[0]).toMatchObject({ text: '<!doctype html><title>Bundled UI</title>' });
    await writeFile(join(temp(), 'dev.html'), '<!doctype html><title>开发</title>', 'utf8');
    expect((await client.readResource({ uri }, { cacheMode: 'bypass' })).contents[0]).toMatchObject({ text: '<!doctype html><title>开发</title>' });
  });

  async function readStatuses() {
    return JSON.parse(await readFile(join(temp(), 'backend_status.json'), 'utf8'));
  }

  async function activateBackend(backend: { id: string; name: string; type: string; base_url?: string; drive_models_root?: string }) {
    await call('studio_save_backend', { backend });
    await call('studio_update_settings', { settings: { active_backend_id: backend.id } });
  }

  it('updates a bounded status snapshot and reads it back in bootstrap and configuration', async () => {
    expect(await readStatuses()).toEqual({});
    expect((await call('studio_bootstrap')).structuredContent).toHaveProperty('backend_status', null);
    const updated = await call('update_backend_status', {
      backendId: 'manual', status: 'running', summary: '  正在运行  ', runtime: '  GPU  ', burn_rate: '  1.00/hr  ',
      updated_at: '2000-01-01T00:00:00.000Z',
    });
    const { backend_id, ...status } = updated.structuredContent!;
    expect(backend_id).toBe('manual');
    expect(status).toEqual({
      status: 'running', summary: '正在运行', runtime: 'GPU', burn_rate: '1.00/hr', source: 'agent',
      updated_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    });
    expect(status.updated_at).not.toBe('2000-01-01T00:00:00.000Z');
    expect(await readStatuses()).toEqual({ manual: status });
    const bootstrap = await call('studio_bootstrap');
    expect(bootstrap.structuredContent).toHaveProperty('backend_status', status);
    expect(Buffer.byteLength(JSON.stringify(bootstrap), 'utf8')).toBeLessThan(100_000);
    const config = await call('get_studio_config');
    expect(config.structuredContent).toHaveProperty('backend_statuses', { manual: status });
    const content = config.content[0];
    if (content.type !== 'text') throw new Error('Expected configuration text');
    expect(JSON.parse(content.text)).toEqual(config.structuredContent);
  });

  it('cleans up deleted backend snapshots under the same lock as concurrent writes', async () => {
    await call('studio_save_backend', { backend: { id: 'temp', name: 'Temp', type: 'manual', launch_url: 'https://example.test/launch' } });
    await call('update_backend_status', { backendId: 'temp', status: 'stopped', summary: '已停止', source: 'user' });
    const updateActive = await call('update_backend_status', { backendId: 'manual', status: 'ready', summary: '已就绪' });
    const [deleted] = await Promise.all([
      call('studio_delete_backend', { id: 'temp' }),
      client.callTool({ name: 'update_backend_status', arguments: { backendId: 'temp', status: 'error', summary: '探测失败' } }),
    ]);
    expect(deleted.structuredContent).toEqual({ id: 'temp', deleted: true });
    const { backend_id, ...remaining } = updateActive.structuredContent!;
    expect(await readStatuses()).toEqual({ [String(backend_id)]: remaining });
    expect(await client.callTool({ name: 'update_backend_status', arguments: {
      backendId: 'temp', status: 'ready', summary: '已就绪',
    } })).toMatchObject({ isError: true, structuredContent: { error: { code: 'unknown_backend' } } });
    expect((await call('get_studio_config')).structuredContent).toHaveProperty('backend_statuses', { manual: remaining });
  });

  it('rejects a status update that would push bootstrap over budget before writing the snapshot', async () => {
    const store = new StudioStore(temp());
    await store.updateRegistry(({ styles, workflows }) => {
      for (const style of styles) style.prompt_guide = 'a'.repeat(15_000);
      styles.push({ ...styles[0], id: 'padding', prompt_guide: '' });
      const starter = workflows[0];
      if (starter.mode !== 'comfy_api') throw new Error('Expected starter API graph');
      starter.raw_api_json['1'].inputs.test_padding = 'x'.repeat(100_000);
    });
    const bytes = Buffer.byteLength(JSON.stringify(await call('studio_bootstrap')), 'utf8');
    await store.updateRegistry(({ styles }) => {
      styles.at(-1)!.prompt_guide = 'b'.repeat(99_990 - bytes);
    });
    const result = await client.callTool({ name: 'update_backend_status', arguments: {
      backendId: 'manual', status: 'running', summary: '正在运行',
    } });
    expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: 'bootstrap_too_large' } } });
    expect(await readStatuses()).toEqual({});
    expect((await call('studio_bootstrap')).structuredContent).toHaveProperty('backend_status', null);
  });

  it.each([
    { status: 'online' }, { summary: '   ' }, { summary: 'a'.repeat(241) },
    { runtime: 'a'.repeat(121) }, { burn_rate: 'a'.repeat(65) }, { source: 'other' },
  ])('rejects invalid status fields %o without overwriting the file', async (invalid) => {
    const result = await client.callTool({ name: 'update_backend_status', arguments: {
      backendId: 'manual', status: 'ready', summary: '已就绪', ...invalid,
    } });
    expect(result.isError).toBe(true);
    expect(await readStatuses()).toEqual({});
  });

  const comfyStats = {
    system: {
      os: 'posix', comfyui_version: '0.3.26', python_version: '3.11.11',
      pytorch_version: '2.6.0+cu124', ram_total: 16_000_000_000, ram_free: 8_000_000_000,
    },
    devices: [{ name: 'cuda:0 NVIDIA L4', type: 'cuda', index: 0, vram_total: 24_000_000_000, vram_free: 20_000_000_000 }],
    secret: 'private response body',
  };
  const validComfyStats = JSON.stringify(comfyStats);
  const comfyBackend = {
    id: 'http-test', name: 'HTTP test', enabled: true, type: 'http_comfy', base_url: 'https://example.test/comfy/',
  } as const;

  function comfyStatsOfSize(bytes: number) {
    const body = JSON.stringify({ ...comfyStats, padding: '显卡' });
    return body.replace('显卡', '显卡' + 'a'.repeat(bytes - Buffer.byteLength(body)));
  }

  it.each([
    ['http_comfy', 200, 'ready', 'http://localhost:8188/comfy/path/system_stats'],
    ['cloud_api', 503, 'error', 'https://example.test/health?configured=1'],
    ['cloud_api', 302, 'error', 'https://example.test/health?configured=1'],
  ] as const)('manually probes %s with HTTP %s and records %s', async (type, http_status, status, target) => {
    const base_url = type === 'http_comfy' ? 'http://localhost:8188/comfy/path' : 'https://example.test/health?configured=1';
    await activateBackend({ id: 'http-test', name: 'HTTP test', type, base_url });
    const body = type === 'http_comfy' && http_status === 200 ? validComfyStats : 'private response body';
    fetchImpl.mockResolvedValueOnce(new Response(body, { status: http_status, headers: { Location: 'https://example.test/redirect' } }));
    const result = (await call('studio_probe_backend')).structuredContent!;
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(new URL(target), expect.objectContaining({
      method: 'GET', redirect: 'manual', signal: expect.any(AbortSignal),
    }));
    expect(result).toEqual({ backend_id: 'http-test', status, http_status, latency_ms: expect.any(Number),
      summary: expect.stringContaining(`HTTP ${http_status}`), updated_at: expect.any(String) });
    expect(result.summary).not.toContain('private response body');
    expect(await readStatuses()).toEqual({ 'http-test': { status, summary: result.summary, updated_at: result.updated_at, source: 'http_probe' } });
    expect((await call('studio_bootstrap')).structuredContent).toHaveProperty('backend_status', (await readStatuses())['http-test']);
  });

  it.each([
    ['https://example.test', 'https://example.test/system_stats'],
    ['https://example.test/', 'https://example.test/system_stats'],
    ['https://example.test/comfy', 'https://example.test/comfy/system_stats'],
    ['https://example.test/comfy/', 'https://example.test/comfy/system_stats'],
    ['https://example.test/comfy/?token=1#frag', 'https://example.test/comfy/system_stats'],
  ] as const)('preserves subpath prefix when probing http_comfy %s -> %s', async (base_url, expectedTarget) => {
    const seen: string[] = [];
    const result = await probeHttpBackend({
      id: 'subpath', name: 'Subpath', enabled: true, type: 'http_comfy', base_url,
    }, async (url) => {
      seen.push(String(url));
      return new Response(validComfyStats, { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    expect(seen).toEqual([expectedTarget]);
    expect(result.status).toBe('ready');
    expect(result.summary).not.toContain('private response body');
  });

  it.each([
    ['HTML login page', '<html><body>login private-secret</body></html>', 'text/html'],
    ['empty body', '', 'application/json'],
    ['malformed JSON', '{broken private-secret', 'application/json'],
    ['unrelated JSON', '{"ok":true,"secret":"private-secret"}', 'application/json'],
    ['empty system_stats', '{"system":{},"devices":[]}', 'application/json'],
    ['invalid devices array', '{"system":{"os":"posix","python_version":"3.11"},"devices":["not-an-object"]}', 'application/json'],
  ] as const)('rejects http_comfy 200 response with %s and keeps body private', async (_label, body, contentType) => {
    await activateBackend({ id: 'http-test', name: 'HTTP test', type: 'http_comfy', base_url: 'https://example.test/comfy/' });
    fetchImpl.mockResolvedValueOnce(new Response(body, { status: 200, headers: { 'Content-Type': contentType } }));
    const result = (await call('studio_probe_backend', { backendId: 'http-test' })).structuredContent!;
    expect(result).toMatchObject({ backend_id: 'http-test', status: 'error', http_status: 200 });
    expect(String(result.summary)).not.toContain('private-secret');
    expect(JSON.stringify(await readStatuses())).not.toContain('private-secret');
  });

  it('times out when the http_comfy body delivers valid JSON but never ends', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Buffer.from(validComfyStats)); },
      pull() { return new Promise<void>(() => {}); },
    });
    const result = await probeHttpBackend(comfyBackend, async () => new Response(stream), 40);
    expect(result).toMatchObject({ status: 'error', summary: '连接超时 (5s)' });
  }, 1000);

  it.each([
    [65_536, 'ready', 'ComfyUI 服务可达'],
    [65_537, 'error', '响应体积超出探测上限'],
  ] as const)('probes a valid multibyte system_stats body of %i bytes as %s', async (bytes, status, summary) => {
    const body = comfyStatsOfSize(bytes);
    expect(Buffer.byteLength(body)).toBe(bytes);
    expect(body.length).toBeLessThan(65_536);
    const result = await probeHttpBackend(comfyBackend, async () => new Response(body));
    expect(result).toMatchObject({ status, http_status: 200, summary: expect.stringContaining(summary) });
    expect(result.summary).not.toContain(comfyStats.secret);
  });

  it('returns an oversized-body error promptly even if stream cancellation never completes', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Buffer.from(comfyStatsOfSize(65_537))); },
      cancel,
    });
    const started = performance.now();
    const result = await probeHttpBackend(comfyBackend, async () => new Response(stream));
    expect(performance.now() - started).toBeLessThan(500);
    expect(result).toMatchObject({ status: 'error', http_status: 200, summary: expect.stringContaining('响应体积超出探测上限') });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  }, 1000);

  it.each([
    ['no devices', { ...comfyStats, devices: [] }],
    ['blank OS', { ...comfyStats, system: { ...comfyStats.system, os: ' ' } }],
    ['blank versions', { ...comfyStats, system: { os: 'posix', comfyui_version: '', python_version: ' ' } }],
    ['blank device name', { ...comfyStats, devices: [{ ...comfyStats.devices[0], name: '' }] }],
    ['blank device type', { ...comfyStats, devices: [...comfyStats.devices, { ...comfyStats.devices[0], type: ' ' }] }],
    ['missing VRAM', { ...comfyStats, devices: [{ ...comfyStats.devices[0], vram_total: undefined }] }],
    ['non-numeric VRAM', { ...comfyStats, devices: [{ ...comfyStats.devices[0], vram_total: '0' }] }],
    ['negative VRAM', { ...comfyStats, devices: [{ ...comfyStats.devices[0], vram_total: -1 }] }],
  ])('rejects system_stats with %s', async (_label, stats) => {
    const result = await probeHttpBackend(comfyBackend, async () => new Response(JSON.stringify(stats)));
    expect(result).toMatchObject({ status: 'error', http_status: 200, summary: 'HTTP 200 · 响应非有效 ComfyUI system_stats' });
  });

  it('rejects system_stats with VRAM that parses as infinity', async () => {
    const body = validComfyStats.replace(/"vram_total":\d+/, '"vram_total":1e309');
    const result = await probeHttpBackend(comfyBackend, async () => new Response(body));
    expect(result).toMatchObject({ status: 'error', http_status: 200, summary: 'HTTP 200 · 响应非有效 ComfyUI system_stats' });
  });

  it.each([
    [new DOMException('private timeout details', 'TimeoutError'), '连接超时 (5s)'],
    [new TypeError('private network details'), '连接失败'],
  ])('records a sanitized error for %s', async (error, summary) => {
    await activateBackend({ id: 'http-test', name: 'HTTP test', type: 'cloud_api', base_url: 'https://example.test/health' });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      fetchImpl.mockRejectedValueOnce(error);
      const result = (await call('studio_probe_backend', { backendId: 'http-test' })).structuredContent!;
      expect(timeout).toHaveBeenCalledWith(5000);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ backend_id: 'http-test', status: 'error', summary, latency_ms: expect.any(Number), updated_at: expect.any(String) });
      expect(await readStatuses()).toEqual({ 'http-test': { status: 'error', summary, updated_at: result.updated_at, source: 'http_probe' } });
    } finally {
      timeout.mockRestore();
    }
  });

  it('rejects disabled, delegated and unconfigured backends before fetching', async () => {
    await expect(probeHttpBackend({ id: 'disabled', name: 'Disabled', type: 'cloud_api', enabled: false, base_url: 'http://example.test' }, fetchImpl))
      .rejects.toMatchObject({ code: 'backend_disabled' });
    expect(await client.callTool({ name: 'studio_probe_backend', arguments: {} }))
      .toMatchObject({ isError: true, structuredContent: { error: { code: 'probe_not_supported' } } });
    await activateBackend({ id: 'unconfigured', name: 'Unconfigured', type: 'cloud_api' });
    expect(await client.callTool({ name: 'studio_probe_backend', arguments: {} }))
      .toMatchObject({ isError: true, structuredContent: { error: { code: 'invalid_base_url' } } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await readStatuses()).toEqual({});
  });

  it('discards a probe result if its endpoint changed while the request was in flight', async () => {
    const backend = { id: 'http-test', name: 'HTTP test', type: 'cloud_api', base_url: 'https://example.test/old' };
    await activateBackend(backend);
    const response = Promise.withResolvers<Response>();
    fetchImpl.mockReturnValueOnce(response.promise);
    const probe = client.callTool({ name: 'studio_probe_backend', arguments: { backendId: backend.id } });
    try {
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
      await call('studio_save_backend', { backend: { ...backend, base_url: 'https://example.test/new' } });
    } finally {
      response.resolve(new Response(null, { status: 200 }));
    }
    expect(await probe).toMatchObject({ isError: true, structuredContent: { error: { code: 'backend_changed' } } });
    expect(await readStatuses()).toEqual({});
  });

  it('rejects a probe for a previously active backend before sending an HTTP request', async () => {
    await activateBackend({ id: 'http-test', name: 'HTTP test', type: 'cloud_api', base_url: 'https://example.test/health' });
    await call('studio_update_settings', { settings: { active_backend_id: 'manual' } });
    const result = await client.callTool({ name: 'studio_probe_backend', arguments: { backendId: 'http-test' } });
    expect(result).toMatchObject({ isError: true, structuredContent: { error: {
      code: 'backend_changed', message: '当前活动后端已切换，请刷新后再试。',
    } } });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not save a probe if another panel switches the active backend in flight', async () => {
    await activateBackend({ id: 'http-test', name: 'HTTP test', type: 'cloud_api', base_url: 'https://example.test/health' });
    const response = Promise.withResolvers<Response>();
    fetchImpl.mockReturnValueOnce(response.promise);
    const probe = client.callTool({ name: 'studio_probe_backend', arguments: {} });
    try {
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
      await call('studio_update_settings', { settings: { active_backend_id: 'manual' } });
    } finally {
      response.resolve(new Response(null, { status: 200 }));
    }
    expect(await probe).toMatchObject({ isError: true, structuredContent: { error: { code: 'backend_changed' } } });
    expect(await readStatuses()).toEqual({});
  });

  it('preserves a newer stopped snapshot when the pending HTTP request reports ready', async () => {
    await activateBackend({ id: 'http-test', name: 'HTTP test', type: 'cloud_api', base_url: 'https://example.test/health' });
    await call('update_backend_status', { backendId: 'http-test', status: 'running', summary: '运行中' });
    const response = Promise.withResolvers<Response>();
    fetchImpl.mockReturnValueOnce(response.promise);
    const probe = call('studio_probe_backend', { backendId: 'http-test' });
    let stopped;
    try {
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
      stopped = await call('update_backend_status', { backendId: 'http-test', status: 'stopped', summary: '已停止', burn_rate: '0.00/hr' });
    } finally {
      response.resolve(new Response(null, { status: 200 }));
    }
    expect((await probe).structuredContent).toMatchObject({ backend_id: 'http-test', stale: true });
    const { backend_id, ...entry } = stopped.structuredContent;
    expect(await readStatuses()).toEqual({ [String(backend_id)]: entry });
    expect((await call('studio_bootstrap')).structuredContent).toHaveProperty('backend_status', entry);
  });

  it.each([
    ['base_url', { type: 'cloud_api', base_url: 'https://example.test/old' }, { type: 'cloud_api', base_url: 'https://example.test/new' }],
    ['type', { type: 'cloud_api', base_url: 'https://example.test/old' }, { type: 'http_comfy', base_url: 'https://example.test/old' }],
    ['drive_models_root', { type: 'colab_drive', drive_models_root: '/old/models' }, { type: 'colab_drive', drive_models_root: '/new/models' }],
  ])('clears an existing snapshot when %s changes', async (_field, before, after) => {
    const identity = { id: 'editable', name: 'Editable' };
    await activateBackend({ ...identity, ...before });
    await call('update_backend_status', { backendId: identity.id, status: 'ready', summary: '已就绪' });
    await call('studio_save_backend', { backend: { ...identity, ...before, name: 'Renamed' } });
    expect((await readStatuses()).editable).toMatchObject({ status: 'ready' });
    await call('studio_save_backend', { backend: { ...identity, ...after } });
    expect(await readStatuses()).toEqual({});
    expect((await call('studio_bootstrap')).structuredContent).toHaveProperty('backend_status', null);
  });

  it('opens with empty arguments and bootstraps the full initial registry without image data', async () => {
    expect((await call('open_studio')).structuredContent).toMatchObject({
      active_backend: { id: 'manual' }, counts: { workflows: 1, styles: 6 },
      health: { output_dir_available: true, local_loras_dir_available: true },
    });
    const result = await call('studio_bootstrap');
    const wire = JSON.stringify(result);
    const bytes = Buffer.byteLength(wire, 'utf8');
    console.info(`studio_bootstrap CallToolResult: ${bytes} bytes`);
    expect(bytes).toBeLessThan(100_000);
    expect(wire).not.toMatch(/data:image|;base64,/i);
    expect(result.structuredContent).toMatchObject({
      registry: { schema_version: 1, styles: expect.arrayContaining([expect.objectContaining({ id: 'style_french_watercolor' })]) },
      active_backend: { id: 'manual' }, inventory: { character_loras: [] },
      counts: { workflows: 1, styles: 6 },
    });
  });

  it('keeps CWD images and characters out of the optional empty paths, and resolves a registered built-in cover', async () => {
    const cwdFixture = await mkdtemp(resolve('studio-auth-test-'));
    try {
      const image = join(cwdFixture, 'private.webp');
      const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#224466' } }).webp().toBuffer();
      await writeFile(image, png);
      await writeFile(join(cwdFixture, 'private-character.safetensors'), '');
      const covers = join(temp(), 'assets', 'covers');
      await mkdir(covers, { recursive: true });
      await writeFile(join(covers, 'french_watercolor.webp'), png);
      await call('studio_update_settings', { settings: { local_loras_dir: '', k2_plugin_dir: '' } });
      expect((await call('open_studio')).structuredContent).toMatchObject({
        health: { local_loras_dir_available: false, k2_plugin_dir_available: false },
      });
      expect((await call('studio_list_characters')).structuredContent).toMatchObject({ items: [], total: 0 });
      const cover = 'builtin://covers/french_watercolor.webp';
      expect((await call('studio_get_thumbnail', { paths: [image, cover] })).structuredContent).toMatchObject({
        items: [{ ok: false, path: image, error: 'path_not_allowed' }, { ok: true, path: cover, dataUrl: expect.stringMatching(/^data:image\/webp;/) }],
      });
    } finally {
      await rm(cwdFixture, { recursive: true, force: true });
    }
  });

  it('imports the built-in preset pack without replacing user records unless requested', async () => {
    const packId = 'krea2_advanced';
    const list = async () => (await call('studio_list_preset_packs')).structuredContent;
    const install = async (overwrite?: boolean) => (await call('studio_install_preset_pack', { packId, overwrite })).structuredContent;
    expect(await list()).toMatchObject({ packs: [{
      id: packId, installed: false, counts: { engines: 1, workflows: 7, styles: 9 },
      required_loras: expect.arrayContaining([expect.objectContaining({
        path: expect.stringMatching(/^Krea\//), workflow_ids: expect.arrayContaining(['krea2_auroral']),
      })]),
    }] });
    const store = new StudioStore(temp());
    const { registry: initial } = await store.initialize();
    await store.updateRegistry((registry) => {
      registry.engines.push({ ...registry.engines[0], id: 'krea2_turbo', family: 'krea2', name: 'User custom engine' });
    });
    const first = await install();
    expect(first).toMatchObject({
      installed: true, conflicts: [], counts: {
        engines: { added: 0, updated: 0, skipped: 1 },
        workflows: { added: 7, updated: 0, skipped: 0 }, styles: { added: 9, updated: 0, skipped: 0 },
      },
    });
    expect(await list()).toMatchObject({ packs: [{ installed: true, required_loras: first.required_loras }] });
    const { registry } = await store.initialize();
    expect(registry.settings).toEqual(initial.settings);
    expect(registry.styles.slice(0, 6)).toEqual(initial.styles);
    expect(registry.engines[1].name).toBe('User custom engine');
    expect(registry.styles.find(({ id }) => id === 'style_auroral')).toMatchObject({ cover_image: null, tags: expect.arrayContaining(['需额外LoRA']) });
    expect(registry.workflows.find(({ id }) => id === 'krea2_raw')).toMatchObject({ loras: [] });
    expect(await install()).toMatchObject({ counts: {
      engines: { added: 0, updated: 0, skipped: 1 },
      workflows: { added: 0, updated: 0, skipped: 7 }, styles: { added: 0, updated: 0, skipped: 9 },
    } });
    expect((await store.initialize()).registry).toEqual(registry);
    expect(await install(true)).toMatchObject({ counts: { engines: { updated: 1 }, workflows: { updated: 0 }, styles: { updated: 0 } } });
    expect((await store.initialize()).registry.engines[1]).toMatchObject({ core_models: { hf_repo: 'Comfy-Org/Krea-2' } });
    const unknown = await client.callTool({ name: 'studio_install_preset_pack', arguments: { packId: 'unknown' } });
    expect(unknown).toMatchObject({ isError: true, structuredContent: { error: { code: 'unknown_preset_pack' } } });
  });

  it('blocks preset-pack dependencies when a user engine reserves the ID with a different family', async () => {
    const colliding = { id: 'krea2_turbo', name: 'User engine', family: 'flux', core_models: {}, aspect_resolutions: {} };
    await call('studio_save_engine', { engine: colliding });
    const store = new StudioStore(temp());
    const { registry: original } = await store.initialize();
    const packId = 'krea2_advanced';
    const { structuredContent } = await call('studio_install_preset_pack', { packId });
    expect(structuredContent).toMatchObject({
      installed: false, conflicts: [expect.stringMatching(/krea2_turbo.*flux.*krea2/)],
      counts: { engines: { skipped: 1 }, workflows: { skipped: 7, added: 0 }, styles: { skipped: 9, added: 0 } },
    });
    expect((await call('studio_list_preset_packs')).structuredContent).toMatchObject({ packs: [{ id: packId, installed: false }] });
    expect((await store.initialize()).registry).toEqual(original);
    const overwrite = await call('studio_install_preset_pack', { packId, overwrite: true });
    expect(overwrite.structuredContent).toMatchObject({ installed: true, conflicts: [], counts: { engines: { updated: 1 } } });
    await call('studio_save_engine', { engine: colliding });
    expect((await call('studio_list_preset_packs')).structuredContent).toMatchObject({ packs: [{ id: packId, installed: false }] });
  });

  it('skips pack styles whose workflow ID is reserved on a different engine', async () => {
    const workflow = { id: 'krea2_auroral', name: 'Personal workflow', mode: 'template', preset_key: 'custom', engine_id: 'universal_comfy' };
    await call('studio_save_workflow', { workflow });
    const install = (await call('studio_install_preset_pack', { packId: 'krea2_advanced' })).structuredContent;
    expect(install).toMatchObject({ installed: false, counts: { workflows: { skipped: 1 }, styles: { added: 8, skipped: 1 } } });
    const result = await call('studio_get_workflow', { id: workflow.id });
    expect(result.structuredContent).toEqual({ workflow });
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
  });

  it('rolls back preset merges that would exceed the bootstrap budget', async () => {
    const store = new StudioStore(temp());
    await store.updateRegistry(({ styles }) => {
      for (const style of styles) style.prompt_guide = 'x'.repeat(15_000);
    });
    const registryPath = join(temp(), 'studio_registry.json');
    const previous = await readFile(registryPath, 'utf8');
    const install = await client.callTool({ name: 'studio_install_preset_pack', arguments: { packId: 'krea2_advanced' } });
    expect(install).toMatchObject({ isError: true, structuredContent: { error: { code: 'bootstrap_too_large' } } });
    expect(await readFile(registryPath, 'utf8')).toBe(previous);
  });

  it('round-trips CRUD, settings and isolated remote inventory with reference checks', async () => {
    const engine = { id: 'test-engine', name: '测试底模', family: 'flux', core_models: { unet: 'flux.safetensors' }, aspect_resolutions: { '4:5': [800, 1000] } };
    const backend = { id: 'test-backend', name: '测试后端', type: 'manual', enabled: true };
    const workflow = { id: 'test-workflow', name: '测试工作流', mode: 'template', engine_id: engine.id, preset_key: 'raw' };
    const style = { id: 'test-style', name: '测试风格', workflow_id: workflow.id, engine_id: engine.id, default_aspect: '4:5', enable_trigger: false, tags: ['测试'], prompt_guide: 'Fine paper and ink.' };
    await call('studio_save_engine', { engine });
    await call('studio_save_backend', { backend });
    await call('studio_save_workflow', { workflow });
    await call('studio_save_style', { style });
    await call('studio_save_style', { style: { ...style, name: '更新后的风格' } });
    await call('studio_update_settings', { settings: { active_backend_id: backend.id, default_pre_gen_ask: true } });
    expect((await new StudioStore(temp()).initialize()).registry.settings).toMatchObject({
      local_loras_dir: temp(), k2_plugin_dir: temp(),
    });
    await call('update_remote_inventory', { backendId: backend.id, inventory: { character_loras: ['角色lora\\原创故事\\新角色.safetensors'] } });
    await call('update_remote_inventory', { backendId: backend.id, inventory: { style_loras: ['style.safetensors'] } });
    const config = (await call('get_studio_config')).structuredContent;
    expect(config).toMatchObject({
      registry: {
        settings: { active_backend_id: backend.id, default_pre_gen_ask: true },
        engines: expect.arrayContaining([expect.objectContaining(engine)]),
        backends: expect.arrayContaining([expect.objectContaining(backend)]),
        workflows: expect.arrayContaining([expect.objectContaining(workflow)]),
        styles: expect.arrayContaining([expect.objectContaining({ ...style, name: '更新后的风格' })]),
      },
      remote_inventory: {
        [backend.id]: { character_loras: ['角色lora/原创故事/新角色.safetensors'], style_loras: ['style.safetensors'] },
      },
    });
    const refError = await client.callTool({ name: 'studio_delete_workflow', arguments: { id: workflow.id } });
    expect(refError).toMatchObject({ isError: true, structuredContent: { error: { code: 'validation_failed' } } });
    await call('studio_delete_style', { id: style.id });
    await call('studio_delete_workflow', { id: workflow.id });
    await call('studio_delete_engine', { id: engine.id });
    await call('studio_update_settings', { settings: { active_backend_id: 'manual' } });
    await call('studio_delete_backend', { id: backend.id });
    const { registry, remoteInventory } = await new StudioStore(temp()).initialize();
    expect([registry.styles.length, registry.workflows.length, registry.engines.length, registry.backends.length]).toEqual([6, 1, 1, 4]);
    expect(registry.settings).toMatchObject({ active_backend_id: 'manual', default_pre_gen_ask: true });
    expect(Object.hasOwn(remoteInventory, backend.id)).toBe(false);
    await call('studio_save_backend', { backend });
    await call('studio_update_settings', { settings: { active_backend_id: backend.id } });
    expect((await call('studio_bootstrap')).structuredContent).toMatchObject({
      inventory: { core_models: [], style_loras: [], character_loras: [] },
    });
  });

  it('inspects and imports a ComfyUI graph with lossless round-trip persistence', async () => {
    const report = (await call('studio_inspect_comfy_api', { raw_api_json: JSON.stringify(comfyGraph) })).structuredContent;
    expect(report).toMatchObject({ suggested_mapping: { prompt_node_id: '8', prompt_field: 'text' } });
    const workflow = { id: 'comfy-workflow', name: '导入工作流', engine_id: 'universal_comfy', mode: 'comfy_api',
      raw_api_json: comfyGraph, node_mapping: { prompt_node_id: '8', prompt_field: 'text', negative_prompt_node_id: '4', save_node_id: '16' } };
    await call('studio_import_comfy_api', { ...workflow, raw_api_json: JSON.stringify(comfyGraph) });
    const persisted = JSON.parse(await readFile(join(temp(), 'studio_registry.json'), 'utf8'));
    expect(persisted.workflows).toContainEqual(workflow);
    expect((await new StudioStore(temp()).initialize()).registry.workflows).toContainEqual(workflow);
  });

  it('keeps bootstrap usable when workflow graphs exceed its budget or contain inline images', async () => {
    const largeGraph = { ...comfyGraph, '90': { class_type: 'CustomNode', inputs: { description: 'a'.repeat(530_000) } } };
    const inlineGraph = { ...comfyGraph, '90': { class_type: 'LoadImageBase64', inputs: { image: 'data:image/png;base64,YQ==' } } };
    const fields = { engine_id: 'universal_comfy', node_mapping: { prompt_node_id: '8', prompt_field: 'text' } };
    const importGraph = (id: string, graph: typeof largeGraph | typeof inlineGraph) =>
      call('studio_import_comfy_api', { ...fields, id, name: id, raw_api_json: graph });
    await importGraph('inline-graph', inlineGraph);
    const inline = await call('studio_bootstrap');
    expect(/data:image|;base64,/i.test(JSON.stringify(inline))).toBe(false);
    expect(inline.structuredContent).toMatchObject({ omitted_workflow_ids: ['inline-graph'] });

    await importGraph('large-graph', largeGraph);
    const result = await call('studio_bootstrap');
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThan(100_000);
    expect(result.structuredContent).toMatchObject({
      omitted_workflow_ids: ['starter_t2i', 'inline-graph', 'large-graph'],
      registry: { workflows: expect.arrayContaining([
        { id: 'large-graph', name: 'large-graph', mode: 'comfy_api', ...fields },
      ]) },
    });
    expect((await call('get_studio_config')).structuredContent).toMatchObject({ omitted_workflow_ids: ['starter_t2i', 'inline-graph', 'large-graph'] });
    const largeRead = await call('studio_get_workflow', { id: 'large-graph' });
    expect(largeRead.content).toEqual([{ type: 'text', text: 'Read the Studio workflow.' }]);
    expect(largeRead.structuredContent).toMatchObject({
      workflow: { id: 'large-graph', raw_api_json: largeGraph },
    });
    const inlineRead = await client.callTool({ name: 'studio_get_workflow', arguments: { id: 'inline-graph' } });
    expect(inlineRead).toMatchObject({ isError: true, structuredContent: { error: { code: 'inline_image' } } });
    expect(JSON.stringify(inlineRead)).not.toContain('data:image');
    const store = new StudioStore(temp());
    await store.updateRegistry(({ workflows }) => {
      const graph = workflows.find(({ id }) => id === 'large-graph');
      if (graph?.mode !== 'comfy_api') throw new Error('Expected the imported graph');
      graph.raw_api_json['90'].inputs.description = 'x'.repeat(1024 * 1024);
    });
    const oversized = await client.callTool({ name: 'studio_get_workflow', arguments: { id: 'large-graph' } });
    expect(oversized).toMatchObject({ isError: true, structuredContent: { error: { code: 'workflow_too_large' } } });
    expect(JSON.stringify(oversized).length).toBeLessThan(1024);
  });

  it('authorizes each thumbnail against canonical directories and exact registered covers before caching', async () => {
    const gallery = join(temp(), 'gallery');
    const loras = join(temp(), 'loras');
    const near = join(temp(), 'gallery-neighbor');
    await Promise.all([gallery, loras, near].map((dir) => mkdir(dir)));
    await call('studio_update_settings', { settings: { output_dir: gallery, local_loras_dir: loras } });
    const galleryImage = join(gallery, 'allowed.png');
    const loraImage = join(loras, 'allowed.png');
    const unlisted = join(near, 'unlisted.png');
    const cover = join(near, 'cover.png');
    const escaped = join(gallery, 'neighbor');
    await symlink(near, escaped, process.platform === 'win32' ? 'junction' : 'dir');
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#222222' } }).png().toBuffer();
    await Promise.all([galleryImage, loraImage, unlisted, cover].map((path) => writeFile(path, png)));
    const refused = { ok: false, path: unlisted, error: 'path_not_allowed' };
    expect((await call('studio_get_thumbnail', { path: unlisted })).structuredContent).toEqual(refused);
    expect(await readdir(temp())).not.toContain('cache');
    await call('studio_save_style', { style: {
      id: 'cover', name: 'Cover', workflow_id: 'starter_t2i', engine_id: 'universal_comfy',
      default_aspect: '1:1', enable_trigger: false, tags: [], prompt_guide: '', cover_image: cover,
    } });
    const linked = join(escaped, 'unlisted.png');
    expect((await call('studio_get_thumbnail', { paths: [galleryImage, loraImage, unlisted, cover, linked] })).structuredContent).toMatchObject({
      items: [
        { ok: true, path: galleryImage }, { ok: true, path: loraImage }, refused,
        { ok: true, path: cover }, { ok: false, path: linked, error: 'path_not_allowed' },
      ],
    });
    await call('studio_delete_style', { id: 'cover' });
    expect((await call('studio_get_thumbnail', { path: cover })).structuredContent).toEqual({ ok: false, path: cover, error: 'path_not_allowed' });
  });

  it('bounds handler errors in UTF-8 bytes and keeps validation errors small', async () => {
    const key = '猫'.repeat(12_000);
    const inventoryPath = join(temp(), 'remote_inventory.json');
    await writeFile(inventoryPath, JSON.stringify({ [key]: {} }), 'utf8');
    const result = await client.callTool({ name: 'get_studio_config', arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code: 'studio_error' } });
    const text = result.content[0];
    expect(text.type).toBe('text');
    if (text.type !== 'text') throw new Error('expected error text');
    expect(Buffer.byteLength(text.text, 'utf8')).toBeLessThanOrEqual(2_048);
    const invalid = await client.callTool({ name: 'studio_inspect_comfy_api', arguments: { raw_api_json: { [key]: [] } } });
    expect(invalid.isError).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(invalid), 'utf8')).toBeLessThan(16_384);
  });

  it('rejects an over-budget registry before writing and acknowledges inventory updates with counts', async () => {
    const newBackend = { id: 'archive', name: 'Archive', type: 'manual', enabled: true };
    await call('studio_save_backend', { backend: newBackend });
    const files = Array.from({ length: 900 }, (_, i) => `${i}-${'m'.repeat(130)}.safetensors`);
    const ack = await call('update_remote_inventory', { backendId: newBackend.id, mode: 'replace', inventory: { character_loras: files } });
    expect(ack.structuredContent).toEqual({ backend_id: 'archive', mode: 'replace', counts: {
      core_models: 0, style_loras: 0, character_loras: 900,
    }, updated_at: expect.any(String) });
    expect(Buffer.byteLength(JSON.stringify(ack), 'utf8')).toBeLessThan(400);
    const template = { name: 'Long style', workflow_id: 'starter_t2i', engine_id: 'universal_comfy',
      default_aspect: '1:1', enable_trigger: false, tags: [], prompt_guide: '墨'.repeat(11_000) };
    await call('studio_save_style', { style: { ...template, id: 'large-1' } });
    await call('studio_save_style', { style: { ...template, id: 'large-2' } });
    const registryPath = join(temp(), 'studio_registry.json');
    const before = await readFile(registryPath, 'utf8');
    const rejected = await client.callTool({ name: 'studio_save_style', arguments: { style: { ...template, id: 'large-3' } } });
    expect(rejected).toMatchObject({ isError: true, structuredContent: { error: { code: 'bootstrap_too_large' } } });
    expect(await readFile(registryPath, 'utf8')).toBe(before);
    expect(Buffer.byteLength(JSON.stringify(await call('studio_bootstrap')), 'utf8')).toBeLessThan(100_000);
  });

  it('protects existing imports unless overwrite is explicit and validates mapped inputs', async () => {
    const raw_api_json = { ...comfyGraph, '12': { class_type: 'RandomNoise', inputs: { noise_seed: 9 } } };
    expect((await call('studio_inspect_comfy_api', { raw_api_json })).structuredContent).toMatchObject({
      suggested_mapping: { seed_node_id: '12', seed_field: 'noise_seed' },
    });
    const fields = { id: 'imported', name: 'Original', engine_id: 'universal_comfy', raw_api_json,
      node_mapping: { prompt_node_id: '8', prompt_field: 'text', seed_node_id: '12', seed_field: 'noise_seed' } };
    await call('studio_import_comfy_api', fields);
    const conflict = await client.callTool({ name: 'studio_import_comfy_api', arguments: { ...fields, name: 'Revised' } });
    expect(conflict).toMatchObject({ isError: true, structuredContent: { error: { code: 'workflow_conflict' } } });
    const getWorkflow = async () => (await call('studio_get_workflow', { id: fields.id })).structuredContent;
    expect(await getWorkflow()).toMatchObject({ workflow: { name: 'Original', node_mapping: fields.node_mapping } });
    await call('studio_import_comfy_api', { ...fields, name: 'Revised', overwrite: true });
    expect(await getWorkflow()).toMatchObject({ workflow: { name: 'Revised', node_mapping: fields.node_mapping } });
    for (const invalid of [{ prompt_field: 'missing' }, { seed_field: 'seed' }, { width_node_id: '8' },
      { height_node_id: '42' }, { lora_chain_anchor_id: '12' }, { save_node_id: '8' }]) {
      const result = await client.callTool({ name: 'studio_import_comfy_api', arguments: {
        ...fields, overwrite: true, node_mapping: { ...fields.node_mapping, ...invalid },
      } });
      expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: 'validation_failed' } } });
    }
    expect(await getWorkflow()).toMatchObject({ workflow: { name: 'Revised', node_mapping: fields.node_mapping } });
  });

  it('pages characters while keeping categories global and bounding trigger text', async () => {
    for (const [category, amount] of [['A', 61], ['B', 1]] as const) {
      const folder = join(temp(), category);
      await mkdir(folder);
      await Promise.all(Array.from({ length: amount }, (_, i) => writeFile(join(folder, `char-${i}.safetensors`), 'fixture', 'utf8')));
      await writeFile(join(folder, 'char-0.txt'), `keyword, ${'食'.repeat(8_000)}`, 'utf8');
    }
    type CharacterPage = { items: { trigger_summary: string }[] };
    const first = (await call('studio_list_characters')).structuredContent as CharacterPage;
    expect(first).toMatchObject({ total: 62, page: 1, pageSize: 60, hasMore: true, categories: ['A', 'B'], backendId: 'manual' });
    expect(first.items).toHaveLength(60);
    const second = (await call('studio_list_characters', { page: 2 })).structuredContent as CharacterPage;
    expect(second).toMatchObject({ total: 62, page: 2, pageSize: 60, hasMore: false, categories: ['A', 'B'],
      items: [{ category: 'A' }, { category: 'B', trigger_words: ['keyword'], trigger_summary: expect.stringContaining('keyword') }],
    });
    expect(second.items[1].trigger_summary.length).toBeLessThanOrEqual(400);
    const tooMany = await client.callTool({ name: 'studio_list_characters', arguments: { pageSize: 201 } });
    expect(tooMany.isError).toBe(true);
  });

  it('creates the configured output directory on explicit request and persists onboarding dismissal', async () => {
    const missingDir = join(temp(), 'nested', 'outputs');
    const updated = await call('studio_update_settings', {
      settings: { output_dir: missingDir, onboarding_dismissed: true, dismissed_readiness_backends: ['colab_direct'] },
    });
    expect(updated.structuredContent).toMatchObject({
      settings: { output_dir: missingDir, onboarding_dismissed: true, dismissed_readiness_backends: ['colab_direct'] },
    });
    expect((await call('open_studio')).structuredContent).toMatchObject({ health: { output_dir_available: false } });

    const created = await call('studio_ensure_output_dir');
    expect(created.structuredContent).toMatchObject({
      output_dir: missingDir, created: true, health: { output_dir_available: true },
    });
    const existing = await call('studio_ensure_output_dir');
    expect(existing.structuredContent).toMatchObject({
      output_dir: missingDir, created: false, health: { output_dir_available: true },
    });

    const filePath = join(temp(), 'not-a-dir.txt');
    await writeFile(filePath, 'occupied', 'utf8');
    await call('studio_update_settings', { settings: { output_dir: filePath } });
    const rejected = await client.callTool({ name: 'studio_ensure_output_dir', arguments: {} });
    expect(rejected).toMatchObject({ isError: true, structuredContent: { error: { code: 'output_dir_not_directory' } } });
  });

  it('boots with legacy unsafe seeds, omits their graphs, blocks reads and allows deletion', async () => {
    const path = join(temp(), 'studio_registry.json');
    const registry = JSON.parse(await readFile(path, 'utf8'));
    const node_mapping = { prompt_node_id: '8', prompt_field: 'text', seed_node_id: '12' };
    const unsafe = 9007199254740992;
    const workflows = [
      { id: 'legacy-mapped', node_mapping, raw_api_json: { ...comfyGraph, '12': { class_type: 'KSampler', inputs: { seed: unsafe } } } },
      {
        id: 'legacy-unmapped', node_mapping,
        raw_api_json: { ...comfyGraph, '98': { class_type: 'RandomNoise', inputs: { noise_seed: unsafe } } },
      },
      {
        id: 'legacy-custom', node_mapping: { ...node_mapping, seed_field: 'rng' },
        raw_api_json: { ...comfyGraph, '12': { class_type: 'CustomSampler', inputs: { rng: unsafe } } },
      },
    ].map((workflow) => ({ ...workflow, name: workflow.id, mode: 'comfy_api', engine_id: 'universal_comfy' }));

    await client.close();
    await server.close();
    await writeFile(path, JSON.stringify({ ...registry, workflows: [...registry.workflows, ...workflows] }), 'utf8');
    await startServer();

    expect((await call('open_studio')).structuredContent).toMatchObject({
      counts: { workflows: registry.workflows.length + workflows.length },
    });
    const boot = (await call('studio_bootstrap')).structuredContent;
    expect(boot).toMatchObject({
      omitted_workflow_ids: workflows.map(({ id }) => id),
      registry: { workflows: expect.arrayContaining(workflows.map(({ raw_api_json, ...workflow }) => workflow)) },
    });
    for (const { id } of workflows) {
      const result = await client.callTool({ name: 'studio_get_workflow', arguments: { id } });
      expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: 'unsafe_seed_integer' } } });
      expect((await call('studio_delete_workflow', { id })).structuredContent).toEqual({ id, deleted: true });
    }
    expect((await call('studio_bootstrap')).structuredContent).not.toHaveProperty('omitted_workflow_ids');
  });

  it.each([
    ['9007199254740993', false],
    ['9007199254740991', true],
  ] as const)('validates linked PrimitiveInt seed %s on inspect, import and save', async (seed, safe) => {
    const raw = JSON.stringify({
      ...comfyGraph,
      '12': { class_type: 'KSampler', inputs: { ...comfyGraph['12'].inputs, seed: ['99', 0] } },
      '99': { class_type: 'PrimitiveInt', inputs: { value: '__SEED__' } },
    }).replace('"__SEED__"', seed);
    const workflow = {
      id: 'linked-seed', name: 'Linked seed', engine_id: 'universal_comfy',
      node_mapping: { prompt_node_id: '8', prompt_field: 'text' },
    };
    const graph = JSON.parse(raw);
    const before = await readFile(join(temp(), 'studio_registry.json'), 'utf8');
    const inspect = await client.callTool({ name: 'studio_inspect_comfy_api', arguments: { raw_api_json: raw } });
    const imported = await client.callTool({
      name: 'studio_import_comfy_api', arguments: { ...workflow, raw_api_json: raw },
    });
    const saved = await client.callTool({
      name: 'studio_save_workflow',
      arguments: { workflow: { ...workflow, id: 'saved-linked-seed', mode: 'comfy_api', raw_api_json: graph } },
    });
    if (safe) {
      expect(inspect.structuredContent).toMatchObject({
        nodes: expect.arrayContaining([expect.objectContaining({ id: '99', class_type: 'PrimitiveInt' })]),
      });
      expect(imported.isError).not.toBe(true);
      expect(saved.isError).not.toBe(true);
      for (const id of ['linked-seed', 'saved-linked-seed']) {
        expect((await call('studio_get_workflow', { id })).structuredContent).toMatchObject({
          workflow: { raw_api_json: graph },
        });
      }
    } else {
      for (const [result, reportedSeed] of [[inspect, seed], [imported, seed], [saved, '9007199254740992']] as const) {
        expect(result).toMatchObject({ isError: true, structuredContent: { error: {
          code: 'unsafe_seed_integer',
          message: expect.stringMatching(new RegExp(`Node 12 .*seed.*99 .*value.*${reportedSeed}`)),
        } } });
      }
      expect(await readFile(join(temp(), 'studio_registry.json'), 'utf8')).toBe(before);
    }
  });

  it('checks custom mapped seed fields and preserves their exact raw tokens on import', async () => {
    const workflow = {
      id: 'custom-seed', name: 'Custom seed', engine_id: 'universal_comfy',
      node_mapping: { prompt_node_id: '8', prompt_field: 'text', seed_node_id: '12', seed_field: 'rng' },
    };
    const raw = JSON.stringify({
      ...comfyGraph, '12': { class_type: 'CustomSampler', inputs: { rng: '__SEED__' } },
    });
    const imported = await client.callTool({
      name: 'studio_import_comfy_api',
      arguments: { ...workflow, raw_api_json: raw.replace('"__SEED__"', '9007199254740991.1') },
    });
    expect(imported).toMatchObject({ isError: true, structuredContent: { error: {
      code: 'unsafe_seed_integer', message: expect.stringMatching(/12 .*rng.*9007199254740991\.1/),
    } } });
    const saved = await client.callTool({
      name: 'studio_save_workflow', arguments: {
        workflow: { ...workflow, mode: 'comfy_api', raw_api_json: JSON.parse(raw.replace('"__SEED__"', '9007199254740992')) },
      },
    });
    expect(saved).toMatchObject({ isError: true, structuredContent: { error: {
      code: 'unsafe_seed_integer', message: expect.stringContaining('rng'),
    } } });
    await call('studio_import_comfy_api', { ...workflow, raw_api_json: raw.replace('"__SEED__"', '9007199254740991') });
  });

  it('preserves safe seeds (with BOM) and blocks unsafe large integer seeds for seed and noise_seed', async () => {
    const makeRawGraph = (field: 'seed' | 'noise_seed', rawSeed: string, bom = false) => {
      const classType = field === 'seed' ? 'KSampler' : 'RandomNoise';
      const json = JSON.stringify({
        '4': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry' } },
        '8': { class_type: 'CLIPTextEncode', inputs: { text: 'portrait' } },
        '12': { class_type: classType, inputs: { [field]: '__SEED__', positive: ['8', 0], negative: ['4', 0] } },
        '16': { class_type: 'SaveImage', inputs: { images: ['12', 0], filename_prefix: 'studio' } },
      }).replace('"__SEED__"', rawSeed);
      return bom ? `\uFEFF${json}` : json;
    };

    const baseImport = {
      engine_id: 'universal_comfy',
      node_mapping: { prompt_node_id: '8', prompt_field: 'text', save_node_id: '16', seed_node_id: '12' },
    };

    for (const field of ['seed', 'noise_seed'] as const) {
      for (const safeSeed of ['0', '9007199254740991'] as const) {
        const id = `safe-${field}-${safeSeed}`;
        const raw = makeRawGraph(field, safeSeed, safeSeed === '9007199254740991');
        const inspect = (await call('studio_inspect_comfy_api', { raw_api_json: raw })).structuredContent as {
          suggested_mapping: { seed_node_id?: string; seed_field?: string };
        };
        expect(inspect.suggested_mapping).toMatchObject({ seed_node_id: '12', seed_field: field });
        await call('studio_import_comfy_api', {
          ...baseImport, id, name: id, raw_api_json: raw,
          node_mapping: { ...baseImport.node_mapping, seed_field: field },
        });
        const persistedText = await readFile(join(temp(), 'studio_registry.json'), 'utf8');
        expect(persistedText).toContain(`"${field}": ${safeSeed}`);
        const restarted = await new StudioStore(temp()).initialize();
        const saved = restarted.registry.workflows.find((w) => w.id === id);
        expect(saved?.mode).toBe('comfy_api');
        if (saved?.mode === 'comfy_api') {
          expect(String(saved.raw_api_json['12'].inputs[field])).toBe(safeSeed);
        }
        const fetched = (await call('studio_get_workflow', { id })).structuredContent as {
          workflow: { raw_api_json: Record<string, { inputs: Record<string, unknown> }> };
        };
        expect(String(fetched.workflow.raw_api_json['12'].inputs[field])).toBe(safeSeed);
      }
    }

    const beforeUnsafe = await readFile(join(temp(), 'studio_registry.json'), 'utf8');

    for (const field of ['seed', 'noise_seed'] as const) {
      for (const unsafeSeed of ['9007199254740992', '9007199254740993'] as const) {
        for (const bom of [false, true]) {
          const raw = makeRawGraph(field, unsafeSeed, bom);
          const inspectErr = await client.callTool({ name: 'studio_inspect_comfy_api', arguments: { raw_api_json: raw } });
          expect(inspectErr).toMatchObject({ isError: true, structuredContent: { error: { code: 'unsafe_seed_integer' } } });
          const inspectMsg = String((inspectErr.structuredContent as { error: { message: string } }).error.message);
          expect(inspectMsg).toContain('12');
          expect(inspectMsg).toContain(field);
          expect(inspectMsg).toContain(unsafeSeed);

          const importErr = await client.callTool({
            name: 'studio_import_comfy_api',
            arguments: {
              ...baseImport, id: `unsafe-${field}-${unsafeSeed}`, name: 'Unsafe',
              raw_api_json: raw, node_mapping: { ...baseImport.node_mapping, seed_field: field },
            },
          });
          expect(importErr).toMatchObject({ isError: true, structuredContent: { error: { code: 'unsafe_seed_integer' } } });
          const importMsg = String((importErr.structuredContent as { error: { message: string } }).error.message);
          expect(importMsg).toContain('12');
          expect(importMsg).toContain(field);
          expect(importMsg).toContain(unsafeSeed);
        }
      }

      const objGraph = JSON.parse(makeRawGraph(field, '9007199254740992'));
      const objInspectErr = await client.callTool({ name: 'studio_inspect_comfy_api', arguments: { raw_api_json: objGraph } });
      expect(objInspectErr).toMatchObject({ isError: true, structuredContent: { error: { code: 'unsafe_seed_integer' } } });

      const objImportErr = await client.callTool({
        name: 'studio_import_comfy_api',
        arguments: {
          ...baseImport, id: `unsafe-obj-${field}`, name: 'UnsafeObj',
          raw_api_json: objGraph, node_mapping: { ...baseImport.node_mapping, seed_field: field },
        },
      });
      expect(objImportErr).toMatchObject({ isError: true, structuredContent: { error: { code: 'unsafe_seed_integer' } } });
    }

    expect(await readFile(join(temp(), 'studio_registry.json'), 'utf8')).toBe(beforeUnsafe);
  });

  it('rejects an unsafe unmapped noise seed on save even when the mapped seed is safe', async () => {
    const path = join(temp(), 'studio_registry.json');
    const before = await readFile(path, 'utf8');
    const result = await client.callTool({
      name: 'studio_save_workflow',
      arguments: { workflow: {
        id: 'unsafe-secondary-seed', name: 'Unsafe secondary seed', mode: 'comfy_api', engine_id: 'universal_comfy',
        raw_api_json: { ...comfyGraph, '98': { class_type: 'RandomNoise', inputs: { noise_seed: 9007199254740992 } } },
        node_mapping: { prompt_node_id: '8', prompt_field: 'text', seed_node_id: '12', seed_field: 'seed' },
      } },
    });
    expect(result).toMatchObject({ isError: true, structuredContent: { error: {
      code: 'unsafe_seed_integer', message: expect.stringMatching(/98 .*noise_seed.*9007199254740992/),
    } } });
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  it('blocks multi-input switch seed bypasses and allows legitimate float weights', async () => {
    const makeSwitchRaw = (seed: string) => JSON.stringify({
      '4': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry' } },
      '8': { class_type: 'CLIPTextEncode', inputs: { text: 'portrait' } },
      '12': { class_type: 'KSampler', inputs: { seed: ['90', 0], positive: ['8', 0], negative: ['4', 0] } },
      '16': { class_type: 'SaveImage', inputs: { images: ['12', 0], filename_prefix: 'studio' } },
      '90': { class_type: 'ComfySwitchNode', inputs: { switch: ['97', 0], on_true: ['99', 0], on_false: ['98', 0] } },
      '97': { class_type: 'PrimitiveFloat', inputs: { value: 0.5 } },
      '98': { class_type: 'PrimitiveInt', inputs: { value: 42 } },
      '99': { class_type: 'PrimitiveInt', inputs: { value: '__SEED__' } },
    }).replace('"__SEED__"', seed);

    const mapping = { prompt_node_id: '8', prompt_field: 'text', save_node_id: '16' };

    for (const raw of [makeSwitchRaw('9007199254740993'), makeSwitchRaw('9007199254740992')]) {
      expect(await client.callTool({ name: 'studio_inspect_comfy_api', arguments: { raw_api_json: raw } }))
        .toMatchObject({ isError: true, structuredContent: { error: { code: 'unsafe_seed_integer' } } });
      expect(await client.callTool({
        name: 'studio_import_comfy_api',
        arguments: { id: 'switch-unsafe', name: 'SwitchUnsafe', engine_id: 'universal_comfy', node_mapping: mapping, raw_api_json: raw },
      })).toMatchObject({ isError: true, structuredContent: { error: { code: 'unsafe_seed_integer' } } });
    }
    expect(await client.callTool({
      name: 'studio_save_workflow',
      arguments: {
        workflow: {
          id: 'switch-save-unsafe', name: 'SwitchSaveUnsafe', mode: 'comfy_api', engine_id: 'universal_comfy',
          node_mapping: { prompt_node_id: '8', prompt_field: 'text', save_node_id: '16' },
          raw_api_json: JSON.parse(makeSwitchRaw('9007199254740992')),
        },
      },
    })).toMatchObject({ isError: true, structuredContent: { error: { code: 'unsafe_seed_integer' } } });

    await call('studio_import_comfy_api', {
      id: 'switch-safe', name: 'SwitchSafe', engine_id: 'universal_comfy',
      node_mapping: mapping, raw_api_json: makeSwitchRaw('9007199254740991'),
    });
    expect((await call('studio_get_workflow', { id: 'switch-safe' })).structuredContent).toMatchObject({
      workflow: { id: 'switch-safe', raw_api_json: { '99': { inputs: { value: 9007199254740991 } } } },
    });

    const floatWeightRaw = JSON.stringify({
      '4': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry' } },
      '8': { class_type: 'CLIPTextEncode', inputs: { text: 'portrait' } },
      '9': { class_type: 'CustomIntermediary', inputs: { input_seed: ['98', 0], weight: ['96', 0] } },
      '12': { class_type: 'KSampler', inputs: { seed: ['9', 0], positive: ['8', 0], negative: ['4', 0] } },
      '15': { class_type: 'SeedWeight', inputs: { seed_weight: '__W__' } },
      '16': { class_type: 'SaveImage', inputs: { images: ['12', 0], filename_prefix: 'studio' } },
      '96': { class_type: 'PrimitiveFloat', inputs: { value: 0.25 } },
      '98': { class_type: 'PrimitiveInt', inputs: { value: 42 } },
    }).replace('"__W__"', '1.0');
    await call('studio_import_comfy_api', {
      id: 'float-weight-safe', name: 'FloatWeightSafe', engine_id: 'universal_comfy',
      node_mapping: mapping, raw_api_json: floatWeightRaw,
    });
    expect((await call('studio_get_workflow', { id: 'float-weight-safe' })).structuredContent).toMatchObject({
      workflow: { id: 'float-weight-safe', raw_api_json: { '15': { inputs: { seed_weight: 1 } } } },
    });

    const fractionalRandomSeed = JSON.stringify({
      '8': { class_type: 'CLIPTextEncode', inputs: { text: 'portrait' } },
      '12': { class_type: 'CustomSeed', inputs: { random_seed: 1.25 } },
      '16': { class_type: 'SaveImage', inputs: { images: ['12', 0], filename_prefix: 'studio' } },
    });
    expect(await client.callTool({ name: 'studio_inspect_comfy_api', arguments: { raw_api_json: fractionalRandomSeed } }))
      .toMatchObject({ isError: true, structuredContent: { error: { code: 'unsafe_seed_integer' } } });
    expect(await client.callTool({
      name: 'studio_import_comfy_api',
      arguments: { id: 'frac-random-seed', name: 'FracRandomSeed', engine_id: 'universal_comfy', node_mapping: mapping, raw_api_json: fractionalRandomSeed },
    })).toMatchObject({ isError: true, structuredContent: { error: { code: 'unsafe_seed_integer' } } });
  });

  it('preflights ComfyUI object_info, syncs remote inventory within bootstrap budget, and detects missing dependencies', async () => {
    const loraRoot = join(temp(), '角色lora', '原创');
    await mkdir(loraRoot, { recursive: true });
    await writeFile(join(loraRoot, '星灯旅人.safetensors'), 'weights', 'utf8');

    await activateBackend({ id: 'local_proxy', name: '反代 ComfyUI', type: 'http_comfy', base_url: 'https://studio.test/comfy/' });
    await call('studio_import_comfy_api', {
      id: 'custom_node_wf', name: '自定义节点工作流', engine_id: 'universal_comfy',
      node_mapping: { prompt_node_id: '2', prompt_field: 'text', save_node_id: '5' },
      raw_api_json: JSON.stringify({
        '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'SDXL/missing.safetensors' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'sunset' } },
        '3': { class_type: 'LoraLoader', inputs: { model: ['1', 0], clip: ['1', 1], lora_name: 'style/missing_style.safetensors', strength_model: 1, strength_clip: 1 } },
        '4': { class_type: 'MissingCustomNode', inputs: { model: ['3', 0] } },
        '5': { class_type: 'SaveImage', inputs: { images: ['4', 0], filename_prefix: 'Studio' } },
      }),
    });

    const mockObjectInfo = (table: Record<string, unknown>) => {
      fetchImpl.mockImplementation(async (input) => {
        const url = new URL(String(input));
        expect(url.pathname.startsWith('/comfy/object_info/')).toBe(true);
        const node = decodeURIComponent(url.pathname.slice('/comfy/object_info/'.length));
        if (!Object.hasOwn(table, node)) return new Response('{}', { status: 404 });
        return new Response(JSON.stringify({ [node]: table[node] }), { status: 200, headers: { 'content-type': 'application/json' } });
      });
    };

    mockObjectInfo({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [['SDXL\\real_base.safetensors', 'v1-5-pruned-emaonly.safetensors']] } } },
      UNETLoader: { input: { required: { unet_name: [['Krea-2/krea2_turbo_int8_convrot.safetensors']] } } },
      CLIPLoader: { input: { required: { clip_name: [['Krea-2/qwen3vl_4b_fp8_scaled.safetensors']] } } },
      VAELoader: { input: { required: { vae_name: [['Qwen/qwen_image_vae.safetensors']] } } },
      LoraLoader: { input: { required: { lora_name: [['角色lora\\原创\\星灯旅人.safetensors', 'Krea/style_a.safetensors']] } } },
      CLIPTextEncode: { input: { required: { text: ['STRING'] } } },
      EmptyLatentImage: { input: { required: { width: ['INT'], height: ['INT'] } } },
      KSampler: { input: { required: { seed: ['INT'] } } },
      VAEDecode: { input: { required: { samples: ['LATENT'] } } },
      SaveImage: { input: { required: { images: ['IMAGE'] } } },
    });

    const missing = (await call('studio_preflight_backend', {
      backendId: 'local_proxy',
      workflowId: 'custom_node_wf',
      characters: ['角色lora/原创/星灯旅人.safetensors'],
    })).structuredContent;
    expect(missing).toMatchObject({
      backend_id: 'local_proxy',
      ready: false,
      partial_refresh: false,
      inventory_truncated: false,
      missing_nodes: ['MissingCustomNode'],
      missing_models: ['SDXL/missing.safetensors'],
      missing_loras: ['style/missing_style.safetensors'],
      indeterminate_checks: [],
      available_checkpoints_sample: ['SDXL/real_base.safetensors', 'v1-5-pruned-emaonly.safetensors'],
    });
    expect(missing).not.toHaveProperty('ok');
    const characters = (await call('studio_list_characters', { backendId: 'local_proxy' })).structuredContent;
    expect(characters.items).toEqual([expect.objectContaining({ name: '星灯旅人', synced: true })]);

    // P2-02: style.override_loras (empty or replacement) overrides comfy_api literal LoRAs.
    await call('studio_save_style', {
      style: {
        id: 'override_empty_style', name: '覆盖清空 LoRA', engine_id: 'universal_comfy', workflow_id: 'custom_node_wf',
        default_aspect: '1:1', enable_trigger: false, tags: [], prompt_guide: '', override_loras: [],
      },
    });
    const overrideEmpty = (await call('studio_preflight_backend', {
      backendId: 'local_proxy',
      workflowId: 'custom_node_wf',
      styleId: 'override_empty_style',
      characters: ['角色lora/原创/星灯旅人.safetensors'],
    })).structuredContent;
    expect(overrideEmpty).toMatchObject({
      ready: false,
      missing_loras: [],
      missing_models: ['SDXL/missing.safetensors'],
      missing_nodes: ['MissingCustomNode'],
    });

    // P2-02: loader semantics — CLIPVisionLoader.clip_name checks CLIPVisionLoader, not CLIPLoader; IPAdapterModelLoader checks ipadapter_file.
    await call('studio_import_comfy_api', {
      id: 'ipa_semantics_wf', name: 'IPA 语义校验工作流', engine_id: 'universal_comfy',
      node_mapping: { prompt_node_id: '2', prompt_field: 'text', save_node_id: '5' },
      raw_api_json: JSON.stringify({
        '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'v1-5-pruned-emaonly.safetensors' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'portrait' } },
        '3': { class_type: 'CLIPVisionLoader', inputs: { clip_name: 'CLIP-ViT-H.safetensors' } },
        '4': { class_type: 'IPAdapterModelLoader', inputs: { ipadapter_file: 'missing_ipa.safetensors' } },
        '5': { class_type: 'SaveImage', inputs: { images: ['2', 0], filename_prefix: 'Studio' } },
      }),
    });
    mockObjectInfo({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [['v1-5-pruned-emaonly.safetensors']] } } },
      CLIPLoader: { input: { required: { clip_name: [['Krea-2/qwen3vl_4b_fp8_scaled.safetensors']] } } },
      CLIPVisionLoader: { input: { required: { clip_name: [['CLIP-ViT-H.safetensors']] } } },
      IPAdapterModelLoader: { input: { required: { ipadapter_file: [['installed_ipa.safetensors']] } } },
      LoraLoader: { input: { required: { lora_name: ['COMBO', { options: ['角色lora\\原创\\星灯旅人.safetensors'] }] } } },
      CLIPTextEncode: { input: { required: { text: ['STRING'] } } },
      EmptyLatentImage: { input: { required: { width: ['INT'], height: ['INT'] } } },
      KSampler: { input: { required: { seed: ['INT'] } } },
      VAEDecode: { input: { required: { samples: ['LATENT'] } } },
      SaveImage: { input: { required: { images: ['IMAGE'] } } },
    });
    const ipaCheck = (await call('studio_preflight_backend', {
      backendId: 'local_proxy', workflowId: 'ipa_semantics_wf',
    })).structuredContent;
    expect(ipaCheck).toMatchObject({
      ready: false,
      missing_nodes: [],
      missing_models: ['missing_ipa.safetensors'],
      missing_loras: [],
    });

    const ready = (await call('studio_preflight_backend', {
      backendId: 'local_proxy',
      workflowId: 'starter_t2i',
      characters: ['角色lora/原创/星灯旅人.safetensors'],
    })).structuredContent;
    expect(ready).toMatchObject({ ready: true, missing_nodes: [], missing_models: [], missing_loras: [], indeterminate_checks: [] });

    // P1-02 & P1-R02: partial loader failure (LoraLoader 500) must not claim ready even when the workflow uses no LoRAs, and must preserve previous persisted LoRA inventory.
    fetchImpl.mockImplementation(async (input) => {
      const node = decodeURIComponent(new URL(String(input)).pathname.slice('/comfy/object_info/'.length));
      if (node === 'LoraLoader') return new Response('boom', { status: 500 });
      const table: Record<string, unknown> = {
        CheckpointLoaderSimple: { input: { required: { ckpt_name: [['v1-5-pruned-emaonly.safetensors']] } } },
        CLIPTextEncode: { input: { required: { text: ['STRING'] } } },
        EmptyLatentImage: { input: { required: { width: ['INT'], height: ['INT'] } } },
        KSampler: { input: { required: { seed: ['INT'] } } },
        VAEDecode: { input: { required: { samples: ['LATENT'] } } },
        SaveImage: { input: { required: { images: ['IMAGE'] } } },
      };
      if (!Object.hasOwn(table, node)) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ [node]: table[node] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const partialNoChar = (await call('studio_preflight_backend', {
      backendId: 'local_proxy',
      workflowId: 'starter_t2i',
    })).structuredContent;
    expect(partialNoChar).toMatchObject({
      ready: false,
      partial_refresh: true,
      indeterminate_checks: [expect.stringContaining('LoraLoader')],
    });
    expect((await call('studio_list_characters', { backendId: 'local_proxy' })).structuredContent.items)
      .toEqual([expect.objectContaining({ name: '星灯旅人', synced: true })]);

    // P1-R01: malformed choice entries ([[null, 123, {}]]) and null node payload ({"UNETLoader": null}) must be treated as invalid_schema/error and preserve prior inventory.
    fetchImpl.mockImplementation(async (input) => {
      const node = decodeURIComponent(new URL(String(input)).pathname.slice('/comfy/object_info/'.length));
      if (node === 'LoraLoader') {
        return new Response(JSON.stringify({ LoraLoader: { input: { required: { lora_name: [[null, 123, {}]] } } } }), { status: 200 });
      }
      if (node === 'UNETLoader') return new Response(JSON.stringify({ UNETLoader: null }), { status: 200 });
      const table: Record<string, unknown> = {
        CheckpointLoaderSimple: { input: { required: { ckpt_name: [['v1-5-pruned-emaonly.safetensors']] } } },
        CLIPTextEncode: { input: { required: { text: ['STRING'] } } },
        EmptyLatentImage: { input: { required: { width: ['INT'], height: ['INT'] } } },
        KSampler: { input: { required: { seed: ['INT'] } } },
        VAEDecode: { input: { required: { samples: ['LATENT'] } } },
        SaveImage: { input: { required: { images: ['IMAGE'] } } },
      };
      if (!Object.hasOwn(table, node)) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify({ [node]: table[node] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const malformed = (await call('studio_preflight_backend', {
      backendId: 'local_proxy', workflowId: 'starter_t2i',
    })).structuredContent;
    expect(malformed).toMatchObject({
      ready: false,
      partial_refresh: true,
      indeterminate_checks: expect.arrayContaining([expect.stringContaining('LoraLoader'), expect.stringContaining('UNETLoader')]),
    });
    expect((await call('studio_list_characters', { backendId: 'local_proxy' })).structuredContent.items)
      .toEqual([expect.objectContaining({ name: '星灯旅人', synced: true })]);

    // P2-R02: LoraLoaderModelOnly uses its own choices; starter style with override_loras: [] applies across workflows.
    await call('studio_import_comfy_api', {
      id: 'model_only_lora_wf', name: 'ModelOnly LoRA 图', engine_id: 'universal_comfy',
      node_mapping: { prompt_node_id: '2', prompt_field: 'text', save_node_id: '4' },
      raw_api_json: JSON.stringify({
        '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'v1-5-pruned-emaonly.safetensors' } },
        '2': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'portrait' } },
        '3': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['1', 0], lora_name: 'only_model_lora.safetensors', strength_model: 1 } },
        '4': { class_type: 'SaveImage', inputs: { images: ['2', 0], filename_prefix: 'Studio' } },
      }),
    });
    await call('studio_save_style', {
      style: {
        id: 'style_french_watercolor', name: '法式水彩与钢笔淡彩', engine_id: 'universal_comfy', workflow_id: 'starter_t2i',
        default_aspect: '3:2', enable_trigger: false, tags: ['水彩'], prompt_guide: '', override_loras: [],
      },
      overwrite: true,
    });
    mockObjectInfo({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [['v1-5-pruned-emaonly.safetensors']] } } },
      LoraLoader: { input: { required: { lora_name: [['unrelated.safetensors']] } } },
      LoraLoaderModelOnly: { input: { required: { lora_name: [['only_model_lora.safetensors']] } } },
      CLIPTextEncode: { input: { required: { text: ['STRING'] } } },
      SaveImage: { input: { required: { images: ['IMAGE'] } } },
    });
    expect((await call('studio_preflight_backend', {
      backendId: 'local_proxy', workflowId: 'model_only_lora_wf',
    })).structuredContent).toMatchObject({ ready: true, missing_loras: [] });
    mockObjectInfo({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [['v1-5-pruned-emaonly.safetensors']] } } },
      LoraLoader: { input: { required: { lora_name: [['unrelated.safetensors']] } } },
      LoraLoaderModelOnly: { input: { required: { lora_name: [['other.safetensors']] } } },
      CLIPTextEncode: { input: { required: { text: ['STRING'] } } },
      SaveImage: { input: { required: { images: ['IMAGE'] } } },
    });
    expect((await call('studio_preflight_backend', {
      backendId: 'local_proxy', workflowId: 'model_only_lora_wf', styleId: 'style_french_watercolor',
    })).structuredContent).toMatchObject({ ready: true, missing_loras: [] });

    // P2-01: template workflow missing required nodes + >24 custom nodes + explicit unknown workflowId.
    await call('studio_install_preset_pack', { packId: 'krea2_advanced' });
    mockObjectInfo({
      UNETLoader: { input: { required: { unet_name: [['Krea-2/krea2_turbo_int8_convrot.safetensors']] } } },
      CLIPLoader: { input: { required: { clip_name: [['Krea-2/qwen3vl_4b_fp8_scaled.safetensors']] } } },
      VAELoader: { input: { required: { vae_name: [['Qwen/qwen_image_vae.safetensors']] } } },
      LoraLoader: { input: { required: { lora_name: [[]] } } },
      CLIPTextEncode: { input: { required: { text: ['STRING'] } } },
      EmptyLatentImage: { input: { required: { width: ['INT'] } } },
      KSampler: { input: { required: { seed: ['INT'] } } },
      VAEDecodeTiled: { input: { required: { samples: ['LATENT'] } } },
      SaveImage: { input: { required: { images: ['IMAGE'] } } },
    });
    const templateMissingNodes = (await call('studio_preflight_backend', {
      backendId: 'local_proxy', workflowId: 'krea2_raw',
    })).structuredContent;
    expect(templateMissingNodes).toMatchObject({
      ready: false,
      missing_nodes: expect.arrayContaining(['ConditioningZeroOut', 'LatentUpscaleBy', 'KSamplerAdvanced']),
    });

    const largeGraph: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {
      '1': { class_type: 'CLIPTextEncode', inputs: { text: 'hello' } },
      '2': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'Studio' } },
    };
    for (let i = 1; i <= 25; i++) largeGraph[String(i + 10)] = { class_type: `ExtraCustomNode${i}`, inputs: {} };
    await call('studio_import_comfy_api', {
      id: 'huge_nodes_wf', name: '25 节点图', engine_id: 'universal_comfy',
      node_mapping: { prompt_node_id: '1', prompt_field: 'text', save_node_id: '2' },
      raw_api_json: JSON.stringify(largeGraph),
    });
    const extraTable: Record<string, unknown> = {
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [['v1-5-pruned-emaonly.safetensors']] } } },
      LoraLoader: { input: { required: { lora_name: [[]] } } },
      CLIPTextEncode: { input: { required: { text: ['STRING'] } } },
      SaveImage: { input: { required: { images: ['IMAGE'] } } },
    };
    for (let i = 1; i <= 24; i++) extraTable[`ExtraCustomNode${i}`] = { input: { required: {} } };
    mockObjectInfo(extraTable);
    const overCap = (await call('studio_preflight_backend', {
      backendId: 'local_proxy', workflowId: 'huge_nodes_wf',
    })).structuredContent;
    expect(overCap).toMatchObject({
      ready: false,
      indeterminate_checks: [expect.stringContaining('ExtraCustomNode25')],
    });
    expect(await client.callTool({ name: 'studio_preflight_backend', arguments: { backendId: 'local_proxy', workflowId: 'missing_wf' } }))
      .toMatchObject({ isError: true, structuredContent: { error: { code: 'unknown_workflow' } } });

    // P2-04 & P2-R03: tiered budget retains unprefixed selected character even when local scan is unavailable and thousands of LoRAs precede it.
    await call('studio_update_settings', { settings: { local_loras_dir: '' } });
    const hugeLoras = [
      ...Array.from({ length: 3500 }, (_, i) => `packs/bulk_style_lora_entry_${String(i).padStart(4, '0')}.safetensors`),
      'Original/UnprefixedHero.safetensors',
    ];
    mockObjectInfo({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [['v1-5-pruned-emaonly.safetensors']] } } },
      LoraLoader: { input: { required: { lora_name: [hugeLoras] } } },
      CLIPTextEncode: { input: { required: { text: ['STRING'] } } },
      EmptyLatentImage: { input: { required: { width: ['INT'], height: ['INT'] } } },
      KSampler: { input: { required: { seed: ['INT'] } } },
      VAEDecode: { input: { required: { samples: ['LATENT'] } } },
      SaveImage: { input: { required: { images: ['IMAGE'] } } },
    });
    const truncated = (await call('studio_preflight_backend', {
      backendId: 'local_proxy', workflowId: 'starter_t2i', characters: ['Original/UnprefixedHero.safetensors'],
    })).structuredContent;
    expect(truncated).toMatchObject({ ready: true, inventory_truncated: true });
    expect((await call('studio_bootstrap')).structuredContent).toMatchObject({
      inventory: { character_loras: expect.arrayContaining(['Original/UnprefixedHero.safetensors']) },
    });
    await call('studio_update_settings', { settings: { local_loras_dir: temp() } });
    await writeFile(join(loraRoot, '尾号选中角色.safetensors'), 'weights', 'utf8');

    // P2-03: changing the HTTP endpoint invalidates stale remote inventory immediately.
    await call('studio_save_backend', {
      backend: { id: 'local_proxy', name: '反代 ComfyUI', type: 'http_comfy', enabled: true, base_url: 'https://studio.test/comfy-v2/' },
    });
    expect((await call('studio_bootstrap')).structuredContent).toMatchObject({
      inventory: { core_models: [], style_loras: [], character_loras: [] },
    });
    expect((await call('studio_list_characters', { backendId: 'local_proxy' })).structuredContent.items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: '尾号选中角色', synced: false })]));

    // P2-03: endpoint change in flight rejects committing stale preflight inventory.
    let switchedDuringFetch = false;
    fetchImpl.mockImplementation(async (input) => {
      if (!switchedDuringFetch) {
        switchedDuringFetch = true;
        await call('studio_save_backend', {
          backend: { id: 'local_proxy', name: '反代 ComfyUI', type: 'http_comfy', enabled: true, base_url: 'https://studio.test/comfy-v3/' },
        });
      }
      const node = decodeURIComponent(new URL(String(input)).pathname.split('/object_info/')[1]);
      return new Response(JSON.stringify({ [node]: { input: { required: { ckpt_name: [['v1-5-pruned-emaonly.safetensors']] } } } }), { status: 200 });
    });
    expect(await client.callTool({ name: 'studio_preflight_backend', arguments: { backendId: 'local_proxy' } }))
      .toMatchObject({ isError: true, structuredContent: { error: { code: 'backend_changed' } } });

    await call('studio_update_settings', { settings: { active_backend_id: 'colab_tunnel' } });
    expect(await client.callTool({ name: 'studio_preflight_backend', arguments: { backendId: 'colab_tunnel' } }))
      .toMatchObject({ isError: true, structuredContent: { error: { code: 'placeholder_url' } } });

    await call('studio_update_settings', { settings: { active_backend_id: 'colab_direct' } });
    expect(await client.callTool({ name: 'studio_preflight_backend', arguments: { backendId: 'colab_direct' } }))
      .toMatchObject({ isError: true, structuredContent: { error: { code: 'colab_not_ready' } } });

    // P1-R04: colab_direct inventory is instance-local and scoped to the live runtime endpoint; shared-store or older-runtime entries are never inherited.
    const persistedStore = new StudioStore(temp());
    await persistedStore.updateInventory((draft) => {
      draft.colab_direct = {
        core_models: ['Krea-2/krea2_turbo_int8_convrot.safetensors'],
        style_loras: [],
        character_loras: ['角色lora/原创/星灯旅人.safetensors'],
      };
    });
    expect((await call('studio_bootstrap')).structuredContent).toMatchObject({
      inventory: { core_models: [], style_loras: [], character_loras: [] },
    });
    expect((await call('studio_list_characters', { backendId: 'colab_direct' })).structuredContent.items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: '星灯旅人', synced: false })]));

    const { registry: scopedRegistry, remoteInventory: sharedDiskInv } = await persistedStore.initialize();
    const localInvA = {
      core_models: ['Krea-2/krea2_turbo_int8_convrot.safetensors'],
      style_loras: [],
      character_loras: ['角色lora/原创/当前运行时角色.safetensors'],
    };
    const boundA = new Map([['colab_direct', { endpoint: 'http://127.0.0.1:41001', inventory: localInvA }]]);
    // Same live endpoint returns this instance's inventory (ignoring stale shared disk entry).
    expect(scopeColabInventory(scopedRegistry.backends, { colab_direct: 'http://127.0.0.1:41001' }, boundA, sharedDiskInv))
      .toHaveProperty('colab_direct.character_loras', ['角色lora/原创/当前运行时角色.safetensors']);
    // Replaced runtime endpoint or stopped runtime drops Colab inventory completely.
    expect(scopeColabInventory(scopedRegistry.backends, { colab_direct: 'http://127.0.0.1:41002' }, boundA, sharedDiskInv))
      .not.toHaveProperty('colab_direct');
    expect(scopeColabInventory(scopedRegistry.backends, {}, boundA, sharedDiskInv))
      .not.toHaveProperty('colab_direct');
  });
});
