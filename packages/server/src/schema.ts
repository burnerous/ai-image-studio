import { z } from 'zod';
import { isProxyUrl, parseHttpUrl } from './httpUrl.js';

const tokenSchema = z.string().min(1).max(128);
export const idSchema = tokenSchema.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, 'Expected a Studio ID');
export const nameSchema = z.string().min(1).max(256);
export const pathSchema = z.string().min(1).max(1024);
const optionalPathSchema = z.string().max(1024);
const aspectSchema = z.string().max(32).regex(/^[1-9]\d*:[1-9]\d*$/);
const positiveInteger = z.int().positive();
const modelFileList = z.array(pathSchema);

const settingsFields = z.object({
  output_dir: pathSchema,
  local_loras_dir: optionalPathSchema,
  k2_plugin_dir: optionalPathSchema,
  active_backend_id: idSchema,
  default_pre_gen_ask: z.boolean(),
  onboarding_dismissed: z.boolean(),
  dismissed_readiness_backends: z.array(idSchema).max(64),
});
export const settingsPatchSchema = settingsFields.partial();
export const settingsSchema = settingsFields.extend({
  local_loras_dir: optionalPathSchema.default(''),
  k2_plugin_dir: optionalPathSchema.default(''),
  onboarding_dismissed: z.boolean().default(false),
  dismissed_readiness_backends: z.array(idSchema).max(64).default([]),
});

const httpUrl = z.string().max(1024).refine((value) => Boolean(parseHttpUrl(value)), 'Expected an HTTP or HTTPS URL without credentials');
const backendFields = {
  id: idSchema,
  name: nameSchema,
  enabled: z.boolean().default(true),
  notes: z.string().max(4096).optional(),
  launch_url: z.union([z.literal(''), httpUrl]).optional(),
};
export const backendSchema = z.discriminatedUnion('type', [
  z.object({ ...backendFields, type: z.literal('colab_direct'),
    accelerator: z.enum(['NONE', 'T4', 'L4', 'A100']).default('L4'),
    high_mem: z.boolean().default(false),
    launch_profile: z.enum(['krea2']).catch('krea2').default('krea2'),
    model_source: z.enum(['drive_first', 'rclone_fallback', 'hf_direct']).default('drive_first'),
    drive_models_root: pathSchema.default('/content/drive/MyDrive/Krea2-Studio/models'),
    transport: z.enum(['ws_tunnel', 'cloudflared']).default('ws_tunnel'),
    idle_shutdown_minutes: z.int().min(0).max(480).default(30),
    proxy_url: z.union([z.literal(''), z.string().max(1024).refine(isProxyUrl, 'Expected an HTTP(S) proxy origin only')]).optional(),
  }),
  z.object({ ...backendFields, type: z.literal('colab_drive'), drive_models_root: pathSchema }),
  z.object({ ...backendFields, type: z.literal('http_comfy'), base_url: httpUrl }),
  z.object({ ...backendFields, type: z.literal('cloud_api'), base_url: httpUrl.optional() }),
  z.object({ ...backendFields, type: z.literal('manual') }),
]);

export const backendStatusEntrySchema = z.object({
  status: z.enum(['unknown', 'starting', 'ready', 'running', 'stopped', 'error']),
  summary: z.string().trim().min(1).max(240),
  runtime: z.string().trim().max(120).optional(),
  burn_rate: z.string().trim().max(64).optional(),
  source: z.enum(['agent', 'http_probe', 'colab_direct', 'user']).default('agent'),
  updated_at: z.string().trim().min(1).max(64).pipe(z.iso.datetime({ offset: true })),
});
export const backendStatusesSchema = z.record(idSchema, backendStatusEntrySchema);

const upscaleSchema = z.object({ enabled: z.boolean(), method: tokenSchema, scale_by: z.number().positive() });
export const engineSchema = z.object({
  id: idSchema,
  name: nameSchema,
  family: tokenSchema,
  core_models: z.object({
    unet: pathSchema.optional(),
    clip: pathSchema.optional(),
    clip_type: tokenSchema.optional(),
    vae: pathSchema.optional(),
    hf_repo: pathSchema.optional(),
    hf_files: z.array(z.object({ hf_path: pathSchema, local_rel: pathSchema, expected_bytes: positiveInteger })).optional(),
  }).catchall(z.json()),
  aspect_resolutions: z.record(aspectSchema, z.tuple([positiveInteger, positiveInteger])),
  default_upscale: upscaleSchema.optional(),
});

