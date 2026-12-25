import { describe, expect, it, vi } from 'vitest';
import { createDefaultRegistry } from '../../server/src/defaults.js';
import { mergePresetPack } from '../../server/src/presets-pack.js';
import { createStudioClient, installPresetPack, listPresetPacks, readToolResult } from '../src/lib/client';
import type { CharacterEntry, GalleryDetail, PreflightResult, ThumbnailResult } from '../src/lib/contracts';
import { hostActions, openExternalLink, openOriginalInSidePane, sendBackendAction, sendOrder, toFileUri } from '../src/lib/host';
import { buildBackendAction, buildOrder, initialOrder, parseOrderSeed, selectStyle } from '../src/lib/order';
import { createPreflightCoordinator } from '../src/lib/preflight';
import type { PreflightViewState } from '../src/lib/preflight';
import { galleryToOrder, galleryToStyle, reuseNotice } from '../src/lib/recipes';
import { fetchThumbnailBatches, ThumbnailQueue } from '../src/lib/thumbnails';
import type { StudioClient } from '../src/lib/client';

const mainCharacter: CharacterEntry = {
  name: '星灯旅人', category: '原创故事', lora_rel: '角色lora/原创故事/星灯旅人.safetensors',
  trigger_words: ['starlantern'], trigger_summary: 'starlantern', preview_path: null, synced: true,
};

function withKreaPack() {
  const registry = createDefaultRegistry();
  mergePresetPack(registry, 'krea2_advanced', false);
  return registry;
}

