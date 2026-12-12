# -*- coding: utf-8 -*-
"""Colab 无头 ComfyUI Krea2 推理控制器（运行在 Colab 实例上）。"""
from __future__ import annotations

import json
import os
import random
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Optional

COMFY_DIR = Path("/content/ComfyUI")
PRESETS_PATH = Path("/content/presets.json")
OUTPUT_DIR = Path("/content/krea2_outputs")
LOG_PATH = Path("/content/comfyui_server.log")


def _load_presets() -> dict[str, Any]:
    bundled = Path(__file__).resolve().with_name("presets.json")
    return json.loads((bundled if bundled.is_file() else PRESETS_PATH).read_text(encoding="utf-8"))


def _run(cmd: list[str], cwd: Optional[str] = None) -> None:
    print("+", " ".join(cmd), flush=True)
    subprocess.run(cmd, cwd=cwd, check=True)


def write_extra_model_paths(models_root: str) -> Path:
    yaml_path = COMFY_DIR / "extra_model_paths.yaml"
    content = f"""krea2_drive:
  base_path: {models_root}
  diffusion_models: diffusion_models
  text_encoders: text_encoders
  clip: text_encoders
  vae: vae
  loras: loras
"""
    yaml_path.write_text(content, encoding="utf-8")
    return yaml_path


def setup_comfyui(drive_models_root: str = "/content/drive/MyDrive/Krea2-Studio/models") -> dict[str, Any]:
    """克隆官方 ComfyUI（如不存在）、安装依赖并写入模型路径配置。"""
    if not COMFY_DIR.exists():
        _run(["git", "clone", "--depth", "1", "https://github.com/comfyanonymous/ComfyUI.git", str(COMFY_DIR)])
    else:
        print(f"ComfyUI 已存在: {COMFY_DIR}")

    pip_exe = [sys.executable, "-m", "pip", "install", "-q"]
    _run(pip_exe + ["-r", str(COMFY_DIR / "requirements.txt")])
    # comfy-kitchen 用于 Krea2 int8_convrot / fp8 算子
    try:
        import comfy_kitchen  # noqa: F401
    except ImportError:
        _run(pip_exe + ["-U", "comfy-kitchen"])

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    yaml_path = write_extra_model_paths(drive_models_root)
    return {
        "ok": True,
        "comfy_dir": str(COMFY_DIR),
        "extra_model_paths": str(yaml_path),
        "models_root": drive_models_root,
    }


def download_core_models(models_root: str = "/content/drive/MyDrive/Krea2-Studio/models") -> dict[str, Any]:
    """从 HuggingFace Comfy-Org/Krea-2 云端直拉核心权重至 Drive（断点续传）。"""
    presets = _load_presets()
    core = presets["core_models"]
    hf_repo = core["hf_repo"]
    root = Path(models_root)

    for sub in ["diffusion_models/Krea-2", "text_encoders/Krea-2", "vae/Qwen", "loras/Krea", "loras/角色lora"]:
        (root / sub).mkdir(parents=True, exist_ok=True)

    downloaded = []
    for item in core["hf_files"]:
        target = root / item["local_rel"]
        expected = int(item["expected_bytes"])
        if target.exists() and target.stat().st_size == expected:
            print(f"[SKIP] 已完整存在: {target} ({expected} bytes)")
            downloaded.append({"file": str(target), "size": expected, "status": "cached"})
            continue

        url = f"https://huggingface.co/{hf_repo}/resolve/main/{item['hf_path']}"
        print(f"[DL] {url} -> {target}", flush=True)
        _run(["curl", "-L", "-C", "-", "--fail", "--retry", "3", "-o", str(target), url])
        actual = target.stat().st_size
        if actual != expected:
            raise RuntimeError(f"下载大小校验失败: {target} 期望 {expected}, 实际 {actual}")
        downloaded.append({"file": str(target), "size": actual, "status": "downloaded"})

    return {"ok": True, "models_root": models_root, "files": downloaded}


def _http_json(url: str, data: Optional[dict[str, Any]] = None, timeout: int = 15) -> Any:
    body = None
    headers = {}
    if data is not None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def is_server_alive(port: int = 8188) -> bool:
    try:
        _http_json(f"http://127.0.0.1:{port}/system_stats", timeout=3)
        return True
    except Exception:
        return False


