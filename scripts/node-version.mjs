import { readFileSync } from 'node:fs';

const { engines } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export function assertSupportedNode() {
  const version = process.version;
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  const major = Number(match?.[1]);
  const minor = Number(match?.[2]);
  if ((major === 22 && minor >= 15) || major === 24 || major >= 26) return;
  throw new Error(`Node.js ${engines.node} is required (detected ${version}). Install Node.js 24 LTS or another supported version and retry.`);
}
