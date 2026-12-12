import { isDeepStrictEqual } from 'node:util';
import kreaGraph from '../../../plugin-bundle/workflows/krea2_standard_api.json' with { type: 'json' };
import publicPresets from '../../../plugin-bundle/workers/presets.json' with { type: 'json' };
import { bundledComfyWorkflow } from './comfy.js';
import { StudioError } from './errors.js';
import { engineSchema, workflowSchema } from './schema.js';
import type { Registry, Style } from './schema.js';

const engineId = 'krea2_turbo';
const { presets } = publicPresets;
type PresetKey = keyof typeof presets;

const advancedStyles: (Omit<Style, 'engine_id' | 'workflow_id' | 'enable_trigger' | 'cover_image' | 'override_loras'> & {
  preset: PresetKey;
})[] = [
  {
    id: 'style_baieguang', name: '白垩光', preset: 'baieguang', default_aspect: '16:9', tags: ['厚涂', '冷白高光', '奇幻宫殿'],
    prompt_guide: 'Paint a sweeping fantasy scene with sculpted impasto, chalk-white highlights and cool blue-violet shadows. Frame the subject against layered palace architecture, mist and illuminated edges, with tangible brushwork and a crisp facial focal point.',
  },
  {
    id: 'style_auroral', name: '极光旧梦', preset: 'auroral', default_aspect: '16:9', tags: ['暖金逆光', '柔光晕', '胶片颗粒'],
    prompt_guide: 'Describe the subject, camera, light, setting, palette and style in that order. Use low golden backlight, soft halation, fine film grain and hazy distance. Choose cinematic cel shading or a photographic finish. Add warm reflected fill across the face to preserve expression.',
  },
  {
    id: 'style_auroral_hybrid', name: '方案 A · 极光为主融合', preset: 'auroral_hybrid', default_aspect: '16:9', tags: ['极光融合', '暖光', '水面反射'],
    prompt_guide: 'Describe subject, camera, light, background, palette and style in order. Build the shot around luminous golden backlight and shimmering water reflections. Use subtle grain and soft halation, with precise eyes and refined facial linework. Finish with soft reflected facial fill.',
  },
  {
    id: 'style_baieguang_auroral', name: '方案 B · 白垩光为主极光融合', preset: 'baieguang_auroral', default_aspect: '16:9', tags: ['白垩光融合', '硬朗厚涂', '暖金轮廓光'],
    prompt_guide: 'Describe subject, camera, light, background, palette and style in order. Build grand spatial layers with firm painterly strokes, chalky cool highlights and deep blue-violet shadow. Glaze warm gold along the silhouette and water. Add gentle front fill to keep the face legible.',
  },
  {
    id: 'style_pioneer_poster', name: '日系先锋平面海报', preset: 'graphic', default_aspect: '4:5', tags: ['海报', '平面设计', '撞色', '排版'],
    prompt_guide: 'Use matte bone-white archival paper, angled high-contrast two-color geometric blocks, Swiss grid lines and crop marks. Add subtle risograph halftones, crisp cel shadows and a dynamic frame-breaking pose. When requested, reserve a bold sans-serif masthead for one short English word and a slim vertical serial number.',
  },
  {
    id: 'style_y2k_chrome', name: 'Y2K 酸性液态金属与全息镭射', preset: 'graphic', default_aspect: '4:5', tags: ['Y2K', '液态铬银', '全息虹彩'],
    prompt_guide: 'Arrange mirror-polished liquid chrome ribbons around the subject, with iridescent holographic bubble rings, frosted translucent acrylic prisms and small starburst flares. Use a clean silver-white futuristic studio floor and readable cel-shaded silhouettes.',
  },
  {
    id: 'style_art_nouveau', name: '穆夏新艺术', preset: 'raw', default_aspect: '2:3', tags: ['新艺术', '装饰版画', '植物纹样'],
    prompt_guide: 'Build a vertical Art Nouveau lithographic panel around the figure, with sweeping hair contours, intertwined botanical stems and a circular ornamental halo. Use parchment, muted teal and warm ochre, with fine keyed linework and a balanced decorative border.',
  },
  {
    id: 'style_neonoir_pop', name: '新黑色美漫波普', preset: 'raw', default_aspect: '3:4', tags: ['美漫', '波普', '霓虹黑色电影'],
    prompt_guide: 'Use angular comic-book spot blacks, thick inked silhouettes and tight Ben-Day halftone dots. Light a rain-slick noir setting with saturated cyan and hot magenta, and stage the figure as a single dramatic panel with a strong diagonal and clearly readable face.',
  },
  {
    id: 'style_copperplate_etching', name: '哥特黑白铜版蚀刻', preset: 'raw', default_aspect: '2:3', tags: ['哥特', '铜版蚀刻', '黑白线刻'],
    prompt_guide: 'Render a Gothic copperplate etching in black ink on aged ivory paper. Use fine burin-like lines, dense cross-hatching and stippling to differentiate stone, hair and cloth. Set tall pointed arches behind the figure and preserve narrow untouched paper highlights.',
  },
];

const sourceUrls: Record<string, string> = {
  'Krea/krea2_auroraNostalgia(极光旧梦)-AURORAL-1.1.safetensors': 'https://huggingface.co/wangyunf/AURORAL-Nostalgia',
  'Krea/Krea2Rella_c1-st8000.safetensors': 'https://huggingface.co/RunningHubAI/rh-krea2-rella-style-lora',
};

