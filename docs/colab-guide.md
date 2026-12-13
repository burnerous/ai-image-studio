# Google Colab 远程 GPU 接入指南（无需 `colab-monitor`）

> 第一次使用本插件？建议先花 2 分钟看一遍 [零基础上手指南](getting-started.md)，了解面板的 4 个核心概念与 3 条使用路线。

AI Image Studio 的远程 Colab 方案**不依赖任何第三方 Colab 自动化插件**。你只需在 Google Colab 中运行仓库内置的脱敏启动笔记本 `plugin-bundle/notebooks/Krea2-Boot.ipynb`，通过临时 HTTPS 隧道将 ComfyUI 暴露给本地的 `http_comfy` 后端即可直连出图。

---

## 1. 准备工作

1. **Google Colab 账号**：推荐使用 **L4（24 GB 显存）** 或 **A100（40/80 GB 显存）** 运行 Krea-2 推理；T4 仅适合轻量底模或较低分辨率测试。
2. **Google Drive 存储空间**：存放 Krea-2 官方核心权重约需 **20 GB** 空间，另预留空间给可选风格/角色 LoRA。
3. **打开笔记本**：
   - **最快方式**：在 AI Image Studio 面板顶部将执行后端切换为预置的 **`Colab ComfyUI（Cloudflare 隧道）`**，直接点击 **「打开启动页」** 即可通过 GitHub 一键在 Google Colab 中打开 `Krea2-Boot.ipynb`（建议点 Colab 菜单「文件 → 在云端硬盘中保存一份副本」以便长期复用）。
   - **手动方式**：也可将仓库内的 `plugin-bundle/notebooks/Krea2-Boot.ipynb` 上传到你的 Google Drive（例如 `MyDrive/Krea2-Studio/Krea2-Boot.ipynb`），再在 Google Colab 中打开。

---

## 2. 在 Colab 中启动 ComfyUI 与临时隧道

在 Colab 菜单选择 `代码执行程序 -> 更改运行时类型 -> L4 GPU / A100 GPU`，然后依次运行 Notebook 单元格：

1. **单元格 1 · 挂载 Google Drive**：将模型目录持久挂载至 `/content/drive/MyDrive/Krea2-Studio/models`（下次开机无需重复下载 19 GB 模型）。
2. **单元格 2 · 安装无头 ComfyUI 与算子依赖**：克隆 ComfyUI 并安装 `requirements.txt` 与 `comfy-kitchen`。
3. **单元格 3 · 下载官方核心模型**：从 HuggingFace `Comfy-Org/Krea-2` 断点续传拉取核心权重（已存在会自动跳过），并打印可选 LoRA 目录清单。
4. **单元格 4 · 启动 ComfyUI 与 `cloudflared` 临时隧道**：
   - 使用 `--fast fp8_matrix_mult cublas_ops` 启动 ComfyUI（避免在 L4 24 GB 上因裸 `--fast` 开启 CUDA Graphs 导致 4K 超分阶段显存溢出）。
   - 启动免注册的 `cloudflared tunnel --url http://127.0.0.1:8188`，控制台会打印类似如下的临时地址：
     ```text
     https://random-words-example.trycloudflare.com
     ```

---

## 3. 填入 AI Image Studio 面板

1. 在 Antigravity 中打开 **AI Image Studio** 面板，切换到 **管理（Manage） -> 后端与路径**。
2. 编辑预置的 **Colab ComfyUI（Cloudflare 隧道）** 后端（类型为 `http_comfy`，默认已启用）：
   - 将 **服务地址（`base_url`）** 从占位地址更新为 Colab 控制台打印的 `https://*.trycloudflare.com` 地址。
   - 可选：若你在 Google Drive 保存了自己的笔记本副本，可将副本的 Colab 浏览器地址覆盖填入 **启动页链接（`launch_url`）**，以后可直接点面板顶部「打开启动页」一键跳回你自己的笔记本（默认已指向本仓库公开版 `Krea2-Boot.ipynb`）。
   - 保存后在面板顶部切换当前活动后端为 **Colab ComfyUI（Cloudflare 隧道）**；此时顶部会自动展示 **「就绪检查清单」**，若提示 `输出目录不可用`，直接点 **「一键创建目录」** 或改为本机已有文件夹即可。
3. 在 **管理（Manage） -> 内置预设包** 中点击 **导入预设包** 加载 **Krea-2 进阶预设包**（不会自动下载模型，仅写入 Krea-2 引擎、工作流与画风定义）。
4. 回到 **创作下单台（Create）**：
   - 按检查清单点 **「一键切到 Krea-2 无 LoRA 工作流」**（或手动选择 **`Krea 2 Turbo 标准 API（无 LoRA）`** / `krea2_raw`）；注意不要停留在默认的通用示例工作流 `starter_t2i`（该示例引用了 SD 1.5 checkpoint，Colab 笔记本只拉取 Krea-2 权重）。
   - 点击面板顶部的 **在线探测**：本机 MCP Server 会发起一次 5 秒只读健康探测（`GET /system_stats`），确认 ComfyUI 已在线就绪（清单完成后会自动收起）。
   - 任选一个零 LoRA 画风（提供 `prompt_guide` 润色指导），输入构想并下单，即可直连 Colab ComfyUI 出图、自动下载成品 PNG 与 `_meta.json` 到你的本地输出目录。

---

## 4. 安全提醒与费用控制

- **请勿公开分享临时隧道 URL**：`trycloudflare.com` 临时链接默认无额外登录密码，谁拿到链接谁就能向你的 ComfyUI 提交任务。该链接仅在当前 Colab 会话期间有效，停止运行时即失效。
- **出图结束记得关机**：在 Colab 页面点击「代码执行程序 -> 断开连接并删除运行时」，避免 L4/A100 持续消耗计算单元（CU）。
- **导入自定义 LoRA**：将 `.safetensors` 放进 Google Drive 的 `Krea2-Studio/models/loras/` 对应子目录后，ComfyUI 会热识别新文件，无需重启服务；接着在面板 **管理（Manage） -> 画风卡片** 中勾选 **「覆盖工作流 LoRA」** 并填入相对 `models/loras/` 的路径（如 `Krea/my_style.safetensors`）即可生效。自定义风格与角色 LoRA 的完整接入步骤（含 Colab 角色卡片扫描说明）见 [模型与 LoRA 来源清单](model-sources.md) 第 4 节。
