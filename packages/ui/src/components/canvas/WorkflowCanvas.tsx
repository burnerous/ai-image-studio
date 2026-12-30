import { ChevronDown, ChevronUp, Keyboard, LocateFixed, LayoutGrid, Minus, Plus, Unlink } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, MouseEvent, PointerEvent } from 'react';
import type {
  CanvasGroup, CanvasStatusSnapshot, CanvasViewport, ComfyGraph, NodeMapping, NodePosition, NormalizedNodeDef,
} from '../../lib/contracts';
import { EdgeLayer } from './EdgeLayer';
import type { DraftConnectionPreview } from './EdgeLayer';
import { nodesInsideGroup } from './graphOps';
import { GroupLayer } from './GroupLayer';
import { computeFitViewport, extractEdges, NODE_WIDTH, portColor, portOffsets } from './layout';
import { NodeCard } from './NodeCard';
import type { NodeRunState } from './NodeCard';

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2.0;

export function computeWheelZoomViewport(
  current: CanvasViewport,
  cursorX: number,
  cursorY: number,
  deltaY: number,
  modifierPressed: boolean,
): CanvasViewport | null {
  if (!modifierPressed || deltaY === 0) return null;
  const factor = deltaY < 0 ? 1.12 : 0.89;
  const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(current.zoom * factor * 1000) / 1000));
  if (nextZoom === current.zoom) return null;
  const ratio = nextZoom / current.zoom;
  return {
    x: Math.round(cursorX - (cursorX - current.x) * ratio),
    y: Math.round(cursorY - (cursorY - current.y) * ratio),
    zoom: nextZoom,
  };
}

export function handleCanvasWheelEvent(
  event: Pick<globalThis.WheelEvent, 'ctrlKey' | 'metaKey' | 'clientX' | 'clientY' | 'deltaY' | 'preventDefault'>,
  rect: Pick<DOMRect, 'left' | 'top'>,
  current: CanvasViewport,
  wheelActive: boolean,
): { handled: boolean; next: CanvasViewport | null } {
  if (!wheelActive && !event.ctrlKey && !event.metaKey) return { handled: false, next: null };
  event.preventDefault();
  const next = computeWheelZoomViewport(
    current,
    event.clientX - rect.left,
    event.clientY - rect.top,
    event.deltaY,
    true,
  );
  return { handled: true, next };
}

function resolveRunState(nodeId: string, status: CanvasStatusSnapshot | null): NodeRunState {
  if (!status) return 'idle';
  if (status.error?.node_id === nodeId) return 'error';
  if (status.executing_node_id === nodeId) return 'executing';
  if (status.cached_nodes.includes(nodeId)) return 'cached';
  if (status.executed_nodes.includes(nodeId)) return 'executed';
  return 'idle';
}

export interface ConnectAttempt {
  sourceId: string;
  sourceSlot: number;
  targetId: string;
  targetField: string;
  sourceType: string;
  targetType: string;
}

