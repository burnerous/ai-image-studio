# AI Image Studio — Antigravity 原生 MCP App 插件

一个面向 **Antigravity** 的跨平台可视化 AI 出图工作台（支持侧边栏 `aux_pane` 与全屏 `global` 入口），采用 **分层开箱架构**：

- **零显卡开箱即用**：默认激活 `manual`（提示词与配方模式），内置 **6 个零第三方 LoRA 跨媒介画风**与轻量原创 WebP 封面；刚装完 10 秒内就能预览完整画廊并产出润色后的英文长提示词与参数清单。
- **任意 ComfyUI / 云端直连**：支持接入本地/远端 `http_comfy`（内置 2 套标准 `workflow_api.json` 示例并支持任意 ComfyUI API 工作流导入与节点映射）、`cloud_api`，以及**不依赖 `colab-monitor`** 的 Google Colab + `cloudflared` 临时 HTTPS 隧道方案。
- **可选 Krea-2 进阶预设包**：在面板 **管理（Manage） -> 内置预设包** 中一键导入完整 Krea-2 工作流与高级画风（白垩光、极光旧梦、先锋海报、Y2K 等），支持缺失第三方 LoRA 时自动提示清单或降级至 `raw` 档。
- **本地作品画廊（Gallery）**：浏览成品 PNG 与同名 `_meta.json` 配方详情，支持一键复用同款参数或存为自定义画风卡片。

---

## 环境要求

- **Node.js**：`^22.15.0 || ^24.0.0 || >=26.0.0`（支持 Windows / macOS / Linux；请确保 Antigravity 宿主进程的 `PATH` 中 `node` 也满足该版本范围）
- **npm**：`>= 10`
- **Antigravity** 客户端

> 若本机环境缺失 `sharp` 平台原生二进制，插件会自动对原始体积在 **487 KB 以内**（对应 650 KB Base64 预算，涵盖全部内置 WebP 封面）的图片启用直读降级，不会崩溃。

---

## 快速安装（Windows / macOS / Linux）

```bash
# 1. 克隆仓库并安装依赖
git clone https://github.com/burnerous/ai-image-studio.git
cd ai-image-studio
npm install

# 2. 一键校验环境、构建并部署至 Antigravity 全局插件目录 (~/.gemini/config/plugins/ai-image-studio)
npm run setup
```

`npm run setup` 支持以下可选参数：

```bash
# 指定自定义部署目录
node scripts/setup.mjs --target=/path/to/plugin

# 跳过构建直接部署（仅当已运行过 npm run build）
node scripts/setup.mjs --skip-build
```

安装完成后：
1. 重载或重启 **Antigravity**；
2. 在插件管理器中确认启用 **AI Image Studio**；
3. 直接对 Agent 说：**「打开 AI Image Studio 可视化出图工作台」**。

> Windows PowerShell 用户也可以使用 `.\scripts\install-global.ps1 -Refresh` 在部署后尝试热重载 MCP Server。

---

## 为什么刚装完和演示截图不一样？（3 步配出同款 Colab 后端）

开源版默认激活 **提示词与配方模式（`manual`）** 以便零显卡直接体验，同时**已内置同款 `Colab ComfyUI（Cloudflare 隧道）` 后端**（不含作者私人 Google Drive 链接与私有模型权重）。想配出和演示一致的远程出图体验，只需 3 步：

1. **设置本机输出目录**：切换非 `manual` 后端时若看到 `⚠️ 输出目录不可用`，请到面板 **管理 -> 后端与路径**，将 `output_dir` 改为本机已存在的文件夹（或先手动新建默认的 `~/Pictures/AI-Image-Studio`）。
2. **一键打开 Colab 并填入隧道地址**：
   - 在顶部「执行后端」下拉框选择 **`Colab ComfyUI（Cloudflare 隧道）`**，点击面板顶部 **「打开启动页」** 直接在 Google Colab 中打开仓库内置的 `Krea2-Boot.ipynb`（建议点 Colab 菜单「文件 → 在云端硬盘中保存一份副本」持久化，之后也可把你自己的副本链接填进 `launch_url`）；
   - 选择 **L4 / A100 GPU** 依次运行 4 个单元，复制最后打印的 `https://*.trycloudflare.com` 地址，填入 **管理 -> 后端与路径 -> Colab ComfyUI（Cloudflare 隧道）** 的 `base_url` 保存，再点 **在线探测** 变绿即可。
