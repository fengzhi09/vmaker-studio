import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createContext } from './transport.mjs';
import { tools } from './tools.mjs';
import { workflows } from './workflows.mjs';
import { mediaTools } from './media.mjs';

const VERSION = '5.0.1';
const SERVER_NAME = 'vmaker';
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST_PROTOCOL = SUPPORTED_PROTOCOLS[0];
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const MAX_CONCURRENT_CALLS = 8;
const MAX_DEPTH = 64;
const MAX_NODES = 100_000;

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ABS_PATH_RE = /(?<![A-Za-z0-9_.:/~-])(?:\/(?:home|Users|root|tmp|var|etc|opt|usr|mnt|private|srv|run|proc|dev|media|workspace|Volumes)\/[^\s"'<>,;)\]}]*|[A-Za-z]:\\[^\s"'<>,;)\]}]+|file:\/\/[^\s"'<>,;)\]}]+)/g;
const REDACT_PATTERNS = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***'],
  [/sk-vmk-[0-9a-f]{16}/g, '***'],
  [/\b(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}\b/g, '***'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '***'],
  [/(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|authorization|password|credential)\b\s*["']?\s*[:=]\s*["']?)([^\s"',;&}]+)/gi, '$1***'],
  [/(\b(?:x-vmaker-token|x-auth-token|x-api-key)\b\s*:\s*)[^\s,;]+/gi, '$1***'],
];

class ProtocolError extends Error {
  constructor(jsonRpcCode, message) {
    super(message);
    this.name = 'ProtocolError';
    this.jsonRpcCode = jsonRpcCode;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function collectSecrets() {
  const values = [];
  const raw = process.env.VMAKER_MCP_TOKEN;
  if (typeof raw === 'string' && raw.length >= 4) values.push(raw);
  return values;
}

function redactSecrets(text) {
  let next = text;
  for (const secret of collectSecrets().sort((a, b) => b.length - a.length)) {
    if (next.includes(secret)) next = next.split(secret).join('***');
  }
  return next;
}

function redactLongText(text) {
  let next = text;
  if (next.includes('sk-vmk-')) next = next.replace(/sk-vmk-[0-9a-f]{16}/g, '***');
  return redactSecrets(next);
}

function redactText(text) {
  let next = redactSecrets(String(text)).replace(ABS_PATH_RE, '[本机路径已省略]');
  for (const [pattern, replacement] of REDACT_PATTERNS) next = next.replace(pattern, replacement);
  return next;
}

function sanitizeValue(value, key = '', depth = 0) {
  if (depth > MAX_DEPTH) return null;
  if (typeof value === 'string') {
    if (key === 'base64' || value.length > 4000) return redactLongText(value);
    return redactText(value);
  }
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return String(value);
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, '', depth + 1));
  const out = {};
  for (const [name, item] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(name)) continue;
    out[name] = sanitizeValue(item, name, depth + 1);
  }
  return out;
}

function assertSafeValue(value, depth = 0, seen = new WeakSet(), counter = { count: 0 }) {
  if (depth > MAX_DEPTH) throw new ProtocolError(-32602, '参数嵌套层级过深');
  if (value === null || typeof value !== 'object') return;
  if (++counter.count > MAX_NODES) throw new ProtocolError(-32602, '参数量过大');
  if (seen.has(value)) throw new ProtocolError(-32602, '参数包含循环引用');
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertSafeValue(item, depth + 1, seen, counter);
    return;
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) throw new ProtocolError(-32602, '参数包含不允许的键：' + key.slice(0, 64));
    assertSafeValue(value[key], depth + 1, seen, counter);
  }
}

