import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export const MAX_SHARE_BYTES = 1024 * 1024 * 1024;
export const MAX_CATALOG_BYTES = 300 * 1024 * 1024;
export const CATALOG_MAX_BYTES = MAX_CATALOG_BYTES;
export const CREDIT_TIERS = [0, 10, 30, 50, 100, 200];

const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const GLB_CHUNK_JSON = 0x4e4f534a;
const MAX_GLB_JSON_BYTES = 32 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const FILE_NAME_RE = /^[A-Za-z0-9_-]{8,64}$/;

function fail(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function randomId(bytes = 12) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function normalizeEmail(actor) {
  if (!actor || typeof actor.email !== 'string') return null;
  const email = actor.email.trim().toLowerCase();
  return email || null;
}

function requireLoggedIn(actor) {
  const email = normalizeEmail(actor);
  if (!email) throw fail(401, 'UNAUTHENTICATED', 'authentication required');
  return email;
}

function requireMember(actor) {
  const email = requireLoggedIn(actor);
  if (!actor || typeof actor.teamId !== 'string' || !actor.teamId.trim()) {
    throw fail(403, 'NO_TEAM', 'team membership required');
  }
  if (actor.active !== true) throw fail(403, 'TEAM_INACTIVE', 'team is not active');
  return { email, teamId: actor.teamId };
}

function requireAdmin(actor) {
  const email = requireLoggedIn(actor);
  if (actor.isAdmin !== true) throw fail(403, 'FORBIDDEN', 'admin only');
  return email;
}

export function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_shares (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      name TEXT NOT NULL,
      size INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      file_name TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS relay_shares_team_idx ON relay_shares (team_id);
    CREATE TABLE IF NOT EXISTS catalog_items (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('model', 'scene')),
      price_cents INTEGER NOT NULL,
      size INTEGER NOT NULL,
      description TEXT NOT NULL,
      file_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      listed INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS catalog_grants (
      item_id TEXT NOT NULL,
      email TEXT NOT NULL,
      granted_at INTEGER NOT NULL,
      PRIMARY KEY (item_id, email)
    );
  `);
  const columns = db.prepare('PRAGMA table_info(catalog_items)').all();
  if (!columns.some((column) => column.name === 'listed')) {
    db.exec('ALTER TABLE catalog_items ADD COLUMN listed INTEGER NOT NULL DEFAULT 1');
  }
  if (!columns.some((column) => column.name === 'tags')) {
    db.exec("ALTER TABLE catalog_items ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
  }
  if (!columns.some((column) => column.name === 'scene_name')) {
    db.exec("ALTER TABLE catalog_items ADD COLUMN scene_name TEXT NOT NULL DEFAULT ''");
  }
  if (!columns.some((column) => column.name === 'credits_cost')) {
    db.exec('ALTER TABLE catalog_items ADD COLUMN credits_cost INTEGER');
  }
  if (!columns.some((column) => column.name === 'author_email')) {
    db.exec("ALTER TABLE catalog_items ADD COLUMN author_email TEXT NOT NULL DEFAULT ''");
  }
  if (!columns.some((column) => column.name === 'm4_score')) {
    db.exec('ALTER TABLE catalog_items ADD COLUMN m4_score REAL');
  }
  const hasUsers = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get();
  if (hasUsers) {
    const uCols = db.prepare('PRAGMA table_info(users)').all();
    if (!uCols.some((c) => c.name === 'credits')) {
      db.exec('ALTER TABLE users ADD COLUMN credits INTEGER NOT NULL DEFAULT 100');
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS credit_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      delta INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      reason TEXT NOT NULL,
      item_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
  `);
}

const CATALOG_KINDS = new Set(['model', 'scene']);
const CREDIT_TIER_SET = new Set(CREDIT_TIERS);

export function normalizeTags(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw fail(400, 'INVALID_PARAMS', 'tags must be an array');
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') throw fail(400, 'INVALID_PARAMS', 'each tag must be a string');
    const clean = entry.trim();
    if (!clean) continue;
    if (clean.length > 24 || /[\u0000-\u001f\u007f]/.test(clean)) {
      throw fail(400, 'INVALID_PARAMS', 'tag is invalid or too long');
    }
    if (!out.includes(clean)) out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

export function normalizeOptionalText(raw, label, maxLength) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw fail(400, 'INVALID_PARAMS', `${label} must be a string`);
  const clean = raw.trim();
  if (clean.length > maxLength || /[\u0000-\u001f\u007f]/.test(clean)) {
    throw fail(400, 'INVALID_PARAMS', `${label} is invalid or too long`);
  }
  return clean;
}

