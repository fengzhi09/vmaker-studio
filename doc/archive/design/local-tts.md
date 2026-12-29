# vmaker 配音选型与音色表

更新于 2026-12-23 11:17（+08:00）。[变更记录](changelog.md) · [本机工作台](http://127.0.0.1:5288/)

## 中英配音 64 个候选

用浏览器打开[本机同稿试听](tts-64.html)。中文男声、中文女声、英文男声、英文女声各 16 个。每组按少年、青年、中年、老年角色各试配 4 个。点音色试听，点星标挑选，关闭前可导出已选音色。也可直接查看[完整音色表及五档时长](tts-64-voices.csv)。

建议先听中文男声青年组的 `zm_050` 和 `zm_013`。同用 1.1×，这句分别用时 4.55 秒、3.97 秒。前者适合留停顿，后者适合短促转场。

| 本机模型包 | 下载 | 解压文件 | 原生音色与筛选范围 |
| --- | ---: | ---: | --- |
| [Kokoro v1.1 INT8](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/kokoro.html) | 147.1 MB | 215.2 MB | [中文 100 个编号](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh)，全部试合成，选出 32 个。另有 3 个英语音色，本轮未计入 |
| [Piper LibriTTS-R medium](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/vits.html#vits-piper-en-us-libritts-r-medium) | 82.0 MB | 96.5 MB | 英文 904 个编号，按听感标注预筛 77 个并合成，选出 32 个 |

两个[发行包](https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models)的 SHA-256 与发行记录一致。共下载 229,090,834 字节，解压文件合计 311,770,019 字节。1 MB 按 1,000,000 字节计算，不含运行环境、试音文件或运行内存。

**年龄段是选角建议。** 中文按 `zf` 和 `zm` 分组，结合样本听感、音高和节奏选角。英文按安装包的 `speaker_id_map` 关联 [LibriTTS-P 的三份人工标注](https://github.com/line/LibriTTS-P)（Kawamura 等，CC BY 4.0，本表做了筛选与汇总）。排除项目列出的混声和无标注编号，保留至少两人对男声或女声听感一致、无人标为相反声线的候选。英文的“年轻倾向 1/3”表示仅 1 名标注者提到偏年轻。少年、青年都从偏年轻候选中选，老年含偏年长声线。没有真人年龄或未成年录音的认证。表中基频是该句原速有声帧的中位数估计，不能单独用它判定年龄。

### 五档合成实测

每种语言固定一句台词。下表为组内 32 个音色的平均音频时长，单位为秒。各档分别传入模型的 `speed` 参数，保留自然停顿。英文将 `noise_scale_w` 设为 0，减少时长随机波动。五档时长在每个入选音色上均递减。参数与成片时长未必成反比。

| 试音稿 | 0.8× | 0.9× | 1.0× | 1.1× | 1.25× |
| --- | ---: | ---: | ---: | ---: | ---: |
| 等等，你听，海边传来了吉他声。我们去看看吧！ | 7.13 | 6.09 | 5.45 | 5.01 | 4.34 |
| Wait, listen. Someone's playing guitar by the sea. Let's go and see! | 3.41 | 3.19 | 3.11 | 3.04 | 2.77 |

### 本机部署条件

本轮在 Linux ARM64、Python 3.12 和 CPU 上运行 [sherpa-onnx 1.13.8](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v1.13.8)。中文用包内词典与 `voices.bin`，英文使用随包的 `espeak-ng-data`。本机 2.0.4 实测忽略 Piper 的 `data_dir`，缺少音素输入时不能直接合成。中文试音首稿中“弹吉他”出现多音字误读，正式制作时仍要复听人名和多音字。

当前只做离线选型。320 段样本已统一响度并编码为 MP3，全部嵌在试听页内。Chrome 离线逐段播放，核对文件摘要、时长、星标跨组导出和单段下载。没有启动常驻服务，也没有更换工作台的模型。工作台目前为配音配置一组网址与模型名，若两包共用，需由[本地服务](providers.md)将 `voice` 映射到模型包与 `sid`。试听编号仅供对照。

中文其他选择见[五组 800 MB 内模型](tts-800m.html)与[全量编号和示例地址](tts-800m-voices.csv)。

## 不限体积的早期调研

本机已绑定 MiniMax `speech-2.8-hd`。本地模型建议优先试听 **Qwen3-TTS 1.7B CustomVoice**。固定音色可以按角色复用，情绪提示可以逐句写，第一轮不必准备录音。若有授权演员干声，并且要分开控制角色音色与表演情绪，优先对照 **IndexTTS 2.5**。

本机为 NVIDIA GB10、ARM64、系统可见约 121 GiB 统一内存。下列原版模型未做本机对照测试。容量取模型仓库的文件总量，使用十进制，包括仓库内的可选权重，不包括运行环境和额外下载的依赖。

## 本地模型对比

| 模型和文件清单 | 下载规模 | 音色与表演 | 调速方法 | 部署方式 |
| --- | ---: | --- | --- | --- |
| [Qwen3-TTS 12Hz 1.7B CustomVoice](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice/tree/main) | 4.52 GB | 9 个固定音色，可逐句指定情绪、停顿意图和节奏 | 说明快慢。精确倍率另做保调变速 | [官方 Python 包](https://github.com/QwenLM/Qwen3-TTS)，独立 Python 3.12 环境，加载本机权重，用 NVIDIA GPU 推理。另有 [GB10 社区部署实例](https://github.com/mARTin-B78/dgx-spark-faster-qwen3-tts) |
| [Qwen3-TTS 12Hz 0.6B CustomVoice](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice/tree/main) | 2.50 GB | 相同 9 个音色。适合先做分镜试声 | [官方推理代码](https://github.com/QwenLM/Qwen3-TTS/blob/main/qwen_tts/inference/qwen3_tts_model.py#L732-L733) 对 0.6B 忽略 instruct。倍率用后期处理 | 与 1.7B 共用 qwen-tts 软件环境，单独下载 0.6B 权重 |
| [Kokoro 82M v1.1-zh](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh/tree/main) | 394 MB | 100 个中文编号音色，适合多角色试音和旁白草稿 | [原生 speed](https://github.com/hexgrad/kokoro/blob/main/kokoro/pipeline.py)，默认 1，可传数值 | [kokoro 和 misaki 中文前端](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh)，明确选择 v1.1-zh，先试 CPU，也可使用 GPU |
| [Fun-CosyVoice3 0.5B 2512](https://huggingface.co/FunAudioLLM/Fun-CosyVoice3-0.5B-2512/tree/main) | 9.75 GB | 用参考语音确定音色，可指定方言或表演风格 | [非流式 speed](https://github.com/QwenAudio/CosyVoice/blob/main/cosyvoice/cli/model.py#L423-L425) 默认 1，支持数值 | [官方工程](https://github.com/QwenAudio/CosyVoice)，拉取子模块，独立环境安装 PyTorch 与 ONNX 运行时。整仓有不同推理路径的权重 |
| [IndexTTS 2.5](https://huggingface.co/IndexTeam/IndexTTS-2.5/tree/main) | 5.49 GB | 以授权参考录音定义角色，可分别给情绪参考或文字指令 | [duration_factor](https://github.com/index-tts/index-tts#7-speaking-speed-control-duration_factor) 控制时长，范围 0.5–2.0。数值越大越慢 | [官方说明](https://huggingface.co/IndexTeam/IndexTTS-2.5)，Python 3.10–3.11、uv、NVIDIA GPU。文字情绪模式另加载 QwenEmotion |

前三款和 CosyVoice 3 的模型页标注 Apache-2.0。IndexTTS 2.5 使用[哔哩哔哩模型许可](https://huggingface.co/IndexTeam/IndexTTS-2.5/blob/main/LICENSE)。发行前需分别核对权重和参考录音的适用条款。ARM64 的 CUDA、PyTorch、音频库与可选加速包需实机验证，不能直接把 x86 平台的测评当成本机数据。

## 语速档位

建议在剪辑台统一使用下表的播放语速。下表是产品预设建议，模型有连续倍率时直接传值，只有节奏描述时先生成并测时长，再做小幅保调变速。倍率 1.25 表示同样的内容用原时长的 80% 说完。

| 建议档位 | 语速 | IndexTTS 时长系数 | 用途 |
| --- | ---: | ---: | --- |
| 慢 | 0.80× | 1.250 | 停顿、悬疑揭晓 |
| 稍慢 | 0.90× | 1.111 | 宫廷对白、质问 |
| 正常 | 1.00× | 1.000 | 叙事、常规对话 |
| 稍快 | 1.10× | 0.909 | 动感旁白、产品介绍 |
| 快 | 1.25× | 0.800 | 活动预告、短促号召 |

目前 vmaker 的 MiniMax 配音手动输入支持 0.5–2.0，步进 0.05。上表不代表设备实测或本地功能已上线。动作对口型时以生成音轨实际长度为准。

## 音色列表

### Qwen 两个 CustomVoice 规格共用的 9 个音色

[官方音色表与示例](https://github.com/QwenLM/Qwen3-TTS#custom-voice-generation)。中文对白优先试听前五个。

| 标识 | 母语或口音 | 建议角色 |
| --- | --- | --- |
| Vivian | 中文女声，清亮有棱角 | 《朱匣》嫡姐，语气克制、句尾收紧 |
| Serena | 中文女声，温和 | 《朱匣》庶妹，平静反问 |
| Uncle_Fu | 中文男声，低沉成熟 | 电影旁白、产品质感解说 |
| Dylan | 北京口音青年男声 | 青春男声、活动预告。注意京腔 |
| Eric | 成都口音男声 | 轻松、活泼的口语片段 |
| Ryan | 英语男声 | 英语快剪、节奏口播 |
| Aiden | 美式英语男声 | 英语介绍 |
| Ono_Anna | 日语女声 | 日语短片 |
| Sohee | 韩语女声 | 韩语对白 |

### Kokoro 中文版 100 个音色

按 [v1.1-zh 文件清单](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh/tree/main/voices) 的文件名统计。把前缀和三位编号拼成完整标识，例如 `zf_001` 和 `zm_009`。不按编号臆测年龄或音色风格。

| 前缀 | 数量 | 编号 |
| --- | ---: | --- |
| 女声 `zf_` | 55 | 001–008、017–019、021–024、026–028、032、036、038–040、042–044、046–049、051、059–060、067、070–079、083–088、090、092–094、099 |
| 男声 `zm_` | 45 | 009–016、020、025、029–031、033–035、037、041、045、050、052–058、061–066、068–069、080–082、089、091、095–098、100 |

另有三个英文音色，分别是 af_maple、af_sol、bf_vale。CosyVoice 3 和 IndexTTS 2.5 以参考录音建角色音色，建议给每个角色固定一份授权干声，在全片复用。

### 当前 MiniMax 对照组

[MiniMax 开放平台文档](https://platform.minimaxi.com/docs)。以下是可用于试音的常见标识，具体可用性受账号和模型影响。

| 场景 | 音色标识 |
| --- | --- |
| 青春宣传片 | 青年大学生 male-qn-daxuesheng、青涩青年 male-qn-qingse |
| 成熟解说 | 精英青年 male-qn-jingying、霸道青年 male-qn-badao |
| 双人对白 | 御姐 female-yujie、成熟女性 female-chengshu、甜美女性 female-tianmei、少女 female-shaonv |

第一轮试听可固定三句同稿。“姐姐怎么知道，是账本？”检查疑问和停顿。“那本账，分明已经烧了！”检查重音和情绪突变。“这个夏天，日落以后，海边见。”检查青年声线和加速后的清晰度。
