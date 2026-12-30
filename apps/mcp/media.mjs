import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

const MiB = 1024 * 1024;
const LIMITS = {
  image: 64 * MiB,
  video: 64 * MiB,
  audio: 64 * MiB,
  glb: 300 * MiB,
  structure: 24 * MiB,
};
const EXTENSIONS = {
  image: new Set(['.jpg', '.jpeg', '.png', '.webp']),
  video: new Set(['.mp4']),
  audio: new Set(['.mp3', '.wav', '.flac']),
  glb: new Set(['.glb']),
  structure: new Set(['.jpg', '.jpeg', '.png', '.webp']),
};
const INFER_KIND = {
  '.jpg': 'image',
  '.jpeg': 'image',
  '.png': 'image',
  '.webp': 'image',
  '.mp4': 'video',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.flac': 'audio',
  '.glb': 'glb',
};
const KINDS = ['image', 'video', 'audio', 'glb', 'structure'];
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const HEX64 = '^[a-f0-9]{64}$';
const SRC_RE = /^[a-f0-9]{64}$/;
const MOVES = ['fixed', 'push', 'orbit'];
const LIGHTS = ['studio', 'warm', 'stage'];
const ABS_PATH_RE = /(?<![A-Za-z0-9_.:/~-])(?:\/(?:home|Users|root|tmp|var|etc|opt|usr|mnt|private|srv|run|proc|dev|media|workspace|Volumes)\/[^\s"'<>;,)\]}]*|[A-Za-z]:\\[^\s"'<>;,)\]}]+|file:\/\/[^\s"'<>;,)\]}]+)/g;
const CONTROL_RE = /[\p{Cc}\p{Cs}\u007f]/u;

function objectSchema(description, properties, required = []) {
  return { type: 'object', description, properties, required, additionalProperties: false };
}

function makeError(message, code = 'INVALID_INPUT') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function abortError() {
  const error = new Error('操作已取消');
  error.name = 'AbortError';
  error.code = 'CANCELLED';
  return error;
}

function isAborted(signal) {
  return Boolean(signal && signal.aborted);
}

function throwIfAborted(signal) {
  if (isAborted(signal)) throw abortError();
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(value, allowed, label) {
  if (!isRecord(value)) throw makeError(label + ' 必须是对象');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw makeError(label + ' 含有不支持的字段：' + key);
  }
}

function serviceOrigin(ctx) {
  if (!isRecord(ctx) || typeof ctx.base !== 'string' || ctx.base.length === 0) {
    throw makeError('缺少本机工作台地址 base。', 'INTERNAL_ERROR');
  }
  let url;
  try {
    url = new URL(ctx.base);
  } catch {
    throw makeError('本机工作台地址无效，请使用 http://127.0.0.1:端口。', 'INTERNAL_ERROR');
  }
  if (url.protocol !== 'http:'
    || url.hostname !== '127.0.0.1'
    || url.username !== '' || url.password !== ''
    || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw makeError('本机工作台地址无效，仅允许 http://127.0.0.1 本机地址。', 'INTERNAL_ERROR');
  }
  return url.origin;
}

function readToken() {
  const raw = process.env.VMAKER_MCP_TOKEN;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw makeError('未配置 VMAKER_MCP_TOKEN，请先把工作台签发的 MCP 令牌写入客户端本地环境变量。', 'UNAUTHORIZED');
  }
  const token = raw.trim();
  if (!/^\S+$/.test(token)) throw makeError('VMAKER_MCP_TOKEN 格式无效。', 'UNAUTHORIZED');
  return token;
}

function sanitizeServerMessage(text, token, redactions) {
  let message = String(text);
  if (token) message = message.split(token).join('***');
  for (const value of redactions) {
    if (typeof value === 'string' && value.length > 0) message = message.split(value).join('[已省略]');
  }
  message = message.replace(ABS_PATH_RE, '[本机路径已省略]');
  message = message.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***');
  message = message.replace(/\b(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}/g, '***');
  return Array.from(message).slice(0, 240).join('');
}