function matchesType(value, type) {
  switch (type) {
    case 'object': return isRecord(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return true;
  }
}

function matchesEnum(value, values) {
  if (!Array.isArray(values)) return true;
  return values.some((candidate) => isDeepStrictEqual(candidate, value));
}

function validateToolArgs(tool, args) {
  if (!isRecord(args)) throw new ProtocolError(-32602, 'arguments 必须是 JSON 对象');
  assertSafeValue(args);
  const schema = tool.inputSchema;
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (typeof key !== 'string') continue;
    if (!hasOwn(args, key) || args[key] === undefined) {
      throw new ProtocolError(-32602, '缺少必填参数：' + redactText(key.slice(0, 64)));
    }
  }
  for (const key of Object.keys(args)) {
    if (!hasOwn(properties, key)) {
      throw new ProtocolError(-32602, '未知参数：' + redactText(key.slice(0, 64)));
    }
    const propertySchema = properties[key];
    if (!isRecord(propertySchema)) continue;
    const value = args[key];
    const types = Array.isArray(propertySchema.type)
      ? propertySchema.type
      : typeof propertySchema.type === 'string' ? [propertySchema.type] : [];
    if (types.length > 0 && !types.some((type) => matchesType(value, type))) {
      throw new ProtocolError(-32602, '参数 ' + redactText(key.slice(0, 64)) + ' 类型无效，应为 ' + types.join('/'));
    }
    if (hasOwn(propertySchema, 'enum') && !matchesEnum(value, propertySchema.enum)) {
      throw new ProtocolError(-32602, '参数 ' + redactText(key.slice(0, 64)) + ' 取值不在允许范围内');
    }
    if (hasOwn(propertySchema, 'const') && !isDeepStrictEqual(propertySchema.const, value)) {
      throw new ProtocolError(-32602, '参数 ' + redactText(key.slice(0, 64)) + ' 取值无效');
    }
  }
}

function validateToolDefinition(def, source) {
  if (!isRecord(def)) throw new Error(source + ' 工具定义无效');
  if (typeof def.name !== 'string' || !/^vmaker_[A-Za-z0-9_-]+$/.test(def.name)) {
    throw new Error(source + ' 工具名称必须以 vmaker_ 开头：' + String(def.name));
  }
  if (typeof def.description !== 'string' || def.description.trim().length === 0) {
    throw new Error('工具缺少描述：' + def.name);
  }
  if (!isRecord(def.inputSchema) || def.inputSchema.type !== 'object'
    || !isRecord(def.inputSchema.properties) || !Array.isArray(def.inputSchema.required)
    || def.inputSchema.additionalProperties !== false) {
    throw new Error('工具输入 schema 不符合契约：' + def.name);
  }
  if (!isRecord(def.annotations)
    || typeof def.annotations.readOnlyHint !== 'boolean'
    || typeof def.annotations.destructiveHint !== 'boolean'
    || typeof def.annotations.openWorldHint !== 'boolean') {
    throw new Error('工具 annotations 不符合契约：' + def.name);
  }
  if (typeof def.run !== 'function') throw new Error('工具缺少 run 方法：' + def.name);
  return def;
}

function buildRegistry() {
  const merged = [
    ...tools.map((def) => validateToolDefinition(def, 'tools')),
    ...workflows.map((def) => validateToolDefinition(def, 'workflows')),
    ...mediaTools.map((def) => validateToolDefinition(def, 'media')),
  ];
  const map = new Map();
  for (const def of merged) {
    if (map.has(def.name)) throw new Error('工具名称重复：' + def.name);
    map.set(def.name, def);
  }
  const statusTool = validateToolDefinition({
    name: 'vmaker_status',
    description: '检查 VMaker 本机服务连接状态、版本和可用工具数量；3D 资产市场与团队能力均为 Coming soon。仅调用本机鉴权 ping，不触发付费模型。',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    run: async (args, ctx) => {
      await ctx.rpc('mcp.ping', {});
      return {
        online: true,
        base: ctx.base,
        version: VERSION,
        assetMarketplace: 'Coming soon',
        teamFeatures: 'Coming soon',
        toolCount: getVisibleTools().length,
      };
    },
  }, 'status');
  if (map.has(statusTool.name)) throw new Error('工具名称重复：' + statusTool.name);
  map.set(statusTool.name, statusTool);
  return { map, all: [...map.values()] };
}

const registry = buildRegistry();

function isReadOnlyMode() {
  const raw = process.env.VMAKER_MCP_READ_ONLY;
  if (typeof raw !== 'string') return false;
  return raw === '1' || raw.trim().toLowerCase() === 'true';
}

function getVisibleTools() {
  const readOnly = isReadOnlyMode();
  return registry.all.filter((tool) => !readOnly || tool.annotations.readOnlyHint === true);
}

function idKey(id) {
  return (typeof id === 'number' ? 'n:' : 's:') + String(id);
}

