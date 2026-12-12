import { parseUtf8Json } from './json.js';
import { comfyGraphSchema, comfyPromptFields, comfySeedFields, isComfyLoraAnchor, isComfySaveNode, linkedComfyNode, workflowSchema } from './schema.js';
import type { ComfyGraph, NodeMapping } from './schema.js';

export function parseComfyApi(raw: unknown): ComfyGraph {
  let data: unknown = raw;
  if (typeof raw === 'string') {
    try {
      data = parseUtf8Json(raw);
    } catch (error) {
      throw new Error('The ComfyUI API input is not valid JSON', { cause: error });
    }
  }
  return comfyGraphSchema.parse(data);
}

interface InputCandidate { node_id: string; field: string }

export function inspectComfyApi(raw: unknown) {
  const graph = parseComfyApi(raw);
  const entries = Object.entries(graph);
  const positiveLinks = new Set(entries.map(([, node]) => linkedComfyNode(node.inputs.positive)));
  const negativeLinks = new Set(entries.map(([, node]) => linkedComfyNode(node.inputs.negative)));
  const prompts: (InputCandidate & { score: number; negative: boolean })[] = [];
  const candidates = {
    prompt: [] as InputCandidate[], negative_prompt: [] as InputCandidate[],
    width: [] as InputCandidate[], height: [] as InputCandidate[], seed: [] as InputCandidate[],
    lora_chain_anchor: [] as string[], save: [] as string[],
  };
  const loraLoaders = entries.filter(([, node]) => /lora/i.test(node.class_type) && isComfyLoraAnchor(node));
  const upstreamLoaders = new Set(loraLoaders.flatMap(([, node]) => [linkedComfyNode(node.inputs.model), linkedComfyNode(node.inputs.clip)]));
  candidates.lora_chain_anchor = loraLoaders.map(([id]) => id)
    .sort((a, b) => Number(upstreamLoaders.has(a)) - Number(upstreamLoaders.has(b)));

  const nodes = entries.map(([id, node]) => {
    const title = node._meta?.title;
    const input_fields = Object.keys(node.inputs);
    for (const field of comfyPromptFields) {
      if (typeof node.inputs[field] !== 'string') continue;
      const negative = negativeLinks.has(id) || /negative/i.test(`${field} ${title ?? ''}`);
      const score = (positiveLinks.has(id) ? 8 : 0) + (negativeLinks.has(id) ? 8 : 0)
        + (/text.?encod/i.test(node.class_type) ? 4 : 0) + (/prompt/i.test(`${title ?? ''} ${field}`) ? 2 : 0);
      prompts.push({ node_id: id, field, score, negative });
    }
    if (typeof node.inputs.width === 'number') candidates.width.push({ node_id: id, field: 'width' });
    if (typeof node.inputs.height === 'number') candidates.height.push({ node_id: id, field: 'height' });
    for (const field of comfySeedFields) {
      if (typeof node.inputs[field] === 'number' && Number.isInteger(node.inputs[field])) candidates.seed.push({ node_id: id, field });
    }
    if (/save.?image/i.test(node.class_type) && isComfySaveNode(node)) candidates.save.push(id);
    return { id, class_type: node.class_type, ...(title === undefined ? {} : { title }), input_fields };
  });

  for (const { node_id, field, negative } of prompts.sort((a, b) => b.score - a.score)) {
    candidates[negative ? 'negative_prompt' : 'prompt'].push({ node_id, field });
  }

  const latentNodeRank = ({ node_id }: InputCandidate) => /latent/i.test(graph[node_id].class_type) ? 0 : 1;
  candidates.width.sort((a, b) => latentNodeRank(a) - latentNodeRank(b));
  candidates.height.sort((a, b) => latentNodeRank(a) - latentNodeRank(b));

  const suggested_mapping: Partial<NodeMapping> = {};
  const bestPrompt = candidates.prompt[0];
  if (bestPrompt) {
    suggested_mapping.prompt_node_id = bestPrompt.node_id;
    suggested_mapping.prompt_field = bestPrompt.field;
  }
  const bestSeed = candidates.seed[0];
  if (bestSeed) {
    suggested_mapping.seed_node_id = bestSeed.node_id;
    suggested_mapping.seed_field = bestSeed.field;
  }
  const bestNodes = {
    negative_prompt_node_id: candidates.negative_prompt[0]?.node_id,
    width_node_id: candidates.width[0]?.node_id,
    height_node_id: candidates.height[0]?.node_id,
    lora_chain_anchor_id: candidates.lora_chain_anchor[0],
    save_node_id: candidates.save[0],
  };
  for (const key of Object.keys(bestNodes) as (keyof typeof bestNodes)[]) {
    const id = bestNodes[key];
    if (id !== undefined) suggested_mapping[key] = id;
  }
  return { nodes, candidates, suggested_mapping };
}

export function bundledComfyWorkflow(id: string, name: string, engine_id: string, raw: unknown) {
  const raw_api_json = parseComfyApi(raw);
  const node_mapping = inspectComfyApi(raw_api_json).suggested_mapping;
  return workflowSchema.parse({ id, name, engine_id, mode: 'comfy_api', raw_api_json, node_mapping });
}
