import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createFiles, MAX_SHARE_BYTES, MAX_CATALOG_BYTES } from './files.mjs';
import { publishItem } from './catalog.mjs';

const CATALOG_CLI = fileURLToPath(new URL('./catalog.mjs', import.meta.url));
const QA_ROOT = await fsp.mkdtemp(path.join(os.tmpdir(), 'vmaker-relay-files-'));
after(() => fsp.rm(QA_ROOT, { recursive: true, force: true }));

function glbChunk(data, type) {
  const head = Buffer.alloc(8);
  head.writeUInt32LE(data.length, 0);
  head.writeUInt32LE(type, 4);
  return Buffer.concat([head, data]);
}

function makeGlb(asset = { version: '2.0', generator: 'relay-test' }) {
  const json = Buffer.from(JSON.stringify({ asset, scenes: [], nodes: [] }), 'utf8');
  const pad = (4 - (json.length % 4)) % 4;
  const jsonChunk = Buffer.concat([json, Buffer.alloc(pad, 0x20)]);
  const body = glbChunk(jsonChunk, 0x4e4f534a);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + body.length, 8);
  return Buffer.concat([header, body]);
}

async function makeCase(t) {
  const dir = await fsp.mkdtemp(path.join(QA_ROOT, 'case-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE users (email TEXT PRIMARY KEY, phone TEXT NOT NULL)');
  db.prepare('INSERT INTO users (email, phone) VALUES (?, ?)').run('admin@example.test', '13800000001');
  db.prepare('INSERT INTO users (email, phone) VALUES (?, ?)').run('alice@example.test', '13800000002');
  db.prepare('INSERT INTO users (email, phone) VALUES (?, ?)').run('bob@example.test', '13800000003');
  const files = createFiles({ db, home: dir });
  return { dir, db, files };
}

function httpRequest(base, method, pathname, { headers = {}, body } = {}) {
  const url = new URL(pathname, base);
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

async function startServer(t, files) {
  let currentActor = null;
  const server = http.createServer(async (req, res) => {
    try {
      const handled = await files.serve(req, res, currentActor);
      if (!handled) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'not found' } }));
      }
    } catch (err) {
      if (!res.headersSent) {
        const payload = JSON.stringify({
          ok: false,
          error: { code: err?.code || 'INTERNAL', message: err?.message || 'error' },
        });
        res.writeHead(typeof err?.status === 'number' ? err.status : 500, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
        });
        res.end(payload);
      } else {
        res.destroy();
      }
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    setActor(actor) { currentActor = actor; },
  };
}

function jsonBody(res) {
  return JSON.parse(res.body.toString('utf8'));
}

async function uploadShare(base, actorSetter, setActor, name, body, overrides = {}) {
  setActor(actorSetter);
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(body.length),
    ...overrides,
  };
  return httpRequest(base, 'PUT', `/v1/shares?name=${encodeURIComponent(name)}`, { headers, body });
}

const ALICE = { email: 'alice@example.test', isAdmin: false, teamId: 'team-a', active: true };
const BOB_TEAM_B = { email: 'bob@example.test', isAdmin: false, teamId: 'team-b', active: true };
const ADMIN = { email: 'admin@example.test', isAdmin: true, teamId: null, active: false };

