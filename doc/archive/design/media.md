# vmaker v5 视频生成、配音与编辑
2026-12-23 22:58（+08:00）。[变更记录](changelog.md)

顶栏设置、隐私锁和成片分享见[工作台锁屏与多平台发布](publishing.md)。[团队设置、工程分享与单件付费素材](../../../apps/relay/README.md)使用独立 Relay。平台管理员可以直接从「素材库 → 付费素材 → 上架管理」上传 GLB、修改价格与上下架，已购用户在下架后仍可下载。接入方式见[MCODE Agent、MiniMax API 与本地模型](providers.md)。当前镜头设定、图片参考、多轨剪辑、花字和混音见[摄影和多轨设计](cinema.md)。以下早期接口草案中的参数以当前实现为准。

## 按片段制作

顶栏为素材库、分镜稿、编辑台、用量。分镜稿包含文稿与候选画布。新建工程时可以输入文稿或使用一次 M4 编导结果。每个片段可以单独选生成方式，或直接添加本地素材。详情见 [ADR-003](../../decisions/ADR-003-clips.md)。

| 操作 | 服务 | 结果 |
| --- | --- | --- |
| 创意生成分镜 | `media.script.generate` | 调用导演角色一次，返回片名、逐段旁白和调度 |
| 3D 动画 | `media.animation.generate` | 将标题、旁白、帧数和动作提示发给编程角色一次。本机执行受限程序，得到无声 MP4 |
| 图片镜头 | `media.image.generate` | 无参考图走文生图，确认上传参考图后走图片编辑，结果转为 JPEG |
| 音乐与音效 | `media.music.status`、`media.music.generate` | 只读音乐绑定，显式生成后试听。也可在本地导入 MP3、WAV、FLAC |
| 本地模板 | 画面脚本 | 使用可编辑文字版式，无外部请求 |
| 添加素材 | `POST /media/import` | 本机接收 JPEG、PNG、WebP、MP4，限制为 64 MiB。视频最长 60 秒，去除原音，非宽屏素材等比补边 |
| 编辑台导出 | `media.render.mp4` | 按上片场景输出。默认本地混音，`mute` 显式静音，`agent` 显式请求一次 Flash 合成。AI 合成需要有效配音 |

`Shot.form` 的值是 `animation`、`image` 或 `template`。`Shot.direction` 可存 1000 字的画面说明。旧工程两个字段均可省略。`Scene.animation` 保存源视频的内容摘要、帧数、模型名和提示词。该字段和 `Scene.image` 互斥。导入文件标记为 `local`。切换生成方式只改下次请求。生成或导入后保留原上片，直到明确送入剪辑。声音由原有配音字段独立管理。

批量生成按镜头各自的选项统计请求并顺序制作。自动补齐保留已有上片图片和视频，有待选素材时跳过该镜画面，明确选择本地模板时只补声音。旧工程没有指定方式且缺少素材时，自动补齐沿用图片。以下为早期图文工作台接口记录，冲突时以上述规则为准。

## 编辑已有动画

编辑台在对象模式下读取所选片段的舞台记录。Godot 投影到当前源帧的边界供点选和框选，遮挡处可重复点选或从对象列表选择。支持的对象取决于生成时保存的舞台节点。导入的视频、缺失舞台源数据的旧素材不能从像素中还原对象。

```mermaid
flowchart LR
  A[选中片段] --> B[读取对象与原有修改]
  B --> C[框选或中文指令]
  C --> D[逐镜预览和跳过提示]
  D -->|继续改| C
  D -->|应用| E[按素材和修改组合重新渲染]
  E --> F[整组替换画面并保留剪辑点]
```

- `scene.info` 和 `scene.preview` 使用源素材编号和帧号。绑定、隐藏和位移可叠加。遇到多个可能的人或车时，先明确具体对象。缺少对象时按镜号提示。
- 本地指令直接生成结构化修改。使用者主动确认「AI 理解」后才调用 `scene.suggest`。助手返回的建议也要通过结构校验和预览。
- `scene.render` 接收合并后的完整修改集。渲染完成后更新动画和裁切来源，原素材仍可用。工程已切换或内容已变化时终止替换。