const loraSchema = z.object({ name: pathSchema, strength_model: z.number(), strength_clip: z.number() });
const stageSchema = z.object({ steps: positiveInteger, cfg: z.number(), sampler_name: tokenSchema, scheduler: tokenSchema });

export const nodeMappingSchema = z.object({
  prompt_node_id: tokenSchema,
  prompt_field: tokenSchema,
  negative_prompt_node_id: tokenSchema.optional(),
  width_node_id: tokenSchema.optional(),
  height_node_id: tokenSchema.optional(),
  seed_node_id: tokenSchema.optional(),
  seed_field: tokenSchema.optional(),
  lora_chain_anchor_id: tokenSchema.optional(),
  save_node_id: tokenSchema.optional(),
});

const comfyNodeSchema = z.object({
  class_type: nameSchema,
  inputs: z.record(tokenSchema, z.json()),
  _meta: z.object({ title: z.string().max(256).optional() }).catchall(z.json()).optional(),
}).catchall(z.json());
export const comfyGraphSchema = z.record(tokenSchema, comfyNodeSchema)
  .refine((graph) => Object.keys(graph).length > 0, 'Expected a nonempty ComfyUI API graph');

export function linkedComfyNode(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string'
      || !Number.isSafeInteger(value[1]) || value[1] < 0 || value[1] > 1024) return undefined;
  return value[0];
}

export const comfyPromptFields = ['text', 'prompt', 'positive_prompt', 'negative_prompt', 'text_g', 'text_l'];
export const comfySeedFields = ['seed', 'noise_seed'];

type ComfyNode = z.output<typeof comfyNodeSchema>;
export function isComfyLoraAnchor({ inputs }: ComfyNode): boolean {
  return typeof inputs.lora_name === 'string' || linkedComfyNode(inputs.model) !== undefined || linkedComfyNode(inputs.clip) !== undefined;
}

export function isComfySaveNode({ inputs }: ComfyNode): boolean {
  return linkedComfyNode(inputs.images) !== undefined || linkedComfyNode(inputs.image) !== undefined;
}

const workflowFields = { id: idSchema, name: nameSchema, engine_id: idSchema };
const templateWorkflow = z.object({
  ...workflowFields,
  mode: z.literal('template'),
  preset_key: tokenSchema,
  default_aspect: aspectSchema.optional(),
  enable_trigger: z.boolean().optional(),
  trigger_prefix: z.string().max(4096).optional(),
  loras: z.array(loraSchema).optional(),
  sampling: z.object({
    stage1_steps: positiveInteger, stage2_steps: positiveInteger, start_at_step: z.int().nonnegative(),
    cfg: z.number(), sampler: tokenSchema, scheduler: tokenSchema,
  }).optional(),
  stage1: stageSchema.extend({ denoise: z.number() }).optional(),
  stage2: stageSchema.extend({
    add_noise: tokenSchema,
    start_at_step: z.int().nonnegative(),
    end_at_step: positiveInteger,
    return_with_leftover_noise: tokenSchema,
  }).optional(),
  upscale: z.object({ upscale_method: tokenSchema, scale_by: z.number().positive() }).optional(),
  vae_decode_tiled: z.object({
    enabled: z.boolean(), tile_size: positiveInteger, overlap: z.int().nonnegative(),
    temporal_size: positiveInteger, temporal_overlap: z.int().nonnegative(),
  }).optional(),
});
const comfyWorkflow = z.object({
  ...workflowFields,
  mode: z.literal('comfy_api'),
  raw_api_json: comfyGraphSchema,
  node_mapping: nodeMappingSchema,
});
export const workflowSchema = z.discriminatedUnion('mode', [templateWorkflow, comfyWorkflow]).superRefine((workflow, ctx) => {
  if (workflow.mode !== 'comfy_api') return;
  const { raw_api_json: graph, node_mapping: mapping } = workflow;
  const issue = (key: keyof NodeMapping, message: string) => ctx.addIssue({ code: 'custom', path: ['node_mapping', key], message });
  const check = (key: keyof NodeMapping, accepts: (node: ComfyNode) => boolean, expected: string, fieldKey = key) => {
    const id = mapping[key];
    if (id === undefined) return;
    if (!Object.hasOwn(graph, id)) issue(key, `Node ${id} is missing from the API graph`);
    else if (!accepts(graph[id])) issue(fieldKey, `Node ${id} requires ${expected}`);
  };
  check('prompt_node_id', ({ inputs }) => Object.hasOwn(inputs, mapping.prompt_field) && typeof inputs[mapping.prompt_field] === 'string',
    `a text input named ${mapping.prompt_field}`, 'prompt_field');
  check('negative_prompt_node_id', ({ inputs }) => comfyPromptFields.some((key) => typeof inputs[key] === 'string'), 'a text prompt input');
  check('width_node_id', ({ inputs }) => typeof inputs.width === 'number', 'a numeric width input');
  check('height_node_id', ({ inputs }) => typeof inputs.height === 'number', 'a numeric height input');
  const seedFields = mapping.seed_field === undefined ? comfySeedFields : [mapping.seed_field];
  if (mapping.seed_field !== undefined && mapping.seed_node_id === undefined) issue('seed_field', 'Provide seed_node_id with seed_field');
  check('seed_node_id', ({ inputs }) => seedFields.some((key) => typeof inputs[key] === 'number' && Number.isInteger(inputs[key])),
    `an integer seed input (${seedFields.join(' or ')})`, 'seed_field');
  check('lora_chain_anchor_id', isComfyLoraAnchor, 'a LoRA name or model/clip connection');
  check('save_node_id', isComfySaveNode, 'an image connection');
});

