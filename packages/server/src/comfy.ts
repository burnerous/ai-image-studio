import { StudioError } from './errors.js';
import { parseUtf8Json } from './json.js';
import { comfyGraphSchema, comfyPromptFields, comfySeedFields, isComfyLoraAnchor, isComfySaveNode, linkedComfyNode, workflowSchema } from './schema.js';
import type { ComfyGraph, NodeMapping } from './schema.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const FLOAT_PARAM_RE = /(?:^|_)(?:weight|strength|ratio|scale|factor|blend|alpha|amount|prob|percent|denoise|sigma|cfg|multiplier|coeff)(?:$|_)/i;
const STRICT_PROVIDER_FIELDS = new Set(['value', 'int', 'number', ...comfySeedFields]);
const BRANCH_VALUE_FIELDS = /^(?:on_true|on_false|true|false|input|in|a|b|x|y|default|fallback|branch|item|opt|option|case|select|value|int|number)(?:_?\d+)?$/i;
const NON_VALUE_LINK_FIELDS = /^(?:switch|select|selector|index|idx|cond|condition|bool|boolean|mask|mode|enable|enabled|model|clip|vae|latent|image|images|samples|conditioning|positive|negative)$/i;

function isHeuristicSeedField(field: string): boolean {
  return /seed/i.test(field) && !FLOAT_PARAM_RE.test(field);
}

function isExactSafeIntegerToken(source: string, parsed: number): boolean {
  return Number.isSafeInteger(parsed) && /^-?\d+$/.test(source) && BigInt(source) === BigInt(parsed);
}

function assertSafeSeedNumber(value: number, rawSource: string | undefined, location: string): void {
  if (Number.isSafeInteger(value) && (rawSource === undefined || isExactSafeIntegerToken(rawSource, value))) return;
  const detail = rawSource === undefined ? 'the value may already have been rounded' : 'the JSON token must be an exact integer';
  throw new StudioError(
    'unsafe_seed_integer',
    `${location} unsafe integer seed ${rawSource ?? value} (${detail}). Use an integer within ±${Number.MAX_SAFE_INTEGER} and re-import the workflow.`,
  );
}

function seedUpstreamInspection(inputs: ComfyGraph[string]['inputs']) {
  const entries = Object.entries(inputs);
  const links = entries.filter(([field, value]) =>
    linkedComfyNode(value) !== undefined && !NON_VALUE_LINK_FIELDS.test(field) && !FLOAT_PARAM_RE.test(field));

  const numbers: [string, number][] = [];
  for (const [field, value] of entries) {
    if (typeof value !== 'number') continue;
    const isExplicitProvider = STRICT_PROVIDER_FIELDS.has(field) || isHeuristicSeedField(field);
    const isBranchLiteral = BRANCH_VALUE_FIELDS.test(field) && !FLOAT_PARAM_RE.test(field) && !NON_VALUE_LINK_FIELDS.test(field);
    if (isExplicitProvider || isBranchLiteral || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      numbers.push([field, value]);
    }
  }

  if (links.length === 0 && numbers.length === 0) {
    const soleNumbers = entries.filter((entry): entry is [string, number] => typeof entry[1] === 'number');
    if (soleNumbers.length === 1 && !FLOAT_PARAM_RE.test(soleNumbers[0][0]) && !NON_VALUE_LINK_FIELDS.test(soleNumbers[0][0])) {
      numbers.push(soleNumbers[0]);
    }
  }

  return { links, numbers };
}

export function assertSafeComfySeeds(
  graph: ComfyGraph,
  rawData?: unknown,
  numericSources?: WeakMap<object, Map<string, string>>,
  mapping?: Partial<NodeMapping>,
): void {
  const rawSource = (nodeId: string, field: string) => {
    const rawNode = isRecord(rawData) ? rawData[nodeId] : undefined;
    const inputs = isRecord(rawNode) ? rawNode.inputs : undefined;
    return isRecord(inputs) ? numericSources?.get(inputs)?.get(field) : undefined;
  };
  const literals: { nodeId: string; field: string; value: number }[] = [];
  for (const [nodeId, node] of Object.entries(graph)) {
    for (const [field, value] of Object.entries(node.inputs)) {
      const strict = comfySeedFields.includes(field) || (nodeId === mapping?.seed_node_id && field === mapping?.seed_field);
      const heuristicSeed = !strict && isHeuristicSeedField(field);
      if (typeof value === 'number' && (strict || heuristicSeed)) {
        literals.push({ nodeId, field, value });
      }
      const linked = strict || heuristicSeed ? linkedComfyNode(value) : undefined;
      if (linked === undefined) continue;
      const pending = [linked];
      const visited = new Set<string>();
      while (pending.length) {
        const upstreamId = pending.pop()!;
        if (visited.has(upstreamId) || !Object.hasOwn(graph, upstreamId)) continue;
        visited.add(upstreamId);
        const { links, numbers } = seedUpstreamInspection(graph[upstreamId].inputs);
        for (const [upstreamField, upstreamValue] of numbers) {
          assertSafeSeedNumber(upstreamValue, rawSource(upstreamId, upstreamField),
            `Node ${nodeId} field "${field}" links to node ${upstreamId} field "${upstreamField}" with`);
        }
        for (const [, linkValue] of links) {
          const next = linkedComfyNode(linkValue);
          if (next !== undefined) pending.push(next);
        }
      }
    }
  }
  // Check linked seeds first so a provider's own seed field can be reported with its consumer.
  for (const { nodeId, field, value } of literals) {
    assertSafeSeedNumber(value, rawSource(nodeId, field), `Node ${nodeId} field "${field}" has`);
  }
}

export function hasUnsafeComfySeeds(graph: ComfyGraph, mapping?: Partial<NodeMapping>): boolean {
  try {
    assertSafeComfySeeds(graph, undefined, undefined, mapping);
    return false;
  } catch {
    return true;
  }
}

export function parseComfyApi(raw: unknown, mapping?: Partial<NodeMapping>): ComfyGraph {
  let data: unknown = raw;
  const numericSources = new WeakMap<object, Map<string, string>>();
  if (typeof raw === 'string') {
    try {
      data = parseUtf8Json(raw, function (key, value, context) {
        if (typeof value === 'number' && typeof context?.source === 'string' && this && typeof this === 'object') {
          let fields = numericSources.get(this);
          if (!fields) {
            fields = new Map<string, string>();
            numericSources.set(this, fields);
          }
          fields.set(key, context.source);
        }
        return value;
      });
    } catch (error) {
      throw new Error('The ComfyUI API input is not valid JSON', { cause: error });
    }
  }
  const graph = comfyGraphSchema.parse(data);
  assertSafeComfySeeds(graph, data, numericSources, mapping);
  return graph;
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
      if (typeof node.inputs[field] === 'number' && Number.isSafeInteger(node.inputs[field])) candidates.seed.push({ node_id: id, field });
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
