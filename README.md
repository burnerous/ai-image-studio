# AI Image Studio — Antigravity 可视化 AI 出图工作台

在 **Antigravity** 中既可以像点菜单一样「傻瓜式一键出图」（选画风、定比例、写一句中文想法，交给 Agent 自动润色英文提示词并直连 **本地 ComfyUI** 或 **Google Colab** 出图归档），也从 **v1.0.0** 起内置了专业级 **ComfyUI 可视化工作流画布**（实时节点进度、潜空间预览、连线编辑与分组管理）。

> [!IMPORTANT]
> **安装前先了解一件事**：本插件是**可视化工作台**，**本身不自带免费显卡，也不内置大模型文件（`.safetensors`）**。
> - **没有显卡也能马上用**：默认「提示词与配方模式」开箱即用，10 秒即可生成可直接复制到即梦、Midjourney、Nano Banana、网页 ComfyUI 等工具的高质量英文长提示词与参数清单。
> - **想直接在面板里出图**：连接你自己运行的本地 ComfyUI，或使用内置的 **Google Colab 一键直连**（点击登录即可自动建机、挂载 Drive 并启动，无需手动开浏览器复制临时隧道；也保留 `Krea2-Boot.ipynb` 手动隧道作为备用），成品自动归档到本地作品画廊。

👉 **第一次用？强烈建议直接阅读保姆级图文流程：[零基础上手指南（docs/getting-started.md）](docs/getting-started.md)**（含工作原理图、概念关系图、3 条路线分步清单与踩坑 FAQ）。

---

## 三种玩法一览（先看看你适合哪一种）

| 玩法路线 | 需要独立显卡吗？ | 能做什么 | 上手难度 |
| --- | --- | --- | --- |
| **① 零显卡马上试（默认）** | 不需要 | 选内置 6 种跨媒介画风 + 写一句中文想法 → 输出专业英文提示词与参数清单，复制到其他生图工具即可用 | ⭐ 10 秒上手 |
| **② 连接本地 ComfyUI** | 需要本机/局域网已有 ComfyUI | 启用 HTTP 后端并探测连通，直接用内置工作流或导入你自己的 `workflow_api.json` 出图 | ⭐⭐ 2 分钟配通 |
| **③ Google Colab 云端 GPU（推荐一键直连）** | 不需要本地显卡（需 Colab + Drive） | 面板内一键登录 Google、选 L4/A100/T4/CPU、实时看 CU 余额，走认证 WS 隧道零公网暴露直连 Krea-2 出图（也保留手动 `Krea2-Boot.ipynb` 兜底） | ⭐⭐ 1 分钟配通 |

---

## v1.0.0 新增：ComfyUI 可视化工作流画布（专业模式）

顶部导航新增第 4 个常驻标签页 **「工作流画布」**，零破坏兼容既有画风卡片、角色 LoRA 与多后端体系：

- **实时执行与潜空间预览**：直接运行 / 中断工作流（成品与 `_meta.json` 自动归档到作品画廊），高亮正在执行的节点并显示步数进度条；在节点卡片底部与左下角浮动窗实时显示潜空间预览图（支持本地 HTTP 与 Colab `ws_tunnel`）。
- **节点连线与参数编辑**：支持双击空白或 `Shift+A` 搜索新增节点、拖拽连线与端口类型校验、右侧检查器改参、节点旁路（Bypass）以及完整撤销 / 重做。
- **内置模板零破坏适配**：`template` 模板档以只读方式实时展开查看，点击即可一键克隆为可自由编辑的 `comfy_api` 节点图（布局独立存于 `workflow_layouts.json`，不污染注册表与启动预算）。
- **分组、多选与快捷键**：支持 `Shift+点击` 多选、`Ctrl+G` 建分组（6 色主题、拖动带动成员、`Alt+拖动` 仅移框）、点击画布激活滚轮缩放（不抢页面滚动）及 `?` 快捷键速查表。
- **PNG / UI JSON 双向互通**：支持从 ComfyUI 成品 `.png` 提取工作流，导入导出标准 `workflow.json` 与 `workflow_api.json`（保留坐标与分组），右上角提供「打开原版 ComfyUI」快捷入口。

