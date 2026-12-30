import { basename } from 'node:path';
import { StudioError } from '../errors.js';
import { workflowSchema } from '../schema.js';
import type { ComfyGraph, Engine, NodeMapping, Registry, Style, Workflow } from '../schema.js';

type TemplateWorkflow = Extract<Workflow, { mode: 'template' }>;
type ComfyWorkflow = Extract<Workflow, { mode: 'comfy_api' }>;

export interface TemplateCharacterInput {
  name?: string;
  lora_rel: string;
  strength: number;
}

export interface ExpandTemplateOptions {
  style?: Style | null;
  aspect?: string;
  characters?: readonly TemplateCharacterInput[];
  prompt?: string;
  seed?: number;
  enableHires?: boolean;
  filenamePrefix?: string;
}

export interface ExpandedTemplateMeta {
  workflow_id: string;
  preset: string;
  preset_title: string;
  aspect: string;
  width: number;
  height: number;
  seed: number;
  seed2: number | null;
  enable_hires: boolean;
  vae_tiled: boolean;
  trigger_prefix: string;
  full_prompt: string;
  loras: { name: string; strength_model: number; strength_clip: number }[];
  core_models: { unet?: string; clip?: string; clip_type?: string; vae?: string };
}

export interface ExpandedTemplateResult {
  graph: ComfyGraph;
  node_mapping: NodeMapping;
  meta: ExpandedTemplateMeta;
}

