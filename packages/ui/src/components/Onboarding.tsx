import { BookOpen, CheckCircle2, CircleHelp, Compass, ExternalLink, FolderPlus, Layers, Sparkles, Wrench, X } from 'lucide-react';
import { parseHttpUrl } from '../../../server/src/httpUrl.js';
import type { Backend, BackendStatusEntry, StudioHealth, StudioRegistry } from '../lib/contracts';
import { Dialog } from './ui';

export type ManageSection = 'styles' | 'packs' | 'workflows' | 'engines' | 'backends';

export function shouldShowOnboardingCard(registry: StudioRegistry): boolean {
  if (registry.settings.onboarding_dismissed) return false;
  if (registry.settings.active_backend_id !== 'manual') return false;
  if (registry.engines.length > 1) return false;
  return true;
}

export function isPlaceholderHttpBackend(backend: Backend): boolean {
  return backend.type === 'http_comfy'
    && Boolean(parseHttpUrl(backend.base_url)?.hostname.toLowerCase().endsWith('.invalid'));
}

export function isColabHttpBackend(backend: Backend): boolean {
  if (backend.type !== 'http_comfy') return false;
  if (backend.id === 'colab_tunnel') return true;
  if (backend.launch_url && parseHttpUrl(backend.launch_url)?.hostname.toLowerCase() === 'colab.research.google.com') return true;
  return backend.name.toLowerCase().includes('colab');
}

export function findKrea2Engine(registry: StudioRegistry) {
  return registry.engines.find(({ id, family }) => family === 'krea2' || id === 'krea2_turbo' || id === 'krea2_int8');
}

export interface ReadinessItem {
  id: 'placeholder_url' | 'output_dir' | 'krea2_pack' | 'colab_workflow' | 'probe' | 'direct_login' | 'direct_models';
  title: string;
  detail: string;
}

export function getHttpReadinessItems({
  backend, registry, health, snapshot, workflowId,
}: {
  backend: Backend;
  registry: StudioRegistry;
  health?: StudioHealth;
  snapshot: BackendStatusEntry | null;
  workflowId: string;
}): ReadinessItem[] {
  if (backend.type !== 'http_comfy' && backend.type !== 'colab_direct') return [];
  const items: ReadinessItem[] = [];
  const placeholder = isPlaceholderHttpBackend(backend);
  const colab = isColabHttpBackend(backend);
  const krea2Engine = findKrea2Engine(registry);
  const hasKrea2Engine = Boolean(krea2Engine);
  const krea2StarterWorkflow = registry.workflows.find(({ id }) => id === 'krea2_standard_api')
    ?? (krea2Engine ? registry.workflows.find(({ engine_id }) => engine_id === krea2Engine.id) : undefined);

  if (placeholder) {
    items.push({
      id: 'placeholder_url',
      title: '填入 Colab 临时隧道地址',
      detail: '先点上方「打开启动页」依次运行 4 个单元，把控制台打印的 *.trycloudflare.com 临时链接填进后端的 base_url。',
    });
  }
  if (health && !health.output_dir_available) {
    items.push({
      id: 'output_dir',
      title: '准备好本地作品输出目录',
      detail: `当前输出目录「${registry.settings.output_dir}」尚不存在，首次生图前可一键创建或改为已有文件夹。`,
    });
  }
  if (backend.type === 'colab_direct') {
    if (snapshot?.status !== 'ready' && snapshot?.status !== 'running') {
      items.push({ id: 'direct_login', title: '登录 Google 并启动算力',
        detail: '在运行抽屉中检测 uv 并登录 Google，然后选择 GPU 和环境，点击「一键启动」。' });
      items.push({ id: 'direct_models', title: '检查模型源与工作流',
        detail: '使用 Drive 时请按提示在浏览器授权；也支持 rclone 备用或公开 HF 模型直拉。' });
    }
    if (!hasKrea2Engine) {
      items.push({
        id: 'krea2_pack',
        title: '导入 Krea-2 进阶预设包',
        detail: 'Colab 启动环境拉取的是 Krea-2 底模；导入预设包仅写入工作流与画风配置，不会下载权重。',
      });
    } else if (workflowId === 'starter_t2i' && krea2StarterWorkflow) {
      items.push({
        id: 'colab_workflow',
        title: '切换为 Krea-2 无 LoRA 工作流',
        detail: '当前选中的是通用 SD1.5 示例工作流，与 Colab 中的 Krea-2 权重不匹配，首次试跑建议先用零 LoRA 档验证。',
      });
    }
    return items;
  }
  if (colab && !hasKrea2Engine) {
    items.push({
      id: 'krea2_pack',
      title: '导入 Krea-2 进阶预设包',
      detail: '仓库自带的 Colab 笔记本下载的是 Krea-2 底模；导入预设包仅写入工作流与画风配置，不会下载权重。',
    });
  } else if (colab && workflowId === 'starter_t2i' && krea2StarterWorkflow) {
    items.push({
      id: 'colab_workflow',
      title: '切换为 Krea-2 无 LoRA 工作流',
      detail: '当前选中的是通用 SD1.5 示例工作流，与 Colab 中的 Krea-2 权重不匹配，首次试跑建议先用零 LoRA 档验证。',
    });
  }
  if (!placeholder && snapshot?.status !== 'ready' && snapshot?.status !== 'running') {
    items.push({
      id: 'probe',
      title: '在线探测确认 ComfyUI 已连通',
      detail: '点击「在线探测」测试 ComfyUI 服务连通性（5 秒只读检查，不含模型依赖校验），连通后再下单生图。',
    });
  }
  return items;
}

