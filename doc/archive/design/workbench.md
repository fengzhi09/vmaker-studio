# 已确认 OpenFilm 交互的 vmaker v5 工作台
2026-12-20 22:21（+08:00）。[变更记录](changelog.md)

## 全站操作次数

任何功能首次启用或配置，最多 5 次点击或填写。常用功能争取 2 次完成。按用户可见的入口到实际完成或启动计数，记录起点、终点及必要条件。起点已经由其他操作带入数据时要说明，不能省略过程中必经的页面、填写或确认。

- 一次点击或一次字段填写各计 1 次。打开下拉框、点中选项分别计次。直接点选可见选项计 1 次。
- 让常用动作从素材或正在处理的对象直接进入。需要配置的功能提供可用默认值，避免打开其他页面重复填写。页签切换保留输入和进行中的操作。
- 需要计费、覆盖或删除的操作保留清楚的主动触发，说明后果。单纯浏览、切页、切换选择不会发起付费请求。
- 验收分别记录常用路径和首次自定义路径。自动完成的步骤不计点击。操作次数达标后，再检查触屏、键盘、错误恢复和误触风险。当前实现记录见[人物和动作](atlas.md)。

## 滚动距离

每项功能的内容尽量放在 1 屏内，最多 3 屏。以实际可见的工作区或弹窗为一屏，按内容总高度除以可见高度计算，首屏计入总数。分开验证桌面、手机、展开明细和长列表。不能通过裁掉内容或把长列表藏进多层滚动框来满足。

- 把当前对象、主要操作和结论放在首屏。详细证据集中在当前选择，展开别的证据时收起前一组。
- 长素材库按可用空间分页。搜索覆盖所有页，页码可跳转。对比版本保留帧和角度。切页时从新内容顶部开始。
- 验收同时记录最长路径的操作次数和滚动高度，按最短常用路径、首次手动配置和展开证据分别说明。

## 初版工程约定

用户确认素材画布、剪辑、文稿三入口的交互。独立项目采用 pnpm、React 18、TS、WebSocket、Zod、Chrome 逐帧与 FFmpeg。基线 5114494 保持不动，数据放在 ~/.vmaker/v5/。不复制个人项目和密钥。当前素材、配音和导出能力见[媒体设计](media.md)。以下保留初版工程约定。

```mermaid
flowchart LR
 文稿 --> 草稿
 草稿 --> 生成候选
 生成候选 --> 画布
 画布 -->|单镜或整片确认| 时间线
 时间线 --> 预览修改
 预览修改 --> 时间线
 时间线 -->|工程快照| MP4
```

## 文件和约定
目录 packages/shared/src/index.ts 单源导出，工作区包 @vmaker/shared。apps/web/src 为 Vite React 前端，apps/web/public/ 存画面脚本。apps/server/src 为 Node TS 后端，用 tsx 运行，静态提供 apps/web/dist。根目录 pnpm start（先 build 生成静态站点），pnpm test，pnpm verify:changed 和 pnpm verify:release。127.0.0.1:5288 单站，/ws 传递业务消息，本地文件经同源 POST /media/import 上传。产品名 vmaker，版本 5.0.0。

## 数据接口，属性名与导出名固定
共享包命名导出 FPS=30、Style 类型 'paper'|'night'|'mint'，Scene={title:string,caption:string,style:Style,accent:string}，Shot={id:string,frames:number,art:'type'|'paper0'|'paper1'|'paper2',draft:{title:string,caption:string},choices:Scene[],selected:number,placed:Scene}，Project={id:string,name:string,revision:number,shots:Shot[]}。ProjectSchema、ShotSchema、SceneSchema 用 Zod，id 均为 UUID，项目名 1-60 字，标题 1-32 字，正文 1-64 字，强调色空串或 #rrggbb，frames 为整数 30..1800，候选 1..3 同镜 selected 从0起，shots 1..300且 id 唯一。draft 暂允空，候选与已上片不能为空。revision 初始0，服务端每次写成功加1。画面 art 标记跟着片段走，不按顺序猜。所有导入和存盘数据校验。
共享导出函数 makeProject(name:string,text:string):Project 按换行与中文标点、超长句分镜，每镜根据字数估时，超限抛中文错误，正文不截断；makeDemo():Project 固定 3 镜纸盒样例帧数129/57/78；makeShot(text:string,index:number):Shot；layout(shots:Shot[]):{start:number,end:number}[] 累计帧左闭右开；locate(shots:Shot[],frame:number):{index:number,local:number} 边界夹紧；totalFrames(shots:Shot[]):number。所有时长从镜头帧数换算。
## 渲染接口
前后端使用 apps/web/public/ 下 paper.js、type-art.js、frame.js 三个经典脚本。window.drawFrame(canvas:HTMLCanvasElement,shot:Shot,localFrame:number,scene?:Scene):void，后一个参数默认 shot.placed。局部帧从0起，画幅 16:9，1280×720，按局部时间绘图。用纸盒画面按 art 映射原动画时段，文字片不含纸盒元素。所有样式和标题在每个镜头中可编辑。
## 通信
浏览器 JSON 请求 {id:string,method:string,params:object}，匹配响应 {id,ok:true,result} 或 {id,ok:false,error:{code:string,message:string}}。方法 project.list.all {} 返回 Array<{id,name,revision}>，project.get.one {id} 返回 Project，project.save.one {project} 返回写入后 Project，版本不符 CONFLICT 拒绝覆盖。media.render.mp4 {project} 以当前快照离线编码，返回 {url:string,frames:number}。同一连接用 {event:'render.progress',id:原请求id,done:number,total:number} 推进度。media.render.cancel {requestId:string} 返回 {cancelled:boolean}。消息响应按 id，断连取消此连接渲染。导出静态文件下载 /exports/<uuid>.mp4。脚本放入页面的工程内容仅作数据，禁止执行用户内容。
## 服务端拆分
apps/server/src/store.ts 导出 class ProjectStore(root:string) ，异步 list(),get(id:string),save(project:Project) 与协议返回相同，错误为带 code 的 Error；render.ts 导出 async function renderMp4(project:Project,filePath:string,onProgress:(done:number,total:number)=>void,signal:AbortSignal):Promise<void>，filePath 已为唯一安全完整路径。服务端 index.ts 创建 store 和渲染任务，服务端子模块通过相对路径 .js 导入。VMAKER_V5_HOME 覆盖全局根，VMAKER_V5_PORT 覆盖监听端口。只绑定127.0.0.1。Chrome 可用 /usr/bin/google-chrome。

