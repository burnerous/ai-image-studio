export function parseUtf8Json(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, ''));
}