export function WorkflowCanvas({
  graph,
  positions,
  groups,
  viewport,
  defs,
  mapping,
  selectedNodeId,
  selectedNodeIds,
  selectedEdgeId,
  selectedGroupId,
  status,
  contextHint,
  readOnly,
  fitSignal,
  onSelectNode,
  onSelectEdge,
  onSelectGroup,
  onPositionsChange,
  onGroupsChange,
  onGroupDragCommit,
  onViewportChange,
  onAutoLayout,
  onConnectEdge,
  onDisconnectEdge,
  onRequestAddNode,
  onOpenShortcuts,
  onFileDrop,
}: {
  graph: ComfyGraph;
  positions: Record<string, NodePosition>;
  groups?: readonly CanvasGroup[];
  viewport: CanvasViewport;
  defs?: Readonly<Record<string, NormalizedNodeDef>>;
  mapping?: Partial<NodeMapping>;
  selectedNodeId: string | null;
  selectedNodeIds?: readonly string[];
  selectedEdgeId: string | null;
  selectedGroupId?: string | null;
  status: CanvasStatusSnapshot | null;
  contextHint?: string;
  readOnly?: boolean;
  fitSignal?: number;
  onSelectNode: (nodeId: string | null, additive?: boolean) => void;
  onSelectEdge: (edgeId: string | null) => void;
  onSelectGroup?: (groupId: string | null) => void;
  onPositionsChange: (next: Record<string, NodePosition>, commit: boolean) => void;
  onGroupsChange?: (nextGroups: CanvasGroup[], commit: boolean, nextPositions?: Record<string, NodePosition>) => void;
  onGroupDragCommit?: (
    originGroups: CanvasGroup[],
    originPositions: Record<string, NodePosition>,
    nextGroups: CanvasGroup[],
    nextPositions?: Record<string, NodePosition>,
  ) => void;
  onViewportChange: (next: CanvasViewport, commit: boolean) => void;
  onAutoLayout: () => void;
  onConnectEdge?: (attempt: ConnectAttempt) => void;
  onDisconnectEdge?: (targetId: string, targetField: string) => void;
  onRequestAddNode?: (worldPos: NodePosition) => void;
  onOpenShortcuts?: () => void;
  onFileDrop?: (file: File) => void;
}) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [dropActive, setDropActive] = useState(false);
  const [wheelActive, setWheelActive] = useState(false);
  const [previewCollapsed, setPreviewCollapsed] = useState(false);
  const wheelActiveRef = useRef(false);
  const [draftConn, setDraftConn] = useState<(DraftConnectionPreview & { sourceId: string; sourceSlot: number; dataType: string }) | null>(null);
  const dragRef = useRef<
    | { kind: 'pan'; startX: number; startY: number; origin: CanvasViewport; latest: CanvasViewport }
    | { kind: 'node'; nodeId: string; startX: number; startY: number; memberOrigins: Record<string, NodePosition>; latest: Record<string, NodePosition>; moved: boolean }
    | { kind: 'group-move'; groupId: string; startX: number; startY: number; origin: CanvasGroup; originGroups: CanvasGroup[]; originPositions: Record<string, NodePosition>; memberOrigins: Record<string, NodePosition>; latestGroups: CanvasGroup[]; latestPositions?: Record<string, NodePosition>; moved: boolean }
    | { kind: 'group-resize'; groupId: string; startX: number; startY: number; origin: CanvasGroup; originGroups: CanvasGroup[]; originPositions: Record<string, NodePosition>; latestGroups: CanvasGroup[]; moved: boolean }
    | { kind: 'connect'; sourceId: string; sourceSlot: number; dataType: string; fromX: number; fromY: number }
    | null
  >(null);
  const lastFitSignalRef = useRef(fitSignal ?? 0);

  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const onViewportChangeRef = useRef(onViewportChange);
  onViewportChangeRef.current = onViewportChange;
  const groupsRef = useRef<readonly CanvasGroup[]>(groups ?? []);
  groupsRef.current = groups ?? [];
  const selectedNodeIdsRef = useRef<readonly string[]>(selectedNodeIds ?? []);
  selectedNodeIdsRef.current = selectedNodeIds ?? [];

  const edges = useMemo(() => extractEdges(graph, defs), [graph, defs]);
  const nodeIds = useMemo(() => Object.keys(graph), [graph]);
  const selectedEdge = selectedEdgeId ? edges.find((edge) => edge.id === selectedEdgeId) : undefined;

  const handleFit = useCallback(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const fitted = computeFitViewport(positionsRef.current, graph, el.clientWidth, el.clientHeight, defs);
    onViewportChange(fitted, true);
  }, [defs, graph, onViewportChange]);

  useEffect(() => {
    if (fitSignal && fitSignal > lastFitSignalRef.current) {
      lastFitSignalRef.current = fitSignal;
      handleFit();
    }
  }, [fitSignal, handleFit]);

  const handleZoomStep = useCallback((factor: number) => {
    const el = surfaceRef.current;
    const current = viewportRef.current;
    const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(current.zoom * factor * 1000) / 1000));
    const cx = el ? el.clientWidth / 2 : 0;
    const cy = el ? el.clientHeight / 2 : 0;
    const ratio = nextZoom / current.zoom;
    onViewportChange({
      x: Math.round(cx - (cx - current.x) * ratio),
      y: Math.round(cy - (cy - current.y) * ratio),
      zoom: nextZoom,
    }, true);
  }, [onViewportChange]);

  function clientToWorld(clientX: number, clientY: number): NodePosition {
    const rect = surfaceRef.current?.getBoundingClientRect();
    const vp = viewportRef.current;
    if (!rect) return { x: 48, y: 48 };
    return {
      x: (clientX - rect.left - vp.x) / (vp.zoom || 1),
      y: (clientY - rect.top - vp.y) / (vp.zoom || 1),
    };
  }

  function onSurfacePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (
      target.closest('.canvas-hud')
      || target.closest('.canvas-live-preview')
      || target.closest('.canvas-node')
      || target.closest('.canvas-edge-hit')
      || target.closest('.canvas-group-head')
      || target.closest('.canvas-group-resize')
    ) return;
    onSelectNode(null);
    onSelectEdge(null);
    onSelectGroup?.(null);
    dragRef.current = {
      kind: 'pan',
      startX: event.clientX,
      startY: event.clientY,
      origin: viewportRef.current,
      latest: viewportRef.current,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onSurfaceDoubleClick(event: MouseEvent<HTMLDivElement>) {
    if (readOnly || !onRequestAddNode) return;
    const target = event.target as HTMLElement;
    if (target.closest('.canvas-hud') || target.closest('.canvas-live-preview') || target.closest('.canvas-node') || target.closest('.canvas-group-head')) return;
    onRequestAddNode(clientToWorld(event.clientX, event.clientY));
  }

  function onNodeDragStart(nodeId: string, event: PointerEvent<HTMLDivElement>) {
    const origin = positionsRef.current[nodeId];
    if (!origin) return;
    const multi = selectedNodeIdsRef.current;
    const dragIds = !event.shiftKey && multi.length > 1 && multi.includes(nodeId) ? multi : [nodeId];
    const memberOrigins: Record<string, NodePosition> = {};
    for (const id of dragIds) {
      if (positionsRef.current[id]) memberOrigins[id] = positionsRef.current[id];
    }
    dragRef.current = {
      kind: 'node',
      nodeId,
      startX: event.clientX,
      startY: event.clientY,
      memberOrigins,
      latest: positionsRef.current,
      moved: false,
    };
    surfaceRef.current?.setPointerCapture?.(event.pointerId);
  }

  function onStartMoveGroup(groupId: string, event: PointerEvent<HTMLDivElement>) {
    if (readOnly || !onGroupsChange) return;
    const group = groupsRef.current.find((g) => g.id === groupId);
    if (!group) return;
    const memberOrigins: Record<string, NodePosition> = {};
    if (!event.altKey) {
      for (const id of nodesInsideGroup(group, graph, positionsRef.current, defs)) {
        if (positionsRef.current[id]) memberOrigins[id] = positionsRef.current[id];
      }
    }
    dragRef.current = {
      kind: 'group-move',
      groupId,
      startX: event.clientX,
      startY: event.clientY,
      origin: group,
      originGroups: structuredClone([...groupsRef.current]),
      originPositions: structuredClone(positionsRef.current),
      memberOrigins,
      latestGroups: [...groupsRef.current],
      moved: false,
    };
    surfaceRef.current?.setPointerCapture?.(event.pointerId);
  }

  function onStartResizeGroup(groupId: string, event: PointerEvent<HTMLDivElement>) {
    if (readOnly || !onGroupsChange) return;
    const group = groupsRef.current.find((g) => g.id === groupId);
    if (!group) return;
    dragRef.current = {
      kind: 'group-resize',
      groupId,
      startX: event.clientX,
      startY: event.clientY,
      origin: group,
      originGroups: structuredClone([...groupsRef.current]),
      originPositions: structuredClone(positionsRef.current),
      latestGroups: [...groupsRef.current],
      moved: false,
    };
    surfaceRef.current?.setPointerCapture?.(event.pointerId);
  }

  function onStartConnect(source: { sourceId: string; sourceSlot: number; dataType: string }, event: PointerEvent<HTMLElement>) {
    if (readOnly || !onConnectEdge) return;
    const srcPos = positionsRef.current[source.sourceId] ?? { x: 48, y: 48 };
    const srcPorts = portOffsets(source.sourceId, graph, defs);
    const fromX = srcPos.x + NODE_WIDTH;
    const fromY = srcPos.y + (srcPorts.outputs.get(source.sourceSlot) ?? srcPorts.firstOutput);
    const cursor = clientToWorld(event.clientX, event.clientY);
    onSelectEdge(null);
    dragRef.current = { kind: 'connect', ...source, fromX, fromY };
    setDraftConn({ ...source, fromX, fromY, toX: cursor.x, toY: cursor.y, color: portColor(source.dataType) });
    surfaceRef.current?.setPointerCapture?.(event.pointerId);
  }

  function onSurfacePointerMove(event: PointerEvent<HTMLDivElement>) {
    const active = dragRef.current;
    if (!active) return;
    if (active.kind === 'connect') {
      const cursor = clientToWorld(event.clientX, event.clientY);
      setDraftConn({
        sourceId: active.sourceId,
        sourceSlot: active.sourceSlot,
        dataType: active.dataType,
        fromX: active.fromX,
        fromY: active.fromY,
        toX: cursor.x,
        toY: cursor.y,
        color: portColor(active.dataType),
      });
      return;
    }
    const dx = event.clientX - active.startX;
    const dy = event.clientY - active.startY;
    if (active.kind === 'pan') {
      const next: CanvasViewport = {
        x: Math.round(active.origin.x + dx),
        y: Math.round(active.origin.y + dy),
        zoom: active.origin.zoom,
      };
      active.latest = next;
      onViewportChange(next, false);
    } else if (active.kind === 'node') {
      const zoom = viewportRef.current.zoom || 1;
      const wdx = dx / zoom;
      const wdy = dy / zoom;
      const nextMap = { ...positionsRef.current };
      for (const [id, orig] of Object.entries(active.memberOrigins)) {
        nextMap[id] = { x: Math.round(orig.x + wdx), y: Math.round(orig.y + wdy) };
      }
      active.latest = nextMap;
      active.moved = dx !== 0 || dy !== 0;
      onPositionsChange(nextMap, false);
    } else if (active.kind === 'group-move') {
      const zoom = viewportRef.current.zoom || 1;
      const wdx = dx / zoom;
      const wdy = dy / zoom;
      const nextGroups = groupsRef.current.map((g) => (
        g.id === active.groupId
          ? { ...g, x: Math.round(active.origin.x + wdx), y: Math.round(active.origin.y + wdy) }
          : g
      ));
      let nextPositions: Record<string, NodePosition> | undefined;
      if (Object.keys(active.memberOrigins).length > 0) {
        nextPositions = { ...positionsRef.current };
        for (const [id, orig] of Object.entries(active.memberOrigins)) {
          nextPositions[id] = { x: Math.round(orig.x + wdx), y: Math.round(orig.y + wdy) };
        }
      }
      active.latestGroups = nextGroups;
      active.latestPositions = nextPositions;
      active.moved = dx !== 0 || dy !== 0;
      onGroupsChange?.(nextGroups, false, nextPositions);
    } else if (active.kind === 'group-resize') {
      const zoom = viewportRef.current.zoom || 1;
      const nextWidth = Math.min(8000, Math.max(180, Math.round(active.origin.width + dx / zoom)));
      const nextHeight = Math.min(8000, Math.max(120, Math.round(active.origin.height + dy / zoom)));
      const nextGroups = groupsRef.current.map((g) => (
        g.id === active.groupId ? { ...g, width: nextWidth, height: nextHeight } : g
      ));
      active.latestGroups = nextGroups;
      active.moved = dx !== 0 || dy !== 0;
      onGroupsChange?.(nextGroups, false);
    }
  }

  function finishDrag(event: PointerEvent<HTMLDivElement>) {
    const active = dragRef.current;
    if (!active) return;
    dragRef.current = null;
    try { event.currentTarget.releasePointerCapture?.(event.pointerId); } catch {}
    if (active.kind === 'connect') {
      setDraftConn(null);
      if (onConnectEdge && typeof document.elementsFromPoint === 'function') {
        const hit = document.elementsFromPoint(event.clientX, event.clientY)
          .map((el) => (el as HTMLElement).closest?.('[data-port-node][data-port-field]'))
          .find(Boolean) as HTMLElement | undefined;
        const targetId = hit?.getAttribute('data-port-node');
        const targetField = hit?.getAttribute('data-port-field');
        const targetType = hit?.getAttribute('data-port-type') ?? 'UNKNOWN';
        if (targetId && targetField) {
          onConnectEdge({
            sourceId: active.sourceId,
            sourceSlot: active.sourceSlot,
            targetId,
            targetField,
            sourceType: active.dataType,
            targetType,
          });
        }
      }
      return;
    }
    if (active.kind === 'pan') {
      if (active.latest.x !== active.origin.x || active.latest.y !== active.origin.y) {
        onViewportChange(active.latest, true);
      }
    } else if (active.kind === 'node') {
      if (active.moved) {
        onPositionsChange(active.latest, true);
      }
    } else if (active.kind === 'group-move') {
      if (active.moved) {
        if (onGroupDragCommit) {
          onGroupDragCommit(active.originGroups, active.originPositions, active.latestGroups, active.latestPositions);
        } else {
          onGroupsChange?.(active.latestGroups, true, active.latestPositions);
        }
      }
    } else if (active.kind === 'group-resize') {
      if (active.moved) {
        if (onGroupDragCommit) {
          onGroupDragCommit(active.originGroups, active.originPositions, active.latestGroups);
        } else {
          onGroupsChange?.(active.latestGroups, true);
        }
      }
    }
  }

  function cancelDrag(event: PointerEvent<HTMLDivElement>) {
    const active = dragRef.current;
    if (!active) return;
    dragRef.current = null;
    try { event.currentTarget.releasePointerCapture?.(event.pointerId); } catch {}
    if (active.kind === 'connect') {
      setDraftConn(null);
    } else if (active.kind === 'pan') {
      onViewportChange(active.origin, false);
    } else if (active.kind === 'node') {
      onPositionsChange({ ...positionsRef.current, ...active.memberOrigins }, false);
    } else if (active.kind === 'group-move') {
      onGroupsChange?.(active.originGroups, false, active.originPositions);
    } else if (active.kind === 'group-resize') {
      onGroupsChange?.(active.originGroups, false);
    }
  }

  useEffect(() => {
    const onDocumentPointerDown = (event: globalThis.PointerEvent) => {
      const el = surfaceRef.current;
      const target = event.target;
      const inside = Boolean(el && typeof Node !== 'undefined' && target instanceof Node && el.contains(target));
      wheelActiveRef.current = inside;
      setWheelActive((prev) => (prev === inside ? prev : inside));
    };
    document.addEventListener('pointerdown', onDocumentPointerDown, true);
    return () => document.removeEventListener('pointerdown', onDocumentPointerDown, true);
  }, []);

  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const onWheel = (event: globalThis.WheelEvent) => {
      const { next } = handleCanvasWheelEvent(event, el.getBoundingClientRect(), viewportRef.current, wheelActiveRef.current);
      if (next) onViewportChangeRef.current(next, true);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    if (!onFileDrop) return;
    if (event.dataTransfer.types.includes('Files')) {
      event.preventDefault();
      if (!dropActive) setDropActive(true);
    }
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    setDropActive(false);
    if (!onFileDrop) return;
    event.preventDefault();
    const file = event.dataTransfer.files?.[0];
    if (file) onFileDrop(file);
  }

  useEffect(() => {
    setDropActive(false);
    setDraftConn(null);
  }, [graph]);

  const mode = status?.connection_mode ?? 'offline';
  const connLabel = mode === 'websocket'
    ? (status?.connected ? '实时 /ws' : 'WS 重连中')
    : mode === 'queue_polling'
      ? (status?.live_stream ? '隧道实时流' : status?.connected ? '队列轮询' : '轮询异常')
      : '离线模式';
  const connState = mode === 'offline' ? 'offline' : status?.connected ? 'online' : 'warn';

  return <div
    ref={surfaceRef}
    className={`canvas-surface${dropActive ? ' is-drop-active' : ''}${draftConn ? ' is-connecting' : ''}${wheelActive ? ' is-wheel-active' : ''}`}
    onPointerDown={onSurfacePointerDown}
    onDoubleClick={onSurfaceDoubleClick}
    onPointerMove={onSurfacePointerMove}
    onPointerUp={finishDrag}
    onPointerCancel={cancelDrag}
    onDragOver={onDragOver}
    onDragLeave={() => setDropActive(false)}
    onDrop={onDrop}
    role="region"
    aria-label={readOnly ? 'ComfyUI 工作流只读画布' : 'ComfyUI 工作流画布'}
  >
    <div
      className="canvas-world"
      style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})` }}
    >
      <GroupLayer
        groups={groups ?? []}
        selectedGroupId={selectedGroupId ?? null}
        readOnly={readOnly}
        onSelectGroup={(groupId) => { onSelectNode(null); onSelectEdge(null); onSelectGroup?.(groupId); }}
        onStartMoveGroup={onStartMoveGroup}
        onStartResizeGroup={onStartResizeGroup}
      />
      <EdgeLayer
        edges={edges}
        graph={graph}
        positions={positions}
        defs={defs}
        selectedNodeId={selectedNodeId}
        selectedEdgeId={selectedEdgeId}
        executingNodeId={status?.executing_node_id ?? null}
        draftConnection={draftConn}
        onSelectEdge={(edgeId) => { onSelectNode(null); onSelectGroup?.(null); onSelectEdge(edgeId); }}
      />
      {nodeIds.map((nodeId) => {
        const pos = positions[nodeId] ?? { x: 48, y: 48 };
        const runState = resolveRunState(nodeId, status);
        const progress = runState === 'executing' && status?.progress ? status.progress : null;
        return <NodeCard
          key={nodeId}
          nodeId={nodeId}
          graph={graph}
          position={pos}
          def={defs?.[graph[nodeId].class_type]}
          mapping={mapping}
          selected={selectedNodeId === nodeId || (selectedNodeIds?.includes(nodeId) ?? false)}
          runState={runState}
          progress={progress}
          preview={status?.preview ?? null}
          contextHint={contextHint}
          readOnly={readOnly}
          connectingFrom={draftConn ? { sourceId: draftConn.sourceId, sourceSlot: draftConn.sourceSlot, dataType: draftConn.dataType } : null}
          onSelect={(id, additive) => { onSelectNode(id, additive); }}
          onDragStart={onNodeDragStart}
          onStartConnect={onStartConnect}
        />;
      })}
    </div>

    <div className="canvas-hud">
      {!readOnly && selectedEdge && onDisconnectEdge && (
        <button
          type="button"
          className="button danger canvas-hud-unlink"
          onClick={() => { onDisconnectEdge(selectedEdge.targetId, selectedEdge.targetField); onSelectEdge(null); }}
        >
          <Unlink size={13} aria-hidden="true" />断开连线
        </button>
      )}
      <span className="canvas-status-pill" data-state={connState} title={status?.reason}>
        <i className="canvas-status-dot" aria-hidden="true" />
        {connLabel}
      </span>
      {status && (status.queue_running_count > 0 || status.queue_pending_count > 0) && (
        <span className="canvas-queue-pill">
          运行 {status.queue_running_count} · 排队 {status.queue_pending_count}
        </span>
      )}
      <span
        className="canvas-zoom-mode"
        data-active={wheelActive ? 'true' : 'false'}
        title={wheelActive ? '当前滚轮缩放画布；点击画布外恢复页面滑动' : '当前滚轮滑动页面；点击画布启用滚轮缩放'}
      >
        {wheelActive ? '滚轮缩放中' : '点画布缩放'}
      </span>
      <div className="canvas-hud-buttons">
        <button type="button" className="button icon-button" title="缩小画布" aria-label="缩小画布" onClick={() => handleZoomStep(0.85)}>
          <Minus size={14} aria-hidden="true" />
        </button>
        <span className="canvas-zoom-label" title={wheelActive ? '滚轮缩放画布中；点击画布外恢复页面滑动' : '点击画布启用滚轮缩放（也支持 Ctrl+滚轮）'}>{Math.round(viewport.zoom * 100)}%</span>
        <button type="button" className="button icon-button" title="放大画布" aria-label="放大画布" onClick={() => handleZoomStep(1.18)}>
          <Plus size={14} aria-hidden="true" />
        </button>
        <button type="button" className="button icon-button" title="适配画布 (F)" aria-label="适配画布" onClick={handleFit}>
          <LocateFixed size={14} aria-hidden="true" />
        </button>
        <button type="button" className="button icon-button" title="重新自动排版" aria-label="重新自动排版" onClick={onAutoLayout}>
          <LayoutGrid size={14} aria-hidden="true" />
        </button>
        {onOpenShortcuts && (
          <button type="button" className="button icon-button" title="快捷键速查 (?)" aria-label="快捷键速查" onClick={onOpenShortcuts}>
            <Keyboard size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>

    {status?.executing_node_id && status.preview?.data_url && (
      <div className="canvas-live-preview" aria-label="实时采样预览">
        <div className="canvas-live-preview-head">
          <span>
            实时预览
            {status.preview.node_id ? ` · #${status.preview.node_id}` : ''}
            {status.progress ? ` (${status.progress.value}/${status.progress.max})` : ''}
          </span>
          <button
            type="button"
            className="button icon-button"
            aria-label={previewCollapsed ? '展开实时预览' : '收起实时预览'}
            onClick={() => setPreviewCollapsed((v) => !v)}
          >
            {previewCollapsed ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
          </button>
        </div>
        {!previewCollapsed && <img src={status.preview.data_url} alt="采样中潜空间实时预览图" />}
      </div>
    )}

    {dropActive && <div className="canvas-drop-overlay">松开以导入 ComfyUI API JSON 或成品 PNG</div>}
  </div>;
}
