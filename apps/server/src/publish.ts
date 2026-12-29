import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';

export type Platform = 'youtube' | 'xhs' | 'douyin' | 'tiktok' | 'bilibili' | 'twitter';
export type PublishAccount = { platform: Platform; accountId: string; name: string; privacyLevels?: string[] };
export type PublishConfig = { configured: boolean; source: 'env' | 'file' | 'none'; accounts: PublishAccount[]; warning?: string };
export type PublishRowStatus = 'submitted' | 'pending' | 'action' | 'success' | 'failed' | 'unknown';
export type PublishRow = { platform: Platform; accountId: string; status: PublishRowStatus; message: string; url?: string };
export type PublishReceipt = { flowId?: string; results: PublishRow[] };

const AITO_BASE = 'https://aitoearn.cn';
const XHS_BASE = 'http://127.0.0.1:18060';
const XHS_ACCOUNT_ID = 'local';
const XHS_SERVICE_UNIT = 'vmaker-v5-xiaohongshu.service';
const XHS_SYSTEMCTL = '/usr/bin/systemctl';
const MAX_XHS_STATUS_BYTES = 64 * 1024;
const MAX_XHS_ERROR_BYTES = 16 * 1024;
const MAX_XHS_LOGIN_BYTES = 2 * 1024 * 1024;
const MAX_XHS_IMAGE_CHARS = 1_500_000;
const MAX_XHS_IMAGE_BYTES = 1024 * 1024;
const FILE_NAME = 'publish-settings.json';
const MAX_FILE_BYTES = 64 * 1024;
const MAX_KEY_LENGTH = 2048;
const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
const XHS_NETWORK_RESTRICTED_DETAIL = 'XHS_NETWORK_RESTRICTED_300012';
const XHS_NETWORK_RESTRICTED_MESSAGE = '当前网络受到小红书限制（300012）。请按平台提示更换可靠网络后重试。';
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXPORT_URL_RE = /^\/exports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.mp4$/;
const PLATFORMS: Platform[] = ['youtube', 'xhs', 'douyin', 'tiktok', 'bilibili', 'twitter'];
const AITO_PLATFORMS = new Set<string>(['youtube', 'douyin', 'tiktok', 'bilibili', 'twitter']);
const CORRUPT = '发布设置文件已损坏，未覆盖原文件，请修复或移除后重试';
const AUTH_SESSION_RE = /^[A-Za-z0-9._~-]{1,128}$/;
const AUTH_URL_MAX_CHARS = 4096;
const AUTH_INSTRUCTION_MAX_CHARS = 500;
const AUTH_SESSION_LIMIT = 64;
const AUTH_MAX_TTL_MS = 24 * 60 * 60 * 1000;

export class PublishError extends Error {
  readonly code: string;
  readonly ambiguous: boolean;
  constructor(code: string, message: string, ambiguous = false) {
    super(message);
    this.name = 'PublishError';
    this.code = code;
    this.ambiguous = ambiguous;
  }
}

type FetchLike = typeof fetch;
type JsonRecord = Record<string, unknown>;

export interface PublishTimeouts {
  api: number;
  upload: number;
  xhs: number;
  xhsStatus: number;
  xhsLogin: number;
}

export interface PublishOptions {
  exportsDir: string;
  mediaRoot?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  aitoBaseUrl?: string;
  xhsBaseUrl?: string;
  env?: Record<string, string | undefined>;
  timeouts?: Partial<PublishTimeouts>;
  xhsServiceStart?: () => Promise<void>;
  xhsStartAttempts?: number;
  xhsStartDelayMs?: number;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseGoDurationSeconds(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  let total = 0;
  let consumed = 0;
  let matched = false;
  const token = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let m: RegExpExecArray | null;
  while ((m = token.exec(value)) !== null) {
    if (m.index !== consumed) return undefined;
    consumed = token.lastIndex;
    matched = true;
    const amount = Number(m[1]);
    const unit = m[2];
    if (!Number.isFinite(amount)) return undefined;
    if (unit === 'h') total += amount * 3600;
    else if (unit === 'm') total += amount * 60;
    else if (unit === 's') total += amount;
    else total += amount / 1000;
  }
  if (!matched || consumed !== value.length || total <= 0) return undefined;
  return Math.max(1, Math.ceil(total));
}

function isValidQrImage(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_XHS_IMAGE_CHARS) return false;
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return false;
  const mime = match[1];
  const base64 = match[2];
  if (base64.length % 4 !== 0) return false;
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_XHS_IMAGE_BYTES) return false;
  if (mime === 'png') return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  if (mime === 'jpeg' || mime === 'jpg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP';
}

function validAuthSessionId(value: unknown): value is string {
  return typeof value === 'string' && AUTH_SESSION_RE.test(value);
}

function safeAuthUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || CONTROL_RE.test(raw)) return undefined;
  if (raw.startsWith('data:')) return isValidQrImage(raw) ? raw : undefined;
  if (raw.length > AUTH_URL_MAX_CHARS || !raw.startsWith('https://')) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return undefined;
  if (/\.(?:png|jpe?g|webp|gif|svg)$/i.test(parsed.pathname)) return undefined;
  const href = parsed.href;
  if (href.length > AUTH_URL_MAX_CHARS || CONTROL_RE.test(href)) return undefined;
  return href;
}

function safeAuthInstruction(data: JsonRecord): string | undefined {
  const raw = data.authInstructions;
  if (!isRecord(raw)) return undefined;
  const text = raw['zh-CN'];
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > AUTH_INSTRUCTION_MAX_CHARS || CONTROL_RE.test(trimmed)) return undefined;
  return trimmed;
}

function startXhsUserService(): Promise<void> {
  return new Promise((resolve, reject) => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
    execFile(
      XHS_SYSTEMCTL,
      ['--user', 'start', XHS_SERVICE_UNIT],
      { timeout: 15_000, killSignal: 'SIGKILL', windowsHide: true, env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir } },
      (err) => {
        if (err) reject(new Error('启动本机小红书服务失败'));
        else resolve();
      },
    );
  });
}

function isConnRefusedError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== 'object' || depth > 4) return false;
  const e = err as { code?: unknown; cause?: unknown; errors?: unknown };
  if (e.code === 'ECONNREFUSED') return true;
  if (isConnRefusedError(e.cause, depth + 1)) return true;
  return Array.isArray(e.errors) && e.errors.some(item => isConnRefusedError(item, depth + 1));
}

