import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertSupportedNode } from './node-version.mjs';

const deployScript = fileURLToPath(new URL('./deploy-global.mjs', import.meta.url));

function main(args) {
  console.log(`Detected Node.js ${process.version}`);
  assertSupportedNode();

  let target;
  let skipBuild = false;
  for (const arg of args) {
    if (arg === '--skip-build' && !skipBuild) skipBuild = true;
    else if (arg.startsWith('--target=') && arg.slice('--target='.length).trim() && !target) target = arg;
    else throw new Error(`Invalid argument: ${arg}. Usage: node scripts/setup.mjs [--target=<path>] [--skip-build]`);
  }

  const result = spawnSync(process.execPath, [deployScript, ...(target ? [target] : []), ...(skipBuild ? [] : ['--build'])],
    { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Deployment failed (${result.signal ?? result.status}). If dependencies are missing, run npm ci and retry.`);
  console.log('Next: reload or restart Antigravity, enable AI Image Studio in the plugin manager, then ask to open AI Image Studio.');
  if (target) console.log('Custom target: make sure Antigravity loads plugins from the chosen location.');
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`AI Image Studio setup failed: ${error.message}`);
  process.exitCode = 1;
}