test('shares: upload, list, same-team download, cross-team and lifetime rejection', async (t) => {
  const { files } = await makeCase(t);
  const server = await startServer(t, files);
  const setActor = server.setActor;
  const payload = Buffer.alloc(128 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;

  const upload = await uploadShare(server.base, ALICE, setActor, '我的 工程 #1', payload);
  assert.equal(upload.status, 200);
  assert.deepEqual(jsonBody(upload), { ok: true, result: { ok: true } });

  const listed = files.list('team-a');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, '我的 工程 #1');
  assert.equal(listed[0].size, payload.length);
  assert.equal(typeof listed[0].createdAt, 'number');
  assert.equal(typeof listed[0].id, 'string');
  assert.deepEqual(files.list('team-b'), []);

  setActor(ALICE);
  const own = await httpRequest(server.base, 'GET', `/v1/shares/${listed[0].id}`);
  assert.equal(own.status, 200);
  assert.equal(own.headers['content-type'], 'application/octet-stream');
  assert.equal(Number(own.headers['content-length']), payload.length);
  assert.deepEqual(own.body, payload);

  setActor(BOB_TEAM_B);
  const cross = await httpRequest(server.base, 'GET', `/v1/shares/${listed[0].id}`);
  assert.equal(cross.status, 403);
  assert.equal(jsonBody(cross).error.code, 'FORBIDDEN');

  for (const [label, actor] of [
    ['visitor', null],
    ['unbound', { ...ALICE, teamId: null }],
    ['empty-team', { ...ALICE, teamId: '' }],
    ['expired', { ...ALICE, active: false }],
  ]) {
    setActor(actor);
    const res = await httpRequest(server.base, 'GET', `/v1/shares/${listed[0].id}`);
    assert.ok(res.status === 401 || res.status === 403, `${label} should be rejected`);
  }

  for (const [label, actor] of [
    ['visitor', null],
    ['unbound', { ...ALICE, teamId: null }],
    ['expired', { ...ALICE, active: false }],
  ]) {
    setActor(actor);
    const res = await httpRequest(server.base, 'PUT', '/v1/shares?name=blocked', {
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '4' },
      body: Buffer.from('test'),
    });
    assert.ok(res.status === 401 || res.status === 403, `upload by ${label} should be rejected`);
  }

  setActor(ALICE);
  const missing = await httpRequest(server.base, 'GET', '/v1/shares/doesnotexist1234');
  assert.equal(missing.status, 404);
  const unhandled = await files.serve({ url: '/v1/rpc', method: 'POST', headers: {} }, {}, ALICE);
  assert.equal(unhandled, false);
});

test('shares: invalid uploads fail without leaving partial files', async (t) => {
  const { dir, files } = await makeCase(t);
  const server = await startServer(t, files);
  const setActor = server.setActor;
  setActor(ALICE);

  const badType = await httpRequest(server.base, 'PUT', '/v1/shares?name=x', {
    headers: { 'Content-Type': 'application/json', 'Content-Length': '2' },
    body: '{}',
  });
  assert.equal(badType.status, 415);

  const missingName = await httpRequest(server.base, 'PUT', '/v1/shares', {
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '2' },
    body: 'ab',
  });
  assert.equal(missingName.status, 400);

  const emptyName = await httpRequest(server.base, 'PUT', '/v1/shares?name=%20%20', {
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '2' },
    body: 'ab',
  });
  assert.equal(emptyName.status, 400);

  const noLength = await new Promise((resolve, reject) => {
    const req = http.request(new URL('/v1/shares?name=chunked', server.base), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('error', reject);
    req.write(Buffer.from('abc'));
    req.end();
  });
  assert.equal(noLength.status, 411);

  const tooBig = await httpRequest(server.base, 'PUT', '/v1/shares?name=too-big', {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(MAX_SHARE_BYTES + 1),
      Connection: 'close',
    },
  });
  assert.equal(tooBig.status, 413);

  const fakeReq = {
    url: '/v1/shares?name=mismatch',
    method: 'PUT',
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': '10',
    },
    async *[Symbol.asyncIterator]() {
      yield Buffer.alloc(4);
    },
  };
  await assert.rejects(
    () => files.serve(fakeReq, {}, ALICE),
    (err) => err.status === 400 && err.code === 'SIZE_MISMATCH'
  );

  await new Promise((resolve) => {
    const req = http.request(new URL('/v1/shares?name=aborted', server.base), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '1000' },
    }, (res) => res.resume());
    req.on('error', () => {});
    req.write(Buffer.alloc(10));
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 30);
  });

  const deadline = Date.now() + 2000;
  let clean = false;
  while (Date.now() < deadline) {
    const shares = fs.readdirSync(path.join(dir, 'files', 'shares'));
    const tmp = fs.readdirSync(path.join(dir, 'files', 'tmp'));
    if (shares.length === 0 && tmp.length === 0 && files.list('team-a').length === 0) {
      clean = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(clean, true, 'failed uploads must not leave files or rows behind');
});

