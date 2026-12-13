# 模型与 LoRA 来源清单

> 第一次使用本插件？建议先阅读 [零基础上手指南](getting-started.md)；零显卡或仅使用内置 6 种跨媒介画风时，**无需下载任何模型或 LoRA**。

AI Image Studio 开源仓库**不内置、不再分发任何 `.safetensors` 模型权重文件**。请按需从官方源或原作者发布页自行获取。

---

## 1. 零第三方 LoRA 即可直出的默认画风

首次安装插件后，面板默认内置的 **6 个跨媒介开箱画风**（法式水彩、巴洛克厚涂油画、东亚岩彩工笔、35mm 霓虹胶片、90 年代赛璐珞动画、Risograph 四色丝网印）：

- 在 **`manual` 模式** 下：零模型、零显卡即可产出完整英文提示词与参数清单。
- 在 **`http_comfy`（通用底模或 Krea-2 官方底模）** 下：**不需要任何第三方风格 LoRA**，直接用你的底模或 Krea-2 官方权重即可出图。

---

## 2. Krea-2 官方核心权重（可由脚本自动拉取）

启用「管理 -> 内置预设包 -> **Krea-2 进阶预设包**」后，内含 Studio 配套的 **INT8 标准 API 示例工作流（`krea2_standard_api`）** 与模板档位，核心底模来自官方 HuggingFace 仓库 **[Comfy-Org/Krea-2](https://huggingface.co/Comfy-Org/Krea-2)**（合计约 19 GB）：

| 类别 | HuggingFace 路径 | 推荐放置路径（相对 `models/`） | 约计体积 |
| --- | --- | --- | --- |
| Diffusion UNet | `diffusion_models/krea2_turbo_int8_convrot.safetensors` | `diffusion_models/Krea-2/krea2_turbo_int8_convrot.safetensors` | ~12.6 GB |
| Text Encoder | `text_encoders/qwen3vl_4b_fp8_scaled.safetensors` | `text_encoders/Krea-2/qwen3vl_4b_fp8_scaled.safetensors` | ~4.9 GB |
| VAE | `vae/qwen_image_vae.safetensors` | `vae/Qwen/qwen_image_vae.safetensors` | ~242 MB |

如果你使用仓库自带的 `plugin-bundle/notebooks/Krea2-Boot.ipynb`，单元格 3 会自动从 HuggingFace 断点续传下载以上 3 个官方文件。

---

## 3. 进阶 Krea-2 风格预设所需的第三方 LoRA（可选）

「Krea-2 进阶预设包」中的部分风格档位（如白垩光、极光旧梦、平面海报、Y2K 等）引用了社区风格 LoRA。由于这些 LoRA 属于各自原作者，**请前往 Civitai / LiblibAI / HuggingFace 等模型社区检索原作者发布页自行下载**，放入 ComfyUI 的 `models/loras/Krea/` 目录：

| 预设档位 | 引用的风格 LoRA 文件名 | 已知公开出处 / 缺失时的降级行为 |
| --- | --- | --- |
| `krea2_raw`（跨媒介系列） | **无需任何风格 LoRA** | 直接运行 |
| `krea2_baieguang`（白垩光） | `Krea/wlop_c1-st4000.safetensors`、`Krea/light_c1-st2000.safetensors`、`Krea/Krea2Rella_c1-st8000.safetensors`（[RunningHubAI/rh-krea2-rella-style-lora](https://huggingface.co/RunningHubAI/rh-krea2-rella-style-lora)）、`Krea/KREA_MIDJ_1.safetensors`、`Krea/z3zz4-k2-4_c1-st5000.safetensors`、`Krea/si_(wooupp)_000001000.safetensors` | Agent 会提示缺失文件并允许一键降级至 `raw` 零 LoRA 档或替换为你自己的风格 LoRA |
| `krea2_graphic`（海报 / Y2K） | 上述 `light`、`Krea2Rella`、`KREA_MIDJ_1`、`z3zz4`、`si_(wooupp)` | 同上 |
| `krea2_auroral`（极光旧梦） | `Krea/krea2_auroraNostalgia(极光旧梦)-AURORAL-1.1.safetensors`（[wangyunf/AURORAL-Nostalgia](https://huggingface.co/wangyunf/AURORAL-Nostalgia)） | 同上 |
| `krea2_auroral_hybrid` / `krea2_baieguang_auroral` | 白垩光系 + 极光旧梦组合 | 同上 |

> **提示**：你随时可以在面板 **管理（Manage） -> 画风卡片 / 工作流 & Comfy导入** 中把任意 LoRA 替换为你自己的模型，或直接按下方第 4 节接入自定义 LoRA。

---

## 4. 使用你自己的 LoRA（完整接入步骤）

如果你不想收集上方的第三方风格 LoRA，导入 Krea-2 预设包后可直接基于 **`raw`（原生纯净档）** 或 **`Krea 2 Turbo 标准 API（无 LoRA）`** 新建/修改画风，挂上自己的风格或角色 LoRA 即可。

### 4.1 接入自定义风格 LoRA

1. **放置模型文件**
   - **本地 ComfyUI**：放入 ComfyUI 的 `models/loras/`（支持子目录，例如 `models/loras/Krea/my_style.safetensors`）。
   - **Google Colab**：上传至 Google Drive 的 `MyDrive/Krea2-Studio/models/loras/`（例如 `Krea/my_style.safetensors`）。ComfyUI 会热识别新文件，无需重启服务。
2. **在 Studio 面板绑定路径与权重（二选一）**
   - **按画风绑定（推荐）**：打开 **管理（Manage） -> 画风卡片** -> 新建画风或编辑已有画风 -> 勾选 **「覆盖工作流 LoRA」** -> 点击 **「添加 LoRA」** -> 填写**相对 `models/loras/` 的路径**（例如 `Krea/my_style.safetensors`，**不要填本机绝对路径**；Colab / Linux 环境区分大小写）并调节模型/CLIP 强度。若你的 LoRA 需要触发词，顺手写入 **「提示词风格指引」**（替换旧模板 LoRA 时可取消 **「启用工作流触发词」** 以避免带上旧触发词）。
   - **按工作流绑定**：打开 **管理（Manage） -> 工作流 & Comfy导入**，编辑模板工作流的 LoRA 列表，或直接导入 ComfyUI 导出的自带 `LoraLoader` 节点的 `workflow_api.json`。
3. **下单生效**
   - 下单时 Agent 会先查询 ComfyUI `/object_info/LoraLoader` 核对服务端是否存在对应路径，再自动注入工作流。

### 4.2 接入自定义角色 LoRA（创作页带封面卡片选人）

如果你想在 **创作下单台（Create）** 以带封面图的卡片形式浏览并点选角色 LoRA，请按以下两步配置：

1. **配置本机扫描目录**：打开 **管理（Manage） -> 后端与路径 -> 路径与默认值**，填写 **本地 LoRA 目录（`local_loras_dir`）**（留空则自动跳过扫描，不会报错）。
2. **按约定整理目录结构**：

```text
<local_loras_dir>/
└── 角色lora/                    # 也支持直接把 local_loras_dir 指向角色目录
    └── <分类名>/
        ├── character_a.safetensors
        ├── character_a.webp     # 可选预览图（支持 .webp / .png / .jpg / .preview.png）
        ├── character_a.txt      # 可选触发词文本
        └── character_a.metadata.json  # 可选 Civitai/LoRA Manager 元数据
```

> **Colab 远程用户注意事项**：面板中的角色卡片列表**仅扫描本机的 `local_loras_dir`**，不会自动扫描远端 Google Drive。若你使用 Colab 远程推理，请同时确保 Google Drive 的 `MyDrive/Krea2-Studio/models/loras/角色lora/<分类名>/` 下存在同相对路径的 `.safetensors`：
> - **推荐方式**：安装 Google Drive 桌面客户端将云端硬盘挂载到本机，再把 `local_loras_dir` 直接指向同步目录里的 `Krea2-Studio/models/loras`（一次放置，两端路径天然一致）。
> - **不装桌面同步时**：可在本机保留同相对路径结构用于卡片预览与触发词读取；或干脆留空 `local_loras_dir`，直接将角色 LoRA 路径填入画风的 **「覆盖工作流 LoRA」** 中使用。
