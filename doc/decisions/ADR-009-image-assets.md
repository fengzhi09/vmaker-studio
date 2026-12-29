# ADR-009 · 从参考图建立可编辑道具

2026-12-29 14:13（+08:00） · v1.0 · [变更记录](changelog.md)

## 先看输入能证明什么

给 vmaker 一张斜视产品照，能看清轮拱弧线、刷毛的粗细和面板造型。仅凭这张图，无法确定背面、内凹、轮距和电机旋向。给出等尺度正面、左侧、背面后，可以量取更多几何数据。正背视图的水平轴互为镜像，两者对齐后可以相互检查。它们仍缺俯视方向，不能唯一确定各高度上的水平截面。

在空项目里，原来的可动装配要求已经有带转子的参数模型，静态轮廓求交又容易把轮胎并入壳体。新的起点是图像中可以重复测量的证据。通用外形走静态重建。轮式道具在检测出可靠支承轮时，允许先从三视图构造独立部件再求解装配。已有参数模型仍可按 [ADR-008](ADR-008-mechanical-assembly.md) 校正。

## 论文和项目的选择依据

选型按输入条件、输出是否可分件、几何可复查程度、是否依赖权重以及许可分开评估。以下链接指向原论文、作者项目或源代码。表中的“借鉴”指在现有框架中独立实现相应思路。没有新增推理服务、引入外部权重或复制第三方项目源码。

### 直接影响本次实现的工作

