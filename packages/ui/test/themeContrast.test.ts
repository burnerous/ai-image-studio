import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compositeOver,
  contrastRatio,
  parseCssColor,
  resolveBrowserCssColor,
  resolveHostAccentPair,
  syncHostAccentContrast,
  type StyleTarget,
} from '../src/lib/themeContrast';
import { clearHostThemeStyles, syncHostThemeStyles } from '../src/lib/host';

function createMockRoot(theme?: 'light' | 'dark') {
  const values = new Map<string, string>();
  const setProperty = vi.fn((key: string, value: string) => {
    values.set(key, value);
  });
  const removeProperty = vi.fn((key: string) => {
    values.delete(key);
    return '';
  });
  const root: StyleTarget = {
    style: { setProperty, removeProperty },
    getAttribute: (name: string) => (name === 'data-theme' ? (theme ?? null) : null),
  };
  return { root, values, setProperty, removeProperty };
}

describe('parseCssColor', () => {
  it('parses keywords and 3/4/6/8-digit hex colors', () => {
    expect(parseCssColor('transparent')).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(parseCssColor('WHITE')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseCssColor('black')).toEqual({ r: 0, g: 0, b: 0, a: 1 });
    expect(parseCssColor('#0f8')).toEqual({ r: 0, g: 255, b: 136, a: 1 });
    expect(parseCssColor('#0f88')).toEqual({ r: 0, g: 255, b: 136, a: 0x88 / 255 });
    expect(parseCssColor('#315748')).toEqual({ r: 0x31, g: 0x57, b: 0x48, a: 1 });
    expect(parseCssColor('#315748cc')).toEqual({ r: 0x31, g: 0x57, b: 0x48, a: 0xcc / 255 });
  });

  it('parses legacy and modern rgb()/rgba() and color(srgb ...)', () => {
    expect(parseCssColor('rgb(17, 24, 39)')).toEqual({ r: 17, g: 24, b: 39, a: 1 });
    expect(parseCssColor('rgba(255, 255, 255, 0.5)')).toEqual({ r: 255, g: 255, b: 255, a: 0.5 });
    expect(parseCssColor('rgb(255 128 0 / 50%)')).toEqual({ r: 255, g: 128, b: 0, a: 0.5 });
    expect(parseCssColor('rgb(100% 50% 0% / .8)')).toEqual({ r: 255, g: 127.5, b: 0, a: 0.8 });
    expect(parseCssColor('color(srgb 1 0.5 0 / 50%)')).toEqual({ r: 255, g: 127.5, b: 0, a: 0.5 });
  });

  it('returns null for invalid color values', () => {
    expect(parseCssColor('')).toBeNull();
    expect(parseCssColor('#12345')).toBeNull();
    expect(parseCssColor('rgb(255, 0)')).toBeNull();
    expect(parseCssColor('rgb(0,,0,0)')).toBeNull();
    expect(parseCssColor('rgb(1, 2, )')).toBeNull();
    expect(parseCssColor('rgb(255 0 0 / nope)')).toBeNull();
    expect(parseCssColor('currentColor')).toBeNull();
    expect(parseCssColor('oklch(0.7 0.15 200)')).toBeNull();
    expect(parseCssColor('color(display-p3 1 0 0)')).toBeNull();
  });
});

