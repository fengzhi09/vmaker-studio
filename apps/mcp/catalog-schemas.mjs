// 共享 JSON Schema 片段；参数形状用于本机 MCP 白名单工具展示，最终校验仍以服务端 Zod 为准。
export const HEX64 = '^[a-f0-9]{64}$';
export const OBJECT_ID_RE = '^(?:(?:actor|bike|basket|buns|ribbon|boat|lantern|reed|ball|box|line|birds|leaves|steam|pole|cord):[1-9][0-9]{0,3}|(?:pet|reptile|car):[1-4])$';
export const DETAIL_ENUM = ['low', 'medium', 'high', 'ultra'];

export const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const OVERWRITE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

export const objectSchema = (description, properties, required = [], additionalProperties = false) => ({
  type: 'object',
  description,
  properties,
  required,
  additionalProperties,
});

export const sha256 = (description) => ({ type: 'string', pattern: HEX64, description });
export const uuid = (description) => ({ type: 'string', format: 'uuid', description });
export const revisionField = (description = '乐观锁版本号，必须与最新列表工具返回的 revision 一致') => ({
  type: 'integer', minimum: 0, description,
});
export const confirmField = (description = '必须为 true 才执行删除；不会转发给服务端') => ({
  type: 'boolean', const: true, description,
});
export const detailLevel = { type: 'string', enum: DETAIL_ENUM, description: '精细度档位' };
export const colorLower = { type: 'string', pattern: '^#[0-9a-f]{6}$', description: '六位小写十六进制色号，如 #e44035' };
export const colorAny = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', description: '六位十六进制色号 #RRGGBB' };
export const vec = (min, max, description) => ({
  type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description,
});
export const seriesName = (description = '系列名称 1-40 字') => ({ type: 'string', minLength: 1, maxLength: 40, description });
export const seriesMeta = objectSchema('剧集/分组元数据', {
  name: { type: 'string', minLength: 1, maxLength: 40 },
  kind: { type: 'string', enum: ['drama', 'mv', 'product'] },
  season: { type: 'integer', minimum: 1, maximum: 99 },
  episode: { type: 'integer', minimum: 1, maximum: 999 },
}, ['name', 'season', 'episode']);

export const workspaceItem = objectSchema('项目分组（工作区容器）条目', {
  id: uuid('分组 UUID'),
  name: { type: 'string', minLength: 1, maxLength: 40, description: '项目名称 1-40 字' },
  description: { type: 'string', maxLength: 160, description: '项目简介，最多 160 字' },
  createdAt: { type: 'string', maxLength: 40, description: 'ISO 时间字符串，省略时由服务端生成' },
}, ['id', 'name']);

export const assetImage = objectSchema('素材参考图（图片必须已存在于 media 库）', {
  id: sha256('JPEG 图片内容编号 media/<sha256>.jpg'),
  brief: { type: 'string', maxLength: 500, description: '图片设定描述，最多 500 字' },
  model: { type: 'string', maxLength: 100, description: '生成该图片的模型名（可选）' },
}, ['id']);

export const structureSheetViews = objectSchema('结构设计稿视图（只接受单张 6 列×5 行总图）', {
  sheet: sha256('结构设计稿图片编号 media/<sha256>.jpg'),
}, ['sheet']);

export const viewsAny = {
  type: 'object',
  description: '结构设计稿视图：单张 sheet，或旧版 front/left/back 三图',
  oneOf: [
    structureSheetViews,
    objectSchema('旧版正面/左侧/背面三视图', {
      front: sha256('正面图 sha256'),
      left: sha256('左侧图 sha256'),
      back: sha256('背面图 sha256'),
    }, ['front', 'left', 'back']),
  ],
};

