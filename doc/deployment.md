# vmaker 部署与运维指南

更新于 2026-12-31 10:43（北京时间）。[变更记录](changelog.md)

本指南面向自托管用户与运维人员，覆盖 **Docker Compose 一键部署**、**本机运行与 systemd 托管**、**团队 Relay 与付费 3D 资产运维**，以及完整的环境变量和故障排查参考。

---

## 1. 运行环境要求

### Docker 方式（推荐）
- Docker Engine 24+ 与 Docker Compose v2
- 支持 `linux/amd64`（x86_64）与 `linux/arm64`（如 Apple Silicon Linux VM、DGX Spark / GB10 等 ARM64 服务器）
- 镜像内已自包含 Node 24、Chromium、FFmpeg 与中文字体，**无需安装 Godot 或 Blender**

### 本机直接运行
- **Node.js 24+**（推荐与 `package.json` 一致的 `pnpm@11.23.0`）
- **Chrome 或 Chromium**（用于 Three.js 无头 WebGL 渲染与离线逐帧导出）
- **FFmpeg** 与 **ffprobe**（在 `PATH` 中可执行）
- **中文字体**（如 `Noto Sans CJK` 或 `fonts-wqy-zenhei`，防止导出的中文标题/字幕缺字）

---

## 安装后让 AI 助手发现 MCP

启动后，用同一台工作台的地址检查是否可用。下面以 Docker 默认端口为例。源码运行时改为 `5288`，自定义端口按实际地址填写。

```sh
curl -fsSI http://127.0.0.1:5388/health
curl -fsS http://127.0.0.1:5388/llms.txt
```

第一条命令查看健康状态和指向 AI 说明书的 `Link` 头。第二条读取本机说明，无需令牌。后台启动时也可在 `docker compose logs studio` 中查找 VMaker MCP。旧版本如果没有此入口，先读仓库里的 [AI 说明书](llms.txt)，再按下文更新工作台。

MCP 客户端在宿主机以 stdio 启动桥接器。工作台 HTTP 端口用于访问界面和说明，不能填成远程 MCP URL。只安装时不需要配置客户端。要接入时按[令牌和客户端配置](mcp.md)操作，用 `vmaker_status` 核实连接。

## 2. Docker Compose 部署（工作台 + 团队 Relay）

仓库根目录的 `docker-compose.yml` 编排了两个服务：

- `studio`：vmaker 工作台（默认映射 `127.0.0.1:5388 -> 5388`），数据卷 `vmaker-v5-data -> /var/lib/vmaker-v5`
- `relay`：团队协作与付费 3D 素材中继服务（共享 `studio` 网络命名空间，监听 `127.0.0.1:5391`），数据卷 `vmaker-v5-relay -> /var/lib/vmaker-relay`

### 启动与升级

```bash
# 首次构建并后台启动
docker compose up -d --build

# 查看容器健康状态
docker compose ps

# 验证健康检查
curl -sf http://127.0.0.1:5388/health
```

代码更新后重建并滚动重启工作台（不影响已有数据卷）：

```bash
docker compose build studio && docker compose up -d studio
```

如果同时运行 Relay，替换 `studio` 容器后要让 Relay 加入新容器的网络。等传输结束再执行以下命令，保留现有数据卷。最后一条命令应输出 `200`。

```bash
docker compose up -d --force-recreate --no-deps --no-build --wait relay
docker compose exec -T studio node -e 'fetch(process.env.VMAKER_RELAY_URL + "/health").then(r => console.log(r.status))'
```

### 工作台的模型设置

本机 5288 和 Docker 5388 分别保存模型设置。在启动 Compose 的终端中导出 `MINIMAX_CN_API_KEY` 或 `MINIMAX_API_KEY`，再启动工作台。Compose 只把这两个变量传给 `studio`。运行时优先使用非空的 `MINIMAX_CN_API_KEY`，其次是 `MINIMAX_API_KEY`，最后才是「设置 → 模型设置」中保存的 MiniMax 密钥。

如果终端中还没有密钥，可用 Bash 隐藏输入。已在启动环境配置好变量的用户可以跳过前两行。

```bash
read -rsp 'MiniMax API Key ' MINIMAX_CN_API_KEY && echo
export MINIMAX_CN_API_KEY
docker compose up -d studio
docker compose up -d --force-recreate --no-deps --no-build --wait relay
```

在 5388 的「设置 → 模型设置 → 授权管理」确认来源为环境变量。更换或移除变量后，请在新环境中重新执行上面两条 Compose 命令。已创建容器直接重启仍沿用创建时的环境。请勿分享完整的 Compose 配置输出或容器检查结果，它们可能包含环境变量的值。

使用本地模型时，请填写容器可以访问的地址。容器中的 `127.0.0.1` 指向容器自身。

环境变量提供的密钥不会写入工作台配置文件。手动填写的密钥随本实例的模型设置保存在数据卷的 `music-settings.json` 中。下方的素材迁移命令已排除这个文件。重建镜像时请保留数据卷。

