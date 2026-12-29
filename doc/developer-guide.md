# VMaker 开发者指南

更新于 2026-12-29 23:27（北京时间）。[变更记录](changelog.md)

首次运行请从下方的启动命令开始。要提交改动，先看[贡献指南](../CONTRIBUTING.md)。如果只想试剪，直接打开[创作者手册](user-guide.md)。

| 需要修改 | 先看 | 接着验证 |
| --- | --- | --- |
| 工程字段、持久化或协议 | [共享类型与校验](../packages/shared/src) → [RPC 路由](../apps/server/src/routes.ts) | 旧工程、错误输入、版本冲突 |
| 选型与建模 | [SQLite](../apps/server/src/density-catalog.sql) → [图像求解](../engines/reconstruction) → [场景生成](../engines/threejs/scene-builder.ts) | 原图像素、GLB、三向轮廓、接地、回导 |
| 页面与交互 | [工作台](../apps/web/src/App.tsx) → [资产编辑台](../apps/web/src/AssetStudio.tsx) | 两档桌面、窄屏、保存后重开 |
| 团队服务 | [Relay](../apps/relay/src) | 隔离运行 Relay 测试 |


- [工业设计 3D 道具工作流](industrial-3d.md)涵盖 SQLite 选型、单图生成、几何复核和编辑台操作。
- [持续集成与 UI 走查方案](ci-proposal.md)说明每次提交和发布候选的验证范围，供工作流改造时参考。

---

## 1. 本地开发环境搭建

### 前置依赖
- Node.js 24、pnpm 11.23.0
- Chrome 或 Chromium（可通过 `VMAKER_CHROME` 指定路径）
- FFmpeg、ffprobe 和中文字体。图像重建需要 Python 3.11 与视觉依赖，版本见 [Dockerfile](../Dockerfile)。

### 启动工作台

```sh
pnpm install --frozen-lockfile
pnpm build
mkdir -p tmp/dev
TMPDIR="$PWD/tmp" VMAKER_V5_HOME="$PWD/tmp/dev" pnpm start
```

