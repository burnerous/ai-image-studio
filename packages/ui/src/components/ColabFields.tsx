import { isProxyUrl } from '../../../server/src/httpUrl.js';
import type { DirectBackend } from '../lib/contracts';
import { StudioSelect } from './StudioSelect';
import { Field } from './ui';

const choices = {
  accelerator: { L4: 'L4', T4: 'T4', A100: 'A100', NONE: 'CPU' },
  launch_profile: { krea2: 'Krea-2' },
  model_source: { drive_first: '优先挂载 Drive', rclone_fallback: '已授权 rclone 备用', hf_direct: '公开 HF 模型直拉到 SSD' },
  transport: { ws_tunnel: '认证 WS 隧道（零公网暴露）', cloudflared: '自动 Cloudflare 隧道兜底（公网）' },
};
const labels = { accelerator: 'GPU', launch_profile: '启动环境', model_source: '模型源', transport: '连接方式' };
type Fields = { value: DirectBackend; patch: (fields: Partial<DirectBackend>) => void };

export function ColabOptions({ field, value, patch, compact, disabled }: Fields & {
  field: keyof typeof choices; compact?: boolean; disabled?: boolean;
}) {
  const select = <StudioSelect compact={compact} ariaLabel={labels[field]} disabled={disabled} value={value[field]}
    options={Object.entries(choices[field]).map(([key, title]) => ({ value: key, label: title }))}
    onChange={(next) => patch({ [field]: next })} />;
  return compact ? select : <Field as="div" label={labels[field]}>{select}</Field>;
}

export function RuntimeFields({ value, patch }: Fields) {
  return <>
    <label className="check"><input type="checkbox" checked={value.high_mem}
      onChange={event => patch({ high_mem: event.target.checked })} />高内存（L4 不适用）</label>
    <Field label="HTTP 代理地址（可选，不含凭据）"><input type="url" maxLength={1024} placeholder="协议、主机和端口"
      value={value.proxy_url ?? ''} onChange={({ currentTarget }) => {
        const url = currentTarget.value;
        currentTarget.setCustomValidity(!url || isProxyUrl(url) ? '' : '仅允许 HTTP 或 HTTPS 协议、主机和可选端口。');
        patch({ proxy_url: url });
      }} /></Field>
    <Field label="空闲自动关机（分钟，0 表示关闭）"><input required type="number" min={0} max={480} step={1}
      value={Number.isNaN(value.idle_shutdown_minutes) ? '' : value.idle_shutdown_minutes}
      onChange={event => patch({ idle_shutdown_minutes: event.currentTarget.valueAsNumber })} /></Field>
  </>;
}
