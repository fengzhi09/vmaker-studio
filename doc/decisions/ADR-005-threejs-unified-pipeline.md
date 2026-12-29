# ADR-005 · 统一 Three.js 3D 管线、M4 视觉自审建模与逐帧对象拾取

2026-12-25 · 取代 [ADR-004](ADR-004-animation-runtime.md) · [变更记录](../changelog.md)

## 背景

早期 v5 曾依赖本机安装的 Godot 4.x 与 Blender 二进制进行 3D 场景重建和舞台渲染，存在以下结构性痛点：

1. **部署门槛高且跨架构脆弱**：Docker 镜像体积膨胀，ARM64 与 x86_64 环境下图形驱动与二进制版本频繁不兼容。
2. **前后端 3D 渲染割裂**：前端预览使用 Three.js，后端离线渲染却走 Godot，材质、光照、粒子与坐标系统难以完全一致。
3. **AI 3D 建模单轮盲写易穿模**：纯文本单轮生成声明式部件时，模型常出现 `torus` 圆环竖立插穿圆柱、外圈误标旋转件或比例失调，缺乏视觉闭环自检。
4. **3D 镜头对象不可选**：早期自定义渲染输出纯 MP4，缺失逐帧 ID 拾取图集，导致编辑台「对象」页签无法选中人物与场景部件。

## 决策

1. **3D 管线全面统一至 Three.js 生态**：
   - 使用无头 Chromium + `Three.js` + `@dimforge/rapier3d-compat`（物理）+ `@pixiv/three-vrm`（骨骼与弹簧物理）+ `three.quarks`（GPU 粒子）+ `postprocessing`（泛光/暗角/ACES 色调映射）承载全部 3D 构建与镜头渲染；
   - Docker 运行时仅需 Node 24 + Chromium + FFmpeg，彻底移除 Godot / Blender 运行时强依赖。
2. **禁止剧本硬编码，全部能力通用化**：
   - `engines/threejs/scene-builder.ts` 仅消费通用 `ModelSpec` 与 `referenceImageIds`；
   - `apps/server/src/three-director.ts` 先读取场景 GLB 真实节点坐标，再动态产出灯光、粒子、相机关键帧、角色动作与屏幕视频绑定方案。
3. **建立 MiniMax-M4 四视角视觉自审迭代建模闭环**：
   - 在 `generateModel` 中对复杂多部件模型自动执行确定性几何体检 `auditModelSpec` + 2×2 四视角渲染（正视 / 45° 斜视 / 俯视 / 顶部细节特写）+ 最多 2 轮 `MiniMax-M4` 看图自审与修正。
4. **同步产出逐帧拾取图集与确定性重渲配方**：
   - `renderThreeStageClip` 每次渲染同步写入 `model-picks/<id>.json`、`<id>.png` 与 `model-sources/<id>.three.json`；
   - `model-replace.ts` 支持基于配方直接隐藏/替换 Three.js 场景角色与部件并确定性重渲。
5. **严格遵守角色 18 秒 6 段动作轨切片**：
   - `stage-renderer.ts` 按 6×3 秒切片（`crouch`/`talk`/`raise`/`run`/`offer`/`walk`）独立采样，并将站立 `idle` 映射至挺拔站立微呼吸区间，彻底杜绝无故下蹲。

## 影响

- **正向收益**：ARM64 / x86_64 Docker 一键构建部署；音乐 MV 与产品创意渲染画质、几何精度与可编辑性显著提升；编辑台对象拾取、删人重渲与前端 3D 叠加层统一在同一技术栈下。
- **权衡与后续**：SwiftShader 软渲染下长镜头渲染耗时略高于原生 GPU，可通过后续支持硬件 EGL 透传或并发帧渲染持续加速；原 Godot/Blender 兼容测试在历史目录保留，逐步收敛。