describe('resolveHostAccentPair', () => {
  it('accepts accessible light host inverse tokens', () => {
    const pair = resolveHostAccentPair({
      theme: 'light',
      backgroundPrimary: '#ffffff',
      backgroundInverse: '#1f2937',
      textInverse: '#ffffff',
    });
    expect(pair).toEqual({ accent: '#1f2937', inverse: '#ffffff', source: 'background-inverse' });
  });

  it('fixes dark host inverse text contrast regression (PR #1)', () => {
    const pair = resolveHostAccentPair({
      theme: 'dark',
      backgroundPrimary: '#191917',
      backgroundInverse: '#f0ede5',
      textInverse: '#ffffff',
    });
    expect(pair).toEqual({ accent: '#f0ede5', inverse: '#191917', source: 'background-inverse' });
    expect(contrastRatio(parseCssColor(pair!.inverse)!, parseCssColor(pair!.accent)!)).toBeGreaterThanOrEqual(4.5);
  });

  it('falls back to ring-primary when background-inverse is near-white on light host (PR #3)', () => {
    const pair = resolveHostAccentPair({
      theme: 'light',
      backgroundPrimary: '#ffffff',
      backgroundInverse: '#fafafa',
      ringPrimary: '#7c3aed',
      textInverse: '#ffffff',
    });
    expect(pair).toEqual({ accent: '#7c3aed', inverse: '#ffffff', source: 'ring-primary' });
  });

  it('returns null when both background-inverse and ring-primary fail contrast (PR #3 fallback)', () => {
    expect(resolveHostAccentPair({
      theme: 'light',
      backgroundPrimary: '#ffffff',
      backgroundInverse: '#fafafa',
      ringPrimary: '#fde047',
    })).toBeNull();

    expect(resolveHostAccentPair({
      theme: 'light',
      backgroundPrimary: '#ffffff',
      backgroundInverse: '#ffffff',
    })).toBeNull();
  });

  it('handles transparent background-primary safely', () => {
    const valid = resolveHostAccentPair({
      theme: 'light',
      backgroundPrimary: 'transparent',
      backgroundInverse: '#111827',
    });
    expect(valid).toEqual({ accent: '#111827', inverse: '#ffffff', source: 'background-inverse' });

    const transparentRgba = resolveHostAccentPair({
      theme: 'light',
      backgroundPrimary: 'rgba(0, 0, 0, 0)',
      backgroundInverse: '#ffffff',
    });
    expect(transparentRgba).toBeNull();
  });

  it('isolates the 0.5 fill-alpha threshold even when contrast passes 3:1', () => {
    const bg = parseCssColor('#000000')!;
    const fill = parseCssColor('rgba(255, 255, 255, 0.49)')!;
    expect(contrastRatio(compositeOver(fill, bg), bg)).toBeGreaterThan(5);
    expect(resolveHostAccentPair({
      theme: 'dark',
      backgroundPrimary: '#000000',
      backgroundInverse: 'rgba(255, 255, 255, 0.49)',
    })).toBeNull();
  });

  it('isolates the 0.85 text-alpha threshold even when contrast passes 4.5:1', () => {
    const pair = resolveHostAccentPair({
      theme: 'light',
      backgroundPrimary: '#fbfaf8',
      backgroundInverse: '#000000',
      textInverse: 'rgba(255, 255, 255, 0.8)',
    });
    expect(pair).toEqual({ accent: '#000000', inverse: '#fbfaf8', source: 'background-inverse' });
  });

  it('materializes translucent fills as opaque hex so surface changes cannot break contrast', () => {
    const pair = resolveHostAccentPair({
      theme: 'light',
      backgroundPrimary: '#ffffff',
      backgroundInverse: 'rgb(0 0 0 / 50%)',
      textInverse: '#000000',
    });
    expect(pair).toEqual({ accent: '#808080', inverse: '#000000', source: 'background-inverse' });
  });
});

describe('resolveBrowserCssColor', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects missing var(), currentColor, and malformed syntax using borderTopColor sentinels', () => {
    const createProbe = () => {
      const style: Record<string, string> = { display: '', color: '', borderTopColor: '' };
      return { style, remove: vi.fn() };
    };
    const root = { isConnected: true, appendChild: vi.fn() } as unknown as HTMLElement;
    vi.stubGlobal('document', { createElement: createProbe, body: root });
    vi.stubGlobal('getComputedStyle', (el: { style: Record<string, string> }) => ({
      get borderTopColor() {
        const value = el.style.borderTopColor;
        if (value === 'var(--brand-accent)') return 'rgb(124, 58, 237)';
        if (value === 'var(--missing-token)' || value === 'rgb(0,,0,0)' || value === '') {
          return el.style.color;
        }
        return value;
      },
    }));

    expect(resolveBrowserCssColor('var(--missing-token)', root)).toBeNull();
    expect(resolveBrowserCssColor('currentColor', root)).toBeNull();
    expect(resolveBrowserCssColor('rgb(0,,0,0)', root)).toBeNull();
    expect(resolveBrowserCssColor('var(--brand-accent)', root)).toEqual({ r: 124, g: 58, b: 237, a: 1 });
  });
});

