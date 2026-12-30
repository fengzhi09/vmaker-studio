# 维护说明与官网

更新于 2026-12-30 23:44（UTC+8）。[变更记录](changelog.md) · [回到文档中心](README.md)

## 每篇文档解决一件事

- [仓库首页](../README.md)让第一次到访的人看见成片和工作界面，知道要安装什么，能用示例验证安装结果。
- [创作者手册](user-guide.md)按用户任务组织。先写入口和操作，再写预期变化、失败时能恢复什么、何时会产生费用。
- [开发者指南](developer-guide.md)提供可运行的命令、改动边界及测试入口。设计取舍写入 [ADR](decisions/changelog.md)，旧验收结果留在归档中。
- [变更记录](changelog.md)概括用户可见变化，链接到对应的操作指南。代码和文档在同一变更中更新。测试数量和临时目录留在当次验收记录中。

## 产品官网怎么发布

[官网](https://fengzhi09.github.io/vmaker-studio/)是一组静态文件。工作台、模型服务和项目数据均在用户本机。用浏览器打开 [index.html](index.html) 即可预览排版。

维护者从主分支选取下列文件，按相对路径放到 `gh-pages` 分支的根目录。GitHub Pages 使用该分支的根目录作为来源。后续更新以线上分支为基础正常提交，保留发布历史。

| 来源 | 目标 |
| --- | --- |
| `doc/manual.html`、`doc/manual.css`、`doc/stages.css`、`doc/manual.js` | 同名文件放在根目录，五个片场海报与操作截图放在 `media/` |
| `doc/index.html`、`doc/site.css`、`doc/mark.svg` | `index.html`、`site.css`、`mark.svg` |
| `doc/media/editor.png`、`doc/media/poster-product-shaver.jpg`、`doc/media/vmaker-product-shaver-ad.mp4` | `media/` 下同名文件 |
| `doc/reel.js`、`doc/media/` 下的两条视频、字幕、海报、操作稿和练习文件（含 `xiaoman-kit.zip`） | 保持相对路径 |
| `doc/mcp.html`、`doc/mcp.css`、`doc/mcp.js`、`doc/mcp.md` 和 `doc/llms.txt` | 根目录下同名文件 |
| 从 MCP 的 `tools/list` 导出的 `mcp-tools.json`，以及 `vmaker-mcp.zip` | 站点根目录，归档仅收录桥接器运行模块、手册与许可 |
| 根目录 `LICENSE` 和空白 `.nojekyll` | 站点根目录 |

人类版使用说明书的正文在 `doc/manual.html`，每章用唯一的锚点。更新章节时同步左侧目录与正文顺序。前五个片场取自官方宣传片，替换影片后要复核各片段的起止时间、字幕和公开版功能范围。计价示例需同时复核试算来源、日期和口径。

发布前检查所有站内链接和媒体来源，确认演示使用可公开的内置示例，图片中没有账号、个人工程和本机路径。在 Chrome 中验证桌面与窄屏、键盘导航、视频播放和下载。发布后复查线上页面与发布提交，核实 CSS 和视频的相对路径在项目子路径下正常。

## 这次重排参考了什么

| 参考项目 | 采用的方式 |
| --- | --- |
| [Orca](https://github.com/stablyai/orca/blob/57bbf447febf200688c42361c1a227aa897a90fd/README.md) | 首屏放真实界面，让访问者先看到要完成的动作。 |
| [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/blob/83d6ef829e74471eef2ab0adfac9fad361c71967/README.md) | 快速上手和开发者入口并列，按任务链接到详细用法。 |
| [QwenPaw](https://github.com/agentscope-ai/QwenPaw/blob/56acedc323245ca43dcce227db3c3b50938b3c89/README.md) | 将首次启动、可选的模型配置和故障排查分开，官网与仓库共享素材。 |
| [OpenCut](https://github.com/OpenCut-app/OpenCut/blob/e668010778568641babef2cc40be4703ae6916d6/README.md) | 在安装和贡献说明之间交代当前状态，区分现用流程与历史实验。 |
