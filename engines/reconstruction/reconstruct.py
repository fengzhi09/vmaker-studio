#!/usr/bin/env python3
"""Prop three-view reconstruction CLI (stdout is exactly one JSON document)."""
from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import sys
from typing import List, Optional

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from recon_common import (  # noqa: E402
    DEFAULT_HEIGHT_M, check_detail, check_engine, check_height, ReconError,
)


class _Parser(argparse.ArgumentParser):
    def error(self, message):  # noqa: D401
        raise ReconError("命令行参数无效。")


def _build_parser() -> argparse.ArgumentParser:
    parser = _Parser(prog="reconstruct.py", add_help=True)
    parser.add_argument("--status", action="store_true")
    parser.add_argument("--engine")
    parser.add_argument("--detail", default="medium")
    parser.add_argument("--height-m", dest="height_m", type=float, default=DEFAULT_HEIGHT_M)
    parser.add_argument("--output")
    parser.add_argument("--sheet")
    parser.add_argument("--require-structure", action="store_true")
    parser.add_argument("--front")
    parser.add_argument("--left")
    parser.add_argument("--back")
    return parser


def _validate_result(result: dict, engine: str) -> dict:
    if not isinstance(result, dict):
        raise ReconError("重建结果格式无效。")
    triangles = result.get("triangles")
    iou = result.get("iou")
    warnings = result.get("warnings")
    if not isinstance(triangles, int) or isinstance(triangles, bool) or triangles <= 0:
        raise ReconError("重建结果网格为空。")
    if not isinstance(iou, dict) or set(iou.keys()) != {"front", "left", "back"}:
        raise ReconError("重建结果缺少三视 IoU。")
    clean_iou = {}
    for key in ("front", "left", "back"):
        value = iou.get(key)
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            raise ReconError("重建结果 IoU 无效。")
        value = float(value)
        if not math.isfinite(value) or value < 0 or value > 1:
            raise ReconError("重建结果 IoU 超出范围。")
        clean_iou[key] = round(value, 4)
    if not isinstance(warnings, list) or not all(isinstance(item, str) for item in warnings):
        raise ReconError("重建结果提示格式无效。")
    return {
        "engine": engine,
        "triangles": triangles,
        "iou": clean_iou,
        "warnings": list(warnings),
    }


def _write_json(fd: Optional[int], stream, payload: dict) -> None:
    text = json.dumps(payload, ensure_ascii=False) + "\n"
    if fd is not None:
        data = memoryview(text.encode("utf-8"))
        while data:
            written = os.write(fd, data)
            data = data[written:]
    else:
        stream.write(text)
        stream.flush()


def _run(argv: Optional[List[str]]) -> tuple:
    try:
        parser = _build_parser()
        args = parser.parse_args(argv)
        if args.status:
            from engines import build_status
            return 0, build_status()
        engine = check_engine(args.engine or "")
        detail = check_detail(args.detail)
        height_m = check_height(args.height_m)
        if not args.output or not isinstance(args.output, str):
            raise ReconError("缺少输出路径。")
        from views import load_views
        if args.require_structure:
            if not args.sheet or args.front or args.left or args.back:
                raise ReconError("请生成或导入一张6列×5行的30格结构设计稿。")
            views = load_views(args, require_structure=True)
        else:
            views = load_views(args)
        from engines import run_hunyuan, run_pixal, run_visual_hull
        if engine == "visual-hull":
            result = run_visual_hull(views, detail, height_m, args.output)
        elif engine == "hunyuan3d-2mv":
            result = run_hunyuan(views, detail, height_m, args.output)
        else:
            result = run_pixal(views, detail, height_m, args.output)
        return 0, _validate_result(result, engine)
    except ReconError as exc:
        return 1, {"error": exc.message}
    except KeyboardInterrupt:
        return 130, {"error": "重建已中止。"}
    except Exception as exc:
        print(f"reconstruction failed: {type(exc).__name__}", file=sys.stderr)
        return 1, {"error": "重建失败，请检查输入与运行环境。"}


def run(argv: Optional[List[str]] = None) -> int:
    real_stdout = sys.stdout
    saved_fd = None
    target_fd = None
    try:
        real_stdout.flush()
        fileno = real_stdout.fileno()
        saved_fd = os.dup(fileno)
        os.dup2(2, fileno)
        target_fd = fileno
    except Exception:
        if saved_fd is not None:
            try:
                os.close(saved_fd)
            except OSError:
                pass
        saved_fd = None
        target_fd = None
    try:
        with contextlib.redirect_stdout(sys.stderr):
            code, payload = _run(argv)
        _write_json(saved_fd, real_stdout, payload)
        return code
    finally:
        try:
            sys.stderr.flush()
        except Exception:
            pass
        if saved_fd is not None and target_fd is not None:
            try:
                os.dup2(saved_fd, target_fd)
            finally:
                os.close(saved_fd)


def main() -> None:
    raise SystemExit(run())


if __name__ == "__main__":
    main()