describe('studio_order_v1', () => {
  it('serializes the complete order and Chinese summary with current backend sync status', () => {
    const registry = withKreaPack();
    registry.settings.active_backend_id = 'http_comfy_local';
    registry.backends.find(({ id }) => id === 'http_comfy_local')!.enabled = true;
    const order = buildOrder({
      ...initialOrder(registry), engineId: 'krea2_turbo', workflowId: 'krea2_graphic', styleId: 'style_pioneer_poster',
      characters: [{ name: mainCharacter.name, lora_rel: mainCharacter.lora_rel, strength: 0.8 }],
      aspect: '4:5', count: 2, preGenAsk: true, idea: '  标题写 STARLANTERN  ',
    }, registry, ['角色lora\\原创故事\\星灯旅人.safetensors']);
    const expected = {
      studio_order_v1: {
        backend_id: 'http_comfy_local', engine_id: 'krea2_turbo', workflow_id: 'krea2_graphic',
        style_id: 'style_pioneer_poster',
        characters: [{ name: '星灯旅人', lora_rel: '角色lora/原创故事/星灯旅人.safetensors', strength: 0.8, synced_on_backend: true }],
        aspect: '4:5', count: 2, pre_gen_ask: true, user_idea: '标题写 STARLANTERN',
      },
    };
    expect(order?.payload).toEqual(expected);
    expect(order?.json).toBe(JSON.stringify(expected));
    expect(order?.summary).toBe('日系先锋平面海报 · 星灯旅人 · 4:5 · 2 张');
    expect(order?.message).toContain('生成前先追问 2–3 个细节');
    expect(order?.message?.split('\n').at(-2)).toBe(order?.json);
  });

  it('supports a character-free order, clears an incompatible style, and rejects a missing workflow', () => {
    const registry = withKreaPack();
    const draft = initialOrder(registry);
    const order = buildOrder({ ...draft, styleId: 'style_pioneer_poster' }, registry, []);
    expect(order?.payload.studio_order_v1).toMatchObject({ style_id: null, characters: [] });
    expect(order?.summary).toContain('无角色');
    expect(buildOrder({ ...draft, workflowId: 'missing' }, registry, [])).toBeNull();
  });

  it('uses all six starters with manual recipes and a configured generic HTTP backend', () => {
    const registry = createDefaultRegistry();
    for (const backendId of ['manual', 'http_comfy_local']) {
      registry.settings.active_backend_id = backendId;
      registry.backends.find(({ id }) => id === backendId)!.enabled = true;
      for (const style of registry.styles) {
        const order = buildOrder({ ...initialOrder(registry), styleId: style.id, aspect: style.default_aspect }, registry, []);
        expect(order?.payload.studio_order_v1).toMatchObject({
          backend_id: backendId, style_id: style.id, engine_id: 'universal_comfy', workflow_id: 'starter_t2i', characters: [],
        });
        expect(order?.message).toContain(backendId === 'manual' ? '不提交生图任务' : '润色英文提示词并生图');
      }
    }
  });

  it('applies a starter style without switching away from a user-selected workflow or dropping it from the order', () => {
    const registry = withKreaPack();
    const engine = registry.engines.find(({ id }) => id === 'krea2_turbo')!;
    engine.aspect_resolutions = { '4:5': [800, 1000] };
    const current = { ...initialOrder(registry), engineId: engine.id, workflowId: 'krea2_standard_api', aspect: '4:5' };
    const starter = registry.styles.find(({ id }) => id === 'style_french_watercolor')!;
    const draft = selectStyle(current, starter, registry);
    expect(draft).toMatchObject({ engineId: engine.id, workflowId: current.workflowId, styleId: starter.id, aspect: '4:5' });
    expect(buildOrder(draft, registry, [])?.payload.studio_order_v1).toMatchObject({
      engine_id: engine.id, workflow_id: current.workflowId, style_id: starter.id, aspect: '4:5',
    });
    const advanced = registry.styles.find(({ id }) => id === 'style_auroral')!;
    expect(selectStyle(draft, advanced, registry)).toMatchObject({ engineId: engine.id, workflowId: advanced.workflow_id, styleId: advanced.id });
    expect(selectStyle({ ...current, workflowId: 'removed' }, starter, registry)).toMatchObject({
      engineId: starter.engine_id, workflowId: starter.workflow_id, styleId: starter.id, aspect: '3:2',
    });
  });

  it('validates safe integer seeds and serializes optional seed and negative_prompt without affecting default orders', () => {
    expect(parseOrderSeed('')).toEqual({ ok: true, value: null });
    expect(parseOrderSeed('0')).toEqual({ ok: true, value: 0 });
    expect(parseOrderSeed(String(Number.MAX_SAFE_INTEGER))).toEqual({ ok: true, value: Number.MAX_SAFE_INTEGER });
    expect(parseOrderSeed('9007199254740992').ok).toBe(false);
    expect(parseOrderSeed('-1').ok).toBe(false);
    expect(parseOrderSeed('12.5').ok).toBe(false);
    expect(parseOrderSeed('abc').ok).toBe(false);

    const registry = createDefaultRegistry();
    const base = initialOrder(registry);
    expect(buildOrder(base, registry, [])?.payload.studio_order_v1).not.toHaveProperty('seed');
    expect(buildOrder(base, registry, [])?.payload.studio_order_v1).not.toHaveProperty('negative_prompt');
    expect(buildOrder({ ...base, seed: '9007199254740992' }, registry, [])).toBeNull();

    const custom = buildOrder({ ...base, seed: '12345', negativePrompt: '  blurry, watermark  ' }, registry, []);
    expect(custom?.payload.studio_order_v1).toMatchObject({ seed: 12345, negative_prompt: 'blurry, watermark' });
    expect(custom?.summary).toContain('Seed 12345');
    expect(custom?.message).toContain('负向提示词：blurry, watermark');
  });

  it('restores safe gallery seeds and negative prompts and warns when an unsafe integer seed is reset', () => {
    const registry = withKreaPack();
    const restored = galleryToOrder({
      filename: 'ok.png', path: 'D:/Outputs/ok.png', mtimeMs: 1, size: 100,
      meta: { workflow_id: 'krea2_standard_api', engine_id: 'krea2_turbo', seed: 987654321, negative_prompt: 'lowres' },
    }, registry, []);
    expect(restored.draft).toMatchObject({ seed: '987654321', negativePrompt: 'lowres' });
    expect(restored.seedRestored).toBe(true);
    expect(restored.seedUnsafe).toBe(false);
    expect(reuseNotice(restored)).toEqual({
      message: '已载入作品配方（含原图 Seed，可在高级参数中清除以恢复随机）。',
      isWarning: false,
    });

    const unsafe = galleryToOrder({
      filename: 'big.png', path: 'D:/Outputs/big.png', mtimeMs: 1, size: 100,
      meta: { workflow_id: 'krea2_standard_api', engine_id: 'krea2_turbo', seed: '9007199254740992' },
    }, registry, []);
    expect(unsafe.draft.seed).toBe('');
    expect(unsafe.seedRestored).toBe(false);
    expect(unsafe.seedUnsafe).toBe(true);
    expect(reuseNotice(unsafe)).toMatchObject({
      isWarning: true,
      message: expect.stringContaining('超出安全整数范围'),
    });

    // P2-06: seed=0 (numeric & string) + Chinese negative_prompt end-to-end round trip.
    for (const rawSeed of [0, '0'] as const) {
      const zeroRoundTrip = galleryToOrder({
        filename: 'zero.png', path: 'D:/Outputs/zero.png', mtimeMs: 1, size: 100,
        meta: {
          workflow_id: 'krea2_standard_api',
          engine_id: 'krea2_turbo',
          seed: rawSeed,
          negative_prompt: '低画质，水印，多余的手指',
        },
      }, registry, []);
      expect(zeroRoundTrip.draft).toMatchObject({ seed: '0', negativePrompt: '低画质，水印，多余的手指' });
      expect(zeroRoundTrip.seedRestored).toBe(true);
      expect(zeroRoundTrip.seedUnsafe).toBe(false);
      const order = buildOrder(zeroRoundTrip.draft, registry, []);
      expect(order?.payload.studio_order_v1).toMatchObject({
        seed: 0,
        negative_prompt: '低画质，水印，多余的手指',
      });
      expect(order?.summary).toContain('Seed 0');
      expect(order?.message).toContain('负向提示词：低画质，水印，多余的手指');
    }
  });
});

