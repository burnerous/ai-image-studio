export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export type ThemeMode = 'light' | 'dark';

export interface HostAccentInput {
  theme: ThemeMode;
  backgroundPrimary?: string | null;
  backgroundInverse?: string | null;
  ringPrimary?: string | null;
  textInverse?: string | null;
  textPrimary?: string | null;
  resolveColor?: (value: string) => Rgba | null;
}

export interface ResolvedAccentPair {
  accent: string;
  inverse: string;
  source: 'background-inverse' | 'ring-primary';
}

const BACKDROPS: Record<ThemeMode, Rgba> = {
  // Match --fallback-bg in packages/ui/src/styles/studio.css
  dark: { r: 25, g: 25, b: 23, a: 1 },
  light: { r: 251, g: 250, b: 248, a: 1 },
};

const NAMED_COLORS: Record<string, Rgba> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  black: { r: 0, g: 0, b: 0, a: 1 },
};

const FALLBACK_WHITE: { raw: string; rgba: Rgba } = {
  raw: '#ffffff',
  rgba: { r: 255, g: 255, b: 255, a: 1 },
};
const FALLBACK_DARK: { raw: string; rgba: Rgba } = {
  raw: '#111111',
  rgba: { r: 17, g: 17, b: 17, a: 1 },
};
const FALLBACK_BLACK: { raw: string; rgba: Rgba } = {
  raw: '#000000',
  rgba: { r: 0, g: 0, b: 0, a: 1 },
};

const MIN_BG_CONTRAST = 3.0;
const MIN_TEXT_CONTRAST = 4.5;
const MIN_FILL_ALPHA = 0.5;
const MIN_TEXT_ALPHA = 0.85;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseAlpha(token: string): number | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith('%')) {
    const num = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(num)) return null;
    return clamp(num / 100, 0, 1);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  return clamp(num, 0, 1);
}

function parseRgbChannel(token: string): number | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith('%')) {
    const num = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(num)) return null;
    return clamp((num / 100) * 255, 0, 255);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  return clamp(num, 0, 255);
}

function parseUnitChannel(token: string): number | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith('%')) {
    const num = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(num)) return null;
    return clamp((num / 100) * 255, 0, 255);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  return clamp(num * 255, 0, 255);
}

function parseHex(value: string): Rgba | null {
  const hex = value.slice(1);
  if (!/^[0-9a-f]+$/i.test(hex)) return null;
  if (hex.length === 3 || hex.length === 4) {
    const r = Number.parseInt(hex[0] + hex[0], 16);
    const g = Number.parseInt(hex[1] + hex[1], 16);
    const b = Number.parseInt(hex[2] + hex[2], 16);
    const a = hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) / 255 : 1;
    return { r, g, b, a };
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }
  return null;
}

function parseRgbFunction(inner: string): Rgba | null {
  const slashIdx = inner.indexOf('/');
  let channelsPart = inner;
  let alpha = 1;
  if (slashIdx !== -1) {
    if (inner.indexOf('/', slashIdx + 1) !== -1) return null;
    channelsPart = inner.slice(0, slashIdx).trim();
    const parsedAlpha = parseAlpha(inner.slice(slashIdx + 1));
    if (parsedAlpha === null) return null;
    alpha = parsedAlpha;
  }

  let parts: string[];
  if (channelsPart.includes(',')) {
    if (slashIdx !== -1) return null;
    const rawParts = channelsPart.split(',');
    if (rawParts.length !== 3 && rawParts.length !== 4) return null;
    parts = rawParts.map((part) => part.trim());
    if (parts.some((part) => !part)) return null;
    if (parts.length === 4) {
      const parsedAlpha = parseAlpha(parts[3]);
      if (parsedAlpha === null) return null;
      alpha = parsedAlpha;
    }
  } else {
    parts = channelsPart.split(/\s+/).filter((part) => part.length > 0);
    if (parts.length !== 3) return null;
  }

  const r = parseRgbChannel(parts[0]);
  const g = parseRgbChannel(parts[1]);
  const b = parseRgbChannel(parts[2]);
  if (r === null || g === null || b === null) return null;
  return { r, g, b, a: alpha };
}