test('catalog: publish validation rejects malformed GLB and invalid metadata', async (t) => {
  const { dir, db } = await makeCase(t);
  const good = makeGlb();
  const goodPath = path.join(dir, 'good.glb');
  await fsp.writeFile(goodPath, good);

  for (const kind of ['model', 'scene']) {
    const item = await publishItem({
      db,
      home: dir,
      kind,
      name: `valid ${kind}`,
      description: 'demo item',
      priceCents: 500,
      file: goodPath,
    });
    assert.equal(item.kind, kind);
    assert.equal(item.priceCents, 500);
    assert.equal(item.size, good.length);
  }

  const cases = [];
  const badMagic = Buffer.from(good);
  badMagic.writeUInt32LE(0x12345678, 0);
  cases.push(['bad magic', badMagic, 'INVALID_GLB']);

  const badVersion = Buffer.from(good);
  badVersion.writeUInt32LE(1, 4);
  cases.push(['bad version', badVersion, 'INVALID_GLB']);

  const badLength = Buffer.from(good);
  badLength.writeUInt32LE(good.length + 4, 8);
  cases.push(['length mismatch', badLength, 'INVALID_GLB']);

  cases.push(['truncated', good.subarray(0, good.length - 4), 'INVALID_GLB']);
  cases.push(['too small', Buffer.from('glTF'), 'INVALID_GLB']);

  const badJson = Buffer.concat([Buffer.from('{not json'), Buffer.alloc(2, 0x20)]);
  const badJsonBody = glbChunk(badJson, 0x4e4f534a);
  const badJsonHeader = Buffer.alloc(12);
  badJsonHeader.writeUInt32LE(0x46546c67, 0);
  badJsonHeader.writeUInt32LE(2, 4);
  badJsonHeader.writeUInt32LE(12 + badJsonBody.length, 8);
  cases.push(['bad json', Buffer.concat([badJsonHeader, badJsonBody]), 'INVALID_GLB']);

  for (const [label, buf, code] of cases) {
    const filePath = path.join(dir, `${label.replace(/\s+/g, '-')}.glb`);
    await fsp.writeFile(filePath, buf);
    await assert.rejects(
      () => publishItem({ db, home: dir, kind: 'model', name: 'bad', description: 'bad', priceCents: 100, file: filePath }),
      (err) => err.code === code,
      label
    );
  }

  for (const priceCents of [0, -1, 1.5, 'abc', null]) {
    await assert.rejects(
      () => publishItem({ db, home: dir, kind: 'model', name: 'bad', description: 'bad', priceCents, file: goodPath }),
      (err) => err.code === 'INVALID_PARAMS'
    );
  }
  for (const [kind, name, description] of [['bad', 'n', 'd'], ['model', '', 'd'], ['model', 'n', '']]) {
    await assert.rejects(
      () => publishItem({ db, home: dir, kind, name, description, priceCents: 100, file: goodPath }),
      (err) => err.code === 'INVALID_PARAMS'
    );
  }

  const oversized = path.join(dir, 'oversized.glb');
  const handle = await fsp.open(oversized, 'w');
  try {
    const head = Buffer.from(good.subarray(0, 12));
    head.writeUInt32LE(MAX_CATALOG_BYTES + 1, 8);
    await handle.write(head, 0, head.length, 0);
    await handle.truncate(MAX_CATALOG_BYTES + 1);
  } finally {
    await handle.close();
  }
  for (const kind of ['model', 'scene']) {
    await assert.rejects(
      () => publishItem({ db, home: dir, kind, name: 'huge', description: 'huge', priceCents: 100, file: oversized }),
      (err) => err.status === 413 && err.code === 'TOO_LARGE',
      `oversize ${kind}`
    );
  }

  const rows = db.prepare('SELECT COUNT(*) AS n FROM catalog_items').get();
  assert.equal(Number(rows.n), 2);
});

