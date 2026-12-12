import type { App } from '@modelcontextprotocol/ext-apps';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { emptyBackendInventory, createDefaultRegistry } from '../../server/src/defaults.js';
import { applySavedSettings, readConfirmedBackend } from '../src/App';
import type { StudioClient } from '../src/lib/client';
import type { StudioBootstrap, StudioHealth } from '../src/lib/contracts';
import { attachOrder, hostActions, isUnsupportedAction, sendOrder } from '../src/lib/host';
import { buildOrder, defaultAspect, initialOrder } from '../src/lib/order';
import { ThumbnailQueue } from '../src/lib/thumbnails';
import { CreateTab } from '../src/tabs/CreateTab';

function bootstrap(): StudioBootstrap {
  const registry = createDefaultRegistry();
  const legacy = { type: 'colab_drive', name: '旧版 Colab', id: 'colab_drive', enabled: true, drive_models_root: '/drive/models' } as const;
  registry.backends.push(legacy);
  registry.settings.active_backend_id = legacy.id;
  return {
    registry,
    active_backend: legacy,
    backend_status: null,
    inventory: emptyBackendInventory(),
    counts: { backends: registry.backends.length, engines: registry.engines.length, styles: registry.styles.length, workflows: registry.workflows.length },
  };
}

const call = vi.fn<StudioClient>();

function renderCreate(data: StudioBootstrap, options: {
  inventoryStale?: boolean;
  host?: ReturnType<typeof hostActions>;
  draft?: ReturnType<typeof initialOrder>;
  health?: StudioHealth;
} = {}) {
  return renderToStaticMarkup(createElement(CreateTab, {
    data, health: options.health, draft: options.draft ?? initialOrder(data.registry), setDraft: vi.fn(), call, queue: new ThumbnailQueue(call),
    host: options.host ?? hostActions({ message: {} }), saveSettings: vi.fn(), copy: vi.fn(), onSubmit: vi.fn(),
    inventoryStale: options.inventoryStale ?? false, backendChanging: false, refreshing: false, retryBootstrap: vi.fn(),
    probeBackend: vi.fn(), openLaunchPage: vi.fn(), onBackendAction: vi.fn(),
  }));
}

describe('backend switch recovery', () => {
  it('uses committed settings while withholding ordering until the backend inventory is refreshed', () => {
    const data = bootstrap();
    const settings = { ...data.registry.settings, active_backend_id: 'manual' };
    const snapshot = applySavedSettings({ data, inventoryStale: false }, settings);
    expect(snapshot.data.registry.settings).toEqual(settings);
    expect(snapshot.inventoryStale).toBe(true);
    expect(snapshot.data.active_backend.id).toBe('colab_drive');

    const html = renderCreate(snapshot.data, { inventoryStale: snapshot.inventoryStale });
    expect(html).toContain('<option value="manual" selected="">提示词与配方模式（零显卡开箱）</option>');
    expect(html).toContain('重试刷新');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>)[\s\S])*一键输出提示词与配方<\/button>/);

    const refreshed = { ...snapshot.data, active_backend: data.registry.backends[0] };
    expect(renderCreate(refreshed)).not.toContain('重试刷新');
    expect(buildOrder(initialOrder(refreshed.registry), refreshed.registry, [])?.payload.studio_order_v1.backend_id).toBe('manual');
  });
});

describe('backend controls', () => {
  it('uses a fresh bootstrap to reject a stop confirmation after the active backend switches', async () => {
    const refreshed = bootstrap();
    refreshed.registry.settings.active_backend_id = 'manual';
    refreshed.active_backend = refreshed.registry.backends.find(({ id }) => id === 'manual')!;
    const refresh = vi.fn().mockResolvedValue(refreshed);
    await expect(readConfirmedBackend('colab_drive', refresh)).rejects.toThrow('活动后端已切换，已取消停止算力。');
    expect(refresh).toHaveBeenCalledOnce();
    await expect(readConfirmedBackend('manual', refresh)).resolves.toEqual(refreshed.active_backend);
  });

  it('places status and global lifecycle actions between the selectors and the style library', () => {
    const data = bootstrap();
    data.active_backend.launch_url = 'https://example.test/launch';
    data.backend_status = { status: 'running', summary: '正在运行', burn_rate: '1.00/hr', source: 'agent', updated_at: '2026-12-09T06:30:00.000Z' };
    const html = renderCreate(data, { host: hostActions({ openLinks: {}, message: {} }, { surface: 'global' }) });
    expect(html).toMatch(/执行后端[\s\S]+正在运行[\s\S]+在新对话中查看停机指引[\s\S]+画风卡片/);
    expect(html).toContain('打开启动页');
    expect(html).toContain('在新对话中检查/预热');
    expect(html).toContain('1.00/hr');
    expect(html).toMatch(/<time\b[^>]*\bdatetime="2026-12-09T06:30:00.000Z"/i);
    expect(html).not.toContain('确认停止当前后端算力');
  });

  it('shows direct probe for disabled HTTP backends and withholds stop for manual backends', () => {
    const data = bootstrap();
    const http = { id: 'http', name: 'HTTP', type: 'http_comfy', enabled: false, base_url: 'http://localhost:8188' } as const;
    data.registry.backends.push(http);
    data.registry.settings.active_backend_id = http.id;
    const disabled = renderCreate({ ...data, active_backend: http });
    expect(disabled).toMatch(/<button(?=[^>]*disabled="")[^>]*>[^<]*在线探测<\/button>/);
    expect(disabled).not.toContain('打开启动页');
    data.registry.settings.active_backend_id = 'manual';
    const manual = renderCreate({ ...data, active_backend: data.registry.backends.find(({ id }) => id === 'manual')! }, { health: {
      output_dir_available: false, local_loras_dir_available: false, k2_plugin_dir_available: false,
    } });
    expect(manual).toContain('一键输出提示词与配方');
    expect(manual).toContain('无需算力');
    expect(manual).not.toContain('检查/预热');
    expect(manual).not.toContain('目录不可用');
    expect(manual).not.toContain('停止算力');
  });

  it('does not offer a launch action for a credentialed link from an older host', () => {
    const data = bootstrap();
    data.active_backend.launch_url = 'https://user:pass@example.test/launch';
    expect(renderCreate(data)).not.toContain('打开启动页');
  });
});