export const densitySelection = objectSchema('道具五键选型（仅五个选择字段，不含服务端 profile 快照）', {
  style: { type: 'string', minLength: 1, maxLength: 40, description: '风格键，取值见 vmaker_model_density_catalog 的 styles' },
  shell: { type: 'string', minLength: 1, maxLength: 40, description: '材质键，取值见 vmaker_model_density_catalog 的 materials' },
  form: { type: 'string', minLength: 1, maxLength: 40, description: '体形键，取值见 vmaker_model_density_catalog 的 forms' },
  gloss: { type: 'string', enum: ['auto', 'matte', 'satin', 'glossy'], description: '光泽选择' },
  color: { type: 'string', enum: ['auto', 'plain', 'split', 'intricate'], description: '分色复杂度选择' },
}, ['style', 'shell', 'form', 'gloss', 'color']);

const characterDesign = objectSchema('人物结构总图设计（CharacterDesignSchema）', {
  sheet: sha256('设定总图 sha256'),
  look: { type: 'integer', enum: [1, 2, 3, 4], description: '造型编号 1-4' },
  style: { type: 'string', enum: ['robe', 'casual'], description: '服装风格' },
  layout: { type: 'string', enum: ['atlas126', 'legacy108'], description: '总图布局' },
  outfit: { type: 'integer', minimum: 0, maximum: 12, description: '换装行号' },
  detail: detailLevel,
  singlePortrait: { type: 'boolean', const: true, description: '单张正面全身定妆图模式' },
  src: sha256('已拟合模型编号（可选）'),
  brief: { type: 'string', maxLength: 500, description: '设定描述（可选）' },
}, ['sheet', 'look', 'style']);

const propReconstruction = objectSchema('道具结构设计稿重建来源（仅 assetRole=prop 可带）', {
  views: viewsAny,
  result: objectSchema('重建结果快照', {
    src: sha256('重建模型编号'),
    engine: { type: 'string', enum: ['pixal3d-mv', 'hunyuan3d-2mv', 'visual-hull'] },
    triangles: { type: 'integer', minimum: 1, maximum: 9000000 },
    iou: objectSchema('三视角 IoU', {
      front: { type: 'number', minimum: 0, maximum: 1 },
      left: { type: 'number', minimum: 0, maximum: 1 },
      back: { type: 'number', minimum: 0, maximum: 1 },
    }, ['front', 'left', 'back']),
    warnings: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 500 } },
  }, ['src', 'engine', 'triangles', 'iou', 'warnings']),
  detail: detailLevel,
}, ['views', 'detail']);

const characterAsset = objectSchema('人物素材条目（LibraryAssetSchema character 分支）', {
  id: uuid('素材 UUID；保存已有素材时沿用其 id'),
  kind: { type: 'string', const: 'character' },
  name: { type: 'string', minLength: 1, maxLength: 14, description: '素材名称 1-14 字' },
  color: colorLower,
  series: seriesName(),
  model: { type: 'string', enum: ['rock', 'folk', 'old', 'young', 'man', 'boy', 'girl'], description: '人物造型' },
  description: { type: 'string', minLength: 1, maxLength: 46, description: '人物描述 1-46 字' },
  design: characterDesign,
  portrait: assetImage,
  modelSrc: sha256('已拟合人物 GLB 模型编号（可选）'),
  voice: { type: 'string', maxLength: 100, description: '音色 id（可选）' },
  speed: { type: 'number', minimum: 0.5, maximum: 2, description: '语速 0.5-2' },
  detail: detailLevel,
  assetRole: { type: 'string', enum: ['person', 'prop'], description: '人物或道具（带 propReconstruction/densitySelection 时必须为 prop）' },
  heightM: { type: 'number', minimum: 0.05, maximum: 5, description: '身高/高度（米）' },
  propReconstruction,
  densitySelection,
}, ['id', 'kind', 'name', 'color', 'model', 'description']);