### 将本机已有数据同步至 Docker 卷（可选）

```bash
tar -C "$HOME/.vmaker/v5" --exclude='music-settings.json' -cf - \
  projects library.json models.json audio-library.json media models model-picks model-sources exports \
| docker exec -i vmaker-v5-studio-1 tar -C /var/lib/vmaker-v5 -xf -
```

---

## 3. 本机源码运行与 systemd 托管

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

默认监听 `http://127.0.0.1:5288/`，数据存储在 `~/.vmaker/v5/`。如需通过 `systemd --user` 常驻运行，可创建 `~/.config/systemd/user/vmaker-v5-studio.service`：

```ini
[Unit]
Description=vmaker Studio
After=network.target

[Service]
Type=simple
WorkingDirectory=/path/to/vmaker
Environment=VMAKER_V5_PORT=5288
Environment=VMAKER_CHROME=/usr/bin/google-chrome
ExecStart=/usr/bin/env node --import tsx apps/server/src/index.ts
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

启用与日常运维：

```bash
systemctl --user daemon-reload
systemctl --user enable --now vmaker-v5-studio.service
systemctl --user status vmaker-v5-studio.service
curl -sf http://127.0.0.1:5288/health
```

### 排查本机 ACE-Step 音乐生成失败

**已配置**表示工作台保存了服务地址。若音乐任务立即失败，先检查音乐服务本身。

```bash
curl -fsS http://127.0.0.1:8001/health
journalctl --user -u vmaker-v5-acestep.service -n 100 --no-pager
```

查看 `data.models_initialized`。延迟加载时，首次请求前该值可以为 `false`。如果请求失败后仍为 `false`，在 ACE-Step 安装目录用服务自己的 Python 检查依赖。

```bash
.venv/bin/python -c 'from vector_quantize_pytorch import ResidualFSQ; from diffusers.models import AutoencoderOobleck'
```

按所装 ACE-Step 版本的锁文件修复依赖。在本机 GB10 的 Python 3.12 环境中，`vector-quantize-pytorch==1.34.5` 需要 `torch-einops-utils`，实测使用 `0.2.11`。遇到 `resolve_revision` 导入错误时，实测可用的组合为 `diffusers==0.37.1` 和 `huggingface-hub==0.36.2`。

如果已备齐 Turbo、VAE 和 Qwen3 文本编码器权重，可以让服务在启动时直接加载。以下配置适用于安装在 `~/.local/share/vmaker-v5/ace-step` 的本机 CUDA 服务。将它保存到 `~/.config/systemd/user/vmaker-v5-acestep.service.d/20-installed-model.conf`。它会跳过原启动脚本的下载和自动注册步骤。

```ini
[Service]
WorkingDirectory=%h/.local/share/vmaker-v5/ace-step
Environment=ACESTEP_CONFIG_PATH=acestep-v15-turbo
Environment=ACESTEP_DEVICE=cuda
Environment=ACESTEP_INIT_LLM=false
Environment=ACESTEP_NO_INIT=false
Environment=HF_HUB_OFFLINE=1
Environment=ACESTEP_DOWNLOAD_SOURCE=huggingface
ExecStart=
ExecStart=%h/.local/share/vmaker-v5/ace-step/.venv/bin/acestep-api --host 127.0.0.1 --port 8001
```

等现有任务结束后，运行 `systemctl --user daemon-reload` 和 `systemctl --user restart vmaker-v5-acestep.service`。确认 `/health` 返回 `models_initialized: true` 和预期模型名。到编辑台的**音乐与音效**中，选择 **ACE-Step 原生**，用测试歌词生成并试听一首歌。自动制作失败后，点**重试**会先返回制作清单。核对分镜数和调用次数后再确认。

---

## 4. 团队 Relay 与付费 3D 资产运维

`apps/relay` 是完全独立的 Node.js + SQLite 服务，可与工作台同机部署，也可独立部署到公网官网域名后供多个工作台连接。

### 核心权限模型
- **邮箱验证码认证**：登录、首次设密、修改密码均校验邮箱 OTP；绑定与解绑团队成员要求同时提供手机号和邮箱。
- **线下收款 + 管理员开通**：
  - 团队负责人创建团队后获得团队编号；管理员确认收款后通过管理员白名单账号（`VMAKER_RELAY_ADMINS`）按团队编号开通、续期或停用团队订阅权益，成员共享团队有效期；
  - 付费 3D 模型与场景采用 **单件素材 × 买家邮箱** 独立授权，管理员线下收款后开通，买家可重复下载（不因团队订阅自动解锁），撤销授权后立即禁止下载。
- **发信配置**：
  - 开发 / 本机联调：`VMAKER_RELAY_DEV_MAIL=1` 时不发送真实邮件，验证码写入 Relay 本地开发收件箱接口便于联调；
  - 生产发信：关闭 `VMAKER_RELAY_DEV_MAIL`，配置 `RESEND_API_KEY` 与 `VMAKER_RELAY_FROM`。

### 独立启动 Relay

```bash
VMAKER_RELAY_HOST=127.0.0.1 \
VMAKER_RELAY_PORT=5391 \
VMAKER_RELAY_HOME="$HOME/.vmaker/relay" \
VMAKER_RELAY_ADMINS="admin@example.com" \
VMAKER_RELAY_WORKBENCH_URL="https://studio.example.com/" \
pnpm relay:start
```

---

## 5. 环境变量参考

### 工作台（`apps/server`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `VMAKER_V5_HOST` | `127.0.0.1` | 监听地址（仅允许 `127.0.0.1`、`localhost`、`::1`、`0.0.0.0`） |
| `VMAKER_V5_PORT` | `5288` | HTTP 与 WebSocket 端口（Docker 默认 `5388`） |
| `VMAKER_V5_HOME` | `~/.vmaker/v5` | 本机数据根目录（工程、素材库、媒体、3D 模型、导出） |
| `VMAKER_CHROME` | `/usr/bin/google-chrome` | 无头渲染与导出所用 Chrome / Chromium 可执行文件路径 |
| `VMAKER_RELAY_URL` | 未设置 | 团队与付费素材中继服务地址（如 `http://127.0.0.1:5391`） |
| `MINIMAX_CN_API_KEY` | 未设置 | 优先使用的 MiniMax 官方 API 密钥 |
| `MINIMAX_API_KEY` | 未设置 | 上一项为空时使用的 MiniMax 官方 API 密钥 |
| `TRIPO_API_KEY` | 未设置 | 可选 Tripo 3D API 密钥（用于图生 3D / 自动绑骨） |
| `TRIPO_REGION` | `ov` | Tripo 站点区域（`ov` 国际站 / `cn` 国内站） |