test('catalog: visitor browsing, admin grants, repeated downloads, revoke and corrupt file', async (t) => {
  const { dir, db, files } = await makeCase(t);
  const server = await startServer(t, files);
  const setActor = server.setActor;
  const glbA = makeGlb({ version: '2.0', generator: 'item-a' });
  const glbB = makeGlb({ version: '2.0', generator: 'item-b' });
  const fileA = path.join(dir, 'a.glb');
  const fileB = path.join(dir, 'b.glb');
  await fsp.writeFile(fileA, glbA);
  await fsp.writeFile(fileB, glbB);
  const itemA = await publishItem({ db, home: dir, kind: 'model', name: '模型 A', description: 'desc a', priceCents: 9900, file: fileA });
  const itemB = await publishItem({ db, home: dir, kind: 'scene', name: '场景 B', description: 'desc b', priceCents: 19900, file: fileB });

  const visitor = await files.rpc('team.catalog', {}, null);
  assert.equal(visitor.items.length, 2);
  for (const item of visitor.items) {
    assert.deepEqual(Object.keys(item).sort(), ['description', 'id', 'kind', 'listed', 'name', 'owned', 'priceCents', 'size']);
    assert.equal(item.owned, false);
    assert.equal(item.listed, true);
  }

  const buyer = { email: 'alice@example.test', isAdmin: false, teamId: null, active: false };
  const teamNoPurchase = { email: 'bob@example.test', isAdmin: false, teamId: 'team-a', active: true };

  await assert.rejects(
    () => files.rpc('team.admin.grant', { email: 'alice@example.test', itemId: itemA.id, enabled: true }, teamNoPurchase),
    (err) => err.status === 403 && err.code === 'FORBIDDEN'
  );
  await assert.rejects(
    () => files.rpc('team.admin.grant', { email: 'alice@example.test', itemId: itemA.id, enabled: true }, null),
    (err) => err.status === 401
  );
  await assert.rejects(
    () => files.rpc('team.admin.grant', { email: 'ghost@example.test', itemId: itemA.id, enabled: true }, ADMIN),
    (err) => err.status === 404 && err.code === 'USER_NOT_FOUND'
  );
  await assert.rejects(
    () => files.rpc('team.admin.grant', { email: 'alice@example.test', itemId: 'missingitem12345', enabled: true }, ADMIN),
    (err) => err.status === 404 && err.code === 'ITEM_NOT_FOUND'
  );

  for (const [label, actor] of [
    ['visitor', null],
    ['logged-in no purchase', buyer],
    ['active team no purchase', teamNoPurchase],
    ['admin without grant', ADMIN],
  ]) {
    setActor(actor);
    const res = await httpRequest(server.base, 'GET', `/v1/catalog/${itemA.id}`);
    assert.ok([401, 403].includes(res.status), `${label} must not download`);
    assert.equal(res.headers['content-type'], 'application/json');
  }

  const grant = await files.rpc('team.admin.grant', { email: 'ALICE@example.test', itemId: itemA.id, enabled: true }, ADMIN);
  assert.deepEqual(grant, { ok: true });
  const catalogForAlice = await files.rpc('team.catalog', {}, buyer);
  assert.equal(catalogForAlice.items.find((i) => i.id === itemA.id).owned, true);
  assert.equal(catalogForAlice.items.find((i) => i.id === itemB.id).owned, false);
  const catalogForBob = await files.rpc('team.catalog', {}, teamNoPurchase);
  assert.equal(catalogForBob.items.find((i) => i.id === itemA.id).owned, false);

  setActor(buyer);
  const first = await httpRequest(server.base, 'GET', `/v1/catalog/${itemA.id}`);
  assert.equal(first.status, 200);
  assert.equal(first.headers['content-type'], 'model/gltf-binary');
  assert.equal(Number(first.headers['content-length']), glbA.length);
  assert.deepEqual(first.body, glbA);

  for (let i = 0; i < 2; i += 1) {
    const again = await httpRequest(server.base, 'GET', `/v1/catalog/${itemA.id}`);
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, glbA);
  }
  const notBought = await httpRequest(server.base, 'GET', `/v1/catalog/${itemB.id}`);
  assert.equal(notBought.status, 403);
  assert.equal(jsonBody(notBought).error.code, 'NOT_PURCHASED');

  setActor(teamNoPurchase);
  const teamNoBuy = await httpRequest(server.base, 'GET', `/v1/catalog/${itemA.id}`);
  assert.equal(teamNoBuy.status, 403);

  await files.rpc('team.admin.grant', { email: 'alice@example.test', itemId: itemA.id, enabled: false }, ADMIN);
  setActor(buyer);
  const revoked = await httpRequest(server.base, 'GET', `/v1/catalog/${itemA.id}`);
  assert.equal(revoked.status, 403);
  assert.equal(jsonBody(revoked).error.code, 'NOT_PURCHASED');

  await files.rpc('team.admin.grant', { email: 'alice@example.test', itemId: itemA.id, enabled: true }, ADMIN);
  const restored = await httpRequest(server.base, 'GET', `/v1/catalog/${itemA.id}`);
  assert.equal(restored.status, 200);

  const stored = db.prepare('SELECT file_name FROM catalog_items WHERE id = ?').get(itemA.id);
  await fsp.writeFile(path.join(dir, 'files', 'catalog', stored.file_name), Buffer.from('not a glb at all'));
  const corrupted = await httpRequest(server.base, 'GET', `/v1/catalog/${itemA.id}`);
  assert.equal(corrupted.status, 500);
  assert.equal(jsonBody(corrupted).error.code, 'FILE_CORRUPTED');

  await assert.rejects(
    () => files.rpc('team.unknown', {}, buyer),
    (err) => err.status === 404 && err.code === 'METHOD_NOT_FOUND'
  );
});

