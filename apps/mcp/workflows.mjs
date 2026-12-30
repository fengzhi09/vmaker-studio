import {
  applyProjectEdit,
  assertAllowedKeys,
  buildCloneProject,
  buildProjectFromSpec,
  isRecord,
  makeError,
  summarizeProject,
  validateUuid,
} from './edit-project.mjs';

const STYLE_ENUM = ['paper', 'night', 'mint'];
const ART_ENUM = ['type', 'paper0', 'paper1', 'paper2'];
const PRESET_ENUM = ['720p', '1080p', 'portrait'];
const SHOT_OP_ENUM = ['update', 'insert', 'delete', 'move'];
const SOUND_OP_ENUM = ['update', 'add', 'remove'];

function throwIfAborted(ctx) {
  if (ctx && ctx.signal && ctx.signal.aborted) {
    const error = new Error('操作已取消');
    error.name = 'AbortError';
    error.code = 'CANCELLED';
    throw error;
  }
}

async function rpc(ctx, method, params) {
  throwIfAborted(ctx);
  if (!isRecord(ctx) || typeof ctx.rpc !== 'function') {
    throw makeError('缺少本机 RPC 上下文', 'INTERNAL_ERROR');
  }
  try {
    return await ctx.rpc(method, params ?? {});
  } catch (error) {
    if (error instanceof Error) throw error;
    const message = isRecord(error) && typeof error.message === 'string' ? error.message : '本机服务调用失败';
    const wrapped = new Error(message);
    if (isRecord(error) && typeof error.code === 'string') wrapped.code = error.code;
    throw wrapped;
  }
}

function savedSummary(saved) {
  if (!isRecord(saved) || typeof saved.id !== 'string' || typeof saved.name !== 'string'
    || !Number.isInteger(saved.revision) || !Array.isArray(saved.shots)) {
    throw makeError('保存结果不完整', 'INVALID_DATA');
  }
  return {
    id: saved.id,
    name: saved.name,
    revision: saved.revision,
    shotCount: saved.shots.length,
  };
}

function resolveLocalExportUrl(raw, base) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw makeError('渲染结果缺少本机导出地址', 'RENDER_FAILED');
  }
  if (raw.includes('\\') || raw.includes('\0') || raw.includes('..') || raw.includes('?') || raw.includes('#')) {
    throw makeError('渲染结果 URL 非法', 'RENDER_FAILED');
  }
  if (!raw.startsWith('/exports/')) {
    throw makeError('渲染结果 URL 必须是本机 /exports/ 路径', 'RENDER_FAILED');
  }
  if (!/^\/exports\/[A-Za-z0-9][A-Za-z0-9._-]*\.mp4$/.test(raw)) {
    throw makeError('渲染结果 URL 必须是本机 MP4 导出路径', 'RENDER_FAILED');
  }
  if (typeof base !== 'string' || base.length === 0) {
    throw makeError('缺少本机服务地址', 'INTERNAL_ERROR');
  }
  let baseUrl;
  try {
    baseUrl = new URL(base);
  } catch {
    throw makeError('本机服务地址无效', 'INTERNAL_ERROR');
  }
  if (baseUrl.protocol !== 'http:'
    || baseUrl.username !== '' || baseUrl.password !== ''
    || (baseUrl.hostname !== '127.0.0.1' && baseUrl.hostname !== 'localhost')) {
    throw makeError('本机服务地址无效', 'INTERNAL_ERROR');
  }
  const full = new URL(raw, baseUrl.origin);
  if (full.origin !== baseUrl.origin || !full.pathname.startsWith('/exports/')) {
    throw makeError('渲染结果 URL 非法', 'RENDER_FAILED');
  }
  return full.href;
}

const createSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', description: '项目名称（1-60 字）' },
    style: {
      type: 'string',
      enum: STYLE_ENUM,
      description: '未单独指定样式时的默认模板样式，默认跟随模板轮换',
    },
    shots: {
      type: 'array',
      minItems: 1,
      maxItems: 300,
      items: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '分镜标题（1-32 字）' },
          caption: { type: 'string', description: '分镜字幕/正文（1-64 字），默认同标题' },
          frames: { type: 'integer', minimum: 30, maximum: 1800, description: '分镜时长帧数，默认按文案估算' },
          style: { type: 'string', enum: STYLE_ENUM, description: '该分镜主画面样式' },
          art: { type: 'string', enum: ART_ENUM, description: '模板画面类型，默认 type' },
        },
        required: ['title'],
        additionalProperties: false,
      },
    },
  },
  required: ['name', 'shots'],
  additionalProperties: false,
};

const cloneSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '示例项目 UUID' },
    name: { type: 'string', description: '新项目名称（1-60 字）' },
  },
  required: ['id', 'name'],
  additionalProperties: false,
};

const summarySchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '项目 UUID' },
  },
  required: ['id'],
  additionalProperties: false,
};

const editSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '项目 UUID' },
    revision: { type: 'integer', minimum: 0, description: '要修改的精确工程版本号' },
    name: { type: 'string', description: '新的项目名称（1-60 字）' },
    order: {
      type: 'array',
      items: { type: 'integer', minimum: 0 },
      description: '按现有分镜序号给出新顺序，必须为完整排列',
    },
    shots: {
      type: 'array',
      description: '批量分镜操作，按数组顺序执行；未写 op 时按字段推断 update/insert/move',
      items: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: SHOT_OP_ENUM },
          index: { type: 'integer', minimum: 0, description: '目标分镜序号（insert 时也可作为插入位置）' },
          id: { type: 'string', description: '目标分镜 UUID' },
          from: { type: 'integer', minimum: 0, description: 'move 的源分镜序号' },
          to: { type: 'integer', minimum: 0, description: 'move 的目标位置（移动后的序号）' },
          at: { type: 'integer', minimum: 0, description: 'insert 的插入位置，默认末尾' },
          title: { type: 'string', description: '分镜标题（1-32 字）' },
          caption: { type: 'string', description: '分镜字幕（1-64 字），同步 draft 与 placed' },
          style: { type: 'string', enum: STYLE_ENUM },
          frames: { type: 'integer', minimum: 30, maximum: 1800 },
          selected: { type: 'integer', minimum: 0, description: '候选画面序号' },
          art: { type: 'string', enum: ART_ENUM },
        },
        additionalProperties: false,
      },
    },
    sounds: {
      type: 'array',
      description: '批量音轨操作，按数组顺序执行',
      items: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: SOUND_OP_ENUM },
          index: { type: 'integer', minimum: 0, description: '目标音轨序号' },
          soundId: { type: 'string', description: '目标音轨 UUID' },
          id: { type: 'string', description: '目标音轨 UUID 的别名（update/remove）' },
          name: { type: 'string', description: '音轨名称' },
          start: { type: 'integer', minimum: 0, description: '时间线起点帧' },
          offset: { type: 'integer', minimum: 0, description: '源文件入点帧' },
          frames: { type: 'integer', minimum: 1, description: '播放帧数' },
          gain: { type: 'number', minimum: 0, maximum: 1 },
          fadeIn: { type: 'integer', minimum: 0 },
          fadeOut: { type: 'integer', minimum: 0 },
          loop: { type: 'boolean' },
          muted: { type: 'boolean' },
          kind: { type: 'string', enum: ['music', 'effect'] },
          src: { type: 'string', description: '新增音轨时引用已有媒体：64 位十六进制内容 ID' },
          sourceFrames: { type: 'integer', minimum: 1, maximum: 18000 },
          model: { type: 'string', description: '新增音轨的音频模型标识' },
        },
        additionalProperties: false,
      },
    },
  },
  required: ['id', 'revision'],
  additionalProperties: false,
};

const renderSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '项目 UUID' },
    revision: { type: 'integer', minimum: 0, description: '要渲染的精确工程版本号' },
    preset: { type: 'string', enum: PRESET_ENUM, description: '分辨率预设，默认 720p' },
    mute: { type: 'boolean', description: '是否静音，默认 false' },
    queue: { type: 'boolean', description: '本机渲染繁忙时是否排队，默认 false' },
  },
  required: ['id', 'revision'],
  additionalProperties: false,
};

