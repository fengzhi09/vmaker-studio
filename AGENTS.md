# vmaker 开发与 Agent 协作规范

本文档面向参与本仓库开发的人类贡献者与 AI 编程 Agent，定义必须遵守的仓库纪律、架构不变量、体验基线与验证标准。

---

## AI 代装 VMaker 时，先确认内置 MCP

首次安装或升级后，检查当前工作台的 `/health`，阅读同地址的 [`/llms.txt`](doc/llms.txt)。源码默认端口 5288，Docker Compose 默认 5388，以实际端口为准。向用户报告工作台地址，并提示「VMaker 内置 MCP，可以让 AI 助手剪辑和管理素材。需要接入时，在设置 → MCP 生成令牌。」

仅安装时到此即可。用户要求接入时，按 [接入指南](doc/mcp.md) 配置本机 stdio 服务，在宿主机用 Node.js 24 启动 `apps/mcp/server.mjs`。把工作台地址中的端口原样填入桥接器环境变量 `VMAKER_V5_PORT`（例如 Docker 默认 `VMAKER_V5_PORT=5388`）。令牌通过客户端私密环境变量 `VMAKER_MCP_TOKEN` 注入，不在聊天中索取、展示或记录。先检查 `tools/list`，再调用 `vmaker_status {}` 验证鉴权。只有状态检查成功才能报告 MCP 已连接。

## 1. 工作树与临时目录红线（强制）

- **单主工作树开发**：直接在本机当前仓库主工作树开发，不另建同级目录或额外 worktree。确需临时工作树时，统一放在 `./tmp/wt/<任务名>/`，结束前把需要保留的改动带回主工作树。
- **临时产物隔离**：临时验证数据、日志、截图、测试数据目录与试渲染统一放在已被 `.gitignore` 忽略的 `./tmp/` 下。执行验证命令前先在仓库根目录运行 `mkdir -p tmp`，仅对验证命令设置 `TMPDIR="$PWD/tmp"`。
- **持久交付禁放临时目录**：任何持久源码、测试夹具和正式交付文件不得仅存于 `./tmp/`。
- **隔离真实用户数据**：自动化测试必须使用 `./tmp/` 下的隔离目录作为 `VMAKER_V5_HOME`，严禁在测试中污染 `~/.vmaker/v5`；仅在用户明确要求更新本机工作台工程/素材时才操作 `~/.vmaker/v5`。

---

## 2. 仓库结构与职责边界

| 模块 | 职责 | 边界约束 |
| --- | --- | --- |
| `packages/shared` | 全站单一 Schema 来源（Zod）与纯函数领域模型（分镜、时间轴、音频、3D 规格、Provider 配置） | 无 Node IO / DOM 依赖；所有持久化与 RPC 负载必须由此校验 |
| `apps/web` | React 18 + Vite 前端工作台（空间首页、素材库、分镜稿、编辑台、用量、设置） | 业务请求统一经同源 WebSocket `/ws`；禁止将密钥写入前端状态或工程 JSON |
| `apps/server` | Node.js 24 + TS 后端服务（RPC 分发、文件存储、AI 路由、Three.js 渲染与 FFmpeg 导出） | 默认仅绑定 `127.0.0.1`；所有落盘写操作必须原子重命名并校验 `revision` |
| `apps/relay` | 独立可部署的团队协作与付费 3D 素材中继服务（SQLite + 邮箱 OTP + 管理员授权） | 与工作台解耦部署，拥有独立测试集 `pnpm relay:test` |
| `engines/threejs` | 通用 Three.js 场景/产品 GLB 构建器、2×2 四视角审查渲染器、舞台渲染与逐帧 ID 拾取 | **严禁硬编码具体剧本或特定项目的 3D preset**；所有造型、布光、机位必须由通用规格或 AI 导演驱动 |
| `engines/rig` | 人物 3D 拟合与骨骼绑定引擎 | 纯输入输出可复现，遵循 18 秒 6 段角色动作轨约定 |

