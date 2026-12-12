import { spawnSync } from 'node:child_process';
import { cp, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSupportedNode } from './node-version.mjs';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const bundle = join(workspace, 'plugin-bundle');
const modules = join(workspace, 'node_modules');
const serverEntry = join(workspace, 'packages', 'server', 'dist', 'index.js');
const appEntry = join(workspace, 'packages', 'ui', 'dist', 'app.html');
const manifests = ['plugin.json', 'mcp_config.json'];
const bundleDirectories = ['assets', 'skills', 'workers', 'workflows', 'notebooks'];
const managedEntries = ['dist', ...bundleDirectories, 'node_modules', ...manifests, 'package.json'];

function parseArguments(args) {
  let target;
  let build = false;
  for (const arg of args) {
    if (arg === '--build') {
      build = true;
    } else if (arg.startsWith('--target=') && arg.length > '--target='.length && target === undefined) {
      target = resolve(arg.slice('--target='.length));
    } else {
      throw new Error(`Invalid argument: ${arg}. Usage: deploy-global.mjs [--target=<path>] [--build]`);
    }
  }
  return {
    target: target ?? join(homedir(), '.gemini', 'config', 'plugins', 'ai-image-studio'),
    build,
  };
}

function within(directory, path) {
  const offset = relative(directory, path);
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

function checkTarget(target) {
  const inputs = [bundle, modules, dirname(serverEntry), dirname(appEntry)];
  if (inputs.some((source) => within(source, target) || within(target, source))) {
    throw new Error(`Deployment target overlaps deployment inputs: ${target}`);
  }
}

async function statIfPresent(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
}

async function artifactSize(path) {
  const info = await statIfPresent(path);
  if (!info?.isFile()) {
    throw new Error(`Missing build artifact: ${relative(workspace, path)}. Run npm run build or add --build.`);
  }
  return info.size;
}

async function readJson(path) {
  const source = await readFile(path, 'utf8');
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${error.message}`, { cause: error });
  }
}

async function runtimePackages() {
  const packages = new Map();

  async function visit(name, from, optional = false) {
    if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) {
      throw new Error(`Invalid runtime dependency name: ${name}`);
    }
    // Use Node's lookup order without relying on package.json being exported.
    const lookup = createRequire(join(from, 'package.json')).resolve.paths(name) ?? [];
    for (const directory of lookup.filter((path) => within(modules, path))) {
      const source = join(directory, name);
      const manifestPath = join(source, 'package.json');
      if (!(await statIfPresent(manifestPath))?.isFile()) continue;
      if (packages.has(source)) return;
      if (!within(modules, await realpath(manifestPath))) {
        throw new Error(`Runtime dependency is outside workspace node_modules: ${manifestPath}`);
      }
      const manifest = await readJson(manifestPath);
      packages.set(source, manifest.version);
      const optionalDependencies = manifest.optionalDependencies ?? {};
      const dependencies = { ...manifest.dependencies, ...optionalDependencies };
      for (const dependency of Object.keys(dependencies)) {
        await visit(dependency, source, Object.hasOwn(optionalDependencies, dependency));
      }
      return;
    }
    if (!optional) {
      throw new Error(`Missing runtime dependency "${name}" from ${from}. Run npm install in the workspace.`);
    }
  }

  await visit('sharp', workspace);
  return packages;
}

async function stageBundle(stage, packages) {
  await mkdir(join(stage, 'dist', 'server'), { recursive: true });
  await mkdir(join(stage, 'dist', 'ui'), { recursive: true });
  await cp(serverEntry, join(stage, 'dist', 'server', 'index.js'));
  await cp(appEntry, join(stage, 'dist', 'ui', 'app.html'));
  for (const name of manifests) await cp(join(bundle, name), join(stage, name));
  for (const name of bundleDirectories) {
    await cp(join(bundle, name), join(stage, name), { recursive: true });
  }
  await writeFile(join(stage, 'package.json'), JSON.stringify({
    name: 'ai-image-studio-plugin',
    private: true,
    type: 'module',
  }, null, 2) + '\n', 'utf8');

  for (const source of packages.keys()) {
    const nested = join(source, 'node_modules');
    const destination = join(stage, 'node_modules', relative(modules, source));
    await cp(source, destination, {
      recursive: true,
      dereference: true,
      // Copy nested dependencies individually to preserve resolution and omit unrelated packages.
      async filter(path) {
        if (path === nested) return false;
        if (!within(modules, await realpath(path))) {
          throw new Error(`Runtime package file is outside workspace node_modules: ${path}`);
        }
        return true;
      },
    });
  }
}

async function packagesMatch(targetModules, packages) {
  const expected = new Set([...packages.keys()].map((source) => relative(modules, source).split(sep).join('/')));
  let topEntries;
  try {
    topEntries = await readdir(targetModules, { withFileTypes: true });
  } catch {
    return false;
  }
  const actual = new Set();
  for (const entry of topEntries) {
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      const scoped = await readdir(join(targetModules, entry.name), { withFileTypes: true });
      for (const child of scoped) actual.add(`${entry.name}/${child.name}`);
    } else {
      actual.add(entry.name);
    }
  }
  if (actual.size !== expected.size) return false;
  for (const [source, version] of packages.entries()) {
    const rel = relative(modules, source).split(sep).join('/');
    if (!actual.has(rel)) return false;
    const manifestPath = join(targetModules, rel, 'package.json');
    if (!(await statIfPresent(manifestPath))?.isFile()) return false;
    try {
      const existing = await readJson(manifestPath);
      if (existing.version !== version) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function isBusy(error) {
  return error.code === 'EPERM' || error.code === 'EBUSY';
}

function busyFile(error, path) {
  return new Error(`Cannot update a busy deployment file (${error.code}): ${path}. Close or disable AI Image Studio in Antigravity before redeploying.`,
    { cause: error });
}

async function updateFile(path, operation) {
  try {
    return await operation();
  } catch (error) {
    if (isBusy(error)) throw busyFile(error, error.path ?? path);
    throw error;
  }
}

function sameKind(source, target) {
  return source.isDirectory() === target.isDirectory() && source.isSymbolicLink() === target.isSymbolicLink();
}

async function unchangedFile(source, target, entry) {
  if (entry.isSymbolicLink()) return await readlink(source) === await readlink(target);
  if (!entry.isFile()) return false;
  const [original, current] = await Promise.all([lstat(source), lstat(target)]);
  return original.size === current.size && original.mode === current.mode
    && (await readFile(source)).equals(await readFile(target));
}

async function syncDirectory(sourceDir, targetDir, skipUnchanged = false) {
  const sourceEntries = await updateFile(sourceDir, () => readdir(sourceDir, { withFileTypes: true }));
  const targetEntries = await updateFile(targetDir, () => readdir(targetDir, { withFileTypes: true }));
  const sourceByName = new Map(sourceEntries.map((entry) => [entry.name, entry]));
  const targetByName = new Map(targetEntries.map((entry) => [entry.name, entry]));
  for (const entry of targetEntries) {
    const source = sourceByName.get(entry.name);
    if (source && sameKind(source, entry)) continue;
    const target = join(targetDir, entry.name);
    await updateFile(target, () => rm(target, { recursive: entry.isDirectory(), force: true }));
    targetByName.delete(entry.name);
  }

  for (const entry of sourceEntries) {
    const source = join(sourceDir, entry.name);
    const target = join(targetDir, entry.name);
    const exists = targetByName.has(entry.name);
    if (entry.isDirectory()) {
      if (!exists) await updateFile(target, () => mkdir(target));
      await syncDirectory(source, target, skipUnchanged);
    } else {
      if (exists && skipUnchanged && await updateFile(target, () => unchangedFile(source, target, entry))) continue;
      if (exists && entry.isSymbolicLink()) await updateFile(target, () => rm(target, { force: true }));
      await updateFile(target, () => cp(source, target, { force: true, verbatimSymlinks: true, preserveTimestamps: true }));
    }
  }
}

async function install(target, packages) {
  const lock = join(target, '.ai-image-studio-deploy');
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`Deployment is in progress or has a recovery directory at ${lock}`, { cause: error });
  }
  const stage = join(lock, 'staged');
  const backup = join(lock, 'previous');
  const installed = [];
  const previous = [];
  const syncedInPlace = [];
  let preserveRecovery = false;
  try {
    await stageBundle(stage, packages);
    await mkdir(backup);
    for (const name of managedEntries) {
      const destination = join(target, name);
      const stagedEntry = join(stage, name);
      const savedEntry = join(backup, name);
      if (name === 'node_modules' && await packagesMatch(destination, packages)) {
        continue;
      }
      try {
        await rename(destination, savedEntry);
        previous.push(name);
      } catch (error) {
        if (isBusy(error)) {
          const [existing, staged] = await Promise.all([
            updateFile(destination, () => lstat(destination)),
            updateFile(stagedEntry, () => lstat(stagedEntry)),
          ]);
          if (!existing.isDirectory() || !staged.isDirectory()) throw busyFile(error, destination);
          await updateFile(destination, () => cp(destination, savedEntry, {
            recursive: true, verbatimSymlinks: true, preserveTimestamps: true,
          }));
          syncedInPlace.push(name);
          await syncDirectory(stagedEntry, destination);
          continue;
        }
        if (error.code !== 'ENOENT') throw error;
      }
      await updateFile(destination, () => rename(stagedEntry, destination));
      installed.push(name);
    }
  } catch (error) {
    const recoveryErrors = [];
    for (const name of syncedInPlace.reverse()) {
      try {
        await syncDirectory(join(backup, name), join(target, name), true);
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError.message);
      }
    }
    for (const [names, from, to] of [[installed, target, stage], [previous, backup, target]]) {
      for (const name of names.reverse()) {
        try {
          await rename(join(from, name), join(to, name));
        } catch (recoveryError) {
          recoveryErrors.push(recoveryError.message);
        }
      }
    }
    if (recoveryErrors.length) {
      preserveRecovery = true;
      throw new Error(`${error.message}. Rollback incomplete. Recovery files at ${lock}: ${recoveryErrors.join(', ')}`);
    }
    throw error;
  } finally {
    if (!preserveRecovery) await rm(lock, { recursive: true, force: true });
  }
}

async function main() {
  assertSupportedNode();
  const { target, build } = parseArguments(process.argv.slice(2));
  checkTarget(target);
  if (build) {
    const result = spawnSync('npm run build', {
      cwd: workspace, shell: true, stdio: 'inherit', env: { ...process.env, NODE_ENV: 'production' },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`npm run build failed (${result.signal ?? result.status}).`);
  }

  const [serverSize, appSize] = await Promise.all([artifactSize(serverEntry), artifactSize(appEntry)]);
  await Promise.all(manifests.map((name) => readJson(join(bundle, name))));
  const packages = await runtimePackages();
  await mkdir(target, { recursive: true });
  const destination = await realpath(target);
  checkTarget(destination);
  await install(destination, packages);

  const packageList = [...packages].map(([source, version]) =>
    `${relative(modules, source).split(sep).join('/')}@${version}`).sort();
  console.log(`Deployed AI Image Studio to ${destination}`);
  console.log(`Staged runtime packages (${packages.size}): ${packageList.join(', ')}`);
  console.log(`app.html: ${appSize} bytes, index.js: ${serverSize} bytes`);
}

try {
  await main();
} catch (error) {
  console.error(`AI Image Studio deployment failed: ${error.message}`);
  process.exitCode = 1;
}
