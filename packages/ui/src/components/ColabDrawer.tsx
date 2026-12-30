import { useEffect, useRef, useState } from 'react';
import type { StudioClient } from '../lib/client';
import type { ColabPhase, ColabStateSnapshot, DirectBackend, DriveMode } from '../lib/contracts';
import { ColabOptions, RuntimeFields } from './ColabFields';
import { Dialog, Field } from './ui';

export type ColabHost = {
  call: StudioClient;
  copy: (text: string) => Promise<void>;
  openExternalLink: (url: string) => Promise<void>;
  saveBackend: (backend: DirectBackend) => Promise<void>;
};
export type ColabRun = (action: () => Promise<ColabStateSnapshot | void>, pending?: ColabPhase) => void;
export const COLAB_WEB_CREATE_URL = 'https://colab.research.google.com/#create=true';
export function WebRuntimeGuide({ openExternalLink, copy, elapsed }: Pick<ColabHost, 'openExternalLink' | 'copy'> & { elapsed?: number }) {
  return <div role="status" className="notice warning colab-strip">
    <span>等待网页开卡{elapsed !== undefined && ` · 已等待 ${elapsed} 秒`}。请用同一 Google 账号在空白 Colab 页选择 GPU，点击「连接」。
      请勿使用正在运行其他任务的笔记本。接管后可关闭网页标签，停止算力或空闲超时将自动释放运行时。</span>
    <div className="button-row">
      <button type="button" className="button" onClick={() => void openExternalLink(COLAB_WEB_CREATE_URL)}>打开空白 Colab 页</button>
      <button type="button" className="button" onClick={() => void copy(COLAB_WEB_CREATE_URL)}>复制 Colab 链接</button>
    </div>
  </div>;
}
type DrawerProps = ColabHost & {
  backend: DirectBackend; state: ColabStateSnapshot; busy: boolean; message: string; run: ColabRun;
  onClose: () => void; focusDrive: boolean; loginUrl: string; setLoginUrl: (url: string) => void; closing?: boolean;
};
const driveChoices: Record<DriveMode, string> = {
  retry_drive: '已完成授权，重试挂载 Drive',
  fallback_rclone: '改用已授权 rclone 备用继续',
  fallback_hf: '改用公开 HF 模型直拉继续',
};

export function DriveConsent({ state, busy, openExternalLink, copy, resume }: Pick<DrawerProps,
  'state' | 'busy' | 'openExternalLink' | 'copy'> & { resume: (mode: DriveMode) => void }) {
  const url = state.consent_url;
  return <div className="notice warning colab-consent">
    <strong>请在 Google 官方页面完成 Drive 授权</strong>
    {url ? <div className="button-row">
      <button type="button" className="button primary" onClick={() => void openExternalLink(url)}>打开官方授权页</button>
      <button type="button" className="button" onClick={() => void copy(url)}>复制授权链接</button>
    </div> : <small>未收到有效授权链接，请在 Colab 官方页面完成授权后重试。</small>}
    {Object.entries(driveChoices).map(([mode, label]) =>
      <button type="button" key={mode} className="button" disabled={busy || (mode === 'fallback_rclone' && !state.has_rclone_config)}
        onClick={() => resume(mode as DriveMode)}>{label}</button>)}
    {!state.has_rclone_config && <small>使用 rclone 前，请先在下方导入已授权的配置。</small>}
  </div>;
}

