import {
  objectSchema, uuid, sha256, objectEdits, READ, WRITE,
} from './catalog-schemas.mjs';

const empty = objectSchema('本工具无输入参数', {});

export const sceneCatalog = [
  {
    name: 'vmaker_scene_info',
    description: '读取本机 3D 片段的帧数、现有对象修改与指定帧的可拾取对象清单。必填 id（片段编号 sha256，来自镜头 animation.id）；可选 frame（0-1799，默认 0）。返回 {frames, edits, objects:[{id,kind,label,bounds?,depth?}]}。',
    inputSchema: objectSchema('读取 3D 片段信息参数', {
      id: sha256('3D 片段编号（media/<sha256>.mp4 对应原片段）'),
      frame: { type: 'integer', minimum: 0, maximum: 1799, description: '要查询的帧位置（0-1799，默认 0）' },
    }, ['id']),
    annotations: READ,
    run: (args, ctx) => ctx.rpc('scene.info', {
      id: args.id,
      ...(args.frame !== undefined ? { frame: args.frame } : {}),
    }),
  },
  {
    name: 'vmaker_scene_preview',
    description: '本机渲染指定帧的对象修改预览图（不保存片段、不调用 AI）。必填 id（片段编号 sha256，来自镜头 animation.id）、frame（0-1799）；可选 edits（ObjectEdits 数组，省略则沿用片段已有修改）。返回 {objects, edits, image:"data:image/jpeg;base64,..."}（image 为 JPEG data URL）。',
    inputSchema: objectSchema('3D 片段预览参数', {
      id: sha256('3D 片段编号'),
      frame: { type: 'integer', minimum: 0, maximum: 1799, description: '预览帧位置（0-1799）' },
      edits: objectEdits,
    }, ['id', 'frame']),
    annotations: READ,
    run: (args, ctx) => ctx.rpc('scene.preview', {
      id: args.id,
      frame: args.frame,
      ...(args.edits !== undefined ? { edits: args.edits } : {}),
    }),
  },
  {
    name: 'vmaker_scene_render',
    description: '本机渲染并保存 3D 片段的对象修改（会写入新的媒体片段与场景缓存，不调用 AI）。必填 id（片段编号 sha256，来自镜头 animation.id）与 edits（ObjectEdits 数组；空数组表示撤销全部改动并优先恢复原片）。返回 {id(新片段 sha256), frames}；需由调用方写回工程。',
    inputSchema: objectSchema('3D 片段渲染参数', {
      id: sha256('3D 片段编号'),
      edits: objectEdits,
    }, ['id', 'edits']),
    annotations: WRITE,
    run: (args, ctx) => {
      if (!Array.isArray(args.edits)) throw new Error('scene.render 需要 edits 数组（空数组表示撤销全部改动）');
      return ctx.rpc('scene.render', { id: args.id, edits: args.edits });
    },
  },
];

export const usageCatalog = [
  {
    name: 'vmaker_usage_list',
    description: '查询单个工程的模型用量回执（只读）。必填 projectId（UUID，取自 project.list.all 或 usage.overview 的 projects[].id）。返回 {entries:[...], images?:[...]}，条目为白名单字段的记录（stage、model、status、input/output/total、elapsedMs 等）。',
    inputSchema: objectSchema('查询工程用量参数', {
      projectId: uuid('工程 UUID'),
    }, ['projectId']),
    annotations: READ,
    run: (args, ctx) => ctx.rpc('usage.list', { projectId: args.projectId }),
  },
  {
    name: 'vmaker_usage_overview',
    description: '汇总本机所有工程与素材库的用量回执（只读）。无输入参数。返回 {projects:[{id,name,entries,images,audio,unavailable?}]}。',
    inputSchema: empty,
    annotations: READ,
    run: (args, ctx) => ctx.rpc('usage.overview', {}),
  },
];