👉 详细操作与快捷键见：[工作流画布使用指南（docs/workflow-canvas-guide.md）](docs/workflow-canvas-guide.md)。

---

## 它是怎么工作的？

```mermaid
flowchart LR
    A["AI Image Studio 面板<br/>选画风 / 比例 / 写中文灵感"] --> B["Antigravity Agent<br/>润色英文长提示词 & 校验模型"]
    B --> C["提示词模式（默认）<br/>输出可复制提示词与参数"]
    B --> D["本地 ComfyUI / Google Colab<br/>提交生图 → 成品自动入画廊"]
```

---

## 快速安装（Windows / macOS / Linux）

### 1. 环境要求

- **Antigravity** 客户端
- **Node.js**：`22.15+`、`24.x` 或 `26+`（可在终端执行 `node -v` 核对）
- **npm**：`10+`
- **`uv`（仅「Colab 一键直连」按需需要，可选）**：用于调用 Google 官方开源包 `google-colab-cli`，其余模式（纯提示词、本地 ComfyUI、手动 Colab 隧道）保持纯 Node.js 零 Python 依赖；未安装时面板抽屉会提供一键复制的官方安装命令。

### 2. 克隆并一键部署

```bash
git clone https://github.com/burnerous/ai-image-studio.git
cd ai-image-studio
npm install
npm run setup
```

### 3. 在 Antigravity 中打开工作台

1. 重载或重启 **Antigravity**；
2. 在插件管理器中确认启用 **AI Image Studio**；
3. 直接对 Agent 说：**「打开 AI Image Studio 可视化出图工作台」**。

> Windows PowerShell 用户后续更新代码时，可使用 `.\scripts\install-global.ps1 -Refresh` 部署并尝试热重载 MCP Server。

---

## 打开面板后，怎么迈出第一步？

新安装打开面板时，顶部自带 **「新手起步」** 卡片与右上角常驻 **`? 使用指南`** 抽屉，面板会自动带你走完配置：

1. **零显卡先体验（默认）**：
   - 点「新手起步」里的 **「填入一条示例灵感试试」**（或自己选一张画风卡片 + 写一句想法）；
   - 点击右下角 **「一键输出提示词与配方」**，即可收到润色好的英文长提示词与参数清单。
2. **连接本地 ComfyUI**：
   - 点击 **「画风与工作流管理 → 后端与路径」**，启用 `本地 / 远端 ComfyUI HTTP API`（默认 `http://127.0.0.1:8188`）；
   - 切回创作页选中该后端，按顶部 **「就绪检查清单」** 一键创建输出目录并点 **「在线探测」** 变绿即可出图。
3. **连接 Google Colab 远程出图（推荐：一键直连）**：
   - 在顶部「执行后端」切换为 **`Colab ComfyUI（一键直连）`**（若提示未装 `uv`，按抽屉内的一键复制命令安装后点「重新检测 uv」）；
   - 点击 **「登录 Google」 → 「一键登录 Google」** 完成一次浏览器登录（首次会自动准备 `google-colab-cli` 组件，约 30–60 秒，仅一次）；
   - 选择 GPU（推荐 **L4 / A100**；也支持 T4 或 0 CU 试跑的 **CPU**），点击 **「一键启动」**；若首次挂载 Drive，按黄色提示条在浏览器完成一次官方授权，回到抽屉点 **「已完成授权，重试挂载 Drive」** 即可自动启动 ComfyUI 并建立本地认证 WS 隧道（零公网暴露）；
   - **备用方式（零 Python 依赖）**：仍可切到 `Colab ComfyUI（Cloudflare 隧道）`，手动运行 `Krea2-Boot.ipynb` 并填入临时隧道地址。

---

## 新手最常问的 5 个问题

- **点完按钮只出了英文提示词，怎么没画图？**
  默认是「提示词与配方模式」（零显卡体验）。需要直接出图时，请切换到本地 ComfyUI 或 Colab 后端。
- **提示「输出目录不可用」怎么办？**
  新电脑默认还没建 `~/Pictures/AI-Image-Studio` 文件夹。直接点提示条里的 **「一键创建目录」** 按钮，或在「管理 → 后端与路径」改成已有文件夹。
