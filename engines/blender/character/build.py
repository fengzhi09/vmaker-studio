"""从本地单张人物设定图生成可编辑源工程和自包含的动画 GLB。"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent


def prepare(sheet, work, look, style):
    import cv2
    from face import make_face
    from sheet import face_cells, palette, read_sheet, select_faces
    from textile import bake, color

    cv2.setNumThreads(2)
    rgb = read_sheet(sheet)
    marks = face_cells(rgb)
    front, opened, others = select_faces(marks)
    skin, hair = palette(rgb, marks[front])
    model = make_face(rgb, marks, front, opened, others, skin, work)
    model.update(bake(rgb, look, style == "casual", work))
    model.update(
        look=look,
        style=style,
        skin=color(skin),
        hair=color(hair),
        shadow=color(skin * [0.78, 0.65, 0.55]),
        highlight=color(hair * 1.28 + 6),
    )
    (work / "model.json").write_text(json.dumps(model, allow_nan=False))
    print(f"检测到 {len(marks)} 张脸。闭口正脸取自第 {front // 7 + 2} 行第 {front % 7 + 1} 格。", flush=True)


def build(sheet, out, look, style):
    blender = shutil.which("blender")
    if not blender:
        raise ValueError("本机没有安装 Blender，无法生成人物模型。")
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".character-", dir=out) as temp:
        work = Path(temp)
        prepare(sheet, work, look, style)
        cmd = [
            blender,
            "--background",
            "--factory-startup",
            "--disable-autoexec",
            "-t",
            "6",
            "--python-exit-code",
            "1",
            "--python",
            str(HERE / "avatar.py"),
        ]
        subprocess.run(
            cmd, cwd=work, env={**os.environ, "TMPDIR": temp, "PYTHONDONTWRITEBYTECODE": "1"}, check=True
        )
        glb = work / "character.glb"
        if not 28 < glb.stat().st_size < 32 * 1024 * 1024:
            raise ValueError("人物 GLB 超出可导入的 32 MiB 限制。")
        (work / "character.blend").replace(out / "character.blend")
        glb.replace(out / "character.glb")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sheet", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--look", type=int, choices=(1, 2, 3, 4), required=True)
    parser.add_argument("--style", choices=("casual", "robe"), required=True)
    args = parser.parse_args()
    if not args.sheet.is_absolute() or not args.out.is_absolute():
        parser.error("设定图和工作目录必须使用绝对路径。")
    try:
        build(**vars(args))
    except subprocess.CalledProcessError:
        raise SystemExit("Blender 建模失败，请检查本机 Blender 版本及其 glTF 导出组件。")
    except (ValueError, OSError, ImportError) as e:
        raise SystemExit(f"建模失败，{e}")


if __name__ == "__main__":
    main()
