# vmaker 系统架构

更新于 2026-12-29 23:28（UTC+8）。[变更记录](changelog.md) · [开发者指南](developer-guide.md)

工作台以同源 WebSocket 连接浏览器和本机服务。工作目录存放工程、素材、模型和 SQLite 选型表。参见[工业设计工作流](industrial-3d.md)了解分区像素、装配求解和选区编辑。

---

## 1. 总体拓扑

vmaker 采用 **单机本地优先工作台 + 可选独立团队中继** 的双进程架构：

```mermaid
flowchart TB
    subgraph Browser["浏览器工作台 (apps/web · React 18 + Vite)"]
        UI["空间首页 / 素材库 / 分镜稿 / 编辑台 / 用量 / 设置"]
        Canvas["实时画布预览 + WebGL 3D 叠加 + 拾取轮廓渲染"]
        State["不可变工程状态与撤销栈 (editor.ts)"]
    end

    subgraph Server["本机服务端 (apps/server · Node 24 + TS)"]
        WS["同源 WebSocket /ws RPC 路由"]
        HTTP["同源 HTTP (/media /models /exports /health)"]
        Store["原子文件持久化 + revision 乐观锁"]
        AIRouter["统一 AI 路由 (MiniMax / OpenAI 兼容 / Tripo / ACE-Step / OmniVoice)"]
        ThreeStage["Three.js 舞台调度 + M4 导演 + 视觉审查闭环"]
        Exporter["离线隔离 Chromium 逐帧绘图 + FFmpeg 混音导出"]
    end

    subgraph Shared["共享领域层 (packages/shared)"]
        Schemas["Zod Schema 单一真相源 + 纯函数时间轴"]
    end

    subgraph Engines["渲染与绑骨引擎 (engines/)"]
        ThreeJS["engines/threejs (scene-builder + stage-renderer)"]
        Rig["engines/rig (角色网格拟合与骨骼绑定)"]
    end

    subgraph Relay["独立团队中继 (apps/relay · 可选)"]
        RelayAPI["SQLite + 邮箱 OTP + 团队订阅 + 工程包中继 + 付费 3D 商城"]
    end

    UI <--> WS
    Canvas <--> HTTP
    Schemas --> Browser
    Schemas --> Server
    WS --> Store
    WS --> AIRouter
    WS --> ThreeStage
    WS --> Exporter
    ThreeStage --> ThreeJS
    WS --> Rig
    WS -.HTTPS / HTTP.-> RelayAPI
```

---

## 2. 核心子系统设计

### 2.1 统一数据契约（`packages/shared`）
- 全站所有核心实体——`Project`、`Shot`、`Scene`、`LibraryAsset`、`ModelSpec`、`ModelAsset`、`ModelClip`、`SoundClip`、`ProviderSettings`、`Cinema`——全部在 `packages/shared` 中以 Zod Schema 定义，前后端与服务端落盘共用同一校验源。
- 时间轴以整数帧为唯一度量单位（固定 `FPS = 30`）；`layout()`、`locate()`、`totalFrames()`、`voiceState()` 等纯函数保证浏览器预览、时间线刻度与后端 FFmpeg 导出逐帧对齐。

### 2.2 统一 Three.js 3D 管线（`engines/threejs` + `apps/server/src/three-stage.ts`）
自 [ADR-005](decisions/ADR-005-threejs-unified-pipeline.md) 起，3D 资产构建与镜头渲染彻底统一到无头 Chromium + Three.js 生态，零 Godot / Blender 运行时依赖：

1. **通用 PBR GLB 构建器（`scene-builder.ts`）**
   - 接收任意声明式 `ModelSpec`（最多 120 部件，支持 `box` / `sphere` / `cylinder` / `cone` / `torus`、程序化 PBR 纹理 `wood`/`brick`/`tile`/`fabric`/`glass`/`metal`/`cobble`、自发光 `emissive` 与语义槽位 `video_screen`/`image_panel`/`rotor`/`light`）。
   - 自动将前序参考图贴合到 `image_panel` 槽位，使用 `GLTFExporter` 导出标准自包含 GLB 2.0，按内容 SHA-256 落盘到 `models/<sha256>.glb`。
