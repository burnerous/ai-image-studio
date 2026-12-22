import { homedir } from 'node:os';
import { join } from 'node:path';
import genericGraph from '../../../plugin-bundle/workflows/generic_t2i_api.json' with { type: 'json' };
import { bundledComfyWorkflow } from './comfy.js';
import type { BackendInventory, Registry, RemoteInventory, Style } from './schema.js';

const engineId = 'universal_comfy';
const workflowId = 'starter_t2i';

const starterStyles: Omit<Style, 'engine_id' | 'workflow_id' | 'enable_trigger' | 'override_loras'>[] = [
  {
    id: 'style_french_watercolor', name: '法式水彩与钢笔淡彩', default_aspect: '3:2', tags: ['水彩', '钢笔', '纸本留白'],
    cover_image: 'builtin://covers/french_watercolor.webp',
    prompt_guide: 'Work on cold-pressed textured cotton watercolor paper with fine dip-pen contours, wet-on-wet pigment blooms and natural tide marks. Reserve broad untouched paper for light. Use transparent washes, a few dry-brush marks and a handmade two-dimensional finish.',
  },
  {
    id: 'style_baroque_oil', name: '巴洛克厚涂油画', default_aspect: '3:4', tags: ['巴洛克', '油画', '明暗对照'],
    cover_image: 'builtin://covers/baroque_oil.webp',
    prompt_guide: 'Paint a Baroque portrait on dark linen using warm single-source chiaroscuro and an umber ground. Model hands, face and folds with layered glazes and thick light-catching impasto. Let deep shadows recede while gold highlights describe the edges of fabric.',
  },
  {
    id: 'style_mineral_ink', name: '东亚岩彩工笔', default_aspect: '3:2', tags: ['工笔', '矿物颜料', '卷轴'],
    cover_image: 'builtin://covers/mineral_ink.webp',
    prompt_guide: 'Lay out a horizontal handscroll with meticulous gongbi contours and layered mineral pigments on silk. Use powdery azurite, malachite and restrained cinnabar, with finely drawn textiles, measured empty space and misty mountains painted in pale ink washes.',
  },
  {
    id: 'style_wong_kar_wai_film', name: '35mm 霓虹胶片', default_aspect: '16:9', tags: ['35mm', '香港夜景', '霓虹胶片'],
    cover_image: 'builtin://covers/neon_35mm_film.webp',
    prompt_guide: 'Compose an intimate 35mm night still through wet glass with red and green practical neon, tungsten skin tones and visible film grain. Place the figure off-center with soft reflected foreground layers and slow-shutter motion streaks outside the facial focal plane.',
  },
  {
    id: 'style_retro_cel', name: '90年代赛璐珞动画', default_aspect: '16:9', tags: ['90年代动画', '赛璐珞', '手绘背景'],
    cover_image: 'builtin://covers/retro_90s_cel.webp',
    prompt_guide: 'Frame a hand-painted 1990s anime still with clean ink contours, flat cel colors and hard-edged two-tone shadows. Set the figure against a softly painted background with muted atmospheric perspective, slight film grain and restrained optical bloom.',
  },
  {
    id: 'style_risograph_citypop', name: 'Risograph 四色丝网印', default_aspect: '1:1', tags: ['Risograph', '城市流行', '四色套印'],
    cover_image: 'builtin://covers/risograph_citypop.webp',
    prompt_guide: 'Design a square city-pop print with four translucent spot inks, visible halftone screens and slight registration offsets on warm uncoated stock. Use clean architectural planes, bold silhouette shapes and controlled color overlaps that preserve bright paper gaps.',
  },
];

export function createDefaultRegistry(): Registry {
  return structuredClone({
    schema_version: 1,
    settings: {
      output_dir: join(homedir(), 'Pictures', 'AI-Image-Studio'), local_loras_dir: '', k2_plugin_dir: '',
      active_backend_id: 'manual', default_pre_gen_ask: false, onboarding_dismissed: false, dismissed_readiness_backends: [],
    },
    backends: [
      { id: 'manual', name: '提示词与配方模式（零显卡开箱）', type: 'manual', enabled: true,
        notes: '无需本地 GPU 或云端服务，直接输出润色后的英文提示词、画幅与参数清单。' },
      { id: 'colab_direct', name: 'Google Colab 一键直连', type: 'colab_direct', enabled: true,
        accelerator: 'L4', high_mem: false, launch_profile: 'krea2', model_source: 'drive_first',
        drive_models_root: '/content/drive/MyDrive/Krea2-Studio/models', transport: 'ws_tunnel', idle_shutdown_minutes: 30,
        notes: '需安装 uv，然后在运行抽屉中登录 Google。' },
      { id: 'http_comfy_local', name: '本地 / 远端 ComfyUI HTTP API', type: 'http_comfy', enabled: false,
        base_url: 'http://127.0.0.1:8188', notes: '可填写本机独立 ComfyUI 服务地址，或 Colab 笔记本打印的临时 cloudflared HTTPS 隧道地址。' },
      { id: 'colab_tunnel', name: 'Colab ComfyUI（Cloudflare 隧道）', type: 'http_comfy', enabled: true,
        base_url: 'https://replace-with-your-colab-tunnel.invalid',
        launch_url: 'https://colab.research.google.com/github/burnerous/ai-image-studio/blob/main/plugin-bundle/notebooks/Krea2-Boot.ipynb',
        notes: '点击顶部「打开启动页」在 Google Colab 中运行 Krea2-Boot.ipynb，将打印的 https://*.trycloudflare.com 地址填入 base_url 即可直连出图。' },
    ],
    engines: [{
      id: engineId, name: '通用 ComfyUI / 标准文生图', family: 'generic', core_models: {},
      aspect_resolutions: {
        '1:1': [512, 512], '3:2': [768, 512], '2:3': [512, 768], '4:3': [768, 576], '3:4': [576, 768],
        '4:5': [512, 640], '16:9': [768, 432], '9:16': [432, 768],
      },
    }],
    workflows: [bundledComfyWorkflow(workflowId, '通用文生图 API（示例）', engineId, genericGraph)],
    styles: starterStyles.map((style) => ({
      ...style, engine_id: engineId, workflow_id: workflowId, enable_trigger: false, override_loras: null,
    })),
  } satisfies Registry);
}

export function emptyBackendInventory(): BackendInventory {
  return { core_models: [], style_loras: [], character_loras: [] };
}

export function createDefaultInventory(): RemoteInventory {
  return {};
}
