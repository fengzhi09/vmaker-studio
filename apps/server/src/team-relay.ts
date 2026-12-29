import { createReadStream } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { MAX_MODEL_BYTES, ModelLibrarySchema, ModelSpecSchema, type ModelAsset } from '@vmaker/shared';
import type { ProjectStore } from './store.js';
import { StoreError } from './store.js';
import { createModels } from './models.js';
import { readBounded, readModel, saveModel } from './model-files.js';
import { withMediaWorkspace } from './media-files.js';
import { makeTeamBundle, importTeamBundle } from './team-bundle.js';
import { buildThreeScene } from './three-stage.js';

const DEFAULT_RELAY_URL = 'http://127.0.0.1:5291';
const RPC_TIMEOUT_MS = 10_000;
const LOGOUT_TIMEOUT_MS = 5_000;
const FILE_TIMEOUT_MS = 300_000;
const RPC_BODY_LIMIT = 8 * 1024 * 1024;
const MAX_SHARE_BYTES = 1024 * 1024 * 1024;
// Relay 使用 base64url 随机 ID，允许首字符为 - 或 _；保留较短历史 ID 兼容旧数据，禁止路径字符。
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const LOGIN_ERROR_MESSAGES: Record<string, string> = {
  invalid_credentials: '邮箱、手机号或密码不正确。',
  invalid_code: '验证码错误或已过期。',
  invalid_email: '邮箱格式不正确。',
  invalid_phone: '手机号格式不正确。',
  invalid_password: '密码长度需为 8-128 位。',
  invalid_params: '请填写手机号、邮箱以及验证码或密码。',
  invalid_purpose: '验证码用途不正确。',
  email_phone_mismatch: '邮箱与手机号不匹配。',
  phone_in_use: '该手机号已绑定其他账号。',
  rate_limited: '操作过于频繁，请稍后再试。',
  too_many_attempts: '验证码尝试次数过多，请重新获取。',
  mail_not_configured: '验证码邮件发送失败，请稍后重试。',
  mail_delivery_failed: '验证码邮件发送失败，请稍后重试。',
};
const LOGIN_FALLBACK_MESSAGE = '登录失败，请检查手机号、邮箱、验证码或密码后重试。';

export class TeamRelayError extends Error {
  readonly status: number;

  constructor(readonly code: string, message: string, status = 0) {
    super(message);
    this.name = 'TeamRelayError';
    this.status = status;
  }
}

const MemberSchema = z.object({
  phone: z.string(),
  email: z.string(),
  owner: z.boolean(),
});

const TeamSchema = z.object({
  id: z.string(),
  name: z.string(),
  owner: z.boolean(),
  paidUntil: z.number().finite().nullable(),
  active: z.boolean(),
  members: z.array(MemberSchema),
});

const UserSchema = z.object({
  email: z.string(),
  phone: z.string(),
  hasPassword: z.boolean(),
  isAdmin: z.boolean(),
});

const ShareSchema = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number().finite().nonnegative(),
  createdAt: z.number().finite(),
});

const StateSchema = z.object({
  user: UserSchema.nullable(),
  team: TeamSchema.nullable(),
  shares: z.array(ShareSchema),
});

const LoginSchema = z.object({
  token: z.string().min(1).max(8192),
  state: StateSchema,
});

const SimpleOkSchema = z.object({ ok: z.literal(true) });

const InviteSchema = z.object({
  url: z.string().min(1).max(4096),
  code: z.string().min(1).max(1024),
  expiresAt: z.number().finite(),
});

const AdminTeamsSchema = z.object({
  teams: z.array(z.object({
    id: z.string(),
    name: z.string(),
    paidUntil: z.number().finite().nullable(),
    active: z.boolean(),
  })),
});

const CatalogItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['model', 'scene']),
  priceCents: z.number().finite().int().nonnegative(),
  size: z.number().finite().nonnegative(),
  description: z.string(),
  listed: z.boolean().default(true),
  owned: z.boolean(),
  tags: z.array(z.string()).optional(),
  sceneName: z.string().optional(),
  creditsCost: z.number().finite().int().nonnegative().optional(),
  authorEmail: z.string().optional(),
  m4Score: z.number().finite().optional(),
});

const CreditsSchema = z.object({
  credits: z.number().finite().int().nonnegative(),
  tiers: z.array(z.number().int().nonnegative()).optional(),
  ledger: z.array(z.object({
    id: z.number().int(),
    delta: z.number().int(),
    balanceAfter: z.number().int(),
    reason: z.string(),
    itemId: z.string(),
    createdAt: z.number(),
  })).optional(),
});

const RedeemSchema = z.object({
  ok: z.literal(true),
  credits: z.number().finite().int().nonnegative(),
  alreadyOwned: z.boolean().optional(),
});

const CREDIT_TIER_SET = new Set([0, 10, 30, 50, 100, 200]);

const CatalogSchema = z.object({ items: z.array(CatalogItemSchema) });
const CatalogPublishSchema = z.object({ item: CatalogItemSchema });