const sceneAsset = objectSchema('场景素材条目（LibraryAssetSchema scene 分支）', {
  id: uuid('素材 UUID；保存已有素材时沿用其 id'),
  kind: { type: 'string', const: 'scene' },
  name: { type: 'string', minLength: 1, maxLength: 14, description: '素材名称 1-14 字' },
  color: colorLower,
  series: seriesName(),
  model: { type: 'string', enum: ['city', 'valley', 'dock', 'river', 'lake'], description: '场景造型' },
  description: { type: 'string', minLength: 1, maxLength: 29, description: '场景描述 1-29 字' },
  image: assetImage,
  modelSrc: sha256('已生成的场景 GLB 编号（可选）'),
  detail: detailLevel,
}, ['id', 'kind', 'name', 'color', 'model', 'description']);

const actionAsset = objectSchema('动作素材条目（LibraryAssetSchema action 分支）', {
  id: uuid('素材 UUID；保存已有素材时沿用其 id'),
  kind: { type: 'string', const: 'action' },
  name: { type: 'string', minLength: 1, maxLength: 14, description: '素材名称 1-14 字' },
  color: colorLower,
  series: seriesName(),
  model: { type: 'string', const: 'pose' },
  description: { type: 'string', minLength: 1, maxLength: 28, description: '动作描述 1-28 字' },
}, ['id', 'kind', 'name', 'color', 'model', 'description']);

export const libraryAsset = {
  type: 'object',
  description: '素材条目（LibraryAssetSchema，按 kind 分 character/scene/action；从 library.list.all 获取现有条目后修改最可靠）',
  oneOf: [characterAsset, sceneAsset, actionAsset],
};

export const audioAsset = objectSchema('音频素材条目（AudioLibraryAssetSchema）', {
  id: uuid('音频素材 UUID；保存已有素材时沿用其 id'),
  src: sha256('MP3 内容编号 media/<sha256>.mp3（必须已存在于本机）'),
  name: { type: 'string', minLength: 1, maxLength: 60, description: '音频名称 1-60 字' },
  kind: { type: 'string', enum: ['music', 'effect'], description: '音乐或音效' },
  sourceFrames: { type: 'integer', minimum: 1, maximum: 18000, description: '源文件帧数（24fps 计时）' },
  model: {
    description: '来源模型：local/music-2.6/music-3.0/mcode-music，或 ace-step:<模型> / minimax-compatible:<模型>',
    oneOf: [
      { type: 'string', enum: ['local', 'music-2.6', 'music-3.0', 'mcode-music'] },
      { type: 'string', pattern: '^(?:ace-step:|minimax-compatible:)[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$' },
    ],
  },
  series: { type: 'string', minLength: 1, maxLength: 40, description: '系列名称（可选）' },
  prompt: { type: 'string', maxLength: 1900, description: '生成描述（可选）' },
  lyrics: { type: 'string', maxLength: 3500, description: '歌词（可选）' },
  createdAt: { type: 'string', maxLength: 40, description: '创建时间（可选，服务端会补）' },
}, ['id', 'src', 'name', 'kind', 'sourceFrames', 'model']);

export const outfit = objectSchema('服装条目（OutfitSchema）', {
  id: uuid('服装 UUID'),
  name: { type: 'string', minLength: 1, maxLength: 24, description: '名称 1-24 字' },
  style: { type: 'string', enum: ['robe', 'casual'], description: '服装风格' },
  texture: sha256('贴图 JPEG sha256（必须已存在于 media 库）'),
  color: colorAny,
  trim: colorAny,
  repeat: { type: 'number', minimum: 0.5, maximum: 3, description: '图案重复，默认 1' },
  hem: { type: 'number', minimum: 0.85, maximum: 1.3, description: '下摆比例，默认 1' },
  sleeve: { type: 'number', minimum: 0.85, maximum: 1.3, description: '袖长比例，默认 1' },
  fold: { type: 'number', minimum: 0.7, maximum: 1.3, description: '褶皱比例，默认 1' },
  sheet: sha256('换装总图 sha256（与 rows 必须成对出现）'),
  reference: sha256('参考图 sha256（可选，需同时提供 sheet）'),
  rows: { type: 'integer', enum: [3, 4, 5], description: '换装总图动作行数' },
  description: { type: 'string', minLength: 1, maxLength: 500, description: '服装描述（可选）' },
}, ['id', 'name', 'style', 'texture', 'color', 'trim']);

