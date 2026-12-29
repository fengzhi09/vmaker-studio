import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFiles } from './files.mjs';
import { openDatabase } from './db.mjs';
import { createMailer } from './mail.mjs';
import { hashSecret, createLimiter, randomSalt, randomCode, randomToken, randomId, sha256Hex, safeEqualHex } from './security.mjs';

const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_OTP_TTL_MS = 10 * 60 * 1000;
const DEFAULT_OTP_COOLDOWN_MS = 30 * 1000;
const DEFAULT_OTP_HOURLY_MAX = 20;
const DEFAULT_OTP_MAX_ATTEMPTS = 5;
const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_PASSWORD_MAX_FAILURES = 10;
const DEFAULT_PASSWORD_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_PASSWORD_FAILURE_MAX_ENTRIES = 5000;
const DEFAULT_PASSWORD_HASH_CONCURRENCY = 2;
const DEFAULT_PASSWORD_HASH_QUEUE_MAX = 32;
const DEFAULT_WORKBENCH_URL = 'http://127.0.0.1:5288/';
const MAX_JSON_BYTES = 1024 * 1024;

export class RelayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'RelayError';
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new RelayError(status, code, message);
}

function parseAdmins(value) {
  const list = value instanceof Set ? [...value] : String(value ?? '').split(',');
  return new Set(list.map((s) => String(s).trim().toLowerCase()).filter(Boolean));
}

function normalizePublicUrl(raw, port) {
  const input = raw === undefined || raw === null || String(raw).trim() === ''
    ? 'http://127.0.0.1:' + port
    : String(raw).trim();
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error('VMAKER_RELAY_PUBLIC_URL 不是合法 URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('VMAKER_RELAY_PUBLIC_URL 仅支持 http 或 https');
  }
  const basePath = url.pathname.replace(/\/+$/, '');
  return url.protocol + '//' + url.host + basePath;
}

function normalizeWorkbenchUrl(raw) {
  const input = raw === undefined || raw === null || String(raw).trim() === ''
    ? DEFAULT_WORKBENCH_URL
    : String(raw).trim();
  if (/[?#]/.test(input)) {
    throw new Error('VMAKER_RELAY_WORKBENCH_URL 不能包含查询参数或锚点');
  }
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error('VMAKER_RELAY_WORKBENCH_URL 不是合法 URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('VMAKER_RELAY_WORKBENCH_URL 仅支持 http 或 https');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('VMAKER_RELAY_WORKBENCH_URL 不能包含认证信息');
  }
  if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
      throw new Error('VMAKER_RELAY_WORKBENCH_URL 的 HTTP 地址仅允许回环主机');
    }
  }
  const pathname = url.pathname.replace(/\/+$/, '') + '/';
  return url.protocol + '//' + url.host + pathname;
}

function normalizeEmail(input) {
  if (typeof input !== 'string') fail(400, 'invalid_email', '请输入有效的邮箱地址');
  const email = input.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    fail(400, 'invalid_email', '请输入有效的邮箱地址');
  }
  return email;
}

function normalizePhone(input) {
  if (typeof input !== 'string') fail(400, 'invalid_phone', '请输入有效的手机号（大陆 11 位或国际 + 格式）');
  const phone = input.trim().replace(/[\s\-()]/g, '');
  if (/^1[3-9]\d{9}$/.test(phone) || /^\+[1-9]\d{6,14}$/.test(phone)) return phone;
  fail(400, 'invalid_phone', '请输入有效的手机号（大陆 11 位或国际 + 格式）');
}

function validatePassword(input) {
  if (typeof input !== 'string' || input.length < 8 || input.length > 128) {
    fail(400, 'invalid_password', '密码长度需为 8-128 位');
  }
  return input;
}

function validateTeamName(input) {
  const name = typeof input === 'string' ? input.trim() : '';
  if (name.length === 0 || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
    fail(400, 'invalid_team_name', '团队名称需为 1-80 个字符');
  }
  return name;
}

function validateCode(input) {
  if (typeof input !== 'string' || !/^\d{6}$/.test(input)) {
    fail(400, 'invalid_code', '验证码错误或已过期');
  }
  return input;
}

