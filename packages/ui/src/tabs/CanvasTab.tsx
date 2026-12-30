import {
  Activity, ArrowDownToLine, BoxSelect, Copy, Download, ExternalLink, FileJson, FolderOpen, Images, Play, Plus, Redo2, Save, Square, Undo2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BackendControls } from '../components/BackendControls';
import { ColabControls } from '../components/ColabControls';
import { ComfyImport } from '../components/ComfyImport';
import {
  convertUiWorkflowToApi, exportApiGraphToUiWorkflow, exportCleanApiGraph, extractUiClassTypes, isComfyUiWorkflow,
  validateUiWorkflowLimits,
} from '../components/canvas/comfyUiFormat';
import {
  addNodeToGraph, connectEdgeInGraph, createGroupFromSelection, deleteGroupFromList, deleteNodeFromGraph,
  disconnectEdgeInGraph, duplicateNodeInGraph, emptyHistory, fitGroupToMembers, MAX_CANVAS_GROUPS,
  pruneMappingForDeletedNode, pushHistory, stepRedo, stepUndo, updateGroupInList,
} from '../components/canvas/graphOps';
import type { HistoryState } from '../components/canvas/graphOps';
import {
  applyDraftSyncToGraph, computeAutoLayout, extractEdges, mergeLayout, validateMappingForGraph,
} from '../components/canvas/layout';
import { NodeInspector } from '../components/canvas/NodeInspector';
import { NodePickerDialog } from '../components/canvas/NodePickerDialog';
import { WorkflowCanvas } from '../components/canvas/WorkflowCanvas';
import type { ConnectAttempt } from '../components/canvas/WorkflowCanvas';
import type { ManageSection } from '../components/Onboarding';
import { StudioSelect } from '../components/StudioSelect';
import { Dialog, Empty, ErrorNotice, Field, Thumb } from '../components/ui';
import { extractComfyFromPng, MAX_PNG_BYTES } from '../lib/comfyPng';
import { errorText, StudioToolError } from '../lib/client';
import type { StudioClient } from '../lib/client';
import type {
  Backend, CanvasCharacterInput, CanvasGroup, CanvasPollResponse, CanvasViewport, ComfyGraph, ComfyWorkflow,
  NodeCatalogEntry, NodeMapping, NodePosition, NormalizedNodeDef, Settings, StudioBootstrap, StudioTools,
} from '../lib/contracts';
import type { BackendAction, OrderDraft } from '../lib/order';
import type { ThumbnailQueue } from '../lib/thumbnails';
import type { Persist } from './ManageTab';

type ImportArgs = StudioTools['studio_import_comfy_api'][0];
const NODE_DEF_BATCH_SIZE = 48;

export function computeBackendRuntimeKey(backend: Backend | undefined, colabEndpoint?: string): string {
  if (!backend) return 'none';
  if (backend.type === 'http_comfy' || backend.type === 'cloud_api') {
    return `${backend.id}:${backend.type}:${backend.enabled ? '1' : '0'}:${backend.base_url ?? ''}`;
  }
  if (backend.type === 'colab_direct') {
    return `${backend.id}:${backend.type}:${backend.enabled ? '1' : '0'}:${backend.transport}:${colabEndpoint ?? ''}`;
  }
  return `${backend.id}:${backend.type}:${backend.enabled ? '1' : '0'}`;
}

export function shouldAutoExitLiveMode(viewLive: boolean, liveStatus: Pick<CanvasPollResponse, 'running_graph'> | null): boolean {
  return viewLive && !liveStatus?.running_graph;
}

export function buildSyncedMetaForFields(syncedFields: readonly string[], draft: OrderDraft): SyncedDraftMeta | null {
  if (syncedFields.length === 0) return null;
  const hasPrompt = syncedFields.includes('正向提示词');
  const hasDims = syncedFields.includes('宽度') && syncedFields.includes('高度');
  const meta: SyncedDraftMeta = {};
  if (hasDims) meta.aspect = draft.aspect;
  if (hasPrompt && draft.idea.trim()) meta.intentZh = draft.idea.trim().slice(0, 200);
  return Object.keys(meta).length > 0 ? meta : null;
}

interface SyncedDraftMeta {
  styleId?: string | null;
  aspect?: string;
  characters?: CanvasCharacterInput[];
  intentZh?: string;
}

interface PendingLayoutSave {
  timer: ReturnType<typeof setTimeout>;
  payload: { nodes: Record<string, NodePosition>; viewport: CanvasViewport; groups?: CanvasGroup[] };
}

function downloadJsonFile(filename: string, content: string): boolean {
  try {
    const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 1000);
    return true;
  } catch {
    return false;
  }
}