describe('host routing and capabilities', () => {
  it('forces a new conversation for global Studio even when the preference is false', async () => {
    const host = hostActions({ message: {} }, { surface: 'global' });
    const html = renderCreate(bootstrap(), { host });
    expect(html).toContain('在新对话中润色并生图');
    expect(html).toContain('复制下单 JSON');
    expect(html).not.toContain('在新对话中生图');

    const sendMessage = vi.fn<App['sendMessage']>().mockResolvedValue({});
    await sendOrder({ sendMessage }, 'order', 'global', false);
    await sendOrder({ sendMessage }, 'order', 'aux_pane', false);
    await sendOrder({ sendMessage }, 'order', 'unknown', true);
    expect(sendMessage.mock.calls[0][0]).toHaveProperty(['_meta', 'com.google.antigravity/message', 'target'], 'new');
    expect(sendMessage.mock.calls[1][0]).not.toHaveProperty('_meta');
    expect(sendMessage.mock.calls[2][0]).toEqual(sendMessage.mock.calls[0][0]);
  });

  it('honors modality lists and only sends structured context when advertised', async () => {
    expect(hostActions({ message: { image: {} } }).canMessage).toBe(false);
    expect(hostActions({ message: { text: {} } }).canMessage).toBe(true);
    expect(hostActions({ message: {} }).canMessage).toBe(true);
    expect(hostActions({ updateModelContext: { image: {} } }).canAttach).toBe(false);
    const updateModelContext = vi.fn<App['updateModelContext']>().mockResolvedValue({});
    const order = { message: 'readable order with JSON', payload: { studio_order_v1: { backend_id: 'manual' } } };
    await attachOrder({ updateModelContext }, order, hostActions({ updateModelContext: { text: {} } }));
    await attachOrder({ updateModelContext }, order, hostActions({ updateModelContext: { text: {}, structuredContent: {} } }));
    await attachOrder({ updateModelContext }, order, hostActions({ updateModelContext: { structuredContent: {} } }));
    expect(updateModelContext.mock.calls.map(([params]) => params)).toEqual([
      { content: [{ type: 'text', text: order.message }] },
      { content: [{ type: 'text', text: order.message }], structuredContent: order.payload },
      { structuredContent: order.payload },
    ]);
  });

  it('keeps timeout and generic host errors separate from unsupported capabilities', () => {
    expect(isUnsupportedAction({ code: -32601 })).toBe(true);
    expect(isUnsupportedAction({ code: 'capability_not_supported' })).toBe(true);
    expect(isUnsupportedAction({ code: -32001, message: 'Request timed out' })).toBe(false);
    expect(isUnsupportedAction(new Error('宿主未能发送下单消息。'))).toBe(false);
  });
});

describe('custom engine aspects', () => {
  it('shows unsupported ratios disabled, falls back from unsupported defaults and rejects invalid orders', () => {
    const data = bootstrap();
    const workflow = data.registry.workflows[0];
    const engine = data.registry.engines.find(({ id }) => id === workflow.engine_id)!;
    engine.aspect_resolutions = { '7:5': [1400, 1000] };
    expect(defaultAspect(workflow, engine.aspect_resolutions)).toBe('7:5');
    const draft = initialOrder(data.registry);
    expect(draft.aspect).toBe('7:5');
    expect(buildOrder({ ...draft, aspect: '16:9' }, data.registry, [])).toBeNull();
    expect(buildOrder(draft, data.registry, [])?.payload.studio_order_v1.aspect).toBe('7:5');
    const html = renderCreate(data, { draft });
    expect(html).toMatch(/<button(?=[^>]*class="aspect")(?=[^>]*disabled="")[^>]*><strong>16:9<\/strong>/);
    expect(html).toMatch(/<button(?=[^>]*class="aspect")(?![^>]*disabled="")[^>]*><strong>7:5<\/strong>/);

    engine.aspect_resolutions = {};
    expect(buildOrder({ ...draft, aspect: '16:9' }, data.registry, [])?.payload.studio_order_v1.aspect).toBe('16:9');
  });
});
