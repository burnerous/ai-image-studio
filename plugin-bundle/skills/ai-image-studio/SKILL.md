---
name: ai-image-studio
description: 打开 AI Image Studio 工作台，处理 studio_order_v1 下单、studio_backend_action_v1 后端指引，以及提示词配方、ComfyUI API 工作流和可选 Krea-2 进阶画风。
---

# AI Image Studio

用户要求打开工作台时调用 `open_studio`。面板负责选配、管理和检索，Agent 负责润色提示词、执行用户选定的后端并检查成品。

## 执行边界

- 绝不擅自启停或修改用户未在 `backends` 中显式配置的本机 ComfyUI 实例。只向用户已启用并选定的端点发请求，不自动切换后端。
- 所有作品保存至 `settings.output_dir`。仅在确实需要写入时创建该目录；本地 LoRA 或 K2 插件路径留空表示不扫描、不调用。
- 本机运行 Python 脚本用 `python -X utf8`，读写 JSON 用 UTF-8。不要把未经核实的 GPU 状态、燃耗、下载或图片生成报告为成功。

## 订单与提示词

1. 收到 `studio_order_v1` 或用户直接指定画风时，先调用 `get_studio_config`，核对后端、引擎、工作流和画风。若工作流 ID 在 `omitted_workflow_ids` 中，调用 `studio_get_workflow` 传入该 ID 取回完整记录。遇到 `inline_image` 时，请用户改用文件引用后重新导入，不猜测节点映射。
2. 仅当 `pre_gen_ask` 为真时，询问 2–3 个简短的造型、光影或构图问题。若 `studio_order_v1` 显式提供 `seed`（含 `0` 的安全整数），固定使用该种子；未提供 `seed` 时每次生成使用新的随机种子（不沿用导入示例图中的静态种子）。若提供 `negative_prompt`，写入可编辑负向文本节点或在 `manual` 配方中如实输出；若工作流采用 `ConditioningZeroOut` / `cfg=1` 无可编辑负向文本槽，向用户明确说明该负向词未生效并在归档元数据中保留原始文本。结合用户要求、`style.prompt_guide`、角色触发词和工作流，按主体 → 镜头 → 光线 → 背景 → 色调 → 风格写英文；多角色按左右位置分别描述发色、瞳色、服装和动作。未要求时不加字、签名或水印。逆光可用柔和面部补光；海报标题尽量用明确的短词。
3. `workers/k2_prompt_cli.py` 是可选词库工具，仅当 `settings.k2_plugin_dir` 非空且目录存在时才调用，传入 `--plugin-dir`。未配置或工具不可用时直接按画风指南润色。
4. **manual（默认）**：只交付可复制的英文正向/负向提示词、画幅尺寸、种子、采样和 LoRA 配方；不探活、不提交图片任务、不创建虚假图片条目。第三方权重只列需求。交付后用 1 句话简短提示用户：可将提示词直接复制到即梦、Midjourney、网页 ComfyUI 等外部生图工具使用；若想在本工作台直接出图，可在面板顶部切换本地 ComfyUI 或 Google Colab 后端。

## ComfyUI 与 Colab