export function ColabDrawer({ backend, state, call, copy, openExternalLink, saveBackend, run, busy, message,
  onClose, focusDrive, loginUrl, setLoginUrl, closing }: DrawerProps) {
  const [callback, setCallback] = useState('');
  const [rclone, setRclone] = useState('');
  const [draft, setDraft] = useState(backend);
  const drive = useRef<HTMLElement>(null);
  const backendId = backend.id;
  const ready = state.phase === 'ready';
  const waiting = state.phase === 'needs_drive_consent';
  const editable = !busy && !state.runtime && (state.phase === 'idle' || state.phase === 'error');
  const logs = state.logs.join('\n');
  const patch = (fields: Partial<DirectBackend>) => setDraft(previous => ({ ...previous, ...fields }));
  useEffect(() => {
    if (focusDrive && waiting) drive.current?.scrollIntoView({ block: 'start' });
  }, [focusDrive, waiting]);
  useEffect(() => {
    if (!loginUrl && state.phase !== 'authorizing') setCallback('');
  }, [loginUrl, state.phase]);

  function saveRclone(value: string) {
    run(async () => {
      await call('studio_colab_save_rclone_config', { rclone_config: value });
      setRclone('');
    });
  }
  function changeTransport({ transport }: Partial<DirectBackend>) {
    if (!transport) return;
    if (ready) run(async () => {
      const result = await call('studio_colab_switch_transport', { backendId, transport }, { timeout: 180000 });
      if (result.phase === 'ready' && result.transport) patch({ transport: result.transport });
      return result;
    }, 'attaching');
    else run(async () => {
      await saveBackend({ ...backend, transport });
      patch({ transport });
    });
  }

  return <Dialog drawer title="Colab 运行抽屉" closing={closing} onClose={onClose}>
    <div className="colab-drawer">
      {message && <div className="notice warning" role="status">{message}</div>}
      {state.actionable_error && state.actionable_error.message !== message &&
        <div className="notice error" role="alert">{state.actionable_error.message}</div>}
      {state.phase === 'waiting_web_runtime' && <WebRuntimeGuide {...{ openExternalLink, copy }} elapsed={state.assign_progress?.elapsed_sec} />}
      <section>
        <h3>Google 账号与登录</h3>
        {!state.uv_available && <div className="notice warning">
          <p>只有 colab_direct 需要安装 uv，其他后端不受影响。请在终端运行以下命令，然后重新检测。</p>
          <pre>{state.uv_install_command}</pre>
          <div className="button-row">
            <button type="button" className="button" disabled={!state.uv_install_command}
              onClick={() => void copy(state.uv_install_command!)}>复制安装命令</button>
            <button type="button" className="button" disabled={busy}
              onClick={() => run(() => call('studio_colab_state', { backendId }))}>重新检测 uv</button>
          </div>
        </div>}
        {(state.bridge_preparing || (busy && state.phase === 'authorizing' && !loginUrl)) &&
          <small>首次准备 Colab 组件（约 30–60 秒，仅一次）</small>}
        <div className="button-row">
          <button type="button" className="button primary" disabled={busy || !state.uv_available}
            onClick={() => run(async () => {
              setLoginUrl('');
              const { auth_url } = await call('studio_colab_begin_login', { backendId }, { timeout: 240000 });
              setLoginUrl(auth_url);
              await openExternalLink(auth_url);
            }, 'authorizing')}>一键登录 Google</button>
          {loginUrl && <button type="button" className="button" onClick={() => void copy(loginUrl)}>复制登录链接</button>}
        </div>
        {(loginUrl || state.phase === 'authorizing') && <>
          <Field label="如未自动完成，粘贴回调网址或授权码">
            <input type="password" autoComplete="off" value={callback} onChange={event => setCallback(event.target.value)} />
          </Field>
          <button className="button" type="button" disabled={busy || !callback.trim()} onClick={() => run(async () => {
            await call('studio_colab_complete_login', { backendId, callback_or_code: callback.trim() });
            setCallback(''); setLoginUrl('');
          })}>完成登录</button>
        </>}
        {state.accounts.map(email => <div key={email} className="button-row colab-account">
          <span>{email}</span>
          <button type="button" className="button" disabled={!editable || email === state.active_account}
            onClick={() => run(async () => { await call('studio_colab_select_account', { email }); })}>
            {email === state.active_account ? '当前账号' : '切换'}</button>
          <button type="button" className="button danger" disabled={!editable}
            onClick={() => run(async () => { await call('studio_colab_remove_account', { email }); })}>移除</button>
        </div>)}
      </section>
      <section ref={drive}>
        <h3>Google Drive 授权与模型源</h3>
        {waiting && <DriveConsent {...{ state, busy, openExternalLink, copy }}
          resume={mode => run(() => call('studio_colab_continue_drive', { backendId, mode }, { timeout: 3900000 }), 'bootstrapping')} />}
        <ColabOptions field="model_source" disabled={!editable} value={editable ? backend :
          { ...backend, model_source: state.model_source ?? backend.model_source }}
          patch={({ model_source }) => { if (model_source) run(() => saveBackend({ ...backend, model_source })); }} />
        <Field label={state.has_rclone_config ? '已保存 rclone.conf（可替换）' : '导入已授权的 rclone.conf（可选）'}>
          <textarea rows={3} autoComplete="off" spellCheck={false} disabled={busy} maxLength={262144}
            value={rclone} onChange={event => setRclone(event.target.value)} />
        </Field>
        <div className="button-row">
          <button type="button" className="button" disabled={busy || !rclone.trim()} onClick={() => saveRclone(rclone)}>保存配置</button>
          <button type="button" className="button" disabled={busy || !state.has_rclone_config} onClick={() => saveRclone('')}>清除配置</button>
        </div>
      </section>
      <section>
        <h3>运行设置与维护</h3>
        <ColabOptions field="transport" disabled={busy || (!ready && !editable)} patch={changeTransport}
          value={ready ? { ...backend, transport: state.transport ?? backend.transport } : backend} />
        <form onSubmit={event => {
          event.preventDefault();
          run(() => saveBackend({ ...backend, high_mem: draft.high_mem, idle_shutdown_minutes: draft.idle_shutdown_minutes, proxy_url: draft.proxy_url }));
        }}>
          <fieldset disabled={!editable} className="fields">
            <RuntimeFields value={draft} patch={patch} />
            <button className="button" type="submit">保存运行设置</button>
          </fieldset>
        </form>
        <button type="button" className="button" disabled={busy || !ready}
          onClick={() => run(() => call('studio_colab_restart_comfy', { backendId }, { timeout: 600000 }), 'bootstrapping')}>
          重启 ComfyUI（不销毁机器）</button>
      </section>
      <section>
        <div className="section-head"><h3>实时脱敏日志</h3>
          <button type="button" className="button" disabled={!logs} onClick={() => void copy(logs)}>复制日志</button>
        </div>
        <pre tabIndex={0}>{logs || '暂无日志'}</pre>
      </section>
    </div>
  </Dialog>;
}