describe('preflight client contract and async coordination', () => {
  const missingResult: PreflightResult = {
    backend_id: 'http_comfy_local',
    ready: false,
    summary: '预检未完全通过（缺 1 个底模）',
    latency_ms: 15,
    checked_at: '2026-12-25T00:00:00.000Z',
    counts: { core_models: 1, style_loras: 0, character_loras: 0, total_remote_loras: 0, discovered_core_models: 1 },
    inventory_truncated: false,
    partial_refresh: false,
    missing_nodes: [],
    missing_models: ['SDXL/missing.safetensors'],
    missing_loras: [],
    indeterminate_checks: [],
    available_checkpoints_sample: ['v1-5.safetensors'],
  };

  it('returns missing-dependency preflight results through createStudioClient without throwing (P1-01)', async () => {
    const callServerTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'Preflighted the ComfyUI backend and synced remote inventory.' }],
      structuredContent: missingResult,
    });
    const client = createStudioClient({ callServerTool });
    await expect(client('studio_preflight_backend', { backendId: 'http_comfy_local', workflowId: 'starter_t2i' }))
      .resolves.toEqual(missingResult);
  });

  it('aborts and ignores stale preflight responses on selection change, unmount, or failed bootstrap sync (P1-03, P2-05)', async () => {
    let resolveFirst!: (value: PreflightResult) => void;
    let firstSignal: AbortSignal | undefined;
    const states: PreflightViewState[] = [];
    const call = vi.fn<StudioClient>((_name, _args, options) => {
      firstSignal = options?.signal;
      return new Promise<PreflightResult>((resolve) => { resolveFirst = resolve; }) as never;
    });
    const retryBootstrap = vi.fn().mockResolvedValue(true);
    const refreshCharacters = vi.fn().mockResolvedValue(true);

    const coordinator = createPreflightCoordinator({
      call,
      retryBootstrap,
      refreshCharacters,
      onChange: (next) => states.push(next),
    });

    const pending = coordinator.run({ backendId: 'a', workflowId: 'w1', styleId: null, characters: [] });
    expect(states.at(-1)).toEqual({ running: true, result: null, error: '', syncWarning: '' });
    coordinator.invalidate();
    expect(firstSignal?.aborted).toBe(true);
    expect(states.at(-1)).toEqual({ running: false, result: null, error: '', syncWarning: '' });

    resolveFirst(missingResult);
    await pending;
    expect(retryBootstrap).not.toHaveBeenCalled();
    expect(refreshCharacters).not.toHaveBeenCalled();
    expect(states.at(-1)).toEqual({ running: false, result: null, error: '', syncWarning: '' });

    // P2-05: failed bootstrap refresh must not trigger stale character refresh and must surface syncWarning.
    const retryFailed = vi.fn().mockResolvedValue(false);
    const refreshAfterFail = vi.fn().mockResolvedValue(true);
    const failedStates: PreflightViewState[] = [];
    const coordinator2 = createPreflightCoordinator({
      call: vi.fn<StudioClient>().mockResolvedValue(missingResult as never),
      retryBootstrap: retryFailed,
      refreshCharacters: refreshAfterFail,
      onChange: (next) => failedStates.push(next),
    });
    await coordinator2.run({ backendId: 'a', workflowId: 'w1', styleId: null, characters: [] });
    expect(retryFailed).toHaveBeenCalledExactlyOnceWith({ silent: true, forceNew: true });
    expect(refreshAfterFail).not.toHaveBeenCalled();
    expect(failedStates.at(-1)?.syncWarning).toContain('刷新工作台配置失败');

    // P2-R04: failed character refresh after successful bootstrap must surface syncWarning.
    const charFailStates: PreflightViewState[] = [];
    const coordinatorCharFail = createPreflightCoordinator({
      call: vi.fn<StudioClient>().mockResolvedValue(missingResult as never),
      retryBootstrap: vi.fn().mockResolvedValue(true),
      refreshCharacters: vi.fn().mockResolvedValue(false),
      onChange: (next) => charFailStates.push(next),
    });
    await coordinatorCharFail.run({ backendId: 'a', workflowId: 'w1', styleId: null, characters: [] });
    expect(charFailStates.at(-1)?.syncWarning).toContain('刷新本地角色同步状态失败');

    // P1-R03: stale loaded character with synced=true must not mark synced_on_backend=true when authoritative inventory is empty.
    const emptyInvRegistry = withKreaPack();
    const orderWithEmptyInv = buildOrder({
      ...initialOrder(emptyInvRegistry),
      characters: [{ name: mainCharacter.name, lora_rel: mainCharacter.lora_rel, strength: 0.8 }],
    }, emptyInvRegistry, [], [mainCharacter]);
    expect(orderWithEmptyInv?.payload.studio_order_v1.characters).toEqual([
      expect.objectContaining({ lora_rel: mainCharacter.lora_rel, synced_on_backend: false }),
    ]);

    // Unmount (dispose) during in-flight preflight aborts and suppresses bootstrap/character refresh.
    let resolveUnmount!: (value: PreflightResult) => void;
    let unmountSignal: AbortSignal | undefined;
    const retryAfterUnmount = vi.fn().mockResolvedValue(true);
    const refreshAfterUnmount = vi.fn().mockResolvedValue(true);
    const coordinator3 = createPreflightCoordinator({
      call: vi.fn<StudioClient>((_name, _args, options) => {
        unmountSignal = options?.signal;
        return new Promise<PreflightResult>((resolve) => { resolveUnmount = resolve; }) as never;
      }),
      retryBootstrap: retryAfterUnmount,
      refreshCharacters: refreshAfterUnmount,
      onChange: () => {},
    });
    const unmountRun = coordinator3.run({ backendId: 'a', workflowId: 'w1', styleId: null, characters: [] });
    coordinator3.dispose();
    expect(unmountSignal?.aborted).toBe(true);
    resolveUnmount(missingResult);
    await unmountRun;
    expect(retryAfterUnmount).not.toHaveBeenCalled();
    expect(refreshAfterUnmount).not.toHaveBeenCalled();
  });
});