export const workflows = [
  {
    name: 'vmaker_create_project',
    description: '用本地模板分镜创建可直接播放的视频工程（不调用任何付费模型），保存为新项目。',
    inputSchema: createSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(args, ctx) {
      assertAllowedKeys(args, ['name', 'shots', 'style'], '创建参数');
      const project = buildProjectFromSpec(args);
      const saved = await rpc(ctx, 'project.save.one', { project });
      return savedSummary(saved);
    },
  },
  {
    name: 'vmaker_clone_demo',
    description: '复制一个内置示例工程，完整保留原媒体引用与时间轴，仅更换新项目编号与名称。',
    inputSchema: cloneSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(args, ctx) {
      assertAllowedKeys(args, ['id', 'name'], '复制参数');
      validateUuid(args.id, '示例 id');
      const demo = await rpc(ctx, 'demo.get.one', { id: args.id });
      const project = buildCloneProject(demo, args.name);
      const saved = await rpc(ctx, 'project.save.one', { project });
      return savedSummary(saved);
    },
  },
  {
    name: 'vmaker_project_summary',
    description: '读取工程并返回紧凑的分镜与音轨信息（标题、字幕、样式、时长、媒体与音轨摘要）。',
    inputSchema: summarySchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async run(args, ctx) {
      assertAllowedKeys(args, ['id'], '摘要参数');
      validateUuid(args.id, '项目 id');
      const project = await rpc(ctx, 'project.get.one', { id: args.id });
      return summarizeProject(project);
    },
  },
  {
    name: 'vmaker_edit_project',
    description: '基于精确 revision 做批量局部更新：改片名、分镜标题字幕（同步 draft 与 placed）、样式、时长、调序、增删分镜、编辑音轨；保留未涉及媒体与其他字段。',
    inputSchema: editSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async run(args, ctx) {
      assertAllowedKeys(args, ['id', 'revision', 'name', 'shots', 'sounds', 'order'], '编辑参数');
      validateUuid(args.id, '项目 id');
      if (!Number.isInteger(args.revision) || args.revision < 0) throw makeError('revision 必须是非负整数');
      const project = await rpc(ctx, 'project.get.one', { id: args.id });
      if (!isRecord(project) || !Array.isArray(project.shots)) {
        throw makeError('项目数据无效', 'INVALID_DATA');
      }
      if (project.revision !== args.revision) {
        throw makeError(`项目版本冲突：当前版本 ${project.revision}，提交版本 ${args.revision}`, 'CONFLICT');
      }
      const updated = applyProjectEdit(project, args);
      const saved = await rpc(ctx, 'project.save.one', { project: updated });
      return savedSummary(saved);
    },
  },
  {
    name: 'vmaker_render',
    description: '读取指定 revision 的工程并以本机渲染导出 MP4（强制关闭自动导出 agent），返回完整可点击的本机导出 URL。',
    inputSchema: renderSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(args, ctx) {
      assertAllowedKeys(args, ['id', 'revision', 'preset', 'mute', 'queue'], '渲染参数');
      validateUuid(args.id, '项目 id');
      if (!Number.isInteger(args.revision) || args.revision < 0) throw makeError('revision 必须是非负整数');
      if (args.preset !== undefined && !PRESET_ENUM.includes(args.preset)) {
        throw makeError('preset 必须是 720p、1080p 或 portrait');
      }
      if (args.mute !== undefined && typeof args.mute !== 'boolean') throw makeError('mute 必须是布尔值');
      if (args.queue !== undefined && typeof args.queue !== 'boolean') throw makeError('queue 必须是布尔值');
      const project = await rpc(ctx, 'project.get.one', { id: args.id });
      if (!isRecord(project) || !Array.isArray(project.shots)) {
        throw makeError('项目数据无效', 'INVALID_DATA');
      }
      if (project.revision !== args.revision) {
        throw makeError(`项目版本冲突：当前版本 ${project.revision}，提交版本 ${args.revision}`, 'CONFLICT');
      }
      const preset = args.preset ?? '720p';
      const mute = args.mute === true;
      const queue = args.queue === true;
      const rendered = await rpc(ctx, 'media.render.mp4', {
        project,
        preset,
        mute,
        agent: false,
        queue,
      });
      if (!isRecord(rendered)) throw makeError('渲染结果无效', 'RENDER_FAILED');
      const url = resolveLocalExportUrl(rendered.url, ctx.base);
      const result = {
        id: project.id,
        name: project.name,
        revision: project.revision,
        shotCount: project.shots.length,
        url,
        preset,
        mute,
      };
      if (rendered.frames !== undefined) result.frames = rendered.frames;
      if (rendered.mix !== undefined) result.mix = rendered.mix;
      return result;
    },
  },
];

export default workflows;