export const actionPlan = objectSchema('动作计划（ActionPlanSchema）', {
  id: uuid('动作 UUID'),
  name: { type: 'string', minLength: 1, maxLength: 24, description: '名称 1-24 字' },
  steps: {
    type: 'array', minItems: 1, maxItems: 12, description: '动作步骤，总时长不超过 60 秒',
    items: objectSchema('动作步骤', {
      key: { type: 'string', enum: ['crouch', 'talk', 'raise', 'run', 'offer', 'walk'] },
      from: { type: 'number', minimum: 0, maximum: 100, description: '起始进度百分比' },
      to: { type: 'number', minimum: 0, maximum: 100, description: '结束进度百分比' },
      seconds: { type: 'number', minimum: 0.1, maximum: 10, description: '持续秒数' },
      ease: { type: 'string', enum: ['linear', 'smooth'] },
    }, ['key', 'from', 'to', 'seconds', 'ease']),
  },
}, ['id', 'name', 'steps']);

export const modelMaterials = ['default', 'wood', 'brick', 'tile', 'fabric', 'glass', 'metal', 'cobble', 'anodized_metal', 'cnc_steel', 'champagne_gold', 'matte_elastomer', 'optical_glass', 'piano_lacquer', 'velvet'];
export const modelRoles = ['default', 'video_screen', 'image_panel', 'rotor', 'light'];

const modelNode = objectSchema('导入基模的节点变换', {
  node: { type: 'integer', minimum: 0, maximum: 4095, description: '节点索引' },
  hidden: { type: 'boolean' },
  tint: colorAny,
  size: vec(0.01, 30, '[x,y,z] 每项 0.01-30'),
  rotation: vec(-360, 360, '[x,y,z] 每项 -360-360'),
  position: vec(-30, 30, '[x,y,z] 每项 -30-30'),
}, ['node']);

export const modelPart = objectSchema('模型部件（ModelPartSchema）', {
  name: { type: 'string', minLength: 1, maxLength: 32, description: '部件名 1-32 字' },
  group: { type: 'string', minLength: 1, maxLength: 32, description: '部件组名（可选）' },
  shape: { type: 'string', enum: ['box', 'sphere', 'cylinder', 'cone', 'torus', 'rounded_box', 'lathe', 'extrude', 'tube'], description: '几何形状' },
  color: colorAny,
  position: vec(-30, 30, '[x,y,z] 位置 -30-30'),
  size: vec(0.01, 30, '[x,y,z] 尺寸 0.01-30'),
  rotation: vec(-360, 360, '[x,y,z] 旋转 -360-360'),
  metalness: { type: 'number', minimum: 0, maximum: 1 },
  roughness: { type: 'number', minimum: 0, maximum: 1 },
  emissive: colorAny,
  emissiveIntensity: { type: 'number', minimum: 0, maximum: 10 },
  material: { type: 'string', enum: modelMaterials, description: '预设材质' },
  role: { type: 'string', enum: modelRoles, description: '部件角色（rotor 表示转子等）' },
  bevel: { type: 'number', minimum: 0, maximum: 0.5 },
  profile: { type: 'array', minItems: 3, maxItems: 48, description: 'lathe 轮廓点 [[x,y]...]', items: { type: 'array', items: { type: 'number', minimum: -30, maximum: 30 }, minItems: 2, maxItems: 2 } },
  path: { type: 'array', minItems: 2, maxItems: 32, description: 'tube 路径点 [[x,y,z]...]', items: { type: 'array', items: { type: 'number', minimum: -30, maximum: 30 }, minItems: 3, maxItems: 3 } },
  tubeRadius: { type: 'number', minimum: 0.002, maximum: 2 },
  polarCount: { type: 'integer', minimum: 2, maximum: 48 },
  polarRadius: { type: 'number', minimum: 0, maximum: 10 },
  polarTilt: { type: 'number', minimum: -90, maximum: 90 },
  refBox: { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, minItems: 4, maxItems: 4, description: '参考图归一化框 [x0,y0,x1,y1]' },
  referenceDetail: { type: 'object', description: 'ModelReferenceDetailSchema 服务端写入的参考图细节，读取旧模型时原样保留' },
  densityHint: { type: 'object', description: 'ModelDensityHintSchema 服务端写入的像素/复杂度提示，原样保留' },
  shellSeam: { type: 'array', items: { type: 'number', exclusiveMinimum: 0, maximum: 10 }, minItems: 33, maxItems: 33, description: '上下壳分缝采样（服务端派生）' },
  hubSectors: { type: 'integer', minimum: 4, maximum: 24 },
  shellCavity: { type: 'object', description: 'ModelShellCavitySchema 上下壳空腔（服务端派生）' },
  brushFan: { type: 'boolean' },
}, ['name', 'shape', 'color', 'position', 'size', 'rotation']);