export function OnboardingCard({
  hasColabPreset, colabTarget, busy, onTryExample, onSwitchColab, onOpenManage, onOpenGuide, onDismiss,
}: {
  hasColabPreset?: boolean;
  colabTarget?: 'colab_direct' | 'colab_tunnel' | null;
  busy: boolean;
  onTryExample: () => void;
  onSwitchColab: () => void;
  onOpenManage: (section: ManageSection) => void;
  onOpenGuide: () => void;
  onDismiss: () => void;
}) {
  const target = colabTarget ?? (hasColabPreset ? 'colab_tunnel' : null);
  const directTarget = target === 'colab_direct';
  return <section className="onboarding-card" aria-label="新手起步引导">
    <div className="onboarding-head">
      <div className="onboarding-title">
        <span className="onboarding-badge"><Compass size={14} aria-hidden="true" />新手起步</span>
        <h2>先选你的玩法，1 分钟上手</h2>
      </div>
      <div className="button-row">
        <button type="button" className="button" onClick={onOpenGuide}><BookOpen size={14} aria-hidden="true" />概念图解与完整指南</button>
        <button type="button" className="button text-button" disabled={busy} onClick={onDismiss}><X size={14} aria-hidden="true" />不再显示</button>
      </div>
    </div>
    <p className="onboarding-lead">
      本插件是可视化出图工作台，<strong>本身不自带免费显卡</strong>。默认的「提示词与配方模式」无需配置后端。你也可以连接本地 ComfyUI 或 Google Colab，出图前请确认所选工作流及其模型已就绪。
    </p>
    <div className="route-grid">
      <article className="route-card route-current">
        <div className="route-head"><strong>① 零显卡马上试</strong><span className="badge success">当前模式</span></div>
        <p>选一张画风卡片 → 写一句中文想法 → 点底部「一键输出提示词与配方」，即可拿到可直接复制到即梦、Midjourney 或网页生图工具的完整配方。</p>
        <button type="button" className="button" onClick={onTryExample}><Sparkles size={14} aria-hidden="true" />填入一条示例灵感试试</button>
      </article>
      <article className="route-card">
        <div className="route-head"><strong>② 连接本地 ComfyUI</strong><span className="badge">有独立显卡</span></div>
        <p>已在本机或局域网运行 ComfyUI（如 <code>127.0.0.1:8188</code>）？启用 HTTP 后端并探测连通性，再确认工作流所需的模型是否已安装。</p>
        <button type="button" className="button" onClick={() => onOpenManage('backends')}><Wrench size={14} aria-hidden="true" />去启用本地 ComfyUI</button>
      </article>
      <article className="route-card">
        <div className="route-head"><strong>③ 使用 Google Colab 云端 GPU</strong><span className="badge">免本地显卡</span></div>
        <p>{directTarget
          ? '推荐「一键直连」：面板内登录 Google、选 L4/A100 一键启动并走认证 WS 隧道直连（也保留手动笔记本隧道备用）。'
          : '使用云端 GPU 时，切到预置 Colab 后端，按清单启动内置笔记本，再填入临时隧道地址并探测连通性。'}</p>
        {target
          ? <button type="button" className="button" disabled={busy} onClick={onSwitchColab}><ExternalLink size={14} aria-hidden="true" />
            {directTarget ? '切到 Colab 一键直连' : '切到 Colab 查看步骤'}</button>
          : <button type="button" className="button" onClick={() => onOpenManage('backends')}><Wrench size={14} aria-hidden="true" />去配置 Colab 后端</button>}
      </article>
    </div>
  </section>;
}

