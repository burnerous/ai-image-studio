import { readFile, readdir } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { createDefaultRegistry } from '../../server/src/defaults.js';
import { backendSchema } from '../../server/src/schema.js';
import { adoptWeb, adoptWithAccount, AssignStrip, colabPollIntervalMs, colabStopAction, colabStopRequest,
  consumeColabDrawerTrigger, displayedAccelerator, RetryStrip, shouldShowColabMessage, startWithAccount } from '../src/components/ColabControls';
import { RuntimeFields } from '../src/components/ColabFields';
import { ColabDrawer, DriveConsent, WebRuntimeGuide } from '../src/components/ColabDrawer';
import { getHttpReadinessItems } from '../src/components/Onboarding';
import { BackendFields, switchBackendType } from '../src/components/RegistryEditors';
import type { ColabAssignProgress, ColabPhase, ColabStateSnapshot, DirectBackend, StudioTools } from '../src/lib/contracts';

const registry = createDefaultRegistry();
const backend = registry.backends.find((entry): entry is DirectBackend => entry.type === 'colab_direct')!;
const state: ColabStateSnapshot = {
  backendId: backend.id, phase: 'needs_drive_consent', logs: ['接入运行时'], accounts: ['user@example.org'],
  uv_available: true, has_rclone_config: true, consent_url: 'https://accounts.google.com/consent?state=display-only',
};

it.each<[ColabPhase | undefined, number]>([
  ['authorizing', 3000], ['assigning', 3000], ['waiting_web_runtime', 3000], ['attaching', 3000], ['bootstrapping', 3000], ['stopping', 3000],
  ['ready', 45000], ['idle', 0], ['needs_drive_consent', 0], ['error', 0], [undefined, 0],
])('polling for %s is %i ms', (phase, expected) => {
  expect(colabPollIntervalMs(phase)).toBe(expected);
});

it('provides native setup guidance with Krea-2 workflow guardrails instead of the notebook tunnel checklist', () => {
  const items = getHttpReadinessItems({ backend, registry, snapshot: null, workflowId: 'starter_t2i' });
  expect(items.map(item => item.id)).toEqual(['direct_login', 'direct_models', 'krea2_pack']);
  expect(JSON.stringify(items)).toContain('一键启动');
  expect(JSON.stringify(items)).not.toMatch(/trycloudflare|base_url|临时隧道|OAuth 桌面客户端/);

  const readySnapshot = { source: 'colab_direct' as const, status: 'ready' as const, summary: 'ready', updated_at: new Date().toISOString() };
  expect(getHttpReadinessItems({ backend, registry, workflowId: 'starter_t2i', snapshot: readySnapshot }).map(item => item.id))
    .toEqual(['krea2_pack']);

  const withKrea = structuredClone(registry);
  withKrea.engines.push({ id: 'krea2_turbo', name: 'Krea 2 Turbo', family: 'krea2', core_models: {}, aspect_resolutions: { '1:1': [1024, 1024] } });
  withKrea.workflows.push({ id: 'krea2_standard_api', name: 'Krea 2 Turbo 标准 API', engine_id: 'krea2_turbo', mode: 'template', preset_key: 'raw' });
  expect(getHttpReadinessItems({ backend, registry: withKrea, workflowId: 'starter_t2i', snapshot: readySnapshot }).map(item => item.id))
    .toEqual(['colab_workflow']);
  expect(getHttpReadinessItems({ backend, registry: withKrea, workflowId: 'krea2_standard_api', snapshot: readySnapshot })).toEqual([]);
});

it('consumes the external drawer trigger once so remounting ColabControls does not replay it (P3-03)', () => {
  let trigger = 1;
  const opened: ('oauth' | 'drive')[] = [];
  expect(consumeColabDrawerTrigger(trigger, 'needs_drive_consent', (mode) => opened.push(mode), () => { trigger = 0; })).toBe(true);
  expect(opened).toEqual(['drive']);
  expect(trigger).toBe(0);
  // Simulated remount with consumed trigger
  expect(consumeColabDrawerTrigger(trigger, 'idle', (mode) => opened.push(mode), () => { trigger = 0; })).toBe(false);
  expect(opened).toEqual(['drive']);
});