export const modelSpec = objectSchema('3D 模型规格（ModelSpecSchema）：至少提供 base 或一个 parts 部件', {
  parts: { type: 'array', maxItems: 120, items: modelPart, description: '参数化部件列表' },
  base: objectSchema('导入的 GLB 基模（models/<sha256>.glb 必须已存在）', {
    src: sha256('基模内容编号'),
    tint: colorAny,
    size: vec(0.01, 30, '[x,y,z] 0.01-30'),
    rotation: vec(-360, 360, '[x,y,z] -360-360'),
    position: vec(-30, 30, '[x,y,z] -30-30'),
    nodes: { type: 'array', maxItems: 32, items: modelNode, description: '节点级隐藏/变换' },
  }, ['src']),
  review: { type: 'object', description: 'ModelReviewSchema 审阅信息（可选，读取旧模型时原样保留）' },
  densityDesign: { type: 'object', description: 'DensityDesignSchema 密度设计快照（含可选 profile；读取旧模型时原样保留）' },
  scultaScript: { type: 'string', maxLength: 40000, description: '旧版脚本建模数据，仅用于原样保留；MCP 不生成也不执行' },
}, ['parts']);

export const modelAsset = objectSchema('3D 模型素材（ModelAssetSchema）', {
  id: uuid('模型 UUID；保存已有模型时沿用其 id'),
  name: { type: 'string', minLength: 1, maxLength: 32, description: '模型名 1-32 字' },
  spec: modelSpec,
  series: seriesName(),
  edition: objectSchema('资产版本信息（可选）', {
    source: sha256('上一版源 GLB sha256'),
    operation: { type: 'string', enum: ['refine', 'edit', 'motion'] },
    generation: { type: 'integer', minimum: 1, maximum: 1000000 },
  }, ['source', 'operation', 'generation']),
}, ['id', 'name', 'spec']);

export const assetPack = objectSchema('资产包（AssetPackSchema）', {
  version: { type: 'integer', const: 1 },
  exportedAt: { type: 'string', maxLength: 40 },
  sourceSeries: seriesName(),
  assets: { type: 'array', maxItems: 500, items: libraryAsset },
  models: { type: 'array', maxItems: 500, items: modelAsset },
  audios: { type: 'array', maxItems: 500, items: audioAsset },
  files: {
    type: 'array', maxItems: 1000,
    items: objectSchema('资产包内嵌文件', {
      kind: { type: 'string', enum: ['image', 'audio', 'model'] },
      id: sha256('文件内容 sha256'),
      base64: { type: 'string', minLength: 1, maxLength: 94371840, description: '文件内容的 Base64 编码' },
    }, ['kind', 'id', 'base64']),
  },
}, ['version', 'assets', 'models', 'audios']);

export const objectAction = objectSchema('对象动作', {
  name: { type: 'string', enum: ['custom', 'walk', 'run', 'wave', 'drive', 'brake', 'trot', 'wag', 'crawl', 'bask', 'drift', 'bob', 'sway', 'pulse'] },
  direction: { type: 'string', enum: ['left', 'right', 'forward', 'back', 'up', 'down'] },
  distance: { type: 'number', minimum: 0, maximum: 8 },
  speed: { type: 'number', minimum: 0.25, maximum: 3 },
}, ['name', 'direction', 'distance', 'speed']);

