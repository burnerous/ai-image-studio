import { AlertCircle, Check, EyeOff, LoaderCircle } from 'lucide-react';
import type { PointerEvent } from 'react';
import type { CanvasLivePreview, ComfyGraph, NodeMapping, NodePosition, NormalizedNodeDef } from '../../lib/contracts';
import { arePortTypesCompatible } from './graphOps';
import {
  mappingBadgesForNode, NODE_WIDTH, nodeDisplayParams, nodeInputPorts, nodeOutputPorts, portColor,
} from './layout';

export type NodeRunState = 'idle' | 'executing' | 'executed' | 'cached' | 'error';

export function NodeCard({
  nodeId,
  graph,
  position,
  def,
  mapping,
  selected,
  runState,
  progress,
  preview,
  contextHint,
  readOnly,
  connectingFrom,
  onSelect,
  onDragStart,
  onStartConnect,
}: {
  nodeId: string;
  graph: ComfyGraph;
  position: NodePosition;
  def?: NormalizedNodeDef;
  mapping?: Partial<NodeMapping>;
  selected: boolean;
  runState: NodeRunState;
  progress: { value: number; max: number } | null;
  preview?: CanvasLivePreview | null;
  contextHint?: string;
  readOnly?: boolean;
  connectingFrom?: { sourceId: string; sourceSlot: number; dataType: string } | null;
  onSelect: (nodeId: string, additive: boolean) => void;
  onDragStart: (nodeId: string, event: PointerEvent<HTMLDivElement>) => void;
  onStartConnect?: (source: { sourceId: string; sourceSlot: number; dataType: string }, event: PointerEvent<HTMLElement>) => void;
}) {
  const node = graph[nodeId];
  if (!node) return null;
  const title = typeof node._meta?.title === 'string' && node._meta.title.trim() ? node._meta.title.trim() : node.class_type;
  const bypassed = node._meta?.studio_bypassed === true;
  const inputPorts = nodeInputPorts(node, def);
  const outputPorts = nodeOutputPorts(nodeId, graph, def);
  const portRows = Math.max(inputPorts.length, outputPorts.length, 1);
  const params = nodeDisplayParams(node);
  const badges = mappingBadgesForNode(nodeId, mapping);
  const percent = progress && progress.max > 0 ? Math.min(100, Math.max(0, Math.round((progress.value / progress.max) * 100))) : 0;

  return <article
    className={`canvas-node${selected ? ' is-selected' : ''}${bypassed ? ' is-bypassed' : ''}`}
    data-run-state={runState}
    style={{ transform: `translate(${position.x}px, ${position.y}px)`, inlineSize: `${NODE_WIDTH}px` }}
    onClick={(event) => {
      event.stopPropagation();
      if ((event.target as HTMLElement).closest?.('.canvas-node-head')) return;
      onSelect(nodeId, event.shiftKey);
    }}
  >
    <div
      className="canvas-node-head"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        if (event.shiftKey || !selected) onSelect(nodeId, event.shiftKey);
        onDragStart(nodeId, event);
      }}
    >
      <span className="canvas-node-id">#{nodeId}</span>
      <span className="canvas-node-title" title={`${title} (${node.class_type})`}>{title}</span>
      <span className="canvas-node-state">
        {bypassed && <EyeOff size={13} aria-label="已绕过" />}
        {!bypassed && runState === 'executing' && <LoaderCircle size={13} className="spin" aria-label="执行中" />}
        {!bypassed && (runState === 'executed' || runState === 'cached') && <Check size={13} aria-label={runState === 'cached' ? '缓存命中' : '已完成'} />}
        {!bypassed && runState === 'error' && <AlertCircle size={13} aria-label="执行报错" />}
      </span>
    </div>

    <div className="canvas-node-meta">
      <span className="canvas-node-type">{node.class_type}</span>
      {badges.length > 0 && <div className="canvas-node-badges">
        {badges.map(({ key, label }) => (
          <span key={key} className="canvas-badge" data-badge={key} title={key === 'lora_anchor' ? contextHint : undefined}>{label}</span>
        ))}
      </div>}
    </div>

    {runState === 'executing' && progress && <div className="canvas-node-progress" role="progressbar" aria-valuenow={progress.value} aria-valuemin={0} aria-valuemax={progress.max}>
      <span className="canvas-node-progress-bar" style={{ inlineSize: `${percent}%` }} />
      <span className="canvas-node-progress-label">{progress.value}/{progress.max}</span>
    </div>}

    <div className="canvas-node-ports">
      {Array.from({ length: portRows }, (_, idx) => {
        const inp = inputPorts[idx];
        const out = outputPorts[idx];
        const compat = inp && connectingFrom
          ? (connectingFrom.sourceId !== nodeId && arePortTypesCompatible(connectingFrom.dataType, inp.dataType) ? 'valid' : 'invalid')
          : undefined;
        return <div key={idx} className="canvas-port-row">
          <span
            className={`canvas-port-in${inp && !inp.connected ? ' is-unconnected' : ''}`}
            data-port-node={inp ? nodeId : undefined}
            data-port-field={inp ? inp.field : undefined}
            data-port-type={inp ? inp.dataType : undefined}
            data-connect-compat={compat}
          >
            {inp && <>
              <i
                className={`canvas-port-dot${inp.connected ? '' : ' is-hollow'}`}
                style={inp.connected ? { background: portColor(inp.dataType) } : { borderColor: portColor(inp.dataType) }}
              />
              <span>{inp.field}</span>
            </>}
          </span>
          <span className="canvas-port-out">
            {out && <>
              <span>{out.name}</span>
              <i
                className={`canvas-port-dot${!readOnly && onStartConnect ? ' is-connectable' : ''}`}
                style={{ background: portColor(out.dataType) }}
                title={!readOnly && onStartConnect ? `从 ${out.name} (${out.dataType}) 拖线连接` : out.dataType}
                onPointerDown={!readOnly && onStartConnect ? (event) => {
                  if (event.button !== 0) return;
                  event.stopPropagation();
                  onStartConnect({ sourceId: nodeId, sourceSlot: out.slot, dataType: out.dataType }, event);
                } : undefined}
              />
            </>}
          </span>
        </div>;
      })}
    </div>

    {params.length > 0 && <dl className="canvas-node-params">
      {params.map(({ key, value }) => (
        <div key={key}><dt>{key}</dt><dd title={value}>{value}</dd></div>
      ))}
    </dl>}

    {runState === 'executing' && preview?.data_url && (!preview.node_id || preview.node_id === nodeId) && (
      <div className="canvas-node-preview">
        <img src={preview.data_url} alt="采样实时潜空间预览" />
      </div>
    )}
  </article>;
}
