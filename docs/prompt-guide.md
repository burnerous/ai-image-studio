# 提示词与调参实战笔记

本指南沉淀了 AI Image Studio 内置画风背后经过实测的提示词结构、跨媒介描述方法与 ComfyUI 推理调参经验，适用于 `manual` 模式及各类 `http_comfy` / Krea-2 工作流。

---

## 1. 六段式自然语言提示词结构

对于现代自然语言理解较强的底模（如 Krea-2、Flux、Qwen-Image 等），相比堆砌零散标签，按以下固定顺序组织自然语言长句更稳定：

1. **主体（Subject）**：人物或核心物件的外观、姿态、表情、服饰材质与细节。
2. **镜头与构图（Camera & Composition）**：景别（特写 / 半身 / 全身 / 广角）、机位视角、景深与前景遮挡关系。
3. **光线（Lighting）**：主光源方向、逆光轮廓、环境反射、阴影冷暖对比。
4. **背景与环境（Setting）**：空间层次（前景 → 中景 → 远景）、天气、氛围颗粒或水面反射。
5. **色调与影调（Palette）**：主色与点缀色比例、高光与暗部色偏。
6. **媒介与画风（Medium & Style）**：明确指定真实画材或摄影媒介（如冷压水彩纸、厚涂笔触、35mm 胶片颗粒、赛璐珞平涂），避免默认滑向塑料感 3D CGI。

> **实用小技巧**：
> - **逆光人脸防发黑**：在强逆光或高对比场景末尾补一句柔和的面部反射补光（如 `gentle warm reflected fill light across the face keeping eyes and expression crisp and legible`）。
> - **禁用意外文字**：除非用户明确要求海报标题，否则末尾显式说明无文字、无签名、无水印。

---

## 2. 跨媒介零 LoRA 风格写法要点

- **法式水彩与钢笔淡彩**：强调 `cold-pressed textured cotton watercolor paper`、`fine dip-pen ink contours`、`wet-on-wet pigment blooms` 与 `broad untouched paper highlights`。
- **巴洛克厚涂油画**：强调 `dark linen ground`、`warm single-source chiaroscuro`、`layered oil glazes` 与 `thick light-catching impasto`。
- **东亚岩彩工笔**：强调 `gongbi contours on silk`、`powdery azurite and malachite mineral pigments`、`measured negative space` 与 `pale ink-wash mist`。
- **35mm 霓虹胶片**：强调 `shot through rain-beaded glass`、`practical red and green neon`、`tungsten skin tones`、`visible 35mm film grain` 与 `slow-shutter motion streaks`。
- **90 年代赛璐珞动画**：强调 `hand-painted 1990s anime cel`、`clean ink contours`、`hard-edged two-tone cel shadows` 与 `softly painted gouache background`。
- **Risograph 四色丝网印**：强调 `four translucent spot inks`、`visible halftone screens`、`slight registration offset` 与 `warm uncoated stock`。

---

## 3. 双角色同框防串色

当面板勾选 2 名角色 LoRA 同框时，建议在提示词中显式做空间与特征隔离：

- 明确 **从左到右 / 前后景站位**（`on the left ...`, `on the right ...`）。
- 分别绑定各自的 **发色、瞳色、服装主色与动作互动**，避免让模型在泛称中混用特征。
- 双角色 LoRA 权重通常从 `0.70–0.85` 起步微调，过高容易导致构图僵硬或画风崩坏。

---

## 4. ComfyUI / Colab L4 显存与 4K 调参经验

- **24 GB 显存（L4）启动参数**：优先使用 `--fast fp8_matrix_mult cublas_ops`，**不要**直接使用裸 `--fast`（裸参数会开启 CUDA Graphs 锁死大量显存池，在原生 4K 二段精修或大图 `VAEDecode` 时极易触发 OOM）。
- **大图解码防爆显存**：高分辨率阶段始终启用 `VAEDecodeTiled`（推荐 `tile_size=512`, `overlap=64`）。
- **4K 精雕两段式参考路线**：Stage 1（如 `1920×1088`）出图 → `VAEDecodeTiled` → `4x-UltraSharp` 像素超分并 Lanczos 缩放到目标 `3840×2160` → `VAEEncodeTiled` → Stage 2 低重绘幅度精修（`denoise ≈ 0.42`）→ `VAEDecodeTiled`。
- **`FaceDetailer` 取舍**：仅在全身远景或多人同框导致人脸像素偏小时按需启用；近景半身像默认不启用，以保持面部与全局打光、笔触色调统一。
