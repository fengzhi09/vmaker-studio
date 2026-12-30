# VMaker 文档

更新于 2026-12-30 23:44（UTC+8）。[变更记录](changelog.md) · [产品官网](https://fengzhi09.github.io/vmaker-studio/) · [源码首页](../README.md)

## 我想做一条视频

先选你的片场。[人类版使用手册](https://fengzhi09.github.io/vmaker-studio/manual.html)提供音乐 MV、活动邀请、产品广告、机械拆解和短剧五条创作路线，支持全文搜索。

| 现在要做的事 | 到哪里找 |
| --- | --- |
| 先看一条成片，试剪第二镜 | [内置示例与首次使用](user-guide.md) · [10 秒相机广告](https://fengzhi09.github.io/vmaker-studio/media/xiaoman-10s.mp4) |
| 建项目、续写下一集、让人物跨镜一致 | [创作者手册](user-guide.md) |
| 单图生成分件模型、按材质选档、框选修改 | [工业设计与 3D 资产编辑台](industrial-3d.md) |
| 在 AI 客户端试剪、导入素材或导出视频 | [MCP 接入说明](mcp.md) · [AI 版](llms.txt) · [下载及配置](https://fengzhi09.github.io/vmaker-studio/mcp.html) |
| 安装到本机或 Docker、迁移数据、排查启动错误 | [部署与运维](deployment.md) |
| 了解哪些文件不适合公开 | [数据安全与问题报告](../SECURITY.md) |

## 我想改进 VMaker

| 现在要做的事 | 到哪里找 |
| --- | --- |
| 运行源码、改第一个功能 | [开发者指南](developer-guide.md) · [提交改动](../CONTRIBUTING.md) |
| 理解一次请求从浏览器到文件的过程 | [系统架构](architecture.md) · [开发与协作约定](../AGENTS.md) |
| 复测项目、素材、剪辑、导出 | [交互走查](interaction-review.md) · [CI 与发布候选方案](ci-proposal.md) |
| 维护手册或官网 | [文档分工与网站发布](documentation.md) |

## 设计决策

| 主题 | 阅读顺序 |
| --- | --- |
| 工作台与片段 | [独立服务](decisions/ADR-001-independent-studio.md) → [按次授权](decisions/ADR-002-media.md) → [逐片段选型](decisions/ADR-003-clips.md) |
| 渲染 | [早期选型](decisions/ADR-004-animation-runtime.md) → [统一 Three.js](decisions/ADR-005-threejs-unified-pipeline.md) → [几何精度](decisions/ADR-006-mesh-density.md) |
| 从设计图到道具 | [早期三视方法](decisions/ADR-007-three-view-reconstruction.md) → [机械装配](decisions/ADR-008-mechanical-assembly.md) → [技术选型](decisions/ADR-009-image-assets.md) → [现用 30 格稿](decisions/ADR-010-structure-sheet.md) |

[决策变更记录](decisions/changelog.md)可追溯这些取舍。`archive/` 保留已退役的界面、实验与验收记录。当前入口和操作请查创作者手册。

## 第三方声明

[软件与文字排版](../apps/web/public/THIRD_PARTY_NOTICES.txt) · [林地与狐狸动画](../apps/web/public/library/credits.txt) · [面部网格拓扑](../engines/blender/character/NOTICE.txt) · [VMaker 自有内容许可](../LICENSE)