describe('syncHostThemeStyles and clearHostThemeStyles', () => {
  it('cleans up stale host variables when styles becomes empty and on dispose', () => {
    const { root, values } = createMockRoot('light');
    const appliedVars = new Set<string>();
    const applyVars = (vars: Record<string, string | undefined>) => {
      for (const [key, value] of Object.entries(vars)) {
        if (value !== undefined) root.style.setProperty(key, value);
      }
    };
    const applyTheme = vi.fn();

    const hostStyles = (variables: Record<string, string | undefined>) => ({ variables }) as Parameters<typeof syncHostThemeStyles>[1] extends infer C
      ? C extends { styles?: infer S } ? S : never
      : never;

    const first = syncHostThemeStyles(
      root,
      {
        theme: 'light',
        styles: hostStyles({
          '--color-background-primary': '#ffffff',
          '--color-background-inverse': '#111827',
          '--color-text-inverse': '#ffffff',
        }),
      },
      appliedVars,
      applyVars,
      applyTheme,
    );
    expect(first).toEqual({ accent: '#111827', inverse: '#ffffff', source: 'background-inverse' });
    expect(values.get('--color-background-inverse')).toBe('#111827');
    expect(values.get('--accent')).toBe('#111827');
    expect(values.get('--inverse')).toBe('#ffffff');

    const cleared = syncHostThemeStyles(root, { theme: 'light', styles: {} }, appliedVars, applyVars, applyTheme);
    expect(cleared).toBeNull();
    expect(values.has('--color-background-primary')).toBe(false);
    expect(values.has('--color-background-inverse')).toBe(false);
    expect(values.has('--color-text-inverse')).toBe(false);
    expect(values.has('--accent')).toBe(false);
    expect(values.has('--inverse')).toBe(false);

    syncHostThemeStyles(
      root,
      {
        theme: 'dark',
        styles: hostStyles({
          '--color-background-primary': '#191917',
          '--color-background-inverse': '#f0ede5',
        }),
      },
      appliedVars,
      applyVars,
      applyTheme,
    );
    expect(values.get('--accent')).toBe('#f0ede5');
    clearHostThemeStyles(root, appliedVars);
    expect(values.size).toBe(0);
    expect(appliedVars.size).toBe(0);
  });
});

describe('syncHostAccentContrast', () => {
  it('writes overrides for accessible host theme and clears them when switching to a broken theme', () => {
    const { root, values, setProperty, removeProperty } = createMockRoot('light');

    const first = syncHostAccentContrast(root, {
      theme: 'light',
      variables: {
        '--color-background-primary': '#ffffff',
        '--color-background-inverse': '#111827',
        '--color-text-inverse': '#ffffff',
      },
    });
    expect(first).toEqual({ accent: '#111827', inverse: '#ffffff', source: 'background-inverse' });
    expect(values.get('--accent')).toBe('#111827');
    expect(values.get('--inverse')).toBe('#ffffff');

    setProperty.mockClear();
    removeProperty.mockClear();

    const second = syncHostAccentContrast(root, {
      theme: 'light',
      variables: {
        '--color-background-primary': '#ffffff',
        '--color-background-inverse': '#fefefe',
      },
    });
    expect(second).toBeNull();
    expect(removeProperty).toHaveBeenCalledWith('--accent');
    expect(removeProperty).toHaveBeenCalledWith('--inverse');
    expect(setProperty).not.toHaveBeenCalled();
    expect(values.has('--accent')).toBe(false);
    expect(values.has('--inverse')).toBe(false);
  });
});
