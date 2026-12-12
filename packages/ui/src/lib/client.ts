import type { App } from '@modelcontextprotocol/ext-apps';
import type { StudioTools } from './contracts';

export function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function errorText(error: unknown): string {
  if (typeof error === 'string') return error;
  const details = objectOf(error);
  return typeof details?.message === 'string' ? details.message : '操作失败，请重试。';
}

export class StudioToolError extends Error {
  constructor(message: string, readonly code?: string | number) {
    super(message);
    this.name = 'StudioToolError';
  }
}

type Result = Awaited<ReturnType<App['callServerTool']>>;

export function readToolResult<T>(result: Result): T {
  const structured = objectOf(result.structuredContent);
  if (result.isError || structured?.ok === false || !structured) {
    const error = structured?.error;
    const details = objectOf(error);
    const text = result.content.flatMap((item) => item.type === 'text' ? [item.text] : []).join('\n');
    const code = details?.code;
    throw new StudioToolError(
      error === undefined ? (text || '工具没有返回结构化数据。') : errorText(error),
      typeof code === 'string' || typeof code === 'number' ? code : undefined,
    );
  }
  return structured as T;
}

export function createStudioClient(app: Pick<App, 'callServerTool'>) {
  return async <Name extends keyof StudioTools>(
    name: Name,
    args: StudioTools[Name][0],
    options?: Parameters<App['callServerTool']>[1],
  ): Promise<StudioTools[Name][1]> => {
    const result = await app.callServerTool({ name, arguments: args }, options);
    return readToolResult<StudioTools[Name][1]>(result);
  };
}

export type StudioClient = ReturnType<typeof createStudioClient>;

export const listPresetPacks = (call: StudioClient, signal: AbortSignal) => call('studio_list_preset_packs', {}, { signal });
export const installPresetPack = (call: StudioClient, packId: string) => call('studio_install_preset_pack', { packId });