async function requestJson(ctx, endpoint, headers, body, redactions = []) {
  const signal = isRecord(ctx) ? ctx.signal : undefined;
  throwIfAborted(signal);
  const origin = serviceOrigin(ctx);
  const token = readToken();
  throwIfAborted(signal);
  let response;
  try {
    response = await fetch(origin + endpoint, {
      method: 'POST',
      headers: { ...headers, Authorization: 'Bearer ' + token },
      body,
      redirect: 'error',
      signal,
    });
  } catch (error) {
    if (isAborted(signal) || (error instanceof Error && error.name === 'AbortError')) throw abortError();
    const causeMessage = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
    const networkMessage = error instanceof Error ? error.message : '';
    if (/redirect/i.test(networkMessage + ' ' + causeMessage)) {
      throw makeError('本机服务返回重定向，已拒绝请求。', 'REDIRECT_REJECTED');
    }
    throw makeError('无法连接本机工作台，请确认服务已启动且端口正确。', 'NETWORK_ERROR');
  }
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    throw makeError('本机服务返回重定向，已拒绝请求。', 'REDIRECT_REJECTED');
  }
  let text = '';
  let data;
  try {
    if (typeof response.text === 'function') {
      text = await response.text();
      if (text.length > 0) data = JSON.parse(text);
    } else if (typeof response.json === 'function') {
      data = await response.json();
    }
  } catch (error) {
    if (isAborted(signal) || (error instanceof Error && error.name === 'AbortError')) throw abortError();
    if (!response.ok) throw makeError('本机服务请求失败（HTTP ' + response.status + '）。', 'HTTP_ERROR');
    throw makeError('本机服务返回内容无法解析。', 'BAD_RESPONSE');
  }
  if (!response.ok) {
    const raw = isRecord(data) && typeof data.error === 'string' && data.error.trim().length > 0
      ? data.error.trim()
      : '本机服务请求失败（HTTP ' + response.status + '）';
    throw makeError(sanitizeServerMessage(raw, token, redactions), 'HTTP_ERROR');
  }
  if (!isRecord(data)) throw makeError('本机服务返回内容无效。', 'BAD_RESPONSE');
  return data;
}

function resolveKind(filename, requestedKind) {
  const ext = path.extname(filename).toLowerCase();
  if (requestedKind === undefined) {
    const inferred = INFER_KIND[ext];
    if (!inferred) {
      throw makeError('不支持该文件后缀；仅支持图片、MP4 视频、音频、GLB 模型和结构稿图片。', 'UNSUPPORTED_FILE');
    }
    return inferred;
  }
  if (typeof requestedKind !== 'string' || !KINDS.includes(requestedKind)) {
    throw makeError('kind 仅支持 image、video、audio、glb 或 structure。', 'INVALID_INPUT');
  }
  if (!EXTENSIONS[requestedKind].has(ext)) {
    throw makeError('文件后缀与 kind 不匹配。', 'UNSUPPORTED_FILE');
  }
  return requestedKind;
}

function validateFilename(filename) {
  if (typeof filename !== 'string' || filename.length === 0 || Buffer.byteLength(filename, 'utf8') > 255) {
    throw makeError('filename 必须是导入目录内的普通单层文件名。', 'INVALID_INPUT');
  }
  if (filename === '.' || filename === '..' || filename.startsWith('.')
    || filename.includes('/') || filename.includes('\\') || filename.includes('\0')
    || CONTROL_RE.test(filename) || path.basename(filename) !== filename
    || (typeof filename.isWellFormed === 'function' && !filename.isWellFormed())) {
    throw makeError('filename 仅允许导入目录内的普通单层文件名，不能含路径分隔符、隐藏文件或非法字符。', 'INVALID_INPUT');
  }
}