describe('MCP bridge', () => {
  it('opens only HTTP(S) links advertised by the host and reports copy fallback reasons', async () => {
    expect(hostActions({ openLinks: {} }).canOpenLinks).toBe(true);
    expect(hostActions({ openLinks: {} }, { capabilities: { openLinks: false } }).canOpenLinks).toBe(false);
    expect(hostActions({}).canOpenLinks).toBe(false);
    const url = 'https://example.test/launch';
    const openLink = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({ isError: true }).mockRejectedValueOnce({ code: -32601 });
    const app = { openLink };
    for (const invalid of ['javascript:alert(1)', 'file:///tmp/a', 'data:text/plain,test', 'http:example.test', '//example.test',
      'https://user:pass@example.test', 'http://user@example.test', 'https://:pass@example.test', 'builtin://covers/slide.webp']) {
      await expect(openExternalLink(invalid, app, true)).resolves.toEqual({ ok: false, reason: 'invalid_url' });
    }
    await expect(openExternalLink(url, app, false)).resolves.toEqual({ ok: false, reason: 'unsupported' });
    expect(openLink).not.toHaveBeenCalled();
    await expect(openExternalLink(url, app, true)).resolves.toEqual({ ok: true });
    expect(openLink).toHaveBeenCalledExactlyOnceWith({ url });
    await expect(openExternalLink(url, app, true)).resolves.toEqual({ ok: false, reason: 'failed' });
    await expect(openExternalLink(url, app, true)).resolves.toEqual({ ok: false, reason: 'unsupported' });
  });

  it('builds a read-only backend status action', () => {
    const command = buildBackendAction({ id: 'compute', type: 'colab_drive', name: '测试后端' }, 'status');
    expect(command.summary).toBe('请只读检查「测试后端」的当前状态。');
    expect(command.json).toBe('{"studio_backend_action_v1":{"action":"status","backend_id":"compute","backend_type":"colab_drive","backend_name":"测试后端"}}');
    expect(command.message.split('\n').at(-2)).toBe(command.json);
  });

  it.each(['warmup', 'stop'] as const)('builds a compact %s action and routes it to a new conversation in global view', async (action) => {
    const command = buildBackendAction({ id: 'compute', type: 'colab_drive', name: '测试后端' }, action);
    const expected = { studio_backend_action_v1: { action, backend_id: 'compute', backend_type: 'colab_drive', backend_name: '测试后端' } };
    expect(command.json).toBe(JSON.stringify(expected));
    expect(command.message).toContain(action === 'warmup' ? '检查并预热' : '停止');
    expect(command.message.split('\n').at(-2)).toBe(command.json);
    const sendMessage = vi.fn().mockResolvedValue({});
    await expect(sendBackendAction({ sendMessage }, command.message, hostActions({ message: {} }, { surface: 'global' }))).resolves.toBe('sent');
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ role: 'user', content: [{ type: 'text', text: command.message }],
      _meta: { 'com.google.antigravity/message': { target: 'new' } } });
    await expect(sendBackendAction({ sendMessage }, command.message, hostActions({}, { surface: 'global' }))).resolves.toBe('unsupported');
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('converts Windows drive paths and escapes each segment', () => {
    expect(toFileUri('D:\\样例\\输出\\a #5%?.png')).toBe(
      'file:///d:/%E6%A0%B7%E4%BE%8B/%E8%BE%93%E5%87%BA/a%20%235%25%3F.png',
    );
    expect(toFileUri('E:/作品/a.png')).toBe('file:///e:/%E4%BD%9C%E5%93%81/a.png');
    expect(toFileUri('\\\\nas\\share\\画稿.png')).toBe('file://nas/share/%E7%94%BB%E7%A8%BF.png');
    expect(() => toFileUri('D:relative.png')).toThrow('绝对路径');
    expect(() => toFileUri('builtin://covers/slide.webp')).toThrow('内置封面只能在工作台中预览');
  });

  it('lists and imports packs via MCP without sending an overwrite request', async () => {
    const callServerTool = vi.fn().mockResolvedValue({ content: [], structuredContent: { packs: [] } });
    const call = createStudioClient({ callServerTool });
    const { signal } = new AbortController();
    expect(await listPresetPacks(call, signal)).toEqual({ packs: [] });
    await installPresetPack(call, 'krea2_advanced');
    expect(callServerTool.mock.calls).toEqual([
      [{ name: 'studio_list_preset_packs', arguments: {} }, { signal }],
      [{ name: 'studio_install_preset_pack', arguments: { packId: 'krea2_advanced' } }, undefined],
    ]);
  });

  it('adapts advertised capabilities and puts the new-conversation extension in message metadata', async () => {
    expect(hostActions({ message: {}, updateModelContext: {} }, { surface: 'global', capabilities: { updateModelContext: false } }))
      .toMatchObject({ surface: 'global', canMessage: true, canAttach: false });
    expect(hostActions({}, { surface: 'aux_pane' })).toMatchObject({ surface: 'aux_pane', canMessage: false, canAttach: false });
    const sendMessage = vi.fn().mockResolvedValue({});
    await sendOrder({ sendMessage }, 'studio order', 'global');
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
      role: 'user', content: [{ type: 'text', text: 'studio order' }], _meta: { 'com.google.antigravity/message': { target: 'new' } },
    });
  });

  it('preserves server errors, SDK validation text and structured item failures', () => {
    expect(() => readToolResult({ isError: true, content: [{ type: 'text', text: 'Invalid input: path' }] }))
      .toThrow('Invalid input: path');
    expect(() => readToolResult({ isError: true, content: [], structuredContent: { error: { code: 'unknown', message: 'Missing' } } }))
      .toThrow('Missing');
    expect(() => readToolResult({ content: [], structuredContent: { ok: false, error: 'path_not_allowed' } }))
      .toThrow('path_not_allowed');
    expect(readToolResult({ content: [], structuredContent: { items: [{ ok: false }] } })).toEqual({ items: [{ ok: false }] });
  });

  it('sends the encoded file URI and translates both forms of host RPC failure', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce({ code: -32601, message: 'Method not found' })
      .mockResolvedValueOnce({ isError: true, error: { message: 'File unavailable' } });
    const file = 'D:\\图片\\a.png';
    await openOriginalInSidePane({ request }, file);
    expect(request.mock.calls[0][0]).toEqual({
      method: 'com.google.antigravity/toggle-aux-pane',
      params: { tabType: 'fileView', uri: 'file:///d:/%E5%9B%BE%E7%89%87/a.png' },
    });
    await expect(openOriginalInSidePane({ request }, file)).rejects.toMatchObject({
      code: -32601, message: '当前宿主不支持在侧边栏打开原图。',
    });
    await expect(openOriginalInSidePane({ request }, file)).rejects.toThrow('File unavailable');
  });
});

