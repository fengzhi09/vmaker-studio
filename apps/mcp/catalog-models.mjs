import {
  objectSchema, uuid, revisionField, confirmField, sha256, detailLevel, structureSheetViews,
  densitySelection, modelAsset, modelSpec, READ, WRITE, OVERWRITE,
} from './catalog-schemas.mjs';

const empty = objectSchema('本工具无输入参数', {});
const KEY_RE = '^(?:crouch|talk|raise|offer|walk|clip:(?:0|[1-9][0-9]*))$';
const INSPECT_KEY_RE = '^[A-Za-z0-9][A-Za-z0-9:_-]*$';

function requireConfirm(args, label) {
  if (args.confirm !== true) throw new Error('删除' + label + '必须显式传入 confirm: true');
}

function requireSheet(views) {
  if (!views || typeof views !== 'object' || Array.isArray(views) || typeof views.sheet !== 'string') {
    throw new Error('views 只接受单张结构设计稿：{"sheet":"<图片 64 位 sha256>"}');
  }
}

export const modelsCatalog = [
  {
    name: 'vmaker_model_list_all',
    description: '列出本机 3D 模型库。无输入参数。返回 {revision, assets:[ModelAsset]}；每个 ModelAsset 含 id、name、series?、spec（parts/base/densityDesign/review 等，详见保存工具 schema）。',
    inputSchema: empty,
    annotations: READ,
    run: (args, ctx) => ctx.rpc('model.list.all', {}),
  },
  {
    name: 'vmaker_model_save_one',
    description: '保存或按 asset.id 覆盖 3D 模型素材。必填 revision（取自 model.list.all）与 asset（ModelAssetSchema：id、name 1-32 字、spec；spec 至少含 base 或一个 parts 部件，base.src 必须已存在于本机 models/<sha256>.glb；edition 可选）。同系列同名会拒绝（DUPLICATE）。返回更新后的 {revision, assets}。覆盖已有 id 会替换原条目。',
    inputSchema: objectSchema('保存 3D 模型参数', {
      revision: revisionField(),
      asset: modelAsset,
    }, ['revision', 'asset']),
    annotations: OVERWRITE,
    run: (args, ctx) => ctx.rpc('model.save.one', { revision: args.revision, asset: args.asset }),
  },
  {
    name: 'vmaker_model_delete_one',
    description: '删除 3D 模型素材（不可恢复，不影响已引用该模型的工程快照）。必填 revision（取自 model.list.all）、id（模型 UUID）与 confirm:true。返回 {revision, assets}。',
    inputSchema: objectSchema('删除 3D 模型参数', {
      revision: revisionField(),
      id: uuid('要删除的模型 UUID'),
      confirm: confirmField(),
    }, ['revision', 'id', 'confirm']),
    annotations: OVERWRITE,
    run: (args, ctx) => {
      requireConfirm(args, '3D 模型');
      return ctx.rpc('model.delete.one', { revision: args.revision, id: args.id });
    },
  },
  {
    name: 'vmaker_model_repair_list',
    description: '查看指定模型动作的本机 AI 修复历史版本（只读任务记录）。必填 baseSrc（起点模型 GLB sha256）与 key（crouch/talk/raise/offer/walk 或 clip:N）。返回 {versions:[{id,runId,round,limit,baseSrc,parentSrc,src,key,action,createdAt,summary,patch,before,review?,requestId?,tokens?}]}。',
    inputSchema: objectSchema('查看修复历史参数', {
      baseSrc: sha256('起点模型 GLB 的 64 位 sha256'),
      key: { type: 'string', pattern: KEY_RE, description: '动作键：内置姿态或 clip:N' },
    }, ['baseSrc', 'key']),
    annotations: READ,
    run: (args, ctx) => ctx.rpc('model.repair.list', { baseSrc: args.baseSrc, key: args.key }),
  },
  {
    name: 'vmaker_model_rig_one',
    description: '本机自动绑骨：对已存在的静态 GLB 生成带骨骼与 18 秒动作轨的派生模型并保存为新的 models/<sha256>.glb（不改原模型，不调用 AI/网络）。必填 src（原 GLB 的 64 位 sha256，取自模型 spec.base.src 或模型库返回值）。耗时较长，本机同一时刻只允许一个试绑任务。返回 {src(派生模型 sha256), profile:"biped"|"robe", bones, triangles, clips[]}。',
    inputSchema: objectSchema('本机自动绑骨参数', {
      src: sha256('静态 GLB 模型内容编号'),
    }, ['src']),
    annotations: WRITE,
    run: (args, ctx) => ctx.rpc('model.rig.one', { src: args.src }),
  },
  {
    name: 'vmaker_model_replace_one',
    description: '本机重渲染并替换 3D 镜头中的模型版本或删除部件（不调用 AI，走本机 Blender/Three.js，原源文件不改）。必填 source（源 3D 镜头编号 sha256，来自 model-picks/<source>.json 对应片段，通常取镜头 animation.id）与 asset（新的 ModelAsset 版本；其 spec.base.src 必须与源镜头同一原模型）。可选 omit（要隐藏/删除的部件拾取编号 1-255 数组，不可重复）。返回新镜头 {id(sha256), frames}；需由调用方写回工程。',
    inputSchema: objectSchema('本机重渲替换模型参数', {
      source: sha256('源 3D 镜头片段编号'),
      asset: modelAsset,
      omit: {
        type: 'array', minItems: 1, maxItems: 255, uniqueItems: true,
        items: { type: 'integer', minimum: 1, maximum: 255 },
        description: '要隐藏/删除的部件拾取编号（R 通道 ID 1-255）',
      },
    }, ['source', 'asset']),
    annotations: WRITE,
    run: (args, ctx) => ctx.rpc('model.replace.one', {
      source: args.source,
      asset: args.asset,
      ...(args.omit !== undefined ? { omit: args.omit } : {}),
    }),
  },
  {
    name: 'vmaker_model_rerender_one',
    description: '本机只读既有 Three.js 配方重渲 3D 镜头（不调用 AI、不改原片、不写工程）。必填 source（3D 镜头编号 sha256，需存在 model-sources/<source>.three.json 与 model-picks/<source>.json）。返回 {id(新镜头 sha256), frames}；配方缺失或旧版会报 MODEL_UNAVAILABLE。',
    inputSchema: objectSchema('本机重渲镜头参数', {
      source: sha256('3D 镜头编号（64 位 sha256）'),
    }, ['source']),
    annotations: WRITE,
    run: (args, ctx) => ctx.rpc('model.rerender.one', { source: args.source }),
  },
  {
    name: 'vmaker_model_inspect_one',
    description: '本机几何抽查（只读诊断）：用本机引擎检测人物模型动作的关键姿态几何指标。必填 src（模型 GLB sha256，取自模型库/工程镜头 modelSrc 或 model-picks）与 key（crouch/talk/raise/offer/walk 或 clip:N；其他 key 会返回 supported:false）。返回 {supported:true, samples, hz:120, sole?, ankle?, contactTarget?, contact?, opposition?} 或 {supported:false, reason}。',
    inputSchema: objectSchema('本机几何抽查参数', {
      src: sha256('模型 GLB 内容编号'),
      key: { type: 'string', minLength: 1, maxLength: 100, pattern: INSPECT_KEY_RE, description: '动作标识：内置姿态或 clip:N' },
    }, ['src', 'key']),
    annotations: READ,
    run: (args, ctx) => ctx.rpc('model.inspect.one', { src: args.src, key: args.key }),
  },
  {
    name: 'vmaker_model_reconstruct_one',
    description: '本机道具结构设计稿重建（不联网）：按单张 6 列×5 行结构设计稿生成静态 GLB 并保存为新的本机模型文件。必填 engine（pixal3d-mv|hunyuan3d-2mv|visual-hull）、detail（low|medium|high|ultra）、views（仅 {"sheet":"<设计稿图片 sha256>"}）；可选 heightM（0.05-5 米，默认 1）。返回 {src(新模型 sha256), engine, triangles, iou:{front,left,back}, warnings[]}。',
    inputSchema: objectSchema('本机道具重建参数', {
      engine: { type: 'string', enum: ['pixal3d-mv', 'hunyuan3d-2mv', 'visual-hull'], description: '本机重建引擎' },
      detail: detailLevel,
      heightM: { type: 'number', minimum: 0.05, maximum: 5, description: '目标高度（米），默认 1' },
      views: structureSheetViews,
    }, ['engine', 'detail', 'views']),
    annotations: WRITE,
    run: (args, ctx) => {
      requireSheet(args.views);
      return ctx.rpc('model.reconstruct.one', {
        engine: args.engine,
        detail: args.detail,
        views: args.views,
        ...(args.heightM !== undefined ? { heightM: args.heightM } : {}),
      });
    },
  },
  {
    name: 'vmaker_model_reconstruct_status',
    description: '查询本机道具重建引擎可用性（无本机 Python 环境时各引擎返回 available:false 与原因）。无输入参数。返回 {engines:{ "pixal3d-mv":{available,reason?}, "hunyuan3d-2mv":{available,reason?}, "visual-hull":{available,reason?} }}。',
    inputSchema: empty,
    annotations: READ,
    run: (args, ctx) => ctx.rpc('model.reconstruct.status', {}),
  },
  {
    name: 'vmaker_model_assembly_fit',
    description: '本机机械装配拟合（不联网，不触发本地生成模型）。两种互斥方式：①提供先验纯部件模型 spec（必须含 role:"rotor" 的部件，禁止 base/scultaScript）；②提供 source:"views" 只按结构设计稿生成，可选 densityDesign 五键选型与 mechanism:"panels"。必填 name（1-40 字）、views（仅 {"sheet":"<设计稿 sha256>"}）、heightM（0.05-5）、detail（low|medium|high|ultra）。返回 {src(新模型 sha256), spec, report:{sizeM,beforePx,afterPx,groups,panelHinges?,warnings}}。',
    inputSchema: objectSchema('本机机械装配拟合参数', {
      name: { type: 'string', minLength: 1, maxLength: 40, description: '模型名称 1-40 字' },
      views: structureSheetViews,
      heightM: { type: 'number', minimum: 0.05, maximum: 5, description: '目标高度（米）' },
      detail: detailLevel,
      spec: modelSpec,
      source: { type: 'string', const: 'views', description: '无模板分支必须显式传 "views"（与 spec 互斥）' },
      densityDesign: densitySelection,
      mechanism: { type: 'string', const: 'panels', description: '可选翻板机构（仅 views 分支）' },
    }, ['name', 'views', 'heightM', 'detail']),
    annotations: WRITE,
    run: (args, ctx) => {
      requireSheet(args.views);
      const hasSpec = args.spec !== undefined;
      const viewsBranch = args.source === 'views';
      if (hasSpec && viewsBranch) throw new Error('spec 与 source:"views" 不能同时提供');
      if (!hasSpec && !viewsBranch) throw new Error('必须提供 spec，或提供 source:"views"');
      if (hasSpec) {
        if (args.densityDesign !== undefined || args.mechanism !== undefined) {
          throw new Error('spec 分支不接受 densityDesign 或 mechanism');
        }
        return ctx.rpc('model.assembly.fit', {
          name: args.name,
          views: args.views,
          heightM: args.heightM,
          detail: args.detail,
          spec: args.spec,
        });
      }
      return ctx.rpc('model.assembly.fit', {
        name: args.name,
        views: args.views,
        heightM: args.heightM,
        detail: args.detail,
        source: 'views',
        ...(args.densityDesign !== undefined ? { densityDesign: args.densityDesign } : {}),
        ...(args.mechanism !== undefined ? { mechanism: args.mechanism } : {}),
      });
    },
  },
  {
    name: 'vmaker_model_industrial_audit',
    description: '本机工业产品体检（不联网）：对照结构设计稿与 GLB 模型，测量轮廓 IoU、旋转件间隙、面素比、尺寸与高度误差。必填 sheet（结构设计稿图片 sha256）、src（模型 GLB sha256，取自模型库/工程 models3d）、heightM（目标高度 0.05-5 米）；可选 masterSrc（派生母版 sha256，仅旧 LOD 数据使用）。返回 vmaker.industrial-audit.v1 结果：{schema,sheet,src,heightM,subjectPixels,validTriangles,degenerateTriangles,sizeM,iou,rotors,warnings,ratio,heightErrorMm,densityGuide?,reviewRequired:true}。',
    inputSchema: objectSchema('本机工业体检参数', {
      sheet: sha256('结构设计稿图片编号'),
      src: sha256('模型 GLB 内容编号'),
      masterSrc: sha256('可选：派生母版模型编号'),
      heightM: { type: 'number', minimum: 0.05, maximum: 5, description: '目标高度（米）' },
    }, ['sheet', 'src', 'heightM']),
    annotations: READ,
    run: (args, ctx) => ctx.rpc('model.industrial.audit', {
      sheet: args.sheet,
      src: args.src,
      heightM: args.heightM,
      ...(args.masterSrc !== undefined ? { masterSrc: args.masterSrc } : {}),
    }),
  },
  {
    name: 'vmaker_model_density_catalog',
    description: '读取本机密度选型目录（风格/材质/体形键与名称；首次查询会初始化本机 SQLite 密度库）。无输入参数。返回 {version, styles:[{key,label}], materials:[{key,label}], forms:[{key,label}]}。',
    inputSchema: empty,
    annotations: READ,
    run: (args, ctx) => ctx.rpc('model.density.catalog', {}),
  },
  {
    name: 'vmaker_model_density_lookup',
    description: '查询单个风格-材质-体形-精细度组合的密度配置与提示词（只读本机 SQLite）。必填 style、shell（材质键）、form（键值取自 vmaker_model_density_catalog）与 detail（low|medium|high|ultra）。返回 DensityProfile：{version,styleLabel,materialLabel,formLabel,roughness,metalness,clearcoat,materialFactor,formFactor,styleFactor,ratios:{low,medium,high,ultra},detail,prompt}。',
    inputSchema: objectSchema('密度选型查询参数', {
      style: { type: 'string', minLength: 1, maxLength: 40, description: '风格键' },
      shell: { type: 'string', minLength: 1, maxLength: 40, description: '材质键（shell 即材质）' },
      form: { type: 'string', minLength: 1, maxLength: 40, description: '体形键' },
      detail: detailLevel,
    }, ['style', 'shell', 'form', 'detail']),
    annotations: READ,
    run: (args, ctx) => ctx.rpc('model.density.lookup', {
      style: args.style, shell: args.shell, form: args.form, detail: args.detail,
    }),
  },
];
