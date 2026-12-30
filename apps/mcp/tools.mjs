import { workspaceCatalog, projectCatalog, demoCatalog } from './catalog-workspace.mjs';
import { libraryCatalog, audioCatalog, partsCatalog } from './catalog-library.mjs';
import { modelsCatalog } from './catalog-models.mjs';
import { assetsCatalog } from './catalog-assets.mjs';
import { sceneCatalog, usageCatalog } from './catalog-scene-usage.mjs';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 64;

function assertSafeArgs(value, depth = 0, seen = new WeakSet()) {
  if (depth > MAX_DEPTH) throw new Error('参数嵌套层级过深');
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) throw new Error('参数包含循环引用');
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertSafeArgs(item, depth + 1, seen);
    return;
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) throw new Error('参数包含不允许的键：' + key);
    assertSafeArgs(value[key], depth + 1, seen);
  }
}

const ABS_PATH_RE = /(?<![A-Za-z0-9_.:/~-])(?:\/(?:home|Users|root|tmp|var|etc|opt|usr|mnt|private|srv|run|proc|dev|media|workspace)\/[^\s"'<>,;)\]}]*|[A-Za-z]:\\[^\s"'<>,;)\]}]+|file:\/\/[^\s"'<>,;)\]}]+)/g;
const SECRET_PATTERNS = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***'],
  [/sk-vmk-[0-9a-f]{16}/g, '***'],
  [/\b(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}/g, '***'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '***'],
  [/((?:api[_-]?key|token|secret|authorization|password|credential)\s*[:=]\s*)[^\s,;'"&]+/gi, '$1***'],
];

function collectSecrets() {
  const raw = process.env.VMAKER_MCP_TOKEN;
  return typeof raw === 'string' && raw.length >= 4 ? [raw] : [];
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
  let next = redactSecrets(text).replace(ABS_PATH_RE, '[本机路径已省略]');
  for (const [pattern, replacement] of SECRET_PATTERNS) next = next.replace(pattern, replacement);
  return next;
}

function sanitizeValue(value, key = '') {
  if (typeof value === 'string') {
    if (key === 'base64' || value.length > 4000) return redactLongText(value);
    return redactText(value);
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item));
  const out = {};
  for (const [name, item] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(name)) continue;
    out[name] = sanitizeValue(item, name);
  }
  return out;
}

function sanitizeError(err) {
  const message = redactText(err instanceof Error && err.message ? err.message : '本机操作失败');
  const clean = new Error(message);
  if (err && typeof err === 'object' && typeof err.code === 'string') clean.code = err.code;
  return clean;
}

function wrap(def) {
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    annotations: def.annotations,
    run: async (args, ctx) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数必须是 JSON 对象');
      assertSafeArgs(args);
      if (!ctx || typeof ctx.rpc !== 'function') throw new Error('缺少本机 RPC 上下文');
      try {
        const result = await def.run(args, ctx);
        return sanitizeValue(result);
      } catch (err) {
        throw sanitizeError(err);
      }
    },
  };
}

const raw = [
  ...workspaceCatalog,
  ...projectCatalog,
  ...demoCatalog,
  ...libraryCatalog,
  ...audioCatalog,
  ...partsCatalog,
  ...modelsCatalog,
  ...assetsCatalog,
  ...sceneCatalog,
  ...usageCatalog,
];

const names = new Set();
for (const def of raw) {
  if (typeof def.name !== 'string' || !def.name.startsWith('vmaker_')) {
    throw new Error('工具名称必须以 vmaker_ 开头');
  }
  if (names.has(def.name)) throw new Error('工具名称重复：' + def.name);
  names.add(def.name);
}

export const tools = raw.map(wrap);