export const objectChange = objectSchema('场景对象修改项（ObjectChangeSchema）', {
  id: { type: 'string', pattern: OBJECT_ID_RE, description: '对象编号，如 actor:1、pet:1；来自 scene.info 的 objects[].id' },
  hidden: { type: 'boolean' },
  x: { type: 'number', minimum: -12, maximum: 12 },
  y: { type: 'number', minimum: -12, maximum: 12 },
  z: { type: 'number', minimum: -12, maximum: 12 },
  scale: { type: 'number', minimum: 0.25, maximum: 3 },
  bind: { type: 'string', enum: ['free', 'handle', 'neck', 'ride', 'push'] },
  target: { type: 'string', pattern: OBJECT_ID_RE, description: '绑定目标对象编号' },
  added: { type: 'boolean', const: true, description: '新增对象（pet/reptile/car）必须为 true' },
  action: objectAction,
}, ['id']);

export const objectEdits = {
  type: 'array', maxItems: 256, description: '场景对象修改列表（ObjectEditsSchema），同一对象 id 不可重复；空数组表示撤销全部改动',
  items: objectChange,
};

const projectShot = objectSchema('分镜对象（ShotSchema）：完整字段以服务端 ProjectSchema 为准；建议从 vmaker_project_get_one 或 vmaker_demo_get_one 获取后修改', {
  id: uuid('镜头 UUID'),
  frames: { type: 'integer', minimum: 30, maximum: 1800, description: '镜头帧数（24fps）' },
  art: { type: 'string', enum: ['type', 'paper0', 'paper1', 'paper2'] },
  draft: objectSchema('文案草稿', {
    title: { type: 'string', maxLength: 32 },
    caption: { type: 'string', maxLength: 64 },
  }, ['title', 'caption']),
  choices: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'object', description: '场景候选 SceneSchema' } },
  selected: { type: 'integer', minimum: 0, description: '当前候选索引，须小于 choices 长度' },
  placed: { type: 'object', description: '当前采用场景 SceneSchema' },
  form: { type: 'object', description: '镜头形态（ShotFormSchema，可选）' },
  direction: { type: 'string', maxLength: 1000, description: '分镜说明（可选）' },
  speaker: { type: 'string', maxLength: 24, description: '说话人（可选）' },
  voice: { type: 'object', description: '配音 VoiceAssetSchema（可选）' },
  text: { type: 'object', description: '文字 ShotTextSchema（可选）' },
  motion: { type: 'object', description: '运动 MotionSchema（可选）' },
  models3d: { type: 'array', maxItems: 8, items: { type: 'object', description: '3D 物体 ModelClipSchema' } },
  cinema: { type: 'object', description: '电影工具 CinemaSchema（可选）' },
}, ['id', 'frames', 'art', 'draft', 'choices', 'selected', 'placed'], true);

export const project = objectSchema('完整视频工程（ProjectSchema）：可用 vmaker_project_get_one 或 vmaker_demo_get_one 获取；禁止在工程中写入密钥', {
  id: uuid('工程 UUID；新建可生成新 UUID，更新沿用原 id'),
  name: { type: 'string', minLength: 1, maxLength: 60, description: '工程名 1-60 字' },
  revision: { type: 'integer', minimum: 0, description: '新建填 0；更新必须等于当前工程 revision（乐观锁）' },
  series: seriesMeta,
  shots: { type: 'array', minItems: 1, maxItems: 300, items: projectShot, description: '分镜列表，镜头 id 不可重复' },
  sounds: { type: 'array', maxItems: 64, items: { type: 'object', description: '音频片段 SoundClipSchema；id 不可重复' }, description: '时间线音频（可选）' },
}, ['id', 'name', 'revision', 'shots']);