async function importDirectoryHandle() {
  const raw = process.env.VMAKER_MCP_IMPORT_DIR;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw makeError(
      '未配置 VMAKER_MCP_IMPORT_DIR。请先把 MCP 客户端环境变量 VMAKER_MCP_IMPORT_DIR 设为一个独立的绝对目录，只把本次要导入的素材放进该目录，再填写其中的单层文件名重试。',
      'IMPORT_DIR_MISSING',
    );
  }
  const rawDir = raw.trim();
  if (!path.isAbsolute(rawDir) || rawDir.includes('\0')) {
    throw makeError('VMAKER_MCP_IMPORT_DIR 必须是一个独立的绝对目录。', 'IMPORT_DIR_INVALID');
  }
  const resolvedDir = path.resolve(rawDir);
  if (resolvedDir === path.parse(resolvedDir).root) {
    throw makeError('VMAKER_MCP_IMPORT_DIR 不能使用文件系统根目录。', 'IMPORT_DIR_INVALID');
  }
  let realDir;
  try {
    realDir = await realpath(resolvedDir);
  } catch {
    throw makeError('VMAKER_MCP_IMPORT_DIR 指向的目录不存在或不可访问。', 'IMPORT_DIR_INVALID');
  }
  if (realDir !== resolvedDir) {
    throw makeError('VMAKER_MCP_IMPORT_DIR 不能包含符号链接。', 'IMPORT_DIR_INVALID');
  }
  let directory;
  try {
    directory = await open(resolvedDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    throw makeError('VMAKER_MCP_IMPORT_DIR 指向的目录无法打开或不是普通目录。', 'IMPORT_DIR_INVALID');
  }
  try {
    const info = await directory.stat({ bigint: true });
    if (!info.isDirectory()) throw makeError('VMAKER_MCP_IMPORT_DIR 指向的目录无效。', 'IMPORT_DIR_INVALID');
  } catch (error) {
    await directory.close().catch(() => {});
    if (error instanceof Error && error.code === 'IMPORT_DIR_INVALID') throw error;
    throw makeError('VMAKER_MCP_IMPORT_DIR 指向的目录状态无效。', 'IMPORT_DIR_INVALID');
  }
  return { directory, realDir };
}

async function readImportFile(filename, kind, signal) {
  const { directory, realDir } = await importDirectoryHandle();
  let file;
  try {
    throwIfAborted(signal);
    let procAvailable = false;
    try {
      procAvailable = (await lstat('/proc/self/fd')).isDirectory();
    } catch {
      procAvailable = false;
    }
    const target = procAvailable
      ? '/proc/self/fd/' + directory.fd + '/' + filename
      : path.join(realDir, filename);
    try {
      file = await open(
        target,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ELOOP') {
        throw makeError('不允许导入符号链接或无法读取的普通文件。', 'UNSAFE_FILE');
      }
      throw makeError('导入文件不存在、无法读取或不是普通文件。', 'FILE_INVALID');
    }
    const before = await file.stat({ bigint: true });
    if (before.isSymbolicLink() || !before.isFile()) {
      throw makeError('仅允许导入普通文件。', 'UNSAFE_FILE');
    }
    if (before.nlink !== 1n) {
      throw makeError('不允许导入硬链接文件。', 'UNSAFE_FILE');
    }
    if (before.size <= 0n) throw makeError('请导入非空的素材文件。', 'FILE_INVALID');
    if (before.size > BigInt(LIMITS[kind])) {
      throw makeError('文件超过该类型允许的大小上限。', 'FILE_TOO_LARGE');
    }
    const bytes = await file.readFile();
    throwIfAborted(signal);
    const after = await file.stat({ bigint: true });
    if (after.isSymbolicLink() || !after.isFile() || after.nlink !== 1n
      || after.size !== before.size || after.ino !== before.ino || after.dev !== before.dev
      || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs
      || bytes.length !== Number(before.size)) {
      throw makeError('文件在读取期间发生变化，请重试。', 'FILE_CHANGED');
    }
    return bytes;
  } finally {
    if (file) await file.close().catch(() => {});
    await directory.close().catch(() => {});
  }
}