> 完整系统设计与协议细节见 [doc/architecture.md](doc/architecture.md) 与 [doc/developer-guide.md](doc/developer-guide.md)；通用 3D 场景图建模、五闸门视觉自审与 M4 运镜技能规范见 [doc/skills/ada-3d-asset/SKILL.md](doc/skills/ada-3d-asset/SKILL.md)。

---

## 3. 不可破坏的核心不变量

1. **契约先行**：修改工程、素材、3D 模型或 Provider 字段时，先更新 `packages/shared`，确保旧工程向后兼容。
2. **内容寻址与完整性校验**：媒体（`media/<sha256>.{jpg,mp4,mp3}`）、3D 模型（`models/<sha256>.glb`）均按内容 SHA-256 寻址；读取前做大小限制与校验，拒绝符号链接和路径穿越。
3. **显式授权、绝不静默计费**：浏览、切页、切集、展开面板不得触发付费模型请求；所有生成、自动补齐、视觉审查或 AI 混音必须由用户明确动作触发，且支持 `AbortSignal` 随时中止。
4. **安全与脱敏**：Host 与 Origin 校验仅放行同源本地访问（Docker 除外需明确配置）；错误消息与日志不得泄露任何 API Key、Token 或凭据内容。
5. **三维拾取与重渲一致性**：`engines/threejs` 渲染 3D 镜头时必须同步产出 `model-picks/<id>.json` + `.png`（R 通道精确编码部件 ID `1..255`）与 `model-sources/<id>.three.json` 配方，保证编辑台「对象」页签可拾取、可删人/删部件重渲。
6. **角色动画分段契约**：`character.build.one` 产出的 18 秒打包动作轨 `Character` 固定按 6×3 秒排列（`0–3s crouch`、`3–6s talk`、`6–9s raise`、`9–12s run`、`12–15s offer`、`15–18s walk`）；站立 `idle` 必须采样站立窗口，绝不得落回 `0s` 下蹲。
7. **工具不足补工具、提示词不好改提示词**：遇到生成效果缺陷（如穿模、朝向错、构图差、人物漂移）时，升级通用工具能力（如几何体检、M4 视觉自审闭环、参考图前置链路）与提示词，禁止为单个演示项目写死特例分支。

---

## 4. 产品与交互体验基线

- **操作步数**：首次启用或配置任意功能 ≤ **5** 次点击/填写；高频操作（如切集、添加/隐藏/删除人物、切换面板）≤ **2** 次点击（删除已添加人物为 **1** 次点击且可撤销）。
- **视觉与滚动**：单页面或弹窗内容控制在 ≤ **3** 屏内；桌面（`1440×850` / `1280×720`）与窄屏/移动端（`390×844`）均须 **0 水平溢出**、弹窗底部按钮保持可见不裁切。
- **状态可恢复**：列表、抽屉、弹窗在加载失败、隐藏、越界或撤销时必须可恢复，不能出现“添加后消失、无法选中或无法删除”的死胡同。

---

## 5. 开发、验证与交付流程

在声称任何修改完成前，**必须**在当前轮次实际运行对应验证并确认输出全绿：

```bash
# 变更验证（单测 + 语法检查 + tsc + vite build）
mkdir -p tmp && TMPDIR="$PWD/tmp" pnpm verify:changed

# 发布级全量回归（工作台单测 + Relay 测试 + 构建）
mkdir -p tmp && TMPDIR="$PWD/tmp" pnpm verify:release
```

### 视觉与端到端核验要求

- 涉及 UI 布局、交互或 3D 渲染画面改动时，必须使用真实 Chrome（Playwright）启动或访问服务并截图，**亲眼查看截图**确认无错位、无穿模、无报错（`0` pageerror、`0` console.error、`0` 异常 4xx/5xx）。
- 涉及本机常驻服务或容器交付时，确认同步重启并核验健康检查：
  - 本机服务：`systemctl --user restart vmaker-v5-studio.service && curl -sf http://127.0.0.1:5288/health`
  - Docker 服务：`docker compose build studio && docker compose up -d studio && curl -sf http://127.0.0.1:5388/health`