const gallery: GalleryDetail = {
  path: 'd:\\样例\\输出\\海报.png', filename: '海报.png', mtimeMs: 100, size: 1000,
  meta: {
    preset: 'graphic', preset_title: '日系海报', aspect: '4:5', intent_zh: '雨夜海报',
    full_prompt: 'Editorial poster, dark blue palette.', trigger_prefix: 'poster',
    char: 'starlantern', char_zh: '星灯旅人',
    loras: [
      { name: 'Krea\\poster.safetensors', strength_model: 0.55, strength_clip: 0.42 },
      { name: 'loras/角色lora/原创故事/星灯旅人.safetensors', strength_model: 0.93, strength_clip: 0.72 },
    ],
  },
};

describe('gallery recipes', () => {
  it('maps a legacy preset and Windows LoRA paths to a draft bound to the local library', () => {
    const result = galleryToOrder(gallery, withKreaPack(), [mainCharacter]);
    expect(result).toEqual({
      workflowMissing: false, styleMissing: false, styleStatus: 'none', charactersPartial: false,
      seedRestored: false, seedUnsafe: false,
      draft: {
        engineId: 'krea2_turbo', workflowId: 'krea2_graphic', styleId: null,
        aspect: '4:5', idea: '雨夜海报', count: 1, preGenAsk: false, seed: '', negativePrompt: '',
        characters: [{ name: '星灯旅人', lora_rel: mainCharacter.lora_rel, strength: 0.93 }],
      },
    });
  });

  it('opens a style draft with a distinct ID, original cover, workflow, weights and prompt', () => {
    const registry = withKreaPack();
    registry.styles[0].id = 'style_1';
    expect(galleryToStyle(gallery, registry)).toEqual({
      id: 'style_2', name: '日系海报', engine_id: 'krea2_turbo', workflow_id: 'krea2_graphic', default_aspect: '4:5',
      enable_trigger: true, tags: [], cover_image: gallery.path, override_loras: gallery.meta?.loras, prompt_guide: gallery.meta?.full_prompt,
    });
  });

  it('keeps a removed workflow unbound and treats absent metadata as a usable cover', () => {
    const registry = withKreaPack();
    const removed = galleryToOrder({ ...gallery, meta: { preset: 'gone', char: 'Unknown' } }, registry, []);
    expect(removed).toMatchObject({ workflowMissing: true, charactersPartial: true, draft: { workflowId: '', characters: [] } });
    expect(galleryToStyle({ ...gallery, meta: null }, registry)).toMatchObject({
      name: '海报', cover_image: gallery.path, override_loras: null, prompt_guide: '',
    });
  });

  it.each(['preset', 'preset_title', 'both'] as const)('keeps an explicit missing workflow unbound with matching %s', (match) => {
    const registry = withKreaPack();
    const style_id = 'style_french_watercolor';
    const replacement = registry.workflows.find(({ id }) => id === 'krea2_graphic')!;
    const meta = {
      engine_id: replacement.engine_id, style_id, workflow_id: 'removed-workflow',
      ...(match !== 'preset_title' && { preset: replacement.id }),
      ...(match !== 'preset' && { preset_title: replacement.name }),
    };
    const result = galleryToOrder({ ...gallery, meta }, registry, []);
    expect(result).toMatchObject({
      workflowMissing: true, styleMissing: true, styleStatus: 'workflow_missing',
      draft: { workflowId: '', styleId: null },
    });
    expect(reuseNotice(result)).toEqual({
      message: '历史工作流未注册，无法恢复历史画风。请选择工作流和画风。', isWarning: true,
    });
    expect(galleryToOrder({ ...gallery, meta: { ...meta, workflow_id: '' } }, registry, [])).toMatchObject({
      workflowMissing: false, styleMissing: false, styleStatus: 'restored',
      draft: { workflowId: replacement.id, styleId: style_id },
    });
  });

  it('restores a compatible style ID and flags an individually unresolved second character', () => {
    const registry = withKreaPack();
    const result = galleryToOrder({ ...gallery, meta: {
      ...gallery.meta,
      style_id: 'style_pioneer_poster',
      characters: [
        { name: '星灯旅人', lora_rel: mainCharacter.lora_rel, strength: 0.79 },
        { name: '田园旅人', lora_rel: '角色lora/原创故事/田园旅人.safetensors', strength: 0.97 },
      ],
    } }, registry, [mainCharacter]);
    expect(result.draft.styleId).toBe('style_pioneer_poster');
    expect(result.styleMissing).toBe(false);
    expect(result.styleStatus).toBe('restored');
    expect(result.draft.characters).toEqual([{ name: '星灯旅人', lora_rel: mainCharacter.lora_rel, strength: 0.79 }]);
    expect(result.charactersPartial).toBe(true);
    const incompatible = galleryToOrder({ ...gallery, meta: { ...gallery.meta, style_id: 'style_art_nouveau' } }, registry, [mainCharacter]);
    expect(incompatible.draft.styleId).toBeNull();
    expect(incompatible.styleMissing).toBe(true);
    expect(incompatible.styleStatus).toBe('incompatible');
  });

  it('restores universal starter styles across advanced and custom workflows and reports missing vs legacy styles', () => {
    const registry = withKreaPack();
    registry.workflows.push({
      id: 'custom_comfy', name: 'Custom Comfy', engine_id: 'universal_comfy', mode: 'comfy_api',
      raw_api_json: { '8': { class_type: 'CLIPTextEncode', inputs: { text: 'ok' } } },
      node_mapping: { prompt_node_id: '8', prompt_field: 'text' },
    });
    const starter = registry.styles.find(({ id }) => id === 'style_french_watercolor')!;

    for (const [engineId, workflowId] of [
      ['krea2_turbo', 'krea2_standard_api'],
      ['universal_comfy', 'custom_comfy'],
    ] as const) {
      const selected = selectStyle({ ...initialOrder(registry), engineId, workflowId }, starter, registry);
      const order = buildOrder(selected, registry, [])!;
      expect(order.payload.studio_order_v1).toMatchObject({ engine_id: engineId, workflow_id: workflowId, style_id: starter.id });
      const restored = galleryToOrder({
        ...gallery,
        meta: {
          engine_id: order.payload.studio_order_v1.engine_id,
          workflow_id: order.payload.studio_order_v1.workflow_id,
          style_id: order.payload.studio_order_v1.style_id,
          aspect: order.payload.studio_order_v1.aspect,
        },
      }, registry, []);
      expect(restored).toMatchObject({
        workflowMissing: false, styleMissing: false, styleStatus: 'restored', charactersPartial: false,
        draft: { engineId, workflowId, styleId: starter.id, aspect: order.payload.studio_order_v1.aspect },
      });
      const reordered = buildOrder(restored.draft, registry, [])!;
      expect(reordered.payload.studio_order_v1).toMatchObject({
        engine_id: engineId, workflow_id: workflowId, style_id: starter.id, aspect: order.payload.studio_order_v1.aspect,
      });
    }

    const deletedStyle = galleryToOrder({ ...gallery, meta: { ...gallery.meta, style_id: 'style_deleted' } }, registry, []);
    expect(deletedStyle).toMatchObject({ workflowMissing: false, styleMissing: true, styleStatus: 'missing', draft: { styleId: null } });

    const legacy = galleryToOrder({ ...gallery, meta: { preset: 'krea2_graphic', aspect: '4:5' } }, registry, []);
    expect(legacy).toMatchObject({ workflowMissing: false, styleMissing: false, styleStatus: 'none', draft: { styleId: null } });

    const deletedWorkflow = galleryToOrder({ ...gallery, meta: { workflow_id: 'deleted_wf', style_id: starter.id } }, registry, []);
    expect(deletedWorkflow).toMatchObject({ workflowMissing: true, draft: { workflowId: '', styleId: null } });
  });

  it('flags a missing character in legacy LoRA stacks without flagging style LoRAs or name aliases', () => {
    const registry = withKreaPack();
    const missing = { name: 'loras\\角色lora\\原创故事\\田园旅人.safetensors', strength_model: 0.9 };
    const result = galleryToOrder({ ...gallery, meta: { ...gallery.meta, loras: [...gallery.meta!.loras as unknown[], missing] } },
      registry, [mainCharacter]);
    expect(result.draft.characters).toHaveLength(1);
    expect(result.charactersPartial).toBe(true);
    const withNames = galleryToOrder({ ...gallery, meta: { ...gallery.meta, char: 'starlantern, lily', char_zh: '星灯旅人、田园旅人' } },
      registry, [mainCharacter]);
    expect(withNames.charactersPartial).toBe(true);
  });

  it('honors an explicitly empty trigger prefix when saving a style', () => {
    const registry = withKreaPack();
    const workflow = registry.workflows.find(({ id }) => id === 'krea2_graphic')!;
    if (workflow.mode !== 'template') throw new Error('Expected the graphic template');
    workflow.enable_trigger = true;
    expect(galleryToStyle({ ...gallery, meta: { ...gallery.meta, trigger_prefix: '' } }, registry).enable_trigger).toBe(false);
    expect(galleryToStyle({ ...gallery, meta: { preset: 'graphic' } }, registry).enable_trigger).toBe(true);
  });
});

