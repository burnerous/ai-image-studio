import type { App } from '@modelcontextprotocol/ext-apps';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { emptyBackendInventory, createDefaultRegistry } from '../../server/src/defaults.js';
import { applyGalleryReuse, applySavedSettings, readConfirmedBackend } from '../src/App';
import { commitInlineHttpUrl } from '../src/components/BackendControls';
import { getHttpReadinessItems, GuideDrawer, shouldShowOnboardingCard } from '../src/components/Onboarding';
import type { StudioClient } from '../src/lib/client';
import type { StudioBootstrap, StudioHealth } from '../src/lib/contracts';
import { attachOrder, hostActions, isUnsupportedAction, sendOrder } from '../src/lib/host';
import { buildOrder, defaultAspect, initialOrder } from '../src/lib/order';
import { ThumbnailQueue } from '../src/lib/thumbnails';
import { CreateTab, resolveAdvancedOpen } from '../src/tabs/CreateTab';
import { GalleryEmptyState } from '../src/tabs/GalleryTab';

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
  readinessDismissed?: boolean;
} = {}) {
  return renderToStaticMarkup(createElement(CreateTab, {
    data, health: options.health, draft: options.draft ?? initialOrder(data.registry), setDraft: vi.fn(), call, queue: new ThumbnailQueue(call),
    host: options.host ?? hostActions({ message: {} }), saveSettings: vi.fn(), saveBackend: vi.fn(), copy: vi.fn(), onSubmit: vi.fn(),
    inventoryStale: options.inventoryStale ?? false, backendChanging: false, refreshing: false, retryBootstrap: vi.fn().mockResolvedValue(true),
    probeBackend: vi.fn(), openLaunchPage: vi.fn(), onBackendAction: vi.fn(),
    readinessDismissed: options.readinessDismissed,
  }));
}