function formatErrorInfo(err) {
  let message = '本机操作失败';
  let code;
  if (err instanceof Error && typeof err.message === 'string' && err.message.length > 0) {
    message = err.message;
  } else if (isRecord(err) && typeof err.message === 'string' && err.message.length > 0) {
    message = err.message;
  }
  if (isRecord(err) && typeof err.code === 'string' && err.code.length > 0) code = err.code;
  return { message: redactText(message), ...(code ? { code: redactText(code) } : {}) };
}

function makeToolErrorResult(err) {
  const info = formatErrorInfo(err);
  const structured = { error: info };
  return {
    content: [{ type: 'text', text: JSON.stringify(structured) }],
    structuredContent: structured,
    isError: true,
  };
}

function makeCancelledError() {
  const error = new Error('操作已取消');
  error.name = 'AbortError';
  error.code = 'CANCELLED';
  return error;
}

function normalizeStructuredResult(value) {
  if (Array.isArray(value)) return { items: value };
  if (isRecord(value)) return value;
  if (value === undefined) return {};
  return { value };
}

function makeToolSuccessResult(raw) {
  let structured;
  try {
    structured = sanitizeValue(normalizeStructuredResult(raw));
    const text = JSON.stringify(structured);
    if (typeof text !== 'string') throw new Error('结果无法序列化');
    return { content: [{ type: 'text', text }], structuredContent: structured };
  } catch {
    throw new Error('工具返回结果无法序列化');
  }
}