| 来源 | 研究解决的问题 | 在 vmaker 中的取舍 |
| --- | --- | --- |
| [Laurentini · Visual Hull](https://iris.polito.it/handle/11583/1401917) · [3D Modeling with Silhouettes](https://www-ui.is.s.u-tokyo.ac.jp/~takeo/papers/alec_siggraph2010_silhouette.pdf) | 多个投影约束形体，视觉壳给出有限观测下的轮廓边界 | 保留通用静态外形。不能用高轮廓重合率推断轮胎已独立或凹面已还原。 |
| [Curless 与 Levoy · Volumetric Method](https://graphics.stanford.edu/papers/volrange/paper_1_level/gamma-corrected/paper.html) · [Gibson · Constrained Elastic Surface Nets](https://www.merl.com/publications/docs/TR99-24.pdf) | 距离场零面和受约束的表面网格 | 用二维剪影有符号距离改进体素交界处的顶点定位。论文中的深度测量没有出现在这组三视图里，不能声称获得真实深度。 |
| [3-Sweep 作者项目](https://cg.cs.tsinghua.edu.cn/3sweep/) · [AutoSweep](https://arxiv.org/abs/2005.13312) | 用可编辑的截面与路径构造物件。前者有人机交互，后者研究自动提取 | 从实际视图量取截面、轮心、轮径，构造 vmaker 原生部件。输入限制为同尺度白底正交图，未复刻单照自动推理。 |
| [PartCrafter 论文](https://arxiv.org/abs/2506.05573) · [代码](https://github.com/wgsxm/PartCrafter) | 同时输出相互关联的多个语义部件网格 | 借鉴分件输出。轮、毂、刷盘和刷毛使用独立节点，外壳不能吞并可动件。没有运行其扩散模型。 |
| [PAct 论文](https://arxiv.org/abs/2602.14965) · [代码](https://github.com/Mobiuslqm/PAct) · [Articulate-Anything](https://arxiv.org/abs/2410.13882) · [代码](https://github.com/vlongle/articulate-anything) | 将部件几何、相对装配和关节运动分别建模 | 先生成有轴线的零件，再校正同轴、支承面和对称。只覆盖当前转子约定。没有推断关节限位、扭矩或物理仿真参数。 |
| [Waechter 等 · Let There Be Color!](https://download.hrz.tu-darmstadt.de/pub/FB20/GCC/paper/Waechter-2014-LTB.pdf) · [可见性代码](https://github.com/nmoehrle/mvs-texturing/blob/master/libs/tex/calculate_data_costs.cpp) · [选图代码](https://github.com/nmoehrle/mvs-texturing/blob/master/libs/tex/view_selection.cpp) | 纹理来源的可见性、质量和接缝 | 将面向、遮挡和相邻面的选图稳定性用于静态图集。没有已观测来源的区域只能保守补色。该项目的三维射线和全局优化并未整套移植。 |
| [Ortho2CAD](https://github.com/AdityaJoglekar/Ortho2CAD) · [Pixal3D 论文](https://arxiv.org/abs/2605.10922) · [代码](https://github.com/TencentARC/Pixal3D) | 前者通过渲染对比检查参数 CAD，后者研究图像特征与三维位置的对应 | 复核实际 GLB 的正交回投。输入为正、左、背，必须保持左视前端朝右。像素密度只决定可分辨的尺度，面数增长本身不能证明还原。 |

### 其余候选及适用条件

| 研究路线与仓库 | 能带来的能力 | 本次边界 |
| --- | --- | --- |
| [TripoSR](https://arxiv.org/abs/2403.02151) · [代码](https://github.com/VAST-AI-Research/TripoSR) | 单张图快速生成整体三维形状 | 可作单照初模研究对象，遮挡面仍是估计，部件轴线需另验。 |
| [Wonder3D](https://arxiv.org/abs/2310.15008) · [代码](https://github.com/xxlong0/Wonder3D) · [InstantMesh](https://arxiv.org/abs/2404.07191) · [代码](https://github.com/TencentARC/InstantMesh) | 由单张图补多视角，借助法线或稀疏视图建立网格 | 生成的背面不能作为独立的还原证据。只适用于允许推测的设计。 |
| [SAM 3D Objects](https://github.com/facebookresearch/sam-3d-objects) · [SAM3D-Part](https://github.com/Jiahao620/SAM3D-Part) | 处理杂乱背景的单件物体和交互式部件选择 | 面向自然照片分离前景的候选，现有几何路径需要干净背景。 |
| [PartPacker](https://github.com/NVlabs/PartPacker) · [Part123](https://liuar0512.github.io/part123_official_page/) | 研究单图分件和部件级生成 | 需用装配关系、同轴和动态间隙评估，单看分件数量不足。 |
| [TRELLIS.2](https://microsoft.github.io/TRELLIS.2/) · [代码](https://github.com/microsoft/TRELLIS.2) | 用稀疏体素表示处理开放曲面、薄片及材质 | 适合研究刷丝、叶片等视觉壳难表示的结构。当前使用显式几何阵列，不能替代真实柔性材料。 |
| [Hunyuan3D 2.1](https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1) | 形状与材质分工，生成物理渲染材质 | 作者明确区分单图形状检查点和多视图处理器。不能把三图批处理当作一次联合重建，现有 2mv 路径保持独立。 |
| [COLMAP](https://github.com/colmap/colmap) · [OpenMVS](https://github.com/cdcseacave/openMVS) · [Open3D](https://github.com/isl-org/Open3D) | 从有重叠的真实照片恢复相机、稠密点云和表面，或融合已标定几何 | 如果有实物，可用带交叠的环拍或深度帧。三张孤立正交图不能满足同样的匹配前提。 |
| [SketchModeling](https://github.com/happylun/SketchModeling) · [CAD-Tool](https://github.com/manishtanwar/CAD-Tool) | 分别面向线稿推断与正投影工程图的几何重建 | 线稿、已有拓扑的工程图和彩色外观照携带的信息不同，不能互换输入。 |

### 许可边界

- 参考的 [mvs-texturing](https://github.com/nmoehrle/mvs-texturing/blob/master/LICENSE.txt) 使用 BSD 3-Clause，[COLMAP](https://github.com/colmap/colmap#license) 说明其自身与第三方依赖分开授权。[OpenMVS](https://github.com/cdcseacave/openMVS) 标为 AGPL-3.0，[SketchModeling](https://github.com/happylun/SketchModeling) 标为 GPL-3.0。本轮无需把这些程序打入工作台。
- [PartCrafter](https://github.com/wgsxm/PartCrafter/blob/main/LICENSE)、[PAct](https://github.com/Mobiuslqm/PAct/blob/main/LICENSE)、[TRELLIS.2](https://github.com/microsoft/TRELLIS.2/blob/main/LICENSE) 的仓库许可文件为 MIT。代码、外部依赖、检查点和训练数据应逐项核对。没有把仓库许可证视作对所有资产的统一授权。
- [SAM License](https://github.com/facebookresearch/sam-3d-objects/blob/main/LICENSE) 与 [腾讯混元 3D 2.1 社区许可](https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1/blob/main/LICENSE) 有独立条款。[Pixal3D](https://github.com/TencentARC/Pixal3D#-license) 另列第三方组件。此次只研究方法与接口，没有分发权重。

## 从网页到网格

1. 在项目资产池新建道具，上传正、左、背三格图并明确选择“用作三视图”，或分别选取三张文件。正面相机在 +Z，左视图的车头朝右，背面相对于正面左右翻转，+Y 向上。统一比例、白底和完整轮廓很重要。输入物体总高，作为把像素换算到米的依据。
2. 对有明确支承轮的道具，在“本机三视图重建”展开“机械装配求解”，选择“从三视图新建”。请求只带图像引用、高度、精细度、名称及来源。已有可动参数的道具可以选“校正已有模型”。两种输入由 [共享契约](../../packages/shared/src/assembly.ts) 和 [服务端](../../apps/server/src/reconstruction.ts) 区分。
3. [观测模块](../../engines/reconstruction/assembly_detect.py) 测量轮和刷盘。[壳体提取](../../engines/reconstruction/seed_shell.py) 在侧视轮廓中扣除可动部件，提取截面。[部件构造](../../engines/reconstruction/seed_parts.py) 把视图观测变成独立零件，再由 [约束求解](../../engines/reconstruction/assembly.py) 调整同轴、接地及对称关系。没有可靠支承轮的输入不应产生凭空补出的轮式装配。
4. 先看候选、测量和假设，必要时下载 GLB、参数及求解报告。点“采用”并保存道具后，模型才绑定到资产上。导入普通 GLB 只能提供网格，不能还原全部参数约束。
5. 对没有转子需求的道具，可选“轮廓求交”。[静态外形](../../engines/reconstruction/visual_hull.py) 在三个投影的距离场上取交，沿体素边插值求零点。只对正背两面镜像重合的封闭白区尝试推断贯穿孔，两面装饰一致时仍可能误判。[投影贴图](../../engines/reconstruction/texture_projection.py) 以朝向、遮挡和相邻面选择来源，未观测面用保守底色。右面和顶面需要新视图才能获得真实图案。

## 如何复核

- 将实际导出 GLB 的节点变换应用到顶点，按统一比例正交回投，分别算正、左、背三向轮廓交并比。高分无法证明物体内部没有被填平。
- 分别检查轮轴和刷轴。以轮胎最低点为地面，让实际网格绕各自轴线每次转 1°，共采样 360 次。只对胎面、刷毛末端检查接地，轮毂和轴盖应当离地。采样不代表连续碰撞检测，也不能测出柔性刷毛的受力。
- 用输入里没有的左前机位复看。壳体是否吞轮、刷盘是否悬空、面板是否贴错面，需要和三向轮廓、分件树及间隙一起判断。
- 三视图若由旧 GLB 渲染，只适合作为往返测试。要评价实物还原度，需要独立采集的正交图、带尺度的环拍或额外尺寸，并保留至少一个机位作盲测。

### 刷盘为什么不能统一设成相同的束数

[径向周期估计](../../engines/reconstruction/radial_count.py) 在正面盘心周围取多圈样本，检查不同半径上明暗交替的角频率、相位一致性和支持范围。观测足够时，把可靠周期数直接用于刷束阵列。测试包括不同束数、偏心、模糊、压缩、亮暗反转、遮挡、均匀圆盘和噪声。只有低分辨率或局部纹理时，周期不可靠，报告中会注明数量来自推定。

若把每束当成一根长为半径 R 的刚性细杆，N 束等角排列时，在相邻两束对称分布于最低点两侧的瞬间，理想化离地间隙是 R × (1 − cos(π/N))。缺少观测时可以用这一关系选择初始数量。它是建模近似，不能代替最终网格实测，可靠的可见束数也不应随画质档位变化。两个同平面刷盘的扫掠范围相交时，报告提示核对间距。遮挡图没有给出各束的轴向错位和相位，这项检查只提示风险。

### 回归入口

在仓库根目录创建 `tmp` 并给验证命令指定隔离的临时目录与工作台目录。工作台回归覆盖共享契约、取消、错误、采用与恢复。几何回归另跑 Python，包含不使用桩函数的 [CLI 联合测试](../../engines/reconstruction/test_seed_cli.py)。

```sh
mkdir -p tmp/geometry-test
TMPDIR="$PWD/tmp" VMAKER_V5_HOME="$PWD/tmp/geometry-test" python3 -m unittest discover -s engines/reconstruction
TMPDIR="$PWD/tmp" VMAKER_V5_HOME="$PWD/tmp/geometry-test" pnpm verify:release
```


## 本次实测范围

使用网页在隔离的空项目创建道具，输入为旧模型的正、左、背三格投影。原图文件在工作台保存后的 SHA-256 为 `f52ebff05fb53cada1389d9eb47ab4d4c19fc9a7c212e635f91f43f7cee3b7c3`，目标高度 0.48 米。导出后用实际 GLB 的节点变换和顶点复核，并在同机位重新渲染。

| 超高精细度 | 三角面 | 正面 IoU | 左侧 IoU | 背面 IoU |
| --- | ---: | ---: | ---: | ---: |
| 改动前静态 | 119,808 | 97.71% | 97.75% | 98.02% |
| 本次静态 | 118,612 | 98.81% | 98.78% | 98.33% |
| 本次分件装配 | 178,740 | 96.74% | 96.27% | 96.41% |

- 分件版 27 个参数部件，阵列展开为 73 个网格节点。两只刷盘各测得 24 束。四轮绕 X，两只刷盘绕 Z，共 6 组，GLB 里没有烘焙动画。采样时胎面与基准地面距离 −0.005 至 +0.018 毫米，刷毛末端 −0.081 至 +0.318 毫米。网格总高 481.48 毫米，比设定值多约 1.48 毫米。该测量描述的是生成网格。
- 低于基准平面的微小负值仍存在，不能声称零穿透。四轮中有一侧来自镜像，内梁、支臂和刷轴支座为推定。侧面轮拱、车顶曲率和前面板仍简化。模型是供编辑、验证的初稿，未经物理装配或制造公差验收。
- 同一组三张分开的投影文件也能独立提交。将一张斜拍图误指定为三格图时，该样本被拒绝。改选三张有效文件后错误消失并可重试。合成测试中两刷各 36 束，重叠提示优先显示。
- 网页保存后重开，实测绑定哈希与下载文件一致。保存到道具库的是模型引用及三视图来源，参数和求解报告在采用前可另存。文件的 SHA-256 为 `3f9e1a0bc3d0ff6100082a788ce64f94e0c543ae3207276521a847a0fef6d58d`。
