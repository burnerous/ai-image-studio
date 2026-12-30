import { BoxSelect, Copy, Dices, EyeOff, Link2, Sparkles, Trash2, Unlink } from 'lucide-react';
import type { BackendInventory, CanvasGroup, CanvasGroupColor, ComfyGraph, NodeMapping, NormalizedInputSpec, NormalizedNodeDef } from '../../lib/contracts';
import { StudioSelect } from '../StudioSelect';
import { Field } from '../ui';
import { isLinkValue, mappingBadgesForNode } from './layout';

const GROUP_COLORS: { key: CanvasGroupColor; label: string }[] = [
  { key: 'slate', label: '岩灰' },
  { key: 'blue', label: '海蓝' },
  { key: 'emerald', label: '松绿' },
  { key: 'amber', label: '琥珀' },
  { key: 'violet', label: '暮紫' },
  { key: 'rose', label: '玫瑰' },
];

const KNOWN_PASSTHROUGH = new Set([
  'LoraLoader', 'LoraLoaderModelOnly', 'LatentUpscaleBy', 'LatentUpscale',
  'KSampler', 'KSamplerAdvanced', 'ImageScale', 'ImageScaleBy', 'ImageUpscaleWithModel',
]);
const NON_BYPASSABLE_RE = /^(?:SaveImage|PreviewImage|SaveImageWebsocket|ImageSave)$/i;

const FLOAT_FIELD_RE = /(?:^|_)(?:cfg|denoise|strength|weight|scale|ratio|factor|blend|alpha|amount|sigma|multiplier|coeff)(?:$|_)/i;

function canToggleBypass(node: ComfyGraph[string]): { ok: boolean; reason?: string } {
  if (NON_BYPASSABLE_RE.test(node.class_type)) {
    return { ok: false, reason: '保存或预览输出节点不支持绕过。' };
  }
  if (!KNOWN_PASSTHROUGH.has(node.class_type)) {
    return { ok: false, reason: 'Phase 1 仅支持绕过内置确定性透传节点（LoRA / 采样 / 放大等），确保离线与保存后可读。' };
  }
  const hasLink = Object.values(node.inputs).some(isLinkValue);
  return hasLink ? { ok: true } : { ok: false, reason: '缺少可透传的上游连线。' };
}

function offlineComboOptions(classType: string, field: string, inventory: BackendInventory): string[] {
  const lower = field.toLowerCase();
  if (/lora/i.test(classType) || lower.includes('lora_name')) {
    return [...new Set([...inventory.style_loras, ...inventory.character_loras])];
  }
  if (lower.includes('unet_name') || lower.includes('clip_name') || lower.includes('vae_name') || lower.includes('ckpt_name')) {
    return inventory.core_models;
  }
  if (lower === 'sampler_name') {
    return ['euler', 'euler_ancestral', 'heun', 'dpmpp_2m', 'dpmpp_2m_sde', 'dpmpp_sde', 'ddim', 'uni_pc'];
  }
  if (lower === 'scheduler') {
    return ['simple', 'normal', 'karras', 'exponential', 'sgm_uniform', 'beta', 'ddim_uniform'];
  }
  if (lower === 'upscale_method') {
    return ['bicubic', 'bilinear', 'nearest-exact', 'area', 'bislerp'];
  }
  if (lower === 'add_noise' || lower === 'return_with_leftover_noise') {
    return ['enable', 'disable'];
  }
  return [];
}

function isSeedField(field: string): boolean {
  return field === 'seed' || field === 'noise_seed';
}

export function isIntegerField(field: string, value: number, spec?: NormalizedInputSpec): boolean {
  if (spec?.kind === 'INT') return true;
  if (spec?.kind === 'FLOAT') return false;
  if (isSeedField(field)) return true;
  if (FLOAT_FIELD_RE.test(field)) return false;
  return Number.isInteger(value);
}

function isMultilineField(field: string, value: string, multiline?: boolean): boolean {
  return Boolean(multiline) || /text|prompt/i.test(field) || value.includes('\n') || value.length > 48;
}