export function BackendReadinessCard({
  backend, items, creatingDir, probing, onCreateOutputDir, onOpenManage, onSelectKrea2Workflow, onProbe, onOpenColabDrawer, onDismiss,
}: {
  backend: Backend;
  items: ReadinessItem[];
  creatingDir: boolean;
  probing: boolean;
  onCreateOutputDir: () => void;
  onOpenManage: (section: ManageSection) => void;
  onSelectKrea2Workflow: () => void;
  onProbe: () => void;
  onOpenColabDrawer?: () => void;
  onDismiss: () => void;
}) {
  if (!items.length) return null;
  return <section className="readiness-card" aria-label="后端就绪检查清单">
    <div className="readiness-head">
      <div className="readiness-title">
        <strong>「{backend.name}」待完成的基础设置（{items.length} 项）</strong>
        <small>完成下方设置后，清单会自动收起。出图前还需确认所选工作流及其模型已就绪。</small>
      </div>
      <button
        type="button"
        className="button icon-button text-button readiness-close"
        aria-label="关闭待完成的基础设置提示"
        title="不再显示此提示"
        onClick={onDismiss}
      >
        <X size={16} aria-hidden="true" />
      </button>
    </div>
    <ol className="readiness-list">
      {items.map((item) => <li key={item.id} className="readiness-item">
        <div className="readiness-copy">
          <strong>{item.title}</strong>
          <small>{item.detail}</small>
        </div>
        <div className="button-row">
          {item.id === 'placeholder_url' && <button type="button" className="button" onClick={() => onOpenManage('backends')}>去填服务地址</button>}
          {item.id === 'output_dir' && <>
            <button type="button" className="button primary" disabled={creatingDir} onClick={onCreateOutputDir}>
              <FolderPlus size={14} aria-hidden="true" />{creatingDir ? '正在创建…' : '一键创建目录'}</button>
            <button type="button" className="button" onClick={() => onOpenManage('backends')}>修改目录</button>
          </>}
          {item.id === 'direct_login' && onOpenColabDrawer && <button type="button" className="button primary" onClick={onOpenColabDrawer}>
            打开 Colab 运行抽屉</button>}
          {item.id === 'krea2_pack' && <button type="button" className="button primary" onClick={() => onOpenManage('packs')}>去导入 Krea-2 预设包</button>}
          {item.id === 'colab_workflow' && <button type="button" className="button primary" onClick={onSelectKrea2Workflow}>一键切到 Krea-2 无 LoRA 工作流</button>}
          {item.id === 'probe' && <button type="button" className="button primary" disabled={probing || !backend.enabled} onClick={onProbe}>
            {probing ? '正在探测…' : '立即在线探测'}</button>}
        </div>
      </li>)}
    </ol>
  </section>;
}