function parseColorSrgb(inner: string): Rgba | null {
  const slashIdx = inner.indexOf('/');
  let channelsPart = inner;
  let alpha = 1;
  if (slashIdx !== -1) {
    if (inner.indexOf('/', slashIdx + 1) !== -1) return null;
    channelsPart = inner.slice(0, slashIdx).trim();
    const parsedAlpha = parseAlpha(inner.slice(slashIdx + 1));
    if (parsedAlpha === null) return null;
    alpha = parsedAlpha;
  }
  const parts = channelsPart.split(/\s+/).filter((part) => part.length > 0);
  if (parts.length !== 4 || parts[0].toLowerCase() !== 'srgb') return null;
  const r = parseUnitChannel(parts[1]);
  const g = parseUnitChannel(parts[2]);
  const b = parseUnitChannel(parts[3]);
  if (r === null || g === null || b === null) return null;
  return { r, g, b, a: alpha };
}

export function parseCssColor(raw: string): Rgba | null {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (Object.hasOwn(NAMED_COLORS, value)) return { ...NAMED_COLORS[value] };
  if (value.startsWith('#')) return parseHex(value);
  const rgbMatch = /^rgba?\(([^()]+)\)$/.exec(value);
  if (rgbMatch) return parseRgbFunction(rgbMatch[1].trim());
  const colorMatch = /^color\(([^()]+)\)$/.exec(value);
  if (colorMatch) return parseColorSrgb(colorMatch[1].trim());
  return null;
}

export function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  const a = clamp(fg.a, 0, 1);
  const inv = 1 - a;
  return {
    r: fg.r * a + bg.r * inv,
    g: fg.g * a + bg.g * inv,
    b: fg.b * a + bg.b * inv,
    a: 1,
  };
}

function linearizeChannel(channel: number): number {
  const s = clamp(channel / 255, 0, 1);
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(color: Rgba): number {
  const r = linearizeChannel(color.r);
  const g = linearizeChannel(color.g);
  const b = linearizeChannel(color.b);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: Rgba, b: Rgba): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function quantizeOpaque(color: Rgba): Rgba {
  return {
    r: Math.round(clamp(color.r, 0, 255)),
    g: Math.round(clamp(color.g, 0, 255)),
    b: Math.round(clamp(color.b, 0, 255)),
    a: 1,
  };
}

function formatHex(color: Rgba): string {
  const opaque = quantizeOpaque(color);
  const byte = (n: number) => n.toString(16).padStart(2, '0');
  return `#${byte(opaque.r)}${byte(opaque.g)}${byte(opaque.b)}`;
}

function pickHighContrastText(
  effectiveFill: Rgba,
  textCandidates: Array<string | null | undefined>,
  resolve: (value: string) => Rgba | null,
): string {
  for (const raw of textCandidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const parsed = resolve(trimmed);
    if (!parsed || parsed.a < MIN_TEXT_ALPHA) continue;
    const effectiveText = quantizeOpaque(compositeOver(parsed, effectiveFill));
    if (contrastRatio(effectiveText, effectiveFill) >= MIN_TEXT_CONTRAST) {
      return formatHex(effectiveText);
    }
  }
  const whiteRatio = contrastRatio(FALLBACK_WHITE.rgba, effectiveFill);
  const darkRatio = contrastRatio(FALLBACK_DARK.rgba, effectiveFill);
  const preferred = whiteRatio >= darkRatio ? FALLBACK_WHITE : FALLBACK_DARK;
  if (Math.max(whiteRatio, darkRatio) >= MIN_TEXT_CONTRAST) {
    return preferred.raw;
  }
  return whiteRatio >= contrastRatio(FALLBACK_BLACK.rgba, effectiveFill)
    ? FALLBACK_WHITE.raw
    : FALLBACK_BLACK.raw;
}

export function resolveHostAccentPair(input: HostAccentInput): ResolvedAccentPair | null {
  const resolve = input.resolveColor ?? parseCssColor;
  const backdrop = BACKDROPS[input.theme];
  const bgRaw = input.backgroundPrimary?.trim();
  const bgParsed = bgRaw ? resolve(bgRaw) : null;
  const effectiveBg = bgParsed ? compositeOver(bgParsed, backdrop) : backdrop;

  const candidates: Array<{ source: ResolvedAccentPair['source']; raw: string | null | undefined }> = [
    { source: 'background-inverse', raw: input.backgroundInverse },
    { source: 'ring-primary', raw: input.ringPrimary },
  ];

  for (const candidate of candidates) {
    const trimmed = candidate.raw?.trim();
    if (!trimmed) continue;
    const parsed = resolve(trimmed);
    if (!parsed || parsed.a < MIN_FILL_ALPHA) continue;
    const effectiveFill = quantizeOpaque(compositeOver(parsed, effectiveBg));
    if (contrastRatio(effectiveFill, effectiveBg) < MIN_BG_CONTRAST) continue;
    const inverse = pickHighContrastText(
      effectiveFill,
      [input.textInverse, input.backgroundPrimary, input.textPrimary],
      resolve,
    );
    return { accent: formatHex(effectiveFill), inverse, source: candidate.source };
  }

  return null;
}

function rasterizeCanvasColor(value: string): Rgba | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#010203';
  ctx.fillStyle = value;
  const first = ctx.fillStyle;
  ctx.fillStyle = '#fefdfc';
  ctx.fillStyle = value;
  const second = ctx.fillStyle;
  if (first !== second) return null;
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  return { r, g, b, a: a / 255 };
}