export function CanvasTab({
  data,
  draft,
  call,
  queue,
  copy,
  global,
  backendChanging,
  refreshing,
  retryBootstrap,
  saveSettings,
  saveBackend,
  probeBackend,
  openLaunchPage,
  onBackendAction,
  persist,
  notify,
  openOriginal,
  openGallery,
  openManage,
  onDirtyChange,
}: {
  data: StudioBootstrap;
  draft: OrderDraft;
  call: StudioClient;
  queue: ThumbnailQueue;
  copy: (text: string) => Promise<void>;
  global: boolean;
  backendChanging: boolean;
  refreshing: boolean;
  retryBootstrap: (options?: { silent?: boolean; forceNew?: boolean }) => Promise<boolean>;
  saveSettings: (settings: Partial<Settings>) => Promise<boolean>;
  saveBackend: (backend: Backend, message?: string) => Promise<void>;
  probeBackend: (backendId: string) => Promise<void>;
  openLaunchPage: (url: string) => Promise<void>;
  onBackendAction: (backendId: string, action: BackendAction) => Promise<void>;
  persist: Persist;
  notify: (text: string, isError?: boolean) => void;
  openOriginal: (path: string) => Promise<void>;
  openGallery: () => void;
  openManage: (section: ManageSection) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { registry, inventory } = data;
  const backendId = registry.settings.active_backend_id;
  const backend = registry.backends.find(({ id }) => id === backendId);
  const snapshot = backend && data.active_backend.id === backend.id ? data.backend_status : null;

  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>(() =>
    draft.workflowId && registry.workflows.some(({ id }) => id === draft.workflowId)
      ? draft.workflowId
      : registry.workflows[0]?.id ?? '');
  const [loadedWorkflowId, setLoadedWorkflowId] = useState<string | null>(null);
  const [workflowReloadTick, setWorkflowReloadTick] = useState(0);
  const [pendingWorkflowId, setPendingWorkflowId] = useState<string | null>(null);
  const [viewLive, setViewLive] = useState(false);
  const [workingGraph, setWorkingGraph] = useState<ComfyGraph | null>(null);
  const [workingMapping, setWorkingMapping] = useState<Partial<NodeMapping>>({});
  const [syncedMeta, setSyncedMeta] = useState<SyncedDraftMeta | null>(null);
  const [dirty, setDirty] = useState(false);
  const [loadingWorkflow, setLoadingWorkflow] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [positions, setPositions] = useState<Record<string, NodePosition>>({});
  const [groups, setGroups] = useState<CanvasGroup[]>([]);
  const [viewport, setViewport] = useState<CanvasViewport>({ x: 32, y: 32, zoom: 0.78 });
  const [livePositions, setLivePositions] = useState<Record<string, NodePosition>>({});
  const [liveViewport, setLiveViewport] = useState<CanvasViewport>({ x: 32, y: 32, zoom: 0.78 });
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [fitSignal, setFitSignal] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [history, setHistory] = useState<HistoryState>(emptyHistory);
  const [pickerPos, setPickerPos] = useState<NodePosition | null>(null);
  const [defs, setDefs] = useState<Record<string, NormalizedNodeDef>>({});
  const [offlineDefs, setOfflineDefs] = useState(true);
  const [status, setStatus] = useState<CanvasPollResponse | null>(null);
  const [statusRuntimeKey, setStatusRuntimeKey] = useState('');
  const [colabEndpoint, setColabEndpoint] = useState<string | undefined>(undefined);
  const [seedMode, setSeedMode] = useState<'randomize' | 'as_is'>('randomize');
  const [submitting, setSubmitting] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [guardIssues, setGuardIssues] = useState<string[] | null>(null);
  const [switchDialogOpen, setSwitchDialogOpen] = useState(false);
  const [switchingTransport, setSwitchingTransport] = useState(false);
  const [pendingImportFile, setPendingImportFile] = useState<File | null>(null);
  const [pendingBypassConfirm, setPendingBypassConfirm] = useState<{
    opId: number;
    startSession: number;
    startRevision: number;
    fileName: string;
    parsedGraph: ComfyGraph;
    normalizedJson: string;
    layout: { positions: Record<string, NodePosition>; groups: CanvasGroup[] } | null;
    nodes: { id: string; classType: string }[];
  } | null>(null);
  const [importTx, setImportTx] = useState<{
    opId: number;
    startSession: number;
    startRevision: number;
    seed: ComfyWorkflow;
    layout: { positions: Record<string, NodePosition>; groups: CanvasGroup[] } | null;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const importOpIdRef = useRef(0);
  const workflowSessionRef = useRef(0);
  const layoutLoadStateRef = useRef<'idle' | 'loaded' | 'absent' | 'failed'>('idle');
  const committedPositionsRef = useRef<Record<string, NodePosition>>({});
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const markDirty = useCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirty(next);
  }, []);
  const pendingLayoutSavesRef = useRef<Map<string, PendingLayoutSave>>(new Map());
  const inFlightLayoutChainRef = useRef<Map<string, Promise<void>>>(new Map());
  const editRevisionRef = useRef(0);
  const selectedWorkflowIdRef = useRef(selectedWorkflowId);
  selectedWorkflowIdRef.current = selectedWorkflowId;
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const livePromptKeyRef = useRef('');
  const callRef = useRef(call);
  callRef.current = call;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => { onDirtyChange?.(false); };
  }, [dirty, onDirtyChange]);

  const flushLayoutSave = useCallback((workflowId: string) => {
    const entry = pendingLayoutSavesRef.current.get(workflowId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingLayoutSavesRef.current.delete(workflowId);
    const prev = inFlightLayoutChainRef.current.get(workflowId) ?? Promise.resolve();
    const next = prev
      .then(() => callRef.current('studio_canvas_save_layout', { workflowId, layout: entry.payload }))
      .then(() => {}, (error: unknown) => {
        if (error instanceof StudioToolError && error.code === 'unknown_workflow') return;
        notifyRef.current(`保存画布布局失败：${errorText(error)}`, true);
      });
    inFlightLayoutChainRef.current.set(workflowId, next);
    void next.finally(() => {
      if (inFlightLayoutChainRef.current.get(workflowId) === next) {
        inFlightLayoutChainRef.current.delete(workflowId);
      }
    });
  }, []);

  const cancelPendingLayoutSave = useCallback((workflowId: string) => {
    const entry = pendingLayoutSavesRef.current.get(workflowId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingLayoutSavesRef.current.delete(workflowId);
  }, []);

  const flushAllLayoutSaves = useCallback(() => {
    for (const id of [...pendingLayoutSavesRef.current.keys()]) {
      flushLayoutSave(id);
    }
  }, [flushLayoutSave]);

  useEffect(() => () => {
    workflowSessionRef.current++;
    flushAllLayoutSaves();
  }, [flushAllLayoutSaves]);

  const scheduleSaveLayout = useCallback((
    workflowId: string,
    nextPositions: Record<string, NodePosition>,
    nextViewport: CanvasViewport,
    nextGroups: CanvasGroup[] = groupsRef.current,
  ) => {
    if (!workflowId || layoutLoadStateRef.current === 'failed') return;
    const existing = pendingLayoutSavesRef.current.get(workflowId);
    if (existing) clearTimeout(existing.timer);
    // Preserve committed coordinates for any unsaved deleted nodes until the graph itself is saved.
    const mergedNodes = dirtyRef.current
      ? { ...committedPositionsRef.current, ...nextPositions }
      : nextPositions;
    const payload = { nodes: mergedNodes, viewport: nextViewport, groups: nextGroups };
    const timer = setTimeout(() => {
      flushLayoutSave(workflowId);
    }, 350);
    pendingLayoutSavesRef.current.set(workflowId, { timer, payload });
  }, [flushLayoutSave]);

  const clearAllSelection = useCallback(() => {
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setSelectedEdgeId(null);
    setSelectedGroupId(null);
  }, []);

  const selectedWorkflow = registry.workflows.find(({ id }) => id === selectedWorkflowId);
  const isTemplate = selectedWorkflow?.mode === 'template';
  const backendRuntimeKey = computeBackendRuntimeKey(backend, colabEndpoint);
  const backendRuntimeKeyRef = useRef(backendRuntimeKey);
  backendRuntimeKeyRef.current = backendRuntimeKey;
  const liveStatus = status && status.backend_id === backendId && statusRuntimeKey === backendRuntimeKey ? status : null;
  const activeStyle = registry.styles.find(({ id }) => id === draft.styleId);
  const activeStyleNote = activeStyle
    ? `当前画风卡片：${activeStyle.name}${Array.isArray(activeStyle.override_loras) ? `（覆盖 ${activeStyle.override_loras.length} 个 LoRA）` : ''}${draft.characters.length ? ` · 已选 ${draft.characters.length} 个角色` : ''}`
    : draft.characters.length ? `已选 ${draft.characters.length} 个角色` : undefined;

  // Clear stale runtime status & definitions immediately on backend or endpoint change.
  useEffect(() => {
    workflowSessionRef.current++;
    setStatus(null);
    setStatusRuntimeKey('');
    setDefs({});
    setOfflineDefs(true);
    setViewLive(false);
    clearAllSelection();
    livePromptKeyRef.current = '';
  }, [backendRuntimeKey, clearAllSelection]);

  // P1-B: never stay stranded in read-only live mode when the running graph disappears.
  useEffect(() => {
    if (shouldAutoExitLiveMode(viewLive, liveStatus)) {
      setViewLive(false);
      clearAllSelection();
    }
  }, [clearAllSelection, liveStatus, viewLive]);

  // Keep workflow selection valid if workflows are deleted elsewhere.
  useEffect(() => {
    if (selectedWorkflowId && registry.workflows.some(({ id }) => id === selectedWorkflowId)) return;
    flushAllLayoutSaves();
    setSelectedWorkflowId(draft.workflowId && registry.workflows.some(({ id }) => id === draft.workflowId)
      ? draft.workflowId
      : registry.workflows[0]?.id ?? '');
  }, [draft.workflowId, flushAllLayoutSaves, registry.workflows, selectedWorkflowId]);

  // Load workflow graph + independent sidecar layout.
  useEffect(() => {
    workflowSessionRef.current++;
    layoutLoadStateRef.current = 'idle';
    committedPositionsRef.current = {};
    setWorkingGraph(null);
    setWorkingMapping({});
    setLoadedWorkflowId(null);
    setSyncedMeta(null);
    markDirty(false);
    setFitSignal(0);
    setHistory(emptyHistory());
    clearAllSelection();
    setPickerPos(null);
    editRevisionRef.current++;
    setLoadError('');
    setPositions({});
    setGroups([]);

    if (!selectedWorkflowId || !selectedWorkflow) {
      setLoadingWorkflow(false);
      return;
    }

    const controller = new AbortController();
    const targetId = selectedWorkflow.id;
    setLoadingWorkflow(true);

    const load = async () => {
      try {
        let graph: ComfyGraph;
        let mapping: Partial<NodeMapping>;
        let initialMeta: SyncedDraftMeta | null = null;
        if (selectedWorkflow.mode === 'template') {
          const expanded = await call('studio_canvas_expand_template', {
            workflowId: targetId,
            styleId: draft.styleId,
            aspect: draft.aspect,
            characters: draft.characters,
            prompt: draft.idea,
          }, { signal: controller.signal });
          graph = expanded.graph;
          mapping = expanded.node_mapping;
          initialMeta = {
            styleId: draft.styleId,
            aspect: draft.aspect,
            characters: draft.characters,
            intentZh: draft.idea.trim().slice(0, 200) || undefined,
          };
        } else if (selectedWorkflow.raw_api_json) {
          graph = structuredClone(selectedWorkflow.raw_api_json);
          mapping = structuredClone(selectedWorkflow.node_mapping);
        } else {
          const fetched = await call('studio_get_workflow', { id: targetId }, { signal: controller.signal });
          if (fetched.workflow.mode !== 'comfy_api') throw new Error('工作流类型异常。');
          graph = structuredClone(fetched.workflow.raw_api_json);
          mapping = structuredClone(fetched.workflow.node_mapping);
        }
        // Wait for any in-flight layout save on this same workflow ID (e.g. A -> B -> A) before reading back.
        const pendingWrite = inFlightLayoutChainRef.current.get(targetId);
        if (pendingWrite) await pendingWrite;
        if (controller.signal.aborted) return;
        let loadedLayout: { layout: import('../lib/contracts').WorkflowLayout | null } | null = null;
        let layoutState: 'loaded' | 'absent' | 'failed' = 'absent';
        try {
          loadedLayout = await call('studio_canvas_get_layout', { workflowId: targetId }, { signal: controller.signal });
          layoutState = loadedLayout.layout ? 'loaded' : 'absent';
        } catch (layoutErr) {
          if (controller.signal.aborted) return;
          layoutState = 'failed';
          notifyRef.current(`读取画布布局失败（已禁用自动覆盖保存以保护原布局）：${errorText(layoutErr)}`, true);
        }
        if (controller.signal.aborted) return;
        layoutLoadStateRef.current = layoutState;
        setWorkingGraph(graph);
        setWorkingMapping(mapping);
        setSyncedMeta(initialMeta);
        setLoadedWorkflowId(targetId);
        markDirty(false);
        const merged = mergeLayout(graph, loadedLayout?.layout ?? null);
        committedPositionsRef.current = merged;
        setPositions(merged);
        setGroups(loadedLayout?.layout?.groups ?? []);
        if (loadedLayout?.layout?.viewport) setViewport(loadedLayout.layout.viewport);
        else setViewport({ x: 32, y: 32, zoom: 0.78 });
      } catch (error) {
        if (!controller.signal.aborted) {
          setWorkingGraph(null);
          setWorkingMapping({});
          setLoadedWorkflowId(null);
          setLoadError(errorText(error));
        }
      } finally {
        if (!controller.signal.aborted) setLoadingWorkflow(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [call, clearAllSelection, selectedWorkflowId, selectedWorkflow?.mode, workflowReloadTick]);

  // Keep an isolated auto-layout for live running graphs so editable positions are never overwritten.
  const livePromptKey = liveStatus?.running_graph && liveStatus.running_prompt_id
    ? `${backendId}::${liveStatus.running_prompt_id}`
    : '';
  useEffect(() => {
    if (!livePromptKey || !liveStatus?.running_graph) {
      livePromptKeyRef.current = '';
      return;
    }
    if (livePromptKeyRef.current !== livePromptKey) {
      livePromptKeyRef.current = livePromptKey;
      setLivePositions(computeAutoLayout(liveStatus.running_graph));
      setLiveViewport({ x: 32, y: 32, zoom: 0.78 });
    }
  }, [livePromptKey, liveStatus?.running_graph]);

  const graphReady = Boolean(workingGraph) && loadedWorkflowId === selectedWorkflowId && !loadingWorkflow && !loadError;
  const activeGraph = viewLive && liveStatus?.running_graph ? liveStatus.running_graph : (graphReady ? workingGraph : null);
  const activePositions = viewLive && liveStatus?.running_graph ? livePositions : positions;
  const activeViewport = viewLive && liveStatus?.running_graph ? liveViewport : viewport;
  const activeReadOnly = viewLive || isTemplate || !graphReady;
  const activeReadOnlyRef = useRef(activeReadOnly);
  activeReadOnlyRef.current = activeReadOnly;

  // Fetch normalized /object_info definitions in batches of at most 48 class types.
  const classTypesKey = useMemo(() => {
    if (!activeGraph) return '';
    return [...new Set(Object.values(activeGraph).map(({ class_type }) => class_type))].sort().join('|');
  }, [activeGraph]);

  useEffect(() => {
    if (!classTypesKey) {
      setDefs({});
      setOfflineDefs(true);
      return;
    }
    const controller = new AbortController();
    const allClassTypes = classTypesKey.split('|').filter(Boolean);
    const batches: string[][] = [];
    for (let i = 0; i < allClassTypes.length; i += NODE_DEF_BATCH_SIZE) {
      batches.push(allClassTypes.slice(i, i + NODE_DEF_BATCH_SIZE));
    }

    const fetchAll = async () => {
      try {
        const mergedDefs: Record<string, NormalizedNodeDef> = {};
        let anyOnline = false;
        for (const batch of batches) {
          const res = await call('studio_canvas_node_defs', { backendId, classTypes: batch }, { signal: controller.signal });
          if (controller.signal.aborted) return;
          if (!res.offline) anyOnline = true;
          Object.assign(mergedDefs, res.defs);
        }
        setDefs(mergedDefs);
        setOfflineDefs(!anyOnline);
      } catch {
        if (!controller.signal.aborted) {
          setDefs({});
          setOfflineDefs(true);
        }
      }
    };
    void fetchAll();
    return () => controller.abort();
  }, [backendId, backendRuntimeKey, call, classTypesKey]);

  // Sequential status polling (no overlapping requests), scoped to exact backend runtime key.
  useEffect(() => {
    const controller = new AbortController();
    const requestKey = backendRuntimeKey;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      try {
        const next = await call('studio_canvas_poll_status', { backendId }, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setStatus(next);
        setStatusRuntimeKey(requestKey);
        const busy = next.queue_running_count > 0 || next.recent_runs.some((run) => run.status === 'queued' || run.status === 'running');
        timer = setTimeout(() => void tick(), busy ? 1000 : 2500);
      } catch {
        if (!controller.signal.aborted) {
          timer = setTimeout(() => void tick(), 3500);
        }
      }
    };
    void tick();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [backendId, backendRuntimeKey, call]);

  const requestSelectWorkflow = useCallback((nextId: string) => {
    if (nextId === selectedWorkflowId) return;
    if (dirty) {
      setPendingWorkflowId(nextId);
      return;
    }
    flushLayoutSave(selectedWorkflowId);
    setSelectedWorkflowId(nextId);
    setViewLive(false);
  }, [dirty, flushLayoutSave, selectedWorkflowId]);

  const handlePositionsChange = useCallback((next: Record<string, NodePosition>, commit: boolean) => {
    if (viewLive) {
      setLivePositions(next);
      return;
    }
    setPositions(next);
    if (commit && loadedWorkflowId && loadedWorkflowId === selectedWorkflowIdRef.current) {
      scheduleSaveLayout(loadedWorkflowId, next, viewportRef.current);
    }
  }, [loadedWorkflowId, scheduleSaveLayout, viewLive]);

  const handleViewportChange = useCallback((next: CanvasViewport, commit: boolean) => {
    if (viewLive) {
      setLiveViewport(next);
      return;
    }
    setViewport(next);
    if (commit && loadedWorkflowId && loadedWorkflowId === selectedWorkflowIdRef.current) {
      scheduleSaveLayout(loadedWorkflowId, positionsRef.current, next);
    }
  }, [loadedWorkflowId, scheduleSaveLayout, viewLive]);

  const handleAutoLayout = useCallback(() => {
    if (!activeGraph) return;
    const auto = computeAutoLayout(activeGraph, defs);
    if (viewLive) {
      setLivePositions(auto);
      return;
    }
    setPositions(auto);
    if (loadedWorkflowId && loadedWorkflowId === selectedWorkflowIdRef.current) {
      scheduleSaveLayout(loadedWorkflowId, auto, viewportRef.current);
    }
  }, [activeGraph, defs, loadedWorkflowId, scheduleSaveLayout, viewLive]);

  const workingGraphRef = useRef(workingGraph);
  workingGraphRef.current = workingGraph;
  const workingMappingRef = useRef(workingMapping);
  workingMappingRef.current = workingMapping;
  const historyRef = useRef(history);
  historyRef.current = history;

  const handleSelectNode = useCallback((nodeId: string | null, additive = false) => {
    setSelectedEdgeId(null);
    setSelectedGroupId(null);
    if (!nodeId) {
      setSelectedNodeId(null);
      setSelectedNodeIds([]);
      return;
    }
    if (additive) {
      setSelectedNodeIds((prev) => {
        const exists = prev.includes(nodeId);
        const next = exists ? prev.filter((id) => id !== nodeId) : [...prev, nodeId];
        setSelectedNodeId(exists ? (next[next.length - 1] ?? null) : nodeId);
        return next;
      });
      return;
    }
    setSelectedNodeId(nodeId);
    setSelectedNodeIds([nodeId]);
  }, []);

  const handleGroupsChange = useCallback((
    nextGroups: CanvasGroup[],
    commit: boolean,
    nextPositions?: Record<string, NodePosition>,
  ) => {
    if (viewLive || isTemplate) return;
    setGroups(nextGroups);
    if (nextPositions) setPositions(nextPositions);
    if (commit && loadedWorkflowId && loadedWorkflowId === selectedWorkflowIdRef.current) {
      scheduleSaveLayout(loadedWorkflowId, nextPositions ?? positionsRef.current, viewportRef.current, nextGroups);
    }
  }, [isTemplate, loadedWorkflowId, scheduleSaveLayout, viewLive]);

  const recordUndo = useCallback((coalesceKey?: string) => {
    const g = workingGraphRef.current;
    if (!g) return;
    setHistory((prev) => pushHistory(prev, {
      graph: g,
      mapping: workingMappingRef.current,
      positions: positionsRef.current,
      groups: groupsRef.current,
    }, { coalesceKey }));
  }, []);

  const handleGroupDragCommit = useCallback((
    originGroups: CanvasGroup[],
    originPositions: Record<string, NodePosition>,
    nextGroups: CanvasGroup[],
    nextPositions?: Record<string, NodePosition>,
  ) => {
    if (viewLive || isTemplate || !workingGraphRef.current) return;
    setHistory((prev) => pushHistory(prev, {
      graph: workingGraphRef.current!,
      mapping: workingMappingRef.current,
      positions: originPositions,
      groups: originGroups,
    }));
    setGroups(nextGroups);
    if (nextPositions) setPositions(nextPositions);
    if (loadedWorkflowId && loadedWorkflowId === selectedWorkflowIdRef.current) {
      scheduleSaveLayout(loadedWorkflowId, nextPositions ?? positionsRef.current, viewportRef.current, nextGroups);
    }
  }, [isTemplate, loadedWorkflowId, scheduleSaveLayout, viewLive]);

  const handleUndo = useCallback(() => {
    if (!graphReady || isTemplate || viewLive || !workingGraphRef.current) return;
    const stepped = stepUndo(historyRef.current, {
      graph: workingGraphRef.current,
      mapping: workingMappingRef.current,
      positions: positionsRef.current,
      groups: groupsRef.current,
    });
    if (!stepped) return;
    const graphChanged = JSON.stringify(stepped.snapshot.graph) !== JSON.stringify(workingGraphRef.current);
    const mappingChanged = JSON.stringify(stepped.snapshot.mapping) !== JSON.stringify(workingMappingRef.current);
    const nextGroups = stepped.snapshot.groups ?? [];
    setHistory(stepped.history);
    setWorkingGraph(stepped.snapshot.graph);
    setWorkingMapping(stepped.snapshot.mapping);
    setPositions(stepped.snapshot.positions);
    setGroups(nextGroups);
    setSelectedEdgeId(null);
    if (graphChanged || mappingChanged) {
      setSyncedMeta(null);
      editRevisionRef.current++;
      markDirty(true);
    }
    if (loadedWorkflowId) scheduleSaveLayout(loadedWorkflowId, stepped.snapshot.positions, viewportRef.current, nextGroups);
  }, [graphReady, isTemplate, loadedWorkflowId, scheduleSaveLayout, viewLive]);

  const handleRedo = useCallback(() => {
    if (!graphReady || isTemplate || viewLive || !workingGraphRef.current) return;
    const stepped = stepRedo(historyRef.current, {
      graph: workingGraphRef.current,
      mapping: workingMappingRef.current,
      positions: positionsRef.current,
      groups: groupsRef.current,
    });
    if (!stepped) return;
    const graphChanged = JSON.stringify(stepped.snapshot.graph) !== JSON.stringify(workingGraphRef.current);
    const mappingChanged = JSON.stringify(stepped.snapshot.mapping) !== JSON.stringify(workingMappingRef.current);
    const nextGroups = stepped.snapshot.groups ?? [];
    setHistory(stepped.history);
    setWorkingGraph(stepped.snapshot.graph);
    setWorkingMapping(stepped.snapshot.mapping);
    setPositions(stepped.snapshot.positions);
    setGroups(nextGroups);
    setSelectedEdgeId(null);
    if (graphChanged || mappingChanged) {
      setSyncedMeta(null);
      editRevisionRef.current++;
      markDirty(true);
    }
    if (loadedWorkflowId) scheduleSaveLayout(loadedWorkflowId, stepped.snapshot.positions, viewportRef.current, nextGroups);
  }, [graphReady, isTemplate, loadedWorkflowId, scheduleSaveLayout, viewLive]);

  const handleCreateGroup = useCallback(() => {
    if (!graphReady || isTemplate || viewLive || !workingGraphRef.current) return;
    if (groupsRef.current.length >= MAX_CANVAS_GROUPS) {
      notify(`单个工作流最多支持 ${MAX_CANVAS_GROUPS} 个节点编组。`, true);
      return;
    }
    const fallbackCenter = {
      x: (-viewportRef.current.x + 320) / (viewportRef.current.zoom || 1),
      y: (-viewportRef.current.y + 220) / (viewportRef.current.zoom || 1),
    };
    const targets = selectedNodeIds.length > 0 ? selectedNodeIds : (selectedNodeId ? [selectedNodeId] : []);
    recordUndo();
    const created = createGroupFromSelection(workingGraphRef.current, positionsRef.current, targets, groupsRef.current, fallbackCenter, defs);
    const nextGroups = [...groupsRef.current, created];
    setGroups(nextGroups);
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setSelectedEdgeId(null);
    setSelectedGroupId(created.id);
    if (loadedWorkflowId) scheduleSaveLayout(loadedWorkflowId, positionsRef.current, viewportRef.current, nextGroups);
  }, [defs, graphReady, isTemplate, loadedWorkflowId, notify, recordUndo, scheduleSaveLayout, selectedNodeId, selectedNodeIds, viewLive]);

  const handleUpdateGroup = useCallback((groupId: string, patch: Partial<Omit<CanvasGroup, 'id'>>) => {
    if (!graphReady || isTemplate || viewLive) return;
    recordUndo(patch.title !== undefined ? `group:${groupId}:title` : undefined);
    const nextGroups = updateGroupInList(groupsRef.current, groupId, patch);
    setGroups(nextGroups);
    if (loadedWorkflowId) scheduleSaveLayout(loadedWorkflowId, positionsRef.current, viewportRef.current, nextGroups);
  }, [graphReady, isTemplate, loadedWorkflowId, recordUndo, scheduleSaveLayout, viewLive]);

  const handleFitGroup = useCallback((groupId: string) => {
    if (!graphReady || isTemplate || viewLive || !workingGraphRef.current) return;
    const group = groupsRef.current.find((g) => g.id === groupId);
    if (!group) return;
    const fitted = fitGroupToMembers(group, workingGraphRef.current, positionsRef.current, defs);
    if (!fitted) {
      notify('该编组框内暂无节点。', true);
      return;
    }
    recordUndo();
    const nextGroups = updateGroupInList(groupsRef.current, groupId, fitted);
    setGroups(nextGroups);
    if (loadedWorkflowId) scheduleSaveLayout(loadedWorkflowId, positionsRef.current, viewportRef.current, nextGroups);
  }, [defs, graphReady, isTemplate, loadedWorkflowId, notify, recordUndo, scheduleSaveLayout, viewLive]);

  const handleDeleteGroup = useCallback((groupId: string) => {
    if (!graphReady || isTemplate || viewLive) return;
    recordUndo();
    const nextGroups = deleteGroupFromList(groupsRef.current, groupId);
    setGroups(nextGroups);
    setSelectedGroupId((cur) => (cur === groupId ? null : cur));
    if (loadedWorkflowId) scheduleSaveLayout(loadedWorkflowId, positionsRef.current, viewportRef.current, nextGroups);
  }, [graphReady, isTemplate, loadedWorkflowId, recordUndo, scheduleSaveLayout, viewLive]);

  const handleUpdateInput = useCallback((nodeId: string, field: string, value: string | number | boolean) => {
    if (!graphReady || isTemplate || viewLive) return;
    recordUndo(`input:${nodeId}:${field}`);
    setWorkingGraph((current) => {
      if (!current || !Object.hasOwn(current, nodeId)) return current;
      const next = structuredClone(current);
      next[nodeId].inputs[field] = value;
      return next;
    });
    setSyncedMeta(null);
    editRevisionRef.current++;
    markDirty(true);
  }, [graphReady, isTemplate, recordUndo, viewLive]);

  const handleToggleBypass = useCallback((nodeId: string, bypassed: boolean) => {
    if (!graphReady || isTemplate || viewLive) return;
    recordUndo();
    setWorkingGraph((current) => {
      if (!current || !Object.hasOwn(current, nodeId)) return current;
      const next = structuredClone(current);
      const meta = { ...(next[nodeId]._meta ?? {}) };
      if (bypassed) meta.studio_bypassed = true;
      else delete meta.studio_bypassed;
      if (Object.keys(meta).length > 0) next[nodeId]._meta = meta;
      else delete next[nodeId]._meta;
      return next;
    });
    setSyncedMeta(null);
    editRevisionRef.current++;
    markDirty(true);
  }, [graphReady, isTemplate, recordUndo, viewLive]);

  const handleUpdateMapping = useCallback((patch: Partial<NodeMapping>) => {
    if (!graphReady || isTemplate || viewLive) return;
    recordUndo();
    setWorkingMapping((current) => ({ ...current, ...patch }));
    setSyncedMeta(null);
    editRevisionRef.current++;
    markDirty(true);
  }, [graphReady, isTemplate, recordUndo, viewLive]);

  const handleConnectEdge = useCallback((attempt: ConnectAttempt) => {
    if (!graphReady || isTemplate || viewLive || !workingGraphRef.current) return;
    const result = connectEdgeInGraph(workingGraphRef.current, attempt);
    if (!result.ok) {
      notify(result.reason, true);
      return;
    }
    recordUndo();
    setWorkingGraph(result.graph);
    setSyncedMeta(null);
    editRevisionRef.current++;
    markDirty(true);
  }, [graphReady, isTemplate, notify, recordUndo, viewLive]);

  const handleDisconnectEdge = useCallback((targetId: string, targetField: string) => {
    if (!graphReady || isTemplate || viewLive || !workingGraphRef.current) return;
    recordUndo();
    setWorkingGraph(disconnectEdgeInGraph(workingGraphRef.current, targetId, targetField));
    setSelectedEdgeId(null);
    setSyncedMeta(null);
    editRevisionRef.current++;
    markDirty(true);
  }, [graphReady, isTemplate, recordUndo, viewLive]);

  const handleDuplicateNode = useCallback((nodeId: string) => {
    if (!graphReady || isTemplate || viewLive || !workingGraphRef.current) return;
    const result = duplicateNodeInGraph(workingGraphRef.current, positionsRef.current, nodeId);
    if (!result) return;
    recordUndo();
    setWorkingGraph(result.graph);
    setPositions(result.positions);
    setSelectedNodeId(result.nodeId);
    setSelectedNodeIds([result.nodeId]);
    setSyncedMeta(null);
    editRevisionRef.current++;
    markDirty(true);
    if (loadedWorkflowId) scheduleSaveLayout(loadedWorkflowId, result.positions, viewportRef.current);
  }, [graphReady, isTemplate, loadedWorkflowId, recordUndo, scheduleSaveLayout, viewLive]);

  const handleDeleteNode = useCallback((nodeId: string) => {
    if (!graphReady || isTemplate || viewLive || !workingGraphRef.current) return;
    const result = deleteNodeFromGraph(workingGraphRef.current, positionsRef.current, nodeId);
    if (!result.ok) {
      notify(result.reason, true);
      return;
    }
    recordUndo();
    setWorkingGraph(result.graph);
    setWorkingMapping((cur) => pruneMappingForDeletedNode(cur, nodeId));
    setPositions(result.positions);
    setSelectedNodeId((cur) => (cur === nodeId ? null : cur));
    setSelectedNodeIds((prev) => prev.filter((id) => id !== nodeId));
    setSelectedEdgeId(null);
    setSyncedMeta(null);
    editRevisionRef.current++;
    markDirty(true);
    if (loadedWorkflowId) scheduleSaveLayout(loadedWorkflowId, result.positions, viewportRef.current);
  }, [graphReady, isTemplate, loadedWorkflowId, notify, recordUndo, scheduleSaveLayout, viewLive]);

  const handleAddNode = useCallback(async (entry: NodeCatalogEntry) => {
    if (!graphReady || isTemplate || viewLive || !workingGraphRef.current || !loadedWorkflowId) return;
    const capturedSession = workflowSessionRef.current;
    const capturedWfId = loadedWorkflowId;
    const capturedBackendKey = backendRuntimeKeyRef.current;
    const pos = pickerPos ?? { x: (-viewportRef.current.x + 220) / (viewportRef.current.zoom || 1), y: (-viewportRef.current.y + 140) / (viewportRef.current.zoom || 1) };
    setPickerPos(null);
    let nodeDef = defs[entry.class_type];
    if (!nodeDef) {
      try {
        const res = await call('studio_canvas_node_defs', { backendId, classTypes: [entry.class_type] });
        if (
          workflowSessionRef.current !== capturedSession
          || selectedWorkflowIdRef.current !== capturedWfId
          || backendRuntimeKeyRef.current !== capturedBackendKey
          || activeReadOnlyRef.current
        ) return;
        if (res.defs[entry.class_type]) {
          nodeDef = res.defs[entry.class_type];
          setDefs((prev) => ({ ...prev, ...res.defs }));
        }
      } catch {}
    }
    if (
      workflowSessionRef.current !== capturedSession
      || selectedWorkflowIdRef.current !== capturedWfId
      || backendRuntimeKeyRef.current !== capturedBackendKey
      || activeReadOnlyRef.current
      || !workingGraphRef.current
    ) return;
    recordUndo();
    const added = addNodeToGraph(workingGraphRef.current, positionsRef.current, {
      classType: entry.class_type,
      displayName: entry.display_name,
      def: nodeDef,
      position: pos,
    });
    setWorkingGraph(added.graph);
    setPositions(added.positions);
    setSelectedNodeId(added.nodeId);
    setSelectedNodeIds([added.nodeId]);
    setSyncedMeta(null);
    editRevisionRef.current++;
    markDirty(true);
    scheduleSaveLayout(capturedWfId, added.positions, viewportRef.current);
    notify(`已添加节点：${entry.display_name} (#${added.nodeId})`);
  }, [backendId, call, defs, graphReady, isTemplate, loadedWorkflowId, notify, pickerPos, recordUndo, scheduleSaveLayout, viewLive]);

  // Scoped canvas keyboard shortcuts (never hijack text inputs/selects or open dialogs).
  useEffect(() => {
    const otherDialogOpen = Boolean(
      exportOpen || pickerPos || importTx || guardIssues || pendingWorkflowId || switchDialogOpen || pendingImportFile || pendingBypassConfirm,
    );
    const anyDialogOpen = otherDialogOpen || shortcutsOpen;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      const mod = event.ctrlKey || event.metaKey;
      const lower = event.key.toLowerCase();
      if (!otherDialogOpen && !mod && (event.key === '?' || (event.shiftKey && event.key === '/'))) {
        event.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (anyDialogOpen) return;
      if (!mod && !event.altKey && lower === 'f') {
        event.preventDefault();
        setFitSignal((v) => v + 1);
        return;
      }
      if (event.key === 'Escape') {
        clearAllSelection();
        return;
      }
      if (activeReadOnly) return;
      if (mod && lower === 'z' && !event.shiftKey) {
        event.preventDefault();
        handleUndo();
      } else if ((mod && lower === 'y') || (mod && event.shiftKey && lower === 'z')) {
        event.preventDefault();
        handleRedo();
      } else if (mod && lower === 's') {
        event.preventDefault();
        if (dirty && !saving) void saveWorkflowChanges();
      } else if (mod && lower === 'g') {
        event.preventDefault();
        handleCreateGroup();
      } else if (mod && lower === 'd' && selectedNodeId) {
        event.preventDefault();
        handleDuplicateNode(selectedNodeId);
      } else if (event.shiftKey && lower === 'a') {
        event.preventDefault();
        setPickerPos({ x: (-viewportRef.current.x + 220) / (viewportRef.current.zoom || 1), y: (-viewportRef.current.y + 140) / (viewportRef.current.zoom || 1) });
      } else if (event.key === 'Delete' || event.key === 'Backspace') {
        if (selectedEdgeId && activeGraph) {
          const matchedEdge = extractEdges(activeGraph, defs).find((edge) => edge.id === selectedEdgeId);
          if (matchedEdge) {
            event.preventDefault();
            handleDisconnectEdge(matchedEdge.targetId, matchedEdge.targetField);
          }
        } else if (selectedGroupId) {
          event.preventDefault();
          handleDeleteGroup(selectedGroupId);
        } else if (selectedNodeId) {
          event.preventDefault();
          handleDeleteNode(selectedNodeId);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  async function saveWorkflowChanges(overrideMapping?: NodeMapping) {
    if (!selectedWorkflow || selectedWorkflow.mode !== 'comfy_api' || !graphReady || !workingGraph) return;
    const candidate = (overrideMapping ?? workingMapping) as Partial<NodeMapping>;
    const issues = validateMappingForGraph(workingGraph, candidate);
    if (issues.length > 0) {
      setGuardIssues(issues);
      return;
    }
    const savedWorkflowId = selectedWorkflow.id;
    const savedRevision = editRevisionRef.current;
    const snapshotGraph = workingGraph;
    setSaving(true);
    try {
      const updated: ComfyWorkflow = {
        id: savedWorkflowId,
        name: selectedWorkflow.name,
        engine_id: selectedWorkflow.engine_id,
        mode: 'comfy_api',
        raw_api_json: snapshotGraph,
        node_mapping: candidate as NodeMapping,
      };
      await persist(() => call('studio_save_workflow', { workflow: updated, overwrite: true }), '已保存工作流修改。');
      if (selectedWorkflowIdRef.current === savedWorkflowId && editRevisionRef.current === savedRevision) {
        markDirty(false);
        committedPositionsRef.current = { ...positionsRef.current };
        dirtyRef.current = false;
        scheduleSaveLayout(savedWorkflowId, positionsRef.current, viewportRef.current, groupsRef.current);
      }
      setGuardIssues(null);
    } catch (error) {
      notify(errorText(error), true);
    } finally {
      setSaving(false);
    }
  }

  async function repairMappingAndSave() {
    if (!workingGraph || !graphReady || repairing || !selectedWorkflow || selectedWorkflow.mode !== 'comfy_api') return;
    const targetId = selectedWorkflow.id;
    const snapshotRev = editRevisionRef.current;
    const snapshotGraph = workingGraph;
    setRepairing(true);
    try {
      const inspected = await call('studio_inspect_comfy_api', { raw_api_json: JSON.stringify(snapshotGraph) });
      if (selectedWorkflowIdRef.current !== targetId || editRevisionRef.current !== snapshotRev) return;
      const repaired = { ...inspected.suggested_mapping } as Partial<NodeMapping>;
      setWorkingMapping(repaired);
      editRevisionRef.current++;
      const remaining = validateMappingForGraph(snapshotGraph, repaired);
      if (remaining.length > 0) {
        setGuardIssues(remaining);
        return;
      }
      await saveWorkflowChanges(repaired as NodeMapping);
    } catch (error) {
      notify(errorText(error), true);
    } finally {
      setRepairing(false);
    }
  }

  async function cloneTemplate() {
    if (!selectedWorkflow || selectedWorkflow.mode !== 'template') return;
    const cloneSession = workflowSessionRef.current;
    const savedPositions = { ...positionsRef.current };
    const savedViewport = { ...viewportRef.current };
    const savedGroups = structuredClone(groupsRef.current);
    setCloning(true);
    try {
      const created = await call('studio_canvas_clone_template', {
        workflowId: selectedWorkflow.id,
        styleId: draft.styleId,
        aspect: draft.aspect,
        characters: draft.characters,
        prompt: draft.idea,
      });
      const filteredNodes: Record<string, NodePosition> = {};
      for (const id of Object.keys(created.workflow.raw_api_json)) {
        if (savedPositions[id]) filteredNodes[id] = savedPositions[id];
      }
      if (Object.keys(filteredNodes).length > 0 || savedGroups.length > 0) {
        await call('studio_canvas_save_layout', {
          workflowId: created.id,
          layout: { nodes: filteredNodes, viewport: savedViewport, groups: savedGroups },
        }).catch((err: unknown) => {
          notify(`已克隆工作流，但迁移布局/编组失败：${errorText(err)}`, true);
        });
      }
      await retryBootstrap({ silent: true, forceNew: true });
      if (workflowSessionRef.current === cloneSession && !dirtyRef.current) {
        setSelectedWorkflowId(created.id);
        setViewLive(false);
        notify(`已克隆为自定义节点图：${created.name}`);
      } else {
        notify(`已克隆工作流「${created.name}」（保留当前编辑中的工作流未切换）`);
      }
    } catch (error) {
      notify(errorText(error), true);
    } finally {
      setCloning(false);
    }
  }

  function syncFromDraft() {
    if (!graphReady || !workingGraph || isTemplate || viewLive) return;
    const { graph, syncedFields } = applyDraftSyncToGraph(workingGraph, workingMapping, draft, registry);
    if (syncedFields.length === 0) {
      notify('未检测到可同步的映射字段（或下单台灵感/种子为空）。');
      return;
    }
    setWorkingGraph(graph);
    setSyncedMeta(buildSyncedMetaForFields(syncedFields, draft));
    editRevisionRef.current++;
    markDirty(true);
    notify(`已从下单台同步：${syncedFields.join('、')}`);
  }

  async function runCanvas() {
    if (!graphReady || !workingGraph || viewLive) return;
    const staleMappings = Object.entries(workingMapping).filter(
      ([key, value]) => key.endsWith('_id') && typeof value === 'string' && value.length > 0 && !Object.hasOwn(workingGraph, value),
    );
    if (staleMappings.length > 0) {
      notify(`下单台节点映射引用了已删除节点（${staleMappings.map(([k, v]) => `${k}=#${v}`).join('、')}），请先修正或保存映射后再运行。`, true);
      return;
    }
    setSubmitting(true);
    try {
      await call('studio_canvas_run', {
        backendId,
        workflowId: selectedWorkflow?.id ?? null,
        graph: workingGraph,
        nodeMapping: workingMapping,
        styleId: syncedMeta?.styleId ?? null,
        aspect: syncedMeta?.aspect,
        characters: syncedMeta?.characters,
        seedMode,
        intentZh: syncedMeta?.intentZh,
      });
      notify('已提交到 ComfyUI 执行队列。');
    } catch (error) {
      notify(errorText(error), true);
    } finally {
      setSubmitting(false);
    }
  }

  async function interruptCanvas() {
    setInterrupting(true);
    try {
      const result = await call('studio_canvas_interrupt', {
        backendId,
        promptId: liveStatus?.running_prompt_id ?? undefined,
      });
      if (result.already_finished) notify('任务已结束，无需中断。');
      else if (result.deleted_pending) notify('已取消排队任务。');
      else notify('已发送中断请求。');
    } catch (error) {
      notify(errorText(error), true);
    } finally {
      setInterrupting(false);
    }
  }

  async function finalizeImportInspection(params: {
    opId: number;
    startSession: number;
    startRevision: number;
    fileName: string;
    parsedGraph: ComfyGraph;
    normalizedJson: string;
    layout: { positions: Record<string, NodePosition>; groups: CanvasGroup[] } | null;
  }) {
    if (importOpIdRef.current !== params.opId) return;
    if (new TextEncoder().encode(params.normalizedJson).byteLength > 900 * 1024) {
      throw new Error('转换后的工作流 JSON 体积超出 900 KiB 安全上限。');
    }
    const inspected = await call('studio_inspect_comfy_api', { raw_api_json: params.normalizedJson });
    if (importOpIdRef.current !== params.opId) return;
    const baseId = params.fileName.replace(/\.(?:json|png)$/i, '').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 48) || 'imported_wf';
    setImportTx({
      opId: params.opId,
      startSession: params.startSession,
      startRevision: params.startRevision,
      layout: params.layout,
      seed: {
        id: /^[a-zA-Z0-9]/.test(baseId) ? baseId : `wf_${baseId}`,
        name: params.fileName.replace(/\.(?:json|png)$/i, ''),
        engine_id: draft.engineId || registry.engines[0]?.id || '',
        mode: 'comfy_api',
        raw_api_json: params.parsedGraph,
        node_mapping: {
          prompt_node_id: inspected.suggested_mapping.prompt_node_id ?? Object.keys(params.parsedGraph)[0],
          prompt_field: inspected.suggested_mapping.prompt_field ?? 'text',
          ...inspected.suggested_mapping,
        },
      },
    });
  }

  async function processImportFile(file: File) {
    const opId = ++importOpIdRef.current;
    const startSession = workflowSessionRef.current;
    const startRevision = editRevisionRef.current;
    try {
      let jsonText: string;
      let isUiSource = false;
      if (file.name.toLowerCase().endsWith('.png') || file.type === 'image/png') {
        if (file.size > MAX_PNG_BYTES) throw new Error('请选择不超过 32 MiB 的 PNG 图片。');
        const extracted = await extractComfyFromPng(await file.arrayBuffer());
        jsonText = extracted.json;
        isUiSource = extracted.kind === 'ui';
      } else {
        if (file.size > 2 * 1024 * 1024) throw new Error('请选择小于 2 MiB 的工作流 JSON 文件。');
        jsonText = await file.text();
      }
      if (importOpIdRef.current !== opId) return;
      const parsedUnknown: unknown = JSON.parse(jsonText);
      let parsedGraph: ComfyGraph;
      let normalizedJson = jsonText;
      let txLayout: { positions: Record<string, NodePosition>; groups: CanvasGroup[] } | null = null;
      if (isUiSource || isComfyUiWorkflow(parsedUnknown)) {
        if (!isComfyUiWorkflow(parsedUnknown)) throw new Error('工作流结构无效。');
        validateUiWorkflowLimits(parsedUnknown);
        const classTypes = extractUiClassTypes(parsedUnknown);
        const mergedDefs: Record<string, NormalizedNodeDef> = {};
        for (let i = 0; i < classTypes.length; i += NODE_DEF_BATCH_SIZE) {
          if (importOpIdRef.current !== opId) return;
          try {
            const res = await call('studio_canvas_node_defs', { backendId, classTypes: classTypes.slice(i, i + NODE_DEF_BATCH_SIZE) });
            Object.assign(mergedDefs, res.defs);
          } catch {}
        }
        if (importOpIdRef.current !== opId) return;
        const converted = convertUiWorkflowToApi(parsedUnknown, mergedDefs);
        parsedGraph = converted.graph;
        normalizedJson = JSON.stringify(parsedGraph);
        txLayout = { positions: converted.positions, groups: converted.groups };
        if (converted.unsupportedBypassNodes.length > 0) {
          setPendingBypassConfirm({
            opId,
            startSession,
            startRevision,
            fileName: file.name,
            parsedGraph,
            normalizedJson,
            layout: txLayout,
            nodes: converted.unsupportedBypassNodes,
          });
          return;
        }
        if (converted.warnings.length > 0) {
          notify(`已转换网页版工作流（${converted.warnings.length} 条提示）：${converted.warnings[0]}`, false);
        }
      } else {
        parsedGraph = parsedUnknown as ComfyGraph;
      }
      await finalizeImportInspection({ opId, startSession, startRevision, fileName: file.name, parsedGraph, normalizedJson, layout: txLayout });
    } catch (error) {
      if (importOpIdRef.current === opId) notify(errorText(error), true);
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handleImportFile(file: File | undefined) {
    if (!file) return;
    if (dirtyRef.current) {
      setPendingImportFile(file);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    await processImportFile(file);
  }

  async function handleSaveImport(payload: ImportArgs) {
    const tx = importTx;
    await persist(() => call('studio_import_comfy_api', payload), '已导入工作流。');
    if (tx?.layout && (Object.keys(tx.layout.positions).length > 0 || tx.layout.groups.length > 0)) {
      try {
        await call('studio_canvas_save_layout', {
          workflowId: payload.id,
          layout: { nodes: tx.layout.positions, groups: tx.layout.groups },
        });
      } catch (error) {
        notify(`工作流已导入，但保存布局/编组失败：${errorText(error)}`, true);
      }
    }
    setImportTx((cur) => (cur && tx && cur.opId === tx.opId ? null : cur));
    const safeToSwitch = Boolean(
      tx && workflowSessionRef.current === tx.startSession && (!dirtyRef.current || editRevisionRef.current === tx.startRevision),
    );
    if (safeToSwitch) {
      markDirty(false);
      setSelectedWorkflowId(payload.id);
      setWorkflowReloadTick((v) => v + 1);
      setViewLive(false);
    } else {
      notify(`已导入工作流「${payload.name}」（保留当前编辑中的工作流未切换）`);
    }
  }

  function handleExportFormat(kind: 'api' | 'ui', action: 'download' | 'copy') {
    if (!activeGraph) return;
    const baseName = (selectedWorkflow?.id || 'workflow').replace(/[^a-zA-Z0-9_.-]/g, '_');
    let text: string;
    try {
      text = kind === 'api'
        ? JSON.stringify(exportCleanApiGraph(activeGraph), null, 2)
        : JSON.stringify(exportApiGraphToUiWorkflow(activeGraph, activePositions, viewLive ? [] : groups, defs), null, 2);
    } catch (error) {
      notify(errorText(error), true);
      return;
    }
    const filename = kind === 'api' ? `${baseName}_api.json` : `${baseName}_workflow.json`;
    if (action === 'copy') {
      void copy(text).then(() => notify(`已复制 ${filename} 内容。`));
      return;
    }
    if (downloadJsonFile(filename, text)) {
      notify(`已导出 ${filename}`);
    } else {
      void copy(text).then(() => notify('当前容器不支持直接下载，已为你复制 JSON 内容。'));
    }
  }

  async function handleOpenComfyWeb() {
    if (!backend) return;
    if (backend.type === 'http_comfy') {
      await openLaunchPage(backend.base_url);
      return;
    }
    if (backend.type === 'colab_direct') {
      if (backend.transport === 'cloudflared') {
        if (colabEndpoint) await openLaunchPage(colabEndpoint);
        else notify('Colab 尚未启动或隧道尚未就绪。', true);
      } else {
        setSwitchDialogOpen(true);
      }
      return;
    }
    notify('当前后端没有可打开的原版 ComfyUI 网页地址。', true);
  }

  async function confirmSwitchToCloudflared() {
    if (!backend || backend.type !== 'colab_direct') return;
    setSwitchingTransport(true);
    try {
      const result = await call('studio_colab_switch_transport', { backendId: backend.id, transport: 'cloudflared' });
      await saveBackend({ ...backend, transport: 'cloudflared' }, '已切换为 cloudflared 通道。');
      setSwitchDialogOpen(false);
      if (result.endpoint) await openLaunchPage(result.endpoint);
      else notify('已切换为 cloudflared 通道，启动后即可打开原版 ComfyUI。');
    } catch (error) {
      notify(errorText(error), true);
    } finally {
      setSwitchingTransport(false);
    }
  }

  const canRun = graphReady && !viewLive && liveStatus !== null && liveStatus.connection_mode !== 'offline' && !submitting;
  const isRunning = Boolean(liveStatus && (liveStatus.queue_running_count > 0 || liveStatus.running_prompt_id));
  const recentFiles = (liveStatus?.recent_runs ?? []).flatMap((run) => run.saved_files.map((file) => ({ run, file }))).slice(0, 6);

  return <div className="canvas-page">
    <section className="canvas-backend-strip">
      <div className="canvas-backend-select">
        <Field as="div" label="执行后端">
          <StudioSelect
            value={backendId}
            disabled={backendChanging}
            options={registry.backends.map((item) => ({
              value: item.id,
              label: item.enabled ? item.name : `${item.name}（已停用）`,
            }))}
            onChange={(nextId) => { flushAllLayoutSaves(); void saveSettings({ active_backend_id: nextId }); }}
          />
        </Field>
      </div>
      <div className="canvas-backend-controls">
        {backend?.type === 'colab_direct' ? (
          <ColabControls
            backend={backend}
            backendChanging={backendChanging}
            retryBootstrap={retryBootstrap}
            call={call}
            copy={copy}
            openExternalLink={openLaunchPage}
            onRuntimeChange={setColabEndpoint}
            saveBackend={saveBackend}
          />
        ) : backend ? (
          <BackendControls
            backend={backend}
            snapshot={snapshot}
            global={global}
            backendChanging={backendChanging}
            refreshing={refreshing}
            retryBootstrap={retryBootstrap}
            probeBackend={probeBackend}
            saveHttpBackend={backend.type === 'http_comfy' ? (next) => saveBackend(next, '已更新服务地址。') : undefined}
            openLaunchPage={openLaunchPage}
            onBackendAction={onBackendAction}
          />
        ) : null}
      </div>
    </section>

    <div className="canvas-toolbar">
      <div className="canvas-toolbar-group">
        <div className="canvas-workflow-picker">
          <StudioSelect
            value={selectedWorkflowId}
            options={registry.workflows.map((wf) => ({
              value: wf.id,
              label: `${wf.name}${wf.mode === 'template' ? '（模板只读）' : ''}`,
            }))}
            onChange={requestSelectWorkflow}
          />
        </div>
        {(liveStatus?.running_graph || viewLive) && (
          <button
            type="button"
            className={`button${viewLive ? ' primary' : ''}`}
            onClick={() => { setViewLive((value) => !value); clearAllSelection(); }}
          >
            <Activity size={14} aria-hidden="true" />
            {viewLive ? '返回编辑视图' : '查看实时任务图'}
          </button>
        )}
      </div>

      <div className="canvas-toolbar-group">
        <input
          ref={fileInputRef}
          type="file"
          hidden
          accept=".json,.png"
          onChange={(event) => void handleImportFile(event.target.files?.[0])}
        />
        {!viewLive && !isTemplate && (
          <>
            <button
              type="button"
              className="button"
              disabled={!graphReady}
              title="搜索并添加节点 (Shift+A 或双击画布空白处)"
              onClick={() => setPickerPos({ x: (-viewportRef.current.x + 220) / (viewportRef.current.zoom || 1), y: (-viewportRef.current.y + 140) / (viewportRef.current.zoom || 1) })}
            >
              <Plus size={14} aria-hidden="true" />添加节点
            </button>
            <button
              type="button"
              className="button"
              disabled={!graphReady}
              title="新建节点编组 (Ctrl+G，先 Shift+点击多选可自动包框)"
              onClick={handleCreateGroup}
            >
              <BoxSelect size={14} aria-hidden="true" />新建编组
            </button>
            <button type="button" className="button icon-button" disabled={!graphReady || history.past.length === 0} title="撤销 (Ctrl+Z)" aria-label="撤销" onClick={handleUndo}>
              <Undo2 size={14} aria-hidden="true" />
            </button>
            <button type="button" className="button icon-button" disabled={!graphReady || history.future.length === 0} title="重做 (Ctrl+Y)" aria-label="重做" onClick={handleRedo}>
              <Redo2 size={14} aria-hidden="true" />
            </button>
            <button type="button" className="button" disabled={!graphReady} onClick={syncFromDraft}>
              <ArrowDownToLine size={14} aria-hidden="true" />从下单台同步参数
            </button>
          </>
        )}
        {isTemplate && !viewLive && (
          <button type="button" className="button" disabled={cloning} onClick={() => void cloneTemplate()}>
            <Copy size={14} aria-hidden="true" />{cloning ? '克隆中…' : '克隆为自定义节点图'}
          </button>
        )}
        {!isTemplate && !viewLive && (
          <button type="button" className="button" disabled={!graphReady || !dirty || saving} onClick={() => void saveWorkflowChanges()}>
            <Save size={14} aria-hidden="true" />{saving ? '保存中…' : dirty ? '保存修改 ●' : '已保存'}
          </button>
        )}
        <button type="button" className="button" onClick={() => fileInputRef.current?.click()}>
          <FileJson size={14} aria-hidden="true" />导入 JSON / PNG
        </button>
        <button type="button" className="button" disabled={!activeGraph} onClick={() => setExportOpen(true)}>
          <Download size={14} aria-hidden="true" />导出 JSON
        </button>
        <button
          type="button"
          className="button"
          disabled={!backend || (backend.type !== 'http_comfy' && backend.type !== 'colab_direct')}
          onClick={() => void handleOpenComfyWeb()}
        >
          <ExternalLink size={14} aria-hidden="true" />打开原版 ComfyUI
        </button>
        <label className="canvas-seed-mode" title="提交直跑时是否每次随机化采样种子">
          <input
            type="checkbox"
            checked={seedMode === 'randomize'}
            onChange={(event) => setSeedMode(event.target.checked ? 'randomize' : 'as_is')}
          />
          <span>随机种子</span>
        </label>
        <button type="button" className="button primary" disabled={!canRun} onClick={() => void runCanvas()}>
          <Play size={14} aria-hidden="true" />{submitting ? '提交中…' : '运行画布'}
        </button>
        {isRunning && (
          <button type="button" className="button danger" disabled={interrupting} onClick={() => void interruptCanvas()}>
            <Square size={13} aria-hidden="true" />{interrupting ? '中断中…' : '中断'}
          </button>
        )}
      </div>
    </div>

    {liveStatus?.connection_mode === 'offline' && liveStatus.reason && (
      <p className="notice">{liveStatus.reason}</p>
    )}
    {liveStatus?.running_graph_omitted && (
      <p className="notice">当前远端运行图体积较大，已省略节点图快照（仍保持实时节点进度追踪）。</p>
    )}
    {liveStatus?.error && (
      <ErrorNotice>节点 {liveStatus.error.node_id ? `#${liveStatus.error.node_id}` : ''} 执行出错：{liveStatus.error.message}</ErrorNotice>
    )}
    {loadError && <ErrorNotice>{loadError}</ErrorNotice>}

    <div className="canvas-workspace">
      {loadingWorkflow ? (
        <div className="canvas-loading"><p className="status muted" role="status">正在加载工作流节点图…</p></div>
      ) : activeGraph ? (
        <WorkflowCanvas
          graph={activeGraph}
          positions={activePositions}
          groups={viewLive ? [] : groups}
          viewport={activeViewport}
          defs={defs}
          mapping={viewLive ? undefined : workingMapping}
          selectedNodeId={selectedNodeId}
          selectedNodeIds={selectedNodeIds}
          selectedEdgeId={selectedEdgeId}
          selectedGroupId={selectedGroupId}
          status={liveStatus}
          contextHint={activeStyleNote}
          readOnly={activeReadOnly}
          fitSignal={fitSignal}
          onSelectNode={handleSelectNode}
          onSelectEdge={(edgeId) => { setSelectedGroupId(null); setSelectedEdgeId(edgeId); }}
          onSelectGroup={(groupId) => {
            if (groupId !== null) {
              setSelectedEdgeId(null);
              setSelectedNodeId(null);
              setSelectedNodeIds([]);
            }
            setSelectedGroupId(groupId);
          }}
          onPositionsChange={handlePositionsChange}
          onGroupsChange={handleGroupsChange}
          onGroupDragCommit={handleGroupDragCommit}
          onViewportChange={handleViewportChange}
          onAutoLayout={handleAutoLayout}
          onConnectEdge={handleConnectEdge}
          onDisconnectEdge={handleDisconnectEdge}
          onRequestAddNode={(pos) => setPickerPos(pos)}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onFileDrop={(file) => void handleImportFile(file)}
        />
      ) : (
        <Empty>{loadError ? '工作流加载失败，请重试或切换其他工作流。' : '尚未选择工作流。可在「画风与工作流管理」中导入 ComfyUI 工作流。'}</Empty>
      )}

      {activeGraph && (
        <NodeInspector
          nodeId={selectedNodeId}
          graph={activeGraph}
          def={selectedNodeId ? defs[activeGraph[selectedNodeId]?.class_type] : undefined}
          inventory={inventory}
          mapping={viewLive ? undefined : workingMapping}
          selectedGroup={selectedGroupId ? (groups.find((g) => g.id === selectedGroupId) ?? null) : null}
          multiSelectCount={selectedNodeIds.length}
          readOnly={activeReadOnly}
          offlineDefs={offlineDefs}
          activeStyleNote={activeStyleNote}
          onSelectNode={(id) => handleSelectNode(id, false)}
          onUpdateInput={handleUpdateInput}
          onToggleBypass={handleToggleBypass}
          onUpdateMapping={handleUpdateMapping}
          onCloneTemplate={isTemplate ? () => void cloneTemplate() : undefined}
          onDuplicateNode={handleDuplicateNode}
          onDeleteNode={handleDeleteNode}
          onDisconnectEdge={handleDisconnectEdge}
          onCreateGroupFromSelection={handleCreateGroup}
          onUpdateGroup={handleUpdateGroup}
          onFitGroup={handleFitGroup}
          onDeleteGroup={handleDeleteGroup}
        />
      )}
    </div>

    {recentFiles.length > 0 && (
      <section className="canvas-results" aria-label="最近直跑成品">
        <div className="canvas-results-head">
          <strong>最近直跑成品</strong>
          <button type="button" className="button" onClick={openGallery}>
            <Images size={13} aria-hidden="true" />前往作品画廊
          </button>
        </div>
        <div className="canvas-results-strip">
          {recentFiles.map(({ run, file }) => (
            <button
              key={file.path}
              type="button"
              className="canvas-result-card"
              onClick={() => void openOriginal(file.path).catch(() => openGallery())}
              title={`点击打开 ${file.filename}${run.elapsed_seconds ? ` · ${run.elapsed_seconds}s` : ''}`}
            >
              <Thumb queue={queue} path={file.path} width={160} fit="cover" />
              <span><FolderOpen size={11} aria-hidden="true" />{file.filename}</span>
            </button>
          ))}
        </div>
      </section>
    )}

    {pendingWorkflowId && (
      <Dialog title="有未保存的工作流修改" onClose={() => setPendingWorkflowId(null)}>
        <p>当前工作流还有未保存的修改，切换将放弃这些修改。</p>
        <div className="button-row">
          <button type="button" className="button" onClick={() => setPendingWorkflowId(null)}>留下继续编辑</button>
          <button type="button" className="button danger" onClick={() => {
            const next = pendingWorkflowId;
            setPendingWorkflowId(null);
            cancelPendingLayoutSave(selectedWorkflowId);
            setSelectedWorkflowId(next);
            setViewLive(false);
          }}>放弃修改并切换</button>
        </div>
      </Dialog>
    )}

    {guardIssues && (
      <Dialog title="下单台节点映射需要修复" onClose={() => setGuardIssues(null)}>
        <p>保存前检测到以下节点映射与当前工作流不匹配，继续保存可能导致下单台异常：</p>
        <ul className="canvas-guard-list">
          {guardIssues.map((issue) => <li key={issue}>{issue}</li>)}
        </ul>
        <div className="button-row">
          <button type="button" className="button" onClick={() => setGuardIssues(null)}>返回调整</button>
          <button type="button" className="button" onClick={() => { setGuardIssues(null); openManage('workflows'); }}>去管理页查看</button>
          <button type="button" className="button primary" disabled={repairing || saving} onClick={() => void repairMappingAndSave()}>
            {repairing ? '修复中…' : '自动修复并保存'}
          </button>
        </div>
      </Dialog>
    )}

    {switchDialogOpen && (
      <Dialog title="切换到 Cloudflare 隧道以打开原版 ComfyUI" onClose={() => setSwitchDialogOpen(false)}>
        <p>当前 Colab 直连使用 <code>ws_tunnel</code> 通道，仅转发受控 REST API，无法直接在浏览器中打开原版 ComfyUI 网页。</p>
        <p>切换为 <code>cloudflared</code> 临时隧道后，既可打开原版网页，也能启用完整实时 <code>/ws</code> 节点追踪。</p>
        <div className="button-row">
          <button type="button" className="button" disabled={switchingTransport} onClick={() => setSwitchDialogOpen(false)}>取消</button>
          <button type="button" className="button primary" disabled={switchingTransport} onClick={() => void confirmSwitchToCloudflared()}>
            {switchingTransport ? '切换中…' : '切换为 cloudflared 并打开'}
          </button>
        </div>
      </Dialog>
    )}

    {pendingImportFile && (
      <Dialog title="有未保存的工作流修改" onClose={() => setPendingImportFile(null)}>
        <p>当前工作流还有未保存的修改，继续导入 <code>{pendingImportFile.name}</code> 并在保存后切换将放弃这些修改。</p>
        <div className="button-row">
          <button type="button" className="button" onClick={() => setPendingImportFile(null)}>取消导入</button>
          <button type="button" className="button danger" onClick={() => {
            const file = pendingImportFile;
            setPendingImportFile(null);
            void processImportFile(file);
          }}>继续导入</button>
        </div>
      </Dialog>
    )}

    {pendingBypassConfirm && (
      <Dialog title="检测到暂不支持自动透传的绕过节点" onClose={() => { importOpIdRef.current++; setPendingBypassConfirm(null); }}>
        <p>以下节点在原网页工作流中处于绕过状态（<code>mode: 4</code>），当前无法自动编译透传，继续导入将会按<strong>启用状态</strong>写入：</p>
        <ul className="canvas-guard-list">
          {pendingBypassConfirm.nodes.map((n) => <li key={n.id}>#{n.id} ({n.classType})</li>)}
        </ul>
        <div className="button-row">
          <button type="button" className="button" onClick={() => { importOpIdRef.current++; setPendingBypassConfirm(null); }}>取消导入</button>
          <button type="button" className="button danger" onClick={() => {
            const pending = pendingBypassConfirm;
            setPendingBypassConfirm(null);
            void finalizeImportInspection(pending).catch((error: unknown) => {
              if (importOpIdRef.current === pending.opId) notify(errorText(error), true);
            });
          }}>确认按启用状态继续导入</button>
        </div>
      </Dialog>
    )}

    {importTx && (
      <ComfyImport
        call={call}
        registry={registry}
        existing={importTx.seed}
        allowEditId
        onSave={handleSaveImport}
        onClose={() => { importOpIdRef.current++; setImportTx(null); }}
      />
    )}

    {pickerPos && (
      <NodePickerDialog
        call={call}
        backendId={backendId}
        onPick={(entry) => void handleAddNode(entry)}
        onClose={() => setPickerPos(null)}
      />
    )}

    {exportOpen && activeGraph && (
      <Dialog title="导出工作流 JSON" onClose={() => setExportOpen(false)}>
        <div className="canvas-export-cards">
          <div className="canvas-export-card">
            <strong>ComfyUI API 格式（_api.json）</strong>
            <small>标准节点执行图，自动剥离 Studio 内部绕过标记，适合 API 调用与脚本复用。</small>
            <div className="button-row">
              <button type="button" className="button primary" onClick={() => handleExportFormat('api', 'download')}>
                <Download size={13} aria-hidden="true" />下载文件
              </button>
              <button type="button" className="button" onClick={() => handleExportFormat('api', 'copy')}>
                <Copy size={13} aria-hidden="true" />复制 JSON
              </button>
            </div>
          </div>
          <div className="canvas-export-card">
            <strong>ComfyUI 网页工作流格式（_workflow.json）</strong>
            <small>保留节点坐标、分组框与连线，可直接拖入原版 ComfyUI 网页端继续编辑。</small>
            <div className="button-row">
              <button type="button" className="button primary" onClick={() => handleExportFormat('ui', 'download')}>
                <Download size={13} aria-hidden="true" />下载文件
              </button>
              <button type="button" className="button" onClick={() => handleExportFormat('ui', 'copy')}>
                <Copy size={13} aria-hidden="true" />复制 JSON
              </button>
            </div>
          </div>
        </div>
      </Dialog>
    )}

    {shortcutsOpen && (
      <Dialog title="画布操作与快捷键速查" onClose={() => setShortcutsOpen(false)}>
        <dl className="canvas-shortcuts-grid">
          <div><dt>滚轮缩放 / 页面滑动</dt><dd><kbd>点画布</kbd> 切换</dd></div>
          <div><dt>随时缩放画布</dt><dd><kbd>Ctrl</kbd> + 滚轮</dd></div>
          <div><dt>多选节点</dt><dd><kbd>Shift</kbd> + 点击节点</dd></div>
          <div><dt>仅移动编组框</dt><dd><kbd>Alt</kbd> + 拖标题栏</dd></div>
          <div><dt>添加节点</dt><dd><kbd>Shift</kbd> + <kbd>A</kbd> / 双击空白</dd></div>
          <div><dt>新建节点编组</dt><dd><kbd>Ctrl</kbd> + <kbd>G</kbd></dd></div>
          <div><dt>复制选中节点</dt><dd><kbd>Ctrl</kbd> + <kbd>D</kbd></dd></div>
          <div><dt>删除选中连线/编组/节点</dt><dd><kbd>Delete</kbd></dd></div>
          <div><dt>撤销 / 重做</dt><dd><kbd>Ctrl</kbd> + <kbd>Z</kbd> / <kbd>Y</kbd></dd></div>
          <div><dt>保存工作流</dt><dd><kbd>Ctrl</kbd> + <kbd>S</kbd></dd></div>
          <div><dt>适配全部节点</dt><dd><kbd>F</kbd></dd></div>
          <div><dt>取消选中</dt><dd><kbd>Esc</kbd></dd></div>
          <div><dt>开关本速查表</dt><dd><kbd>?</kbd></dd></div>
        </dl>
      </Dialog>
    )}
  </div>;
}
