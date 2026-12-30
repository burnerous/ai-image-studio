import type { inspectComfyApi } from '../../../server/src/comfy.js';
import type { ColabStartOptions, ColabStateSnapshot, DriveMode, DirectBackend } from '../../../server/src/colab/manager.js';
export type { ColabActionableError, ColabAssignProgress, ColabPhase, ColabStartOptions, ColabStateSnapshot, DriveMode, DirectBackend } from '../../../server/src/colab/manager.js';
import type { PreflightResult } from '../../../server/src/preflight.js';
import type { HttpProbeResult } from '../../../server/src/probe.js';
import type { CharacterEntry, getGalleryMeta, scanGallery } from '../../../server/src/scanners.js';
import type {
  Backend, BackendInventory, BackendStatusEntry, ComfyGraph, Engine, NodeMapping, Registry, Settings, Style, Workflow,
} from '../../../server/src/schema.js';
import type { CanvasGroup, CanvasGroupColor, CanvasViewport, NodePosition, WorkflowLayout, WorkflowLayoutInput } from '../../../server/src/canvas/layouts.js';
import type { CanvasConnectionMode, CanvasLivePreview, CanvasPromptError, CanvasStatusSnapshot } from '../../../server/src/canvas/monitor.js';
import type {
  NodeCatalogEntry, NodeDefsResponse, NodeSearchResponse, NormalizedInputKind, NormalizedInputSpec, NormalizedNodeDef,
} from '../../../server/src/canvas/objectInfo.js';
import type { CanvasRunFile, CanvasRunSummary, InterruptResult } from '../../../server/src/canvas/runner.js';
import type { ExpandedTemplateMeta, ExpandedTemplateResult } from '../../../server/src/canvas/templateGraph.js';
import type { ThumbnailBatchResult, ThumbnailResult } from '../../../server/src/thumbnails.js';
import type { listPresetPacks, mergePresetPack } from '../../../server/src/presets-pack.js';

export type PresetPack = ReturnType<typeof listPresetPacks>[number];

export type {
  Backend, BackendInventory, BackendStatusEntry, ComfyGraph, Engine, NodeMapping, Settings, Style, Workflow,
  CanvasGroup, CanvasGroupColor, CanvasViewport, NodePosition, WorkflowLayout, WorkflowLayoutInput,
  CanvasConnectionMode, CanvasLivePreview, CanvasPromptError, CanvasStatusSnapshot,
  NodeCatalogEntry, NodeDefsResponse, NodeSearchResponse, NormalizedInputKind, NormalizedInputSpec, NormalizedNodeDef,
  CanvasRunFile, CanvasRunSummary, ExpandedTemplateMeta, ExpandedTemplateResult, InterruptResult,
};
export interface CanvasPollResponse extends CanvasStatusSnapshot {
  recent_runs: CanvasRunSummary[];
}
export interface CanvasCharacterInput {
  name: string;
  lora_rel: string;
  strength: number;
}
export type { CharacterEntry, PreflightResult, ThumbnailBatchResult, ThumbnailResult };
export type TemplateWorkflow = Extract<Workflow, { mode: 'template' }>;
export type ComfyWorkflow = Extract<Workflow, { mode: 'comfy_api' }>;
export type WorkflowSummary = TemplateWorkflow | (Omit<ComfyWorkflow, 'raw_api_json'> & Pick<Partial<ComfyWorkflow>, 'raw_api_json'>);
export type StudioRegistry = Omit<Registry, 'workflows'> & { workflows: WorkflowSummary[] };
export type Lora = NonNullable<Style['override_loras']>[number];
export type GalleryPage = Awaited<ReturnType<typeof scanGallery>>;
export type GalleryItem = GalleryPage['items'][number];
export type GalleryDetail = Awaited<ReturnType<typeof getGalleryMeta>>;
export type ComfyInspection = ReturnType<typeof inspectComfyApi>;

export type BackendAction = 'warmup' | 'status' | 'stop';
export interface BackendActionPayload {
  studio_backend_action_v1: {
    action: BackendAction;
    backend_id: string;
    backend_type: Backend['type'];
    backend_name: string;
  };
}

export interface StudioHealth {
  output_dir_available: boolean;
  local_loras_dir_available: boolean;
  k2_plugin_dir_available: boolean;
}

type Counts = Record<'backends' | 'engines' | 'workflows' | 'styles', number>;
export interface StudioBootstrap {
  registry: StudioRegistry;
  active_backend: Backend;
  backend_status: BackendStatusEntry | null;
  inventory: BackendInventory;
  counts: Counts;
  omitted_workflow_ids?: string[];
}

