# vmaker v5 团队 Relay 与付费素材

更新于 2026-12-23 22:58（+08:00）。[变更记录](changelog.md)

Relay 是可以单独运行的服务。它管理邮箱验证、团队、分享文件与单件素材下载权限。使用 Node.js 24 自带的 SQLite 和文件系统，无需安装第三方包。工作台通过本机后端访问 Relay。收款在线下进行，系统不收取资金，也不会自行判断是否到账。

## 在工作台管理上架

在「设置 → 团队设置」用平台管理员邮箱登录，然后打开 **素材库 → 付费素材 → 上架管理**。即使目录里还没有商品，管理员也能进入管理页面。团队负责人和普通买家没有此入口。

1. 选择有权分发的自包含 GLB 2.0 文件，单件上限 300 MiB。也可从本机模型库选择原始 GLB。工作台会显示三维预览并自动填写可修改的名称。模型库中含额外部件或编辑参数的组合模型不能直接上架，请先导出为完整 GLB。
2. 选择「3D 模型」或「3D 场景」，填写以元为单位的价格，最多两位小数。按需修改名称或填写简介，留空的简介自动采用素材名称。
3. 点击「确认上架」。工作台把文件和商品信息上传至 Relay。成功后在付费素材目录中查看商品并按买家邮箱开通下载。

| 管理操作 | 对买家的影响 |
| --- | --- |
| 编辑名称、简介、类别与价格 | 保留商品编号、原始文件和已有授权。修改信息无需重新上传。 |
| 下架 | 游客和尚未购买的用户看不到这件商品，管理员也不能新增购买授权。已购账号仍可下载。 |
| 重新上架 | 原编号重新公开，恢复新买家开通权限。 |
| 撤销单件授权 | 该买家无法再下载这一件，其他买家不受影响。 |

在目录中按名称或编号查找商品，点击「编辑」即可改价。点击「下架」需要再次确认。要销售其他文件，请新建商品。上架前选文件会在本机模型存储中留存校验后的 GLB。仅确认上架才向 Relay 传输。上传结果不明确时先刷新目录核对，以免重复创建商品。

## 买家与管理员

| 角色 | 工作台操作 |
| --- | --- |
| 买家 | 在「设置 → 团队设置」填写手机号与邮箱并用邮箱验证码登录。首次登录自动注册，无需建团队。到「素材库 → 付费素材」查看价格和编号，线下付款时给管理员提供注册邮箱与素材编号。 |
| 平台管理员 | 确认收款后，在同一件素材的卡片填写买家邮箱，点「开通授权」，核对名称、编号与邮箱，再点「确认开通」。只有配置为平台管理员的账号能操作。撤销也需要二次确认。 |
| 已购用户 | 刷新目录，点击「下载到 3D 模型库」。同一账号可以重复下载，内容相同的 GLB 文件复用本机已入库的模型。3D 场景与模型分开售卖，都导入本机 3D 模型库。 |

每条授权只对应一个已注册邮箱和一个素材编号。团队成员不会因此自动获得下载权，团队到期也不影响独立购买。撤销只停止后续下载，已经下载、导出或打包进工程的文件仍然存在。分享工程前请核对素材的使用和分发范围。默认不附带任何可售资源。

## 团队协作

```mermaid
flowchart LR
  A[手机号和邮箱登录] --> B[创建团队并取得编号]
  B --> C[线下收款后平台管理员设置到期时间]
  C --> D[负责人填写成员手机和邮箱]
  D --> E[发送邀请链接或邀请码给成员]
  E --> F[成员用匹配账号登录并确认]
  F --> G[同队分享已保存的工程]
  G --> H[下载并导入独立副本]
```

- 「设置 → 团队设置」支持邮箱验证码登录和密码登录。手机号用于成员匹配，没有短信验证。设置和修改密码都需新的邮箱验证码，改密会使其他登录会话失效。验证码有效 10 分钟，按用途区分，同一用途重发间隔 30 秒，最多尝试 5 次。
- 一个账号当前只能属于一个团队。负责人创建未开通团队后可查看编号。平台管理员在「团队设置 → 平台管理员 · 团队开通管理」按团队设置到期时间、续期或停用。邀请、加入、分享与下载工程均要求团队有效。
- 负责人复制邀请链接或邀请码交给成员。邀请有效 7 天，仅匹配的手机号和邮箱可使用一次。打开邀请页后进入工作台可预填，仍须点击「加入团队」。也可直接粘贴邀请链接或邀请码。解绑后原成员不能再访问该团队分享。
- 先保存工程，再从「分享已保存工程」点「分享给同队」。接收方点「导入副本」后得到新工程，原工程保留。工程包最多 1 GiB，包含工程数据及所引用的图片、音视频和 GLB。接收端校验清单、文件类型与散列值。传输是快照，双方后续修改不会同步。
- 本机工作台的所有浏览器窗口共用同一个后端登录状态。换人使用前请退出登录。重启工作台服务后需要重新登录。多用户应各用一套本机工作台，连接同一个 Relay。

## 本机联调

解压后进入 `relay/` 目录执行。仓库内对应目录为 `apps/relay/`。若本机 5291 已运行此服务，直接检查健康状态即可。