describe('gallery reuse notice', () => {
  it.each([
    [false, 'restored', false, false, '已载入作品配方。', false],
    [false, 'none', false, false, '已载入作品配方。', false],
    [true, 'none', false, false, '历史工作流未注册，请选择工作流。', true],
    [false, 'missing', false, false, '历史画风已删除或未注册，请在下单台重新选择画风。', true],
    [false, 'incompatible', false, false, '历史画风与当前工作流不兼容，请在下单台重新选择画风。', true],
    [false, 'restored', true, false, '部分角色未匹配，请在下单台补选。', true],
    [false, 'none', false, true, '读取角色库失败，请检查角色选择。', true],
    [true, 'workflow_missing', true, false, '历史工作流未注册，无法恢复历史画风。请选择工作流和画风。 部分角色未匹配，请在下单台补选。', true],
    [true, 'missing', true, true, '历史工作流未注册，请选择工作流。 历史画风已删除或未注册，请在下单台重新选择画风。 读取角色库失败，请检查角色选择。', true],
  ] as const)('formats reuse with workflowMissing=%s, styleStatus=%s, charactersPartial=%s, scanFailed=%s',
    (workflowMissing, styleStatus, charactersPartial, scanFailed, message, isWarning) => {
      expect(reuseNotice({ workflowMissing, styleStatus, charactersPartial }, scanFailed)).toEqual({ message, isWarning });
    });
});