export function parseCreditsCost(value, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw fail(400, 'INVALID_PARAMS', 'creditsCost is required');
    return null;
  }
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(num) || !CREDIT_TIER_SET.has(num)) {
    throw fail(400, 'INVALID_PARAMS', `creditsCost must be one of ${CREDIT_TIERS.join(', ')}`);
  }
  return num;
}

export function parseM4Score(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 1 || num > 10) {
    throw fail(400, 'INVALID_PARAMS', 'm4Score must be between 1 and 10');
  }
  return Math.round(num * 10) / 10;
}

export function cleanCatalogText(value, label, maxLength) {
  if (typeof value !== 'string') throw fail(400, 'INVALID_PARAMS', `${label} is required`);
  const text = value.trim();
  if (!text) throw fail(400, 'INVALID_PARAMS', `${label} is required`);
  if (text.length > maxLength) throw fail(400, 'INVALID_PARAMS', `${label} is too long`);
  if (/[\u0000-\u001f\u007f]/.test(text)) throw fail(400, 'INVALID_PARAMS', `${label} contains control characters`);
  return text;
}

export function parseCatalogPrice(value) {
  const text = typeof value === 'number' ? String(value) : String(value ?? '');
  if (!/^[1-9]\d*$/.test(text.trim())) {
    throw fail(400, 'INVALID_PARAMS', 'priceCents must be a positive integer');
  }
  const price = Number(text.trim());
  if (!Number.isSafeInteger(price) || price <= 0) {
    throw fail(400, 'INVALID_PARAMS', 'priceCents must be a positive integer');
  }
  return price;
}

export function normalizeCatalogMetadata(params, { allowCreditPricing = false } = {}) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw fail(400, 'INVALID_PARAMS', 'params object required');
  }
  const { kind, name, description, priceCents, tags, sceneName, creditsCost, m4Score } = params;
  if (!CATALOG_KINDS.has(kind)) throw fail(400, 'INVALID_PARAMS', 'kind must be model or scene');
  const cleanName = cleanCatalogText(name, 'name', 120);
  const cleanDescription = cleanCatalogText(description, 'description', 2000);
  const parsedCredits = parseCreditsCost(creditsCost, allowCreditPricing);
  const price = allowCreditPricing
    ? (priceCents !== undefined ? parseCatalogPrice(priceCents) : Math.max(0, parsedCredits * 10))
    : parseCatalogPrice(priceCents);
  const cleanTags = normalizeTags(tags);
  const cleanSceneName = normalizeOptionalText(sceneName, 'sceneName', 60);
  const cleanScore = parseM4Score(m4Score);
  return {
    kind,
    name: cleanName,
    description: cleanDescription,
    priceCents: price,
    tags: cleanTags,
    sceneName: cleanSceneName,
    creditsCost: parsedCredits,
    m4Score: cleanScore,
  };
}

export function prepareStorage(home) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) {
    throw new Error('home must be an absolute path');
  }
  const root = path.join(home, 'files');
  const dirs = {
    root,
    shares: path.join(root, 'shares'),
    catalog: path.join(root, 'catalog'),
    tmp: path.join(root, 'tmp'),
  };
  for (const dir of Object.values(dirs)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dirs;
}

async function readExact(handle, buffer, position) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
    if (bytesRead <= 0) throw fail(422, 'INVALID_GLB', 'unexpected end of GLB file');
    offset += bytesRead;
  }
}

async function writeAll(handle, buffer, position) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, position + offset);
    if (bytesWritten <= 0) throw new Error('short write');
    offset += bytesWritten;
  }
}

