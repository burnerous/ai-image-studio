# Google Colab 远程 GPU 接入指南（一键直连 + 手动隧道备用）

> 第一次使用本插件？建议先花 2 分钟看一遍 [零基础上手指南](getting-started.md)，了解面板的 4 个核心概念与 3 条使用路线。

AI Image Studio 现提供两种 Google Colab 接入方式：
- **方式 A（推荐）：面板一键直连（`Colab ComfyUI（一键直连）`）** — 直接在 Antigravity 面板里一键登录 Google、选 GPU、看 CU 余额、自动启动 ComfyUI，默认通过本地 **认证 WebSocket 隧道** 通信，**零公网 URL 暴露**，也不用自己去 Google Cloud Console 配置 OAuth 应用。
- **方式 B（备用 / 零 Python 依赖）：手动笔记本 + Cloudflare 临时隧道（`Colab ComfyUI（Cloudflare 隧道）`）** — 手动运行随包 `Krea2-Boot.ipynb` 并回填 `trycloudflare.com` 临时地址。

---

## 方式 A（推荐）：面板一键直连

### 1. 准备工作

1. **安装 `uv`（按需、仅一次）**：一键直连模式通过 `uv` 按需调用 Google 官方开源包 `google-colab-cli>=0.8.1,<1.0.0`（Apache-2.0）；其余后端保持纯 Node.js 零 Python 依赖。
   - **Windows PowerShell**：
     ```powershell
     powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
     ```
   - **macOS / Linux**：
     ```bash
     curl -LsSf https://astral.sh/uv/install.sh | sh
     ```
2. **Google Colab 账号**：推荐使用 **L4（24 GB 显存）** 或 **A100（40/80 GB 显存）** 运行 Krea-2；也支持 **T4** 和 **CPU（仅用于低成本冒烟测试）**。
3. **Google Drive 存储空间**（可选）：使用 Drive 持久化缓存 Krea-2 官方权重约需 **20 GB** 空间；也支持改用已授权的 `rclone.conf` 或公开 HuggingFace 直拉到 Colab 临时 SSD。
4. **代理配置（如所在网络需代理访问 Google）**：在「运行抽屉 → 运行设置与维护」填写 **不含凭据的 HTTP(S) 代理地址**（例如 `http://127.0.0.1:7897`）并保存，登录、建机、内核连接和 WebSocket 隧道会自动复用该代理。

### 2. 登录与一键启动

1. 在 AI Image Studio 面板顶部将执行后端切换为 **`Colab ComfyUI（一键直连）`**。
2. 若面板显示「需先安装 uv」，按抽屉指引安装后点击 **「重新检测 uv」**。
3. 点击 **「登录 Google」 → 「一键登录 Google」**：
   - 首次调用会自动拉取 `google-colab-cli` 组件（约 **30–60 秒，仅一次**）。
   - 浏览器完成 Google 登录后会自动回跳；若本地回调未完成，也可将回调网址或授权码粘贴到抽屉输入框点「完成登录」。
4. 回到顶部控制栏，选择 **GPU**（L4 / A100 / T4 / CPU）和环境（`Krea-2`），点击 **「一键启动」**。
5. **首次挂载 Google Drive 授权**：
   - 若提示 **「待授权 · Drive 授权暂停」**，点 **「查看授权选项」 → 「打开官方授权页」**，在浏览器选择与插件**相同**的 Google 账号完成授权（看到 `Please close this tab / window.` 即表示授权完成）。
   - 回到抽屉点击 **「已完成授权，重试挂载 Drive」**，等待抽屉进度推进至 `STUDIO_STAGE: drive_auth_ok` → `STUDIO_STAGE: comfyui_repo` → `STUDIO_STAGE: start_comfyui`，状态变为绿色 **「已就绪」** 即可出图。
   - 也可以在授权暂停界面直接改选 **「改用已授权 rclone 备用继续」** 或 **「改用公开 HF 模型直拉继续」**。
6. 若尚未导入 Krea-2 预设包，前往 **管理 → 内置预设包** 导入 **Krea-2 进阶预设包**，并将工作流切到 **`Krea 2 Turbo 标准 API（无 LoRA）`**（或任一零 LoRA 画风）。

### 3. 日常运维与多账号

- **传输方式切换**：默认 **认证 WS 隧道（零公网暴露）**，无需重开机器即可在抽屉中切换到 **自动 Cloudflare 隧道兜底（公网）**。
- **重启 ComfyUI**：抽屉提供「重启 ComfyUI（不销毁机器）」，适合更新配置后快速重启。
- **多账号切换**：支持保存多个 Google 账号（仅在停机状态下切换或移除）。
- **空闲自动关机**：默认 `30` 分钟无任务自动停止 ComfyUI 并尝试释放 Colab 运行时（设为 `0` 可关闭）。
- **实时脱敏日志**：抽屉内可一键复制脱敏后的阶段进度与错误日志，所有 token 均已自动掩码。

---

## 方式 B（备用）：手动笔记本 + Cloudflare 临时隧道

如果你不想安装 `uv`，可以继续使用随包脱敏启动笔记本 `plugin-bundle/notebooks/Krea2-Boot.ipynb`：

1. 在面板顶部切换到 **`Colab ComfyUI（Cloudflare 隧道）`**，点击 **「打开启动页」** 在 Colab 中打开 `Krea2-Boot.ipynb`（建议「文件 → 在云端硬盘中保存一份副本」）。
2. 在 Colab 选择 `代码执行程序 -> 更改运行时类型 -> L4 GPU / A100 GPU`，依次运行 4 个单元格：
   - **单元格 1**：挂载 Google Drive 至 `/content/drive/MyDrive/Krea2-Studio/models`。
   - **单元格 2**：克隆无头 ComfyUI 并安装 `requirements.txt` 与 `comfy-kitchen`。
   - **单元格 3**：从 HuggingFace `Comfy-Org/Krea-2` 断点续传拉取核心权重（已存在自动跳过）。
   - **单元格 4**：以 `--fast fp8_matrix_mult cublas_ops` 启动 ComfyUI 与 `cloudflared tunnel --url http://127.0.0.1:8188`，控制台会打印：
     ```text
     https://random-words-example.trycloudflare.com
     ```
3. 回到面板 **管理 → 后端与路径**，编辑 **`Colab ComfyUI（Cloudflare 隧道）`** 将 `base_url` 替换为该临时地址并保存；点击顶部 **在线探测** 变绿即可出图。

---

## 安全与费用控制

- **凭据本地加密隔离**：一键直连模式的 Google OAuth 令牌与可选 `rclone.conf` 仅加密保存在 `${PLUGIN_DATA}/colab_secrets.json`（Windows DPAPI / POSIX `0o600`），**不读写系统全局 `colab` CLI keyring**，也不向 Agent 模型上下文暴露任何令牌。
- **不公开分享临时隧道 URL**：如使用 `cloudflared` 兜底或手动笔记本，临时链接默认无密码，停止运行时即失效。
- **用完及时释放算力**：一键直连模式直接点面板红色 **「停止算力」**（或依赖空闲自动关机）；手动笔记本模式请在 Colab 菜单点「代码执行程序 -> 断开连接并删除运行时」，避免持续消耗 CU。
- **导入自定义 LoRA**：将 `.safetensors` 放入 Drive 的 `Krea2-Studio/models/loras/` 对应子目录后，按 [模型与 LoRA 来源清单](model-sources.md) 第 4 节在面板勾选 **「覆盖工作流 LoRA」** 即可生效。