- **Colab 已就绪 / 在线探测变绿了，为什么生图还报错？**
  Colab 运行环境拉取的是 **Krea-2** 底模，而默认工作流是通用 SD1.5 示例。请先导入 **Krea-2 进阶预设包**，并将工作流切到 **`Krea 2 Turbo 标准 API（无 LoRA）`**（面板检查清单提供一键切换）。
- **导入进阶预设包后，选「白垩光 / 极光旧梦」提示缺 LoRA？**
  预设包不含第三方权重文件。可直接使用零 LoRA 的 6 个跨媒介画风或 `raw` 档，也可按 [docs/model-sources.md](docs/model-sources.md) 自行下载或挂入自己的风格/角色 LoRA。
- **角色区为什么收起来了 / 作品画廊为什么是空的？**
  角色 LoRA 为可选进阶功能，未配置 `local_loras_dir` 不影响使用；画廊仅展示本地/云端后端实际生成的图片，纯提示词模式不会写入画廊。

更多排查详见 [零基础上手指南 · 常见踩坑 FAQ](docs/getting-started.md#5-新手高频踩坑速查faq)。

---

## 完整文档导航

| 文档 | 内容说明 |
| --- | --- |
| [docs/getting-started.md](docs/getting-started.md) | **推荐新手首读**：工作原理图、概念图解、3 条路线手把手教程与 FAQ |
| [docs/workflow-canvas-guide.md](docs/workflow-canvas-guide.md) | **v1.0.0 专业工作流画布指南**：实时预览、节点连线、分组快捷键与 PNG / UI JSON 互通 |
| [docs/colab-guide.md](docs/colab-guide.md) | Google Colab 远程 GPU 接入详解、安全提醒与费用控制 |
| [docs/model-sources.md](docs/model-sources.md) | Krea-2 官方权重说明、第三方 LoRA 清单与接入自定义风格/角色 LoRA 步骤 |
| [docs/prompt-guide.md](docs/prompt-guide.md) | 六段式提示词写法、跨媒介关键词、双角色防串色与 L4 4K 显存调参笔记 |

---

## 开发者与高级配置

<details>
<summary>展开查看：部署参数、目录结构、开发验证与环境细节</summary>

### 部署脚本参数

```bash
# 指定自定义部署目录
node scripts/setup.mjs --target=/path/to/plugin

# 跳过构建直接部署（仅当已运行过 npm run build）
node scripts/setup.mjs --skip-build
```

> 若本机环境缺失 `sharp` 平台原生二进制，插件会自动对原始体积在 **487 KB 以内**（对应 650 KB Base64 预算，涵盖全部内置 WebP 封面）的图片启用直读降级，不会崩溃。

### 内置资产与目录结构

```text
├── packages/
│   ├── server/          # TypeScript MCP Server (@modelcontextprotocol/server + zod + sharp)
│   └── ui/              # React 19 + @modelcontextprotocol/ext-apps + Vite Singlefile (app.html)
├── plugin-bundle/       # plugin.json、mcp_config.json、SKILL.md、内置封面、工作流、Notebook 与 Worker（含 colab_bridge.py）
├── scripts/             # 跨平台 setup.mjs、deploy-global.mjs 与 Windows install-global.ps1
├── docs/                # 公开用户指南（零基础上手、Colab、模型清单、提示词与调参笔记）
└── LICENSE              # MIT License
```

### 开发与验证命令

```bash
npm run typecheck   # 全量 TypeScript 校验
npm run build       # 构建 UI 单文件与 MCP Server 产物
npm test            # 运行全部单元测试、打包测试与隔离部署测试
```

- **UI 热预览**：设置环境变量 `AI_STUDIO_APP_HTML` 指向 `packages/ui/dist/app.html`，执行 `npm run build:ui` 后重开面板即可刷新。
- **数据目录**：默认使用 Antigravity 原生 `${PLUGIN_DATA}`（可通过 `--data-dir` 或 `AI_STUDIO_DATA_DIR` 覆写），默认输出目录为 `~/Pictures/AI-Image-Studio`，`local_loras_dir` 与 `k2_plugin_dir` 均为可选字段。

</details>

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。仓库不包含任何模型权重（`.safetensors`），所有底模与社区 LoRA 请遵循各自原作者的许可协议获取与使用。