export interface CharacterPage {
  backendId: string;
  categories: string[];
  total: number;
  items: CharacterEntry[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

type Empty = Record<string, never>;
type ById = { id: string };
type Saved = ById & { saved: boolean };
type Deleted = ById & { deleted: boolean };
type ProbeResponse = { backend_id: string; latency_ms: number } & (
  { stale: true } | (HttpProbeResult & { updated_at: string; stale?: false })
);

type ColabTarget = { backendId?: string };
type Account = { email: string };
type Confirmed = { ok: true };
export interface StudioTools {
  studio_colab_state: [ColabTarget, ColabStateSnapshot];
  studio_colab_save_rclone_config: [{ rclone_config: string }, Confirmed];
  studio_colab_begin_login: [ColabTarget & { include_drive_scope?: boolean }, { auth_url: string; redirect_uri: string; expires_at: string }];
  studio_colab_complete_login: [ColabTarget & { callback_or_code: string }, Confirmed];
  studio_colab_select_account: [Account, Confirmed];
  studio_colab_remove_account: [Account, Confirmed];
  studio_colab_start: [ColabTarget & ColabStartOptions, ColabStateSnapshot];
  studio_colab_adopt: [ColabTarget & ColabStartOptions & { wait?: boolean; adopt_only?: boolean }, ColabStateSnapshot];
  studio_colab_continue_drive: [ColabTarget & { mode: DriveMode }, ColabStateSnapshot];
  studio_colab_restart_comfy: [ColabTarget, ColabStateSnapshot];
  studio_colab_switch_transport: [ColabTarget & { transport: DirectBackend['transport'] }, ColabStateSnapshot];
  studio_colab_stop: [ColabTarget & { cancel_only?: boolean }, ColabStateSnapshot];
  open_studio: [{ backendId?: string }, { schema_version: 1; active_backend: Backend; counts: Counts; health: StudioHealth }];
  studio_bootstrap: [Empty, StudioBootstrap];
  studio_probe_backend: [{ backendId?: string }, ProbeResponse];
  studio_preflight_backend: [{ backendId?: string; workflowId?: string; styleId?: string | null; characters?: string[] }, PreflightResult];
  studio_list_characters: [{ backendId?: string; page?: number; pageSize?: number }, CharacterPage];
  studio_get_thumbnail: [{ paths: string[]; maxWidth?: number }, ThumbnailBatchResult];
  studio_list_gallery: [{ page?: number; pageSize?: number; query?: string; character?: string; preset?: string }, GalleryPage];
  studio_get_gallery_meta: [{ path: string }, GalleryDetail];
  studio_save_style: [{ style: Style; overwrite?: boolean }, Saved];
  studio_delete_style: [ById, Deleted];
  studio_save_workflow: [{ workflow: Workflow; overwrite?: boolean }, Saved];
  studio_delete_workflow: [ById, Deleted];
  studio_get_workflow: [ById, { workflow: Workflow; executable_graph?: ComfyGraph; executable_graph_omitted?: boolean }];
  studio_canvas_get_layout: [{ workflowId: string }, { workflow_id: string; layout: WorkflowLayout | null }];
  studio_canvas_save_layout: [{ workflowId: string; layout: WorkflowLayoutInput }, { workflow_id: string; layout: WorkflowLayout }];
  studio_canvas_expand_template: [
    { workflowId: string; styleId?: string | null; aspect?: string; characters?: CanvasCharacterInput[]; prompt?: string; seed?: number; enableHires?: boolean },
    { workflow_id: string } & ExpandedTemplateResult,
  ];
  studio_canvas_clone_template: [
    { workflowId: string; id?: string; name?: string; styleId?: string | null; aspect?: string; characters?: CanvasCharacterInput[]; prompt?: string; seed?: number },
    { id: string; name: string; workflow: ComfyWorkflow },
  ];
  studio_canvas_node_defs: [{ backendId?: string; classTypes: string[]; refresh?: boolean }, NodeDefsResponse];
  studio_canvas_search_nodes: [{ backendId?: string; query?: string; category?: string; limit?: number; refresh?: boolean }, NodeSearchResponse];
  studio_canvas_poll_status: [{ backendId?: string }, CanvasPollResponse];
  studio_canvas_run: [
    {
      backendId?: string;
      workflowId?: string | null;
      graph: ComfyGraph;
      nodeMapping?: Partial<NodeMapping>;
      styleId?: string | null;
      aspect?: string;
      characters?: CanvasCharacterInput[];
      seedMode?: 'as_is' | 'randomize';
      intentZh?: string;
    },
    { run: CanvasRunSummary },
  ];
  studio_canvas_interrupt: [{ backendId?: string; promptId?: string; clearPending?: boolean }, InterruptResult];
  studio_inspect_comfy_api: [{ raw_api_json: string }, ComfyInspection];
  studio_import_comfy_api: [Omit<ComfyWorkflow, 'raw_api_json'> & { raw_api_json: string; overwrite: boolean }, Saved];
  studio_save_engine: [{ engine: Engine; overwrite?: boolean }, Saved];
  studio_delete_engine: [ById, Deleted];
  studio_save_backend: [{ backend: Backend; overwrite?: boolean }, Saved];
  studio_delete_backend: [ById, Deleted];
  studio_update_settings: [{ settings: Partial<Settings> }, { settings: Settings }];
  studio_ensure_output_dir: [Empty, { output_dir: string; created: boolean; health: StudioHealth }];
  studio_list_preset_packs: [Record<string, never>, { packs: PresetPack[] }];
  studio_install_preset_pack: [{ packId: string; overwrite?: boolean }, ReturnType<typeof mergePresetPack>];
}