export function NodeInspector({
  nodeId,
  graph,
  def,
  inventory,
  mapping,
  selectedGroup,
  multiSelectCount,
  readOnly,
  offlineDefs,
  activeStyleNote,
  onSelectNode,
  onUpdateInput,
  onToggleBypass,
  onUpdateMapping,
  onCloneTemplate,
  onDuplicateNode,
  onDeleteNode,
  onDisconnectEdge,
  onCreateGroupFromSelection,
  onUpdateGroup,
  onFitGroup,
  onDeleteGroup,
}: {
  nodeId: string | null;
  graph: ComfyGraph;
  def?: NormalizedNodeDef;
  inventory: BackendInventory;
  mapping?: Partial<NodeMapping>;
  selectedGroup?: CanvasGroup | null;
  multiSelectCount?: number;
  readOnly: boolean;
  offlineDefs: boolean;
  activeStyleNote?: string;
  onSelectNode: (id: string) => void;
  onUpdateInput: (nodeId: string, field: string, value: string | number | boolean) => void;
  onToggleBypass: (nodeId: string, bypassed: boolean) => void;
  onUpdateMapping: (patch: Partial<NodeMapping>) => void;
  onCloneTemplate?: () => void;
  onDuplicateNode?: (nodeId: string) => void;
  onDeleteNode?: (nodeId: string) => void;
  onDisconnectEdge?: (targetId: string, targetField: string) => void;
  onCreateGroupFromSelection?: () => void;
  onUpdateGroup?: (groupId: string, patch: Partial<Omit<CanvasGroup, 'id'>>) => void;
  onFitGroup?: (groupId: string) => void;
  onDeleteGroup?: (groupId: string) => void;
}) {
  if (!nodeId && selectedGroup) {
    return <aside className="canvas-inspector" aria-label={`编组 ${selectedGroup.title} 属性`}>
      <div className="canvas-inspector-head">
        <div>
          <span className="canvas-node-id">编组</span>
          <h3>{selectedGroup.title}</h3>
          <small>{selectedGroup.width} × {selectedGroup.height}</small>
        </div>
        {!readOnly && onDeleteGroup && (
          <button type="button" className="button icon-button" title="删除编组 (Delete)" aria-label="删除编组" onClick={() => onDeleteGroup(selectedGroup.id)}>
            <Trash2 size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="canvas-inspector-section">
        <Field label="编组标题">
          <input
            type="text"
            value={selectedGroup.title}
            maxLength={80}
            disabled={readOnly}
            onChange={(event) => onUpdateGroup?.(selectedGroup.id, { title: event.target.value || '未命名分组' })}
          />
        </Field>
        <div className="fields">
          <span className="muted" style={{ fontSize: '.82rem' }}>配色</span>
          <div className="canvas-color-swatches">
            {GROUP_COLORS.map(({ key, label }) => (
              <button
                key={key}
                type="button"
                className={`canvas-color-swatch${selectedGroup.color === key ? ' is-selected' : ''}`}
                data-group-color={key}
                disabled={readOnly}
                title={label}
                aria-label={`编组颜色：${label}`}
                aria-pressed={selectedGroup.color === key}
                onClick={() => onUpdateGroup?.(selectedGroup.id, { color: key })}
              />
            ))}
          </div>
        </div>
      </div>
      {!readOnly && (
        <div className="canvas-inspector-section">
          <div className="canvas-mapping-actions">
            {onFitGroup && (
              <button type="button" className="button" onClick={() => onFitGroup(selectedGroup.id)}>
                <BoxSelect size={13} aria-hidden="true" />收紧边框
              </button>
            )}
            {onDeleteGroup && (
              <button type="button" className="button danger" onClick={() => onDeleteGroup(selectedGroup.id)}>
                <Trash2 size={13} aria-hidden="true" />删除编组
              </button>
            )}
          </div>
          <small className="muted">删除编组仅移除分组框，不会删除框内节点。拖动标题栏时按住 Alt 可仅移动分组框。</small>
        </div>
      )}
    </aside>;
  }

  if (!nodeId || !Object.hasOwn(graph, nodeId)) {
    return <aside className="canvas-inspector" aria-label="节点属性">
      <div className="canvas-inspector-empty">
        <Sparkles size={18} aria-hidden="true" />
        <p>点选画布上的任意节点查看参数与连线。</p>
        <small className="muted">Shift+点击多选 · Ctrl+G 建组 · ? 查看快捷键</small>
        {readOnly && onCloneTemplate && (
          <button type="button" className="button primary" onClick={onCloneTemplate}>
            <Copy size={14} aria-hidden="true" />克隆为自定义节点图
          </button>
        )}
      </div>
    </aside>;
  }

  const node = graph[nodeId];
  const title = typeof node._meta?.title === 'string' && node._meta.title.trim() ? node._meta.title.trim() : node.class_type;
  const bypassed = node._meta?.studio_bypassed === true;
  const bypassCheck = canToggleBypass(node);
  const badges = mappingBadgesForNode(nodeId, mapping);
  const linkEntries = Object.entries(node.inputs).filter(([, value]) => isLinkValue(value)) as [string, [string, number]][];
  const paramEntries = Object.entries(node.inputs).filter(([, value]) => !isLinkValue(value));

  return <aside className="canvas-inspector" aria-label={`节点 #${nodeId} 属性`}>
    <div className="canvas-inspector-head">
      <div>
        <span className="canvas-node-id">#{nodeId}</span>
        <h3>{title}</h3>
        <small>{node.class_type}</small>
      </div>
      {!readOnly && (
        <div className="canvas-node-actions">
          <label className={`canvas-bypass-toggle${bypassed ? ' is-active' : ''}`} title={bypassCheck.reason}>
            <input
              type="checkbox"
              checked={bypassed}
              disabled={!bypassCheck.ok && !bypassed}
              onChange={(event) => onToggleBypass(nodeId, event.target.checked)}
            />
            <EyeOff size={13} aria-hidden="true" />
            <span>绕过</span>
          </label>
          {onDuplicateNode && (
            <button type="button" className="button icon-button" title="复制节点 (Ctrl+D)" aria-label="复制节点" onClick={() => onDuplicateNode(nodeId)}>
              <Copy size={13} aria-hidden="true" />
            </button>
          )}
          {onDeleteNode && (
            <button type="button" className="button icon-button" title="删除节点 (Delete)" aria-label="删除节点" onClick={() => onDeleteNode(nodeId)}>
              <Trash2 size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>

    {readOnly && onCloneTemplate && (
      <div className="notice canvas-readonly-banner">
        <span>当前为模板只读预览视图。</span>
        <button type="button" className="button primary" onClick={onCloneTemplate}>
          <Copy size={13} aria-hidden="true" />克隆为自定义节点图
        </button>
      </div>
    )}

    {!readOnly && (multiSelectCount ?? 0) > 1 && onCreateGroupFromSelection && (
      <div className="notice canvas-readonly-banner">
        <span>已多选 {multiSelectCount} 个节点</span>
        <button type="button" className="button" onClick={onCreateGroupFromSelection}>
          <BoxSelect size={13} aria-hidden="true" />建组 (Ctrl+G)
        </button>
      </div>
    )}

    {badges.length > 0 && (
      <div className="canvas-inspector-section">
        <strong>下单台槽位映射</strong>
        <div className="canvas-node-badges">
          {badges.map(({ key, label }) => <span key={key} className="canvas-badge" data-badge={key}>{label}</span>)}
        </div>
        {badges.some(({ key }) => key === 'lora_anchor') && activeStyleNote && (
          <small className="muted">{activeStyleNote}</small>
        )}
      </div>
    )}

    {!readOnly && mapping && (
      <div className="canvas-inspector-section">
        <strong>快捷绑定到下单台</strong>
        <div className="canvas-mapping-actions">
          {typeof node.inputs.text === 'string' || typeof node.inputs.prompt === 'string' ? (
            <button type="button" className="button" onClick={() => onUpdateMapping({
              prompt_node_id: nodeId,
              prompt_field: typeof node.inputs.text === 'string' ? 'text' : 'prompt',
            })}>设为正向词</button>
          ) : null}
          {typeof node.inputs.width === 'number' && (
            <button type="button" className="button" onClick={() => onUpdateMapping({ width_node_id: nodeId })}>设为宽度</button>
          )}
          {typeof node.inputs.height === 'number' && (
            <button type="button" className="button" onClick={() => onUpdateMapping({ height_node_id: nodeId })}>设为高度</button>
          )}
          {(typeof node.inputs.seed === 'number' || typeof node.inputs.noise_seed === 'number') && (
            <button type="button" className="button" onClick={() => onUpdateMapping({
              seed_node_id: nodeId,
              seed_field: typeof node.inputs.seed === 'number' ? 'seed' : 'noise_seed',
            })}>设为种子</button>
          )}
          {/lora/i.test(node.class_type) && (
            <button type="button" className="button" onClick={() => onUpdateMapping({ lora_chain_anchor_id: nodeId })}>设为 LoRA 锚点</button>
          )}
          {/save/i.test(node.class_type) && (
            <button type="button" className="button" onClick={() => onUpdateMapping({ save_node_id: nodeId })}>设为保存节点</button>
          )}
        </div>
      </div>
    )}

    <div className="canvas-inspector-section">
      <strong>参数（{paramEntries.length}）</strong>
      {offlineDefs && <small className="muted">当前未获取远端 /object_info，下拉列表使用本地缓存或常用默认值。</small>}
      {paramEntries.length === 0 ? <small className="muted">该节点没有可编辑的常量参数。</small> : (
        <div className="fields">
          {paramEntries.map(([field, rawValue]) => {
            const spec = def?.inputs[field];
            const value = rawValue;
            const remoteOptions = spec?.kind === 'COMBO' ? spec.options ?? [] : [];
            const fallbackOptions = remoteOptions.length === 0 ? offlineComboOptions(node.class_type, field, inventory) : [];
            const comboOptions = remoteOptions.length > 0 ? remoteOptions : fallbackOptions;

            if (typeof value === 'string' && comboOptions.length > 0) {
              const allOptions = comboOptions.includes(value) ? comboOptions : [value, ...comboOptions];
              return <Field key={field} as="div" label={field}>
                <StudioSelect
                  value={value}
                  disabled={readOnly}
                  options={allOptions.map((opt) => ({
                    value: opt,
                    label: opt === value && !comboOptions.includes(value) ? `${opt}（当前值）` : opt,
                  }))}
                  onChange={(next) => onUpdateInput(nodeId, field, next)}
                />
              </Field>;
            }

            if (typeof value === 'boolean' || spec?.kind === 'BOOLEAN') {
              return <label key={field} className="check">
                <input
                  type="checkbox"
                  checked={Boolean(value)}
                  disabled={readOnly}
                  onChange={(event) => onUpdateInput(nodeId, field, event.target.checked)}
                />
                <span>{field}</span>
              </label>;
            }

            if (typeof value === 'number') {
              const isInt = isIntegerField(field, value, spec);
              const step = spec?.step ?? (isInt ? 1 : 0.05);
              return <Field key={field} label={field}>
                <div className="canvas-number-row">
                  <input
                    type="number"
                    value={Number.isFinite(value) ? value : 0}
                    step={step}
                    min={spec?.min}
                    max={spec?.max}
                    disabled={readOnly}
                    onChange={(event) => {
                      const next = event.target.value === '' ? 0 : Number(event.target.value);
                      if (!Number.isFinite(next)) return;
                      onUpdateInput(nodeId, field, isInt ? Math.round(next) : next);
                    }}
                  />
                  {!readOnly && isSeedField(field) && (
                    <button
                      type="button"
                      className="button icon-button"
                      title="随机生成种子"
                      aria-label="随机生成种子"
                      onClick={() => onUpdateInput(nodeId, field, Math.floor(Math.random() * 2147483646) + 1)}
                    ><Dices size={14} aria-hidden="true" /></button>
                  )}
                </div>
              </Field>;
            }

            if (typeof value === 'string') {
              const multiline = isMultilineField(field, value, spec?.multiline);
              return <Field key={field} label={field}>
                {multiline ? (
                  <textarea
                    rows={4}
                    value={value}
                    disabled={readOnly}
                    onChange={(event) => onUpdateInput(nodeId, field, event.target.value)}
                  />
                ) : (
                  <input
                    type="text"
                    value={value}
                    disabled={readOnly}
                    onChange={(event) => onUpdateInput(nodeId, field, event.target.value)}
                  />
                )}
              </Field>;
            }

            return <Field key={field} label={field}>
              <input type="text" readOnly value={JSON.stringify(value)} />
            </Field>;
          })}
        </div>
      )}
    </div>

    {linkEntries.length > 0 && (
      <div className="canvas-inspector-section">
        <strong>上游连线（{linkEntries.length}）</strong>
        <ul className="canvas-link-list">
          {linkEntries.map(([field, [srcId, slot]]) => {
            const srcNode = graph[srcId];
            const srcTitle = typeof srcNode?._meta?.title === 'string' && srcNode._meta.title.trim()
              ? srcNode._meta.title.trim()
              : srcNode?.class_type ?? '未知节点';
            return <li key={field} className="canvas-link-row">
              <button type="button" className="canvas-link-item" onClick={() => onSelectNode(srcId)}>
                <Link2 size={12} aria-hidden="true" />
                <span>{field} ← #{srcId} {srcTitle} [{slot}]</span>
              </button>
              {!readOnly && onDisconnectEdge && (
                <button
                  type="button"
                  className="button icon-button"
                  title={`断开 ${field}`}
                  aria-label={`断开 ${field}`}
                  onClick={() => onDisconnectEdge(nodeId, field)}
                ><Unlink size={12} aria-hidden="true" /></button>
              )}
            </li>;
          })}
        </ul>
      </div>
    )}

    {def && (() => {
      const unconnected = Object.values(def.inputs).filter((spec) => spec.kind === 'LINK' && !isLinkValue(node.inputs[spec.name]));
      if (unconnected.length === 0) return null;
      return <div className="canvas-inspector-section">
        <strong>未连接输入槽（{unconnected.length}）</strong>
        <small className="muted">从画布其他节点的输出圆点拖线接入：</small>
        <div className="canvas-node-badges">
          {unconnected.map((spec) => (
            <span key={spec.name} className="canvas-badge">{spec.name}: {spec.dataType}</span>
          ))}
        </div>
      </div>;
    })()}
  </aside>;
}
