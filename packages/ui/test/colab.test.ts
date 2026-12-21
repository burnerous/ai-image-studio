import { readFile, readdir } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { createDefaultRegistry } from '../../server/src/defaults.js';
import { backendSchema } from '../../server/src/schema.js';
import { colabPollIntervalMs, colabStopAction, RetryStrip, startWithAccount } from '../src/components/ColabControls';
import { RuntimeFields } from '../src/components/ColabFields';
import { ColabDrawer, DriveConsent } from '../src/components/ColabDrawer';
import { getHttpReadinessItems } from '../src/components/Onboarding';
import { BackendFields, switchBackendType } from '../src/components/RegistryEditors';
import type { ColabPhase, ColabStateSnapshot, DirectBackend, StudioTools } from '../src/lib/contracts';

const registry = createDefaultRegistry();
const backend = registry.backends.find((entry): entry is DirectBackend => entry.type === 'colab_direct')!;
const state: ColabStateSnapshot = {
  backendId: backend.id, phase: 'needs_drive_consent', logs: ['接入运行时'], accounts: ['user@example.org'],
  uv_available: true, has_rclone_config: true, consent_url: 'https://accounts.google.com/consent?state=display-only',
};

it.each<[ColabPhase | undefined, number]>([
  ['authorizing', 3000], ['assigning', 3000], ['attaching', 3000], ['bootstrapping', 3000], ['stopping', 3000],
  ['ready', 45000], ['idle', 0], ['needs_drive_consent', 0], ['error', 0], [undefined, 0],
])('polling for %s is %i ms', (phase, expected) => {
  expect(colabPollIntervalMs(phase)).toBe(expected);
});

it('provides native setup guidance instead of the notebook tunnel checklist', () => {
  const items = getHttpReadinessItems({ backend, registry, snapshot: null, workflowId: 'starter_t2i' });
  expect(items.map(item => item.id)).toEqual(['direct_login', 'direct_models']);
  expect(JSON.stringify(items)).toContain('一键启动');
  expect(JSON.stringify(items)).not.toMatch(/trycloudflare|base_url|临时隧道|OAuth 桌面客户端/);
  expect(getHttpReadinessItems({ backend, registry, workflowId: 'starter_t2i',
    snapshot: { source: 'colab_direct', status: 'ready', summary: 'ready', updated_at: new Date().toISOString() } })).toEqual([]);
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
    | 'endpoint' | 'consent_url' | 'actionable_error' | 'runtime' | 'balance' | 'burn_rate' | 'transport' | 'model_source';
  expectTypeOf<keyof ColabStateSnapshot>().toEqualTypeOf<Allowed>();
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

it('only retries the user-selected GPU or account, never during rendering', () => {
  const retry = vi.fn();
  const view = RetryStrip({ retry, disabled: false, error: {
    code: 'GPU_MISMATCH', message: '请选择其他 GPU', retry_with_gpus: ['T4', 'NONE'], retry_with_accounts: ['other@example.org'],
  } });
  const html = renderToStaticMarkup(view);
  expect(html).toContain('请选择其他 GPU');
  expect(html).toContain('换用 T4 重试');
  expect(html).toContain('切换账号重试');
  expect(retry).not.toHaveBeenCalled();
  const [, gpus, accounts] = view.props.children;
  gpus[0].props.onClick();
  expect(retry.mock.calls).toEqual([[{ accelerator: 'T4' }]]);
  accounts[0].props.onClick();
  expect(retry.mock.calls[1]).toEqual([{ account: 'other@example.org' }]);
});