const engines = [engineSchema.parse({
  id: engineId, name: 'Krea 2 Turbo (INT8)', family: 'krea2', core_models: publicPresets.core_models,
  aspect_resolutions: publicPresets.aspect_resolutions,
  default_upscale: { enabled: true, method: presets.raw.upscale.upscale_method, scale_by: presets.raw.upscale.scale_by },
})];
const workflows = [
  bundledComfyWorkflow('krea2_standard_api', 'Krea 2 Turbo 标准 API（无 LoRA）', engineId, kreaGraph),
  ...Object.entries(presets).map(([preset_key, preset]) => workflowSchema.parse({
    ...preset, id: `krea2_${preset_key}`, engine_id: engineId, mode: 'template', preset_key,
    enable_trigger: Boolean(preset.trigger_prefix),
    sampling: {
      stage1_steps: preset.stage1.steps, stage2_steps: preset.stage2.steps, start_at_step: preset.stage2.start_at_step,
      cfg: preset.stage1.cfg, sampler: preset.stage1.sampler_name, scheduler: preset.stage1.scheduler,
    },
  })),
];
const styles: Style[] = advancedStyles.map(({ preset, ...style }) => ({
  ...style, engine_id: engineId, workflow_id: `krea2_${preset}`, enable_trigger: Boolean(presets[preset].trigger_prefix),
  tags: presets[preset].loras.length ? [...style.tags, '需额外LoRA'] : style.tags, cover_image: null, override_loras: null,
}));

const requiredLoras = [...new Set(Object.values(presets).flatMap(({ loras }) => loras.map(({ name }) => name)))]
  .sort().map((path) => ({
    path, source_url: sourceUrls[path] ?? null,
    workflow_ids: Object.entries(presets).flatMap(([key, preset]) =>
      preset.loras.some(({ name }) => name === path) ? [`krea2_${key}`] : []),
  }));

const pack = { engines, workflows, styles };
const metadata = {
  id: 'krea2_advanced', name: 'Krea-2 进阶预设包',
  description: '包含标准 API、Raw 零 LoRA 模板及进阶画风。部分风格需要另行获取第三方 LoRA；缺少时可切换 Raw 或标准 API。',
  counts: { engines: engines.length, workflows: workflows.length, styles: styles.length },
  required_loras: requiredLoras,
};

function hasRecords<T extends { id: string }>(records: T[], expected: T[], matches = (actual: T, entry: T) => actual.id === entry.id) {
  return expected.every((entry) => records.some((actual) => matches(actual, entry)));
}

function hasCompatibleEngine(registry: Registry, engineId: string) {
  const expected = pack.engines.find(({ id }) => id === engineId);
  return expected !== undefined && registry.engines.some(({ id, family }) => id === expected.id && family === expected.family);
}

export function listPresetPacks(registry: Registry) {
  const installed = engines.every(({ id }) => hasCompatibleEngine(registry, id))
    && hasRecords(registry.workflows, workflows, (actual, entry) => actual.id === entry.id && actual.engine_id === entry.engine_id)
    && hasRecords(registry.styles, styles, (actual, entry) => actual.id === entry.id && actual.workflow_id === entry.workflow_id);
  return [{ ...metadata, installed }];
}

function mergeRecords<T extends { id: string }>(records: T[], entries: T[], overwrite: boolean, compatible = (_entry: T) => true) {
  const counts = { added: 0, updated: 0, skipped: 0 };
  for (const entry of entries) {
    const index = records.findIndex(({ id }) => id === entry.id);
    if (!compatible(entry)) counts.skipped++;
    else if (index < 0) {
      records.push(structuredClone(entry));
      counts.added++;
    } else if (overwrite && !isDeepStrictEqual(records[index], entry)) {
      records[index] = structuredClone(entry);
      counts.updated++;
    } else counts.skipped++;
  }
  return counts;
}

export function mergePresetPack(registry: Registry, packId: string, overwrite: boolean) {
  if (packId !== metadata.id) throw new StudioError('unknown_preset_pack', `Unknown preset pack ${packId}`);
  const engineCounts = mergeRecords(registry.engines, pack.engines, overwrite);
  const conflicts: string[] = [];
  for (const engine of pack.engines) {
    if (!hasCompatibleEngine(registry, engine.id)) {
      const actual = registry.engines.find(({ id }) => id === engine.id);
      conflicts.push(`引擎 ${engine.id} 已使用 ${actual?.family ?? '未知'} 系列；预设包需要 ${engine.family} 系列。未导入依赖的工作流和画风。`);
    }
  }
  const workflowCounts = mergeRecords(registry.workflows, pack.workflows, overwrite, (workflow) => {
    if (!hasCompatibleEngine(registry, workflow.engine_id)) return false;
    const actual = registry.workflows.find(({ id }) => id === workflow.id);
    if (!overwrite && actual && actual.engine_id !== workflow.engine_id) {
      conflicts.push(`工作流 ${workflow.id} 已绑定到其他引擎；未覆盖它或导入依赖的画风。`);
      return false;
    }
    return true;
  });
  const styleCounts = mergeRecords(registry.styles, pack.styles, overwrite, (style) => {
    if (!hasCompatibleEngine(registry, style.engine_id)
      || !registry.workflows.some(({ id, engine_id }) => id === style.workflow_id && engine_id === style.engine_id)) return false;
    const actual = registry.styles.find(({ id }) => id === style.id);
    if (!overwrite && actual && actual.workflow_id !== style.workflow_id) {
      conflicts.push(`画风 ${style.id} 已绑定到其他工作流，未覆盖。`);
      return false;
    }
    return true;
  });
  return {
    packId, installed: listPresetPacks(registry)[0].installed,
    counts: { engines: engineCounts, workflows: workflowCounts, styles: styleCounts },
    required_loras: requiredLoras, conflicts,
  };
}