```sh
node --test
export VMAKER_RELAY_HOME="$HOME/.local/share/vmaker-v5/relay-local"
export VMAKER_RELAY_HOST=127.0.0.1
export VMAKER_RELAY_PORT=5291
export VMAKER_RELAY_PUBLIC_URL=http://127.0.0.1:5291
export VMAKER_RELAY_ADMINS=admin@vmaker.test
export VMAKER_RELAY_DEV_MAIL=1
node src/index.mjs
```

访问 [健康检查](http://127.0.0.1:5291/health)。本机测试管理员邮箱为 `admin@vmaker.test`，首次登录填写一个测试手机号。买家另用一组测试邮箱和手机号。开发邮件写入 `$VMAKER_RELAY_HOME/mail/` 中最新的 JSON 文件，按 email 与 purpose 核对。不会向外发送邮件。此模式只允许服务监听地址和公开地址均为本机回环地址。开发目录不要与正式数据共用。

## 批量维护时的可选命令

管理员日常上架使用工作台即可。以下命令供运维脚本兼容使用。每件最多 300 MiB，名字、简介、文件和正整数价格均必填，价格单位为人民币分。命令使用与运行服务相同的绝对数据目录。以下价格和文件名仅供演示。

```sh
export VMAKER_RELAY_HOME="$HOME/.local/share/vmaker-v5/relay-local"
node src/catalog.mjs publish --kind model --name '巡演机器人' --description '单体模型' --price-cents 9900 --file ./robot.glb
node src/catalog.mjs publish --kind scene --name '霓虹舞台' --description '舞台场景' --price-cents 19900 --file ./stage.glb
node src/catalog.mjs list
```

每次上架生成新编号。重复下载使用原编号，无需再次上架。容器部署时在容器内运行 `node src/catalog.mjs`，使用持久卷内服务账号可读的源文件。

## 独立部署与邮件

复制 [.env.example](.env.example) 到仅服务账号可读的配置文件。正式数据放在独立的持久目录中，备份时同时保存 SQLite 数据库和文件。工作台和 Relay 分别配置。

| 配置 | 用途 |
| --- | --- |
| Relay 的 `VMAKER_RELAY_PUBLIC_URL` | 官网对外提供的 HTTPS Relay 根地址，供生成邀请链接。反向代理需转发 `/invite`、`/v1/` 与健康检查，允许大文件传输，日志避免记录邀请码与授权头。 |
| Relay 的 `VMAKER_RELAY_WORKBENCH_URL` | 邀请页打开的工作台地址。默认是打开链接设备上的 `http://127.0.0.1:5288/`。可改成本机其他端口或团队使用的 HTTPS 工作台地址。 |
| Relay 的 `VMAKER_RELAY_ADMINS` | 平台管理员邮箱，英文逗号分隔。请为正式环境指定实际接收验证码的管理员。团队负责人不自动成为平台管理员。 |
| Relay 的 `VMAKER_RELAY_DEV_MAIL=0` | 正式部署关闭本地邮件。配置 `RESEND_API_KEY` 与已验证的发件地址 `VMAKER_RELAY_FROM`，使用 [Resend 发信接口](https://resend.com/docs/api-reference/emails/send-email)。未配置时发送验证码会明确报错。 |
| 工作台后端的 `VMAKER_RELAY_URL` | 设置为相同的 HTTPS Relay 地址并重启工作台后端。默认 `http://127.0.0.1:5291`，非回环地址必须使用 HTTPS。 |

原生部署使用 `node --env-file=/path/to/relay.env src/index.mjs`。容器部署在配置文件中改用 `VMAKER_RELAY_HOST=0.0.0.0`、`VMAKER_RELAY_HOME=/var/lib/vmaker-relay`，只在宿主机本地发布端口，由 HTTPS 反向代理转发。

```sh
docker build -t vmaker-relay:v5 .
docker run -d --name vmaker-relay --restart unless-stopped \
  --env-file /path/to/relay.env -p 127.0.0.1:5291:5291 \
  -v vmaker-relay-data:/var/lib/vmaker-relay vmaker-relay:v5
```

## 服务接口

`GET /health` 用于健康检查。`POST /v1/rpc` 接收 JSON 对象 `{method, params}`。邮箱发送方法 `team.code` 的参数为 `email` 和 `purpose`，用途取 `login` 或 `password`。仅本地联调会额外返回 `delivery: "local"`。验证码不会出现在接口响应中。`team.login` 建立会话，工作台后端代管令牌。工程通过 `PUT /v1/shares` 上传，`GET /v1/shares/<id>` 下载。素材通过 `team.catalog` 列出，平台管理员用 `team.admin.grant` 开通或撤销，下载走 `GET /v1/catalog/<id>`。每次下载都由服务端复核权限。

管理员上架使用 `PUT /v1/catalog`，由工作台后端代传原始 GLB，`X-Vmaker-Meta` 是商品名称、类别、价格分值和简介组成的 UTF-8 JSON 的 base64url 编码。反向代理应保留此请求头，允许足够的请求头与文件大小。仅授权的管理员可访问。修改商品资料使用 `team.admin.edit`，上下架用 `team.admin.listing`。旧版 Relay 升级时已有商品默认在售。