function scrub(text: string, secrets: string[], extraPaths: string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) out = out.split(secret).join('***');
  }
  for (const p of extraPaths) {
    if (p && p.length > 0) out = out.split(p).join('***');
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***');
  out = out.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '***');
  out = out.replace(/((?:api[_-]?key|token|secret|authorization|password|credential|signature)\s*[:=]\s*)[^\s,;'"&]+/gi, '$1***');
  out = out.replace(/[?&](?:X-Amz-Signature|signature|sig|token)=[^\s&#]+/gi, '?signature=***');
  if (out.length > 300) out = out.slice(0, 300) + '…';
  return out;
}

function validKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_KEY_LENGTH
    && value === value.trim() && !CONTROL_RE.test(value) && !/\s/.test(value);
}

function parseStored(raw: string): string {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(CORRUPT);
  }
  if (!isRecord(data) || Object.keys(data).some(k => k !== 'apiKey') || !validKey(data.apiKey)) {
    throw new Error(CORRUPT);
  }
  return data.apiKey;
}

function validateOption(platform: Platform, option: unknown): JsonRecord {
  if (!isRecord(option)) throw new PublishError('BAD_REQUEST', '发布选项必须是对象');
  const checkKeys = (allowed: string[]) => {
    for (const key of Object.keys(option)) {
      if (!allowed.includes(key)) throw new PublishError('BAD_REQUEST', `${platform} 发布选项包含不支持的字段：${key}`);
    }
  };
  const isInt = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  const isBool = (v: unknown) => typeof v === 'boolean';
  const isStr = (v: unknown, min = 0, max = 4096) => typeof v === 'string' && v.length >= min && v.length <= max;
  if (platform === 'xhs') {
    checkKeys(['is_ai_generated', 'visibility']);
    if (option.is_ai_generated !== undefined && !isBool(option.is_ai_generated)) throw new PublishError('BAD_REQUEST', 'xhs 选项 is_ai_generated 必须是布尔值');
    if (option.visibility !== undefined && !['公开可见', '仅自己可见', '仅互关好友可见'].includes(option.visibility as string)) {
      throw new PublishError('BAD_REQUEST', 'xhs 选项 visibility 无效');
    }
    return option;
  }
  if (platform === 'bilibili') {
    checkKeys(['tid', 'no_reprint', 'topic_id', 'mission_id', 'copyright', 'source']);
    if (!isInt(option.tid, 1)) throw new PublishError('BAD_REQUEST', 'B站发布需要有效的 tid 分区 ID');
    if (option.copyright !== undefined && option.copyright !== 1) throw new PublishError('BAD_REQUEST', 'B站发布仅支持 copyright 1（原创）');
    if (option.no_reprint !== undefined && option.no_reprint !== 0 && option.no_reprint !== 1) throw new PublishError('BAD_REQUEST', 'B站 no_reprint 无效');
    if (option.topic_id !== undefined && !isInt(option.topic_id, 1)) throw new PublishError('BAD_REQUEST', 'B站 topic_id 无效');
    if (option.mission_id !== undefined && !isInt(option.mission_id, 1)) throw new PublishError('BAD_REQUEST', 'B站 mission_id 无效');
    if (option.source !== undefined && !isStr(option.source, 0, 500)) throw new PublishError('BAD_REQUEST', 'B站 source 无效');
    return option;
  }
  if (platform === 'youtube') {
    checkKeys(['privacyStatus', 'categoryId', 'publishAt', 'license', 'embeddable', 'notifySubscribers', 'selfDeclaredMadeForKids', 'madeForKids', 'containsSyntheticMedia']);
    if (option.privacyStatus !== undefined && !['public', 'unlisted', 'private'].includes(option.privacyStatus as string)) throw new PublishError('BAD_REQUEST', 'YouTube privacyStatus 无效');
    if (option.categoryId !== undefined && !isStr(option.categoryId, 0, 64)) throw new PublishError('BAD_REQUEST', 'YouTube categoryId 无效');
    if (option.publishAt !== undefined && !isStr(option.publishAt, 1, 64)) throw new PublishError('BAD_REQUEST', 'YouTube publishAt 无效');
    if (option.license !== undefined && !['creativeCommon', 'youtube'].includes(option.license as string)) throw new PublishError('BAD_REQUEST', 'YouTube license 无效');
    for (const key of ['embeddable', 'notifySubscribers', 'selfDeclaredMadeForKids', 'madeForKids', 'containsSyntheticMedia']) {
      if (option[key] !== undefined && !isBool(option[key])) throw new PublishError('BAD_REQUEST', `YouTube ${key} 必须是布尔值`);
    }
    return option;
  }
  if (platform === 'tiktok') {
    checkKeys(['privacy_level', 'disable_duet', 'disable_stitch', 'disable_comment', 'brand_organic_toggle', 'brand_content_toggle', 'auto_add_music', 'photo_cover_index', 'source', 'is_aigc']);
    if (option.privacy_level === undefined) throw new PublishError('BAD_REQUEST', 'TikTok 发布必须明确选择 privacy_level');
    if (!['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY', 'FOLLOWER_OF_CREATOR'].includes(option.privacy_level as string)) {
      throw new PublishError('BAD_REQUEST', 'TikTok privacy_level 无效');
    }
    for (const key of ['disable_duet', 'disable_stitch', 'disable_comment', 'brand_organic_toggle', 'brand_content_toggle', 'auto_add_music', 'is_aigc']) {
      if (option[key] !== undefined && !isBool(option[key])) throw new PublishError('BAD_REQUEST', `TikTok ${key} 必须是布尔值`);
    }
    if (option.photo_cover_index !== undefined && !isInt(option.photo_cover_index, 0)) throw new PublishError('BAD_REQUEST', 'TikTok photo_cover_index 无效');
    if (option.source !== undefined && !['FILE_UPLOAD', 'PULL_FROM_URL'].includes(option.source as string)) throw new PublishError('BAD_REQUEST', 'TikTok source 无效');
    return option;
  }
  if (platform === 'douyin') {
    checkKeys(['short_title', 'cover_tsp', 'download_type', 'private_status']);
    if (option.short_title !== undefined && !isStr(option.short_title, 0, 12)) throw new PublishError('BAD_REQUEST', '抖音 short_title 最多 12 个字符');
    if (option.cover_tsp !== undefined && !isInt(option.cover_tsp, 0)) throw new PublishError('BAD_REQUEST', '抖音 cover_tsp 无效');
    if (option.download_type !== undefined && option.download_type !== 1 && option.download_type !== 2) throw new PublishError('BAD_REQUEST', '抖音 download_type 无效');
    if (option.private_status !== undefined && ![0, 1, 2].includes(option.private_status as number)) throw new PublishError('BAD_REQUEST', '抖音 private_status 无效');
    return option;
  }
  // twitter
  checkKeys(['reply_to_tweet_id', 'reply_settings', 'poll', 'quote_tweet_id', 'made_with_ai', 'paid_partnership', 'alt_text']);
  if (option.reply_to_tweet_id !== undefined && !isStr(option.reply_to_tweet_id, 1, 128)) throw new PublishError('BAD_REQUEST', 'Twitter reply_to_tweet_id 无效');
  if (option.reply_settings !== undefined && !['following', 'mentionedUsers', 'subscribers', 'verified'].includes(option.reply_settings as string)) throw new PublishError('BAD_REQUEST', 'Twitter reply_settings 无效');
  if (option.quote_tweet_id !== undefined && !isStr(option.quote_tweet_id, 1, 128)) throw new PublishError('BAD_REQUEST', 'Twitter quote_tweet_id 无效');
  if (option.made_with_ai !== undefined && !isBool(option.made_with_ai)) throw new PublishError('BAD_REQUEST', 'Twitter made_with_ai 必须是布尔值');
  if (option.paid_partnership !== undefined && !isBool(option.paid_partnership)) throw new PublishError('BAD_REQUEST', 'Twitter paid_partnership 必须是布尔值');
  if (option.alt_text !== undefined && !isStr(option.alt_text, 0, 1000)) throw new PublishError('BAD_REQUEST', 'Twitter alt_text 过长');
  if (option.poll !== undefined) {
    if (!isRecord(option.poll)) throw new PublishError('BAD_REQUEST', 'Twitter poll 无效');
    const poll = option.poll;
    for (const key of Object.keys(poll)) {
      if (key !== 'options' && key !== 'duration_minutes') throw new PublishError('BAD_REQUEST', 'Twitter poll 包含不支持的字段');
    }
    if (!Array.isArray(poll.options) || poll.options.length < 2 || poll.options.length > 4
      || poll.options.some((v: unknown) => !isStr(v, 1, 25))) throw new PublishError('BAD_REQUEST', 'Twitter poll options 需要 2 至 4 项，每项 1 至 25 个字符');
    if (!isInt(poll.duration_minutes, 5, 10080)) throw new PublishError('BAD_REQUEST', 'Twitter poll duration_minutes 无效');
  }
  return option;
}

interface SendPlanTarget {
  platform: Platform;
  accountId: string;
  option?: JsonRecord;
}

function statusFromAito(status: unknown): PublishRowStatus {
  if (status === 1) return 'success';
  if (status === -1 || status === 5 || status === 9) return 'failed';
  if (status === 8) return 'action';
  if (status === 0 || status === 2 || status === 3 || status === 4 || status === 6 || status === 7) return 'pending';
  return 'unknown';
}

export function createPublish(options: PublishOptions) {
  const exportsDir = options.exportsDir;
  const mediaRoot = options.mediaRoot ?? path.dirname(exportsDir);
  const fetchImpl: FetchLike = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const now = options.now ?? (() => Date.now());
  const aitoBase = (options.aitoBaseUrl ?? AITO_BASE).replace(/\/+$/, '');
  const xhsBase = (options.xhsBaseUrl ?? XHS_BASE).replace(/\/+$/, '');
  const env = options.env ?? process.env;
  const timeouts: PublishTimeouts = {
    api: options.timeouts?.api ?? 20_000,
    upload: options.timeouts?.upload ?? 180_000,
    xhs: options.timeouts?.xhs ?? 180_000,
    xhsStatus: options.timeouts?.xhsStatus ?? 10_000,
    xhsLogin: options.timeouts?.xhsLogin ?? 30_000,
  };
  const xhsStartAttempts = options.xhsStartAttempts ?? 10;
  const xhsStartDelayMs = options.xhsStartDelayMs ?? 500;
  const usedRequestIds = new Set<string>();
  let sending = false;
  let activeSecrets: string[] = [];
  let xhsLoginInFlight: Promise<Record<string, unknown>> | null = null;
  interface AuthSession { platform: string; keyDigest: string; expiresAtMs: number }
  const authSessions = new Map<string, AuthSession>();

  interface KeyInfo { key: string; source: 'env' | 'file' | 'none' }

  async function readStoredKey(): Promise<string | undefined> {
    const file = path.join(mediaRoot, FILE_NAME);
    let info;
    try {
      info = await lstat(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error('读取发布设置失败');
    }
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_FILE_BYTES) throw new Error(CORRUPT);
    const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await fh.stat();
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error(CORRUPT);
      const raw = await fh.readFile('utf8');
      return parseStored(raw);
    } finally {
      await fh.close();
    }
  }

  async function resolveKey(): Promise<KeyInfo> {
    const envKey = env.AITOEARN_API_KEY;
    if (typeof envKey === 'string' && envKey.trim().length > 0) {
      const key = envKey.trim();
      if (!validKey(key)) throw new PublishError('BAD_REQUEST', '服务端 AITOEARN_API_KEY 格式无效');
      return { key, source: 'env' };
    }
    try {
      const fileKey = await readStoredKey();
      if (fileKey) return { key: fileKey, source: 'file' };
    } catch (err) {
      throw new PublishError('BAD_REQUEST', err instanceof Error ? err.message : '读取发布设置失败');
    }
    return { key: '', source: 'none' };
  }

  async function writeStoredKey(apiKey: string): Promise<void> {
    await mkdir(mediaRoot, { recursive: true });
    const file = path.join(mediaRoot, FILE_NAME);
    if (apiKey === '') {
      try {
        await unlink(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('清除发布设置失败');
      }
      return;
    }
    const tmp = path.join(mediaRoot, `.publish-settings-${randomUUID()}.tmp`);
    let fh;
    try {
      fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      await fh.writeFile(JSON.stringify({ apiKey }), 'utf8');
      await fh.chmod(0o600);
      await fh.sync();
    } catch (err) {
      throw err;
    } finally {
      if (fh) await fh.close();
    }
    try {
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  function errorText(err: unknown, secretsList: string[], fallback: string): string {
    if (err instanceof PublishError) return scrub(err.message, [...secretsList, ...activeSecrets], [exportsDir, mediaRoot]);
    return fallback;
  }

  async function rawFetch(url: string, init: RequestInit, timeoutMs: number, label: string, stage: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
    } catch (err) {
      if (controller.signal.aborted) throw new PublishError('TIMEOUT', `${label}请求超时`, true);
      if (err instanceof PublishError) throw err;
      throw new PublishError('UPSTREAM', `${label}${stage}失败`, true);
    } finally {
      clearTimeout(timer);
    }
  }

  async function aitoRequest(
    key: string,
    method: string,
    pathname: string,
    body: JsonRecord | undefined,
    timeoutMs = timeouts.api,
  ): Promise<unknown> {
    const headers: Record<string, string> = { 'X-Api-Key': key, Accept: 'application/json' };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await rawFetch(`${aitoBase}${pathname}`, init, timeoutMs, 'AiToEarn ', '请求');
    if (!res.ok) {
      if (res.body) { try { await res.body.cancel(); } catch { /* ignore */ } }
      throw new PublishError('UPSTREAM', `AiToEarn 请求失败（HTTP ${res.status}）`, res.status >= 500);
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw new PublishError('UPSTREAM', 'AiToEarn 响应读取失败', true);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new PublishError('UPSTREAM', 'AiToEarn 返回数据格式无效', true);
    }
    if (!isRecord(payload) || typeof payload.code !== 'number') throw new PublishError('UPSTREAM', 'AiToEarn 返回数据格式无效', true);
    if (payload.code !== 0) {
      const message = typeof payload.message === 'string' && payload.message.trim() ? scrub(payload.message, [key, ...activeSecrets], [exportsDir, mediaRoot]) : `AiToEarn 业务错误（${payload.code}）`;
      throw new PublishError('UPSTREAM', message);
    }
    return payload.data;
  }

  async function listAccounts(key: string): Promise<PublishAccount[]> {
    const data = await aitoRequest(key, 'GET', '/api/v2/channels/accounts', undefined);
    if (!isRecord(data) || !Array.isArray(data.list)) throw new PublishError('UPSTREAM', 'AiToEarn 账号列表格式无效');
    const out: PublishAccount[] = [];
    const seen = new Set<string>();
    for (const item of data.list) {
      if (!isRecord(item)) continue;
      const platform = item.type;
      const accountId = item.id;
      if (typeof platform !== 'string' || !AITO_PLATFORMS.has(platform) || typeof accountId !== 'string' || !accountId) continue;
      if (item.status !== 1) continue;
      if (seen.has(accountId)) continue;
      seen.add(accountId);
      const rawName = [item.nickname, item.account, item.uid].find(v => typeof v === 'string' && v.trim().length > 0) as string | undefined;
      out.push({ platform: platform as Platform, accountId, name: rawName?.trim() || accountId });
    }
    return out;
  }

  async function readXhsBody(res: Response, maxBytes: number, timeoutMs: number, code: string, message: string): Promise<string> {
    const lengthHeader = res.headers.get('content-length');
    if (lengthHeader) {
      const declared = Number(lengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        if (res.body) { try { await res.body.cancel(); } catch { /* ignore */ } }
        throw new PublishError(code, message, true);
      }
    }
    if (!res.body) return '';
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void reader.cancel().catch(() => {});
    }, timeoutMs);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
            throw new PublishError(code, message, true);
          }
          chunks.push(value);
        }
      }
    } catch (err) {
      if (err instanceof PublishError) throw err;
      if (timedOut) throw new PublishError('TIMEOUT', '本机小红书服务响应超时，请稍后重试', true);
      throw new PublishError(code, message, true);
    } finally {
      clearTimeout(timer);
    }
    if (timedOut) throw new PublishError('TIMEOUT', '本机小红书服务响应超时，请稍后重试', true);
    if (total > maxBytes) throw new PublishError(code, message, true);
    return Buffer.concat(chunks).toString('utf8');
  }

  async function xhsLoginStatus(timeoutMs = timeouts.api): Promise<{ loggedIn: boolean; name?: string }> {
    let res: Response;
    try {
      res = await rawFetch(`${xhsBase}/api/v1/login/status`, { method: 'GET', headers: { Accept: 'application/json' } }, timeoutMs, '本机小红书服务', '连接');
    } catch (err) {
      if (err instanceof PublishError && err.code === 'TIMEOUT') throw new PublishError('TIMEOUT', '连接本机小红书服务超时，请稍后重试', true);
      throw new PublishError('XHS_UNREACHABLE', '未检测到本机小红书服务（xiaohongshu-mcp），请在 vmaker 设置中登录小红书或稍后重试');
    }
    if (!res.ok) {
      if (res.body) { try { await res.body.cancel(); } catch { /* ignore */ } }
      throw new PublishError('XHS_CHECK_FAILED', `本机小红书服务登录状态检查失败（HTTP ${res.status}），请稍后重试`, true);
    }
    const failParse = '本机小红书服务登录状态检查失败（返回数据无法解析），请稍后重试';
    const text = await readXhsBody(res, MAX_XHS_STATUS_BYTES, timeoutMs, 'XHS_CHECK_FAILED', failParse);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new PublishError('XHS_CHECK_FAILED', failParse, true);
    }
    if (!isRecord(payload)) {
      throw new PublishError('XHS_CHECK_FAILED', '本机小红书服务登录状态检查失败（返回格式无效），请稍后重试', true);
    }
    if (payload.success !== true) {
      throw new PublishError('XHS_CHECK_FAILED', '本机小红书服务登录状态检查失败，请稍后重试');
    }
    const data = isRecord(payload.data) ? payload.data : {};
    if (typeof data.is_logged_in !== 'boolean') {
      throw new PublishError('XHS_CHECK_FAILED', '本机小红书服务登录状态检查失败（缺少登录状态字段），请确认服务版本后重试', true);
    }
    const loggedIn = data.is_logged_in;
    const rawName = typeof data.username === 'string' && data.username.trim() ? data.username.trim() : undefined;
    return { loggedIn, name: rawName };
  }

  function xhsStartAllowed(): boolean {
    if (xhsBase !== XHS_BASE) return false;
    if (options.xhsServiceStart) return true;
    return options.fetchImpl === undefined;
  }

  async function xhsHealthState(timeoutMs: number): Promise<'ready' | 'refused' | 'timeout' | 'unreachable'> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${xhsBase}/health`, { method: 'GET', headers: { Accept: 'application/json' }, redirect: 'error', signal: controller.signal });
      if (res.body) { try { await res.body.cancel(); } catch { /* ignore */ } }
      return res.status === 200 ? 'ready' : 'unreachable';
    } catch (err) {
      if (controller.signal.aborted) return 'timeout';
      return isConnRefusedError(err) ? 'refused' : 'unreachable';
    } finally {
      clearTimeout(timer);
    }
  }

  async function startXhsIfNeeded(): Promise<void> {
    if (!xhsStartAllowed()) {
      throw new PublishError('XHS_UNREACHABLE', '未检测到本机小红书服务（xiaohongshu-mcp），请在 vmaker 设置中登录小红书或稍后重试');
    }
    const starter = options.xhsServiceStart ?? startXhsUserService;
    try {
      await starter();
    } catch {
      throw new PublishError('XHS_START_FAILED', '启动本机小红书服务失败，请稍后重试', true);
    }
    const attempts = Math.max(1, Math.min(60, Math.trunc(xhsStartAttempts)));
    const delayMs = Math.max(0, Math.min(5_000, Math.trunc(xhsStartDelayMs)));
    for (let i = 0; i < attempts; i++) {
      if (await xhsHealthState(Math.min(timeouts.xhsStatus, 3_000)) === 'ready') return;
      if (i < attempts - 1 && delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    throw new PublishError('XHS_START_FAILED', '本机小红书服务启动超时，请稍后重试', true);
  }

  async function xhsLogin(params: JsonRecord): Promise<Record<string, unknown>> {
    assertEmptyParams(params);
    if (xhsLoginInFlight) return await xhsLoginInFlight;
    const task = performXhsLogin();
    xhsLoginInFlight = task;
    try {
      return await task;
    } finally {
      if (xhsLoginInFlight === task) xhsLoginInFlight = null;
    }
  }

  async function performXhsLogin(): Promise<Record<string, unknown>> {
    const health = await xhsHealthState(Math.min(timeouts.xhsStatus, 3_000));
    if (health === 'timeout') throw new PublishError('TIMEOUT', '连接本机小红书服务超时，请稍后重试', true);
    if (health === 'unreachable') {
      throw new PublishError('XHS_UNREACHABLE', '未检测到本机小红书服务（xiaohongshu-mcp），请在 vmaker 设置中登录小红书或稍后重试');
    }
    if (health === 'refused') await startXhsIfNeeded();
    const res = await fetchXhsQrcode();
    return await parseXhsQrcode(res);
  }

  async function fetchXhsQrcode(): Promise<Response> {
    try {
      return await rawFetch(`${xhsBase}/api/v1/login/qrcode`, { method: 'GET', headers: { Accept: 'application/json' } }, timeouts.xhsLogin, '本机小红书服务', '获取登录二维码');
    } catch (err) {
      if (err instanceof PublishError && err.code === 'TIMEOUT') throw new PublishError('TIMEOUT', '获取小红书登录二维码超时，请稍后重试', true);
      throw new PublishError('XHS_LOGIN_FAILED', '获取小红书登录二维码失败，请稍后重试', true);
    }
  }

  async function parseXhsQrcode(res: Response): Promise<Record<string, unknown>> {
    if (!res.ok) {
      let text = '';
      try {
        text = await readXhsBody(res, MAX_XHS_ERROR_BYTES, Math.min(timeouts.xhsLogin, 5_000), 'XHS_LOGIN_FAILED', '读取失败');
      } catch {
        text = '';
      }
      if (text) {
        try {
          const body: unknown = JSON.parse(text);
          if (isRecord(body) && body.details === XHS_NETWORK_RESTRICTED_DETAIL) {
            throw new PublishError('XHS_NETWORK_RESTRICTED', XHS_NETWORK_RESTRICTED_MESSAGE, true);
          }
        } catch (err) {
          if (err instanceof PublishError) throw err;
        }
      }
      throw new PublishError('XHS_LOGIN_FAILED', `获取小红书登录二维码失败（HTTP ${res.status}），请稍后重试`, true);
    }
    const failParse = '获取小红书登录二维码失败（返回数据无法解析），请稍后重试';
    const text = await readXhsBody(res, MAX_XHS_LOGIN_BYTES, timeouts.xhsLogin, 'XHS_LOGIN_FAILED', failParse);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new PublishError('XHS_LOGIN_FAILED', failParse, true);
    }
    if (!isRecord(payload) || payload.success !== true) {
      throw new PublishError('XHS_LOGIN_FAILED', '获取小红书登录二维码失败，请稍后重试', true);
    }
    const data = payload.data;
    if (!isRecord(data) || typeof data.is_logged_in !== 'boolean') {
      throw new PublishError('XHS_LOGIN_FAILED', '获取小红书登录二维码失败（返回格式无效），请稍后重试', true);
    }
    if (data.is_logged_in) {
      const rawName = typeof data.username === 'string' && data.username.trim() ? data.username.trim() : undefined;
      return { status: 'connected', ...(rawName ? { name: rawName } : {}) };
    }
    const expiresIn = parseGoDurationSeconds(data.timeout);
    if (expiresIn === undefined) {
      throw new PublishError('XHS_LOGIN_FAILED', '获取小红书登录二维码失败（二维码有效期无效），请稍后重试', true);
    }
    if (!isValidQrImage(data.img)) {
      throw new PublishError('XHS_LOGIN_FAILED', '小红书登录二维码图片无效，请稍后重试', true);
    }
    return { status: 'waiting', image: data.img, expiresIn };
  }

  function assertEmptyParams(params: JsonRecord): void {
    if (!isRecord(params) || Object.keys(params).length > 0) {
      throw new PublishError('BAD_REQUEST', '该操作不接受参数');
    }
  }

  async function xhsStatus(params: JsonRecord): Promise<Record<string, unknown>> {
    assertEmptyParams(params);
    try {
      const status = await xhsLoginStatus(timeouts.xhsStatus);
      if (status.loggedIn) return { status: 'connected', ...(status.name ? { name: status.name } : {}) };
      return { status: 'offline' };
    } catch (err) {
      if (err instanceof PublishError && (err.code === 'XHS_UNREACHABLE' || err.code === 'TIMEOUT')) {
        return { status: 'offline' };
      }
      throw err;
    }
  }

  function keyDigest(key: string): string {
    return createHash('sha256').update(key).digest('hex');
  }

  function pruneAuthSessions(): void {
    const at = now();
    for (const [id, session] of authSessions) {
      if (session.expiresAtMs <= at) authSessions.delete(id);
    }
  }

  function authUpstreamError(err: unknown, label: string): PublishError {
    if (err instanceof PublishError && err.code === 'TIMEOUT') {
      return new PublishError('TIMEOUT', `${label}超时，请稍后重试`, true);
    }
    return new PublishError('UPSTREAM', `${label}失败，请稍后重试`, err instanceof PublishError && err.ambiguous);
  }

  async function authStart(params: JsonRecord): Promise<Record<string, unknown>> {
    for (const key of Object.keys(params)) {
      if (key !== 'platform') throw new PublishError('BAD_REQUEST', '授权请求包含不支持的字段');
    }
    const platform = params.platform;
    if (typeof platform !== 'string' || !AITO_PLATFORMS.has(platform)) {
      throw new PublishError('BAD_REQUEST', '不支持的平台授权类型');
    }
    const info = await resolveKey();
    if (!info.key) throw new PublishError('NOT_CONFIGURED', '尚未配置 AiToEarn API Key');
    let data: unknown;
    try {
      data = await aitoRequest(info.key, 'GET', `/api/v2/channels/accounts/auth/${platform}`, undefined);
    } catch (err) {
      throw authUpstreamError(err, 'AiToEarn 平台授权请求');
    }
    if (!isRecord(data)) throw new PublishError('UPSTREAM', 'AiToEarn 平台授权返回数据格式无效', true);
    const url = safeAuthUrl(data.url);
    if (!url) throw new PublishError('UPSTREAM', 'AiToEarn 平台授权返回的授权地址无效', true);
    const sessionId = data.sessionId;
    if (!validAuthSessionId(sessionId)) throw new PublishError('UPSTREAM', 'AiToEarn 平台授权返回的会话标识无效', true);
    const at = now();
    const rawExpires = data.expiresAt;
    const expiresMs = typeof rawExpires === 'string' && rawExpires.length <= 64 && !CONTROL_RE.test(rawExpires) ? Date.parse(rawExpires) : NaN;
    if (!Number.isFinite(expiresMs) || expiresMs <= at || expiresMs > at + AUTH_MAX_TTL_MS) {
      throw new PublishError('UPSTREAM', 'AiToEarn 平台授权有效期无效', true);
    }
    const instruction = safeAuthInstruction(data);
    pruneAuthSessions();
    if (authSessions.size >= AUTH_SESSION_LIMIT) {
      const oldest = authSessions.keys().next().value;
      if (oldest !== undefined) authSessions.delete(oldest);
    }
    authSessions.set(`${platform}\u0000${sessionId}`, {
      platform,
      keyDigest: keyDigest(info.key),
      expiresAtMs: expiresMs,
    });
    return {
      url,
      sessionId,
      expiresAt: new Date(expiresMs).toISOString(),
      ...(instruction ? { instruction } : {}),
    };
  }

  async function authStatus(params: JsonRecord): Promise<Record<string, unknown>> {
    for (const key of Object.keys(params)) {
      if (key !== 'platform' && key !== 'sessionId') throw new PublishError('BAD_REQUEST', '授权状态查询包含不支持的字段');
    }
    const platform = params.platform;
    if (typeof platform !== 'string' || !AITO_PLATFORMS.has(platform)) {
      throw new PublishError('BAD_REQUEST', '不支持的平台授权类型');
    }
    const sessionId = params.sessionId;
    if (!validAuthSessionId(sessionId)) throw new PublishError('BAD_REQUEST', '授权会话标识无效');
    const info = await resolveKey();
    if (!info.key) throw new PublishError('NOT_CONFIGURED', '尚未配置 AiToEarn API Key');
    const mapKey = `${platform}\u0000${sessionId}`;
    const session = authSessions.get(mapKey);
    if (!session) throw new PublishError('BAD_REQUEST', '授权会话无效或已过期，请重新发起授权');
    if (session.platform !== platform || session.keyDigest !== keyDigest(info.key)) {
      authSessions.delete(mapKey);
      throw new PublishError('BAD_REQUEST', '授权会话无效或已过期，请重新发起授权');
    }
    if (session.expiresAtMs <= now()) {
      authSessions.delete(mapKey);
      throw new PublishError('BAD_REQUEST', '授权会话无效或已过期，请重新发起授权');
    }
    let data: unknown;
    try {
      data = await aitoRequest(info.key, 'GET', `/api/v2/channels/accounts/auth/${platform}/status/${encodeURIComponent(sessionId)}`, undefined);
    } catch (err) {
      throw authUpstreamError(err, 'AiToEarn 授权状态查询');
    }
    if (!isRecord(data)) throw new PublishError('UPSTREAM', 'AiToEarn 授权状态返回数据格式无效', true);
    if (data.sessionId !== undefined && data.sessionId !== sessionId) {
      throw new PublishError('UPSTREAM', 'AiToEarn 授权状态返回数据格式无效', true);
    }
    const status = data.status;
    if (status !== 'pending' && status !== 'completed' && status !== 'failed') {
      throw new PublishError('UPSTREAM', 'AiToEarn 授权状态返回数据格式无效', true);
    }
    if (data.requiresSelection !== undefined && typeof data.requiresSelection !== 'boolean') {
      throw new PublishError('UPSTREAM', 'AiToEarn 授权状态返回数据格式无效', true);
    }
    return {
      status,
      ...(data.requiresSelection === true ? { requiresSelection: true } : {}),
    };
  }

  async function settingsGet(): Promise<PublishConfig> {
    const info: KeyInfo = await resolveKey();
    const accounts: PublishAccount[] = [];
    let warning: string | undefined;
    if (info.key) {
      try {
        accounts.push(...await listAccounts(info.key));
      } catch (err) {
        warning = errorText(err, [info.key], '读取 AiToEarn 账号列表失败');
      }
    }
    try {
      const xhs = await xhsLoginStatus();
      if (xhs.loggedIn) {
        accounts.push({ platform: 'xhs', accountId: XHS_ACCOUNT_ID, name: xhs.name || '小红书（本机已登录）' });
      }
    } catch (err) {
      // 本地小红书服务未启动或未登录属于可选项，不阻止其它平台；登录状态检查失败时给出明确提示。
      if (err instanceof PublishError && (err.code === 'XHS_CHECK_FAILED' || err.code === 'TIMEOUT')) {
        warning = warning ? `${warning}；${err.message}` : err.message;
      }
    }
    const result: PublishConfig = {
      configured: info.source !== 'none',
      source: info.source,
      accounts,
      ...(warning ? { warning } : {}),
    };
    return result;
  }

  async function settingsSave(params: JsonRecord): Promise<PublishConfig> {
    for (const key of Object.keys(params)) {
      if (key !== 'apiKey') throw new PublishError('BAD_REQUEST', '发布设置包含不支持的字段');
    }
    if (typeof params.apiKey !== 'string') throw new PublishError('BAD_REQUEST', 'apiKey 必须是字符串');
    if (params.apiKey.length > MAX_KEY_LENGTH) throw new PublishError('BAD_REQUEST', 'apiKey 过长');
    const trimmed = params.apiKey.trim();
    if (trimmed.length > 0 && !validKey(trimmed)) throw new PublishError('BAD_REQUEST', 'apiKey 格式无效，不能包含空白或控制字符');
    try {
      await writeStoredKey(trimmed);
    } catch (err) {
      if (err instanceof PublishError) throw err;
      throw new PublishError('BAD_REQUEST', err instanceof Error && err.message === CORRUPT ? CORRUPT : '保存发布设置失败');
    }
    return await settingsGet();
  }

  async function validateVideoUrl(rawUrl: unknown): Promise<{ filePath: string; fileName: string; size: number; data: Buffer }> {
    if (typeof rawUrl !== 'string') throw new PublishError('BAD_REQUEST', 'url 必须是导出视频地址');
    const match = EXPORT_URL_RE.exec(rawUrl);
    if (!match) throw new PublishError('BAD_REQUEST', 'url 仅支持已导出的 /exports/<uuid>.mp4 文件');
    const fileName = `${match[1]}.mp4`;
    const filePath = path.join(exportsDir, fileName);
    let info;
    try {
      info = await lstat(filePath);
    } catch {
      throw new PublishError('BAD_REQUEST', '导出视频不存在');
    }
    if (info.isSymbolicLink() || !info.isFile()) throw new PublishError('BAD_REQUEST', '导出视频不是普通文件');
    if (info.size <= 0 || info.size > MAX_VIDEO_BYTES) throw new PublishError('BAD_REQUEST', '导出视频大小无效');
    let real: string;
    let realRoot: string;
    try {
      real = await realpath(filePath);
      realRoot = await realpath(exportsDir);
    } catch {
      throw new PublishError('BAD_REQUEST', '导出视频不可读取');
    }
    if (path.dirname(real) !== realRoot) throw new PublishError('BAD_REQUEST', '导出视频路径无效');
    let fh;
    try {
      fh = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await fh.stat();
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== info.size) throw new PublishError('BAD_REQUEST', '导出视频状态已变化');
      const data = await fh.readFile();
      if (data.length !== stat.size) throw new PublishError('BAD_REQUEST', '导出视频读取不完整');
      if (data.length < 12 || data.subarray(4, 8).toString('latin1') !== 'ftyp') {
        throw new PublishError('BAD_REQUEST', '导出视频不是有效的 MP4 文件');
      }
      return { filePath, fileName, size: data.length, data };
    } catch (err) {
      if (err instanceof PublishError) throw err;
      throw new PublishError('BAD_REQUEST', '导出视频不可读取');
    } finally {
      if (fh) await fh.close();
    }
  }

  async function uploadVideo(key: string, video: { fileName: string; size: number; data: Buffer }): Promise<string> {
    const filename = `vmaker-${video.fileName}`;
    const signData = await aitoRequest(key, 'POST', '/api/assets/uploadSign', {
      filename,
      type: 'publishMedia',
      size: video.size,
    });
    if (!isRecord(signData) || typeof signData.id !== 'string' || !signData.id) throw new PublishError('UPSTREAM', '上传签名返回数据格式无效');
    const assetId = signData.id;
    if (typeof signData.uploadUrl !== 'string' || !signData.uploadUrl) throw new PublishError('UPSTREAM', '上传签名缺少上传地址');
    let uploadUrl: URL;
    try {
      uploadUrl = new URL(signData.uploadUrl);
    } catch {
      throw new PublishError('UPSTREAM', '上传地址无效');
    }
    if (uploadUrl.protocol !== 'https:' || uploadUrl.username || uploadUrl.password) {
      throw new PublishError('UPSTREAM', '上传地址必须为 HTTPS 且不能包含凭据');
    }
    activeSecrets.push(signData.uploadUrl, uploadUrl.search, ...uploadUrl.searchParams.values());
    const fields = signData.uploadFields;
    if (fields !== undefined && fields !== null && !isRecord(fields)) throw new PublishError('UPSTREAM', '上传表单格式无效');
    let uploadInit: RequestInit;
    if (isRecord(fields) && Object.keys(fields).length > 0) {
      const form = new FormData();
      for (const [name, value] of Object.entries(fields)) {
        if (typeof value !== 'string') throw new PublishError('UPSTREAM', '上传表单字段格式无效');
        if (name !== 'key') activeSecrets.push(value);
        form.append(name, value);
      }
      form.append('file', new Blob([new Uint8Array(video.data)], { type: 'video/mp4' }), filename);
      uploadInit = { method: 'POST', body: form };
    } else {
      uploadInit = { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: new Uint8Array(video.data) };
    }
    let uploadRes: Response;
    try {
      uploadRes = await rawFetch(signData.uploadUrl, uploadInit, timeouts.upload, '视频上传', '请求');
    } catch (err) {
      if (err instanceof PublishError) throw new PublishError(err.code, '视频上传失败');
      throw new PublishError('UPSTREAM', '视频上传失败');
    }
    if (!uploadRes.ok) {
      if (uploadRes.body) { try { await uploadRes.body.cancel(); } catch { /* ignore */ } }
      throw new PublishError('UPSTREAM', `视频上传失败（HTTP ${uploadRes.status}）`);
    }
    try { if (uploadRes.body) await uploadRes.body.cancel(); } catch { /* ignore */ }
    const confirmData = await aitoRequest(key, 'POST', `/api/assets/${encodeURIComponent(assetId)}/confirm`, {}, timeouts.upload);
    if (!isRecord(confirmData) || typeof confirmData.url !== 'string' || !confirmData.url) throw new PublishError('UPSTREAM', '确认上传未返回资源地址');
    let finalUrl: URL;
    try {
      finalUrl = new URL(confirmData.url);
    } catch {
      throw new PublishError('UPSTREAM', '确认上传返回的资源地址无效');
    }
    if (finalUrl.protocol !== 'https:' || !(finalUrl.hostname === 'assets.aitoearn.cn' || finalUrl.hostname.endsWith('.aitoearn.cn')) || finalUrl.username || finalUrl.password) {
      throw new PublishError('UPSTREAM', '确认上传返回的资源地址不是受信任的 HTTPS 资源域名');
    }
    return confirmData.url;
  }

  async function fetchUserAction(key: string, recordId: string): Promise<string | undefined> {
    try {
      const data = await aitoRequest(key, 'GET', `/api/v2/channels/publish/records/${encodeURIComponent(recordId)}/user-action`, undefined);
      if (!isRecord(data) || typeof data.shortLink !== 'string' || !data.shortLink.trim()) return undefined;
      const link = data.shortLink.trim();
      try {
        const parsed = new URL(link);
        if (parsed.protocol !== 'https:') return undefined;
      } catch {
        return undefined;
      }
      return link;
    } catch {
      return undefined;
    }
  }

  async function taskToRow(key: string, task: JsonRecord, platform: Platform, accountId: string): Promise<PublishRow> {
    const status = statusFromAito(task.status);
    const rawMsg = typeof task.errorMsg === 'string' ? scrub(task.errorMsg, [key], [exportsDir, mediaRoot]) : '';
    let message: string;
    let url: string | undefined;
    if (status === 'success') {
      message = '已发布';
    } else if (status === 'failed') {
      const fallback = task.status === 5 ? '发布更新失败' : task.status === 9 ? '发布已取消' : '发布失败';
      message = rawMsg || fallback;
    } else if (status === 'action') {
      message = '需要用户在目标 App 内确认发布';
    } else if (status === 'pending') {
      const labels: Record<number, string> = { 0: '等待发布', 2: '发布中', 3: '等待更新', 4: '更新中', 6: '排队中', 7: '等待平台定时发布' };
      const label = typeof task.status === 'number' ? labels[task.status] : undefined;
      message = rawMsg || label || '处理中';
    } else {
      message = rawMsg ? `发布状态未知（${String(task.status)}）：${rawMsg}` : `发布状态未知（${String(task.status)}）`;
    }
    const link = typeof task.workLink === 'string' && task.workLink.trim() ? task.workLink.trim() : undefined;
    if (status === 'action' && platform === 'douyin' && typeof task.id === 'string' && task.id) {
      url = await fetchUserAction(key, task.id);
      if (!url) message = '需要在抖音 App 内确认发布，请稍后刷新获取操作链接';
      else message = '需要在抖音 App 内确认发布';
    } else if (link) {
      url = link;
    }
    return { platform, accountId, status, message, ...(url ? { url } : {}) };
  }

  interface RowSpec { platform: Platform; accountId: string; option?: JsonRecord; rawOption?: unknown }

  async function parseSendParams(params: JsonRecord): Promise<{ url: string; title: string; body: string; targets: RowSpec[]; requestId: string }> {
    for (const key of Object.keys(params)) {
      if (!['url', 'title', 'body', 'targets', 'requestId'].includes(key)) throw new PublishError('BAD_REQUEST', '发布请求包含不支持的字段');
    }
    const requestId = params.requestId;
    if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) throw new PublishError('BAD_REQUEST', 'requestId 必须是有效 UUID');
    if (typeof params.url !== 'string') throw new PublishError('BAD_REQUEST', 'url 必须是导出视频地址');
    const title = params.title;
    if (typeof title !== 'string' || title.trim().length === 0 || title.length > 500) throw new PublishError('BAD_REQUEST', '标题不能为空且不能超过 500 个字符');
    const body = params.body;
    if (typeof body !== 'string' || body.length > 20_000) throw new PublishError('BAD_REQUEST', '正文必须是字符串且不能超过 20000 个字符');
    if (!Array.isArray(params.targets) || params.targets.length === 0) throw new PublishError('BAD_REQUEST', '至少选择一个发布目标');
    if (params.targets.length > 30) throw new PublishError('BAD_REQUEST', '发布目标数量过多');
    const seen = new Set<string>();
    const targets: RowSpec[] = [];
    for (const raw of params.targets) {
      if (!isRecord(raw)) throw new PublishError('BAD_REQUEST', '发布目标格式无效');
      for (const key of Object.keys(raw)) {
        if (!['platform', 'accountId', 'option'].includes(key)) throw new PublishError('BAD_REQUEST', '发布目标包含不支持的字段');
      }
      const platform = raw.platform;
      if (typeof platform !== 'string' || !PLATFORMS.includes(platform as Platform)) throw new PublishError('BAD_REQUEST', '发布平台无效');
      const accountId = raw.accountId;
      if (typeof accountId !== 'string' || !accountId || accountId.length > 256 || CONTROL_RE.test(accountId)) throw new PublishError('BAD_REQUEST', '发布账号无效');
      const dedupe = `${platform}\u0000${accountId}`;
      if (seen.has(dedupe)) throw new PublishError('BAD_REQUEST', '发布目标不能重复');
      seen.add(dedupe);
      let option: JsonRecord | undefined;
      if (raw.option !== undefined) option = validateOption(platform as Platform, raw.option);
      if (platform === 'bilibili' && option === undefined) {
        throw new PublishError('BAD_REQUEST', 'B站发布需要提供 option（含 tid 分区 ID）');
      }
      if (platform === 'tiktok' && option === undefined) {
        throw new PublishError('BAD_REQUEST', 'TikTok 发布需要提供 option（含 privacy_level）');
      }
      targets.push({ platform: platform as Platform, accountId, ...(option !== undefined ? { option } : {}), rawOption: raw.option });
    }
    return { url: params.url, title, body, targets, requestId };
  }

  async function runAito(
    key: string,
    aitoTargets: RowSpec[],
    content: { title: string; body: string },
    video: { fileName: string; size: number; data: Buffer },
    externalFlowId: string,
  ): Promise<{ rows: Map<string, PublishRow>; flowId?: string }> {
    const rows = new Map<string, PublishRow>();
    const failAll = (message: string) => {
      for (const t of aitoTargets) {
        rows.set(`${t.platform}\u0000${t.accountId}`, {
          platform: t.platform, accountId: t.accountId, status: 'failed', message,
        });
      }
    };
    try {
      let mediaUrl: string;
      try {
        mediaUrl = await uploadVideo(key, video);
      } catch (err) {
        failAll(errorText(err, [key], 'AiToEarn 发布失败'));
        return { rows };
      }
      const payload: JsonRecord = {
        flowId: externalFlowId,
        content: {
          title: content.title,
          body: content.body,
          media: [{ url: mediaUrl }],
        },
        publishAt: new Date(now()).toISOString(),
        items: aitoTargets.map(t => ({
          platform: t.platform,
          accountId: t.accountId,
          ...(t.option !== undefined ? { option: t.option } : {}),
        })),
      };
      const uncertainAll = (message: string) => {
        for (const t of aitoTargets) {
          rows.set(`${t.platform}\u0000${t.accountId}`, {
            platform: t.platform, accountId: t.accountId, status: 'unknown', message,
          });
        }
      };
      let data: unknown;
      try {
        data = await aitoRequest(key, 'POST', '/api/v2/channels/publish/flows', payload);
      } catch (err) {
        if (err instanceof PublishError && err.ambiguous) {
          const message = err.code === 'TIMEOUT'
            ? 'AiToEarn 提交请求超时，发布结果未知，请稍后刷新状态确认，勿重复提交'
            : 'AiToEarn 提交请求响应异常，发布结果未知，请稍后刷新状态确认，勿重复提交';
          uncertainAll(message);
          return { rows, flowId: externalFlowId };
        }
        failAll(errorText(err, [key], 'AiToEarn 发布失败'));
        return { rows };
      }
      if (!isRecord(data) || typeof data.flowId !== 'string' || !data.flowId || !Array.isArray(data.tasks)) {
        uncertainAll('AiToEarn 创建发布 Flow 返回数据格式无效，发布结果未知，请稍后刷新状态确认，勿重复提交');
        return { rows, flowId: externalFlowId };
      }
      const flowId = data.flowId;
      const tasks = data.tasks.filter(isRecord);
      for (const t of aitoTargets) {
        const rowKey = `${t.platform}\u0000${t.accountId}`;
        const found = tasks.find(task => task.platform === t.platform && task.accountId === t.accountId);
        if (!found) {
          rows.set(rowKey, {
            platform: t.platform, accountId: t.accountId, status: 'unknown', message: '平台未返回该目标的发布状态，请稍后刷新确认',
          });
          continue;
        }
        try {
          rows.set(rowKey, await taskToRow(key, found, t.platform, t.accountId));
        } catch {
          rows.set(rowKey, {
            platform: t.platform, accountId: t.accountId, status: 'unknown', message: '获取该目标的发布状态失败，请稍后刷新确认',
          });
        }
      }
      return { rows, flowId };
    } catch (err) {
      const message = errorText(err, [key], 'AiToEarn 发布失败');
      failAll(message);
      return { rows };
    }
  }

  async function runXhs(
    xhsTargets: RowSpec[],
    content: { title: string; body: string },
    video: { filePath: string },
  ): Promise<Map<string, PublishRow>> {
    const rows = new Map<string, PublishRow>();
    const make = (t: RowSpec, status: PublishRowStatus, message: string): PublishRow => ({ platform: 'xhs', accountId: t.accountId, status, message });
    let login: { loggedIn: boolean };
    try {
      login = await xhsLoginStatus();
    } catch (err) {
      const message = err instanceof PublishError && err.code === 'XHS_CHECK_FAILED'
        ? err.message
        : err instanceof PublishError && err.code === 'TIMEOUT'
          ? '连接本机小红书服务超时，请在 vmaker 设置中登录小红书后重试'
          : '未检测到本机小红书服务（xiaohongshu-mcp），请在 vmaker 设置中登录小红书';
      for (const t of xhsTargets) rows.set(`xhs\u0000${t.accountId}`, make(t, 'failed', message));
      return rows;
    }
    if (!login.loggedIn) {
      for (const t of xhsTargets) rows.set(`xhs\u0000${t.accountId}`, make(t, 'failed', '小红书未登录，请在 vmaker 设置中扫码登录小红书后重试'));
      return rows;
    }
    for (const t of xhsTargets) {
      const opt = t.option ?? {};
      const aiNotice = '含 AI 生成内容';
      const contentBody = opt.is_ai_generated === true && !content.body.includes(aiNotice)
        ? (content.body.length > 0 ? `${content.body}\n${aiNotice}` : aiNotice)
        : content.body;
      const requestBody = {
        title: content.title,
        content: contentBody,
        video: video.filePath,
        ...(opt.is_ai_generated !== undefined ? { is_ai_generated: opt.is_ai_generated } : {}),
        ...(opt.visibility !== undefined ? { visibility: opt.visibility } : {}),
      };
      try {
        const res = await rawFetch(`${xhsBase}/api/v1/publish_video`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(requestBody),
        }, timeouts.xhs, '本机小红书服务', '发布');
        if (!res.ok) {
          if (res.body) { try { await res.body.cancel(); } catch { /* ignore */ } }
          rows.set(`xhs\u0000${t.accountId}`, make(t, 'failed', `小红书发布失败（HTTP ${res.status}）`));
          continue;
        }
        let payload: unknown;
        try {
          payload = await res.json();
        } catch {
          rows.set(`xhs\u0000${t.accountId}`, make(t, 'unknown', '小红书发布结果无法解析，请到小红书 App 核对发布结果'));
          continue;
        }
        if (isRecord(payload) && payload.success === true) {
          rows.set(`xhs\u0000${t.accountId}`, make(t, 'submitted', '已提交到小红书，请在 App 内核对发布结果'));
        } else {
          const rawMsg = isRecord(payload) && typeof payload.message === 'string' ? payload.message : '';
          const message = rawMsg ? scrub(rawMsg, [], [video.filePath, exportsDir, mediaRoot]) : '小红书发布失败';
          rows.set(`xhs\u0000${t.accountId}`, make(t, 'failed', message));
        }
      } catch (err) {
        if (err instanceof PublishError && (err.code === 'TIMEOUT' || err.ambiguous)) {
          const message = err.code === 'TIMEOUT'
            ? '小红书发布请求超时，请到小红书 App 核对发布结果'
            : '小红书发布请求中断，结果未知，请到小红书 App 核对发布结果';
          rows.set(`xhs\u0000${t.accountId}`, make(t, 'unknown', message));
        } else {
          rows.set(`xhs\u0000${t.accountId}`, make(t, 'failed', '小红书发布请求失败，请在 vmaker 设置中检查小红书登录后重试'));
        }
      }
    }
    return rows;
  }

  async function publishSend(params: JsonRecord): Promise<PublishReceipt> {
    const req = await parseSendParams(params);
    if (sending) throw new PublishError('BUSY', '已有发布任务进行中，请等待完成');
    if (usedRequestIds.has(req.requestId)) throw new PublishError('DUPLICATE', '该发布请求已提交，请勿重复提交');
    sending = true;
    try {
      const video = await validateVideoUrl(req.url);
      const info = await resolveKey();

      const xhsTargets = req.targets.filter(t => t.platform === 'xhs');
      const aitoTargets = req.targets.filter(t => t.platform !== 'xhs');
      let key = '';
      if (aitoTargets.length > 0) {
        if (!info.key) throw new PublishError('NOT_CONFIGURED', '尚未配置 AiToEarn API Key');
        key = info.key;
        const accounts = await listAccounts(key);
        const allowed = new Set(accounts.map(a => `${a.platform}\u0000${a.accountId}`));
        for (const t of aitoTargets) {
          if (!allowed.has(`${t.platform}\u0000${t.accountId}`)) {
            throw new PublishError('BAD_REQUEST', '发布目标包含未授权账号，请刷新账号列表后重试');
          }
        }
      }
      for (const t of xhsTargets) {
        if (t.accountId !== XHS_ACCOUNT_ID) throw new PublishError('BAD_REQUEST', '小红书目标账号未授权，请刷新后重试');
      }

      usedRequestIds.add(req.requestId);
      const content = { title: req.title, body: req.body };
      const aitoPromise = aitoTargets.length > 0
        ? runAito(key, aitoTargets, content, video, req.requestId)
        : Promise.resolve({ rows: new Map<string, PublishRow>() as Map<string, PublishRow>, flowId: undefined as string | undefined });
      const xhsPromise = xhsTargets.length > 0
        ? runXhs(xhsTargets, content, video)
        : Promise.resolve(new Map<string, PublishRow>());
      const [aitoResult, xhsRows] = await Promise.all([aitoPromise, xhsPromise]);
      const results: PublishRow[] = req.targets.map(t => {
        const k = `${t.platform}\u0000${t.accountId}`;
        const row = t.platform === 'xhs' ? xhsRows.get(k) : aitoResult.rows.get(k);
        return row ?? { platform: t.platform, accountId: t.accountId, status: 'unknown', message: '未获取到发布结果' };
      });
      return { ...(aitoResult.flowId ? { flowId: aitoResult.flowId } : {}), results };
    } finally {
      sending = false;
      activeSecrets = [];
    }
  }

  async function publishStatus(params: JsonRecord): Promise<PublishReceipt> {
    for (const key of Object.keys(params)) {
      if (key !== 'flowId') throw new PublishError('BAD_REQUEST', '状态查询参数包含不支持的字段');
    }
    const flowId = params.flowId;
    if (typeof flowId !== 'string' || flowId.length === 0 || flowId.length > 128 || CONTROL_RE.test(flowId) || !/^[A-Za-z0-9_-]+$/.test(flowId)) {
      throw new PublishError('BAD_REQUEST', 'flowId 无效');
    }
    const info = await resolveKey();
    if (!info.key) throw new PublishError('NOT_CONFIGURED', '尚未配置 AiToEarn API Key');
    const data = await aitoRequest(info.key, 'GET', `/api/v2/channels/publish/flows/${encodeURIComponent(flowId)}`, undefined);
    if (!isRecord(data) || !Array.isArray(data.tasks)) throw new PublishError('UPSTREAM', '获取发布状态返回数据格式无效');
    const results: PublishRow[] = [];
    for (const raw of data.tasks) {
      if (!isRecord(raw)) continue;
      if (raw.platform === 'xhs' || typeof raw.platform !== 'string' || !AITO_PLATFORMS.has(raw.platform)) continue;
      if (typeof raw.accountId !== 'string' || !raw.accountId) continue;
      results.push(await taskToRow(info.key, raw, raw.platform as Platform, raw.accountId));
    }
    return { flowId, results };
  }

  async function dispatch(method: string, params: JsonRecord): Promise<unknown> {
    switch (method) {
      case 'publish.settings.get':
        return await settingsGet();
      case 'publish.settings.save':
        return await settingsSave(params);
      case 'publish.send':
        return await publishSend(params);
      case 'publish.status':
        return await publishStatus(params);
      case 'publish.xhs.login':
        return await xhsLogin(params);
      case 'publish.xhs.status':
        return await xhsStatus(params);
      case 'publish.auth.start':
        return await authStart(params);
      case 'publish.auth.status':
        return await authStatus(params);
      default:
        throw new PublishError('METHOD_NOT_FOUND', `不支持的方法：${method}`);
    }
  }

  return { dispatch };
}