2. **MiniMax-M4 多视角视觉审查迭代闭环（`model-program.ts` + `scene-builder.ts`）**
   - 复杂产品或场景（≥ 4 部件）生成后，先执行确定性几何体检 `auditModelSpec`（检出未平放的水平 `torus` 圆环、误标为 `rotor` 的固定外圈/外壳等）；
   - 通过 `renderModelReviewSheet` 渲染 2×2 四视角实拍审查图（正视 / 45° 斜视 / 俯视 / 顶部细节特写）；
   - 将四视角图、几何告警与当前 `ModelSpec` 送交 `MiniMax-M4` 视觉模型审阅，若存在穿模/朝向/比例缺陷则迭代修正（最多 2 轮）。
3. **AI 导演 + 舞台渲染 + 逐帧对象拾取（`three-director.ts` + `stage-renderer.ts`）**
   - 渲染前先解析场景 GLB 的真实世界坐标与包围盒（`inspectThreeScene`），交由导演大模型动态规划灯光、GPU 粒子（`three.quarks`）、多关键帧平滑相机轨与角色调度，杜绝穿墙和无故下蹲。
   - 集成 `Rapier3D` 地面高度检测、`three-vrm` 弹簧骨物理、`postprocessing` 泛光/色调映射与动态视频屏幕纹理（支持把已有 MP4 逐帧绘制到墙面大屏或角色手持手机屏）。
   - 角色骨骼动作按 18 秒打包轨的 6×3 秒切片精准采样（`crouch` / `talk` / `raise` / `run` / `offer` / `walk`，站立 `idle` 采样 `3.04s` 挺拔呼吸窗口）。
   - **逐帧 ID 拾取图集**：渲染每帧画面后，利用独立 `WebGLRenderTarget`（`LinearSRGBColorSpace` + `NoToneMapping`）输出 `160×90` 精确部件 ID 图（R 通道 `1..255`），拼合保存为 `model-picks/<id>.png` + `.json`，同时保存 `model-sources/<id>.three.json` 确定性配方。用户在编辑台「对象」页签可点选/框选任意角色或部件，删除后可按原配方无损重渲。

### 2.3 人物参考图优先一致性链路
- 在生图与视频直出链路中，当镜头绑定了角色定妆图（最多支持 6 位同框角色）且尚未生成首帧图时，前端计划（`videoConsistency.ts`）与服务端兜底（`assets.ts`）共同保证：**先用全部角色参考图 + 场景参考图生成一致首帧，再调用 Hailuo / H3 视频模型**，避免跨镜人脸与服装漂移。
- 发起生图或视频任务前自动预检视频模型可用性，缺失密钥时立刻阻断，不浪费上游生图额度。

### 2.4 内容寻址存储与并发一致性
- **媒体与模型**：全部按 SHA-256 哈希命名（`media/<sha256>.{jpg,mp4,mp3}`、`models/<sha256>.glb`），支持 HTTP `Range` 分片拖动与 `immutable` 缓存；服务端读取时强校验摘要、文件大小与魔数，拒绝符号链接。
- **工程与资产库**：`ProjectStore` 与各 Library 均采用单工程串行队列 + 临时文件原子 `rename` + `revision` 乐观并发检查，多窗口并发修改返回 `CONFLICT` 而不静默覆盖。

### 2.5 离线导出与音画同步
- 预览与导出共用同一套前端 `drawFrame` 绘制脚本（`apps/web/public/*.js`），保证所见即所得。
- 导出时由服务端启动隔离的无头 Chromium 逐帧渲染 `1280×720` 画布并通过管道送入 FFmpeg 编码 H.264；音频由 `mix.ts` 按 48 kHz 实际解码时长精确规划配音、多轨背景音乐与音效的入出点与淡入淡出，支持本地混音或 AI 响度混音，严禁截断配音。

---

## 3. 安全与隐私边界

1. **回环隔离与同源校验**：工作台默认仅绑定 `127.0.0.1`，HTTP 与 WebSocket 升级均严格校验 `Host` 与 `Origin`；团队 Relay 的公网/工作台跳转地址亦做协议与参数清洗。
2. **凭据存储**　授权管理由服务端处理。服务端读取环境变量和权限受限的配置文件，前端只应展示脱敏状态。分享文件时需单独检查工程描述、导出包和截图，详见[安全说明](../SECURITY.md)。
3. **无静默计费与可中止性**：所有付费 AI RPC 均绑定 WebSocket 连接生命周期与 `AbortSignal`，用户点击取消或断开连接立即中止上游请求与子进程，不留残留临时文件。