function isActivePaid(paidUntil, nowMs) {
  return typeof paidUntil === 'number' && Number.isFinite(paidUntil) && paidUntil > nowMs;
}

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) {
      fail(413, 'payload_too_large', '请求体过大');
    }
    let size = 0;
    const chunks = [];
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_JSON_BYTES) {
        settled = true;
        reject(new RelayError(413, 'payload_too_large', '请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new RelayError(400, 'invalid_request', '请求读取失败'));
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (size === 0) {
        reject(new RelayError(400, 'invalid_json', '请求体必须是 JSON 对象'));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(new RelayError(400, 'invalid_json', '请求体不是合法 JSON'));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new RelayError(400, 'invalid_params', '请求参数格式不正确'));
        return;
      }
      resolve(parsed);
    });
  });
}

function sendJson(res, status, body) {
  if (res.headersSent) return;
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function errorResponse(err) {
  if (err instanceof RelayError) {
    return { status: err.status, body: { ok: false, error: { code: err.code, message: err.message } } };
  }
  if (
    err && typeof err === 'object'
    && Number.isInteger(err.status) && err.status >= 400 && err.status <= 599
    && typeof err.code === 'string' && err.code.length > 0
    && typeof err.message === 'string' && err.message.length > 0
  ) {
    return { status: err.status, body: { ok: false, error: { code: err.code, message: err.message } } };
  }
  return { status: 500, body: { ok: false, error: { code: 'internal_error', message: '服务内部错误' } } };
}

function invitePage(rawCode, workbenchUrl) {
  const code = String(rawCode ?? '').trim().slice(0, 256);
  const safeCode = escapeHtml(code || '邀请码缺失');
  const workbenchHref = code ? workbenchUrl + '#team-invite=' + encodeURIComponent(code) : workbenchUrl;
  return '<!doctype html>\n' +
    '<html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>vmaker 团队邀请</title>' +
    '<style>body{margin:0;background:#f5f6f8;color:#1f2328;font:16px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif}' +
    'main{max-width:520px;margin:48px auto;padding:28px;background:#fff;border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.06)}' +
    'h1{font-size:20px;margin:0 0 16px}code{display:inline-block;padding:6px 10px;background:#f0f2f5;border-radius:6px;font-size:15px;word-break:break-all}' +
    'ol{padding-left:20px}a{color:#0969da}</style></head><body><main>' +
    '<h1>vmaker 团队邀请</h1>' +
    '<p>邀请码：<code id="invite-code">' + safeCode + '</code></p>' +
    '<p>在装有 vmaker 工作台的设备打开此链接会预填邀请码；也可以复制上面的邀请码，在 vmaker 工作台 <code>' + escapeHtml(workbenchUrl) + '</code> 中粘贴。</p>' +
    '<ol><li>用同时匹配被邀请手机号和邮箱的账号登录 vmaker 工作台。</li>' +
    '<li>进入「设置 → 团队设置」，在该页面的邀请码输入处确认预填的邀请码，或粘贴复制的邀请码。</li>' +
    '<li>点击确认加入团队。本页面不会自动加入或自动确认，仍需手动确认，也不会显示任何成员隐私信息。</li></ol>' +
    '<p><a href="' + escapeHtml(workbenchHref) + '">打开 vmaker 工作台</a></p>' +
    '</main></body></html>';
}

export function createRelay(options = {}) {
  const env = options.env ?? process.env;
  const host = String(options.host ?? env.VMAKER_RELAY_HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const portRaw = options.port ?? env.VMAKER_RELAY_PORT ?? 5291;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('VMAKER_RELAY_PORT 无效');
  }
  const home = path.resolve(options.home ?? env.VMAKER_RELAY_HOME ?? path.join(os.homedir(), '.vmaker-relay'));
  const publicUrl = normalizePublicUrl(options.publicUrl ?? env.VMAKER_RELAY_PUBLIC_URL, port);
  const workbenchUrl = normalizeWorkbenchUrl(options.workbenchUrl ?? env.VMAKER_RELAY_WORKBENCH_URL);
  const adminEmails = parseAdmins(options.admins ?? env.VMAKER_RELAY_ADMINS);
  const devMail = options.devMail !== undefined ? Boolean(options.devMail) : env.VMAKER_RELAY_DEV_MAIL === '1';
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const otpTtlMs = options.otpTtlMs ?? DEFAULT_OTP_TTL_MS;
  const otpCooldownMs = options.otpCooldownMs ?? DEFAULT_OTP_COOLDOWN_MS;
  const otpHourlyMax = options.otpHourlyMax ?? DEFAULT_OTP_HOURLY_MAX;
  const otpMaxAttempts = options.otpMaxAttempts ?? DEFAULT_OTP_MAX_ATTEMPTS;
  const inviteTtlMs = options.inviteTtlMs ?? DEFAULT_INVITE_TTL_MS;
  const passwordMaxFailures = options.passwordMaxFailures ?? DEFAULT_PASSWORD_MAX_FAILURES;
  const passwordFailureWindowMs = options.passwordFailureWindowMs ?? DEFAULT_PASSWORD_FAILURE_WINDOW_MS;
  const passwordFailureMaxEntries = options.passwordFailureMaxEntries ?? DEFAULT_PASSWORD_FAILURE_MAX_ENTRIES;
  if (!Number.isInteger(passwordMaxFailures) || passwordMaxFailures < 1) {
    throw new Error('passwordMaxFailures 必须是正整数');
  }
  if (!Number.isInteger(passwordFailureWindowMs) || passwordFailureWindowMs < 1) {
    throw new Error('passwordFailureWindowMs 必须是正整数');
  }
  if (!Number.isInteger(passwordFailureMaxEntries) || passwordFailureMaxEntries < 1) {
    throw new Error('passwordFailureMaxEntries 必须是正整数');
  }
  const passwordHash = typeof options.hashSecret === 'function' ? options.hashSecret : hashSecret;
  const passwordHashLimiter = createLimiter({
    maxConcurrent: options.passwordHashConcurrency ?? DEFAULT_PASSWORD_HASH_CONCURRENCY,
    maxQueue: options.passwordHashQueueMax ?? DEFAULT_PASSWORD_HASH_QUEUE_MAX,
  });
  const passwordFailures = new Map();

  const mailer = createMailer({
    devMail,
    host,
    publicUrl,
    home,
    resendKey: options.resendKey ?? env.RESEND_API_KEY,
    mailFrom: options.mailFrom ?? env.VMAKER_RELAY_FROM,
    fetchImpl: options.fetch ?? globalThis.fetch,
  });

  const db = openDatabase(home);
  const files = options.files ?? createFiles({ db, home });

  function isActive(team) {
    return isActivePaid(team.paid_until, now());
  }

  function getSession(req) {
    const rawHeader = req.headers.authorization;
    if (!rawHeader) return null;
    const match = /^Bearer\s+(\S+)$/i.exec(String(rawHeader).trim());
    if (!match) return null;
    const tokenHash = sha256Hex(match[1]);
    const row = db.prepare(
      'SELECT s.token_hash, s.expires_at, u.id AS user_id, u.email, u.phone ' +
      'FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?'
    ).get(tokenHash);
    if (!row) return null;
    const ts = now();
    if (row.expires_at <= ts) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    const member = db.prepare(
      'SELECT m.team_id, t.paid_until FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.user_id = ?'
    ).get(row.user_id);
    const teamId = member ? member.team_id : null;
    const active = member ? isActivePaid(member.paid_until, ts) : false;
    return {
      tokenHash,
      user: { id: row.user_id, email: row.email, phone: row.phone },
      actor: {
        email: row.email,
        isAdmin: adminEmails.has(row.email),
        teamId,
        active,
      },
    };
  }

  function requireSession(session) {
    if (!session) fail(401, 'auth_required', '请先登录');
    return session;
  }

  function requireAdmin(session) {
    requireSession(session);
    if (!session.actor.isAdmin) fail(403, 'admin_required', '仅平台管理员可操作');
    return session;
  }

  function requireActiveOwner(session) {
    requireSession(session);
    const team = db.prepare(
      'SELECT t.* FROM teams t JOIN team_members m ON m.team_id = t.id WHERE m.user_id = ?'
    ).get(session.user.id);
    if (!team || team.owner_user_id !== session.user.id) {
      fail(403, 'owner_required', '仅团队负责人可操作');
    }
    if (!isActive(team)) {
      fail(403, 'team_inactive', '团队尚未激活或已到期');
    }
    return team;
  }

  function buildState(userId) {
    if (!userId) return { user: null, team: null, shares: [] };
    const user = db.prepare(
      'SELECT id, email, phone, password_hash FROM users WHERE id = ?'
    ).get(userId);
    if (!user) return { user: null, team: null, shares: [] };

    let team = null;
    let shares = [];
    const membership = db.prepare(
      'SELECT m.team_id, t.id, t.name, t.owner_user_id, t.paid_until ' +
      'FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.user_id = ?'
    ).get(userId);
    if (membership) {
      const ts = now();
      const active = isActivePaid(membership.paid_until, ts);
      const members = db.prepare(
        'SELECT m.user_id, m.email, m.phone, t.owner_user_id FROM team_members m ' +
        'JOIN teams t ON t.id = m.team_id WHERE m.team_id = ? ' +
        'ORDER BY CASE WHEN m.user_id = t.owner_user_id THEN 0 ELSE 1 END, m.joined_at, m.user_id'
      ).all(membership.team_id);
      team = {
        id: membership.id,
        name: membership.name,
        owner: membership.owner_user_id === user.id,
        paidUntil: membership.paid_until ?? null,
        active,
        members: members.map((m) => ({
          phone: m.phone,
          email: m.email,
          owner: m.owner_user_id === m.user_id,
        })),
      };
      if (active) {
        try {
          const list = files.list(membership.team_id);
          if (Array.isArray(list)) shares = list;
        } catch {
          shares = [];
        }
      }
    }
    return {
      user: {
        email: user.email,
        phone: user.phone,
        hasPassword: user.password_hash !== null && user.password_hash !== undefined,
        isAdmin: adminEmails.has(user.email),
      },
      team,
      shares,
    };
  }

  function prunePasswordFailures(ts) {
    for (const [key, entry] of passwordFailures) {
      if (entry.resetAt <= ts) passwordFailures.delete(key);
    }
  }

  function passwordLimitActive(email, ts) {
    const entry = passwordFailures.get(email);
    if (!entry) return false;
    if (entry.resetAt <= ts) {
      passwordFailures.delete(email);
      return false;
    }
    return entry.count >= passwordMaxFailures;
  }

  function recordPasswordFailure(email, ts) {
    let entry = passwordFailures.get(email);
    if (!entry || entry.resetAt <= ts) {
      if (passwordFailures.size >= passwordFailureMaxEntries) {
        prunePasswordFailures(ts);
        if (passwordFailures.size >= passwordFailureMaxEntries) {
          const oldest = passwordFailures.keys().next().value;
          if (oldest !== undefined) passwordFailures.delete(oldest);
        }
      }
      entry = { count: 0, resetAt: ts + passwordFailureWindowMs };
      passwordFailures.set(email, entry);
    }
    entry.count += 1;
    return entry.count >= passwordMaxFailures;
  }

  function clearPasswordFailures(email) {
    passwordFailures.delete(email);
  }

  async function hashPasswordLimited(password, salt) {
    try {
      return await passwordHashLimiter.run(() => passwordHash(password, salt));
    } catch (err) {
      if (err && err.code === 'limiter_busy') {
        fail(503, 'service_busy', '服务繁忙，请稍后再试');
      }
      throw err;
    }
  }

  function insertSessionInTx(userId, ts) {
    const token = randomToken();
    db.prepare(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
    ).run(sha256Hex(token), userId, ts, ts + sessionTtlMs);
    return token;
  }

  async function verifyOtp(email, purpose, code) {
    validateCode(code);
    const ts = now();
    const row = db.prepare(
      'SELECT * FROM otps WHERE email = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY id DESC LIMIT 1'
    ).get(email, purpose, ts);
    if (!row) fail(400, 'invalid_code', '验证码错误或已过期');
    if (row.attempts >= otpMaxAttempts) {
      fail(429, 'too_many_attempts', '验证码尝试次数过多，请重新获取');
    }
    const candidate = await hashSecret(code, row.salt);
    if (!safeEqualHex(candidate, row.code_hash)) {
      const result = db.prepare(
        'UPDATE otps SET attempts = attempts + 1 WHERE id = ? AND consumed_at IS NULL'
      ).run(row.id);
      if (result.changes === 0) fail(400, 'invalid_code', '验证码错误或已过期');
      if (row.attempts + 1 >= otpMaxAttempts) {
        fail(429, 'too_many_attempts', '验证码尝试次数过多，请重新获取');
      }
      fail(400, 'invalid_code', '验证码错误或已过期');
    }
    return row.id;
  }

  function consumeOtpInTx(otpId, ts) {
    const result = db.prepare(
      'UPDATE otps SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ?'
    ).run(ts, otpId, ts);
    if (result.changes !== 1) fail(400, 'invalid_code', '验证码错误或已过期');
  }

  async function sendCode(params, session) {
    const email = normalizeEmail(params.email);
    const purpose = params.purpose;
    if (purpose !== 'login' && purpose !== 'password') {
      fail(400, 'invalid_purpose', '验证码用途无效');
    }
    if (purpose === 'password') {
      requireSession(session);
      if (email !== session.user.email) {
        fail(403, 'forbidden', '只能向当前登录账号的邮箱发送验证码');
      }
    }

    const code = randomCode();
    const salt = randomSalt();
    const codeHash = await hashSecret(code, salt);
    const otpId = tx(db, () => {
      const ts = now();
      const recent = db.prepare(
        'SELECT created_at FROM otps WHERE email = ? AND purpose = ? ORDER BY id DESC LIMIT 1'
      ).get(email, purpose);
      if (recent && ts - recent.created_at < otpCooldownMs) {
        fail(429, 'rate_limited', '操作过于频繁，请稍后再试');
      }
      const hourly = db.prepare(
        'SELECT COUNT(*) AS c FROM otps WHERE email = ? AND created_at > ?'
      ).get(email, ts - 60 * 60 * 1000);
      if (hourly.c >= otpHourlyMax) {
        fail(429, 'rate_limited', '请求次数过多，请稍后再试');
      }
      db.prepare(
        'UPDATE otps SET consumed_at = ? WHERE email = ? AND purpose = ? AND consumed_at IS NULL'
      ).run(ts, email, purpose);
      const info = db.prepare(
        'INSERT INTO otps (email, purpose, code_hash, salt, expires_at, attempts, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)'
      ).run(email, purpose, codeHash, salt, ts + otpTtlMs, ts);
      return Number(info.lastInsertRowid);
    });

    try {
      await mailer.send({ email, code, purpose });
    } catch (err) {
      try { db.prepare('DELETE FROM otps WHERE id = ?').run(otpId); } catch {}
      throw err;
    }
    return mailer.devMail ? { sent: true, delivery: 'local' } : { sent: true };
  }

  async function login(params) {
    const email = normalizeEmail(params.email);
    const phone = normalizePhone(params.phone);
    const hasCode = params.code !== undefined;
    const hasPassword = params.password !== undefined;
    if (hasCode === hasPassword) {
      fail(400, 'invalid_params', '请提供验证码或密码');
    }

    if (hasCode) {
      const code = validateCode(params.code);
      const otpId = await verifyOtp(email, 'login', code);
      const ts = now();
      const outcome = tx(db, () => {
        let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
        if (user) {
          if (user.phone !== phone) {
            fail(403, 'email_phone_mismatch', '邮箱与手机号不匹配');
          }
        } else {
          const phoneOwner = db.prepare('SELECT id FROM users WHERE phone = ?').get(phone);
          if (phoneOwner) {
            fail(409, 'phone_in_use', '该手机号已绑定其他账号');
          }
          const info = db.prepare(
            'INSERT INTO users (email, phone, created_at) VALUES (?, ?, ?)'
          ).run(email, phone, ts);
          user = { id: Number(info.lastInsertRowid), email, phone };
        }
        consumeOtpInTx(otpId, ts);
        const token = insertSessionInTx(user.id, ts);
        return { userId: user.id, token };
      });
      return { token: outcome.token, state: buildState(outcome.userId) };
    }

    const password = typeof params.password === 'string' ? params.password : '';
    if (password.length === 0 || password.length > 1024) {
      fail(401, 'invalid_credentials', '邮箱、手机号或密码不正确');
    }
    if (passwordLimitActive(email, now())) {
      fail(429, 'rate_limited', '操作过于频繁，请稍后再试');
    }
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !user.password_hash || !user.password_salt) {
      await hashPasswordLimited(password, '00000000000000000000000000000000');
      if (recordPasswordFailure(email, now())) {
        fail(429, 'rate_limited', '操作过于频繁，请稍后再试');
      }
      fail(401, 'invalid_credentials', '邮箱、手机号或密码不正确');
    }
    const candidate = await hashPasswordLimited(password, user.password_salt);
    if (!safeEqualHex(candidate, user.password_hash) || user.phone !== phone) {
      if (recordPasswordFailure(email, now())) {
        fail(429, 'rate_limited', '操作过于频繁，请稍后再试');
      }
      fail(401, 'invalid_credentials', '邮箱、手机号或密码不正确');
    }
    const ts = now();
    const outcome = tx(db, () => {
      const current = db.prepare('SELECT password_hash, password_salt, phone FROM users WHERE id = ?').get(user.id);
      if (!current || current.password_hash !== user.password_hash || current.password_salt !== user.password_salt || current.phone !== phone) {
        fail(401, 'invalid_credentials', '邮箱、手机号或密码不正确');
      }
      const token = insertSessionInTx(user.id, ts);
      return { userId: user.id, token };
    });
    clearPasswordFailures(email);
    return { token: outcome.token, state: buildState(outcome.userId) };
  }

  async function setPassword(params, session) {
    requireSession(session);
    const code = validateCode(params.code);
    const password = validatePassword(params.password);
    const otpId = await verifyOtp(session.user.email, 'password', code);
    const salt = randomSalt();
    const hash = await hashSecret(password, salt);
    const ts = now();
    tx(db, () => {
      const current = db.prepare('SELECT 1 AS ok FROM sessions WHERE token_hash = ? AND expires_at > ?').get(session.tokenHash, ts);
      if (!current) fail(401, 'auth_required', '登录状态已失效，请重新登录');
      consumeOtpInTx(otpId, ts);
      db.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?').run(hash, salt, session.user.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(session.user.id, session.tokenHash);
    });
    clearPasswordFailures(session.user.email);
    return { ok: true };
  }

  function createTeam(params, session) {
    requireSession(session);
    const name = validateTeamName(params.name);
    const ts = now();
    tx(db, () => {
      const existing = db.prepare('SELECT team_id FROM team_members WHERE user_id = ?').get(session.user.id);
      if (existing) fail(409, 'already_in_team', '每个账号当前最多加入一个团队');
      const teamId = randomId('team_');
      db.prepare(
        'INSERT INTO teams (id, name, owner_user_id, paid_until, created_at) VALUES (?, ?, ?, NULL, ?)'
      ).run(teamId, name, session.user.id, ts);
      db.prepare(
        'INSERT INTO team_members (team_id, user_id, email, phone, joined_at) VALUES (?, ?, ?, ?, ?)'
      ).run(teamId, session.user.id, session.user.email, session.user.phone, ts);
    });
    return { ok: true };
  }

  function inviteMember(params, session) {
    requireActiveOwner(session);
    const email = normalizeEmail(params.email);
    const phone = normalizePhone(params.phone);
    const code = randomToken();
    const codeHash = sha256Hex(code);
    const ts = now();
    const expiresAt = ts + inviteTtlMs;
    tx(db, () => {
      const team = requireActiveOwner(session);
      const existingMember = db.prepare(
        'SELECT 1 AS ok FROM team_members WHERE team_id = ? AND (email = ? OR phone = ?)'
      ).get(team.id, email, phone);
      if (existingMember) fail(409, 'already_member', '目标已是团队成员');
      db.prepare(
        'INSERT INTO invites (code_hash, team_id, email, phone, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)'
      ).run(codeHash, team.id, email, phone, expiresAt, ts);
    });
    return {
      url: publicUrl + '/invite?code=' + encodeURIComponent(code),
      code,
      expiresAt,
    };
  }

  function joinTeam(params, session) {
    requireSession(session);
    if (typeof params.code !== 'string' || params.code.length === 0 || params.code.length > 512) {
      fail(400, 'invalid_invite', '邀请码无效或已过期');
    }
    const codeHash = sha256Hex(params.code);
    const ts = now();
    tx(db, () => {
      const invite = db.prepare('SELECT * FROM invites WHERE code_hash = ?').get(codeHash);
      if (!invite || invite.used_at !== null || invite.expires_at <= ts) {
        fail(400, 'invalid_invite', '邀请码无效或已过期');
      }
      if (invite.email !== session.user.email || invite.phone !== session.user.phone) {
        fail(403, 'invite_mismatch', '该邀请码仅限被邀请的账号使用');
      }
      const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(invite.team_id);
      if (!team || !isActive(team)) {
        fail(403, 'team_inactive', '团队尚未激活或已到期');
      }
      const existing = db.prepare('SELECT team_id FROM team_members WHERE user_id = ?').get(session.user.id);
      if (existing) fail(409, 'already_in_team', '每个账号当前最多加入一个团队');
      const consumed = db.prepare(
        'UPDATE invites SET used_at = ? WHERE code_hash = ? AND used_at IS NULL'
      ).run(ts, codeHash);
      if (consumed.changes !== 1) fail(400, 'invalid_invite', '邀请码无效或已过期');
      db.prepare(
        'INSERT INTO team_members (team_id, user_id, email, phone, joined_at) VALUES (?, ?, ?, ?, ?)'
      ).run(team.id, session.user.id, session.user.email, session.user.phone, ts);
    });
    return { ok: true };
  }

  function removeMember(params, session) {
    requireActiveOwner(session);
    const email = normalizeEmail(params.email);
    const phone = normalizePhone(params.phone);
    const ts = now();
    tx(db, () => {
      const team = requireActiveOwner(session);
      const target = db.prepare(
        'SELECT * FROM team_members WHERE team_id = ? AND email = ? AND phone = ?'
      ).get(team.id, email, phone);
      if (!target) fail(404, 'member_not_found', '未找到同时匹配该邮箱和手机号的团队成员');
      if (target.user_id === team.owner_user_id || target.user_id === session.user.id) {
        fail(403, 'cannot_remove_self', '不能移除自己');
      }
      db.prepare('DELETE FROM team_members WHERE team_id = ? AND user_id = ?').run(team.id, target.user_id);
      db.prepare(
        'UPDATE invites SET used_at = ? WHERE team_id = ? AND email = ? AND phone = ? AND used_at IS NULL'
      ).run(ts, team.id, target.email, target.phone);
    });
    return { ok: true };
  }

  function adminSet(params, session) {
    requireAdmin(session);
    const teamId = typeof params.teamId === 'string' ? params.teamId.trim() : '';
    if (!teamId || teamId.length > 128) fail(400, 'invalid_params', 'teamId 无效');
    let paidUntil;
    if (params.paidUntil === null) {
      paidUntil = null;
    } else if (
      typeof params.paidUntil === 'number' && Number.isFinite(params.paidUntil)
      && Number.isInteger(params.paidUntil) && params.paidUntil >= 0
      && params.paidUntil <= Number.MAX_SAFE_INTEGER
    ) {
      paidUntil = params.paidUntil;
    } else {
      fail(400, 'invalid_params', 'paidUntil 需为毫秒时间戳或 null');
    }
    const result = db.prepare('UPDATE teams SET paid_until = ? WHERE id = ?').run(paidUntil, teamId);
    if (result.changes === 0) fail(404, 'team_not_found', '团队不存在');
    return { ok: true };
  }

  function adminList(session) {
    requireAdmin(session);
    const ts = now();
    const rows = db.prepare('SELECT id, name, paid_until FROM teams ORDER BY created_at, id').all();
    return {
      teams: rows.map((row) => ({
        id: row.id,
        name: row.name,
        paidUntil: row.paid_until ?? null,
        active: isActivePaid(row.paid_until, ts),
      })),
    };
  }

  async function handleRpc(method, params, session) {
    switch (method) {
      case 'team.state':
        return buildState(session ? session.user.id : null);
      case 'team.code':
        return sendCode(params, session);
      case 'team.login':
        return login(params);
      case 'team.logout': {
        const current = requireSession(session);
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(current.tokenHash);
        return { ok: true };
      }
      case 'team.password':
        return setPassword(params, session);
      case 'team.create':
        return createTeam(params, session);
      case 'team.invite':
        return inviteMember(params, session);
      case 'team.join':
        return joinTeam(params, session);
      case 'team.remove':
        return removeMember(params, session);
      case 'team.admin.set':
        return adminSet(params, session);
      case 'team.admin.list':
        return adminList(session);
      case 'team.catalog': {
        const result = await files.rpc(method, params, session ? session.actor : null);
        return result === undefined ? null : result;
      }
      case 'team.credits':
      case 'team.catalog.redeem': {
        const current = requireSession(session);
        const result = await files.rpc(method, params, current.actor);
        return result === undefined ? null : result;
      }
      case 'team.admin.grant':
      case 'team.admin.edit':
      case 'team.admin.listing':
      case 'team.admin.credits': {
        const current = requireSession(session);
        if (!current.actor.isAdmin) fail(403, 'admin_required', '仅平台管理员可操作');
        const result = await files.rpc(method, params, current.actor);
        return result === undefined ? null : result;
      }
      default:
        fail(404, 'method_not_found', '未知方法');
    }
  }

  async function handler(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && pathname === '/invite') {
        const html = Buffer.from(invitePage(url.searchParams.get('code'), workbenchUrl), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': html.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        });
        res.end(html);
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/rpc') {
        const body = await readJsonBody(req);
        if (typeof body.method !== 'string' || body.method.length === 0 || body.method.length > 128) {
          fail(400, 'invalid_params', 'method 无效');
        }
        const params = body.params === undefined || body.params === null ? {} : body.params;
        if (typeof params !== 'object' || Array.isArray(params)) {
          fail(400, 'invalid_params', 'params 必须是对象');
        }
        const session = getSession(req);
        const result = await handleRpc(body.method, params, session);
        sendJson(res, 200, { ok: true, result: result === undefined ? null : result });
        return;
      }

      const isPutShares = req.method === 'PUT' && pathname === '/v1/shares';
      const isPutCatalog = req.method === 'PUT' && (pathname === '/v1/catalog' || pathname === '/v1/catalog/share');
      const isGetShares = req.method === 'GET' && pathname.startsWith('/v1/shares/') && pathname.length > '/v1/shares/'.length;
      const isGetCatalog = req.method === 'GET' && pathname.startsWith('/v1/catalog/') && pathname.length > '/v1/catalog/'.length;
      if (isPutShares || isPutCatalog || isGetShares || isGetCatalog) {
        const session = getSession(req);
        if (!session) fail(401, 'auth_required', '请先登录');
        const handled = await files.serve(req, res, session.actor);
        if (handled !== true) {
          if (res.headersSent) {
            if (!res.writableEnded) res.end();
            return;
          }
          fail(404, 'not_found', '接口不存在');
        }
        return;
      }

      fail(404, 'not_found', '接口不存在');
    } catch (err) {
      if (res.headersSent) {
        try { res.destroy(); } catch {}
        return;
      }
      const { status, body } = errorResponse(err);
      try {
        sendJson(res, status, body);
      } catch {
        try { res.destroy(); } catch {}
      }
    }
  }

  const server = http.createServer(handler);
  server.relayConfig = { host, port, home, publicUrl };
  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    const server = createRelay();
    const { host, port } = server.relayConfig;
    server.on('error', (err) => {
      console.error('vmaker relay 启动失败：' + (err && err.message ? err.message : '未知错误'));
      process.exitCode = 1;
    });
    server.listen(port, host, () => {
      console.log('vmaker relay 监听 http://' + host + ':' + port);
    });
  } catch (err) {
    console.error('vmaker relay 启动失败：' + (err && err.message ? err.message : '未知错误'));
    process.exitCode = 1;
  }
}
