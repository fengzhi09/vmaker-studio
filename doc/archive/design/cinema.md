# 角色连续性、摄影和多轨剪辑

更新于 2026-12-23 09:55（+08:00）。[变更记录](changelog.md) · [逐镜制作](media.md) · [本机验收](../acceptance/cinema.md)

## 先确定哪些东西在镜头之间保持不变

在「文稿」或「素材画布」打开「角色与摄影」。填好人物特征、服饰、道具和相对位置。在应用范围里选「全部镜头」或「本镜及之后」，其他镜头可只复制角色、参考图与场景。然后分别安排每镜的主动作、机位和落点。批量沿用按当时填写的值复制，之后可以逐镜改动。修改设定不改变已经上片的画面。

例如，青年船工穿藏蓝上衣，立在画面左边的木栈桥，船头朝右。第一镜用中景缓推，落点填「抬头向右，握着竹篙」。下一镜用近景弧移，主动作填「转头、微笑、点头」。人物、场景和参考图都相同且没有手填起势时，下一镜从上一镜的落点起步。改了位置或服装，就应明确填写新的起势。

| 去向 | 处理方式 | 限制 |
| --- | --- | --- |
| 图片镜头 | 生图用可见动作的瞬间、视角、景深和光线。可从工程候选及上片图片选一张参考图 | 默认不上传参考图。确认上传后，本机先按摘要校验 JPEG，再发给绑定的 H3 图片编辑接口。只能提高外观连续性，五官和道具仍可能偏移 |
| 3D 动画 | M4 按舞台能力安排人物、道具、看点与动作。执行时把用户选择的景别、角度、移动、景深和光照代入逐帧程序 | 只使用舞台已有角色和基本几何体。图片参考不会发送给 M4，不能从照片自动建模。未指定的选项由程序决定 |
| 本地模板 | 保留设定，切到生图或动画后再用 | 本地模板本身不调模型 |
| Blender 素材 | 点击环顾、散步或奔跑，作为本机视频导入并产生候选 | 属于预渲染镜头。可在 [Blender 工程](../../../examples/forest/Fox.blend) 修改骨架、场景和相机，重渲后再导入。复用时保留[署名](../../../examples/forest/credits.txt) |

```mermaid
flowchart LR
  A[逐镜或批量设定] --> B[检查提示与参考图]
  B --> C{确认生成}
  C -->|纯文本图片| D[H3 文生图]
  C -->|角色参考图| E[校验图片并用 H3 编辑]
  C -->|3D| F[M4 编程和本机渲染]
  D --> G[候选]
  E --> G
  F --> G
  H[导入本机或 Blender 素材] --> G
  G --> I[送到剪辑台]
  I --> J[多轨预览与导出]
```

## 界面和代码的对应关系

