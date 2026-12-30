const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
export const MAX_PNG_BYTES = 32 * 1024 * 1024;
export const MAX_PROMPT_BYTES = 1024 * 1024;
const MAX_PNG_CHUNKS = 4096;
const MAX_CANDIDATES_PER_KEY = 8;
const MAX_CUMULATIVE_DECODED_BYTES = 2 * 1024 * 1024;

export interface ExtractedComfyPng {
  promptJson: string;
}

export type ExtractedComfyPngSource =
  | { kind: 'api'; json: string }
  | { kind: 'ui'; json: string };

const latin1 = new TextDecoder('latin1');
const utf8 = new TextDecoder('utf-8');

function matchesSignature(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function findNullByte(bytes: Uint8Array, start: number, end: number): number {
  for (let i = start; i < end; i++) {
    if (bytes[i] === 0) return i;
  }
  return -1;
}

async function inflateBytesBounded(
  compressed: Uint8Array,
  maxBytes: number,
  budget: { remaining: number },
): Promise<string> {
  if (maxBytes <= 0 || budget.remaining <= 0) {
    throw new Error('PNG 元数据累计解压预算已耗尽。');
  }
  if (typeof DecompressionStream !== 'function') {
    throw new Error('当前环境不支持解压压缩格式的 PNG 元数据块，请改用导出的 API JSON。');
  }
  const stream = new Blob([compressed.slice().buffer as ArrayBuffer]).stream().pipeThrough(new DecompressionStream('deflate'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      budget.remaining -= value.byteLength;
      if (total > maxBytes || budget.remaining < 0) {
        await reader.cancel().catch(() => undefined);
        throw new Error('PNG 内的工作流元数据超出 1 MiB 单块或 2 MiB 累计解压上限。');
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return utf8.decode(merged);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidApiPromptJson(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return false;
    const values = Object.values(parsed);
    if (values.length === 0) return false;
    return values.every((node) => isRecord(node) && typeof node.class_type === 'string' && node.class_type.trim().length > 0 && isRecord(node.inputs));
  } catch {
    return false;
  }
}

function isValidUiWorkflowJson(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && Array.isArray(parsed.nodes) && Array.isArray(parsed.links);
  } catch {
    return false;
  }
}

interface DeferredPngChunk {
  compressionFlag: number;
  payload: Uint8Array;
}

async function decodeTextChunk(chunk: DeferredPngChunk, maxBytes: number, budget: { remaining: number }): Promise<string> {
  if (maxBytes <= 0 || budget.remaining <= 0) {
    throw new Error('PNG 元数据累计解压预算已耗尽。');
  }
  if (chunk.compressionFlag === 1) {
    return inflateBytesBounded(chunk.payload, maxBytes, budget);
  }
  budget.remaining -= chunk.payload.byteLength;
  if (chunk.payload.byteLength > maxBytes || budget.remaining < 0) {
    throw new Error('PNG 内的工作流元数据超出 1 MiB 单块或 2 MiB 累计预算上限。');
  }
  return utf8.decode(chunk.payload);
}

function readPngTextEntry(bytes: Uint8Array, chunkType: string, dataStart: number, dataEnd: number): { keyword: string; chunk: DeferredPngChunk } | null {
  if (chunkType === 'tEXt') {
    const sep = findNullByte(bytes, dataStart, dataEnd);
    if (sep <= dataStart) return null;
    return {
      keyword: latin1.decode(bytes.subarray(dataStart, sep)),
      chunk: { compressionFlag: 0, payload: bytes.subarray(sep + 1, dataEnd) },
    };
  }
  if (chunkType === 'iTXt') {
    const keyEnd = findNullByte(bytes, dataStart, dataEnd);
    if (keyEnd <= dataStart || keyEnd + 2 >= dataEnd) return null;
    const keyword = latin1.decode(bytes.subarray(dataStart, keyEnd));
    const compressionFlag = bytes[keyEnd + 1];
    const langEnd = findNullByte(bytes, keyEnd + 3, dataEnd);
    const transEnd = langEnd >= 0 ? findNullByte(bytes, langEnd + 1, dataEnd) : -1;
    if (transEnd < 0) return null;
    return {
      keyword,
      chunk: { compressionFlag, payload: bytes.subarray(transEnd + 1, dataEnd) },
    };
  }
  return null;
}

function pushBounded(list: DeferredPngChunk[], chunk: DeferredPngChunk): void {
  if (list.length >= MAX_CANDIDATES_PER_KEY) list.shift();
  list.push(chunk);
}

function scanPngWorkflowChunks(buffer: ArrayBuffer): { prompts: DeferredPngChunk[]; workflows: DeferredPngChunk[] } {
  if (buffer.byteLength > MAX_PNG_BYTES) {
    throw new Error('请选择不超过 32 MiB 的 PNG 图片。');
  }
  const bytes = new Uint8Array(buffer);
  if (!matchesSignature(bytes)) {
    throw new Error('所选文件不是有效的 PNG 图片。');
  }
  const view = new DataView(buffer);
  let offset = 8;
  let chunkCount = 0;
  const prompts: DeferredPngChunk[] = [];
  const workflows: DeferredPngChunk[] = [];

  while (offset + 8 <= bytes.length) {
    chunkCount++;
    if (chunkCount > MAX_PNG_CHUNKS) {
      throw new Error('PNG 元数据块数量超出安全上限。');
    }
    const length = view.getUint32(offset, false);
    const chunkType = latin1.decode(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;

    if (chunkType === 'tEXt' || chunkType === 'iTXt') {
      const entry = readPngTextEntry(bytes, chunkType, dataStart, dataEnd);
      if (entry?.keyword === 'prompt') pushBounded(prompts, entry.chunk);
      else if (entry?.keyword === 'workflow') pushBounded(workflows, entry.chunk);
    }

    if (chunkType === 'IEND') break;
    offset = dataEnd + 4;
  }
  return { prompts, workflows };
}

async function decodeCandidateList(
  chunks: readonly DeferredPngChunk[],
  budget: { remaining: number },
  validator: (raw: string) => boolean,
): Promise<{ json: string | null; lastError: Error | null }> {
  let lastError: Error | null = null;
  for (let i = chunks.length - 1; i >= 0; i--) {
    if (budget.remaining <= 0) {
      lastError = new Error('PNG 元数据累计解压预算已耗尽。');
      break;
    }
    const cap = Math.min(MAX_PROMPT_BYTES, budget.remaining);
    try {
      const text = await decodeTextChunk(chunks[i], cap, budget);
      if (validator(text)) {
        return { json: text, lastError: null };
      }
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  return { json: null, lastError };
}

export async function extractComfyFromPng(buffer: ArrayBuffer): Promise<ExtractedComfyPngSource> {
  const { prompts, workflows } = scanPngWorkflowChunks(buffer);
  const budget = { remaining: MAX_CUMULATIVE_DECODED_BYTES };

  const apiResult = await decodeCandidateList(prompts, budget, isValidApiPromptJson);
  if (apiResult.json) {
    return { kind: 'api', json: apiResult.json };
  }

  const uiResult = await decodeCandidateList(workflows, budget, isValidUiWorkflowJson);
  if (uiResult.json) {
    return { kind: 'ui', json: uiResult.json };
  }

  if (apiResult.lastError && prompts.length > 0 && workflows.length === 0) {
    throw apiResult.lastError;
  }
  throw new Error('该 PNG 图片中未找到有效的 ComfyUI 工作流（prompt / workflow）元数据。');
}

export async function extractComfyPromptFromPng(buffer: ArrayBuffer): Promise<ExtractedComfyPng> {
  const { prompts } = scanPngWorkflowChunks(buffer);
  const budget = { remaining: MAX_CUMULATIVE_DECODED_BYTES };
  const apiResult = await decodeCandidateList(prompts, budget, isValidApiPromptJson);
  if (apiResult.json) return { promptJson: apiResult.json };
  if (apiResult.lastError && prompts.length > 0) throw apiResult.lastError;
  throw new Error('该 PNG 图片中未找到有效的 ComfyUI API 工作流（prompt）元数据。');
}
