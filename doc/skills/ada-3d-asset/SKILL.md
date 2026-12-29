---
name: ada-3d-asset
description: 融合 OpenAI GPT-Ada（Animating Worlds）「代码即场景图」方法论与 vmaker 零 Blender 三维管线的通用 3D 资产建模、视觉自审与 M4 导演运镜规范。适用于音乐 MV 舞台、室内外叙事场景、建筑、道具、乐器与工业产品全品类 3D 创作。
triggers: [3d, sculta, threejs, glb, scene-graph, ada-3d, 建模, 场景, 道具, 运镜]
---

# Ada 3D Asset & Scene-Graph Skill（vmaker 零 Blender 版）

本技能吸收 OpenAI GPT-Ada（*Animating Worlds*）的核心思想——**「用结构化代码表达可编辑的场景图（Scene Graph），而不是生成不可修改的像素视频糊片」**——并与 vmaker 的 **Sculta Rust CAD + Three.js（PBR / GPU PathTracer）+ M4 导演运镜 + 逐帧 3D 拾取图集** 深度融合。

> **通用边界**：本技能覆盖 **所有 3D 题材**（音乐 MV 舞台、民谣木屋、室内外剧情场景、建筑、载具、乐器、道具与工业产品），绝不向引擎写死单一品类预设，不依赖 Blender，也不调用文生视频模型替代 3D 拍摄。

---

## 一、四阶段「代码即场景图」工程闭环

### Phase 1 · 宏观比例与尺寸预算（Macro-to-Micro Silhouette First）
1. **先定整体包络与米制比例**：
   - 独立产品/道具/乐器：总高约 `2.0–2.6 m`（便于特写机位不裁切），底部严格落地 `z=0`（Sculta）或 `y=0`（Three.js）。
   - 建筑/室内/MV 舞台：严格按真实米制尺寸（地面 `0m`，眼高 `1.5–1.7m`，顶棚 `3.4–4.8m`），中央保留无遮挡的表演/通行区，相机侧绝不封死墙体。
2. **先整体、勿过早拆碎**：将复杂对象规划为 **2–6 个语义总成**（`group("整体名")`），保证编辑台「对象」页签一次点击即可选中整体，按需再下钻子部件。

### Phase 2 · 确定性场景图建模（Sculta CAD / Three.js 参数化）
- **优先路线 1 — Sculta-Pipe 纯 Rust 水密 CAD**（[sculta.ts](../../../apps/server/src/sculta.ts)）：
  - 旋转曲面用 `revolve(..., segs=72..96)`，异形轮廓用 `fillet2d | extrude2d`，边缘用真 `bevel`，凹槽/开孔/门窗/微缝用真布尔 `cut`，重复构件用 `radial` / `array`。
  - **变换铁律**：永远先 `rot` 再 `move`，导出使用 `--pivot center`，底部 `align_z0(0)`。
  - **工艺细节按题材匹配**：硬件/机械用 `0.2–0.5mm` `dark_seam` 分模线与 `dark_cavity`；建筑/舞台用踢脚线、门窗框、木格栅、灯具桁架；乐器用音孔、品丝、弦轴与琴桥。
- **优先路线 2 — Three.js 声明式 `ModelSpec`**（[model-program.ts](../../../apps/server/src/model-program.ts)）：
  - 优先使用 `lathe`、`extrude`、`rounded_box`、`tube` 与 `polarCount`，避免基本体堆砌；
  - 水平放置的 `torus` 必须设置 `rotation: [90, 0, 0]`；仅真实旋转件设 `role: "rotor"`，视频大屏设 `role: "video_screen"`，光源灯具设 `role: "light"`。
- **PBR 材质与色彩空间铁律**：
  - 所有 PBR 贴图遵循 `THREE.SRGBColorSpace`（albedo）与线性空间（normal/roughness/metalness）；
  - 绑定 `roughnessMap` 时材质 `roughness` 必须设为 `1.0`（避免二次相乘把哑光变成塑料镜面）；
  - 哑光喷砂金属、织物、木质与橡胶禁止盲目叠加高 `clearcoat`。

### Phase 3 · 五闸门自主视觉审查与迭代（Render → Critique → Fix）
每次生成必须渲染 4 视角审查图（正视 / 45° 斜视 / 俯视 / 细节特写），按以下 5 闸门打分（`1–10`）：
1. **剪影与比例（Silhouette & Scale）**：整体轮廓一眼可辨、比例和谐、重心稳固。
2. **拓扑与接地（Topology & Grounding）**：零浮空、零意外穿模、零漏底、接缝紧贴。
3. **工艺与微细节（Joinery & Micro-Detail）**：倒角、接缝、凹腔、微结构到位，无“积木感”。
4. **材质对比与层级（Material & Hierarchy）**：主副材质反差自然、符合题材，语义分组干净可 3D 点选编辑。
5. **机位拍摄就绪（Camera Sightline）**：主视觉面清晰无遮挡，便于 M4 导演多机位运镜。

若 `score < 8.2` 或任一闸门不通过，必须返回 `approved: false` 及完整修正脚本/参数并重新渲染复核。

### Phase 4 · M4 导演运镜 + 3D 素材拍摄（零文生视频）
- **M4 导演（[three-director.ts](../../../apps/server/src/three-director.ts)）** 读取 GLB 真实 `bounds` 与 `nodes` 坐标，输出无穿墙、焦段合理（建筑/舞台 `fov 38–50`，叙事 `34–42`，器物/微距 `28–36`）的 2–4 个关键帧运镜与物理接地角色调度（绝不无故 `crouch`）。
- **三档 100% 3D 可编辑渲染（[three-stage.ts](../../../apps/server/src/three-stage.ts)）**：
  - `studio`（影棚快渲 · 本机免费）：Three.js PBR + AgX + 完整 3D 拾取图集；
  - `ultra`（真光追影棚 · 本机免费）：NVIDIA GPU `gl-egl` 真光线追踪 + 工业微贴图 + `nlmeans` / `gbrp` 光学泛光；
  - `photoreal`（实拍质感精修 · 无文生视频）：保留完整分层 3D 拾取图集与配方，3D 定结构光影 → `H3-Image` 按画面题材保结构蒸馏真实相机质感 → 本机 2× 超采样平滑运镜封装 30fps 成片。
