import { mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { StudioError } from '../errors.js';
import { parseUtf8Json } from '../json.js';
import { acquireLock, hasFileError, writeAtomic } from '../registry.js';
import { idSchema } from '../schema.js';

const MAX_NODES_PER_LAYOUT = 500;
const MAX_LAYOUT_BYTES = 256 * 1024;

export const nodePositionSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
});

export const viewportSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  zoom: z.number().finite().min(0.1).max(4),
});

export const canvasGroupColorSchema = z.enum(['slate', 'blue', 'emerald', 'amber', 'violet', 'rose']);

export const canvasGroupSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(80),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().min(120).max(8000),
  height: z.number().finite().min(80).max(8000),
  color: canvasGroupColorSchema.default('slate'),
});

export const workflowLayoutInputSchema = z.object({
  viewport: viewportSchema.optional(),
  nodes: z.record(z.string().min(1).max(128), nodePositionSchema),
  groups: z.array(canvasGroupSchema).max(64).optional(),
});

export const workflowLayoutSchema = workflowLayoutInputSchema.extend({
  updated_at: z.string().min(1).max(64),
});

const layoutsDocumentSchema = z.object({
  schema_version: z.literal(1),
  layouts: z.record(idSchema, workflowLayoutSchema),
});

export type CanvasGroupColor = z.output<typeof canvasGroupColorSchema>;
export type CanvasGroup = z.output<typeof canvasGroupSchema>;
export type NodePosition = z.output<typeof nodePositionSchema>;
export type CanvasViewport = z.output<typeof viewportSchema>;
export type WorkflowLayout = z.output<typeof workflowLayoutSchema>;
export type WorkflowLayoutInput = z.output<typeof workflowLayoutInputSchema>;
type LayoutsDocument = z.output<typeof layoutsDocumentSchema>;

function emptyLayoutsDocument(): LayoutsDocument {
  return { schema_version: 1, layouts: {} };
}

export class WorkflowLayoutStore {
  readonly dataDir: string;
  private readonly filePath: string;
  private readonly lockPath: string;
  private readonly serialize?: <T>(operation: () => Promise<T>) => Promise<T>;

  constructor(dataDir: string, serialize?: <T>(operation: () => Promise<T>) => Promise<T>) {
    this.dataDir = resolve(dataDir);
    this.filePath = join(this.dataDir, 'workflow_layouts.json');
    this.lockPath = join(this.dataDir, '.layouts.lock');
    this.serialize = serialize;
  }

  private async serial<T>(operation: () => Promise<T>): Promise<T> {
    if (this.serialize) return this.serialize(operation);
    await mkdir(this.dataDir, { recursive: true });
    const lock = await acquireLock(this.lockPath);
    try {
      await lock.writeFile(`${process.pid}\n`, 'utf8');
      return await operation();
    } finally {
      try {
        await lock.close();
      } finally {
        await rm(this.lockPath, { force: true });
      }
    }
  }

  private async readDocument(): Promise<LayoutsDocument> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (hasFileError(error, 'ENOENT')) return emptyLayoutsDocument();
      throw error;
    }
    try {
      return layoutsDocumentSchema.parse(parseUtf8Json(text));
    } catch (error) {
      throw new StudioError(
        'invalid_layouts_file',
        `工作流布局文件损坏：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private writeDocument(doc: LayoutsDocument): Promise<void> {
    return writeAtomic(this.filePath, `${JSON.stringify(doc, null, 2)}\n`);
  }

  get(workflowId: string): Promise<WorkflowLayout | null> {
    const id = idSchema.parse(workflowId);
    return this.serial(async () => {
      const doc = await this.readDocument();
      return Object.hasOwn(doc.layouts, id) ? doc.layouts[id] : null;
    });
  }

  async saveUnlocked(workflowId: string, input: WorkflowLayoutInput): Promise<WorkflowLayout> {
    const id = idSchema.parse(workflowId);
    const parsed = workflowLayoutInputSchema.parse(input);
    const nodeCount = Object.keys(parsed.nodes).length;
    if (nodeCount > MAX_NODES_PER_LAYOUT) {
      throw new StudioError('layout_too_large', `单个工作流最多保存 ${MAX_NODES_PER_LAYOUT} 个节点坐标。`);
    }
    const entry: WorkflowLayout = {
      ...(parsed.viewport ? { viewport: parsed.viewport } : {}),
      nodes: parsed.nodes,
      ...(parsed.groups && parsed.groups.length > 0 ? { groups: parsed.groups } : {}),
      updated_at: new Date().toISOString(),
    };
    if (Buffer.byteLength(JSON.stringify(entry), 'utf8') >= MAX_LAYOUT_BYTES) {
      throw new StudioError('layout_too_large', '工作流布局数据超出 256 KiB 上限。');
    }
    await mkdir(this.dataDir, { recursive: true });
    const doc = await this.readDocument();
    doc.layouts[id] = entry;
    await this.writeDocument(doc);
    return entry;
  }

  async save(workflowId: string, input: WorkflowLayoutInput): Promise<WorkflowLayout> {
    idSchema.parse(workflowId);
    const parsed = workflowLayoutInputSchema.parse(input);
    const nodeCount = Object.keys(parsed.nodes).length;
    if (nodeCount > MAX_NODES_PER_LAYOUT) {
      throw new StudioError('layout_too_large', `单个工作流最多保存 ${MAX_NODES_PER_LAYOUT} 个节点坐标。`);
    }
    return this.serial(() => this.saveUnlocked(workflowId, parsed));
  }

  async deleteUnlocked(workflowId: string): Promise<boolean> {
    const id = idSchema.parse(workflowId);
    const doc = await this.readDocument();
    if (!Object.hasOwn(doc.layouts, id)) return false;
    delete doc.layouts[id];
    await this.writeDocument(doc);
    return true;
  }

  delete(workflowId: string): Promise<boolean> {
    const id = idSchema.parse(workflowId);
    return this.serial(() => this.deleteUnlocked(id));
  }
}