### 动作与对象身份

共享表 `actionGroups` 把场景节点归入人物、车辆、宠物、爬行动物、漂浮物和固定物。每组共用一份 `actionPresets` 列表。动作记录只有名称、方向、距离和速度。自定义动作为沿一个方向平滑移动，方向使用世界坐标。位移范围 0 到 8 米，速度为 0.25 到 3 倍。

在编辑记录中用 `added` 标明额外创建的汽车、小狗与蜥蜴，每种最多 4 个。批量添加在各段寻找共同空编号。指定已有对象时以当前所见镜头为准，逐镜核对编号与名称。编号相同但人物名称变化时跳过该对象并提示，其他修改保留。同名同编号的不同个体仍需人工核对。

绝对帧求值让单帧预览和全片重渲染使用同一动作。车辆先于骑手与附件求解。骑车时可以单手挥动，选行走、奔跑或自定义位移会解除骑车和推车绑定。非线性位移、关节曲线和任意骨架导入不在当前自定义控件范围内。

## 用量日历

`usage.overview` 按工程编号返回文本、生图、音频三组回执。按请求时间在浏览器本地时区归日。每次重试只算一条，不能从拷贝的媒体重复推导请求。部分项目无法读取时显式标出。

每日柱按模型词元、词元构成或请求次数统计。模型维度只累加已知文本总量。缓存和推理从各自父项中扣除，未拆分量独立显示。音频或生图没有文本词元时展示请求次数。按日下钻后，明细按项目编号分组或按时间排序。原工程费用弹窗继续使用 `usage.list` 与工程内引用的声音素材，其口径与跨工程请求历史分开。详见[用量与对象编辑验收](../acceptance/objects.md)。

## 编辑台文字

每个镜头可带 `Shot.text`。标题和字幕各自保存字体、字号、颜色、花字、入退场和可见时间覆盖项。新增文字以 `layers` 数组记录独立编号、正文、百分比中心坐标和样式。设置属于整个镜头，更换背景不会丢失。标题或字幕正文仍来自已上片画面，只有改变上片旁白会影响原配音状态。旧工程无此字段时沿用原模板。

`TextTools.tsx` 管理选中、属性和拖动，`editor.ts` 负责不可变更新及历史。所有绘制路径使用 `text-paint.js` 的字体解析和独立文字排版。字形边界同时用于命中和绘制。本机字体有思源黑体、思源宋体、楷体和文泉驿微米黑。其他机器若缺字库会回退到替代字体。

