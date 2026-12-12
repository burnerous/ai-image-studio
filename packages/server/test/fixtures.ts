import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'vitest';

export function temporaryDirectory() {
  let directory: string;
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'ai-image-studio-')); });
  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  return () => directory;
}

export function writeJson(path: string, data: unknown) {
  return writeFile(path, JSON.stringify(data), 'utf8');
}

export const comfyGraph = {
  '4': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry' }, _meta: { title: 'Negative prompt' } },
  '8': { class_type: 'CLIPTextEncode', inputs: { text: 'portrait' }, _meta: { title: 'Positive prompt' } },
  '10': { class_type: 'EmptyLatentImage', inputs: { width: 896, height: 1152 } },
  '12': { class_type: 'KSampler', inputs: { seed: 9, positive: ['8', 0], negative: ['4', 0] } },
  '13': { class_type: 'LoraLoader', inputs: { lora_name: 'style.safetensors' } },
  '16': { class_type: 'SaveImage', inputs: { images: ['12', 0], filename_prefix: 'studio' } },
};