export async function validateGlbHandle(handle, size) {
  if (!Number.isSafeInteger(size) || size <= 0) throw fail(422, 'INVALID_GLB', 'empty GLB file');
  if (size > MAX_CATALOG_BYTES) throw fail(413, 'TOO_LARGE', 'GLB exceeds 300 MiB limit');
  if (size < 20) throw fail(422, 'INVALID_GLB', 'file too small to be GLB');

  const header = Buffer.alloc(12);
  await readExact(handle, header, 0);
  const magic = header.readUInt32LE(0);
  const version = header.readUInt32LE(4);
  const declaredLength = header.readUInt32LE(8);
  if (magic !== GLB_MAGIC) throw fail(422, 'INVALID_GLB', 'invalid GLB magic');
  if (version !== GLB_VERSION) throw fail(422, 'INVALID_GLB', 'unsupported GLB version');
  if (declaredLength !== size) throw fail(422, 'INVALID_GLB', 'GLB length header does not match file size');

  let offset = 12;
  let first = true;
  while (offset < size) {
    if (offset + 8 > size) throw fail(422, 'INVALID_GLB', 'truncated GLB chunk header');
    const chunkHead = Buffer.alloc(8);
    await readExact(handle, chunkHead, offset);
    const chunkLength = chunkHead.readUInt32LE(0);
    const chunkType = chunkHead.readUInt32LE(4);
    if ((chunkLength % 4) !== 0) throw fail(422, 'INVALID_GLB', 'GLB chunk is not 4-byte aligned');
    if (offset + 8 + chunkLength > size) throw fail(422, 'INVALID_GLB', 'GLB chunk exceeds file length');
    if (first) {
      if (chunkType !== GLB_CHUNK_JSON) throw fail(422, 'INVALID_GLB', 'first GLB chunk must be JSON');
      if (chunkLength === 0) throw fail(422, 'INVALID_GLB', 'empty GLB JSON chunk');
      if (chunkLength > MAX_GLB_JSON_BYTES) throw fail(422, 'INVALID_GLB', 'GLB JSON chunk too large');
      const jsonBuf = Buffer.alloc(chunkLength);
      await readExact(handle, jsonBuf, offset + 8);
      let parsed;
      try {
        parsed = JSON.parse(jsonBuf.toString('utf8').trim());
      } catch {
        throw fail(422, 'INVALID_GLB', 'GLB JSON chunk is not valid JSON');
      }
      if (!parsed || typeof parsed !== 'object' || !parsed.asset || typeof parsed.asset.version !== 'string' || !parsed.asset.version.startsWith('2')) {
        throw fail(422, 'INVALID_GLB', 'GLB JSON chunk missing glTF 2.x asset version');
      }
      first = false;
    }
    offset += 8 + chunkLength;
  }
  if (first) throw fail(422, 'INVALID_GLB', 'GLB has no chunks');
  return { size, declaredLength };
}