it('preserves common editor fields but drops incompatible endpoint fields', () => {
  const common = { id: 'example', enabled: false, name: 'Test', notes: 'notes', launch_url: 'https://example.org/start' };
  const direct = switchBackendType({ ...common, type: 'http_comfy', base_url: 'https://example.org/api' }, 'colab_direct');
  expect(direct).toEqual(backendSchema.parse({ ...common, type: 'colab_direct' }));
  expect(switchBackendType(direct, 'manual')).toEqual({ ...common, type: 'manual' });
  const html = renderToStaticMarkup(createElement(BackendFields, { value: direct, locked: false, active: false, change: vi.fn() }));
  for (const label of ['GPU', '启动环境', '模型源', 'Drive 模型根目录', '高内存', '连接方式', '空闲自动关机', '代理地址']) {
    expect(html).toContain(label);
  }
});

it('permits only snapshot metadata, not credential fields or embedded OAuth identities', async () => {
  type Allowed = 'backendId' | 'phase' | 'logs' | 'accounts' | 'active_account' | 'uv_available' | 'uv_install_command' | 'bridge_preparing' | 'has_rclone_config'
    | 'endpoint' | 'consent_url' | 'actionable_error' | 'assign_progress' | 'runtime' | 'balance' | 'burn_rate' | 'transport' | 'model_source';
  expectTypeOf<keyof ColabStateSnapshot>().toEqualTypeOf<Allowed>();
  expectTypeOf<keyof ColabAssignProgress>().toEqualTypeOf<'mode' | 'attempt' | 'max_attempts' | 'elapsed_sec' | 'next_retry_in_sec' | 'last_status' | 'detail'>();
  expectTypeOf<StudioTools['studio_colab_adopt'][1]>().toEqualTypeOf<ColabStateSnapshot>();
  expectTypeOf<StudioTools['studio_colab_adopt'][0]>().toEqualTypeOf<StudioTools['studio_colab_start'][0] & { wait?: boolean; adopt_only?: boolean }>();
  expectTypeOf<StudioTools['studio_colab_stop'][0]>().toEqualTypeOf<{ backendId?: string } & { cancel_only?: boolean }>();
  expectTypeOf<StudioTools['studio_colab_state'][1]>().toEqualTypeOf<ColabStateSnapshot>();
  const root = new URL('../src/', import.meta.url);
  const files = await readdir(root, { recursive: true });
  for (const path of files.filter(file => /\.tsx?$/.test(file))) {
    const source = await readFile(new URL(path.replaceAll('\\', '/'), root), 'utf8');
    expect(source).not.toMatch(/\d{6,}-[\w-]+\.apps\.googleusercontent\.com|GOCSPX-[\w-]+/);
  }
});

it('renders the four drawer sections without printing consent URLs or stored credentials', () => {
  const html = renderToStaticMarkup(createElement(ColabDrawer, {
    backend, state, call: vi.fn(), copy: vi.fn(), openExternalLink: vi.fn(), saveBackend: vi.fn(),
    run: vi.fn(), busy: false, focusDrive: true, message: '', loginUrl: '', setLoginUrl: vi.fn(), onClose: vi.fn(),
  }));
  for (const label of ['Google 账号与登录', '一键登录 Google', 'Google Drive 授权与模型源', '运行设置与维护',
    '实时脱敏日志', '复制日志', '接入运行时', '已保存 rclone.conf', '打开官方授权页', '复制授权链接']) expect(html).toContain(label);
  expect(html).not.toContain('display-only');
  expect(html).not.toMatch(/client_secret|client_id|OAuth 桌面客户端/);
});

it('shows uv installation and preparation without requiring a Google client', () => {
  const render = (snapshot: ColabStateSnapshot) => renderToStaticMarkup(createElement(ColabDrawer, {
    backend, state: snapshot, call: vi.fn(), copy: vi.fn(), openExternalLink: vi.fn(), saveBackend: vi.fn(),
    run: vi.fn(), busy: false, focusDrive: false, message: '', loginUrl: '', setLoginUrl: vi.fn(), onClose: vi.fn(),
  }));
  const html = render({ ...state, uv_available: false, uv_install_command: 'install-uv' });
  for (const label of ['复制安装命令', '重新检测 uv', 'install-uv']) expect(html).toContain(label);
  expect(html).toMatch(/disabled="">一键登录 Google/);
  expect(render({ ...state, bridge_preparing: true })).toContain('首次准备 Colab 组件');
});