type TeamState = z.infer<typeof StateSchema>;
type CatalogItem = z.infer<typeof CatalogItemSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function guestState(): TeamState {
  return { user: null, team: null, shares: [] };
}

function sanitizeRemoteMessage(raw: unknown, fallback: string, secrets: string[] = []): string {
  if (typeof raw !== 'string') return fallback;
  let s = raw;
  for (const secret of secrets) {
    if (secret) s = s.split(secret).join('***');
  }
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***');
  s = s.replace(/\b(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}/g, '***');
  s = s.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '***');
  s = s.replace(/((?:api[_-]?key|token|secret|authorization|password|passcode|code|credential)\s*[:=]\s*)[^\s,;'"&]+/gi, '$1***');
  s = s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return fallback;
  const chars = Array.from(s);
  return chars.length > 200 ? chars.slice(0, 200).join('') + '…' : s;
}

function badRequest(message: string): TeamRelayError {
  return new TeamRelayError('BAD_REQUEST', message);
}

function requireString(
  params: Record<string, unknown>,
  key: string,
  label: string,
  max: number,
  opts: { allowControls?: boolean; pattern?: RegExp } = {},
): string {
  const value = params[key];
  if (typeof value !== 'string') throw badRequest(`${label}格式不正确。`);
  if (value.length === 0 || value.length > max) throw badRequest(`${label}长度不符合要求。`);
  if (!opts.allowControls && /[\u0000-\u001f\u007f\p{Cs}]/u.test(value)) {
    throw badRequest(`${label}包含无效字符。`);
  }
  if (opts.pattern && !opts.pattern.test(value)) throw badRequest(`${label}格式不正确。`);
  return value;
}

function requireEmail(params: Record<string, unknown>, key = 'email'): string {
  const email = requireString(params, key, '邮箱', 254);
  if (!email.includes('@') || /\s/.test(email)) throw badRequest('邮箱格式不正确。');
  return email;
}

function requireSafeId(params: Record<string, unknown>, key: string, label: string): string {
  const value = requireString(params, key, label, 128, { pattern: SAFE_ID });
  if (value.includes('..')) throw badRequest(`${label}格式不正确。`);
  return value;
}

function requireTrimmedText(params: Record<string, unknown>, key: string, label: string, max: number): string {
  const raw = params[key];
  if (typeof raw !== 'string') throw badRequest(`${label}格式不正确。`);
  if (/[\u0000-\u001f\u007f\p{Cs}]/u.test(raw)) throw badRequest(`${label}包含无效字符。`);
  const value = raw.trim();
  if (value.length < 1 || value.length > max) throw badRequest(`${label}长度需为 1-${max} 个字符。`);
  return value;
}

function requireKind(params: Record<string, unknown>): 'model' | 'scene' {
  if (params.kind !== 'model' && params.kind !== 'scene') throw badRequest('素材类型只能是 model 或 scene。');
  return params.kind;
}

function requirePriceCents(params: Record<string, unknown>): number {
  const value = params.priceCents;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw badRequest('价格必须是以分为单位的正整数。');
  }
  return value;
}

function requireModelSrc(params: Record<string, unknown>): string {
  const src = params.src;
  if (typeof src !== 'string' || !/^[a-f0-9]{64}$/.test(src)) throw badRequest('模型文件编号格式不正确。');
  return src;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (host === 'localhost' || host === '::1') return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  return Number(match[1]) <= 255 && Number(match[2]) <= 255 && Number(match[3]) <= 255;
}

function relayBase(): string {
  const configured = process.env.VMAKER_RELAY_URL;
  const raw = typeof configured === 'string' && configured.trim() ? configured.trim() : DEFAULT_RELAY_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TeamRelayError('RELAY_CONFIG', '团队服务地址配置无效，请检查服务端配置。');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TeamRelayError('RELAY_CONFIG', '团队服务地址配置无效，请检查服务端配置。');
  }
  if (url.protocol === 'https:') {
    // 外部地址只允许 HTTPS。
  } else if (url.protocol === 'http:') {
    if (!isLoopbackHost(url.hostname)) {
      throw new TeamRelayError('RELAY_CONFIG', '团队服务仅允许使用 HTTPS，本机服务可使用回环地址。');
    }
  } else {
    throw new TeamRelayError('RELAY_CONFIG', '团队服务地址配置无效，请检查服务端配置。');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  return url.origin + pathname;
}

function mapFetchError(err: unknown): TeamRelayError {
  if (err instanceof TeamRelayError) return err;
  const name = err instanceof Error ? err.name : '';
  const code = isRecord(err) ? err.code : undefined;
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'ABORT_ERR' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
    return new TeamRelayError('RELAY_TIMEOUT', '团队服务响应超时，请稍后重试。');
  }
  return new TeamRelayError('RELAY_UNAVAILABLE', '无法连接团队服务，请稍后重试。');
}

