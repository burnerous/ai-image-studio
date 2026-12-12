# -*- coding: utf-8 -*-
"""本机离线 K2-Editorial v1.21.9 检索与长文装配 CLI。"""
from __future__ import annotations

import argparse
import contextlib
import importlib.util
import io
import json
import os
import random
import sys
import types
from pathlib import Path
from typing import Any

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

HERE = Path(__file__).resolve().parent
PRESETS_PATH = HERE / "presets.json"


def _load_presets() -> dict[str, Any]:
    try:
        return json.loads(PRESETS_PATH.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}


def _load_k2ed_package(plugin_dir: str):
    """以无 ComfyUI 依赖方式加载 Comfyui-K2-Editorial 包。"""
    os.environ["K2ED_ANIMA_SOURCE"] = "bundle"
    root = str(Path(plugin_dir).resolve())

    if "folder_paths" not in sys.modules:
        fp = types.ModuleType("folder_paths")
        fp.get_folder_paths = lambda key: [os.path.dirname(root)]
        fp.models_dir = os.path.join(os.path.dirname(root), "models")
        sys.modules["folder_paths"] = fp

    pkg_name = "k2ed_bundle_pkg"
    if pkg_name in sys.modules:
        return sys.modules[pkg_name]

    init_file = os.path.join(root, "__init__.py")
    spec = importlib.util.spec_from_file_location(
        pkg_name,
        init_file,
        submodule_search_locations=[root],
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载插件: {init_file}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[pkg_name] = mod
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        spec.loader.exec_module(mod)
    return mod


def cmd_search_motifs(args: argparse.Namespace, plugin_dir: str) -> None:
    manifest_path = Path(plugin_dir) / "presets" / "manifest.json"
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    motifs = data.get("motifs", [])
    q = (args.query or "").strip().lower()
    branch = (args.branch or "").strip().lower()

    results = []
    for m in motifs:
        if branch and (m.get("branch") or "").lower() != branch:
            continue
        haystack = " ".join(
            [
                str(m.get("id", "")),
                str(m.get("title", "")),
                str(m.get("zh", "")),
                str(m.get("title_zh", "")),
                str(m.get("series", "")),
                str(m.get("genre", "")),
                " ".join(m.get("tags") or []),
            ]
        ).lower()
        if q and q not in haystack:
            continue
        results.append(
            {
                "id": m.get("id"),
                "title": m.get("title"),
                "zh": m.get("zh"),
                "branch": m.get("branch"),
                "branch_zh": m.get("branch_zh"),
                "workflow": m.get("workflow"),
                "ratio": m.get("ratio"),
                "series": m.get("series"),
                "genre": m.get("genre"),
                "tags": m.get("tags"),
                "words": m.get("words"),
                "paras": m.get("paras"),
            }
        )
        if len(results) >= args.limit:
            break

    print(json.dumps({"count": len(results), "motifs": results}, ensure_ascii=False, indent=2))


def cmd_search_chars(args: argparse.Namespace, plugin_dir: str) -> None:
    pkg = _load_k2ed_package(plugin_dir)
    node_mod = sys.modules[f"{pkg.__name__}.k2ed_node"]
    bridge_mod = sys.modules[f"{pkg.__name__}.anima_bridge"]

    local_chars = node_mod._load_json(node_mod.CHARS_FILE, {}).get("characters", {})
    q = (args.query or "").strip().lower()
    rows = []

    for k, v in local_chars.items():
        hay = f"{k} {v.get('zh', '')} {v.get('short', '')} {v.get('work', '')}".lower()
        if not q or q in hay:
            rows.append(
                {
                    "id": k,
                    "zh": v.get("zh") or v.get("short", k),
                    "work": v.get("work", ""),
                    "source": "local_handwritten",
                    "hair": v.get("hair", ""),
                    "eyes": v.get("eyes", ""),
                }
            )

    seen = {r["id"] for r in rows}
    skip = bridge_mod.alias_targets()
    for r in bridge_mod.index():
        if r["id"] in seen or r["id"] in skip:
            continue
        hay = f"{r['id']} {r.get('zh', '')} {r.get('work', '')} {r.get('work_zh', '')}".lower()
        if not q or q in hay:
            rows.append(
                {
                    "id": r["id"],
                    "zh": r.get("zh", ""),
                    "work": r.get("work_zh") or r.get("work", ""),
                    "source": "anima_bundle",
                    "pop": r.get("pop", 0),
                }
            )
            if len(rows) >= args.limit:
                break

    print(json.dumps({"count": len(rows[: args.limit]), "characters": rows[: args.limit]}, ensure_ascii=False, indent=2))


def cmd_assemble(args: argparse.Namespace, plugin_dir: str) -> None:
    pkg = _load_k2ed_package(plugin_dir)
    node_mod = sys.modules[f"{pkg.__name__}.k2ed_node"]
    assembler_mod = sys.modules[f"{pkg.__name__}.assembler"]
    bridge_mod = sys.modules[f"{pkg.__name__}.anima_bridge"]

    seeds_map, _ = assembler_mod.load()
    motif = args.motif
    if motif not in seeds_map:
        raise SystemExit(f"母题不存在: {motif}")

    char_key = args.char
    ch = node_mod.resolve_char(char_key)
    if ch is None:
        raise SystemExit(f"角色不存在: {char_key}")

    costume = args.costume
    tags: list[str] = []
    if args.item.startswith("char:"):
        tags = bridge_mod.outfit_tags("char", args.item[5:], char_key)
    elif args.item.startswith("lib:"):
        tags = bridge_mod.outfit_tags("lib", args.item[4:])
    tags, auto_why = node_mod.auto_official_tags(char_key, motif, costume, tags)

    rand_state = random.getstate()
    try:
        random.seed(args.seed)
        text, log = assembler_mod.assemble(
            motif,
            char_key,
            args.aspect,
            costume,
            char_obj=ch,
            outfit_tags=tags,
            display_text=args.display_text,
            no_text=bool(args.no_text),
            no_outfit=bool(args.no_outfit),
            hair_lock=bool(args.hair_lock),
            display_mode="all",
        )
    finally:
        random.setstate(rand_state)

    if auto_why:
        log.insert(0, auto_why)

    text = text.strip()
    rep = assembler_mod.validate(
        text,
        None if char_key == "keep" else char_key,
        assembler_mod.seed_branch(motif),
        assembler_mod.seed_character(motif),
    )

    payload = {
        "motif": motif,
        "motif_zh": node_mod.motif_zh(motif),
        "branch": assembler_mod.seed_branch(motif),
        "char": char_key,
        "char_zh": (ch or {}).get("zh") or (ch or {}).get("short", char_key),
        "aspect": args.aspect,
        "costume": costume,
        "item": args.item,
        "seed": args.seed,
        "words": rep["words"],
        "paras": rep["paras"],
        "pct_sum": rep.get("pct_sum"),
        "issues": rep["issues"],
        "log": log,
        "prompt": text,
    }

    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    print(json.dumps(payload, ensure_ascii=False, indent=2))


def main() -> None:
    parser = argparse.ArgumentParser(description="K2-Editorial 本地离线检索与装配工具")
    parser.add_argument("--plugin-dir", help="可选外部 Comfyui-K2-Editorial 目录（对应 settings.k2_plugin_dir）")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_m = sub.add_parser("search-motifs", help="检索母题")
    p_m.add_argument("--query", default="", help="关键词")
    p_m.add_argument("--branch", default="", choices=["", "scene", "poster", "short"], help="分支过滤")
    p_m.add_argument("--limit", type=int, default=15, help="最大返回条数")

    p_c = sub.add_parser("search-chars", help="检索角色")
    p_c.add_argument("--query", default="", help="关键词")
    p_c.add_argument("--limit", type=int, default=15, help="最大返回条数")

    p_a = sub.add_parser("assemble", help="装配长文提示词")
    p_a.add_argument("--motif", required=True, help="母题 ID")
    p_a.add_argument("--char", required=True, help="外部词库中的角色 key")
    p_a.add_argument("--aspect", default="4:3", help="画幅")
    p_a.add_argument("--costume", default="auto", help="版型: auto/keep/版型ID")
    p_a.add_argument("--item", default="", help="单品: char:xxx 或 lib:xxx")
    p_a.add_argument("--display-text", default="", help="画面英文文字")
    p_a.add_argument("--no-text", action="store_true", help="画面不显示英文")
    p_a.add_argument("--no-outfit", action="store_true", help="LoRA服装触发词模式")
    p_a.add_argument("--hair-lock", action="store_true", default=True, help="锁定发色")
    p_a.add_argument("--seed", type=int, default=0, help="装配种子")
    p_a.add_argument("--out", default="", help="可选输出 JSON 文件路径")

    args = parser.parse_args()
    if not args.plugin_dir or not Path(args.plugin_dir).is_dir():
        parser.error("可选词库未配置或目录不存在。请提供有效的 --plugin-dir，或跳过词库直接润色提示词。")
    if args.cmd == "assemble":
        aspects = _load_presets().get("aspect_resolutions", {})
        if aspects and args.aspect not in aspects:
            parser.error("Krea-2 不支持该画幅；可用画幅：" + "、".join(aspects))
    if args.cmd == "search-motifs":
        cmd_search_motifs(args, args.plugin_dir)
    elif args.cmd == "search-chars":
        cmd_search_chars(args, args.plugin_dir)
    elif args.cmd == "assemble":
        cmd_assemble(args, args.plugin_dir)


if __name__ == "__main__":
    main()