export function resolveBrowserCssColor(raw: string, root: HTMLElement): Rgba | null {
  const trimmed = raw.trim();
  if (!trimmed || /\bcurrentcolor\b/i.test(trimmed)) return null;
  const fast = parseCssColor(trimmed);
  if (fast) return fast;
  if (typeof document === 'undefined') return null;
  let probe: HTMLSpanElement | null = null;
  try {
    probe = document.createElement('span');
    probe.style.display = 'none';
    const mount = root.isConnected ? root : document.body ?? root;
    mount.appendChild(probe);

    // borderTopColor is non-inherited and defaults to currentColor.
    // Testing against two distinct color sentinels rejects invalid syntax,
    // unresolved var(--missing) references, and context-dependent currentColor.
    probe.style.color = 'rgb(1, 2, 3)';
    probe.style.borderTopColor = '';
    probe.style.borderTopColor = trimmed;
    const first = getComputedStyle(probe).borderTopColor;

    probe.style.color = 'rgb(254, 253, 252)';
    probe.style.borderTopColor = '';
    probe.style.borderTopColor = trimmed;
    const second = getComputedStyle(probe).borderTopColor;

    probe.remove();
    probe = null;
    if (!first || first !== second) return null;
    return parseCssColor(first) ?? rasterizeCanvasColor(first);
  } catch {
    probe?.remove();
    return null;
  }
}

export interface StyleTarget {
  style: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'>;
  getAttribute(name: string): string | null;
}

function isHtmlElement(target: StyleTarget): target is HTMLElement {
  return typeof HTMLElement !== 'undefined' && target instanceof HTMLElement;
}

function inferThemeMode(
  root: StyleTarget,
  explicitTheme?: ThemeMode,
  prefersDark?: boolean,
): ThemeMode {
  if (explicitTheme === 'dark' || explicitTheme === 'light') return explicitTheme;
  const attr = root.getAttribute('data-theme');
  if (attr === 'dark' || attr === 'light') return attr;
  const systemDark = prefersDark
    ?? (typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches));
  return systemDark ? 'dark' : 'light';
}

function readToken(
  root: StyleTarget,
  key: string,
  variables?: Record<string, string | undefined>,
): string | undefined {
  if (variables !== undefined) {
    return variables[key];
  }
  if (typeof getComputedStyle === 'function' && typeof Element !== 'undefined' && root instanceof Element) {
    const value = getComputedStyle(root).getPropertyValue(key).trim();
    return value || undefined;
  }
  return undefined;
}

export function syncHostAccentContrast(
  root: StyleTarget,
  options?: {
    theme?: ThemeMode;
    variables?: Record<string, string | undefined>;
    resolveColor?: (value: string) => Rgba | null;
    prefersDark?: boolean;
  },
): ResolvedAccentPair | null {
  root.style.removeProperty('--accent');
  root.style.removeProperty('--inverse');

  const theme = inferThemeMode(root, options?.theme, options?.prefersDark);
  const variables = options?.variables;
  const resolveColor = options?.resolveColor
    ?? (isHtmlElement(root) ? (value: string) => resolveBrowserCssColor(value, root) : parseCssColor);

  const pair = resolveHostAccentPair({
    theme,
    backgroundPrimary: readToken(root, '--color-background-primary', variables),
    backgroundInverse: readToken(root, '--color-background-inverse', variables),
    ringPrimary: readToken(root, '--color-ring-primary', variables),
    textInverse: readToken(root, '--color-text-inverse', variables),
    textPrimary: readToken(root, '--color-text-primary', variables),
    resolveColor,
  });

  if (pair) {
    root.style.setProperty('--accent', pair.accent);
    root.style.setProperty('--inverse', pair.inverse);
  }
  return pair;
}
