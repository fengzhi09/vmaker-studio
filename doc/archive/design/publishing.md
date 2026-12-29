# 工作台锁屏与多平台发布

更新于 2026-12-23 22:34（+08:00）。[变更记录](changelog.md) · [本机工作台](http://127.0.0.1:5288/)

## 离开工作台

顶栏齿轮打开设置，可切换[模型设置](providers.md)、平台设置和[团队设置](../../../apps/relay/README.md)。切换页签保留未保存的模型配置。点击旁边的锁，首次输入两次 4 至 12 位数字 PIN，点「保存并锁定」。以后点击锁图标直接遮住工作台。在锁定页输入当前 PIN 解锁，也可以用当前 PIN 改码或关闭锁屏。

锁屏只遮挡当前浏览器、当前来源中的 vmaker 页面。刷新仍锁定，同源标签页同步。使用浏览器本地存储保存加盐校验值和锁定状态。它不加密工程或媒体文件，也无法保护其他浏览器、系统桌面和服务接口。离开电脑请同时锁定操作系统。

## 连接发布账号

| 平台 | 首次连接 | 提交前 |
| --- | --- | --- |
| YouTube、抖音、TikTok、哔哩哔哩、X | 在 [AiToEarn](https://aitoearn.cn/) 取得 API Key，到「设置 → 平台设置」保存 Key。在对应平台点「绑定账号」，打开授权页或扫码，确认后等待账号列表刷新 | 选择实际接收账号和可见范围。TikTok 需明确选择隐私，哔哩哔哩需填原创投稿分区编号 |
| 小红书 | 在「设置 → 平台设置」点「小红书登录」，由工作台启动本机连接器并在页内显示二维码。在手机确认后自动刷新，也可在「导出 → 发布」扫码 | 选择小红书账号和可见范围。第三方连接器需要独立登录，无法连接时可下载成片后到[创作中心](https://creator.xiaohongshu.com/)手动投稿 |

绑定不会发布作品。离开扫码面板会停止轮询，二维码过期可刷新。若小红书返回 300012，工作台显示平台限制原因，此时无法完成登录。请按平台提示处理后再试。

AiToEarn 可通过服务的 `AITOEARN_API_KEY` 环境变量配置。环境变量优先，界面清除只影响本机存档。请仅使用有权管理的账号。使用 AiToEarn 的视频、标题、正文和选中账号会提交给该第三方服务，使用小红书连接器会将导出文件路径与文案交给本机服务。两条路径可单独使用。

## 从导出到发布

1. 在「导出」生成 MP4，点「前往多选发布」。也可以在导出前通过「发布」页签配置账号。
2. 勾选目标账号，核对标题、正文、可见范围、原创归属和 AI 声明。仅勾选 YouTube 或 X 时可以留空正文。勾选 AI 声明时，小红书正文会补充“含 AI 生成内容”。
3. 点「确认发布到 … 个账号」。系统逐项显示结果。待操作时按链接提示在手机继续，状态不明时先刷新或查看平台后台，避免重复投稿。

```mermaid
flowchart LR
  A[已导出 MP4] --> B[勾选账号并确认]
  B --> C[后端校验导出文件及账号]
  C --> D[AiToEarn 一次上传]
  D --> E[同一发布请求包含所选账号]
  C --> F[本机小红书 MCP 读取成片]
  E --> G[按账号查询进度或手机确认]
  F --> H[按回执显示提交结果]
```

同一次提交会并行分发。各平台审核与最终公开时间可能不同。小红书连接器接收任务后只标记「已提交」。抖音等平台还可能需要用户确认。外部服务应答不确定时不自动重发。当前发布使用本次导出窗口的成片，关闭前请核实结果。

## 接口与部署

绑定账号使用 `publish.auth.start`、`publish.auth.status`，小红书使用 `publish.xhs.login`、`publish.xhs.status`。后端用 `publish.settings.get`、`publish.settings.save`、`publish.send`、`publish.status`。前端只能指定当前工作台导出的 `/exports/<UUID>.mp4`。上传前校验文件、平台、账号和选项，拒绝重复提交和链接文件。账号设置不回显密钥。

- [AiToEarn 开源项目](https://github.com/yikart/AiToEarn)的[开放平台](https://docs.aitoearn.cn/)提供账号、素材签名上传和[多平台 Flow](https://docs.aitoearn.cn/477782797e0.md)。[状态枚举](https://github.com/yikart/AiToEarn/blob/625d43846ee5e1315e1177f166c9084540d075ee/project/aitoearn-backend/libs/aitoearn-server-shared/src/enums/publish.enum.ts)区分排队、提交、用户操作、失败和取消。[抖音可见性](https://developer.open-douyin.com/docs/resource/zh-CN/dop/develop/openapi/video-management/douyin/create-video/video-create)由用户选择。
- [小红书分享开放平台](https://agora.xiaohongshu.com/doc)当前标示暂停接入。AiToEarn 的小红书选项要求提供已完成的作品链接。本机连接器采用支持系统 Chrome 的 [xiaohongshu-mcp 源码](https://github.com/xpzouying/xiaohongshu-mcp/tree/a32150a83f783aeaea88a58628cd7d1d7a70b7b1)。在该版本源码根目录应用本仓库的 [ARM64 页面加载补丁](../../../scripts/xiaohongshu-arm64-navigation.patch)，以 Go 编译根目录与 `./cmd/login`，分别放在 `~/.local/share/vmaker-v5/xiaohongshu/bin/`，文件名为 `xiaohongshu-mcp` 与 `xiaohongshu-login`。只监听 `127.0.0.1:18060`。连接器仅应在本机可信环境使用。无需发布时可执行 `systemctl --user stop vmaker-v5-xiaohongshu.service`。

## 本机验收

2026-12-23 在隔离数据目录真实导出 MP4。用模拟账号完成三轮六平台提交，每轮记录到一次云端上传、一个五账号 Flow 和一次本机小红书请求。空白环境下，小红书连接器返回未登录，工作台不允许提交。尚未使用真实平台账号发稿。浏览器实测刷新、两次 Esc、错误 PIN 及同源多标签锁定。正式服务核对了 390、768、1024、1280 和 1440 像素宽度下的顶栏入口。发布验收命令 `pnpm verify:release` 通过 549 项测试及生产构建。

本轮在隔离浏览器验证了设置内扫码、取消、更新与过期、五个平台的模拟授权以及发布页同步。已验证本机连接器启动。当前网络的小红书实测返回 300012，尚未完成真实账号扫码登录。