it('renders actionable_error inside the drawer without duplicating the banner message', () => {
  const errorMsg = 'Colab 桥接组件执行失败：Warning: Scope has changed';
  const render = (message: string) => renderToStaticMarkup(createElement(ColabDrawer, {
    backend,
    state: { ...state, phase: 'idle', actionable_error: { code: 'BRIDGE_FAILED', message: errorMsg } },
    call: vi.fn(), copy: vi.fn(), openExternalLink: vi.fn(), saveBackend: vi.fn(),
    run: vi.fn(), busy: false, focusDrive: false, message, loginUrl: '', setLoginUrl: vi.fn(), onClose: vi.fn(),
  }));
  const withAlert = render('');
  expect(withAlert).toContain(errorMsg);
  expect(withAlert).toContain('role="alert"');
  const deduplicated = render(errorMsg);
  expect(deduplicated.split(errorMsg)).toHaveLength(2);
  expect(deduplicated).not.toContain('class="notice error"');
  expect(shouldShowColabMessage('', { code: 'BRIDGE_FAILED', message: errorMsg })).toBe(false);
  expect(shouldShowColabMessage(errorMsg, { code: 'BRIDGE_FAILED', message: errorMsg })).toBe(false);
  expect(shouldShowColabMessage(errorMsg, { code: 'BRIDGE_FAILED', message: errorMsg }, 'authorizing')).toBe(true);
  expect(shouldShowColabMessage('其他提示', { code: 'BRIDGE_FAILED', message: errorMsg })).toBe(true);
});

it('waits for a click for every Drive mode and opens or copies only the supplied URL', () => {
  const resume = vi.fn(), openExternalLink = vi.fn(), copy = vi.fn();
  const view = DriveConsent({ state, busy: false, resume, openExternalLink, copy });
  const html = renderToStaticMarkup(view);
  for (const label of ['已完成授权，重试挂载 Drive', '改用已授权 rclone 备用继续', '改用公开 HF 模型直拉继续']) expect(html).toContain(label);
  expect(resume).not.toHaveBeenCalled();
  expect(openExternalLink).not.toHaveBeenCalled();
  const [, links, buttons] = view.props.children;
  for (const button of links.props.children) button.props.onClick();
  expect(openExternalLink).toHaveBeenCalledWith(state.consent_url);
  expect(copy).toHaveBeenCalledWith(state.consent_url);
  for (const button of buttons) button.props.onClick();
  expect(resume.mock.calls).toEqual([['retry_drive'], ['fallback_rclone'], ['fallback_hf']]);
  const missing = DriveConsent({ state: { ...state, has_rclone_config: false }, busy: false, resume, openExternalLink, copy });
  expect(missing.props.children[2][1].props.disabled).toBe(true);
});

it('blocks proxy secrets in the shared editor and drawer field', () => {
  const field = RuntimeFields({ value: backend, patch: vi.fn() }).props.children[1].props.children;
  const setCustomValidity = vi.fn();
  for (const value of ['http://user@proxy', 'https://proxy?token=hidden', 'http://proxy/#hidden', 'http://proxy/path']) {
    field.props.onChange({ currentTarget: { value, setCustomValidity } });
    expect(setCustomValidity).toHaveBeenLastCalledWith(expect.stringMatching(/端口/));
  }
  field.props.onChange({ currentTarget: { value: 'http://localhost:3128', setCustomValidity } });
  expect(setCustomValidity).toHaveBeenLastCalledWith('');
});

it('keeps cancellation enabled through a busy startup but prevents duplicate stops', () => {
  for (const phase of ['assigning', 'attaching', 'bootstrapping'] as const) {
    expect(colabStopAction(phase, undefined, true, false)).toEqual({ label: '取消启动并停止算力', disabled: false });
  }
  expect(colabStopAction('stopping', 'Colab L4', true, false)).toBeUndefined();
  expect(colabStopAction('waiting_web_runtime', undefined, true, false)).toEqual({ label: '取消等待', disabled: false });
  expect(colabStopAction('waiting_web_runtime', undefined, true, true)).toEqual({ label: '取消等待', disabled: true });
  expect(colabStopAction('idle', undefined, false, false)).toBeUndefined();
});