export const styleSchema = z.object({
  id: idSchema,
  name: nameSchema,
  workflow_id: idSchema,
  engine_id: idSchema,
  default_aspect: aspectSchema,
  enable_trigger: z.boolean(),
  tags: z.array(tokenSchema).max(64),
  cover_image: pathSchema.nullable().optional(),
  prompt_guide: z.string().max(16_000),
  override_loras: z.array(loraSchema).nullable().optional(),
});

function uniqueIds<T extends z.ZodType<{ id: string }>>(schema: T) {
  return z.array(schema).refine((items) => new Set(items.map(({ id }) => id)).size === items.length, 'IDs must be unique');
}

export const registrySchema = z.object({
  schema_version: z.literal(1),
  settings: settingsSchema,
  backends: uniqueIds(backendSchema),
  engines: uniqueIds(engineSchema),
  workflows: uniqueIds(workflowSchema),
  styles: uniqueIds(styleSchema),
}).superRefine((registry, ctx) => {
  const engines = new Set(registry.engines.map(({ id }) => id));
  const workflows = new Map(registry.workflows.map((workflow) => [workflow.id, workflow]));
  if (!registry.backends.some((backend) => backend.id === registry.settings.active_backend_id && backend.enabled)) {
    ctx.addIssue({ code: 'custom', path: ['settings', 'active_backend_id'], message: 'Select an enabled backend before removing or disabling the active backend' });
  }
  registry.workflows.forEach((workflow, index) => {
    if (!engines.has(workflow.engine_id)) {
      ctx.addIssue({ code: 'custom', path: ['workflows', index, 'engine_id'], message: `Unknown engine ${workflow.engine_id}` });
    }
  });
  registry.styles.forEach((style, index) => {
    const workflow = workflows.get(style.workflow_id);
    if (!workflow || workflow.engine_id !== style.engine_id) {
      ctx.addIssue({ code: 'custom', path: ['styles', index, 'workflow_id'], message: `Style requires workflow ${style.workflow_id} on engine ${style.engine_id}` });
    }
  });
});

export const backendInventorySchema = z.object({ core_models: modelFileList, style_loras: modelFileList, character_loras: modelFileList });
export const inventorySchema = z.record(idSchema, backendInventorySchema);

export type Backend = z.output<typeof backendSchema>;
export type BackendStatusEntry = z.output<typeof backendStatusEntrySchema>;
export type BackendStatuses = z.output<typeof backendStatusesSchema>;
export type Engine = z.output<typeof engineSchema>;
export type Registry = z.output<typeof registrySchema>;
export type Settings = z.output<typeof settingsSchema>;
export type Style = z.output<typeof styleSchema>;
export type Workflow = z.output<typeof workflowSchema>;
export type ComfyGraph = z.output<typeof comfyGraphSchema>;
export type NodeMapping = z.output<typeof nodeMappingSchema>;
export type BackendInventory = z.output<typeof backendInventorySchema>;
export type RemoteInventory = z.output<typeof inventorySchema>;