function errorFromBody(status: number, text: string, context: 'login' | 'default' = 'default', secrets: string[] = []): TeamRelayError {
  if (context === 'default' && status === 401) {
    return new TeamRelayError('UNAUTHORIZED', '登录已失效，请重新登录。', status);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  let code = '';
  let message: unknown;
  if (isRecord(parsed) && parsed.ok === false && isRecord(parsed.error)) {
    if (typeof parsed.error.code === 'string' && SAFE_CODE.test(parsed.error.code)) code = parsed.error.code;
    message = parsed.error.message;
  }
  if (context === 'login') {
    const translated = code ? LOGIN_ERROR_MESSAGES[code] : undefined;
    const loginFallback = status === 401 ? '邮箱、手机号或密码不正确。' : LOGIN_FALLBACK_MESSAGE;
    const fallbackCode = status === 400
      ? 'BAD_REQUEST'
      : status === 401
        ? 'LOGIN_FAILED'
        : status === 403
          ? 'FORBIDDEN'
          : status === 404
            ? 'NOT_FOUND'
            : status === 413
              ? 'TOO_LARGE'
              : status === 429
                ? 'RATE_LIMITED'
                : 'RELAY_ERROR';
    return new TeamRelayError(code || fallbackCode, translated || loginFallback, status);
  }
  const fallback = status === 403
    ? '没有权限执行该操作。'
    : status === 404
      ? '请求的团队资源不存在。'
      : status === 413
        ? '文件超过大小限制。'
        : status >= 500
          ? '团队服务暂时不可用，请稍后重试。'
          : '团队服务请求失败，请稍后重试。';
  if (!code) code = status === 400 ? 'BAD_REQUEST' : status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND' : status === 413 ? 'TOO_LARGE' : 'RELAY_ERROR';
  return new TeamRelayError(code, sanitizeRemoteMessage(message, fallback, secrets), status);
}

function cancelBody(res: Response): void {
  try {
    void res.body?.cancel().catch(() => undefined);
  } catch {
    // 响应体可能已被消费
  }
}

async function readResponseText(res: Response, limit: number): Promise<string> {
  const header = res.headers.get('content-length');
  if (header && /^\d+$/.test(header) && Number(header) > limit) {
    cancelBody(res);
    throw new TeamRelayError('RELAY_RESPONSE_TOO_LARGE', '团队服务返回数据过大。');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new TeamRelayError('RELAY_RESPONSE_TOO_LARGE', '团队服务返回数据过大。');
      }
      chunks.push(Buffer.from(value));
    }
  } catch (err) {
    throw mapFetchError(err);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 流已关闭
    }
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function parseEnvelope(status: number, text: string, context: 'login' | 'default' = 'default'): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TeamRelayError('RELAY_BAD_RESPONSE', '团队服务返回数据格式异常。', status);
  }
  if (!isRecord(parsed)) {
    throw new TeamRelayError('RELAY_BAD_RESPONSE', '团队服务返回数据格式异常。', status);
  }
  if (parsed.ok === false) throw errorFromBody(status, text, context);
  if (parsed.ok !== true || !('result' in parsed)) {
    throw new TeamRelayError('RELAY_BAD_RESPONSE', '团队服务返回数据格式异常。', status);
  }
  return parsed.result;
}

function parseSchema<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new TeamRelayError('RELAY_BAD_RESPONSE', '团队服务返回数据格式异常。');
  return parsed.data;
}

function modelDisplayName(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f\p{Cs}]/gu, '').trim();
  const base = cleaned || '3D 素材';
  const chars = Array.from(base);
  const trimmed = chars.slice(0, 32).join('').trim();
  return trimmed || '3D 素材';
}

function suffixedName(base: string, index: number): string {
  if (index <= 1) return base;
  const suffix = ` (${index})`;
  const room = Math.max(1, 32 - Array.from(suffix).length);
  const head = Array.from(base).slice(0, room).join('').trim();
  return `${head || '3D 素材'}${suffix}`;
}

