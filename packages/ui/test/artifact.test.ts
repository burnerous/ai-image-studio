import { readFile, readdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { APP_RESOURCE_URI, createStudioServer } from '../../server/src/server.js';
import { temporaryDirectory } from '../../server/test/fixtures.js';

const appDirectory = fileURLToPath(new URL('../dist/', import.meta.url));
const appHtmlPath = fileURLToPath(new URL('../dist/app.html', import.meta.url));
const mimeType = 'text/html;profile=mcp-app';

describe('built Studio HTML', () => {
  const temp = temporaryDirectory();

  it('contains a single self-contained HTML file under 10 MiB with no external resources or browser storage', async () => {
    expect(await readdir(appDirectory)).toEqual(['app.html']);
    const file = await stat(appHtmlPath);
    const html = await readFile(appHtmlPath, 'utf8');
    expect(file.size).toBeGreaterThan(0);
    expect(file.size).toBeLessThan(10 * 1024 * 1024);
    expect(html).toMatch(/<!doctype html>/i);
    expect(html).toMatch(/<script\b[^>]*type="module"/i);
    expect(html).toMatch(/<style(?:\s[^>]*)?>/i);
    expect(html).not.toMatch(/<script\b[^>]*\bsrc\s*=|<link\b[^>]*\bhref\s*=/i);
    expect(html).not.toMatch(/https?:\/\/|@import\b|@font-face\b/i);
    const cssUrls = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].flatMap(([, css]) =>
      [...css.matchAll(/\burl\(\s*([^)]*)\)/gi)].map(([, url]) => url.trim().replace(/^["']|["']$/g, '')));
    expect(cssUrls.filter((url) => !/^(?:data:|#)/i.test(url))).toEqual([]);
    expect(html).not.toMatch(/\b(?:localStorage|sessionStorage|IndexedDB|document\s*\.\s*cookie)\b/i);
  });

  it('uses safe Studio fallback accent/inverse defaults before host contrast checks', async () => {
    const html = await readFile(appHtmlPath, 'utf8');
    const css = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(([, block]) => block).join('\n');
    expect(css).not.toContain('--color-text-inverse');
    expect(css).not.toContain('--color-background-inverse');
    const styles = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const accent = [...styles.matchAll(/[{;]\s*--accent\s*:\s*([^;}]*)/g)];
    const inverse = [...styles.matchAll(/[{;]\s*--inverse\s*:\s*([^;}]*)/g)];
    expect(accent.map(([, value]) => value.replace(/\s+/g, ''))).toEqual(['var(--fallback-accent)']);
    expect(inverse.map(([, value]) => value.replace(/\s+/g, ''))).toEqual(['var(--fallback-inverse)']);

    const rules = [...styles.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    for (const selector of ['.concept-num', '.button.primary']) {
      const declarations = rules
        .filter(([, selectors]) => selectors.split(',').some((part) => part.trim() === selector))
        .flatMap(([, , body]) => body.replace(/\s+/g, '').split(';'));
      const backgrounds = declarations.filter((decl) => /^background:/i.test(decl));
      const colors = declarations.filter((decl) => /^color:/i.test(decl));
      expect(backgrounds.length, selector).toBeGreaterThan(0);
      expect(colors.length, selector).toBeGreaterThan(0);
      for (const background of backgrounds) expect(background, selector).toBe('background:var(--accent)');
      for (const color of colors) expect(color, selector).toBe('color:var(--inverse)');
    }

    const primaryHoverBackgrounds = rules
      .filter(([, selectors]) => selectors.split(',').some((part) => part.trim() === '.button.primary:hover:enabled'))
      .flatMap(([, , body]) => body.replace(/\s+/g, '').split(';'))
      .filter((decl) => /^background:/i.test(decl));
    expect(primaryHoverBackgrounds.length).toBeGreaterThan(0);
    for (const bg of primaryHoverBackgrounds) expect(bg, '.button.primary:hover:enabled').toBe('background:var(--accent)');

    const colabBadgeColors = rules
      .filter(([, selectors]) => selectors.split(',').some((part) => part.trim() === '.colab-badge'))
      .flatMap(([, , body]) => body.replace(/\s+/g, '').split(';'))
      .filter((decl) => /^color:/i.test(decl));
    expect(colabBadgeColors.length).toBeGreaterThan(0);
    for (const color of colabBadgeColors) expect(color, '.colab-badge').not.toBe('color:var(--accent)');
  });

  it('serves the identical built file through MCP with the MCP App resource MIME', async () => {
    const server = await createStudioServer({ dataDir: temp(), appHtmlPath });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'studio-ui-artifact-test', version: '1.0.0' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const resources = await client.listResources();
      expect(resources.resources).toContainEqual(expect.objectContaining({ uri: APP_RESOURCE_URI, mimeType }));
      const { contents } = await client.readResource({ uri: APP_RESOURCE_URI });
      expect(contents).toEqual([expect.objectContaining({
        uri: APP_RESOURCE_URI, mimeType, text: await readFile(appHtmlPath, 'utf8'),
      })]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('emits an ID input pattern that compiles with the browser v flag', async () => {
    const html = await readFile(appHtmlPath, 'utf8');
    const literal = html.match(/pattern:\s*(['"\x60])(\[A-Za-z0-9\]\[A-Za-z0-9_.\\+-\]\*)\1/);
    expect(literal, 'bundled ID pattern').not.toBeNull();
    const pattern = literal![2].replaceAll('\\\\', '\\');
    const validation = new RegExp('^(?:' + pattern + ')$', 'v');
    expect(validation.test('style-1.valid_id')).toBe(true);
    expect(validation.test('style/invalid')).toBe(false);
  });
});