it('routes direct Colab to native controls rather than the notebook or agent actions', () => {
  const data = bootstrap();
  const direct = data.registry.backends.find(backend => backend.type === 'colab_direct')!;
  data.registry.settings.active_backend_id = direct.id;
  data.active_backend = direct;
  const html = renderCreate(data);
  expect(html).toContain('Colab 运行控制');
  expect(html).toContain('运行抽屉');
  expect(html).not.toMatch(/后端状态与控制|trycloudflare|检查\/预热/);
});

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

  it('distinguishes http_probe reachability pill from agent ready pill', () => {
    const data = bootstrap();
    const http = { id: 'http', name: 'HTTP', type: 'http_comfy', enabled: true, base_url: 'http://localhost:8188' } as const;
    data.registry.backends.push(http);
    data.registry.settings.active_backend_id = http.id;
    const probed = renderCreate({
      ...data,
      active_backend: http,
      backend_status: { status: 'ready', summary: 'ComfyUI 服务可达 · HTTP 200 · 12ms（未校验模型）', source: 'http_probe', updated_at: '2026-12-13T00:00:00.000Z' },
    });
    expect(probed).toMatch(/<span class="backend-pill" data-status="ready">服务可达<\/span>/);
    const agentReady = renderCreate({
      ...data,
      active_backend: http,
      backend_status: { status: 'ready', summary: '已就绪', source: 'agent', updated_at: '2026-12-13T00:00:00.000Z' },
    });
    expect(agentReady).toMatch(/<span class="backend-pill" data-status="ready">已就绪<\/span>/);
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

describe('onboarding and readiness guidance', () => {
  function freshBootstrap(): StudioBootstrap {
    const registry = createDefaultRegistry();
    return {
      registry,
      active_backend: registry.backends[0],
      backend_status: null,
      inventory: emptyBackendInventory(),
      counts: { backends: registry.backends.length, engines: registry.engines.length, styles: registry.styles.length, workflows: registry.workflows.length },
    };
  }

  it('shows starter onboarding, collapses manual advanced controls and optional character picker for fresh installs', () => {
    const data = freshBootstrap();
    expect(shouldShowOnboardingCard(data.registry)).toBe(true);
    const html = renderCreate(data);
    expect(html).toContain('本身不自带免费显卡');
    expect(html).toContain('填入一条示例灵感试试');
    expect(html).toContain('切到 Colab 一键直连');
    expect(html).toContain('出图前请确认所选工作流及其模型已就绪');
    expect(html).toContain('启用 HTTP 后端并探测连通性');
    expect(html).toContain('展开底模与工作流（进阶）');
    expect(html).not.toContain('底模引擎');
    expect(html).toContain('未配置本地角色 LoRA 目录，不影响正常输出提示词或直接生图');
    expect(html).toContain('高级参数（Seed / 负向提示词）');
    expect(html).not.toContain('恢复随机');

    data.registry.settings.onboarding_dismissed = true;
    expect(shouldShowOnboardingCard(data.registry)).toBe(false);
    expect(renderCreate(data)).not.toContain('先选你的玩法，1 分钟上手');

    data.registry.settings.onboarding_dismissed = false;
    data.registry.settings.active_backend_id = 'colab_tunnel';
    expect(shouldShowOnboardingCard(data.registry)).toBe(false);
  });

  it('computes actionable readiness items for Colab and hides them once configured and ready', () => {
    const data = freshBootstrap();
    const colab = data.registry.backends.find(({ id }) => id === 'colab_tunnel')!;
    data.registry.settings.active_backend_id = colab.id;
    data.active_backend = colab;

    const initialItems = getHttpReadinessItems({
      backend: colab,
      registry: data.registry,
      health: { output_dir_available: false, local_loras_dir_available: false, k2_plugin_dir_available: false },
      snapshot: null,
      workflowId: 'starter_t2i',
    });
    expect(initialItems.map(({ id }) => id)).toEqual(['placeholder_url', 'output_dir', 'krea2_pack']);

    const colabHtml = renderCreate(data, {
      health: { output_dir_available: false, local_loras_dir_available: false, k2_plugin_dir_available: false },
    });
    expect(colabHtml).toContain('一键创建目录');
    expect(colabHtml).toContain('去导入 Krea-2 预设包');
    expect(colabHtml).toContain('保存地址');
    expect(colabHtml).not.toContain('模型预检');
    expect(colabHtml).toContain('待完成的基础设置');
    expect(colabHtml).toContain('出图前还需确认所选工作流及其模型已就绪');
    expect(colabHtml).toContain('aria-label="关闭待完成的基础设置提示"');

    const dismissedHtml = renderCreate(data, {
      health: { output_dir_available: false, local_loras_dir_available: false, k2_plugin_dir_available: false },
      readinessDismissed: true,
    });
    expect(dismissedHtml).not.toContain('待完成的基础设置');
    expect(dismissedHtml).not.toContain('输出目录不可用');

    if (colab.type === 'http_comfy') colab.base_url = 'https://demo-run.trycloudflare.com';
    data.registry.engines.push({ id: 'krea2_turbo', name: 'Krea 2 Turbo (INT8)', family: 'krea2', core_models: {}, aspect_resolutions: { '1:1': [1024, 1024] } });
    data.registry.workflows.push({ id: 'krea2_standard_api', name: 'Krea 2 Turbo 标准 API（无 LoRA）', engine_id: 'krea2_turbo', mode: 'template', preset_key: 'raw' });

    const needSwitch = getHttpReadinessItems({
      backend: colab,
      registry: data.registry,
      health: { output_dir_available: true, local_loras_dir_available: false, k2_plugin_dir_available: false },
      snapshot: null,
      workflowId: 'starter_t2i',
    });
    expect(needSwitch.map(({ id }) => id)).toEqual(['colab_workflow', 'probe']);
    const probeDetail = needSwitch.find(({ id }) => id === 'probe')?.detail ?? '';
    expect(probeDetail).toContain('不含模型依赖校验');
    expect(probeDetail).not.toContain('即可直接下单生图');
    expect(renderCreate(data, {
      health: { output_dir_available: true, local_loras_dir_available: false, k2_plugin_dir_available: false },
    })).toContain('不含模型依赖校验');
    const configuredColabHtml = renderCreate(data, {
      health: { output_dir_available: true, local_loras_dir_available: false, k2_plugin_dir_available: false },
    });
    expect(configuredColabHtml).toContain('模型预检');
    expect(configuredColabHtml).toContain('改地址');

    const withSeedHtml = renderCreate(freshBootstrap(), {
      draft: { ...initialOrder(freshBootstrap().registry), seed: '42', negativePrompt: 'blurry' },
    });
    expect(withSeedHtml).toContain('恢复随机');
    expect(withSeedHtml).toContain('value="42"');

    const invalidSeedHtml = renderCreate(freshBootstrap(), {
      draft: { ...initialOrder(freshBootstrap().registry), seed: '9007199254740992' },
    });
    expect(invalidSeedHtml).toContain('Seed 超出安全整数上限');

    const ready = getHttpReadinessItems({
      backend: colab,
      registry: data.registry,
      health: { output_dir_available: true, local_loras_dir_available: false, k2_plugin_dir_available: false },
      snapshot: { status: 'ready', summary: 'HTTP 200', source: 'http_probe', updated_at: '2026-12-13T00:00:00.000Z' },
      workflowId: 'krea2_standard_api',
    });
    expect(ready).toEqual([]);
  });

  it('renders the guide drawer and manual gallery guidance copy', () => {
    const guideHtml = renderToStaticMarkup(createElement(GuideDrawer, {
      onboardingDismissed: true, onClose: vi.fn(), onOpenManage: vi.fn(), onReopenOnboarding: vi.fn(),
    }));
    expect(guideHtml).toContain('四个核心概念');
    expect(guideHtml).toContain('在创作页重新显示新手起步卡');

    const galleryHtml = renderToStaticMarkup(createElement(GalleryEmptyState, {
      hasFilters: false, manual: true, outputDir: 'D:/Outputs', openManage: vi.fn(),
    }));
    expect(galleryHtml).toContain('当前处于「提示词与配方模式」');
    expect(galleryHtml).toContain('去配置出图后端');
  });

  it('notifies with a combined warning when reusing a gallery item whose workflow was deleted', () => {
    const data = freshBootstrap();
    const setDraft = vi.fn();
    const changeTab = vi.fn();
    const notify = vi.fn();
    const { recipe, notice } = applyGalleryReuse(
      {
        filename: 'missing.png',
        path: 'D:/Outputs/missing.png',
        mtimeMs: 1,
        size: 100,
        meta: { workflow_id: 'deleted_wf', style_id: 'style_french_watercolor', char: 'Unknown' },
      },
      data.registry,
      [],
      false,
      { setDraft, changeTab, notify },
    );
    expect(recipe.workflowMissing).toBe(true);
    expect(notice.isWarning).toBe(true);
    expect(setDraft).toHaveBeenCalledOnce();
    expect(changeTab).toHaveBeenCalledWith('create');
    expect(notify).toHaveBeenCalledExactlyOnceWith(notice.message, true);
    expect(notice.message).toContain('历史工作流未注册，无法恢复历史画风');
    expect(notice.message).not.toContain('已载入作品配方');
  });

  it('surfaces inline HTTP URL save errors cleanly without unhandled rejections (P3-01)', async () => {
    const httpBackend = {
      id: 'colab_tunnel', name: 'Colab Tunnel', type: 'http_comfy' as const, enabled: true,
      base_url: 'https://replace-with-your-colab-tunnel.invalid',
    };
    const saveFail = vi.fn().mockRejectedValue(new Error('磁盘写入失败'));
    await expect(commitInlineHttpUrl(httpBackend, 'not-a-url', saveFail)).resolves.toMatchObject({ ok: false, error: expect.stringContaining('有效 HTTP') });
    await expect(commitInlineHttpUrl(httpBackend, 'https://demo.invalid', saveFail)).resolves.toMatchObject({ ok: false, error: expect.stringContaining('占位域名') });
    await expect(commitInlineHttpUrl(httpBackend, 'https://real-tunnel.example/comfy/', saveFail)).resolves.toEqual({ ok: false, error: '磁盘写入失败' });
    expect(saveFail).toHaveBeenCalledExactlyOnceWith({ ...httpBackend, base_url: 'https://real-tunnel.example/comfy/' });
  });

  it('allows collapsing advanced parameters after values are populated (P3-02)', () => {
    // Auto-opens on empty -> populated transition (e.g. gallery reuse)
    expect(resolveAdvancedOpen(false, false, true)).toBe(true);
    // Stays collapsed when user manually collapses while values remain populated
    expect(resolveAdvancedOpen(false, true, true)).toBe(false);
    // Stays open when user manually opened with no values
    expect(resolveAdvancedOpen(true, false, false)).toBe(true);
  });
});
