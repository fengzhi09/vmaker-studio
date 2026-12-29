# 选择模型服务

更新于 2026-12-23 17:12（+08:00）。[变更记录](changelog.md) · [本机工作台](http://127.0.0.1:5288/)

在工作台右上角打开「设置」，先选要做的事。比如，只换配音时，选「配音」，再选「MiniMax API」，点选 `speech-2.8-turbo` 并保存。编导、剪辑、生图和音乐的选择保留原样。

每张卡显示推荐场景。点卡片选择型号，点「官方模型卡」或「官方文档」在新标签页查阅资料。平台自动选择版本的服务只显示能力说明。更改只影响后续请求，不会重做旧素材。

| 模式 | 如何接入 | 适用情况 |
| --- | --- | --- |
| MCODE Agent | 使用本机登录的 MCODE。服务端启动独立任务，按能力调用文字模型或媒体工具 | 想在一个账号下完成分镜、动画编程、助手建议、剪辑、配音、生图和音乐 |
| MiniMax API | 由环境变量提供或在工作台填写 API Key | 需要直接调用指定型号，并查看服务返回的用量 |
| 本地模型 | 填写已部署的服务地址和模型名。文本任务共用一份连接，生图、配音、音乐分别配置 | 只把内容交给选定的服务。本地未配置的任务不自动改用云端 |

第一次打开保留已有来源。没有 v5 设置文件时，音乐原来默认使用 MCODE，其余任务默认选择 MiniMax API。混合使用时以每一项显示的来源为准。例如，编导与编程选 MCODE，配音选本地，生图保留 API 直连。混合模式下选择云端的任务仍会向相应服务发送所需素材。

## 管理授权

在设置下方的「授权管理」检查当前授权。浏览器不会收到已保存的密钥。

- MiniMax API 统一使用[工作台配置的授权](../../deployment.md)。更换授权会影响全部走 MiniMax API 的任务。
- MCODE 复用本机的登录和授权。检测到安装不代表连接器有额度。
- 本地服务需要鉴权时，在所属连接填写密钥，其他连接不会收到它。更换服务网址时，原地址的密钥不会自动转给新地址。多个文本任务可共用一个服务地址和授权，型号可以单独选。

## 任务和模型的关系

| 任务 | MCODE Agent | MiniMax API | 本地模式 |
| --- | --- | --- | --- |
| 编导、分镜、动画编程 | 推荐 M4，可改为 M3.1 Flash | 推荐 M4，可改为 M3.1 Flash | 本地文本服务 |
| 剪辑合成、助手建议 | 推荐 M3.1 Flash，可改为 M4 | 推荐 M3.1 Flash，可改为 M4 | 本地文本服务 |
| 生图 | generate_image | H3-Image 或 Highspeed | 本地图片服务 |
| 配音 | synthesize_speech | speech-2.8-hd 或 speech-2.8-turbo | 本地语音服务 |
| 音乐 | batch_text_to_music | 直连 music-2.6，需有相应权限 | ACE-Step 或已配置的兼容服务 |

模型资料可查阅 [MiniMax 官方目录](https://platform.minimax.io/docs/guides/models-intro)、[M3.1 Flash 模型卡](https://huggingface.co/MiniMaxAI/MiniMax-M3.1-Flash)、[图片接口](https://platform.minimax.io/docs/api-reference/image-generation-h3-generations)和[配音接口](https://platform.minimax.io/docs/api-reference/speech-t2a-http)。

[MCODE](https://github.com/MiniMax-AI/minimax-code) 是调用模型和媒体工具的代理。当前本机工具清单里，图片、语音和音乐生成接口未提供版本选择。运行代理的文字模型不能代替媒体模型名。用量未返回的字段保留为未知。直连的音乐接口在本机有过 HTTP 410 记录，详情见[音乐验收](../acceptance/cinema.md)。

H3 视频连接器能提交和查询视频任务。当前按制作要求关闭该能力。更改其他模型不会开启它。动作审核与自动修复仍要求 M4，绑定本地其他模型后会停止这两项操作。3D 动画仍由选定的编程模型写受限程序，再由本机渲染。普通导出仍在本机编码。

## 本地网址

在运行 vmaker 服务的电脑上，`127.0.0.1` 指的是这台电脑。下面的端口仅供举例。保存设置不会下载模型或启动推理服务。使用局域网或远程网址时，素材会发送到所填的主机。地址不要包含密钥。

| 任务 | 地址示例 | 服务端需要实现的操作 |
| --- | --- | --- |
| 文本 | `http://127.0.0.1:8000/v1` | `POST /v1/chat/completions`。分镜要能输出结构化 JSON，合成等任务需要函数调用能力 |
| 生图 | `http://127.0.0.1:8002/v1` | `POST /v1/images/generations`，参考图编辑使用 `/v1/images/edits`。响应内嵌图片数据 |
| 配音 | `http://127.0.0.1:8003/v1` | `POST /v1/audio/speech`，OmniVoice 返回 WAV，由本机转为 MP3。其他兼容服务直接返回 MP3。原有默认音色 `male-qn-qingse` 可映射到本地的默认音色，用户在镜头里明确指定的其他音色会原样发送。候选详见[配音选型与音色](local-tts.md) |
| 音乐 | `http://127.0.0.1:8001` | ACE-Step 的提交、查询与下载，或 `/v1/music_generation`，详见[协议说明](cinema.md) |

## 本机 OmniVoice

本机在「设置 → 配音 → 本地模型」使用 OmniVoice Q8。服务地址为 `http://127.0.0.1:8003/v1`，模型为 `omnivoice`，默认 `zh-m-youth-1`。可单独切回 MiniMax API 或 MCODE。打开「AI 制作 → 镜头配音」选择音色、设置语速，生成后在当前镜头试听。

[语音模型与编解码器](https://huggingface.co/Serveurperso/OmniVoice-GGUF)采用 Q8_0，文件共 945,284,608 字节。[原生运行时](https://github.com/ServeurpersoCom/omnivoice.cpp/tree/c86095415d1b5d7983f8892799e0992a9dbce5e9)由用户服务 `vmaker-v5-omnivoice.service` 启动。服务每次重启通过[注册脚本](../../../scripts/register-omnivoice.py)加载 `~/.local/share/vmaker-v5/omnivoice/voices/` 下同名的 WAV 和文本。固定音色来自模型按性别与年龄描述合成的参考录音。中文、英语各有男女声，每组少年、青年、中年、老年各 4 个。预置共 64 个，年龄是设计标签，听感需要人工判断。可在 `~/.local/share/vmaker-v5/omnivoice/试听/` 查看分组试听和逐条 MP3。

语速在本机转码时由 FFmpeg 调整。中文青年男声 1 在同一条台词下，0.75、0.9、1、1.1 和 1.25 倍速分别输出 4.78、4.00、3.63、3.27 和 2.90 秒。历史选型试听页保留原样。

## 请求和配置

```mermaid
flowchart LR
  A[用户发起制作] --> B[按任务读取已保存来源]
  B --> C{配置完整}
  C -->|否| D[提示补齐该项]
  C -->|是| E{来源}
  E -->|MCODE Agent| F[文字模型或媒体工具]
  E -->|MiniMax API| G[官方接口]
  E -->|本地模型| H[指定网址]
  F --> I[校验结果并记录用量]
  G --> I
  H --> I
  I --> J[候选素材或编辑建议]
```

配置通过 `provider.settings.get` 读取，使用 `provider.settings.save` 一次保存。音乐面板的 `music.settings.*` 是相同设置的音乐部分，沿用原有连接。浏览器只读到授权状态与来源。默认文件是 `~/.vmaker/v5/music-settings.json`。服务端按当前用户可读写的 0600 权限保存。密钥在本机文件中为明文，不要随工程分享该文件。多个窗口同时修改时，后一次旧版本保存会被拒绝。