async function runImportMedia(args, ctx) {
  throwIfAborted(ctx && ctx.signal);
  if (typeof process.env.VMAKER_MCP_IMPORT_DIR !== 'string' || process.env.VMAKER_MCP_IMPORT_DIR.trim().length === 0) {
    throw makeError(
      '未配置 VMAKER_MCP_IMPORT_DIR。请先把 MCP 客户端环境变量 VMAKER_MCP_IMPORT_DIR 设为一个独立的绝对目录，只把本次要导入的素材放进该目录，再填写其中的单层文件名重试。',
      'IMPORT_DIR_MISSING',
    );
  }
  assertAllowedKeys(args, ['filename', 'kind'], '导入参数');
  validateFilename(args.filename);
  const kind = resolveKind(args.filename, args.kind);
  throwIfAborted(ctx && ctx.signal);
  const bytes = await readImportFile(args.filename, kind, ctx && ctx.signal);
  const endpoint = kind === 'glb' ? '/mcp/models/import' : '/mcp/media/import';
  const headers = { 'Content-Type': 'application/octet-stream' };
  if (kind === 'audio') headers['x-vmaker-kind'] = 'audio';
  if (kind === 'structure') headers['x-vmaker-kind'] = 'prop-reference';
  return requestJson(ctx, endpoint, headers, bytes, [args.filename]);
}

function validateShot(shot) {
  assertAllowedKeys(shot, ['move', 'light', 'seconds', 'angle', 'tilt', 'action'], 'shot');
  if (!MOVES.includes(shot.move)) throw makeError('shot.move 必须是 fixed、push 或 orbit。', 'INVALID_INPUT');
  if (!LIGHTS.includes(shot.light)) throw makeError('shot.light 必须是 studio、warm 或 stage。', 'INVALID_INPUT');
  if (typeof shot.seconds !== 'number' || !Number.isFinite(shot.seconds)
    || shot.seconds < 1 || shot.seconds > 10 || !Number.isInteger(shot.seconds * 2)) {
    throw makeError('shot.seconds 必须是 1 到 10 之间且为 0.5 的整数倍。', 'INVALID_INPUT');
  }
  if (shot.angle !== undefined && (typeof shot.angle !== 'number' || !Number.isFinite(shot.angle)
    || shot.angle < -180 || shot.angle > 180)) {
    throw makeError('shot.angle 必须是 -180 到 180 之间的数字。', 'INVALID_INPUT');
  }
  if (shot.tilt !== undefined && (typeof shot.tilt !== 'number' || !Number.isFinite(shot.tilt)
    || shot.tilt < -10 || shot.tilt > 60)) {
    throw makeError('shot.tilt 必须是 -10 到 60 之间的数字。', 'INVALID_INPUT');
  }
  if (shot.action !== undefined) {
    if (typeof shot.action !== 'string') throw makeError('shot.action 必须是字符串。', 'INVALID_INPUT');
    const action = shot.action.trim();
    if (action.length < 1 || action.length > 64 || CONTROL_RE.test(action)) {
      throw makeError('shot.action 长度需为 1-64 且不能包含控制字符。', 'INVALID_INPUT');
    }
  }
  const normalized = { move: shot.move, light: shot.light, seconds: shot.seconds };
  if (shot.angle !== undefined) normalized.angle = shot.angle;
  if (shot.tilt !== undefined) normalized.tilt = shot.tilt;
  if (shot.action !== undefined) normalized.action = shot.action;
  return normalized;
}

function validateDirectorArgs(args, includeAt) {
  assertAllowedKeys(args, includeAt ? ['src', 'shot', 'at'] : ['src', 'shot'], '导演参数');
  if (typeof args.src !== 'string' || !SRC_RE.test(args.src)) {
    throw makeError('src 必须是 64 位小写十六进制模型编号。', 'INVALID_INPUT');
  }
  if (!isRecord(args.shot)) throw makeError('shot 必须是对象。', 'INVALID_INPUT');
  const shot = validateShot(args.shot);
  if (includeAt && args.at !== undefined) {
    if (typeof args.at !== 'number' || !Number.isFinite(args.at) || args.at < 0 || args.at > 1) {
      throw makeError('at 必须是 0 到 1 之间的数字。', 'INVALID_INPUT');
    }
    return { src: args.src, shot, at: args.at };
  }
  return { src: args.src, shot };
}

async function runDirectorStill(args, ctx) {
  throwIfAborted(ctx && ctx.signal);
  const input = validateDirectorArgs(args, true);
  return requestJson(ctx, '/mcp/models/director/still', { 'Content-Type': 'application/json' }, JSON.stringify(input));
}

