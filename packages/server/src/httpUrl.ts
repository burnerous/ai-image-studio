export function isProxyUrl(value: string): boolean {
  return /^https?:\/\/[^/?#@\\]+\/?$/i.test(value) && !/:\/?$/.test(value) && !!parseHttpUrl(value);
}

export function parseHttpUrl(value: string | undefined): URL | undefined {
  if (!value || !/^https?:\/\/[^/]/i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.username === '' && url.password === '' ? url : undefined;
  } catch {
    return undefined;
  }
}