it('commits an explicit retry account only after startup accepts it', async () => {
  const options = { backendId: backend.id, account: 'other@example.org' };
  const call = vi.fn().mockResolvedValueOnce({ ...state, phase: 'ready', actionable_error: { code: 'STOP_FIRST' } })
    .mockResolvedValueOnce({ ...state, phase: 'error' }).mockResolvedValueOnce(state);
  for (let attempt = 0; attempt < 3; attempt++) await startWithAccount(call, options, state.accounts[0]);
  expect(call.mock.calls.map(([name]) => name)).toEqual(['studio_colab_start', 'studio_colab_start', 'studio_colab_start', 'studio_colab_select_account']);
  expect(call).toHaveBeenLastCalledWith('studio_colab_select_account', { email: options.account });
});

it('sends cancel_only for 取消等待 and requires confirmation before a destructive stop', () => {
  expect(colabStopRequest(backend.id, 'waiting_web_runtime')).toEqual({ backendId: backend.id, cancel_only: true });
  for (const phase of ['assigning', 'attaching', 'bootstrapping', 'ready', 'needs_drive_consent'] as const) {
    expect(colabStopRequest(backend.id, phase)).toBeUndefined();
    expect(colabStopRequest(backend.id, phase, true)).toEqual({ backendId: backend.id });
  }
});

it.each([startWithAccount, adoptWithAccount])('never persists the account from a superseded %s result', async acquire => {
  const gate = Promise.withResolvers<ColabStateSnapshot>();
  const call = vi.fn().mockReturnValueOnce(gate.promise);
  let current = true;
  const pending = acquire(call, { backendId: backend.id, account: 'other@example.org', accelerator: 'T4' }, state.accounts[0], () => current);
  current = false;
  gate.resolve({ ...state, phase: 'ready' });
  await pending;
  expect(call).toHaveBeenCalledTimes(1);
});

it('only retries the user-selected GPU or account, never during rendering', () => {
  const retry = vi.fn();
  const view = RetryStrip({ retry, adoptWeb: vi.fn(), adoptOnly: vi.fn(), disabled: false, error: {
    code: 'GPU_MISMATCH', message: '请选择其他 GPU', retry_with_gpus: ['T4', 'NONE'], retry_with_accounts: ['other@example.org'],
  } });
  const html = renderToStaticMarkup(view);
  expect(html).toContain('请选择其他 GPU');
  expect(html).toContain('换用 T4 重试');
  expect(html).toContain('切换账号重试');
  expect(retry).not.toHaveBeenCalled();
  const [, , , gpus, accounts] = view.props.children;
  gpus[0].props.onClick();
  expect(retry.mock.calls).toEqual([[{ accelerator: 'T4' }]]);
  accounts[0].props.onClick();
  expect(retry.mock.calls[1]).toEqual([{ account: 'other@example.org' }]);
});

const createUrl = 'https://colab.research.google.com/#create=true';
it('displays the adopted accelerator while live and retains the selection for the next startup', () => {
  expect(displayedAccelerator('Colab T4', 'L4')).toBe('T4');
  expect(displayedAccelerator('Colab NONE', 'L4')).toBe('NONE');
  expect(displayedAccelerator(undefined, 'L4')).toBe('L4');
});

it('probes for a VM first and opens one blank tab only when the current request must wait', async () => {
  const options = { backendId: backend.id, account: state.accounts[0], accelerator: 'T4', high_mem: true } as const;
  const probe = { ...state, phase: 'waiting_web_runtime' };
  const call = vi.fn().mockResolvedValueOnce(probe).mockResolvedValueOnce(state);
  const openExternalLink = vi.fn().mockResolvedValue(undefined);
  const onWaiting = vi.fn(() => true);
  expect(await adoptWeb({ call, openExternalLink }, options, onWaiting)).toEqual(state);
  expect(onWaiting).toHaveBeenCalledWith(probe);
  expect(call.mock.calls).toEqual([false, true].map(wait => ['studio_colab_adopt', { ...options, wait }, { timeout: 3900000 }]));
  expect(openExternalLink).toHaveBeenCalledExactlyOnceWith(createUrl);
  expect(openExternalLink.mock.invocationCallOrder[0]).toBeGreaterThan(call.mock.invocationCallOrder[0]);
  expect(openExternalLink.mock.invocationCallOrder[0]).toBeLessThan(call.mock.invocationCallOrder[1]);
  call.mockResolvedValueOnce(probe);
  await adoptWeb({ call, openExternalLink }, options, () => false);
  expect(call).toHaveBeenCalledTimes(3);
  expect(openExternalLink).toHaveBeenCalledTimes(1);
});

