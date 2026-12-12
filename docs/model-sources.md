# 模型与 LoRA 来源清单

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

> **提示**：你随时可以在面板 **管理（Manage） -> 工作流 / 画风** 中把任意 LoRA 替换为你自己收藏的模型，或删除不需要的 LoRA 条目。

---

## 4. 本地角色 LoRA 扫描目录约定（可选）

如果你想在 **创作下单台（Create）** 浏览本地角色 LoRA 与预览图，只需在 **管理 -> 设置** 中填写 `local_loras_dir`（不填写则自动跳过扫描，不会报错）。

推荐目录结构：

```text
<local_loras_dir>/
└── 角色lora/                    # 也支持直接把 local_loras_dir 指向角色目录
    └── <分类名>/
        ├── character_a.safetensors
        ├── character_a.webp     # 可选预览图（支持 .webp / .png / .jpg / .preview.png）
        ├── character_a.txt      # 可选触发词文本
        └── character_a.metadata.json  # 可选 Civitai/LoRA Manager 元数据
```