## 网页分工（apps/web/src）
React18 + Vite 自动 JSX，但每个tsx仍须显式 import React。沿用参考页面 proto.html 的结构、SVG symbol id 和 CSS 类，不能直接整体套原型或 iframe。文件间均用相对 import './editor' 等无扩展名。禁止全局散落状态，画面文字均以 React 普通文本渲染。除 app 外不要重复顶栏或视图容器。public 中三个经典绘制脚本已由 index.html 加载。
- editor.ts 导出 type View='script'|'board'|'cut'，type Editor，function useEditor(): Editor。每次渲染 e 为 Editor 对象。接口固定如下（函数别改名）。e.project 是 Project，e.view 是 View，e.frame 是当前全片帧下标，e.playing 是 boolean，e.dirty 是未保存标记，e.notice 是 toast 字符串，e.canUndo/e.canRedo 布尔。e.setView(view:View)、e.setFrame(n:number)、e.setPlaying(value:boolean)、e.toast(message:string)、e.undo()、e.redo()、e.replace(project:Project,view:View) 切项目并清空历史、e.commit(project:Project) 已基于当前project不可变更新入历史并标脏、e.markSaved(saved:Project) 标保存成功并同步新revision、e.placeEdit(id:string,patch:Partial<Scene>,frames?:number) 只改当前id的已上片属性（可同时改时长），同步未独立编辑的候选和草稿。这些函数均返回 void，回调引用应稳定。初始 makeDemo() 进入cut第2镜5.4秒。播放节奏由 Cut 组件处理。所有组件需要当前下标时用 locate(e.project.shots,e.frame)。
- ui.tsx 导出 Icon({name})，传 'play' 等名称自动加 #i- 前缀。导出 Still({shot,scene?,className?,id?,width?}) 绘制静态画面，宽默认480，16:9，高度取整，按 localFrame=镜头中点，scene?:Scene。导出 draw(canvas:HTMLCanvasElement,shot:Shot,local:number,scene?:Scene) 调用 window.drawFrame。导出 format(frame:number):string 为 MM:SS.xx。上述均命名导出。
- main.tsx 只导入 './studio.css'、'./v5.css' 和 App.tsx。App.tsx 默认导出 App，使用 useEditor。App 渲染 .topbar、<main> （e.view 对应只挂载一页）、toast、新建/工程/导出弹窗。按 project.id 给视图 key。App 调用 <ScriptView e={e} onNew={openCreate}/> 或 <BoardView e={e}/> 或 <Cut e={e}/> ；<ExportDialog e={e} onClose={...}/>。除App默认导出外所有组件和hooks都命名导出。
- ScriptView.tsx 同时导出 ScriptView({e,onNew}) 和 BoardView({e})。Cut.tsx 导出 Cut({e})，包含左侧分镜、舞台、播放器与快捷键，维护引用 refState，渲染 <Inspector e={e} region={region} setRegion={setRegion}/> 和 <Timeline e={e}/>。Inspector.tsx 导出 Inspector 以及 type Region={id:string,local:number,x:number,y:number,w:number,h:number}，xywh是百分数。region:Region|null，setRegion:(r:Region|null)=>void。点击对话引用后调用 setRegion 和 e.setFrame 在原处重新高亮。Timeline.tsx 单独导出 Timeline。ExportDialog.tsx 导出 ExportDialog({e,onClose})，onNew/onClose 均为无参返回void。
- rpc.ts 命名导出 function rpc<T>(method:string,params:object,opts?:{signal?:AbortSignal,onProgress?:(done:number,total:number)=>void}):Promise<T>，对接同源 /ws。每个调用可单独建 WS，调用结束关闭。按响应结构处理错误，明确提示用户。
- 各组件完整继承原样式。需要额外样式时请自建同名 css 并在组件开头 import './文件名.css'，尽量作用域限制，不要跨文件覆盖。热区依赖 body.type-project，剪辑台根据当前镜头art处理。