3. **首次试跑选零 LoRA 工作流**：在 **管理 -> 内置预设包** 导入 **Krea-2 进阶预设包** 后，首次验证请先选 **`Krea 2 Turbo 标准 API（无 LoRA）`**（或 `raw` 档）。`白垩光` / `极光旧梦` 等进阶档依赖第三方风格 LoRA；如果不想单独寻找这些第三方文件，可直接长期使用 `raw` 档，或按 [docs/model-sources.md](docs/model-sources.md) 第 4 节接入你自己的风格/角色 LoRA。

---

## 三种常见使用路线

1. **零显卡 / 快速体验（默认）**
   - 保持默认活动后端为 **提示词与配方模式（`manual`）**，挑选任意内置画风与构想并下单，Agent 会结合对应画风的 `prompt_guide` 输出高质量英文提示词与参数清单。
2. **连接本地或自建 ComfyUI（`http_comfy`）**
   - 在面板 **管理 -> 后端** 中启用 `本地 / 远端 ComfyUI HTTP API` 并填入服务地址（如 `http://127.0.0.1:8188`）；
   - 点击顶部 **在线探测** 进行 5 秒只读健康探测；
   - 在 **管理 -> 工作流** 中可直接使用内置的 `generic_t2i_api` 示例，或导入任意从 ComfyUI 导出的 `workflow_api.json`（插件自动推断提示词、宽高、Seed、LoRA 链与保存节点）。
3. **使用 Google Colab 远程 GPU（无需 `colab-monitor`）**
   - 在面板顶部选择预置的 **`Colab ComfyUI（Cloudflare 隧道）`**，点 **「打开启动页」** 直接在 Colab（推荐 L4 / A100）中打开 `Krea2-Boot.ipynb` 并运行；
   - 复制控制台打印的 `https://*.trycloudflare.com` 临时地址填入该后端的 `base_url` 即可直连出图；
   - 详细步骤见 [Google Colab 接入指南](docs/colab-guide.md)。

---

## 内置资产与扩展文档

| 路径 | 说明 |
| --- | --- |
| `plugin-bundle/assets/covers/` | 6 张原创无 IP 轻量 WebP 封面图（总计 ~351 KB） |
| `plugin-bundle/workflows/` | 标准 `generic_t2i_api.json` 与 `krea2_standard_api.json` 示例工作流 |
| `plugin-bundle/notebooks/Krea2-Boot.ipynb` | 脱敏 Colab 启动笔记本（挂 Drive + 拉 Krea-2 官方权重 + ComfyUI + `cloudflared` 隧道） |
| `plugin-bundle/workers/` | `presets.json`、`colab_krea2_worker.py` 与可选词库工具 `k2_prompt_cli.py` |
| [docs/colab-guide.md](docs/colab-guide.md) | Google Colab 无外部插件直连指南与安全/费用提示 |
| [docs/model-sources.md](docs/model-sources.md) | 官方核心模型自动拉取说明、第三方 LoRA 来源清单与自定义风格/角色 LoRA 接入步骤 |
| [docs/prompt-guide.md](docs/prompt-guide.md) | 六段式提示词结构、跨媒介写法、双角色防串色与 L4 4K 显存调参笔记 |

---

## 目录结构

```text
├── packages/
│   ├── server/          # TypeScript MCP Server (@modelcontextprotocol/server + zod + sharp)
│   └── ui/              # React 19 + @modelcontextprotocol/ext-apps + Vite Singlefile (app.html)
├── plugin-bundle/       # plugin.json、mcp_config.json、SKILL.md、内置封面、工作流、Notebook 与 Worker
├── scripts/             # 跨平台 setup.mjs、deploy-global.mjs 与 Windows install-global.ps1
├── docs/                # 公开用户指南（Colab、模型清单、提示词与调参笔记）
└── LICENSE              # MIT License
```

---

## 开发与验证

```bash
npm run typecheck   # 全量 TypeScript 校验
npm run build       # 构建 UI 单文件与 MCP Server 产物
npm test            # 运行全部单元测试、打包测试与隔离部署测试
```

- **UI 热预览**：设置环境变量 `AI_STUDIO_APP_HTML` 指向 `packages/ui/dist/app.html`，执行 `npm run build:ui` 后重开面板即可刷新。
- **数据目录**：默认使用 Antigravity 原生 `${PLUGIN_DATA}`（可通过 `--data-dir` 或 `AI_STUDIO_DATA_DIR` 覆写），默认输出目录为 `~/Pictures/AI-Image-Studio`，`local_loras_dir` 与 `k2_plugin_dir` 均为可选字段。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。仓库不包含任何模型权重（`.safetensors`），所有底模与社区 LoRA 请遵循各自原作者的许可协议获取与使用。