export function createTeamRelay({ store, mediaRoot }: { store: ProjectStore; mediaRoot: string }) {
  const models = createModels(mediaRoot);
  let sessionToken: string | null = null;
  let sessionVersion = 0;

  function requireToken(): string {
    if (!sessionToken) throw new TeamRelayError('UNAUTHORIZED', '请先登录团队账号。');
    return sessionToken;
  }

  function clearTokenIfSame(used: string): void {
    if (sessionToken === used) sessionToken = null;
  }

  async function relayRpc(
    method: string,
    params: Record<string, unknown>,
    token: string | null,
    timeoutMs = RPC_TIMEOUT_MS,
  ): Promise<unknown> {
    const url = relayBase() + '/v1/rpc';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ method, params }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw mapFetchError(err);
    }
    if (res.status >= 300 && res.status < 400) {
      cancelBody(res);
      throw new TeamRelayError('RELAY_REDIRECT', '团队服务返回了不允许的重定向。', res.status);
    }
    const context = method === 'team.login' ? 'login' : 'default';
    if (res.status !== 200) {
      let text = '';
      try {
        text = await readResponseText(res, RPC_BODY_LIMIT);
      } catch (err) {
        if (err instanceof TeamRelayError && err.code === 'RELAY_TIMEOUT') throw err;
        cancelBody(res);
      }
      throw errorFromBody(res.status, text, context, token ? [token] : []);
    }
    let text: string;
    try {
      text = await readResponseText(res, RPC_BODY_LIMIT);
    } catch (err) {
      throw mapFetchError(err);
    }
    return parseEnvelope(res.status, text, context);
  }

  async function rpcWithToken(method: string, payload: Record<string, unknown>, token: string): Promise<unknown> {
    try {
      return await relayRpc(method, payload, token);
    } catch (err) {
      if (err instanceof TeamRelayError && err.status === 401) clearTokenIfSame(token);
      throw err;
    }
  }

  async function authedRpc(method: string, payload: Record<string, unknown>): Promise<unknown> {
    return rpcWithToken(method, payload, requireToken());
  }

  async function relayGetToFile(
    urlPath: string,
    token: string,
    dest: string,
    limit: number,
    tooLargeMessage: string,
    emptyMessage: string,
  ): Promise<number> {
    const url = relayBase() + urlPath;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      });
    } catch (err) {
      throw mapFetchError(err);
    }
    if (res.status >= 300 && res.status < 400) {
      cancelBody(res);
      throw new TeamRelayError('RELAY_REDIRECT', '团队服务返回了不允许的重定向。', res.status);
    }
    if (res.status !== 200) {
      let text = '';
      try {
        text = await readResponseText(res, RPC_BODY_LIMIT);
      } catch {
        cancelBody(res);
      }
      throw errorFromBody(res.status, text, 'default', [token]);
    }
    const header = res.headers.get('content-length');
    if (header && /^\d+$/.test(header) && Number(header) > limit) {
      cancelBody(res);
      throw new TeamRelayError('FILE_TOO_LARGE', tooLargeMessage);
    }
    if (!res.body) throw new TeamRelayError('RELAY_BAD_RESPONSE', emptyMessage);
    const fh = await open(dest, 'wx', 0o600);
    let total = 0;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => undefined);
          throw new TeamRelayError('FILE_TOO_LARGE', tooLargeMessage);
        }
        await fh.write(value);
      }
    } catch (err) {
      if (err instanceof TeamRelayError) throw err;
      if (isRecord(err) && typeof err.code === 'string' && err.code === 'ENOSPC') {
        throw new TeamRelayError('TEAM_STORAGE_FULL', '本机存储空间不足，无法保存下载文件。');
      }
      throw mapFetchError(err);
    } finally {
      try {
        reader?.releaseLock();
      } catch {
        // 流已关闭
      }
      await fh.close();
    }
    if (total === 0) throw new TeamRelayError('RELAY_BAD_RESPONSE', emptyMessage);
    return total;
  }

  async function fetchShare(shareId: string, token: string): Promise<{ id: string; name: string }> {
    return withMediaWorkspace(mediaRoot, async (_dir, work) => {
      const filePath = work + '/share.bundle';
      await relayGetToFile(
        '/v1/shares/' + encodeURIComponent(shareId),
        token,
        filePath,
        MAX_SHARE_BYTES,
        '分享包不能超过 1 GiB。',
        '团队分享包为空，无法导入。',
      );
      let imported: unknown;
      try {
        imported = await importTeamBundle(mediaRoot, store, filePath);
      } catch (err) {
        if (err instanceof StoreError) {
          throw new TeamRelayError(err.code, sanitizeRemoteMessage(err.message, '分享包无法导入。'));
        }
        throw new TeamRelayError('IMPORT_FAILED', '分享包无法导入，请确认文件完整且来自有效工程。');
      }
      if (!isRecord(imported) || typeof imported.id !== 'string' || !imported.id || typeof imported.name !== 'string') {
        throw new TeamRelayError('IMPORT_FAILED', '分享包无法导入，缺少有效的工程信息。');
      }
      return { id: imported.id, name: imported.name };
    });
  }

  async function shareProject(projectId: string, token: string): Promise<{ ok: true }> {
    let project;
    try {
      project = await store.get(projectId);
    } catch (err) {
      if (err instanceof StoreError) throw new TeamRelayError(err.code, sanitizeRemoteMessage(err.message, '读取工程失败。'));
      throw new TeamRelayError('SHARE_FAILED', '无法读取待分享的工程。');
    }
    let bundle: Awaited<ReturnType<typeof makeTeamBundle>>;
    try {
      bundle = await makeTeamBundle(mediaRoot, project);
    } catch {
      throw new TeamRelayError('SHARE_FAILED', '工程打包失败，请确认工程引用的素材文件完整。');
    }
    let uploadStream: ReturnType<typeof createReadStream> | null = null;
    try {
      const info = await lstat(bundle.path);
      if (!info.isFile() || info.size <= 0 || info.size !== bundle.size) {
        throw new TeamRelayError('SHARE_FAILED', '工程打包结果无效，无法分享。');
      }
      const url = relayBase() + '/v1/shares?name=' + encodeURIComponent(project.name);
      const stream = createReadStream(bundle.path);
      uploadStream = stream;
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(bundle.size),
          },
          body: Readable.toWeb(stream) as unknown as BodyInit,
          redirect: 'manual',
          duplex: 'half',
          signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
        } as RequestInit & { duplex: 'half' });
      } catch (err) {
        stream.destroy();
        throw mapFetchError(err);
      }
      if (res.status >= 300 && res.status < 400) {
        cancelBody(res);
        stream.destroy();
        throw new TeamRelayError('RELAY_REDIRECT', '团队服务返回了不允许的重定向。', res.status);
      }
      if (res.status !== 200) {
        let text = '';
        try {
          text = await readResponseText(res, RPC_BODY_LIMIT);
        } catch {
          cancelBody(res);
        }
        throw errorFromBody(res.status, text);
      }
      let text: string;
      try {
        text = await readResponseText(res, RPC_BODY_LIMIT);
      } catch (err) {
        throw mapFetchError(err);
      }
      const result = parseEnvelope(res.status, text);
      parseSchema(SimpleOkSchema, result);
      return { ok: true };
    } finally {
      uploadStream?.destroy();
      try {
        await bundle.cleanup();
      } catch {
        // 临时包清理由打包器再兜底
      }
    }
  }

  async function uploadCatalogBinary(
    endpoint: '/v1/catalog' | '/v1/catalog/share',
    data: Buffer,
    headerPayload: Record<string, unknown>,
    token: string,
  ): Promise<{ item: CatalogItem }> {
    if (!data.length || data.length > MAX_MODEL_BYTES) {
      throw new TeamRelayError('FILE_TOO_LARGE', '模型文件不能超过 300 MiB。');
    }
    const url = relayBase() + endpoint;
    const headerMeta = Buffer.from(JSON.stringify(headerPayload), 'utf8').toString('base64url');
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(data.byteLength),
          'X-Vmaker-Meta': headerMeta,
        },
        body: data as unknown as BodyInit,
        redirect: 'manual',
        signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      });
    } catch (err) {
      throw mapFetchError(err);
    }
    if (res.status >= 300 && res.status < 400) {
      cancelBody(res);
      throw new TeamRelayError('RELAY_REDIRECT', '团队服务返回了不允许的重定向。', res.status);
    }
    if (res.status !== 200) {
      let text = '';
      try {
        text = await readResponseText(res, RPC_BODY_LIMIT);
      } catch (err) {
        if (err instanceof TeamRelayError && err.code === 'RELAY_TIMEOUT') throw err;
        cancelBody(res);
      }
      throw errorFromBody(res.status, text, 'default', [token]);
    }
    let text: string;
    try {
      text = await readResponseText(res, RPC_BODY_LIMIT);
    } catch (err) {
      throw mapFetchError(err);
    }
    const result = parseEnvelope(res.status, text);
    return parseSchema(CatalogPublishSchema, result);
  }

  async function publishCatalogItem(
    meta: { src: string; name: string; kind: 'model' | 'scene'; priceCents: number; description: string },
    token: string,
  ): Promise<{ item: CatalogItem }> {
    let data: Buffer;
    try {
      data = await readModel(mediaRoot, meta.src);
    } catch (err) {
      if (err instanceof StoreError) {
        throw new TeamRelayError(err.code, sanitizeRemoteMessage(err.message, '原模型不存在或已损坏，请重新导入 GLB 文件。'));
      }
      throw new TeamRelayError('MODEL_UNAVAILABLE', '原模型不存在或已损坏，请重新导入 GLB 文件。');
    }
    return uploadCatalogBinary('/v1/catalog', data, {
      name: meta.name, kind: meta.kind, priceCents: meta.priceCents, description: meta.description,
    }, token);
  }

  async function shareCatalogModel(
    meta: {
      src?: string;
      spec?: z.infer<typeof ModelSpecSchema>;
      name: string;
      kind: 'model' | 'scene';
      sceneName: string;
      tags: string[];
      creditsCost: number;
      description: string;
      m4Score?: number;
    },
    token: string,
  ): Promise<{ item: CatalogItem }> {
    let modelSrc = meta.src ?? meta.spec?.base?.src;
    if (!modelSrc && meta.spec && meta.spec.parts.length > 0) {
      const built = await buildThreeScene({
        root: mediaRoot,
        name: meta.name,
        spec: meta.spec,
        signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      });
      modelSrc = built.src;
    }
    if (!modelSrc || !/^[a-f0-9]{64}$/.test(modelSrc)) {
      throw badRequest('未找到可上传的 GLB 模型文件或有效几何部件。');
    }
    let data: Buffer;
    try {
      data = await readModel(mediaRoot, modelSrc);
    } catch (err) {
      if (err instanceof StoreError) {
        throw new TeamRelayError(err.code, sanitizeRemoteMessage(err.message, '原模型不存在或已损坏。'));
      }
      throw new TeamRelayError('MODEL_UNAVAILABLE', '原模型不存在或已损坏。');
    }
    return uploadCatalogBinary('/v1/catalog/share', data, {
      name: meta.name,
      kind: meta.kind,
      sceneName: meta.sceneName,
      tags: meta.tags,
      creditsCost: meta.creditsCost,
      description: meta.description,
      ...(meta.m4Score !== undefined ? { m4Score: meta.m4Score } : {}),
    }, token);
  }

  async function fetchCatalog(token: string | null): Promise<CatalogItem[]> {
    if (!token) {
      const result = await relayRpc('team.catalog', {}, null);
      return parseSchema(CatalogSchema, result).items;
    }
    try {
      const result = await relayRpc('team.catalog', {}, token);
      return parseSchema(CatalogSchema, result).items;
    } catch (err) {
      if (err instanceof TeamRelayError && err.status === 401) {
        clearTokenIfSame(token);
        const result = await relayRpc('team.catalog', {}, null);
        return parseSchema(CatalogSchema, result).items;
      }
      throw err;
    }
  }

  async function downloadCatalogItem(itemId: string): Promise<{ id: string; name: string }> {
    const token = requireToken();
    let items: CatalogItem[];
    try {
      items = parseSchema(CatalogSchema, await rpcWithToken('team.catalog', {}, token)).items;
    } catch (err) {
      throw err;
    }
    const item = items.find((entry) => entry.id === itemId);
    if (!item) throw new TeamRelayError('NOT_FOUND', '素材不存在或已下架。');
    if (!item.owned) throw new TeamRelayError('FORBIDDEN', '尚未购买该素材，无法下载。');
    if (item.kind !== 'model' && item.kind !== 'scene') {
      throw new TeamRelayError('RELAY_BAD_RESPONSE', '团队服务返回数据格式异常。');
    }
    const displayName = modelDisplayName(item.name);
    return withMediaWorkspace(mediaRoot, async (_dir, work) => {
      const filePath = work + '/catalog.glb';
      await relayGetToFile(
        '/v1/catalog/' + encodeURIComponent(itemId),
        token,
        filePath,
        MAX_MODEL_BYTES,
        '模型文件不能超过 300 MiB。',
        '下载的模型文件为空，无法导入素材库。',
      );
      let src: string;
      try {
        const data = await readBounded(filePath, MAX_MODEL_BYTES);
        src = (await saveModel(mediaRoot, data, new AbortController().signal)).src;
      } catch (err) {
        if (err instanceof TeamRelayError) throw err;
        throw new TeamRelayError('DOWNLOAD_FAILED', '下载的模型文件不是有效的 GLB，无法导入素材库。');
      }
      for (let attempt = 0; attempt < 8; attempt += 1) {
        let library: { revision: number; assets: ModelAsset[] };
        try {
          const listed = await models('model.list.all', {});
          library = parseSchema(ModelLibrarySchema, listed);
        } catch (err) {
          if (err instanceof TeamRelayError) throw err;
          throw new TeamRelayError('LIBRARY_FAILED', '无法读取本机 3D 模型库。');
        }
        const existing = library.assets.find((asset) => asset?.spec?.base?.src === src);
        if (existing) return { id: existing.id, name: existing.name };
        const used = new Set(library.assets.map((asset) => asset?.name));
        let name = displayName;
        let index = 2;
        while (used.has(name) && index < 1000) {
          name = suffixedName(displayName, index);
          index += 1;
        }
        const asset: ModelAsset = {
          id: randomUUID(),
          name,
          spec: { parts: [], base: { src } },
        };
        try {
          await models('model.save.one', { revision: library.revision, asset });
          return { id: asset.id, name: asset.name };
        } catch (err) {
          if (err instanceof StoreError && (err.code === 'CONFLICT' || err.code === 'DUPLICATE') && attempt < 7) continue;
          if (err instanceof StoreError) {
            throw new TeamRelayError(err.code, sanitizeRemoteMessage(err.message, '无法保存到本机 3D 模型库。'));
          }
          throw new TeamRelayError('LIBRARY_FAILED', '无法保存到本机 3D 模型库。');
        }
      }
      throw new TeamRelayError('LIBRARY_BUSY', '模型库正在更新，请稍后重试。');
    });
  }

  async function dispatch(method: string, rawParams: unknown): Promise<unknown> {
    if (typeof method !== 'string' || !method) throw new TeamRelayError('BAD_REQUEST', '缺少有效的方法名。');
    const params = rawParams === undefined ? {} : rawParams;
    if (!isRecord(params)) throw badRequest('参数必须是对象。');
    switch (method) {
      case 'team.state': {
        const token = sessionToken;
        if (!token) return guestState();
        try {
          const result = await relayRpc('team.state', {}, token);
          return parseSchema(StateSchema, result);
        } catch (err) {
          if (err instanceof TeamRelayError && err.status === 401) {
            clearTokenIfSame(token);
            return guestState();
          }
          if (err instanceof TeamRelayError && err.code === 'RELAY_BAD_RESPONSE') throw err;
          if (err instanceof TeamRelayError) throw err;
          throw mapFetchError(err);
        }
      }
      case 'team.code': {
        const email = requireEmail(params);
        const purpose = params.purpose;
        if (purpose !== 'login' && purpose !== 'password') throw badRequest('验证码用途不正确。');
        const token = purpose === 'password' ? requireToken() : null;
        let result: unknown;
        try {
          result = await relayRpc('team.code', { email, purpose }, token);
        } catch (err) {
          if (token && err instanceof TeamRelayError && err.status === 401) clearTokenIfSame(token);
          throw err;
        }
        const sent = parseSchema(z.object({ sent: z.literal(true), delivery: z.unknown().optional() }), result);
        return sent.delivery === 'local' ? { sent: true, delivery: 'local' as const } : { sent: true };
      }
      case 'team.login': {
        const email = requireEmail(params);
        const phone = requireString(params, 'phone', '手机号', 40);
        const hasCode = params.code !== undefined;
        const hasPassword = params.password !== undefined;
        if (hasCode === hasPassword) throw badRequest('请选择验证码登录或密码登录。');
        const payload: Record<string, unknown> = hasCode
          ? { email, phone, code: requireString(params, 'code', '验证码', 64) }
          : { email, phone, password: requireString(params, 'password', '密码', 256, { allowControls: true }) };
        const version = sessionVersion;
        const result = await relayRpc('team.login', payload, null);
        const login = parseSchema(LoginSchema, result);
        if (version !== sessionVersion) {
          throw new TeamRelayError('SESSION_CHANGED', '登录状态已变更，请重新登录。');
        }
        sessionToken = login.token;
        sessionVersion += 1;
        return login.state;
      }
      case 'team.logout': {
        const used = sessionToken;
        sessionToken = null;
        sessionVersion += 1;
        if (used) {
          try {
            await relayRpc('team.logout', {}, used, LOGOUT_TIMEOUT_MS);
          } catch {
            // 本机会话已清除，远端注销失败不阻塞退出。
          }
        }
        return { ok: true };
      }
      case 'team.password': {
        const code = requireString(params, 'code', '验证码', 64);
        const password = requireString(params, 'password', '密码', 256, { allowControls: true });
        const result = await authedRpc('team.password', { code, password });
        parseSchema(SimpleOkSchema, result);
        return { ok: true };
      }
      case 'team.create': {
        const name = requireString(params, 'name', '团队名称', 128);
        if (!name.trim()) throw badRequest('团队名称不能为空。');
        const result = await authedRpc('team.create', { name });
        parseSchema(SimpleOkSchema, result);
        return { ok: true };
      }
      case 'team.invite': {
        const email = requireEmail(params);
        const phone = requireString(params, 'phone', '手机号', 40);
        const result = await authedRpc('team.invite', { email, phone });
        const invite = parseSchema(InviteSchema, result);
        return { url: invite.url, code: invite.code, expiresAt: invite.expiresAt };
      }
      case 'team.join': {
        const code = requireString(params, 'code', '邀请码', 512);
        const result = await authedRpc('team.join', { code });
        parseSchema(SimpleOkSchema, result);
        return { ok: true };
      }
      case 'team.remove': {
        const phone = requireString(params, 'phone', '手机号', 40);
        const email = requireEmail(params);
        const result = await authedRpc('team.remove', { phone, email });
        parseSchema(SimpleOkSchema, result);
        return { ok: true };
      }
      case 'team.admin.set': {
        const teamId = requireString(params, 'teamId', '团队编号', 128);
        const paidUntil = params.paidUntil;
        if (paidUntil !== null && !(typeof paidUntil === 'number' && Number.isSafeInteger(paidUntil) && paidUntil >= 0)) {
          throw badRequest('到期时间格式不正确。');
        }
        const result = await authedRpc('team.admin.set', { teamId, paidUntil });
        parseSchema(SimpleOkSchema, result);
        return { ok: true };
      }
      case 'team.admin.list': {
        const result = await authedRpc('team.admin.list', {});
        const list = parseSchema(AdminTeamsSchema, result);
        return { teams: list.teams };
      }
      case 'team.catalog': {
        const items = await fetchCatalog(sessionToken);
        return { items };
      }
      case 'team.credits': {
        const result = await authedRpc('team.credits', {});
        return parseSchema(CreditsSchema, result);
      }
      case 'team.catalog.redeem': {
        const itemId = requireSafeId(params, 'itemId', '素材编号');
        const result = await authedRpc('team.catalog.redeem', { itemId });
        return parseSchema(RedeemSchema, result);
      }
      case 'team.admin.credits': {
        const email = requireEmail(params);
        const delta = params.delta;
        if (typeof delta !== 'number' || !Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1_000_000) {
          throw badRequest('积分变动额必须为 ±1,000,000 内的非零整数。');
        }
        const reason = typeof params.reason === 'string' ? params.reason.trim().slice(0, 120) : '';
        const result = await authedRpc('team.admin.credits', { email, delta, ...(reason ? { reason } : {}) });
        return parseSchema(z.object({ ok: z.literal(true), credits: z.number().int().nonnegative() }), result);
      }
      case 'team.catalog.share': {
        const name = requireTrimmedText(params, 'name', '模型名称', 120);
        const kind = requireKind(params);
        const description = requireTrimmedText(params, 'description', '模型简介', 2000);
        const sceneName = typeof params.sceneName === 'string' ? params.sceneName.trim().slice(0, 60) : '';
        const rawTags = Array.isArray(params.tags) ? params.tags : [];
        const tags = rawTags
          .filter((t): t is string => typeof t === 'string')
          .map((t) => t.trim())
          .filter((t) => t.length > 0 && t.length <= 24)
          .slice(0, 8);
        const creditsCost = Number(params.creditsCost);
        if (!Number.isInteger(creditsCost) || !CREDIT_TIER_SET.has(creditsCost)) {
          throw badRequest('请选择有效的积分扣费档位（0 / 10 / 30 / 50 / 100 / 200 积分）。');
        }
        const m4Score = typeof params.m4Score === 'number' && Number.isFinite(params.m4Score) && params.m4Score >= 1 && params.m4Score <= 10
          ? Math.round(params.m4Score * 10) / 10 : undefined;
        const src = typeof params.src === 'string' && /^[a-f0-9]{64}$/.test(params.src.trim()) ? params.src.trim() : undefined;
        const specParsed = params.spec !== undefined ? ModelSpecSchema.safeParse(params.spec) : undefined;
        if (!src && (!specParsed || !specParsed.success)) {
          throw badRequest('请提供有效的 GLB 编号或模型几何数据。');
        }
        const token = requireToken();
        try {
          return await shareCatalogModel({
            src,
            spec: specParsed?.success ? specParsed.data : undefined,
            name,
            kind,
            sceneName,
            tags,
            creditsCost,
            description,
            m4Score,
          }, token);
        } catch (err) {
          if (err instanceof TeamRelayError && err.status === 401) clearTokenIfSame(token);
          throw err;
        }
      }
      case 'team.admin.grant': {
        const email = requireEmail(params);
        const itemId = requireSafeId(params, 'itemId', '素材编号');
        const enabled = params.enabled;
        if (typeof enabled !== 'boolean') throw badRequest('开通状态必须是布尔值。');
        const result = await authedRpc('team.admin.grant', { email, itemId, enabled });
        parseSchema(SimpleOkSchema, result);
        return { ok: true };
      }
      case 'team.admin.edit': {
        const itemId = requireSafeId(params, 'itemId', '素材编号');
        const name = requireTrimmedText(params, 'name', '素材名称', 120);
        const kind = requireKind(params);
        const priceCents = requirePriceCents(params);
        const description = requireTrimmedText(params, 'description', '素材描述', 2000);
        const result = await authedRpc('team.admin.edit', { itemId, name, kind, priceCents, description });
        parseSchema(SimpleOkSchema, result);
        return { ok: true };
      }
      case 'team.admin.listing': {
        const itemId = requireSafeId(params, 'itemId', '素材编号');
        const listed = params.listed;
        if (typeof listed !== 'boolean') throw badRequest('上架状态必须是布尔值。');
        const result = await authedRpc('team.admin.listing', { itemId, listed });
        parseSchema(SimpleOkSchema, result);
        return { ok: true };
      }
      case 'team.admin.publish': {
        const src = requireModelSrc(params);
        const name = requireTrimmedText(params, 'name', '素材名称', 120);
        const kind = requireKind(params);
        const priceCents = requirePriceCents(params);
        const description = requireTrimmedText(params, 'description', '素材描述', 2000);
        const token = requireToken();
        try {
          const state = parseSchema(StateSchema, await rpcWithToken('team.state', {}, token));
          if (!state.user?.isAdmin) throw new TeamRelayError('FORBIDDEN', '仅管理员可以发布付费素材。', 403);
          return await publishCatalogItem({ src, name, kind, priceCents, description }, token);
        } catch (err) {
          if (err instanceof TeamRelayError) {
            if (err.status === 401) clearTokenIfSame(token);
            const message = token && err.message.includes(token) ? err.message.split(token).join('***') : err.message;
            if (message !== err.message) throw new TeamRelayError(err.code, message, err.status);
          }
          throw err;
        }
      }
      case 'team.projects': {
        const projects = await store.list();
        return { projects };
      }
      case 'team.share': {
        const projectId = requireString(params, 'projectId', '工程编号', 64);
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectId)) {
          throw badRequest('工程编号格式不正确。');
        }
        const token = requireToken();
        try {
          return await shareProject(projectId, token);
        } catch (err) {
          if (err instanceof TeamRelayError && err.status === 401) clearTokenIfSame(token);
          throw err;
        }
      }
      case 'team.import': {
        const shareId = requireSafeId(params, 'shareId', '分享编号');
        const token = requireToken();
        try {
          return await fetchShare(shareId, token);
        } catch (err) {
          if (err instanceof TeamRelayError && err.status === 401) clearTokenIfSame(token);
          throw err;
        }
      }
      case 'team.download': {
        const itemId = requireSafeId(params, 'itemId', '素材编号');
        const token = requireToken();
        try {
          return await downloadCatalogItem(itemId);
        } catch (err) {
          if (err instanceof TeamRelayError && err.status === 401) clearTokenIfSame(token);
          throw err;
        }
      }
      default: {
        const label = /^[A-Za-z0-9_.-]{1,80}$/.test(method) ? method : '';
        throw new TeamRelayError('METHOD_NOT_FOUND', label ? `不支持的方法：${label}` : '不支持的方法。');
      }
    }
  }

  return { dispatch };
}