- `packages/shared/src/cinema.ts` 校验项目中的镜头设定。网页的 `CinemaTools.tsx` 处理复用和选项，`cinemaPrompt.ts` 区分固定设定与本镜变化。手动生成、自动补齐和 AI 建议再生图共用相关参数。新建时的「全片角色与摄影」可预填。
- 服务端的 `assets.ts` 校验生成请求和图片内容，`ai-provider.ts` 只读模型绑定。参考图走 [H3 图片编辑](https://platform.minimaxi.com/docs/api-reference/image-generation-h3-edits)，缺图或损坏会停止。动画沿用 `animation/guide.ts` 定义的受限命令，`animation/program.ts` 与 `animation/camera.ts` 实现逐帧摄影控制。中景按主体距离 2.85 米、垂直视角 34 度构图。
- 每秒 30 帧。画面、文字的入出点相对当前镜头，声音相对全片。入点包含该帧，出点不包含该帧。画面层和关键帧放在 `Shot.motion`，文字在 `Shot.text`，声音在 `Project.sounds`。未设置的老工程继续按原方式绘制。
- 画面关键帧保存中心、缩放和到下一点的缓动。源视频裁短后映射到本镜时长，旁白时长不变。淡黑和淡白跨越切点，叠化和划像从上一镜的末帧过渡，保留对白时间。预览和导出共用 `frame.js`、`motion.js` 和 `text-paint.js`。
- 音乐与音效可在播放头上添加，允许重叠。单个工程最多 64 段。背景音乐使用「设置」中的默认来源。短音乐音效沿用直连方式，默认取开头两秒。全本地或全 MCODE 模式下不会为音效自动切至直连。服务不可用时可导入 MP3、WAV 或 FLAC，单个文件最大 64 MiB，最长 10 分钟。导出时 Flash 只规划人声增益，本机按入点、循环、音量和淡入淡出混合声音。静音导出跳过声音。导出的工程 JSON 只引用媒体，跨机还要复制对应素材。
- 旧版直连的 [MiniMax 音乐接口](https://platform.minimaxi.com/docs/api-reference/music-generation)有使用限制。即使能读到已绑定的模型名，也需要实际请求成功才会得到音乐。失败不会自动重试或换模型。

## 查阅过的开源实现

用 GitHub CLI 固定版本查看源文件。复用设计思路后按 v5 的镜头、帧和画布接口实现，无需运行其他编辑器或安装它们的技能。

| 资料 | 应用到 v5 的决定 |
| --- | --- |
| [OpenCut Classic 的关键帧](https://github.com/OpenCut-app/opencut-classic/blob/cf5e79e919144200294fb9fed22a222592a0aeea/apps/web/src/animation/keyframes.ts) 和 [OpenFilm 的缓动](https://github.com/openfilm/openfilm/blob/v0.5.7/plugins/cut/src/lib/motion-keys.ts) | 按帧定位，已有点原位更新，在关键帧上指定下一段曲线 |
| [OpenFilm 的摄影选项](https://github.com/openfilm/openfilm/blob/v0.5.7/plugins/canvas/src/lib/canvas-camera.ts) 和 [文字属性](https://github.com/openfilm/openfilm/blob/v0.5.7/plugins/cut/src/components/TextInspector.tsx) | 把机位和景深翻译成可见效果。文字外观和出入动画分开调整 |
| [Huobao Drama 的镜头技能](https://github.com/chatfire-AI/huobao-drama/tree/89f6571ecd8f439a2b33c14a77548eeb408f1932/backend/workspace/skills/prompt-generator) | 固定人物外观和场景位置，每镜描述一个主动作、起势和落点。使用参考图补足文字描述的局限 |
| [Code to Video 的 3D 技能](https://github.com/dsk-milk/code-to-video/blob/f69082a7f45bb82f62d5b2f8f8f7b5ff4e5561db/skills/style-04-3d-render/full.md) | 用明确的光向、明暗关系、焦点与景深描述画面。林地素材另设主光、天光和轮廓光 |

## 在剪辑台生成歌曲

打开工作台右上角的「设置」选择[模型服务](providers.md)。背景音乐可单独指定来源。

| 来源 | 如何配置 | 实际发送内容 |
| --- | --- | --- |
| MCODE Agent | 音乐出厂默认。需要本机 MCODE 已登录并能使用音乐连接器，版本由平台选择 | 10 至 300 字音乐描述、可选歌名（最多 200 字）、可选歌词（10 至 600 字） |
| MiniMax API | 使用 API 密钥直连，需有音乐权限 | 音乐描述，生成纯音乐 |
| 本地模型 | 选择协议，填写网址，按需填写模型和 API Key 后保存 | 1 至 1900 字音乐描述、可选歌词（最多 3500 字）。API Key 由本机服务按选中的连接发送 |

进入「剪辑台 → 音乐与音效 → 背景音乐」，留空歌词可生成纯音乐。只想换一次时，在「音乐来源」中选已经保存的服务，下次打开仍用原默认值。编辑中可在同一弹窗进入设置，返回时保留原稿。先试听或下载，再选择入点和音量并添加到时间线，旧音轨会保留。配音与音乐分开配置，详见[本地配音候选与音色表](local-tts.md)。

```mermaid
flowchart LR
  A[背景音乐] --> B{音乐来源}
  B -->|MCODE Agent| C[提交一首并取回音频]
  B -->|MiniMax API| K[按音乐绑定直连]
  K --> H
  B -->|本地或自建| D{服务协议}
  D -->|ACE-Step| E[提交任务并轮询后下载同源音频]
  D -->|兼容接口| F[请求一次并解析十六进制音频]
  C --> H[校验和测长]
  E --> H
  F --> H
  G[导入本机音频] --> H
  H --> I[试听并添加到时间线]
```

- ACE-Step 原生可填服务根地址，例如 `http://127.0.0.1:8001`，模型可留空。服务端使用 `/release_task`、`/query_result` 和同源音频下载地址。兼容接口可填根地址或完整的 `/v1/music_generation` 地址，服务需支持非流式十六进制音频，模型名留空时使用 `music-2.6`。两种协议都保留反向代理前缀。保存不会试生成或安装模型。
- 服务端用 `music.settings.get` 和 `music.settings.save` 读取与保存配置。默认文件为 `~/.vmaker/v5/music-settings.json`，可由 `VMAKER_V5_HOME` 更改目录。可选密钥以明文保存在该文件，权限为 0600。读取仅返回是否已保存密钥。两种协议分别保留一份连接，切换地址后不会沿用原地址的密钥。若服务在其他机器上，优先使用 HTTPS。
- 临时调用自建服务需携带当前配置的修订号，旧页面的请求会被拒绝。音乐生成复用 `media.music.status` 和 `media.music.generate`。MCODE 音乐传 `provider: 'mcode'`，状态查询仅检查本机程序。MiniMax API 延续原直连接口。全本地时不接受旧的云端请求。
- 通过本机 MCODE 宿主运行固定脚本，仅向 `connector__matrix__batch_text_to_music` 提交一首。歌名、歌词和描述通过参数文件传入，不拼进终端指令。每个任务只允许提交一次。中断可能已发生费用，失败后不会自动重试、改名或切换渠道。
- `mcode-music` 是本机来源标记。宿主运行任务使用的 Flash 与实际合成音乐的模型分开。连接器不接受模型版本，统计只记渠道、请求状态和实测音频时长，不套用其他音乐模型的单价。
- 有可听的音乐或音效时，以 48 kHz 双声道混音，旁白居中。片段起点、入点、循环和淡入淡出按每个声道的采样数定位。只有旁白时保持单声道，静音导出不加入音轨。历史导入已丢失的左右声道无法自动恢复，需要重新导入原立体声文件。