function thumbnail(path: string): Extract<ThumbnailResult, { ok: true }> {
  return { path, ok: true, dataUrl: 'data:image/webp;base64,AAAA', bytes: 3, maxWidth: 320, cached: false };
}

describe('thumbnail batching', () => {
  it.each(['png', 'jpeg', 'webp'])('accepts %s from the sharp-free server fallback', async (format) => {
    const path = 'fixture.png';
    const dataUrl = 'data:image/' + format + ';base64,AAAA';
    const call = vi.fn<StudioClient>().mockResolvedValue({
      items: [{ ...thumbnail(path), dataUrl }], truncated: false, remainingPaths: [],
    });
    const queue = new ThumbnailQueue(call);
    queue.request(path, 320);
    await vi.waitFor(() => expect(queue.read(path, 320)).toMatchObject({ state: 'ready', url: dataUrl }));
  });
  it('fetches a replaced gallery image again when its modification time changes', async () => {
    const path = 'D:\\画廊\\作品.png';
    const first = { ...thumbnail(path), dataUrl: 'data:image/webp;base64,AAAA' };
    const second = { ...thumbnail(path), dataUrl: 'data:image/webp;base64,BBBB' };
    const call = vi.fn<StudioClient>()
      .mockResolvedValueOnce({ items: [first], truncated: false, remainingPaths: [] })
      .mockResolvedValueOnce({ items: [second], truncated: false, remainingPaths: [] });
    const queue = new ThumbnailQueue(call);
    queue.request(path, 320, 100);
    await vi.waitFor(() => expect(queue.read(path, 320, 100)).toMatchObject({ state: 'ready', url: first.dataUrl }));
    queue.request(path, 320, 100);
    expect(call).toHaveBeenCalledTimes(1);
    queue.request(path, 320, 101);
    await vi.waitFor(() => expect(queue.read(path, 320, 101)).toMatchObject({ state: 'ready', url: second.dataUrl }));
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('deduplicates paths and drains 10-path chunks sequentially, resuming truncated work', async () => {
    const paths = Array.from({ length: 23 }, (_, i) => i + '.png');
    const fetch = vi.fn(async (batch: string[]) => {
      const truncated = batch[0] === paths[0];
      const completed = truncated ? batch.slice(0, 4) : batch;
      return { truncated, items: completed.map(thumbnail), remainingPaths: truncated ? batch.slice(4) : [] };
    });
    const emit = vi.fn();
    await fetchThumbnailBatches([...paths, paths[0], paths[4]], 320, fetch, emit);
    expect(fetch.mock.calls.map(([batch]) => batch)).toEqual([
      paths.slice(0, 10), paths.slice(4, 10), paths.slice(10, 20), paths.slice(20),
    ]);
    expect(emit.mock.calls.map(([path]) => path)).toEqual(paths);
  });

  it('reports failed and missing items and stops a truncation response without progress', async () => {
    const denied: ThumbnailResult = { path: 'denied.png', ok: false, error: 'path_not_allowed' };
    const fetch = vi.fn()
      .mockResolvedValueOnce({ truncated: true, items: [denied], remainingPaths: ['retry.png'] })
      .mockResolvedValueOnce({ truncated: true, items: [], remainingPaths: ['retry.png'] });
    const emit = vi.fn();
    await fetchThumbnailBatches(['denied.png', 'retry.png', 'missing.png'], 640, fetch, emit);
    expect(fetch.mock.calls).toEqual([
      [['denied.png', 'retry.png', 'missing.png'], 640], [['retry.png'], 640],
    ]);
    expect(emit.mock.calls).toEqual([
      ['denied.png', denied], ['missing.png', undefined], ['retry.png'],
    ]);
  });
});