it.each(['ready', 'needs_drive_consent', 'error'])('accepts %s directly without opening an extra web tab', async phase => {
  const result = { ...state, phase };
  const call = vi.fn().mockResolvedValue(result), openExternalLink = vi.fn(), onWaiting = vi.fn();
  expect(await adoptWeb({ call, openExternalLink }, { backendId: backend.id }, onWaiting)).toEqual(result);
  expect(call).toHaveBeenCalledTimes(1);
  expect(openExternalLink).not.toHaveBeenCalled();
  expect(onWaiting).not.toHaveBeenCalled();
});

it('displays retry timing with an active switch button and explains how to connect safely', () => {
  const adoptWeb = vi.fn(), copy = vi.fn(), openExternalLink = vi.fn();
  const view = AssignStrip({ accelerator: 'L4', progress: { mode: 'headless', attempt: 2, max_attempts: 8,
    last_status: 503, next_retry_in_sec: 8, elapsed_sec: 10 }, disabled: false, adoptWeb });
  const html = renderToStaticMarkup(view);
  expect(html).toContain('第 2/8 次尝试分配 L4（上次 HTTP 503，8 秒后重试）');
  expect(html).toContain('改用网页开卡并接管');
  expect(html).not.toContain('disabled');
  view.props.children[1].props.onClick();
  expect(adoptWeb).toHaveBeenCalledOnce();
  const guide = WebRuntimeGuide({ copy, openExternalLink, elapsed: 19 });
  const warning = renderToStaticMarkup(guide);
  for (const label of ['已等待 19 秒', '同一 Google 账号', '选择 GPU', '「连接」', '其他任务', '可关闭网页标签',
    '停止算力', '空闲超时', '打开空白 Colab 页', '复制 Colab 链接']) expect(warning).toContain(label);
  for (const button of guide.props.children[1].props.children) button.props.onClick();
  expect(openExternalLink).toHaveBeenCalledExactlyOnceWith(createUrl);
  expect(copy).toHaveBeenCalledExactlyOnceWith(createUrl);
});

it('routes detected GPU clicks through exact adoption on the mismatch account and never starts a VM', async () => {
  const retry = vi.fn(), adoptWeb = vi.fn();
  const call = vi.fn().mockResolvedValueOnce({ ...state, phase: 'error', actionable_error: { code: 'RUNTIME_MISSING' } })
    .mockResolvedValueOnce(state);
  const detected = 'other@example.org';
  const adoptOnly = (accelerator: DirectBackend['accelerator'], account?: string) =>
    adoptWithAccount(call, { backendId: backend.id, account: account ?? state.accounts[0], accelerator }, state.accounts[0], () => true);
  const mismatch = RetryStrip({ retry, adoptWeb, adoptOnly, disabled: false, error: { code: 'GPU_MISMATCH', message: '请选择', detected_account: detected,
    detected_gpus: ['T4', 'A100'], retry_with_gpus: ['T4', 'A100', 'NONE'] } });
  const html = renderToStaticMarkup(mismatch);
  expect(html).toContain('直接接管运行中的 T4');
  expect(html).toContain('直接接管运行中的 A100');
  expect(html).not.toContain('换用 T4 重试');
  expect(html).toContain('换用 CPU 重试');
  await mismatch.props.children[1][1].props.onClick();
  expect(call).toHaveBeenCalledExactlyOnceWith('studio_colab_adopt', {
    backendId: backend.id, accelerator: 'A100', account: detected, wait: false, adopt_only: true,
  }, { timeout: 3900000 });
  await mismatch.props.children[1][0].props.onClick();
  expect(call).toHaveBeenLastCalledWith('studio_colab_select_account', { email: detected });
  expect(retry).not.toHaveBeenCalled();
  const fallback = RetryStrip({ retry, adoptWeb, adoptOnly, disabled: false, error: { code: 'REQUEST_FAILED', message: '503', can_adopt_web: true } });
  expect(renderToStaticMarkup(fallback)).toContain('网页开卡并接管');
  expect(adoptWeb).not.toHaveBeenCalled();
  fallback.props.children[2].props.onClick();
  expect(adoptWeb).toHaveBeenCalledOnce();
});