export async function validateGlbFile(filePath) {
  let handle;
  try {
    handle = await fsp.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (err) {
    if (err && err.code === 'ENOENT') throw fail(404, 'FILE_NOT_FOUND', 'GLB file not found');
    if (err && err.code === 'ELOOP') throw fail(400, 'INVALID_FILE', 'symlinks are not allowed');
    throw err;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw fail(400, 'INVALID_FILE', 'GLB path is not a regular file');
    if (st.size > MAX_CATALOG_BYTES) throw fail(413, 'TOO_LARGE', 'GLB exceeds 300 MiB limit');
    return await validateGlbHandle(handle, st.size);
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function publishItem({
  db, home, kind, name, description, priceCents, file,
  tags, sceneName, creditsCost, authorEmail, m4Score, allowCreditPricing = false,
}) {
  if (!db) throw new Error('db is required');
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw new Error('home must be an absolute path');
  const clean = normalizeCatalogMetadata(
    { kind, name, description, priceCents, tags, sceneName, creditsCost, m4Score },
    { allowCreditPricing },
  );
  const cleanName = clean.name;
  const cleanDescription = clean.description;
  const price = clean.priceCents;
  const cleanAuthor = typeof authorEmail === 'string' ? authorEmail.trim().toLowerCase() : '';
  if (typeof file !== 'string' || !file.trim()) throw fail(400, 'INVALID_PARAMS', 'GLB file path is required');

  ensureSchema(db);
  const dirs = prepareStorage(home);
  const sourcePath = path.resolve(file);
  const { size } = await validateGlbFile(sourcePath);
  if (size > MAX_CATALOG_BYTES) throw fail(413, 'TOO_LARGE', 'GLB exceeds 300 MiB limit');

  const id = randomId();
  const fileName = randomId(24);
  const finalPath = path.join(dirs.catalog, fileName);
  const tmpPath = path.join(dirs.tmp, fileName);
  let src = null;
  let dst = null;
  let copied = 0;
  try {
    src = await fsp.open(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = await src.stat();
    if (!st.isFile()) throw fail(400, 'INVALID_FILE', 'GLB path is not a regular file');
    if (st.size > MAX_CATALOG_BYTES) throw fail(413, 'TOO_LARGE', 'GLB exceeds 300 MiB limit');
    if (st.size < 20) throw fail(422, 'INVALID_GLB', 'file too small to be GLB');
    dst = await fsp.open(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600
    );
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    let readOffset = 0;
    while (readOffset < size) {
      const { bytesRead } = await src.read(buf, 0, Math.min(buf.length, size - readOffset), readOffset);
      if (bytesRead <= 0) throw fail(500, 'FILE_CHANGED', 'source GLB changed during publish');
      await writeAll(dst, buf.subarray(0, bytesRead), readOffset);
      readOffset += bytesRead;
      position += bytesRead;
    }
    const extra = await src.read(Buffer.alloc(1), 0, 1, size);
    if (extra.bytesRead > 0) throw fail(500, 'FILE_CHANGED', 'source GLB changed during publish');
    await dst.close();
    dst = null;
    copied = position;
    if (copied !== size) throw fail(500, 'FILE_CHANGED', 'source GLB changed during publish');
    await src.close();
    src = null;
    await fsp.rename(tmpPath, finalPath);
  } catch (err) {
    if (src) await src.close().catch(() => {});
    if (dst) await dst.close().catch(() => {});
    await fsp.unlink(tmpPath).catch(() => {});
    await fsp.unlink(finalPath).catch(() => {});
    throw err;
  }

  const createdAt = Date.now();
  try {
    db.prepare(
      'INSERT INTO catalog_items (id, name, kind, price_cents, size, description, file_name, created_at, tags, scene_name, credits_cost, author_email, m4_score) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      id, cleanName, kind, price, size, cleanDescription, fileName, createdAt,
      JSON.stringify(clean.tags), clean.sceneName, clean.creditsCost, cleanAuthor, clean.m4Score,
    );
    if (cleanAuthor) {
      db.prepare('INSERT OR IGNORE INTO catalog_grants (item_id, email, granted_at) VALUES (?, ?, ?)').run(id, cleanAuthor, createdAt);
    }
  } catch (err) {
    await fsp.unlink(finalPath).catch(() => {});
    throw err;
  }
  const out = { id, name: cleanName, kind, priceCents: price, size, description: cleanDescription };
  if (clean.tags.length) out.tags = clean.tags;
  if (clean.sceneName) out.sceneName = clean.sceneName;
  if (clean.creditsCost !== null) out.creditsCost = clean.creditsCost;
  if (cleanAuthor) out.authorEmail = cleanAuthor;
  if (clean.m4Score !== null) out.m4Score = clean.m4Score;
  return out;
}

async function openStoredFile(filePath, expectedSize) {
  let handle;
  try {
    handle = await fsp.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ELOOP' || err.code === 'ENOTDIR')) {
      throw fail(404, 'FILE_NOT_FOUND', 'stored file not found');
    }
    throw err;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw fail(404, 'FILE_NOT_FOUND', 'stored file not found');
    if (expectedSize !== undefined && st.size !== expectedSize) {
      throw fail(500, 'FILE_CORRUPTED', 'stored file size mismatch');
    }
    return handle;
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

async function streamFile(res, handle, size, contentType) {
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(size),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  const stream = handle.createReadStream({ autoClose: true });
  try {
    await pipeline(stream, res);
  } catch (err) {
    res.destroy();
    throw err;
  }
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw fail(400, 'BAD_REQUEST', 'invalid identifier encoding');
  }
}

function cleanShareName(raw) {
  if (raw == null) throw fail(400, 'BAD_REQUEST', 'name is required');
  const name = raw.trim();
  if (!name || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw fail(400, 'BAD_REQUEST', 'invalid share name');
  }
  return name;
}

export function createFiles({ db, home }) {
  if (!db) throw new Error('db is required');
  ensureSchema(db);
  const dirs = prepareStorage(home);

  function list(teamId) {
    if (typeof teamId !== 'string' || !teamId.trim()) throw fail(400, 'BAD_REQUEST', 'teamId is required');
    const rows = db.prepare(
      'SELECT id, name, size, created_at FROM relay_shares WHERE team_id = ? ORDER BY created_at DESC, id DESC'
    ).all(teamId);
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      size: Number(row.size),
      createdAt: Number(row.created_at),
    }));
  }

  function isListed(row) {
    return row.listed === undefined || row.listed === null ? true : Boolean(row.listed);
  }

  function formatCatalogRow(row, own, listed) {
    const item = {
      id: row.id,
      name: row.name,
      kind: row.kind,
      priceCents: Number(row.price_cents),
      size: Number(row.size),
      description: row.description,
      owned: own,
      listed,
    };
    let parsedTags = [];
    if (typeof row.tags === 'string' && row.tags) {
      try {
        const arr = JSON.parse(row.tags);
        if (Array.isArray(arr)) parsedTags = arr.filter((t) => typeof t === 'string' && t.trim());
      } catch {}
    }
    if (parsedTags.length) item.tags = parsedTags;
    if (typeof row.scene_name === 'string' && row.scene_name.trim()) item.sceneName = row.scene_name.trim();
    if (row.credits_cost !== undefined && row.credits_cost !== null) item.creditsCost = Number(row.credits_cost);
    if (typeof row.author_email === 'string' && row.author_email.trim()) item.authorEmail = row.author_email.trim();
    if (row.m4_score !== undefined && row.m4_score !== null) item.m4Score = Number(row.m4_score);
    return item;
  }

  async function catalog(_params, actor) {
    const rows = db.prepare(
      'SELECT id, name, kind, price_cents, size, description, listed, tags, scene_name, credits_cost, author_email, m4_score FROM catalog_items ORDER BY created_at ASC, id ASC'
    ).all();
    const email = normalizeEmail(actor);
    const isAdmin = Boolean(actor && actor.isAdmin === true);
    const owned = new Set();
    if (email) {
      const grants = db.prepare('SELECT item_id FROM catalog_grants WHERE email = ?').all(email);
      for (const grant of grants) owned.add(grant.item_id);
    }
    const items = [];
    for (const row of rows) {
      const listed = isListed(row);
      const own = owned.has(row.id) || (Boolean(email) && row.author_email === email);
      if (!isAdmin && !listed && !own) continue;
      items.push(formatCatalogRow(row, own, listed));
    }
    return { items };
  }

  async function getCredits(actor) {
    const email = requireLoggedIn(actor);
    const row = db.prepare('SELECT credits FROM users WHERE lower(email) = ? LIMIT 1').get(email);
    const credits = row ? Number(row.credits ?? 0) : 0;
    const ledger = db.prepare(
      'SELECT id, delta, balance_after, reason, item_id, created_at FROM credit_ledger WHERE lower(email) = ? ORDER BY id DESC LIMIT 20'
    ).all(email).map((r) => ({
      id: Number(r.id),
      delta: Number(r.delta),
      balanceAfter: Number(r.balance_after),
      reason: r.reason,
      itemId: r.item_id || '',
      createdAt: Number(r.created_at),
    }));
    return { credits, tiers: CREDIT_TIERS, ledger };
  }

  async function redeemCatalogItem(params, actor) {
    const email = requireLoggedIn(actor);
    if (!params || typeof params !== 'object') throw fail(400, 'INVALID_PARAMS', 'params object required');
    const { itemId } = params;
    if (typeof itemId !== 'string' || !ID_RE.test(itemId)) throw fail(400, 'INVALID_PARAMS', 'itemId is required');
    db.exec('BEGIN IMMEDIATE');
    try {
      const user = db.prepare('SELECT id, email, credits FROM users WHERE lower(email) = ? LIMIT 1').get(email);
      if (!user) throw fail(404, 'USER_NOT_FOUND', 'registered user not found');
      const item = db.prepare(
        'SELECT id, name, listed, credits_cost, author_email FROM catalog_items WHERE id = ?'
      ).get(itemId);
      if (!item) throw fail(404, 'ITEM_NOT_FOUND', 'catalog item not found');
      const existingGrant = db.prepare(
        'SELECT 1 AS granted FROM catalog_grants WHERE item_id = ? AND email = ?'
      ).get(itemId, email);
      if (existingGrant || item.author_email === email) {
        db.exec('COMMIT');
        return { ok: true, credits: Number(user.credits ?? 0), alreadyOwned: true };
      }
      if (!isListed(item)) throw fail(409, 'ITEM_UNLISTED', 'catalog item is not listed');
      if (item.credits_cost === undefined || item.credits_cost === null) {
        throw fail(409, 'NOT_CREDIT_ITEM', '该素材需联系平台管理员线下开通，暂不支持积分兑换');
      }
      const cost = Number(item.credits_cost);
      const currentCredits = Number(user.credits ?? 0);
      if (cost > 0 && currentCredits < cost) {
        throw fail(402, 'INSUFFICIENT_CREDITS', `积分不足：当前余额 ${currentCredits} 积分，需要 ${cost} 积分。`);
      }
      const nextCredits = currentCredits - cost;
      const ts = Date.now();
      if (cost > 0) {
        db.prepare('UPDATE users SET credits = ? WHERE id = ?').run(nextCredits, user.id);
        db.prepare(
          'INSERT INTO credit_ledger (email, delta, balance_after, reason, item_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(email, -cost, nextCredits, `兑换 3D 素材「${item.name}」`, itemId, ts);
        const author = typeof item.author_email === 'string' ? item.author_email.trim().toLowerCase() : '';
        if (author && author !== email) {
          const reward = Math.max(1, Math.floor(cost * 0.7));
          const authorRow = db.prepare('SELECT id, credits FROM users WHERE lower(email) = ? LIMIT 1').get(author);
          if (authorRow) {
            const nextAuthorCredits = Number(authorRow.credits ?? 0) + reward;
            db.prepare('UPDATE users SET credits = ? WHERE id = ?').run(nextAuthorCredits, authorRow.id);
            db.prepare(
              'INSERT INTO credit_ledger (email, delta, balance_after, reason, item_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
            ).run(author, reward, nextAuthorCredits, `作品「${item.name}」被兑换分成`, itemId, ts);
          }
        }
      }
      db.prepare('INSERT OR IGNORE INTO catalog_grants (item_id, email, granted_at) VALUES (?, ?, ?)').run(itemId, email, ts);
      db.exec('COMMIT');
      return { ok: true, credits: nextCredits, alreadyOwned: false };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  async function adminCredits(params, actor) {
    requireAdmin(actor);
    if (!params || typeof params !== 'object') throw fail(400, 'INVALID_PARAMS', 'params object required');
    const rawEmail = typeof params.email === 'string' ? params.email.trim().toLowerCase() : '';
    if (!rawEmail) throw fail(400, 'INVALID_PARAMS', 'email is required');
    const delta = Number(params.delta);
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1_000_000) {
      throw fail(400, 'INVALID_PARAMS', 'delta must be a non-zero integer within ±1,000,000');
    }
    const reason = normalizeOptionalText(params.reason, 'reason', 120) || (delta > 0 ? '管理员积分充值' : '管理员积分扣减');
    db.exec('BEGIN IMMEDIATE');
    try {
      const user = db.prepare('SELECT id, credits FROM users WHERE lower(email) = ? LIMIT 1').get(rawEmail);
      if (!user) throw fail(404, 'USER_NOT_FOUND', 'registered user not found');
      const next = Math.max(0, Number(user.credits ?? 0) + delta);
      db.prepare('UPDATE users SET credits = ? WHERE id = ?').run(next, user.id);
      db.prepare(
        'INSERT INTO credit_ledger (email, delta, balance_after, reason, item_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(rawEmail, delta, next, reason, '', Date.now());
      db.exec('COMMIT');
      return { ok: true, credits: next };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  async function adminGrant(params, actor) {
    requireAdmin(actor);
    if (!params || typeof params !== 'object') throw fail(400, 'INVALID_PARAMS', 'params object required');
    const { email: rawEmail, itemId, enabled } = params;
    if (typeof rawEmail !== 'string' || !rawEmail.trim()) throw fail(400, 'INVALID_PARAMS', 'email is required');
    if (typeof itemId !== 'string' || !ID_RE.test(itemId)) throw fail(400, 'INVALID_PARAMS', 'itemId is required');
    if (typeof enabled !== 'boolean') throw fail(400, 'INVALID_PARAMS', 'enabled must be boolean');
    const email = rawEmail.trim().toLowerCase();
    const user = db.prepare('SELECT email FROM users WHERE lower(email) = ? LIMIT 1').get(email);
    if (!user) throw fail(404, 'USER_NOT_FOUND', 'registered user not found');
    const item = db.prepare('SELECT id, listed FROM catalog_items WHERE id = ?').get(itemId);
    if (!item) throw fail(404, 'ITEM_NOT_FOUND', 'catalog item not found');
    if (enabled) {
      const existing = db.prepare(
        'SELECT 1 AS granted FROM catalog_grants WHERE item_id = ? AND email = ?'
      ).get(itemId, email);
      if (!isListed(item) && !existing) {
        throw fail(409, 'ITEM_UNLISTED', 'catalog item is not listed');
      }
      db.prepare(
        'INSERT OR IGNORE INTO catalog_grants (item_id, email, granted_at) VALUES (?, ?, ?)'
      ).run(itemId, email, Date.now());
    } else {
      db.prepare('DELETE FROM catalog_grants WHERE item_id = ? AND email = ?').run(itemId, email);
    }
    return { ok: true };
  }

  async function adminEdit(params, actor) {
    requireAdmin(actor);
    if (!params || typeof params !== 'object') throw fail(400, 'INVALID_PARAMS', 'params object required');
    const { itemId } = params;
    if (typeof itemId !== 'string' || !ID_RE.test(itemId)) throw fail(400, 'INVALID_PARAMS', 'itemId is required');
    const clean = normalizeCatalogMetadata(params);
    const item = db.prepare('SELECT id FROM catalog_items WHERE id = ?').get(itemId);
    if (!item) throw fail(404, 'ITEM_NOT_FOUND', 'catalog item not found');
    db.prepare(
      'UPDATE catalog_items SET name = ?, kind = ?, price_cents = ?, description = ? WHERE id = ?'
    ).run(clean.name, clean.kind, clean.priceCents, clean.description, itemId);
    return { ok: true };
  }

  async function adminListing(params, actor) {
    requireAdmin(actor);
    if (!params || typeof params !== 'object') throw fail(400, 'INVALID_PARAMS', 'params object required');
    const { itemId, listed } = params;
    if (typeof itemId !== 'string' || !ID_RE.test(itemId)) throw fail(400, 'INVALID_PARAMS', 'itemId is required');
    if (typeof listed !== 'boolean') throw fail(400, 'INVALID_PARAMS', 'listed must be boolean');
    const item = db.prepare('SELECT id FROM catalog_items WHERE id = ?').get(itemId);
    if (!item) throw fail(404, 'ITEM_NOT_FOUND', 'catalog item not found');
    db.prepare('UPDATE catalog_items SET listed = ? WHERE id = ?').run(listed ? 1 : 0, itemId);
    return { ok: true };
  }

  async function rpc(method, params, actor) {
    if (typeof method !== 'string') throw fail(400, 'INVALID_REQUEST', 'method must be a string');
    if (method === 'team.catalog') return catalog(params, actor);
    if (method === 'team.credits') return getCredits(actor);
    if (method === 'team.catalog.redeem') return redeemCatalogItem(params, actor);
    if (method === 'team.admin.grant') return adminGrant(params, actor);
    if (method === 'team.admin.edit') return adminEdit(params, actor);
    if (method === 'team.admin.listing') return adminListing(params, actor);
    if (method === 'team.admin.credits') return adminCredits(params, actor);
    throw fail(404, 'METHOD_NOT_FOUND', 'unknown file rpc method');
  }

  function parseCatalogMeta(header, opts = {}) {
    if (typeof header !== 'string' || !header.trim()) {
      throw fail(400, 'INVALID_PARAMS', 'X-Vmaker-Meta is required');
    }
    const encoded = header.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
      throw fail(400, 'INVALID_PARAMS', 'X-Vmaker-Meta must be base64url encoded');
    }
    let meta;
    try {
      meta = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      throw fail(400, 'INVALID_PARAMS', 'X-Vmaker-Meta must be base64url encoded JSON');
    }
    return normalizeCatalogMetadata(meta, opts);
  }

  async function uploadCatalog(req, actor, { creatorShare = false } = {}) {
    const email = creatorShare ? requireLoggedIn(actor) : requireAdmin(actor);
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/octet-stream') {
      throw fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/octet-stream');
    }
    const meta = parseCatalogMeta(req.headers['x-vmaker-meta'], { allowCreditPricing: creatorShare });
    const lengthHeader = req.headers['content-length'];
    if (lengthHeader === undefined) throw fail(411, 'LENGTH_REQUIRED', 'Content-Length is required');
    const lengthText = String(lengthHeader).trim();
    if (!/^\d+$/.test(lengthText)) throw fail(400, 'BAD_REQUEST', 'invalid Content-Length');
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length)) throw fail(400, 'BAD_REQUEST', 'invalid Content-Length');
    if (length <= 0) throw fail(400, 'EMPTY_FILE', 'empty upload');
    if (length > MAX_CATALOG_BYTES) throw fail(413, 'TOO_LARGE', 'GLB exceeds 300 MiB limit');

    const tmpPath = path.join(dirs.tmp, randomId(24));
    let handle = null;
    try {
      handle = await fsp.open(
        tmpPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o600
      );
      let received = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (received + buf.length > length) {
          throw fail(413, 'SIZE_MISMATCH', 'body exceeds declared Content-Length');
        }
        if (buf.length > 0) await writeAll(handle, buf, received);
        received += buf.length;
      }
      if (received !== length) throw fail(400, 'SIZE_MISMATCH', 'body length does not match Content-Length');
      await handle.close();
      handle = null;
      const item = await publishItem({
        db,
        home,
        kind: meta.kind,
        name: meta.name,
        description: meta.description,
        priceCents: meta.priceCents,
        tags: meta.tags,
        sceneName: meta.sceneName,
        creditsCost: meta.creditsCost,
        m4Score: meta.m4Score,
        authorEmail: creatorShare ? email : '',
        allowCreditPricing: creatorShare,
        file: tmpPath,
      });
      return {
        item: {
          ...item,
          listed: true,
          owned: creatorShare,
        },
      };
    } finally {
      if (handle) await handle.close().catch(() => {});
      await fsp.unlink(tmpPath).catch(() => {});
    }
  }

  async function uploadShare(req, url, actor) {
    const { teamId } = requireMember(actor);
    const name = cleanShareName(url.searchParams.get('name'));
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/octet-stream') {
      throw fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/octet-stream');
    }
    const lengthHeader = req.headers['content-length'];
    if (lengthHeader === undefined) throw fail(411, 'LENGTH_REQUIRED', 'Content-Length is required');
    const lengthText = String(lengthHeader).trim();
    if (!/^\d+$/.test(lengthText)) throw fail(400, 'BAD_REQUEST', 'invalid Content-Length');
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length)) throw fail(400, 'BAD_REQUEST', 'invalid Content-Length');
    if (length <= 0) throw fail(400, 'EMPTY_FILE', 'empty upload');
    if (length > MAX_SHARE_BYTES) throw fail(413, 'TOO_LARGE', 'upload exceeds 1 GiB limit');

    const id = randomId();
    const fileName = randomId(24);
    const finalPath = path.join(dirs.shares, fileName);
    const tmpPath = path.join(dirs.tmp, fileName);
    let handle = null;
    try {
      handle = await fsp.open(
        tmpPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o600
      );
      let received = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (received + buf.length > length) {
          throw fail(413, 'SIZE_MISMATCH', 'body exceeds declared Content-Length');
        }
        if (buf.length > 0) await writeAll(handle, buf, received);
        received += buf.length;
      }
      if (received !== length) throw fail(400, 'SIZE_MISMATCH', 'body length does not match Content-Length');
      await handle.close();
      handle = null;
      await fsp.rename(tmpPath, finalPath);
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      await fsp.unlink(tmpPath).catch(() => {});
      await fsp.unlink(finalPath).catch(() => {});
      throw err;
    }

    const createdAt = Date.now();
    try {
      db.prepare(
        'INSERT INTO relay_shares (id, team_id, name, size, created_at, file_name) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(id, teamId, name, length, createdAt, fileName);
    } catch (err) {
      await fsp.unlink(finalPath).catch(() => {});
      throw err;
    }
    return { ok: true };
  }

  async function downloadShare(shareId, res, actor) {
    const { teamId } = requireMember(actor);
    if (!ID_RE.test(shareId)) throw fail(404, 'SHARE_NOT_FOUND', 'share not found');
    const row = db.prepare(
      'SELECT id, team_id, size, file_name FROM relay_shares WHERE id = ?'
    ).get(shareId);
    if (!row) throw fail(404, 'SHARE_NOT_FOUND', 'share not found');
    if (row.team_id !== teamId) throw fail(403, 'FORBIDDEN', 'share belongs to another team');
    if (!FILE_NAME_RE.test(row.file_name)) throw fail(500, 'FILE_CORRUPTED', 'invalid stored file reference');
    const handle = await openStoredFile(path.join(dirs.shares, row.file_name), Number(row.size));
    await streamFile(res, handle, Number(row.size), 'application/octet-stream');
  }

  async function downloadCatalog(itemId, res, actor) {
    const email = requireLoggedIn(actor);
    if (!ID_RE.test(itemId)) throw fail(404, 'ITEM_NOT_FOUND', 'catalog item not found');
    const item = db.prepare(
      'SELECT id, size, file_name FROM catalog_items WHERE id = ?'
    ).get(itemId);
    if (!item) throw fail(404, 'ITEM_NOT_FOUND', 'catalog item not found');
    const grant = db.prepare(
      'SELECT 1 AS granted FROM catalog_grants WHERE item_id = ? AND email = ?'
    ).get(itemId, email);
    if (!grant) throw fail(403, 'NOT_PURCHASED', 'item is not purchased');
    if (!FILE_NAME_RE.test(item.file_name)) throw fail(500, 'FILE_CORRUPTED', 'invalid stored file reference');
    const handle = await openStoredFile(path.join(dirs.catalog, item.file_name), Number(item.size));
    try {
      await validateGlbHandle(handle, Number(item.size));
    } catch (err) {
      await handle.close().catch(() => {});
      throw fail(500, 'FILE_CORRUPTED', err instanceof Error ? err.message : 'stored GLB failed validation');
    }
    await streamFile(res, handle, Number(item.size), 'model/gltf-binary');
  }

  async function serve(req, res, actor) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://relay.local');
    } catch {
      return false;
    }
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'PUT' && url.pathname === '/v1/shares') {
      const result = await uploadShare(req, url, actor);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(JSON.stringify({ ok: true, result }))),
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: true, result }));
      return true;
    }
    if (method === 'PUT' && (url.pathname === '/v1/catalog' || url.pathname === '/v1/catalog/share')) {
      const result = await uploadCatalog(req, actor, { creatorShare: url.pathname === '/v1/catalog/share' });
      const payload = Buffer.from(JSON.stringify({ ok: true, result }), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(payload.length),
        'Cache-Control': 'no-store',
      });
      res.end(payload);
      return true;
    }
    if (method === 'GET') {
      const shareMatch = /^\/v1\/shares\/([^/]+)$/.exec(url.pathname);
      if (shareMatch) {
        await downloadShare(decodeSegment(shareMatch[1]), res, actor);
        return true;
      }
      const catalogMatch = /^\/v1\/catalog\/([^/]+)$/.exec(url.pathname);
      if (catalogMatch) {
        await downloadCatalog(decodeSegment(catalogMatch[1]), res, actor);
        return true;
      }
    }
    return false;
  }

  return { list, rpc, serve };
}