async function runDirectorClip(args, ctx) {
  throwIfAborted(ctx && ctx.signal);
  const input = validateDirectorArgs(args, false);
  return requestJson(ctx, '/mcp/models/director/clip', { 'Content-Type': 'application/json' }, JSON.stringify(input));
}

const directorShotSchema = objectSchema('三维导演镜头参数（DirectorShotSchema）', {
  move: { type: 'string', enum: MOVES, description: '机位运动：fixed 固定、push 推近、orbit 环绕' },
  light: { type: 'string', enum: LIGHTS, description: '布光：studio 棚拍、warm 暖色、stage 舞台' },
  seconds: { type: 'number', minimum: 1, maximum: 10, multipleOf: 0.5, description: '时长 1-10 秒，0.5 秒整数倍' },
  angle: { type: 'number', minimum: -180, maximum: 180, description: '方位角 -180 到 180，省略时服务端默认 25' },
  tilt: { type: 'number', minimum: -10, maximum: 60, description: '俯仰角 -10 到 60，省略时服务端默认 12' },
  action: { type: 'string', minLength: 1, maxLength: 64, description: '可选：模型已有动画名称' },
}, ['move', 'light', 'seconds']);

const importSchema = objectSchema('从本机导入目录导入一个素材文件', {
  filename: {
    type: 'string',
    minLength: 1,
    maxLength: 255,
    description: 'VMAKER_MCP_IMPORT_DIR 目录内的普通单层文件名，不能含路径分隔符、隐藏文件、软链接或硬链接',
  },
  kind: {
    type: 'string',
    enum: KINDS,
    description: '素材类型：image 图片、video MP4、audio MP3/WAV/FLAC、glb 模型、structure 道具结构稿；省略时按后缀推断（结构稿需显式指定）',
  },
}, ['filename']);

export const mediaTools = [
  {
    name: 'vmaker_import_media',
    description: '从下载包同机的独立导入目录（环境变量 VMAKER_MCP_IMPORT_DIR 显式配置的绝对目录）导入一个素材：图片、MP4 视频、音频、GLB 模型或道具结构稿。只接受目录内的普通单层文件名，拒绝路径分隔符、隐藏文件、软链接、硬链接、超大文件和并发篡改；不返回文件字节或本机路径。未配置导入目录时会给出设置指引。返回本机工作台 importMedia 的素材对象（如 {image|animation|sound} 或 {src}）。',
    inputSchema: importSchema,
    annotations: WRITE,
    run: async (args, ctx) => runImportMedia(args, ctx),
  },
  {
    name: 'vmaker_director_still',
    description: '用本机 Godot 三维导演对已存在的 GLB 模型渲染一张静帧并保存到本机素材库（纯本机渲染，不调用付费模型或模型建议）。参数与 shared/director.ts 的 DirectorStillRequestSchema 一致：必填 src（64 位模型 sha256）和 shot（move/light/seconds 及可选 angle/tilt/action），可选 at（0-1 取帧位置，默认 0.5）。返回 {image, shot, facts}。',
    inputSchema: objectSchema('三维导演静帧参数', {
      src: { type: 'string', pattern: HEX64, description: '已存在的 GLB 模型 64 位 sha256' },
      shot: directorShotSchema,
      at: { type: 'number', minimum: 0, maximum: 1, description: '取帧位置 0-1，省略时服务端默认 0.5' },
    }, ['src', 'shot']),
    annotations: WRITE,
    run: async (args, ctx) => runDirectorStill(args, ctx),
  },
  {
    name: 'vmaker_director_clip',
    description: '用本机 Godot 三维导演把已存在的 GLB 模型渲染成短视频并保存到本机素材库（纯本机渲染，不调用付费模型或模型建议）。参数与 shared/director.ts 的 DirectorClipRequestSchema 一致：必填 src（64 位模型 sha256）和 shot（move/light/seconds 及可选 angle/tilt/action）。返回 {animation, shot, facts}。',
    inputSchema: objectSchema('三维导演短视频参数', {
      src: { type: 'string', pattern: HEX64, description: '已存在的 GLB 模型 64 位 sha256' },
      shot: directorShotSchema,
    }, ['src', 'shot']),
    annotations: WRITE,
    run: async (args, ctx) => runDirectorClip(args, ctx),
  },
];
