import { ExternalLink, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { parseHttpUrl } from '../../../server/src/httpUrl.js';
import type { Backend, BackendStatusEntry } from '../lib/contracts';
import { useAnimatedPresence } from '../lib/motion';
import type { BackendAction } from '../lib/order';
import { Dialog } from './ui';

const statusLabels: Record<BackendStatusEntry['status'], string> = {
  unknown: '未知', starting: '启动中', ready: '已就绪', running: '运行中', stopped: '已停止', error: '异常',
};

const shortTimestamp = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function BackendControls({ backend, snapshot, global, backendChanging, refreshing, retryBootstrap,
  probeBackend, openLaunchPage, onBackendAction, onOpenGuide }: {
  backend: Backend; snapshot: BackendStatusEntry | null; global: boolean; backendChanging: boolean; refreshing: boolean;
  retryBootstrap: () => Promise<void>; probeBackend: (backendId: string) => Promise<void>;
  openLaunchPage: (url: string) => Promise<void>; onBackendAction: (backendId: string, action: BackendAction) => Promise<void>;
  onOpenGuide?: () => void;
}) {
  const [pending, setPending] = useState<'check' | 'stop' | 'open'>();
  const [confirmStop, setConfirmStop] = useState(false);
  const confirmStopPresence = useAnimatedPresence(confirmStop ? true : null);
  const status = snapshot?.status ?? 'unknown';
  const pillLabel = status === 'ready' && snapshot?.source === 'http_probe' ? '服务可达' : statusLabels[status];
  const placeholderUrl = backend.type === 'http_comfy'
    && Boolean(parseHttpUrl(backend.base_url)?.hostname.toLowerCase().endsWith('.invalid'));
  const fallbackSummary = placeholderUrl
    ? '请先点「打开启动页」运行 Colab，再在「管理 → 后端」填入 trycloudflare.com 地址'
    : '尚无状态快照';
  const summary = [snapshot?.summary ?? fallbackSummary, snapshot?.runtime].filter(Boolean).join(' · ');
  const updatedAt = snapshot?.updated_at;
  const timestamp = updatedAt ? new Date(updatedAt) : undefined;
  const http = backend.type === 'http_comfy' || backend.type === 'cloud_api';
  const launchUrl = parseHttpUrl(backend.launch_url) ? backend.launch_url : undefined;
  const locked = backendChanging || pending !== undefined;
  const unavailable = !backend.enabled || locked;
  const conversation = global ? '在新对话中' : '';

  async function run(action: NonNullable<typeof pending>, operation: () => Promise<void>) {
    setPending(action);
    try {
      await operation();
    } finally {
      setPending(undefined);
    }
  }

  if (backend.type === 'manual') return <section className="backend-bar" aria-label="提示词与配方模式">
    <div className="backend-snapshot">
      <span className="backend-pill" data-status="ready">无需算力</span>
      <span className="backend-summary" title={backend.notes}>仅输出英文提示词与参数配方，不调用显卡出图。</span>
    </div>
    {onOpenGuide && <div className="backend-buttons">
      <button type="button" className="button" onClick={onOpenGuide}>想直接出图？看路线</button>
    </div>}
  </section>;

  return <section className="backend-bar" aria-label="后端状态与控制">
    <div className="backend-state">
      <div className="backend-snapshot" role="status">
        <span className="backend-pill" data-status={status}>{pillLabel}</span>
        <span className="backend-summary" title={summary}>{summary}</span>
        {snapshot?.burn_rate && <span className="backend-burn-rate" title={snapshot.burn_rate}>{snapshot.burn_rate}</span>}
        {timestamp && Number.isFinite(timestamp.getTime()) &&
          <time dateTime={updatedAt} title={timestamp.toLocaleString()}>{shortTimestamp.format(timestamp)}</time>}
      </div>
      <button type="button" className="button icon-button" aria-label="刷新后端状态"
        title={refreshing ? '正在刷新后端状态…' : '刷新后端状态'} disabled={locked || refreshing}
        onClick={() => void retryBootstrap()}><RefreshCw size={14} aria-hidden="true" /></button>
    </div>
    <div className="backend-buttons">
      {launchUrl && <button type="button" className="button" disabled={locked}
        onClick={() => void run('open', () => openLaunchPage(launchUrl))}>
        <ExternalLink size={13} aria-hidden="true" />打开启动页</button>}
      <button type="button" className="button" disabled={unavailable} title={backend.enabled ? undefined : '此后端已停用'}
        onClick={() => void run('check', () => http ? probeBackend(backend.id) : onBackendAction(backend.id, 'warmup'))}>
        {http ? (pending === 'check' ? '正在探测…' : '在线探测') : `${conversation}检查/预热`}
      </button>
      {backend.type === 'colab_drive' && <button type="button" className="button backend-stop" disabled={unavailable}
        onClick={() => setConfirmStop(true)}>{conversation}查看停机指引</button>}
    </div>
    {confirmStopPresence.present && <Dialog title="旧版 Colab 后端停机指引" closing={confirmStopPresence.closing} onClose={() => setConfirmStop(false)}>
      <p className="backend-target">后端 <strong>{backend.name}</strong></p>
      <p>插件不会自动停机。请在 Colab 中断开并删除运行时；这会中断正在进行的生图。</p>
      <div className="button-row backend-confirm">
        <button type="button" className="button" autoFocus disabled={confirmStopPresence.closing} onClick={() => setConfirmStop(false)}>取消</button>
        <button type="button" className="button danger" disabled={unavailable || confirmStopPresence.closing} onClick={() => {
          if (!confirmStop || confirmStopPresence.closing) return;
          setConfirmStop(false);
          void run('stop', () => onBackendAction(backend.id, 'stop'));
        }}>{conversation}获取指引</button>
      </div>
    </Dialog>}
  </section>;
}
