import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRelay } from './index.mjs';

const QA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vmaker-relay-catalog-admin-'));
after(() => fs.rmSync(QA_ROOT, { recursive: true, force: true }));

function makeGlb(tag = 'model') {
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0', generator: tag } }), 'utf8');
  const paddedLen = Math.ceil(json.length / 4) * 4;
  const chunk = Buffer.alloc(paddedLen, 0x20);
  json.copy(chunk);
  const total = 12 + 8 + paddedLen;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(paddedLen, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  chunk.copy(out, 20);
  return out;
}

async function startRelay(t, options = {}) {
  const dir = options.home ?? fs.mkdtempSync(path.join(QA_ROOT, 'case-'));
  const opts = {
    home: dir,
    host: '127.0.0.1',
    port: 0,
    devMail: true,
    publicUrl: 'http://127.0.0.1:5291',
    admins: 'admin@example.com',
    otpCooldownMs: 0,
    ...options,
  };
  const server = createRelay(opts);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      server.close(finish);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      setTimeout(finish, 1000).unref?.();
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { base, dir, opts };
}

async function rpc(env, method, params = {}, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(env.base + '/v1/rpc', {
    method: 'POST',
    headers,
    body: JSON.stringify({ method, params }),
  });
  let body = null;
  try { body = await response.json(); } catch {}
  return { status: response.status, body };
}

async function registerAndLogin(env, email, phone) {
  const mailDir = path.join(env.dir, 'mail');
  const before = new Set(fs.existsSync(mailDir) ? fs.readdirSync(mailDir) : []);
  const req = await rpc(env, 'team.code', { email, purpose: 'login' });
  assert.equal(req.status, 200, JSON.stringify(req.body));
  const afterFiles = fs.existsSync(mailDir) ? fs.readdirSync(mailDir) : [];
  const fresh = afterFiles.filter((name) => !before.has(name));
  assert.equal(fresh.length, 1);
  const mail = JSON.parse(fs.readFileSync(path.join(mailDir, fresh[0]), 'utf8'));
  const login = await rpc(env, 'team.login', { email, phone, code: mail.code });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { token: login.body.result.token, email: email.trim().toLowerCase() };
}

function putCatalog(env, token, meta, body, extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/octet-stream', ...extraHeaders };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (meta !== undefined && headers['X-Vmaker-Meta'] === undefined) {
    headers['X-Vmaker-Meta'] = Buffer.from(JSON.stringify(meta), 'utf8').toString('base64url');
  }
  return fetch(env.base + '/v1/catalog', { method: 'PUT', headers, body });
}