function coreModelString(engine: Engine, key: 'unet' | 'clip' | 'clip_type' | 'vae'): string | undefined {
  const value = engine.core_models[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function loraLabel(loraPath: string): string {
  const normalized = loraPath.replaceAll('\\', '/');
  const file = basename(normalized);
  return (file.replace(/\.safetensors$/i, '') || normalized).slice(0, 64);
}

function resolveDimensions(workflow: TemplateWorkflow, engine: Engine, preferredAspect?: string) {
  const resolutions = engine.aspect_resolutions;
  const fallbackAspect = workflow.default_aspect && Object.hasOwn(resolutions, workflow.default_aspect)
    ? workflow.default_aspect
    : Object.keys(resolutions)[0] ?? '4:3';
  const aspect = preferredAspect && Object.hasOwn(resolutions, preferredAspect) ? preferredAspect : fallbackAspect;
  const dims = Object.hasOwn(resolutions, aspect) ? resolutions[aspect] : [1488, 1280] as const;
  return { aspect, width: dims[0], height: dims[1] };
}

export function expandTemplateWorkflow(
  workflow: TemplateWorkflow,
  engine: Engine,
  options: ExpandTemplateOptions = {},
): ExpandedTemplateResult {
  const unet = coreModelString(engine, 'unet') ?? 'krea2_turbo_int8_convrot.safetensors';
  const clip = coreModelString(engine, 'clip') ?? 'qwen3vl_4b_fp8_scaled.safetensors';
  const clipType = coreModelString(engine, 'clip_type') ?? 'krea2';
  const vae = coreModelString(engine, 'vae') ?? 'qwen_image_vae.safetensors';

  const { aspect, width, height } = resolveDimensions(workflow, engine, options.aspect);
  const rawSeed = options.seed ?? 42;
  const seed = Number.isSafeInteger(rawSeed) && rawSeed >= 0 ? rawSeed : 42;
  const enableHires = options.enableHires ?? Boolean(workflow.stage2 && workflow.upscale);
  const seed2 = enableHires && Number.isSafeInteger(seed + 1) ? seed + 1 : enableHires ? 0 : null;

  const styleApplies = Boolean(options.style
    && options.style.engine_id === workflow.engine_id
    && options.style.workflow_id === workflow.id);
  const useOverrideLoras = Boolean(styleApplies && Array.isArray(options.style?.override_loras));
  const baseLoras = useOverrideLoras
    ? (options.style?.override_loras ?? []).map(({ name, strength_model, strength_clip }) => ({
      name, strength_model, strength_clip,
    }))
    : (workflow.loras ?? []).map(({ name, strength_model, strength_clip }) => ({
      name, strength_model, strength_clip,
    }));
  const charLoras = (options.characters ?? []).map(({ lora_rel, strength }) => ({
    name: lora_rel,
    strength_model: strength,
    strength_clip: strength,
  }));
  const allLoras = [...baseLoras, ...charLoras];

  const enableTrigger = styleApplies ? Boolean(options.style?.enable_trigger) : Boolean(workflow.enable_trigger);
  const triggerPrefix = enableTrigger ? (workflow.trigger_prefix?.trim() ?? '') : '';
  const bodyPrompt = (options.prompt ?? '').trim();
  const fullPrompt = triggerPrefix
    ? (bodyPrompt ? `${triggerPrefix}, ${bodyPrompt}` : triggerPrefix)
    : bodyPrompt;

  const graph: ComfyGraph = {
    '1': {
      class_type: 'UNETLoader',
      inputs: { unet_name: unet, weight_dtype: 'default' },
      _meta: { title: '底模加载 (UNET)' },
    },
    '2': {
      class_type: 'CLIPLoader',
      inputs: { clip_name: clip, type: clipType, device: 'default' },
      _meta: { title: '文本编码器 (CLIP)' },
    },
    '3': {
      class_type: 'VAELoader',
      inputs: { vae_name: vae },
      _meta: { title: 'VAE 解码模型' },
    },
  };

  const RESERVED_NODE_IDS = new Set(['1', '2', '3', '30', '31', '32', '40', '41', '42', '50', '51']);
  let modelRef: [string, number] = ['1', 0];
  let clipRef: [string, number] = ['2', 0];
  let lastLoraId: string | undefined;
  let nextLoraNum = 10;
  for (const lora of allLoras) {
    while (RESERVED_NODE_IDS.has(String(nextLoraNum))) nextLoraNum++;
    const id = String(nextLoraNum++);
    graph[id] = {
      class_type: 'LoraLoader',
      inputs: {
        model: modelRef,
        clip: clipRef,
        lora_name: lora.name,
        strength_model: lora.strength_model,
        strength_clip: lora.strength_clip,
      },
      _meta: { title: `LoRA · ${loraLabel(lora.name)}` },
    };
    modelRef = [id, 0];
    clipRef = [id, 1];
    lastLoraId = id;
  }

  graph['30'] = {
    class_type: 'CLIPTextEncode',
    inputs: { text: fullPrompt, clip: clipRef },
    _meta: { title: '正向提示词' },
  };
  graph['31'] = {
    class_type: 'ConditioningZeroOut',
    inputs: { conditioning: ['30', 0] },
    _meta: { title: '零负向条件 (CFG 1)' },
  };
  graph['32'] = {
    class_type: 'EmptyLatentImage',
    inputs: { width, height, batch_size: 1 },
    _meta: { title: '空潜空间 (画幅)' },
  };

  const s1Steps = workflow.stage1?.steps ?? workflow.sampling?.stage1_steps ?? 8;
  const s1Cfg = workflow.stage1?.cfg ?? workflow.sampling?.cfg ?? 1;
  const s1Sampler = workflow.stage1?.sampler_name ?? workflow.sampling?.sampler ?? 'euler';
  const s1Scheduler = workflow.stage1?.scheduler ?? workflow.sampling?.scheduler ?? 'simple';
  const s1Denoise = workflow.stage1?.denoise ?? 1;

  graph['40'] = {
    class_type: 'KSampler',
    inputs: {
      model: modelRef,
      positive: ['30', 0],
      negative: ['31', 0],
      latent_image: ['32', 0],
      seed,
      steps: s1Steps,
      cfg: s1Cfg,
      sampler_name: s1Sampler,
      scheduler: s1Scheduler,
      denoise: s1Denoise,
    },
    _meta: { title: '一采 KSampler' },
  };

  let latentOut: [string, number] = ['40', 0];
  if (enableHires) {
    const upscaleMethod = workflow.upscale?.upscale_method ?? engine.default_upscale?.method ?? 'bicubic';
    const scaleBy = workflow.upscale?.scale_by ?? engine.default_upscale?.scale_by ?? 1.4;
    const s2 = workflow.stage2;
    graph['41'] = {
      class_type: 'LatentUpscaleBy',
      inputs: {
        samples: ['40', 0],
        upscale_method: upscaleMethod,
        scale_by: scaleBy,
      },
      _meta: { title: '潜空间放大' },
    };
    graph['42'] = {
      class_type: 'KSamplerAdvanced',
      inputs: {
        model: modelRef,
        positive: ['30', 0],
        negative: ['31', 0],
        latent_image: ['41', 0],
        add_noise: s2?.add_noise ?? 'enable',
        noise_seed: seed2 ?? seed,
        steps: s2?.steps ?? workflow.sampling?.stage2_steps ?? 10,
        cfg: s2?.cfg ?? s1Cfg,
        sampler_name: s2?.sampler_name ?? s1Sampler,
        scheduler: s2?.scheduler ?? s1Scheduler,
        start_at_step: s2?.start_at_step ?? workflow.sampling?.start_at_step ?? 7,
        end_at_step: s2?.end_at_step ?? 10000,
        return_with_leftover_noise: s2?.return_with_leftover_noise ?? 'disable',
      },
      _meta: { title: '二采精修 KSamplerAdvanced' },
    };
    latentOut = ['42', 0];
  }

  const vaeTiled = Boolean(workflow.vae_decode_tiled?.enabled);
  if (vaeTiled && workflow.vae_decode_tiled) {
    graph['50'] = {
      class_type: 'VAEDecodeTiled',
      inputs: {
        samples: latentOut,
        vae: ['3', 0],
        tile_size: workflow.vae_decode_tiled.tile_size,
        overlap: workflow.vae_decode_tiled.overlap,
        temporal_size: workflow.vae_decode_tiled.temporal_size,
        temporal_overlap: workflow.vae_decode_tiled.temporal_overlap,
      },
      _meta: { title: '分块 VAE 解码' },
    };
  } else {
    graph['50'] = {
      class_type: 'VAEDecode',
      inputs: { samples: latentOut, vae: ['3', 0] },
      _meta: { title: 'VAE 解码' },
    };
  }

  graph['51'] = {
    class_type: 'SaveImage',
    inputs: {
      images: ['50', 0],
      filename_prefix: options.filenamePrefix?.trim() || 'studio_canvas',
    },
    _meta: { title: '保存图片' },
  };

  const node_mapping: NodeMapping = {
    prompt_node_id: '30',
    prompt_field: 'text',
    width_node_id: '32',
    height_node_id: '32',
    seed_node_id: '40',
    seed_field: 'seed',
    ...(lastLoraId ? { lora_chain_anchor_id: lastLoraId } : {}),
    save_node_id: '51',
  };

  return {
    graph,
    node_mapping,
    meta: {
      workflow_id: workflow.id,
      preset: workflow.preset_key,
      preset_title: workflow.name,
      aspect,
      width,
      height,
      seed,
      seed2,
      enable_hires: enableHires,
      vae_tiled: vaeTiled,
      trigger_prefix: triggerPrefix,
      full_prompt: fullPrompt,
      loras: allLoras,
      core_models: {
        unet: coreModelString(engine, 'unet'),
        clip: coreModelString(engine, 'clip'),
        clip_type: coreModelString(engine, 'clip_type'),
        vae: coreModelString(engine, 'vae'),
      },
    },
  };
}

function uniqueWorkflowId(registry: Registry, requested?: string, fallbackBase = 'custom'): string {
  const existing = new Set(registry.workflows.map(({ id }) => id));
  const sanitizedBase = (requested?.trim() || `${fallbackBase}_custom`).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 110);
  const base = /^[a-zA-Z0-9]/.test(sanitizedBase) ? sanitizedBase : `wf_${sanitizedBase}`;
  if (!existing.has(base)) return base;
  let counter = 2;
  while (existing.has(`${base}_${counter}`)) counter++;
  return `${base}_${counter}`;
}

export function buildClonedComfyWorkflow(
  registry: Registry,
  workflowId: string,
  options: ExpandTemplateOptions & { id?: string; name?: string } = {},
): ComfyWorkflow {
  const source = registry.workflows.find((item) => item.id === workflowId);
  if (!source) throw new StudioError('unknown_workflow', `未找到工作流 ${workflowId}。`);
  if (source.mode !== 'template') {
    throw new StudioError('not_template_workflow', '只有模板工作流需要克隆为自定义节点图。');
  }
  const engine = registry.engines.find((item) => item.id === source.engine_id);
  if (!engine) throw new StudioError('unknown_engine', `未找到工作流关联的底模引擎 ${source.engine_id}。`);

  const expanded = expandTemplateWorkflow(source, engine, options);
  const id = uniqueWorkflowId(registry, options.id, source.id);
  const name = options.name?.trim() || `${source.name}（自定义节点图）`;
  return workflowSchema.parse({
    id,
    name,
    engine_id: source.engine_id,
    mode: 'comfy_api',
    raw_api_json: expanded.graph,
    node_mapping: expanded.node_mapping,
  }) as ComfyWorkflow;
}