def ensure_server(port: int = 8188, wait_seconds: int = 120) -> dict[str, Any]:
    """确保 ComfyUI 后台服务正在运行且 CLIPLoader 支持 krea2。"""
    if not is_server_alive(port):
        OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        log_f = open(LOG_PATH, "w", encoding="utf-8")
        cmd = [
            sys.executable,
            str(COMFY_DIR / "main.py"),
            "--listen",
            "127.0.0.1",
            "--port",
            str(port),
            "--disable-auto-launch",
            "--output-directory",
            str(OUTPUT_DIR),
        ]
        subprocess.Popen(cmd, cwd=str(COMFY_DIR), stdout=log_f, stderr=subprocess.STDOUT, start_new_session=True)

        deadline = time.monotonic() + wait_seconds
        while time.monotonic() < deadline:
            if is_server_alive(port):
                break
            time.sleep(2)
        else:
            tail = LOG_PATH.read_text(encoding="utf-8", errors="ignore").splitlines()[-50:]
            raise RuntimeError("ComfyUI 启动超时:\n" + "\n".join(tail))

    info = _http_json(f"http://127.0.0.1:{port}/object_info/CLIPLoader", timeout=15)
    clip_types = info["CLIPLoader"]["input"]["required"]["type"][0]
    if "krea2" not in clip_types:
        raise RuntimeError(f"CLIPLoader 未包含 krea2 类型，当前支持: {clip_types}")
    return {"ok": True, "port": port, "krea2_supported": True}


def build_api_prompt(
    prompt_text: str,
    preset_name: str = "baieguang",
    aspect: str = "4:3",
    width: Optional[int] = None,
    height: Optional[int] = None,
    seed: Optional[int] = None,
    extra_loras: Optional[list[dict[str, Any]]] = None,
    enable_trigger: bool = True,
    enable_hires: bool = True,
    filename_prefix: str = "krea2",
) -> tuple[dict[str, Any], dict[str, Any]]:
    """构造严格等价的 ComfyUI Prompt API JSON。"""
    presets = _load_presets()
    core = presets["core_models"]
    p = presets["presets"][preset_name]
    res_map = presets["aspect_resolutions"]

    if width is None or height is None:
        w, h = res_map.get(aspect, res_map[p["default_aspect"]])
    else:
        w, h = int(width), int(height)

    if seed is None:
        seed = random.randint(1, 2**31 - 1)
    seed2 = int(seed) + 1

    full_prompt = prompt_text.strip()
    if enable_trigger and p.get("trigger_prefix"):
        full_prompt = f"{p['trigger_prefix']}, {full_prompt}"

    graph: dict[str, Any] = {
        "1": {
            "class_type": "UNETLoader",
            "inputs": {"unet_name": core["unet"], "weight_dtype": "default"},
        },
        "2": {
            "class_type": "CLIPLoader",
            "inputs": {"clip_name": core["clip"], "type": core["clip_type"], "device": "default"},
        },
        "3": {
            "class_type": "VAELoader",
            "inputs": {"vae_name": core["vae"]},
        },
    }

    model_ref = ["1", 0]
    clip_ref = ["2", 0]
    nid = 10
    all_loras = list(p["loras"]) + list(extra_loras or [])
    for lora in all_loras:
        sid = str(nid)
        graph[sid] = {
            "class_type": "LoraLoader",
            "inputs": {
                "model": model_ref,
                "clip": clip_ref,
                "lora_name": lora["name"],
                "strength_model": float(lora.get("strength_model", 0.8)),
                "strength_clip": float(lora.get("strength_clip", 0.8)),
            },
        }
        model_ref = [sid, 0]
        clip_ref = [sid, 1]
        nid += 1

    graph["30"] = {
        "class_type": "CLIPTextEncode",
        "inputs": {"text": full_prompt, "clip": clip_ref},
    }
    graph["31"] = {
        "class_type": "ConditioningZeroOut",
        "inputs": {"conditioning": ["30", 0]},
    }
    graph["32"] = {
        "class_type": "EmptyLatentImage",
        "inputs": {"width": w, "height": h, "batch_size": 1},
    }

    s1 = p["stage1"]
    graph["40"] = {
        "class_type": "KSampler",
        "inputs": {
            "model": model_ref,
            "positive": ["30", 0],
            "negative": ["31", 0],
            "latent_image": ["32", 0],
            "seed": int(seed),
            "steps": int(s1["steps"]),
            "cfg": float(s1["cfg"]),
            "sampler_name": s1["sampler_name"],
            "scheduler": s1["scheduler"],
            "denoise": float(s1["denoise"]),
        },
    }

    latent_out = ["40", 0]
    if enable_hires:
        up = p["upscale"]
        s2 = p["stage2"]
        graph["41"] = {
            "class_type": "LatentUpscaleBy",
            "inputs": {
                "samples": ["40", 0],
                "upscale_method": up["upscale_method"],
                "scale_by": float(up["scale_by"]),
            },
        }
        graph["42"] = {
            "class_type": "KSamplerAdvanced",
            "inputs": {
                "model": model_ref,
                "positive": ["30", 0],
                "negative": ["31", 0],
                "latent_image": ["41", 0],
                "add_noise": s2["add_noise"],
                "noise_seed": seed2,
                "steps": int(s2["steps"]),
                "cfg": float(s2["cfg"]),
                "sampler_name": s2["sampler_name"],
                "scheduler": s2["scheduler"],
                "start_at_step": int(s2["start_at_step"]),
                "end_at_step": int(s2["end_at_step"]),
                "return_with_leftover_noise": s2["return_with_leftover_noise"],
            },
        }
        latent_out = ["42", 0]

    vae_cfg = p.get("vae_decode_tiled", {})
    vae_tiled = bool(vae_cfg.get("enabled", False))
    if vae_tiled:
        graph["50"] = {
            "class_type": "VAEDecodeTiled",
            "inputs": {
                "samples": latent_out,
                "vae": ["3", 0],
                "tile_size": int(vae_cfg.get("tile_size", 512)),
                "overlap": int(vae_cfg.get("overlap", 64)),
                "temporal_size": int(vae_cfg.get("temporal_size", 64)),
                "temporal_overlap": int(vae_cfg.get("temporal_overlap", 8)),
            },
        }
    else:
        graph["50"] = {
            "class_type": "VAEDecode",
            "inputs": {"samples": latent_out, "vae": ["3", 0]},
        }
    graph["51"] = {
        "class_type": "SaveImage",
        "inputs": {"images": ["50", 0], "filename_prefix": filename_prefix},
    }

    meta = {
        "preset": preset_name,
        "preset_title": p["name"],
        "aspect": aspect,
        "base_width": w,
        "base_height": h,
        "stage1_steps": int(s1["steps"]),
        "upscale_scale": float(p["upscale"]["scale_by"]) if enable_hires else 1.0,
        "stage2_steps": int(p["stage2"]["steps"]) if enable_hires else 0,
        "vae_tiled": vae_tiled,
        "enable_hires": enable_hires,
        "seed": int(seed),
        "seed2": seed2 if enable_hires else None,
        "trigger_prefix": p.get("trigger_prefix") if enable_trigger else "",
        "loras": all_loras,
        "core_models": {
            "unet": core["unet"],
            "clip": core["clip"],
            "vae": core["vae"],
        },
        "full_prompt": full_prompt,
    }
    return graph, meta