test('catalog admin: old db migration, upload, edit, listing visibility, purchase and download rules', async (t) => {
  const legacyDir = fs.mkdtempSync(path.join(QA_ROOT, 'legacy-'));
  const legacyGlb = makeGlb('legacy');
  const catalogDir = path.join(legacyDir, 'files', 'catalog');
  fs.mkdirSync(catalogDir, { recursive: true });
  const legacyFile = path.join(catalogDir, 'catalogitem01');
  fs.writeFileSync(legacyFile, legacyGlb, { mode: 0o600 });
  // 旧库：catalog_items 没有 listed 列，也没有默认值。
  const oldDb = new DatabaseSync(path.join(legacyDir, 'relay.sqlite'));
  try {
    oldDb.exec("CREATE TABLE catalog_items (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('model', 'scene')), price_cents INTEGER NOT NULL, size INTEGER NOT NULL, description TEXT NOT NULL, file_name TEXT NOT NULL, created_at INTEGER NOT NULL)");
    oldDb.prepare('INSERT INTO catalog_items (id, name, kind, price_cents, size, description, file_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('catalogitem01', 'Legacy Model', 'model', 19900, legacyGlb.length, 'legacy item', 'catalogitem01', Date.now());
  } finally {
    oldDb.close();
  }
  const env = await startRelay(t, { files: null, home: legacyDir });

  const admin = await registerAndLogin(env, 'ADMIN@example.com', '13800138101');
  const buyer = await registerAndLogin(env, 'buyer@example.com', '13800138102');
  const later = await registerAndLogin(env, 'later@example.com', '13800138103');
  const member = await registerAndLogin(env, 'member@example.com', '13800138104');

  const migrateDb = new DatabaseSync(path.join(env.dir, 'relay.sqlite'));
  try {
    const cols = migrateDb.prepare('PRAGMA table_info(catalog_items)').all();
    assert.ok(cols.some((c) => c.name === 'listed'));
    const row = migrateDb.prepare('SELECT listed FROM catalog_items WHERE id = ?').get('catalogitem01');
    assert.equal(row.listed, 1);
  } finally {
    migrateDb.close();
  }

  // 旧条目缺省在售。
  const guestBefore = await rpc(env, 'team.catalog', {});
  assert.equal(guestBefore.status, 200);
  assert.deepEqual(guestBefore.body.result.items, [{
    id: 'catalogitem01', name: 'Legacy Model', kind: 'model', priceCents: 19900,
    size: legacyGlb.length, description: 'legacy item', owned: false, listed: true,
  }]);

  // 越权：RPC 拒绝未登录与非管理员。
  assert.equal((await rpc(env, 'team.admin.edit', { itemId: 'catalogitem01', name: 'x', kind: 'model', priceCents: 1, description: 'd' }, member.token)).status, 403);
  assert.equal((await rpc(env, 'team.admin.listing', { itemId: 'catalogitem01', listed: false }, member.token)).body.error.code, 'admin_required');
  assert.equal((await rpc(env, 'team.admin.edit', { itemId: 'catalogitem01', name: 'x', kind: 'model', priceCents: 1, description: 'd' })).status, 401);
  assert.equal((await rpc(env, 'team.admin.listing', { itemId: 'catalogitem01', listed: false })).status, 401);

  // 越权上传：未登录、非管理员和伪造 user 参数均拒绝，且不落盘。
  const tmpDir = path.join(env.dir, 'files', 'tmp');
  const newGlb = makeGlb('uploaded');
  const meta = { name: '  New Scene  ', kind: 'scene', priceCents: 29900, description: '  scene desc  ' };
  const anonUpload = await putCatalog(env, null, meta, newGlb);
  assert.equal(anonUpload.status, 401);
  assert.equal((await anonUpload.json()).ok, false);
  const plainUpload = await putCatalog(env, member.token, meta, newGlb);
  assert.equal(plainUpload.status, 403);
  assert.equal((await plainUpload.json()).ok, false);
  assert.equal((await rpc(env, 'team.catalog', {})).body.result.items.length, 1);
  assert.equal(fs.readdirSync(tmpDir).length, 0);
  assert.equal(fs.readdirSync(catalogDir).length, 1);

  // 上传协议校验：Content-Type、meta、文件与长度。
  const wrongType = await fetch(env.base + '/v1/catalog', {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + admin.token, 'Content-Type': 'application/json', 'X-Vmaker-Meta': 'e30' },
    body: newGlb,
  });
  assert.equal(wrongType.status, 415);
  const badMeta = await putCatalog(env, admin.token, meta, newGlb, { 'X-Vmaker-Meta': '!!not-base64!!' });
  assert.equal(badMeta.status, 400);
  for (const bad of [
    { ...meta, name: '   ' },
    { ...meta, kind: 'video' },
    { ...meta, priceCents: 0 },
    { ...meta, priceCents: 1.5 },
    { ...meta, description: 'bad\u0007desc' },
    { ...meta, name: 'a'.repeat(121) },
  ]) {
    const res = await putCatalog(env, admin.token, bad, newGlb);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.equal((await res.json()).error.code, 'INVALID_PARAMS');
  }
  const corrupt = Buffer.from('not a glb file at all, definitely broken bytes');
  const corruptUpload = await putCatalog(env, admin.token, meta, corrupt);
  assert.equal(corruptUpload.status, 422);
  assert.equal((await corruptUpload.json()).error.code, 'INVALID_GLB');
  assert.equal(fs.readdirSync(tmpDir).length, 0);
  assert.equal((await rpc(env, 'team.catalog', {})).body.result.items.length, 1);

  // 缺少 Content-Length 的 chunked 请求被拒绝。
  const chunked = await new Promise((resolve, reject) => {
    const req = http.request(env.base + '/v1/catalog', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + admin.token,
        'Content-Type': 'application/octet-stream',
        'X-Vmaker-Meta': Buffer.from(JSON.stringify(meta), 'utf8').toString('base64url'),
        'Transfer-Encoding': 'chunked',
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write(newGlb);
    req.end();
  });
  assert.equal(chunked, 411);
  assert.equal(fs.readdirSync(tmpDir).length, 0);

  // 管理员上传成功，返回契约字段。
  const upload = await putCatalog(env, admin.token, meta, newGlb);
  assert.equal(upload.status, 200);
  const uploadBody = await upload.json();
  assert.equal(uploadBody.ok, true);
  const created = uploadBody.result.item;
  assert.match(created.id, /^[A-Za-z0-9_-]{8,64}$/);
  assert.deepEqual({ ...created, id: undefined }, {
    id: undefined, name: 'New Scene', kind: 'scene', priceCents: 29900,
    size: newGlb.length, description: 'scene desc', listed: true, owned: false,
  });
  assert.equal(fs.readdirSync(tmpDir).length, 0);
  const storedNames = fs.readdirSync(catalogDir);
  assert.equal(storedNames.length, 2);
  const uploadedName = storedNames.find((n) => n !== 'catalogitem01');
  assert.deepEqual(fs.readFileSync(path.join(catalogDir, uploadedName)), newGlb);

  const guestAfterUpload = await rpc(env, 'team.catalog', {});
  assert.equal(guestAfterUpload.body.result.items.length, 2);
  assert.equal(guestAfterUpload.body.result.items[1].listed, true);

  // 先授权买家，再下架老条目。
  assert.equal((await rpc(env, 'team.admin.grant', { email: buyer.email, itemId: 'catalogitem01', enabled: true }, admin.token)).status, 200);
  const off = await rpc(env, 'team.admin.listing', { itemId: 'catalogitem01', listed: false }, admin.token);
  assert.equal(off.status, 200);
  assert.deepEqual(off.body.result, { ok: true });

  // 下架后：游客和未购用户看不到，管理员看全部，已购买家仍能看到并下载。
  assert.deepEqual((await rpc(env, 'team.catalog', {})).body.result.items.map((i) => i.id), [created.id]);
  assert.deepEqual((await rpc(env, 'team.catalog', {}, later.token)).body.result.items.map((i) => i.id), [created.id]);
  const adminCatalog = await rpc(env, 'team.catalog', {}, admin.token);
  assert.equal(adminCatalog.body.result.items.length, 2);
  assert.equal(adminCatalog.body.result.items.find((i) => i.id === 'catalogitem01').listed, false);
  const buyerCatalog = await rpc(env, 'team.catalog', {}, buyer.token);
  const buyerItem = buyerCatalog.body.result.items.find((i) => i.id === 'catalogitem01');
  assert.equal(buyerItem.owned, true);
  assert.equal(buyerItem.listed, false);
  const buyerDownload = await fetch(env.base + '/v1/catalog/catalogitem01', {
    headers: { Authorization: 'Bearer ' + buyer.token },
  });
  assert.equal(buyerDownload.status, 200);
  assert.deepEqual(Buffer.from(await buyerDownload.arrayBuffer()), legacyGlb);

  // 下架商品不得新开授权；原授权可撤销。
  const newGrant = await rpc(env, 'team.admin.grant', { email: later.email, itemId: 'catalogitem01', enabled: true }, admin.token);
  assert.equal(newGrant.status, 409);
  assert.equal(newGrant.body.error.code, 'ITEM_UNLISTED');
  assert.equal((await rpc(env, 'team.admin.grant', { email: buyer.email, itemId: 'catalogitem01', enabled: false }, admin.token)).status, 200);
  const revokedDownload = await fetch(env.base + '/v1/catalog/catalogitem01', {
    headers: { Authorization: 'Bearer ' + buyer.token },
  });
  assert.equal(revokedDownload.status, 403);

  // 管理员编辑：只改元数据，不动编号、文件、授权。
  const edit = await rpc(env, 'team.admin.edit', {
    itemId: 'catalogitem01', name: '  Edited Model  ', kind: 'scene', priceCents: 25000, description: '  edited desc  ',
  }, admin.token);
  assert.equal(edit.status, 200);
  assert.deepEqual(edit.body.result, { ok: true });
  assert.deepEqual(fs.readFileSync(legacyFile), legacyGlb);
  assert.deepEqual(fs.readdirSync(catalogDir).sort(), [uploadedName, 'catalogitem01'].sort());
  const editInvalid = await rpc(env, 'team.admin.edit', {
    itemId: 'catalogitem01', name: 'bad\nname', kind: 'scene', priceCents: 25000, description: 'ok',
  }, admin.token);
  assert.equal(editInvalid.status, 400);
  assert.equal(editInvalid.body.error.code, 'INVALID_PARAMS');
  assert.equal((await rpc(env, 'team.admin.edit', { itemId: 'missing-id-0001', name: 'a', kind: 'scene', priceCents: 1, description: 'd' }, admin.token)).status, 404);
  assert.equal((await rpc(env, 'team.admin.edit', { itemId: 'catalogitem01', name: 'a', kind: 'scene', priceCents: 1, description: 'd' }, member.token)).status, 403);
  assert.equal((await rpc(env, 'team.admin.listing', { itemId: 'catalogitem01', listed: 'no' }, admin.token)).status, 400);
  assert.equal((await rpc(env, 'team.admin.listing', { itemId: 'missing-id-0001', listed: true }, admin.token)).status, 404);
  assert.equal((await rpc(env, 'team.admin.listing', { itemId: 'catalogitem01', listed: false }, member.token)).status, 403);

  // 重新上架后可恢复对新买家授权，编辑结果生效。
  assert.equal((await rpc(env, 'team.admin.listing', { itemId: 'catalogitem01', listed: true }, admin.token)).status, 200);
  const relist = await rpc(env, 'team.admin.grant', { email: later.email, itemId: 'catalogitem01', enabled: true }, admin.token);
  assert.equal(relist.status, 200);
  const laterCatalog = await rpc(env, 'team.catalog', {}, later.token);
  const laterItem = laterCatalog.body.result.items.find((i) => i.id === 'catalogitem01');
  assert.deepEqual(laterItem, {
    id: 'catalogitem01', name: 'Edited Model', kind: 'scene', priceCents: 25000,
    size: legacyGlb.length, description: 'edited desc', owned: true, listed: true,
  });
  const laterDownload = await fetch(env.base + '/v1/catalog/catalogitem01', {
    headers: { Authorization: 'Bearer ' + later.token },
  });
  assert.equal(laterDownload.status, 200);
  assert.deepEqual(Buffer.from(await laterDownload.arrayBuffer()), legacyGlb);

  // 编辑已上传条目不会改变其存储文件。
  const editUploaded = await rpc(env, 'team.admin.edit', {
    itemId: created.id, name: 'Renamed Scene', kind: 'scene', priceCents: 100, description: 'new desc',
  }, admin.token);
  assert.equal(editUploaded.status, 200);
  assert.deepEqual(fs.readFileSync(path.join(catalogDir, uploadedName)), newGlb);
});