访问 [本机工作台](http://127.0.0.1:5288/)，或在另一个终端运行 `curl -fsS http://127.0.0.1:5288/health`，预期返回 `{"ok":true}`。选择「示例项目」检查视频能否播放。团队服务单独运行，参见[部署指南](deployment.md)。

### 隔离验证

```sh
mkdir -p tmp
export TMPDIR="$PWD/tmp"
export VMAKER_V5_HOME="$(mktemp -d "$TMPDIR/verify.XXXXXX")"
pnpm verify:changed
pnpm verify:release
```

`verify:changed` 运行工作台测试及构建，`verify:release` 还运行 Relay。两者都不包含下面的引擎测试。改动建模路径时逐项运行。

```sh
pnpm test:three
OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=2 PYTHONDONTWRITEBYTECODE=1 pnpm test:reconstruction
```

Three.js 测试按文件串行，通过[专用解析配置](../engines/threejs/tsconfig.test.json)使用前端依赖。大网格断言只输出简短的计数和误差。持续集成的资源与浏览器要求见 [CI 方案](ci-proposal.md)。

---

## 2. 通信协议契约

### 2.1 WebSocket RPC（`ws://127.0.0.1:<port>/ws`）

浏览器与服务端的所有业务交互均走同源 WebSocket JSON-RPC 风格消息：

**请求格式**
```json
{
  "id": "req-uuid",
  "method": "project.list.all",
  "params": { "detailed": true }
}
```

**成功响应**
```json
{
  "id": "req-uuid",
  "ok": true,
  "result": { "...": "..." }
}
```

**错误响应**
```json
{
  "id": "req-uuid",
  "ok": false,
  "error": { "code": "CONFLICT", "message": "中文可读错误说明" }
}
```

**流式进度推送（用于导出与 3D 重渲）**
```json
{
  "event": "render.progress",
  "id": "req-uuid",
  "phase": "rendering",
  "done": 60,
  "total": 180
}
```

### 2.2 主要 RPC 方法域

| 方法前缀 | 负责模块 | 典型方法 |
| --- | --- | --- |
| `project.*` | `apps/server/src/store.ts` | `project.list.all`、`project.get.one`、`project.save.one`、`project.delete.one` |
| `demo.*` | `apps/server/src/demos.ts` | `demo.list.all`、`demo.get.one` |
| `library.*` | `apps/server/src/library.ts` | `library.list.all`、`library.save.one`、`library.delete.one` |
| `audio.*` | `apps/server/src/audio-library.ts` | `audio.list.all`、`audio.save.one`、`audio.delete.one` |
| `model.*` | `models.ts` / `model-program.ts` / `model-replace.ts` / `model-rig.ts` | `model.list.all`、`model.save.one`、`model.generate.one`、`model.replace.one`、`model.rig.one`、`model.inspect.one`、`model.repair.one` |
| `character.*` / `scene.*` | `characters.ts` / `scenes.ts` / `outfits.ts` | `character.design.one`、`character.build.one`、`scene.design.one`、`scene.build.one` |
| `media.*` | `assets.ts` / `music.ts` / `render.ts` | `media.ai.status`、`media.image.generate`、`media.video.generate`、`media.animation.generate`、`media.voice.generate`、`media.music.generate`、`media.script.generate`、`media.render.mp4` |
| `settings.*` | `provider-settings.ts` / `music-settings.ts` | `settings.providers.get`、`settings.providers.save`、`settings.music.get`、`settings.music.save` |
| `usage.*` | `usage.ts` | `usage.list.all`、`usage.overview` |
| `publish.*` | `publish.ts` | 平台绑定状态、小红书扫码登录与发布提交 |
| `team.*` / `catalog.*` | `team-relay.ts` / `team-bundle.ts` | 团队 OTP 登录、成员绑定/邀请、工程分享打包与付费 3D 资产下载 |
| `tripo.*` | `tripo.ts` | `tripo.status`、`tripo.create`、`tripo.create.image`、`tripo.rig`、`tripo.animate`、`tripo.task`、`tripo.download` |

### 2.3 同源 HTTP 端点

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/health` | `GET` | 健康检查，返回 `{"ok":true}` |
| `/media/<sha256>.{jpg,mp4,mp3}` | `GET`/`HEAD` | 内容寻址媒体读取，支持 `Range` 字节范围 |
| `/media/import` | `POST` | 本地图片 / 视频 / 音频导入与校验转码 |
| `/models/<sha256>.glb` | `GET` | 内容寻址 GLB 模型读取 |
| `/models/picks/<sha256>.{json,png}` | `GET` | 逐帧三维对象拾取索引与 ID 图集（缺失 `.json` 时返回 `null`） |
| `/exports/<uuid>.mp4` | `GET`/`HEAD` | 导出成片下载，支持 `Range` |

---

## 3. 常见扩展指南

### 3.1 新增或调整一个 AI Provider 路由
1. 在 `packages/shared/src/providers.ts` 扩展路由 Schema 与默认值。
2. 在 `apps/server/src/provider-settings.ts` 处理脱敏读取与安全写入，在 `provider-targets.ts` 解析目标端点。
3. 在 `apps/server/src/ai-provider.ts` 或 `local-provider.ts` 实现调用与错误归一化（确保严禁泄露密钥且支持 `AbortSignal`）。
4. 在 `apps/web/src/ProviderSettings.tsx` 补齐设置面板交互，并在 `provider-routing.test.ts` / `local-provider.test.ts` 添加回归测试。

### 3.2 扩展 Three.js 3D 能力（材质 / 语义槽位 / 粒子 / 运镜）
1. **保持 100% 通用**：所有新能力通过 `packages/shared/src/model.ts`（`ModelSpec`）或 `apps/server/src/three-director.ts`（`StageDirectionSchema`）声明，**禁止往 `engines/threejs/` 硬编码某个具体项目或剧本的 preset**。
2. 在 `engines/threejs/scene-builder.ts` 实现新材质或部件角色，同步更新 `model-program.ts` 的提示词与 `auditModelSpec` 体检规则。
3. 若涉及舞台新节点或动画，在 `engines/threejs/stage-renderer.ts` 同步维护 `pick` 通道的 ID 分配与恢复逻辑，保证拾取图集精确无偏色。
4. 扩展 `apps/server/src/drama-workflow.test.ts` 覆盖真实 GLB 构建、渲染、拾取图集尺寸与 `replaceModel` 重渲验证。

### 3.3 新增前端交互与编辑台面板
- 严格遵循 `apps/web/src/editor.ts` 的不可变状态更新与撤销栈接口（通过 `e.commit(nextProject)` 提交变更，切工程通过 `e.replace(project, view)`）。
- 样式放在组件同名 `.css` 文件中并限定作用域，复用 `studio.css` 的 CSS 变量（`--mint`、`--edge`、`--note`、`--panel` 等）。
- 弹窗在 `1280×720` 与 `390×844` 下必须保持底部操作栏始终可见（使用内部滚动体 + sticky/flex footer）。

---

## 4. 测试策略与代码质量门槛

在上文的隔离环境中，也可单独运行一个用例文件。

```bash
# 运行单个服务端测试文件
TMPDIR="$PWD/tmp" node --import tsx --test apps/server/src/drama-workflow.test.ts

# 运行单个前端真实浏览器测试（Playwright）
TMPDIR="$PWD/tmp" node --import tsx --test apps/web/src/ModelControl.test.ts

# 运行独立 Relay 全量测试
TMPDIR="$PWD/tmp" pnpm relay:test
```

### 提交前检查清单
- [ ] `TMPDIR="$PWD/tmp" pnpm verify:release` 全部通过（工作台单测 + Relay 测试 + 语法/类型/Vite 构建）
- [ ] UI 或 3D 改动已通过真实浏览器截图目检（桌面 `1440×850` / `1280×720`、移动端 `390×844`，`0` console/page error、`0` 水平溢出）
- [ ] 未将临时文件、调试脚本或个人密钥提交到 Git