def generate(
    prompt_text: str,
    preset_name: str = "baieguang",
    aspect: str = "4:3",
    width: Optional[int] = None,
    height: Optional[int] = None,
    seed: Optional[int] = None,
    extra_loras: Optional[list[dict[str, Any]]] = None,
    enable_trigger: bool = True,
    enable_hires: bool = True,
    filename_prefix: str = "krea2",
    port: int = 8188,
    timeout: int = 600,
) -> dict[str, Any]:
    """提交生图任务并等待完成，返回远端文件路径和元数据。"""
    ensure_server(port=port)
    graph, meta = build_api_prompt(
        prompt_text=prompt_text,
        preset_name=preset_name,
        aspect=aspect,
        width=width,
        height=height,
        seed=seed,
        extra_loras=extra_loras,
        enable_trigger=enable_trigger,
        enable_hires=enable_hires,
        filename_prefix=filename_prefix,
    )

    t0 = time.monotonic()
    resp = _http_json(f"http://127.0.0.1:{port}/prompt", data={"prompt": graph}, timeout=30)
    prompt_id = resp["prompt_id"]

    deadline = time.monotonic() + timeout
    history_item = None
    while time.monotonic() < deadline:
        hist = _http_json(f"http://127.0.0.1:{port}/history/{prompt_id}", timeout=15)
        if prompt_id in hist:
            history_item = hist[prompt_id]
            break
        time.sleep(2)
    else:
        raise TimeoutError(f"ComfyUI 生成超时 ({timeout}s), prompt_id={prompt_id}")

    status = history_item.get("status", {})
    if status.get("status_str") == "error":
        raise RuntimeError(f"ComfyUI 执行报错: {json.dumps(status, ensure_ascii=False)}")

    images = []
    for node_out in (history_item.get("outputs") or {}).values():
        for img in node_out.get("images", []):
            sub = img.get("subfolder", "")
            p = OUTPUT_DIR / sub / img["filename"] if sub else OUTPUT_DIR / img["filename"]
            images.append(str(p))

    elapsed = round(time.monotonic() - t0, 2)
    meta["elapsed_seconds"] = elapsed
    meta["prompt_id"] = prompt_id
    meta["remote_images"] = images
    return {"ok": True, "images": images, "meta": meta}
