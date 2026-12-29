# vmaker 的人物与车辆动画选型

更新于 2026-12-18 12:56（+08:00）。[变更记录](changelog.md) · [摄影与多轨](cinema.md)

**选用 Blender 制作资产，Godot 4 执行动画，通过 glTF 2.0 交接。** 详见[选型决定与切换条件](../../decisions/ADR-004-animation-runtime.md)。本机新生成的三维片段已走 Godot 4.8，网页剪辑台继续使用视频片段。见[一分钟动画验收](../acceptance/godot.md)。

本机对照图在 `~/视频/多等一分钟/动画引擎案例对照.jpg`。下表按图中编号列出原作者、成图和开发记录。图中是六组公开案例的缩略图或视频抽帧，仅供本机研究，不作为 v5 素材。各团队投入、画风和硬件不同，成图能说明可达到的效果，不能据此排名渲染器或推算本机耗时。本次没有搭建候选引擎样机。

## 从画面反推实现

| 案例与原图 | 看画面时的重点 | 对 v5 的启发 |
| --- | --- | --- |
| 01 · Blender Studio [DOGWALK 成果图](https://godotengine.org/showcase/dogwalk/) 和 [动画拆解](https://studio.blender.org/blog/animations-for-dogwalk/) | 小孩与狗在雪地中彼此牵引，两者各有自己的步幅和转向。镜头俯视时仍能读出绳子两端的受力关系 | 角色各自有行走、奔跑和停步动作。拉绳、牵手、接物要额外约束两端。可复用资产与动作的 [glTF 发布流程](https://studio.blender.org/blog/our-workflow-with-blender-and-godot/) 值得借鉴 |
| 02 · [Chasing the Moment 制作手记](https://tympanus.net/codrops/2026/10/12/chasing-the-moment/) | 黑白夜景里人物持续奔跑，换位、剪影和转场承担叙事 | Three.js 可以做风格化短片。作者用 Blender、Mixamo 片段和 AnimationMixer，还处理了髋部位移。根运动只能由一处负责，不能把轨迹位移和动画自带位移加两次 |
| 03 · Blender Studio [Sprite Fright 灯光分解](https://studio.blender.org/blog/sprite-fright-workflow-lighting-set-dressing/) | 暗林里的眼睛、帽檐、道具和环境在不同光层下逐渐分离 | 近景先看轮廓和眼神，检查主光、补光、雾是否抢戏。角色步态与最终光照分开验收 |
| 04 · Simon Frühauf [Godot 车辆拆解与视频](https://simonfruehauf.com/projects/custom-car/) | 同时看整车和拆掉车身后的轮子。过坡时每轮与路面独立交互 | 轮胎接触、悬架和车体姿态需要分别建模。这个项目用 Jolt 和自定义轮子逻辑。[Godot 官方说明](https://docs.godotengine.org/en/stable/classes/class_vehiclebody3d.html)也说明了内置车辆类的拟真局限 |
| 05 · Swifterik [Sketchbook 开发帖](https://discourse.threejs.org/t/sketchbook-v0-4-three-js-cannon-js-playground/18432) 和 [车控源码](https://github.com/swift502/Sketchbook/blob/62f4b7986fd1ce1e4f91daba89ef032c20a6ce55/src/ts/vehicles/Car.ts) | 人能进入车辆，车身能越障，作品使用简化几何也能说明交互 | Three.js 管场景与呈现，Cannon.js 处理物理，项目另写行为和转向。浏览器运行可行，仍需明确动作责任 |
| 06 · DigiCreatures [Rigacar 图解](https://digicreatures.net/articles/rigacar.html) 与 [按帧计算代码](https://github.com/digicreatures/rigacar/blob/f25da074279ac9c59d72e05c4f457015d6bb2dd1/bake_operators.py#L263-L293) | 侧视和俯视里，车轮、车身、方向与地面各自有控制点 | 对预先规划好的路径，用每个轮心的行程求轮转角，按方向确定正负。急刹抱死、漂移、碰撞需要额外物理量 |

## 三条路线的取舍

| 问题 | Blender + Godot | Blender + Three.js | Blender 直接输出 |
| --- | --- | --- | --- |
| 管理动作库 | [动画树](https://docs.godotengine.org/en/stable/tutorials/animation/animation_tree.html)可组合状态、混合空间和根运动，内置[骨骼约束](https://godotengine.org/article/inverse-kinematics-returns-to-godot-4-6/) | [AnimationMixer](https://threejs.org/docs/pages/AnimationMixer.html) 能定位、混合动画。动作状态、脚底接触等逻辑要组织到应用里 | 动画师能逐镜调骨骼、曲线和约束，适合有明确表演要求的镜头 |
| 从时间线出片 | 可用[固定帧率离线录制](https://docs.godotengine.org/en/stable/tutorials/animation/creating_movies.html)，需实现镜头数据适配和稳定的进程管理 | 适合编辑器实时预览。还要确保浏览器导出和预览使用相同时间采样、资源版本和渲染能力 | 适合批量输出高质量帧，反馈速度取决于场景复杂度和渲染设置 |
| 主要迁移成本 | 将渡口程序几何、材质、角色骨架、镜头、灯光转成 Godot 场景，并维护 glTF 导出约定 | 移植到 WebGL 或 WebGPU，重做材质、灯光、骨骼适配和画布交互 | 重建场景、绑定和自动化渲染流程，为逐镜修改设计缓存 |
| 首选条件 | 重点是可复用骨骼、多角色互动、角色和地形约束 | 重点是网页实时三维创作 | 重点是少量高质量、可人工精修的最终镜头 |

### 运动计算接口

输入中的骨干点要带有层级和长度。轨迹需包含时间、位置和朝向。运动空间至少记录坐标系、单位、支撑面和父物体。输出应给每帧骨点的位置和朝向，并保留脚底接触状态、车轮自转等约束信息。输入同一帧序列时，拖动时间线、正序播放和导出应得到相同结果。

```mermaid
flowchart LR
    A[M4 分镜和动作路径] --> B[按镜头采样根轨迹]
    B --> C{物体与骨架}
    C --> D[人物步相和足底接触]
    C --> E[轮心行程和转向]
    D --> F[逐帧骨点及姿态]
    E --> F
    F --> G[绘制与摄影]
    G --> H[剪辑台与有声导出]
```

- **顺拐与滑步是两种问题。** 顺拐看同侧手腕和脚踝是否同时领先。滑步看支撑期脚底相对地面是否移动。旧版 `cast.h` 的脚踝和摆臂分别用分段函数和带相位偏移的余弦。取自由跑动一周期的 1000 个等间隔非零相位，比较左右腕的前后顺序与左右踝顺序，约 53% 的点同侧领先。这个数描述旧公式，不代表整片有相同比例的错误帧。挥手、持物、坐跪不适用此指标。
- **支撑点有自己的坐标系。** 船上站立的人随船平移不能算走路。先在甲板局部坐标求步态，再乘船体变换。[Daniel Holden 的接触点锁定演示](https://theorangeduck.com/page/code-vs-data-driven-displacement#footlocking)及[实现](https://github.com/orangeduck/Motion-Matching/blob/57b7250e0d34a4e456a34d47e24c2f05fdcc711e/controller.cpp#L796)说明了如何在触地后保持脚趾位置，再用逆向运动学调整腿部。锁定过强会拉长腿或引入跳变。
- **车轮行程取自实际运动。** [Godot 轮转公式](https://github.com/godotengine/godot/blob/a7f39f70ebe0a8a03018e136473c2d10f0d344a7/scene/3d/physics/vehicle_body_3d.cpp#L982-L1004)与 [Bullet 实现](https://github.com/bulletphysics/bullet3/blob/d3afe76132fc76b0f9b2359cbaef47a3766e7fbb/src/BulletDynamics/Vehicle/btRaycastVehicle.cpp#L323-L340)把纵向行程除以半径得到转角。对同一弯道，外侧轮子行程更长。骨干点应包括每个轮心、轮轴和转向轴。
- **保持统一时间基准。** v5 当前由 `apps/server/src/animation/program.ts` 解释受限命令，`film-engine.ts` 通过 `studio.cpp --motion` 计算骨点，接着由 Godot 载入 Blender 导出的 GLB 并渲染。未配置引擎时保留 EGL/OpenGL。剪辑台消费导出的视频。替换底层引擎不会直接修复已有片段。已有 MP4 需要用原动画程序重新渲染。