test('catalog CLI publishes with VMAKER_RELAY_HOME and list reports items', async (t) => {
  const dir = await fsp.mkdtemp(path.join(QA_ROOT, 'cli-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'relay-home');
  const dbPath = path.join(home, 'relay.sqlite');
  const glbPath = path.join(dir, 'cli-model.glb');
  await fsp.writeFile(glbPath, makeGlb());

  const env = { ...process.env, VMAKER_RELAY_HOME: home, VMAKER_RELAY_DB: dbPath };
  const publish = spawnSync(process.execPath, [
    CATALOG_CLI,
    'publish',
    '--kind', 'model',
    '--name', 'CLI 模型',
    '--description', '手工发布',
    '--price-cents', '12300',
    '--file', glbPath,
  ], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(publish.status, 0, publish.stderr);
  const published = JSON.parse(publish.stdout);
  assert.equal(published.ok, true);
  assert.equal(published.result.item.priceCents, 12300);

  const list = spawnSync(process.execPath, [CATALOG_CLI, 'list'], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(list.status, 0, list.stderr);
  const listed = JSON.parse(list.stdout);
  assert.equal(listed.result.items.length, 1);
  assert.equal(listed.result.items[0].id, published.result.item.id);

  const badPrice = spawnSync(process.execPath, [
    CATALOG_CLI,
    'publish',
    '--kind', 'scene',
    '--name', 'bad',
    '--description', 'bad',
    '--price-cents', '0',
    '--file', glbPath,
  ], { cwd: dir, env, encoding: 'utf8' });
  assert.notEqual(badPrice.status, 0);

  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  db.exec('CREATE TABLE IF NOT EXISTS users (email TEXT PRIMARY KEY, phone TEXT NOT NULL)');
  db.prepare('INSERT INTO users (email, phone) VALUES (?, ?)').run('alice@example.test', '13800000002');
  const files = createFiles({ db, home });
  const catalog = await files.rpc('team.catalog', {}, { email: 'alice@example.test', isAdmin: false, teamId: null, active: false });
  assert.equal(catalog.items.length, 1);
  assert.equal(catalog.items[0].owned, false);
});
