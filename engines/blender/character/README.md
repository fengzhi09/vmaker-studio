# 单张设定图建模

从素材库传入一张 5120 × 3328 的 JPEG。首排七格依次为主装三视图、主装抬手、递物装、跑装和蹲姿装。下两排各有七个面部视角。人物图像、肤色、衣料和面部关键点都来自本次输入。引擎本身不联网。

本机验证环境为 Blender 4.0.2（带 glTF 2.0 导出组件）和 Python 3.12。外部 Python 需要 MediaPipe 0.10.14、OpenCV、Pillow、NumPy 和 SciPy。Blender 进程使用自己的 Python。人脸模板和许可见 `canonical.obj`、`NOTICE.txt`。

## 本机复测

在仓库根目录执行。把 `SHEET` 设成要验证的总图绝对路径。每个任务使用自己的输出目录。

```bash
mkdir -p tmp
WORK="$(mktemp -d "$PWD/tmp/character.XXXXXX")"
TMPDIR="$PWD/tmp" python3 engines/blender/character/build.py \
  --sheet "$SHEET" --out "$WORK" --look 4 --style robe
TMPDIR="$PWD/tmp" blender -b "$WORK/character.blend" -t 6 \
  --python-exit-code 1 --python engines/blender/character/verify_geometry.py
TMPDIR="$PWD/tmp" python3 -B -m unittest discover -s engines/blender/character -p 'test_*.py'
```

`--style robe` 采用长袍、发髻和头饰，`--style casual` 采用短发、夹克、长裤和鞋。参数 `--look` 从 1 到 4，指定主装及另外三套的采样格。四种造型复用同一组表演。衣服版型、发式和身材来自可动画模板，面部按多视角关键点拟合，服饰通过取样和材质映射还原。衣纹会重复，遮挡区域及特殊配饰无法按任意照片精确复原。

## 交付和时间轴

`character.glb` 内嵌骨架、蒙皮、脸部形态键、动画和贴图。标准坐标为 Y 轴向上，角色朝 +Z，步行与跑步原地循环。默认静止姿态为正面站立。单轨 `Character` 的总长为 18 秒，24 帧每秒。为方便在素材库预览，GLB 将下蹲放在最前，第一段可单独循环。双手前伸不带固定道具，说话使用示范口型，不含音轨。

| 动作 | GLB 秒 | 可编辑工程帧 |
| --- | --- | --- |
| 下蹲起身 | 0–3 | 361–432 |
| 说话 | 3–6 | 73–144 |
| 抬手 | 6–9 | 145–216 |
| 跑步 | 9–12 | 217–288 |
| 双手前伸 | 12–15 | 289–360 |
| 走动 | 15–18 | 1–72 |

`character.blend` 保留每条动作的帧标记和已打包纹理。打开时处于第 361 帧。长袍的 `KneeDrape` 与 `FloorFold` 分别控制半蹲的膝前余量和深蹲的贴地堆褶，配合六圈裙摆骨骼使用。引擎按中缝实际布长缩放折叠，动作针对当前姿势预制。用户另改身体动作时需要同时调节布料控制。

几何测试对整个下蹲段的蒙皮结果逐帧取样，比较 144 条从腰口至下摆的经线弧长，检查穿地、向外铺展、起身复原、贴图打包和无多余场景物体。
