export interface JsonParseContext {
  source?: string;
}

export type JsonReviver = (this: unknown, key: string, value: unknown, context?: JsonParseContext) => unknown;

export function parseUtf8Json(text: string, reviver?: JsonReviver): unknown {
  const stripped = text.replace(/^\uFEFF/, '');
  return reviver
    ? JSON.parse(stripped, reviver as (this: unknown, key: string, value: unknown) => unknown)
    : JSON.parse(stripped);
}