通过 GitHub CLI 核对 OpenCut Classic 版本 `cf5e79e919144200294fb9fed22a222592a0aeea`。按其[吸附计算](https://github.com/OpenCut-app/opencut-classic/blob/cf5e79e919144200294fb9fed22a222592a0aeea/apps/web/src/preview/preview-snap.ts)适配两条画面中线，阈值为屏幕 8 像素。参考[文字度量](https://github.com/OpenCut-app/opencut-classic/blob/cf5e79e919144200294fb9fed22a222592a0aeea/apps/web/src/text/layout.ts)处理多行行高与缺失字形度量。字体名用本机字库预览。参见[第三方声明](../../../apps/web/public/THIRD_PARTY_NOTICES.txt)和[验收](../acceptance/lettering.md)。

## 早期图文接口记录
pnpm、Node24 + TypeScript strict、Vite React18、WebSocket。相对目录为独立代码副本。共享包 @vmaker/shared 单源 Zod 3，服务端相对导入 .js，网页无扩展名。禁止任何密钥入浏览器、日志、工程、源码、命令或错误，禁止读用户真实配置和真实数据，测试仅用合成数据，由主会话配置和联调。接口签名必须准确。
- 保留已有 Scene 和 Shot，新增共享导出 ImageAsset={id:string,prompt:string,model:string}、VoiceAsset={id:string,text:string,voice:string,speed:number,frames:number,model:string}。id 为内容 SHA256 64小写十六进制，frames 为探测MP3后按30fps向上取整的帧数(1..1800)。Scene.image?:ImageAsset，Shot.voice?:VoiceAsset。model 是模型名。图片提示词最长1500字符，音色id最长100，speed 0.5..2。导出 ImageAssetSchema、VoiceAssetSchema、function voiceState(shot:Shot): 'none'|'stale'|'short'|'ready'（未配音、text不等于placed.caption、镜头太短、可用）。不因过期而拒绝项目保存，过期不能播放或导出。允许部分配音，其余镜头静音，时长不足不得截断。UI生成成功时 shot.frames=Math.max(shot.frames,voice.frames)，只对有改动的镜头进行可撤销提交。
- 资源仅在服务端 <v5根>/media/<id>.jpg 和 <id>.mp3。HTTP GET/HEAD /media/<id>.jpg 或 mp3（同源，支持 Range）。浏览器和导出统一用 window.drawFrame(canvas,shot,localFrame,scene?)，图片画面提供 window.prepareImage(id:string,src?:string):Promise<void> 供导出前加载，默认 /media/<id>.jpg，导出时传 data:image/jpeg;base64,...；导出器每次只需当前镜头，加载失败明确报错。画面文本保留可编辑，图片只用作背景。图片与配音引用随工程JSON保存，跨机需要另带media。
- WS 沿用 rpc<T>(method,params,{signal?})，返回result。media.ai.status {} 返回 {image:string,tts:string,reason:string}（模型名或空串，绝不返回密钥）。media.image.generate {prompt:string} 返回 ImageAsset；media.voice.generate {text:string,voice:string,speed:number} 返回 VoiceAsset；media.ai.suggest {title:string,caption:string,instruction:string,style:'paper'|'night'|'mint',region?:{x:number,y:number,w:number,h:number}} 返回 {note:string,patch:{title?:string,caption?:string,style?:Style,accent?:string},prompt?:string}，经白名单验证，只提供建议，用户确认后才能改镜头或另发起生图请求。region 百分数 0..100 仅为定位说明，不声称像素修图。media.render.mp4 {project,mute?:boolean} 默认带可用配音，显式静音可跳过过期的声音。生成失败或中止都不能丢已有用户修改。
- 服务端 ai-provider.ts 命名导出 getModelStatus():Promise<{image:string,tts:string,reason:string}>；generateImage(prompt:string,signal:AbortSignal):Promise<{bytes:Buffer,model:string}>；generateVoice(text:string,voice:string,speed:number,signal:AbortSignal):Promise<{bytes:Buffer,model:string}>；suggestEdit(input:{title:string,caption:string,instruction:string,style:Style,region?:{x:number,y:number,w:number,h:number}},signal:AbortSignal):Promise<{note:string,patch:Partial<Pick<Scene,'title'|'caption'|'style'|'accent'>>,prompt?:string}>。模型来源见[当前工作台的模型设置说明](../../user-guide.md)。无设置/失败有明确中文提示。
- 服务端 assets.ts 命名导出 async function dispatchAI(method:string, params:Record<string,unknown>, root:string, signal:AbortSignal):Promise<unknown>，实现以上4个生成/状态 WS 方法。另导出 async function serveMedia(req:IncomingMessage,res:ServerResponse,root:string,decodedPath:string):Promise<void>。root 是 v5 数据目录，不含 media。index.ts 和 routes.ts 分别调用。export function renderMp4(project,filePath,onProgress,signal,mute=false) 在 render.ts，媒体目录为 path.join(path.dirname(filePath),'..','media')。
- 网页统一新增入口为顶栏「AI 制作」和编辑台、画布每镜「AI 制作」按钮，打开原生弹窗。MediaDialog.tsx 命名导出 MediaDialog({e,initialId,onClose}:{e:Editor;initialId:string;onClose:()=>void})。当前镜头可切换；各镜提示词、生成图片候选、试听配音；可批量给已上片文案配音或批量生图。默认音色 male-qn-qingse，速度1。生成的图片候选追加为独立候选选中，只有作者送入剪辑后才替换placed；旧上片与草稿不动。媒体操作按钮需清楚预计调用次数和本地/外部区别，批量按镜头串行，能停止。全片预览跟随帧；导出支持有声与静音选择。
## 2026-12-17 08:42 制作模式
用户确认新建时自己选择「手动制作」和「自动成片」。手动保留原流程与现有项目的镜头级和批量按钮。自动显示真实分镜数、预计生图和配音次数、发送内容、默认音色。作者点明确确认按钮才调用。按镜串行，先生成图片并上片，保留原模板，再按上片正文合成配音。每次成功都保存，自动流程停止不撤回成功结果，不自动导出，不因刷新自动发起调用。旧工程可在「AI 制作」选择自动补齐，必须展示预计调用数，确认后才调用。已上片图片和可用配音保留。自动模式会为没有上片背景的镜头生成新图并上片，沿用原上片文字、风格和主色，不带入未确认草稿。手动模式下生成图片只进候选。
```mermaid
flowchart LR
  A[新建工程] --> B{选择模式}
  B -->|手动| C[生成本地分镜]
  B -->|自动| D[显示预计调用数]
  C --> E[挑选候选或自动补齐]
  E --> D
  D -->|确认| F[逐镜生成图片并保存]
  F --> G[按上片文案配音并保存]
  G -->|还有下一镜| F
  G --> H[预览并按需导出]
```

网页接口约定。CreateDialog 的 onCreate(name:string,text:string,automatic:boolean) 只在已确认后调用，手动 false 自动 true，自动时新建按钮就是授权确认按钮。App 新工程保存后自动模式进入 cut 并显示 <AutoDialog key={工程id} e={e} startNow={true} onClose={...}/>，已有工程 MediaDialog({e,initialId,onClose,onAuto}) 追加必需prop onAuto:()=>void，点「自动补齐」关闭MediaDialog并显示同一 AutoDialog 但 startNow={false}，此时点确认才发真实请求。由 ./AutoDialog 命名导出 AutoDialog({e,startNow,onClose}:{e:Editor;startNow:boolean;onClose:()=>void})。自动仅保存当前打开的已保存工程；若有未保存的修改，先提示保存工程或确认时明确本次将保存当前更改。App自动过程中禁Ctrl+S以免和自动保存冲突。手动整片生图跳过已有图片候选的镜头以避免重复消耗。前端不保存触发调用的偏好。
./automatic.ts 命名导出 planAutomatic(project:Project):{images:number;voices:number}，runAutomatic(project:Project,signal:AbortSignal,onStep:(label:string)=>void,onProject:(p:Project,saved:boolean)=>void,request?:typeof rpc):Promise<Project>。plan计无上片图数量以及voiceState非ready数量（过短可直接延长时长，若不调语音应修改为只计none和stale）。自动开始先检查 media.ai.status 是否绑定所需模型，按需串行，音色male-qn-qingse，speed 1，使用./generation，rpc返回要校验；每次成功调 onProject(p,false) 并用 project.save.one 持久化再调 onProject(p,true)，下一次使用新revision，保存失败立即停止，切勿丢已有结果。停止中不再发起生成，确保已完成的媒体保存结束。

## 实现核对

本文前部的接口草案以制作模式约定和本节为准。语音帧数按 MP3 解码后的采样数向上折算。状态中的 reason 是推理模型名。补齐前检查本机版本，若有本地修改则先保存。免费延长镜头单列，不计入生成次数。中断后的重试重新展示剩余用量。