- **Colab 一键直连（`colab_direct`）**：用户已在面板启动并显示就绪时，从 `get_studio_config` 的 `colab_active_endpoints[backend.id]` 读取本次活跃的本地认证 WS 桥接地址（`http://127.0.0.1:<端口>`）或临时隧道地址作为 `base_url` 提交 ComfyUI 请求；未启动或不在 `colab_active_endpoints` 中时，请用户在面板点击「一键启动」，不猜测端口。
- **通用 HTTP**：启用并选择一个 `http_comfy` 后端。用 `/object_info/CheckpointLoaderSimple` 检查通用示例所选 checkpoint；若服务器没有示例文件，使用用户确认的兼容文生图 checkpoint，或在管理页编辑/导入该服务器的 API 工作流。六个入门风格都可使用同一个零 LoRA 示例。
- **Colab HTTP**：将随包的 `notebooks/Krea2-Boot.ipynb` 打开到自己的 Colab，选择 GPU 后运行四个单元。把最后打印的临时 `https://*.trycloudflare.com` 填入 Colab HTTP 后端的 `base_url`；可将自己的 Colab 笔记本地址填入 `launch_url`，用于启动或停机。不要分享隧道地址或包含它的笔记本输出；用完停止最后一个单元，并在 Colab 断开并删除运行时。每次重启隧道都要更新地址。
- **旧版 `colab_drive`**：保留读取旧注册表的兼容性，不尝试自动挂盘、上传或操作运行时。请用户手动运行上述笔记本并切到 `http_comfy`，或使用其已配置的独立后端。
- **`studio_backend_action_v1`**：调用 `get_studio_config` 核对目标仍是当前已启用后端；不一致就请用户刷新。HTTP 状态用只读探活，不把 HTTP 不通等同于 GPU 已停机。启动、停止和燃耗由用户在对应宿主机或 Colab 页面处理；仅对确认的状态调用 `update_backend_status`。
- **`cloud_api`**：仅按已配置服务的文档和凭据方式调用，不把本地密钥写进配方或画廊元数据。

## HTTP 提交流程

1. 对 Krea-2，先用「Krea 2 Turbo 标准 API（无 LoRA）」快速验证底模。模板 `raw` 指零风格 LoRA 档，不是另一个 RAW 权重；仍使用该包的 Turbo 引擎。白垩光与先锋海报按模板的 `enable_trigger` 添加触发词，极光旧梦优先描述暖金逆光、柔光晕与胶片颗粒。
2. 提交前用各节点的 `/object_info/<节点名>` 核实服务端允许的文件名：`UNETLoader.unet_name`、`CLIPLoader.clip_name`、`VAELoader.vae_name`、`CheckpointLoaderSimple.ckpt_name` 和 `LoraLoader.lora_name`（面板「模型预检」已同步的清单会保存在 `remote_inventory` 中，但实际写入 API 图时仍须以服务端返回的原始分隔符为准）。比较时统一斜杠，但匹配后必须将返回的原始文件名（包含 Windows 反斜杠等确切分隔符）写入 API 图，再提交 `POST /prompt`；不要提交比较用的规范化字符串，也不要用同名文件盲替。
3. 解析实际使用的 LoRA（画风覆盖或工作流默认，加上用户选择的角色 LoRA）。没找到时列出缺失文件，征得用户同意后改用 `raw` 或零 LoRA 标准 API；明确说明哪些角色或风格效果不再保留。安装预设包不会安装权重，不自动上传本地 LoRA。
4. `comfy_api` 按 `node_mapping` 修改提示词、画幅、种子（遵循 `seed_field`）与保存前缀。Krea-2 模板按注册表字段组装 API 图，内置默认模板可在本机使用 `workers/colab_krea2_worker.py` 的 `build_api_prompt` 构图（只用构图函数，不调用旧版远程启动或生成函数）。先验证模型路径、节点、LoRA 链和采样参数；显存不足时先关闭二段放大或降低分辨率，不把 4K 作为默认保证。
5. 向所选后端的 `POST /prompt` 提交 `{"prompt": graph}`，轮询 `/history/{prompt_id}`，按返回的文件名、子目录和类型通过 `/view` 拉取成品。`base_url` 为 ComfyUI 服务根目录，`system_stats`、`object_info/<节点名>`、`prompt`、`history/{prompt_id}`、`view` 均基于 `base_url` 相对拼接并保留反代子路径前缀（如 `https://host/comfy/` → `https://host/comfy/prompt`）。报告实际完成数量和失败原因，不因提交成功就认定已生成。

## 成品归档

保存 PNG 和同名 `<stem>_meta.json`，记录实际 `workflow_id`、`engine_id`、`style_id`、`preset`、`aspect`、宽高、实际种子（含 `0`）、`loras`、`core_models`、`full_prompt`、用户提供的 `negative_prompt`（如有）和耗时。目视核对人物、构图与文字，再交付文件路径；用户可在作品画廊刷新并复用配方。
