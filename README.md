<p align="center"><img src="doc/mark.svg" width="58" alt=""></p>

<h1 align="center">VMaker</h1>

<p align="center"><strong>在自己的电脑上写分镜、调 3D 道具、剪视频。</strong></p>

<p align="center">
  <a href="https://fengzhi09.github.io/vmaker-studio/">官网与宣传片</a> ·
  <a href="#第一次试剪">快速开始</a> ·
  <a href="https://fengzhi09.github.io/vmaker-studio/mcp.html">MCP 接入</a> ·
  <a href="https://fengzhi09.github.io/vmaker-studio/manual.html">人类版使用手册</a> ·
  <a href="doc/developer-guide.md">开发者指南</a> ·
  <a href="doc/README.md">全部文档</a>
</p>

**从你的片场开始**　[音乐人](https://fengzhi09.github.io/vmaker-studio/manual.html#mv) · [活动策划](https://fengzhi09.github.io/vmaker-studio/manual.html#event) · [电商运营](https://fengzhi09.github.io/vmaker-studio/manual.html#shop) · [工业设计师](https://fengzhi09.github.io/vmaker-studio/manual.html#machine) · [短剧导演](https://fengzhi09.github.io/vmaker-studio/manual.html#story)

[![给相机换色，保留镜头和按键。点击观看 72 秒操作实录。](doc/media/edit-cover.jpg)](https://fengzhi09.github.io/vmaker-studio/)

[▶ 72 秒学做相机广告](https://fengzhi09.github.io/vmaker-studio/) · [下载练习包](https://fengzhi09.github.io/vmaker-studio/media/xiaoman-kit.zip) · [看 10 秒成片](https://fengzhi09.github.io/vmaker-studio/media/xiaoman-10s.mp4) · [分步操作与费用试算](doc/user-guide.md#camera)

从 54 个零件里选中机身，调颜色和清漆，保留镜头和按键。用三维导演拍环绕镜头，再加一张湖景图，改字幕、加关键帧。文字、图片、3D 动画和本地模板都能在同一条时间线上修改。

**这条 10 秒样片在本机制作，新增画面 API 费为 0 元。** 在「用量 → 当前项目费用」可按成片时长对比文生视频参考价，另查图片和声音费用。素材制作、设备和电费另计。缺少回执时显示未知，手填金额仅供试算。

[▶ 观看《五个片场，一张剪辑台》](https://fengzhi09.github.io/vmaker-studio/#film) · [下载 MP4](https://fengzhi09.github.io/vmaker-studio/media/vmaker-showreel.mp4) · [中文字幕](doc/media/showreel-zh.vtt) · [查看编辑台](doc/media/editor.png)

从摇滚舞台切到海边篝火，再看产品广告、机械拆解和古装短剧如何剪成一条片。片中含外部制作的三维素材。叠衣机的爆炸图与折衣动作是开发版演示，公开快照暂未包含。

**先试剪，再决定用哪些生成服务。** 仓库带有三套可直接播放的示例。打开工作台、剪内置素材、查看 3D 模型都无需云端密钥。生成图片、视频或配音时，所选服务可能接收输入素材并计费。

## 第一次试剪

**让 AI 帮你安装？** VMaker 自带 [MCP 桥接器](apps/mcp/server.mjs)。安装助手可先读 [AI 版说明书](doc/llms.txt)，启动后从工作台的 `/llms.txt` 获取同一份说明。只安装工作台无需令牌。接入时把工作台实际端口填入桥接器的 `VMAKER_V5_PORT`。

安装 Git、Docker 与 Docker Compose v2，在终端执行以下命令。

```sh
git clone https://github.com/fengzhi09/vmaker-studio.git
cd vmaker-studio
docker compose up -d --build studio
```

[查看容器工作台的 MCP 说明](http://127.0.0.1:5388/llms.txt) · [查看源码工作台的 MCP 说明](http://127.0.0.1:5288/llms.txt)。如果自定义了端口，请用实际地址。

打开 [本机工作台](http://127.0.0.1:5388/)，在「项目空间」切到「示例项目」。找到《守夜之约》，点击「进入体验」，再选第二镜「提灯迎客」。想留下自己的剪辑版本，点「存到我的项目」。[查看一步步操作](doc/user-guide.md)

首次构建需要联网下载依赖。启动失败可先运行 `docker compose logs --tail 60 studio`。[查看部署指南](doc/deployment.md)了解本机源码启动、数据备份和服务设置。

## 把 VMaker 接到 AI 助手

更新并启动工作台，在「设置 → MCP」生成访问令牌。用 Node.js 24 在客户端启动本机桥接器，即可读写视频工程、剪分镜、管理素材、检查 3D 模型并导出 MP4。令牌只交给受信任的本机客户端。**3D 资产市场、团队能力 · Coming soon**。

[MCP 接入指南](https://fengzhi09.github.io/vmaker-studio/mcp.html) · [AI 版说明书](https://fengzhi09.github.io/vmaker-studio/llms.txt) · [下载 MCP](https://fengzhi09.github.io/vmaker-studio/vmaker-mcp.zip) · [工具与参数](https://fengzhi09.github.io/vmaker-studio/mcp-tools.json) · [故障排查](doc/mcp.md)

## 想拍什么

| 拍摄任务 | 试试这个操作 | 入口 |
| --- | --- | --- |
| 产品短片 | 给产品分件，换外壳材质，用同一机位复拍对比 | [工业设计 3D 工作流](doc/industrial-3d.md) |
| 连续短剧 | 先定角色参考图，再逐镜生成画面，下一集沿用项目资产 | [创作者手册](doc/user-guide.md) |
| 音乐 MV | 先导入自己的音乐，按段落换景、剪镜头、调字幕 | [音乐与时间线](doc/user-guide.md#6-编辑台高频操作指南) |

[![剃须刀产品短片，三个刀头分别转动](doc/media/demo-product-shaver.gif)](https://fengzhi09.github.io/vmaker-studio/#film)

[播放产品样片](https://fengzhi09.github.io/vmaker-studio/#film) · [仓库内 MP4](doc/media/vmaker-product-shaver-ad.mp4) · 20.6 秒 · 1280 × 720

## 当前能力与边界

- **工作台**支持空项目、分镜挑片、多轨剪辑、3D 对象拾取、音画混合与 MP4 导出。本机数据和容器数据各自保存。
- **工业设计建模处于实验阶段。** 只上传一张 30 格设计稿即可尝试本机求解。机械分件需要清晰的轮系。隐藏连接和内部厚度含推定，适合拍摄与外观验证。面素比衡量几何密度，不能证明结构准确。
- **外部服务按需启用。** 单机体验只启动 studio。打开云端模型和对外发布前，请先看[数据与密钥说明](SECURITY.md)。

## 参与开发

使用 Node.js 24 和 pnpm 11.23.0。安装好 Chrome 或 Chromium、FFmpeg 和中文字体后，在仓库根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

源码服务默认打开 [127.0.0.1:5288](http://127.0.0.1:5288/)。使用重建能力还需要 Python 视觉依赖，环境见 [Dockerfile](Dockerfile)。

[模块与测试](doc/developer-guide.md) · [系统架构](doc/architecture.md) · [贡献指南](CONTRIBUTING.md) · [变更记录](doc/changelog.md)

## 许可

VMaker 自有代码和文档采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)。源码公开可读。许可第 2 条排除 Anthropic 等主体，并对再分发设有限制。请按完整许可判断用途。第三方代码和素材保留[各自的许可与署名](doc/README.md#第三方声明)。

更新于 2026-12-31 10:53（UTC+8）。