function createServer() {
  const activeCalls = new Map();
  let bufferedChunks = [];
  let bufferedBytes = 0;
  let discardingOversized = false;
  let inputEnded = false;
  let cleaned = false;
  let outputClosed = false;
  let eofTimer = null;

  function send(message) {
    if (outputClosed) return;
    let line;
    try {
      line = JSON.stringify(message);
    } catch {
      return;
    }
    if (typeof line !== 'string') return;
    try {
      process.stdout.write(line + '\n');
    } catch {
      outputClosed = true;
    }
  }

  function sendResult(id, result) {
    send({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message) {
    send({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message: redactText(message) } });
  }

  function sendProgress(progressToken, done, total) {
    if (progressToken === undefined) return;
    const progress = typeof done === 'number' ? done : Number(done);
    if (!Number.isFinite(progress)) return;
    const params = { progressToken, progress };
    if (total !== undefined && total !== null) {
      const value = typeof total === 'number' ? total : Number(total);
      if (Number.isFinite(value)) params.total = value;
    }
    send({ jsonrpc: '2.0', method: 'notifications/progress', params });
  }

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    for (const entry of activeCalls.values()) {
      try {
        entry.controller.abort(makeCancelledError());
      } catch {
        // 忽略清理阶段的取消失败
      }
    }
    if (eofTimer !== null) {
      clearTimeout(eofTimer);
      eofTimer = null;
    }
    activeCalls.clear();
    bufferedChunks = [];
    bufferedBytes = 0;
    discardingOversized = false;
  }

  function maybeCleanupAfterInputEnd() {
    if (!inputEnded) return;
    if (activeCalls.size === 0) {
      cleanup();
      return;
    }
    if (eofTimer !== null) return;
    eofTimer = setTimeout(() => {
      eofTimer = null;
      if (!inputEnded) return;
      for (const entry of activeCalls.values()) {
        try {
          entry.controller.abort(makeCancelledError());
        } catch {
          // 忽略关闭阶段的取消失败
        }
      }
    }, 500);
  }

  async function handleToolCall(id, params) {
    if (!hasOwn(params, 'name') || typeof params.name !== 'string' || params.name.length === 0) {
      throw new ProtocolError(-32602, '工具名称无效');
    }
    if (params.name.length > 200) throw new ProtocolError(-32602, '工具名称无效');
    const tool = registry.map.get(params.name);
    if (!tool || (isReadOnlyMode() && tool.annotations.readOnlyHint !== true)) {
      throw new ProtocolError(-32602, '未知或不可用的工具：' + redactText(params.name.slice(0, 64)));
    }
    if (hasOwn(params, '_meta') && params._meta !== undefined && !isRecord(params._meta)) {
      throw new ProtocolError(-32602, '_meta 必须是 JSON 对象');
    }
    let progressToken;
    if (isRecord(params._meta) && hasOwn(params._meta, 'progressToken')) {
      const token = params._meta.progressToken;
      if (typeof token !== 'string' && !(typeof token === 'number' && Number.isFinite(token))) {
        throw new ProtocolError(-32602, 'progressToken 类型无效');
      }
      progressToken = token;
    }
    let args = {};
    if (hasOwn(params, 'arguments') && params.arguments !== undefined) {
      if (!isRecord(params.arguments)) throw new ProtocolError(-32602, 'arguments 必须是 JSON 对象');
      args = params.arguments;
    }
    validateToolArgs(tool, args);

    const key = idKey(id);
    if (activeCalls.has(key)) {
      throw new ProtocolError(-32600, '请求 ID 重复');
    }
    if (activeCalls.size >= MAX_CONCURRENT_CALLS) {
      throw new ProtocolError(-32000, '并发请求过多，请稍后重试');
    }

    const controller = new AbortController();
    let finished = false;
    activeCalls.set(key, { controller, name: tool.name });
    try {
      const onProgress = (done, total) => {
        if (finished || controller.signal.aborted) return;
        sendProgress(progressToken, done, total);
      };
      let ctx;
      try {
        ctx = createContext(controller.signal, onProgress);
      } catch (err) {
        sendResult(id, makeToolErrorResult(err));
        return;
      }
      if (!ctx || typeof ctx !== 'object' || typeof ctx.rpc !== 'function') {
        sendResult(id, makeToolErrorResult(new Error('本机服务上下文无效')));
        return;
      }
      let result;
      try {
        result = await tool.run(args, ctx);
      } catch (err) {
        if (controller.signal.aborted) sendResult(id, makeToolErrorResult(makeCancelledError()));
        else sendResult(id, makeToolErrorResult(err));
        return;
      }
      if (controller.signal.aborted) {
        sendResult(id, makeToolErrorResult(makeCancelledError()));
        return;
      }
      try {
        sendResult(id, makeToolSuccessResult(result));
      } catch (err) {
        sendResult(id, makeToolErrorResult(err));
      }
    } finally {
      finished = true;
      activeCalls.delete(key);
      maybeCleanupAfterInputEnd();
    }
  }

  async function dispatch(method, params, id, isRequest) {
    switch (method) {
      case 'initialize': {
        if (!isRequest) return;
        if (hasOwn(params, 'protocolVersion') && typeof params.protocolVersion !== 'string') {
          throw new ProtocolError(-32602, 'protocolVersion 类型无效');
        }
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : LATEST_PROTOCOL;
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : LATEST_PROTOCOL;
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: VERSION },
          instructions: 'VMaker 本机工作台 MCP。所有工具调用都会在本机校验 VMAKER_MCP_TOKEN；3D 资产市场、团队能力 · Coming soon。',
        });
        return;
      }
      case 'ping': {
        if (isRequest) sendResult(id, {});
        return;
      }
      case 'notifications/initialized': {
        if (isRequest) sendResult(id, {});
        return;
      }
      case 'notifications/cancelled': {
        if (hasOwn(params, 'requestId')) {
          const requestId = params.requestId;
          if (typeof requestId === 'string' || (typeof requestId === 'number' && Number.isFinite(requestId))) {
            const entry = activeCalls.get(idKey(requestId));
            if (entry && !entry.controller.signal.aborted) {
              try {
                entry.controller.abort(makeCancelledError());
              } catch {
                // 取消失败不影响服务器继续运行
              }
            }
          }
        }
        if (isRequest) sendResult(id, {});
        return;
      }
      case 'tools/list': {
        if (!isRequest) return;
        const list = getVisibleTools().map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
        }));
        sendResult(id, { tools: list });
        return;
      }
      case 'tools/call': {
        if (!isRequest) return;
        await handleToolCall(id, params);
        return;
      }
      default: {
        if (isRequest) sendError(id, -32601, '未知方法：' + method.slice(0, 80));
      }
    }
  }

  async function handleLine(line) {
    let id = null;
    let isRequest = false;
    try {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        sendError(null, -32700, 'JSON 解析失败');
        return;
      }
      if (!isRecord(msg)) {
        sendError(null, -32600, '请求必须是 JSON 对象');
        return;
      }
      const hasId = hasOwn(msg, 'id');
      if (hasId) {
        const candidate = msg.id;
        if (typeof candidate === 'string' || (typeof candidate === 'number' && Number.isFinite(candidate))) {
          id = candidate;
          isRequest = true;
        } else {
          sendError(null, -32600, '请求 ID 类型无效');
          return;
        }
      }
      const fail = (code, message) => {
        if (isRequest) sendError(id, code, message);
      };
      if (msg.jsonrpc !== '2.0') {
        fail(-32600, 'jsonrpc 必须为 "2.0"');
        return;
      }
      if (typeof msg.method !== 'string' || msg.method.length === 0) {
        fail(-32600, 'method 必须是非空字符串');
        return;
      }
      if (msg.method.length > 256) {
        fail(-32600, 'method 过长');
        return;
      }
      if (hasOwn(msg, 'params') && msg.params !== undefined && !isRecord(msg.params)) {
        fail(-32602, 'params 必须是 JSON 对象');
        return;
      }
      const params = hasOwn(msg, 'params') && msg.params !== undefined ? msg.params : {};
      assertSafeValue(params);
      await dispatch(msg.method, params, id, isRequest);
    } catch (err) {
      if (!isRequest) return;
      if (err instanceof ProtocolError) {
        sendError(id, err.jsonRpcCode, err.message);
      } else {
        sendError(id, -32603, formatErrorInfo(err).message);
      }
    }
  }

  function processLine(line) {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (text.trim().length === 0) return;
    void handleLine(text).catch(() => {
      sendError(null, -32603, '内部错误');
    });
  }

  function feed(chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < buffer.length) {
      if (discardingOversized) {
        const nl = buffer.indexOf(0x0a, start);
        if (nl === -1) return;
        discardingOversized = false;
        start = nl + 1;
        continue;
      }
      const nl = buffer.indexOf(0x0a, start);
      const end = nl === -1 ? buffer.length : nl;
      const piece = buffer.subarray(start, end);
      if (bufferedBytes + piece.length > MAX_MESSAGE_BYTES) {
        bufferedChunks = [];
        bufferedBytes = 0;
        sendError(null, -32700, '消息超过大小限制');
        if (nl === -1) {
          discardingOversized = true;
          return;
        }
        start = nl + 1;
        continue;
      }
      if (piece.length > 0) {
        bufferedChunks.push(Buffer.from(piece));
        bufferedBytes += piece.length;
      }
      if (nl !== -1) {
        const lineBuffer = Buffer.concat(bufferedChunks, bufferedBytes);
        bufferedChunks = [];
        bufferedBytes = 0;
        processLine(lineBuffer.toString('utf8'));
        start = nl + 1;
      } else {
        return;
      }
    }
  }

  function flushRemaining() {
    if (discardingOversized) {
      bufferedChunks = [];
      bufferedBytes = 0;
      discardingOversized = false;
      return;
    }
    if (bufferedBytes === 0) return;
    const lineBuffer = Buffer.concat(bufferedChunks, bufferedBytes);
    bufferedChunks = [];
    bufferedBytes = 0;
    processLine(lineBuffer.toString('utf8'));
  }

  function onData(chunk) {
    feed(chunk);
  }

  function onInputEnd() {
    if (inputEnded) return;
    inputEnded = true;
    flushRemaining();
    maybeCleanupAfterInputEnd();
  }

  function onStdinError() {
    // 客户端断开时不要崩溃，等待正常关闭流程
  }

  function onSignal() {
    cleanup();
    process.exit(0);
  }

  function onStdoutError() {
    outputClosed = true;
    cleanup();
  }

  function start() {
    process.stdin.on('data', onData);
    process.stdin.on('end', onInputEnd);
    process.stdin.on('close', onInputEnd);
    process.stdin.on('error', onStdinError);
    process.stdout.on('error', onStdoutError);
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    process.stdin.resume();
    return { close: cleanup };
  }

  return { start, feed, cleanup };
}

export { VERSION, SUPPORTED_PROTOCOLS, buildRegistry, validateToolArgs, redactText, createServer };

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
})();

if (isMain) createServer().start();
