import type { ComfyGraph, NodePosition, NormalizedNodeDef } from '../../lib/contracts';
import type { CanvasEdge } from './layout';
import { NODE_WIDTH, portColor, portOffsets } from './layout';

export interface DraftConnectionPreview {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  color: string;
}

export function EdgeLayer({
  edges,
  graph,
  positions,
  defs,
  selectedNodeId,
  selectedEdgeId,
  executingNodeId,
  draftConnection,
  onSelectEdge,
}: {
  edges: readonly CanvasEdge[];
  graph: ComfyGraph;
  positions: Readonly<Record<string, NodePosition>>;
  defs?: Readonly<Record<string, NormalizedNodeDef>>;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  executingNodeId: string | null;
  draftConnection?: DraftConnectionPreview | null;
  onSelectEdge?: (edgeId: string) => void;
}) {
  return <svg className="canvas-edges" aria-hidden="true">
    {edges.map((edge) => {
      const srcPos = positions[edge.sourceId];
      const dstPos = positions[edge.targetId];
      if (!srcPos || !dstPos) return null;
      const srcPorts = portOffsets(edge.sourceId, graph, defs);
      const dstPorts = portOffsets(edge.targetId, graph, defs);
      const srcOffset = srcPorts.outputs.get(edge.sourceSlot);
      if (srcOffset === undefined) return null;
      const dstOffset = dstPorts.inputs.get(edge.targetField) ?? dstPorts.firstInput;
      const x1 = srcPos.x + NODE_WIDTH;
      const y1 = srcPos.y + srcOffset;
      const x2 = dstPos.x;
      const y2 = dstPos.y + dstOffset;
      const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      const selected = selectedEdgeId === edge.id;
      const highlighted = selected || selectedNodeId === edge.sourceId || selectedNodeId === edge.targetId;
      const active = executingNodeId !== null && edge.targetId === executingNodeId;
      const bypassed = graph[edge.sourceId]?._meta?.studio_bypassed === true
        || graph[edge.targetId]?._meta?.studio_bypassed === true;
      return <g key={edge.id}>
        <path
          d={d}
          className={`canvas-edge${selected ? ' is-selected' : ''}${highlighted ? ' is-highlighted' : ''}${active ? ' is-active' : ''}${bypassed ? ' is-bypassed' : ''}`}
          stroke={portColor(edge.dataType)}
        />
        {onSelectEdge && (
          <path
            d={d}
            className="canvas-edge-hit"
            onPointerDown={(event) => { event.stopPropagation(); onSelectEdge(edge.id); }}
          />
        )}
      </g>;
    })}
    {draftConnection && (() => {
      const { fromX, fromY, toX, toY, color } = draftConnection;
      const dx = Math.max(48, Math.abs(toX - fromX) * 0.45);
      const d = `M ${fromX} ${fromY} C ${fromX + dx} ${fromY}, ${toX - dx} ${toY}, ${toX} ${toY}`;
      return <path d={d} className="canvas-edge is-draft" stroke={color} />;
    })()}
  </svg>;
}