export function GuideDrawer({
  onboardingDismissed, onClose, onOpenManage, onReopenOnboarding, closing,
}: {
  onboardingDismissed: boolean;
  onClose: () => void;
  onOpenManage: (section: ManageSection) => void;
  onReopenOnboarding: () => void;
  closing?: boolean;
}) {
  function jump(section: ManageSection) {
    onClose();
    onOpenManage(section);
  }
  return <Dialog drawer title="新手使用指南" closing={closing} onClose={onClose}>
    <section className="guide-section">
      <h3>1. 先弄懂：这个插件能做什么？</h3>
      <p><strong>AI Image Studio</strong> 是 Antigravity 里的可视化 AI 出图工作台。你在这里点选画风、比例和想法，点击下单后由 <strong>Agent</strong> 负责润色英文提示词，并按你选的「执行后端」执行：</p>
      <ul className="guide-list">
        <li><strong>提示词与配方模式（默认）</strong>：不连显卡、不生图，直接交付高质量英文提示词与参数，适合复制到即梦、Midjourney、网页 ComfyUI 等外部工具。</li>
        <li><strong>本地 / 云端 ComfyUI 后端</strong>：连接你自己运行在本机或 Google Colab 上的 ComfyUI，Agent 会自动校验模型、提交生图并把成品 PNG + 配方下载到本地画廊。</li>
      </ul>
    </section>

    <section className="guide-section">
      <h3>2. 四个核心概念（从上到下的关系）</h3>
      <div className="concept-flow" aria-label="核心概念层级关系">
        <div className="concept-step">
          <span className="concept-num">1</span>
          <div><strong>执行后端</strong><small>决定「去哪算图」：纯输出提示词 / 本地 ComfyUI / Google Colab 隧道。</small></div>
        </div>
        <div className="concept-step">
          <span className="concept-num">2</span>
          <div><strong>底模引擎</strong><small>决定「用什么大模型与分辨率表」：例如通用 ComfyUI 底模、Krea-2 INT8 底模。</small></div>
        </div>
        <div className="concept-step">
          <span className="concept-num">3</span>
          <div><strong>工作流</strong><small>决定「节点怎么连」：内置模板，或从 ComfyUI 导出的 <code>workflow_api.json</code>。</small></div>
        </div>
        <div className="concept-step">
          <span className="concept-num">4</span>
          <div><strong>画风卡片 & 角色 LoRA</strong><small>决定「画什么风格与人物」：画风带提示词写法指导；角色 LoRA 属于可选进阶功能，不配也能正常用。</small></div>
        </div>
      </div>
      <p className="notice"><Layers size={15} aria-hidden="true" /><strong>联动小提示：</strong>点选画风卡片时，会自动切到该画风绑定的引擎和工作流；反过来手动切换工作流时，会清空当前已选画风。</p>
    </section>

    <section className="guide-section">
      <h3>3. 三条路线快速直达</h3>
      <div className="guide-routes">
        <div>
          <strong>零显卡体验提示词</strong>
          <small>保持默认后端 → 任选画风 → 填一句话灵感 → 点「一键输出提示词与配方」。</small>
        </div>
        <div>
          <strong>连接本地 ComfyUI</strong>
          <small>先启动本机 ComfyUI → 启用并核对本机地址（默认 <code>127.0.0.1:8188</code>）→ 回到创作页点「在线探测」。</small>
          <button type="button" className="button" onClick={() => jump('backends')}>前往「后端与路径」</button>
        </div>
        <div>
          <strong>使用 Google Colab 远程 GPU</strong>
          <small>推荐切到「Google Colab 一键直连」→ 抽屉检测 <code>uv</code> 并登录 Google → 选 GPU 一键启动 → 导入 Krea-2 预设包并选无 LoRA 工作流试跑。也保留零 Python 的 Cloudflare 手动隧道作为备用。</small>
          <div className="button-row">
            <button type="button" className="button" onClick={() => jump('backends')}>管理 Colab 后端</button>
            <button type="button" className="button" onClick={() => jump('packs')}>导入 Krea-2 预设包</button>
          </div>
        </div>
      </div>
    </section>

    <section className="guide-section">
      <h3>4. 常见疑问速查</h3>
      <dl className="guide-faq">
        <div>
          <dt><CircleHelp size={14} aria-hidden="true" />为什么点完按钮只给了一段英文，没有画图？</dt>
          <dd>默认处于「提示词与配方模式」。想直接生成图片，请在创作页顶部切换为本地 ComfyUI 或 Colab 后端并按清单配通。</dd>
        </div>
        <div>
          <dt><CircleHelp size={14} aria-hidden="true" />提示「输出目录不可用」怎么办？</dt>
          <dd>新电脑默认还没有 <code>~/Pictures/AI-Image-Studio</code> 文件夹，直接点提示条里的「一键创建目录」或改成本机已有文件夹即可。</dd>
        </div>
        <div>
          <dt><CircleHelp size={14} aria-hidden="true" />Colab 探测变绿了，为什么生图还报错？</dt>
          <dd>Colab 笔记本拉取的是 Krea-2 权重，而默认工作流是通用 SD1.5 示例。先导入「Krea-2 进阶预设包」，并选「Krea 2 Turbo 标准 API（无 LoRA）」试跑。</dd>
        </div>
        <div>
          <dt><CircleHelp size={14} aria-hidden="true" />导入预设包后提示缺 LoRA？</dt>
          <dd>预设包只包含配置，不含第三方模型权重。你可以直接用无 LoRA 的 <code>raw</code> 档或跨媒介画风，也可以在画风卡片里替换成自己的 LoRA。</dd>
        </div>
      </dl>
    </section>

    {onboardingDismissed && <div className="guide-footer">
      <button type="button" className="button" onClick={() => { onReopenOnboarding(); onClose(); }}>
        <CheckCircle2 size={14} aria-hidden="true" />在创作页重新显示新手起步卡</button>
    </div>}
  </Dialog>;
}