### 团队中继服务（`apps/relay`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `VMAKER_RELAY_HOST` | `127.0.0.1` | Relay 监听地址 |
| `VMAKER_RELAY_PORT` | `5391` | Relay 监听端口 |
| `VMAKER_RELAY_HOME` | `~/.vmaker/relay` | SQLite 数据库、分享工程包与付费 3D 资产目录 |
| `VMAKER_RELAY_ADMINS` | 空 | 逗号分隔的管理员邮箱白名单（用于开通团队与付费素材权限） |
| `VMAKER_RELAY_PUBLIC_URL` | `http://127.0.0.1:<port>` | 对外可访问地址（用于生成邀请链接） |
| `VMAKER_RELAY_WORKBENCH_URL` | `http://127.0.0.1:5288/` | 工作台落地页地址（邀请页跳转定位到团队设置） |
| `VMAKER_RELAY_DEV_MAIL` | `0` | 设为 `1` 启用本地回环开发收件箱，不走外部发信 |
| `RESEND_API_KEY` / `VMAKER_RELAY_FROM` | 未设置 | 生产环境 Resend 邮件服务密钥与发件人地址 |

---

## 6. 数据目录布局与备份

工作台所有持久化状态集中存放在 `VMAKER_V5_HOME` 下，备份整个目录即可完整迁移：

```text
<VMAKER_V5_HOME>/
├── projects/<uuid>.json           # 工程文件（仅存媒体与模型的 SHA-256 引用，不含密钥）
├── library.json                   # 跨工程共享的人物 / 场景 / 动作素材库
├── models.json                    # 3D 模型库清单
├── audio-library.json             # 音乐与音效库清单
├── media/<sha256>.{jpg,mp4,mp3}   # 内容寻址媒体文件
├── models/<sha256>.glb            # 内容寻址 3D GLB 模型
├── model-picks/<sha256>.{json,png}# Three.js 逐帧对象拾取图集与元数据
├── model-sources/<sha256>.three.json # Three.js 确定性重渲配方
├── exports/<uuid>.mp4             # 导出的成片 MP4
├── usage/                         # 按月/按工程的调用用量日志
└── music-settings.json            # 模型来源、服务地址与手动保存的授权（权限 0600）
```

> 迁移或分享给他人时，切勿打包 `music-settings.json` 等本机密钥配置文件。

---

## 7. 常见故障排查

| 现象 | 排查方式与处理 |
| --- | --- |
| Three.js 渲染或 MP4 导出报找不到浏览器 | 确认本机已安装 Chrome/Chromium，并设置 `VMAKER_CHROME=$(which google-chrome \|\| which chromium)` |
| 导出视频中文标题/字幕显示方块 | 安装中文字体包（Debian/Ubuntu：`fonts-noto-cjk` 或 `fonts-wqy-zenhei`）后重启服务 |
| WebSocket 连接被拒绝 `403` | 工作台仅放行 `127.0.0.1` / `localhost` 同源访问；确认浏览器地址栏端口与 `VMAKER_V5_PORT` 一致 |
| Docker 启动后无法读取旧工程 | 确认数据卷已挂载到 `/var/lib/vmaker-v5` 且目录属主为容器内 `node` 用户 |
| 本地 OmniVoice 提示「不是有效 WAV」 | 确保运行最新版本服务端（已兼容流式 WAV `0xFFFFFFFF` 数据块头） |
