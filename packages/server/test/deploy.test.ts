import { execFile } from 'node:child_process';
import { access, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { temporaryDirectory } from './fixtures.js';

const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const deployScript = join(workspace, 'scripts', 'deploy-global.mjs');
const setupScript = join(workspace, 'scripts', 'setup.mjs');
const uri = 'ui://ai-image-studio/app.html';
const temp = temporaryDirectory();
const run = promisify(execFile);

async function isolatedTarget() {
  const offset = relative(await realpath(workspace), await realpath(temp()));
  expect(isAbsolute(offset) || offset.startsWith(`..${sep}`)).toBe(true);
  return join(temp(), '已部署的 Studio');
}

function deploy(target: string) {
  return run(process.execPath, [deployScript, `--target=${target}`], { cwd: tmpdir(), timeout: 15_000 });
}

it('validates supported Node releases, and reports the detected version before rejecting an unsupported release', async () => {
  const target = await isolatedTarget();
  function runWithVersion(version: string, script: string) {
    const shim = 'data:text/javascript,' + encodeURIComponent(
      `Object.defineProperty(process, 'version', { value: ${JSON.stringify(version)} });`,
    );
    return run(process.execPath, ['--import', shim, script, `--target=${target}`, '--invalid-test-flag']);
  }
  for (const script of [setupScript, deployScript]) {
    for (const version of ['v22.15.0', 'v22.99.0', 'v24.0.0', 'v26.0.0', 'v27.1.2+build.1']) {
      await expect(runWithVersion(version, script)).rejects.toMatchObject({
        code: 1, stderr: expect.stringContaining('Invalid argument: --invalid-test-flag'),
      });
    }
    for (const version of ['v22.14.1', 'v23.9.0', 'v25.0.0', 'v26.0.0-rc.1', 'v26.0']) {
      await expect(runWithVersion(version, script)).rejects.toMatchObject({
        code: 1, stderr: expect.stringContaining(`Node.js ^22.15.0 || ^24.0.0 || >=26.0.0 is required (detected ${version}). Install Node.js`),
      });
    }
  }
  await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('deploys via setup and runs the relocated MCP bundle with its own app, covers and native sharp', async () => {
  const target = await isolatedTarget();
  const { stdout } = await run(process.execPath, [setupScript, `--target=${target}`, '--skip-build'], { cwd: tmpdir(), timeout: 15_000 });
  console.info(stdout.trim());
  expect(stdout).toContain(`Detected Node.js ${process.version}`);
  expect(stdout).toContain('reload or restart Antigravity');

  const app = join(target, 'dist', 'ui', 'app.html');
  const server = join(target, 'dist', 'server', 'index.js');
  for (const file of ['assets/logo.svg', 'skills/ai-image-studio/SKILL.md',
    'workers/colab_krea2_worker.py', 'workers/k2_prompt_cli.py', 'workers/presets.json',
    'workflows/generic_t2i_api.json', 'workflows/krea2_standard_api.json', 'notebooks/Krea2-Boot.ipynb',
    'node_modules/sharp/package.json', 'plugin.json', 'mcp_config.json', 'package.json',
    'dist/server/index.js', 'dist/ui/app.html']) {
    expect((await stat(join(target, file))).isFile(), file).toBe(true);
  }
  const manifest = JSON.parse(await readFile(join(target, 'plugin.json'), 'utf8'));
  expect(Object.keys(manifest).sort()).toEqual(
    ['name', 'displayName', 'version', 'description', 'logo', 'suggestedPrompts'].sort(),
  );
  expect(manifest).toMatchObject({ name: 'ai-image-studio', logo: 'assets/logo.svg' });
  expect(JSON.parse(await readFile(join(target, 'mcp_config.json'), 'utf8'))).toEqual({
    mcpServers: { studio: { command: 'node', args: ['${PLUGIN_ROOT}/dist/server/index.js', '--data-dir=${PLUGIN_DATA}'] } },
  });
  expect(JSON.parse(await readFile(join(target, 'package.json'), 'utf8'))).toEqual({
    name: 'ai-image-studio-plugin', private: true, type: 'module',
  });
  expect(await realpath(join(target, 'node_modules', 'sharp'))).toBe(join(await realpath(target), 'node_modules', 'sharp'));

  const data = join(temp(), '独立数据');
  const gallery = join(data, '画廊');
  const image = join(gallery, '缩略图 样例.png');
  await mkdir(gallery, { recursive: true });
  await sharp({ create: { width: 480, height: 240, channels: 3, background: '#334488' } }).png().toFile(image);

  const client = new Client({ name: 'relocated-deploy-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server, `--data-dir=${data}`],
    cwd: tmpdir(),
    env: { NODE_PATH: '', NODE_OPTIONS: '', AI_STUDIO_APP_HTML: '' },
  });
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(result.structuredContent).toBeDefined();
    return result.structuredContent;
  }

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual([
      'open_studio', 'get_studio_config', 'update_remote_inventory', 'studio_bootstrap',
      'studio_list_characters', 'studio_get_thumbnail', 'studio_save_style', 'studio_delete_style',
      'studio_save_workflow', 'studio_delete_workflow', 'studio_get_workflow', 'studio_save_engine',
      'studio_delete_engine', 'studio_save_backend', 'studio_delete_backend', 'studio_inspect_comfy_api',
      'studio_import_comfy_api', 'studio_list_gallery', 'studio_get_gallery_meta', 'studio_update_settings',
      'update_backend_status', 'studio_probe_backend',
      'studio_list_preset_packs', 'studio_install_preset_pack',
    ].sort());
    expect(tools.find(({ name }) => name === 'open_studio')).toMatchObject({
      _meta: {
        ui: { resourceUri: uri },
        'com.google.antigravity/ui': { entrypoints: [
          { type: 'aux_pane', title: 'AI Image Studio' }, { type: 'global', title: 'AI Image Studio' },
        ] },
      },
    });
    const { contents } = await client.readResource({ uri });
    const html = await readFile(app, 'utf8');
    expect(contents).toMatchObject([{ uri, mimeType: 'text/html;profile=mcp-app', text: html }]);
    expect(Buffer.byteLength(html, 'utf8')).toBeGreaterThan(100_000);
    expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(10 * 1024 * 1024);

    expect(await call('studio_bootstrap')).toMatchObject({ active_backend: { id: 'manual' }, counts: { workflows: 1, styles: 6 } });
    for (const name of ['french_watercolor', 'baroque_oil', 'mineral_ink', 'neon_35mm_film', 'retro_90s_cel', 'risograph_citypop']) {
      const file = `assets/covers/${name}.webp`;
      expect((await readFile(join(target, file))).equals(await readFile(join(workspace, 'plugin-bundle', file)))).toBe(true);
      const path = `builtin://covers/${name}.webp`;
      expect(await call('studio_get_thumbnail', { path })).toMatchObject({ ok: true, path, dataUrl: expect.stringMatching(/^data:image\/webp;/) });
    }

    await call('studio_update_settings', { settings: { output_dir: gallery, local_loras_dir: data, k2_plugin_dir: data } });
    const thumbnail = await call('studio_get_thumbnail', { path: image });
    expect(thumbnail).toMatchObject({ ok: true, cached: false, dataUrl: expect.stringMatching(/^data:image\/webp;base64,/) });
    if (!thumbnail || typeof thumbnail !== 'object' || !('dataUrl' in thumbnail) || typeof thumbnail.dataUrl !== 'string') {
      throw new Error('Expected a WebP thumbnail data URL');
    }
    const webp = Buffer.from(thumbnail.dataUrl.split(',')[1], 'base64');
    expect(await sharp(webp).metadata()).toMatchObject({ format: 'webp', width: 320, height: 160 });
    expect(await call('studio_get_thumbnail', { path: image })).toEqual({ ...thumbnail, cached: true });

    const manual = { id: 'standalone-manual', name: '手动后端', type: 'manual', enabled: true };
    const http = { id: 'standalone-http', name: 'HTTP 后端', type: 'http_comfy', enabled: true, base_url: 'http://127.0.0.1:8188' };
    await call('studio_save_backend', { backend: manual });
    await call('studio_update_settings', { settings: { active_backend_id: manual.id } });
    const style = {
      id: 'standalone-style', name: '独立画风', workflow_id: 'starter_t2i', engine_id: 'universal_comfy',
      default_aspect: '1:1', enable_trigger: false, tags: [], prompt_guide: '',
    };
    await call('studio_save_style', { style });
    expect(await call('open_studio', {})).toMatchObject({ active_backend: manual, counts: { styles: 7 } });
    await call('studio_save_backend', { backend: http });
    await call('studio_update_settings', { settings: { active_backend_id: http.id } });
    expect(await call('open_studio', {})).toMatchObject({ active_backend: http, counts: { styles: 7 } });
    expect(await call('studio_bootstrap')).toMatchObject({
      registry: { styles: expect.arrayContaining([expect.objectContaining(style)]) },
    });
  } finally {
    await client.close();
  }
}, 20_000);

it.each(['EPERM', 'EBUSY'])('rolls back moved entries and preserves the busy target on %s', async (code) => {
  const target = await isolatedTarget();
  await deploy(target);
  const app = join(target, 'dist', 'ui', 'app.html');
  const workflow = join(target, 'workflows', 'generic_t2i_api.json');
  await Promise.all([writeFile(app, 'previous app'), writeFile(workflow, 'previous workflow')]);

  const busyPath = join(await realpath(target), 'workflows');
  const shim = 'data:text/javascript,' + encodeURIComponent(`
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (source, destination) => {
      if (source === ${JSON.stringify(busyPath)}) throw Object.assign(new Error('Simulated file lock'), { code: ${JSON.stringify(code)} });
      return rename(source, destination);
    };
    syncBuiltinESMExports();
  `);
  await expect(run(process.execPath, ['--import', shim, deployScript, `--target=${target}`])).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining('Close or disable AI Image Studio in Antigravity before redeploying.'),
  });
  expect(await readFile(app, 'utf8')).toBe('previous app');
  expect(await readFile(workflow, 'utf8')).toBe('previous workflow');
  await expect(access(join(target, '.ai-image-studio-deploy'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 20_000);

it('replaces stale managed files and preserves plugin data and other files on redeploy', async () => {
  const target = await isolatedTarget();
  await deploy(target);
  const data = join(target, 'data');
  const userFile = join(data, '画风.json');
  const customFile = join(target, 'user-notes.txt');
  const staleDist = join(target, 'dist', 'obsolete.js');
  const staleModule = join(target, 'node_modules', 'obsolete.js');
  await mkdir(data);
  await Promise.all([
    writeFile(userFile, '{"style":"墨"}', 'utf8'), writeFile(customFile, 'preserve', 'utf8'),
    writeFile(staleDist, '', 'utf8'), writeFile(staleModule, '', 'utf8'),
  ]);

  await deploy(target);
  expect(await readFile(userFile, 'utf8')).toBe('{"style":"墨"}');
  expect(await readFile(customFile, 'utf8')).toBe('preserve');
  await expect(access(staleDist)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(access(staleModule)).rejects.toMatchObject({ code: 'ENOENT' });
}, 20_000);
