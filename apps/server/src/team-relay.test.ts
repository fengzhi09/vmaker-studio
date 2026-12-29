import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeProject } from '@vmaker/shared';
import { ProjectStore } from './store.js';
import { createTeamRelay, TeamRelayError } from './team-relay.js';
import { sha256Hex } from './media-files.js';
import { saveModel } from './model-files.js';

const QA_ROOT = fileURLToPath(new URL('../../../tmp/catalog-admin/bridge-qa', import.meta.url));
const GLB_URL = new URL('../../../engines/godot/cast/musicians.glb', import.meta.url);

async function scratch(t: TestContext) {
  await mkdir(QA_ROOT, { recursive: true });
  const root = await mkdtemp(join(QA_ROOT, 'run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  return { root, store };
}

type Handler = (req: IncomingMessage, res: ServerResponse, body: Buffer, url: URL) => void | Promise<void>;

async function mockRelay(t: TestContext, handler: Handler) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      await handler(req, res, body, new URL(req.url ?? '/', 'http://127.0.0.1'));
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(err instanceof Error ? err.message : 'mock failed');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const previous = process.env.VMAKER_RELAY_URL;
  process.env.VMAKER_RELAY_URL = url;
  t.after(async () => {
    if (previous === undefined) delete process.env.VMAKER_RELAY_URL;
    else process.env.VMAKER_RELAY_URL = previous;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    await closed;
  });
  return url;
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  const text = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)) });
  res.end(text);
}

function rpcOk(res: ServerResponse, result: unknown) {
  sendJson(res, 200, { ok: true, result });
}

function rpcError(res: ServerResponse, status: number, code: string, message: string) {
  sendJson(res, status, { ok: false, error: { code, message } });
}

function parseRpc(body: Buffer) {
  return JSON.parse(body.toString('utf8')) as { method: string; params: Record<string, unknown> };
}

async function expectTeamError(promise: Promise<unknown>, code: string): Promise<TeamRelayError> {
  let found: TeamRelayError | undefined;
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof TeamRelayError, '应抛出 TeamRelayError：' + String(err));
    assert.equal(err.code, code, err.message);
    found = err;
    return true;
  });
  return found!;
}

const aliceState = {
  user: { email: 'alice@example.com', phone: '13800000001', hasPassword: true, isAdmin: false },
  team: {
    id: 'team-a', name: '甲队', owner: true, paidUntil: 1_800_000_000_000, active: true,
    members: [{ phone: '13800000001', email: 'alice@example.com', owner: true }],
  },
  shares: [{ id: 'share-a', name: '工程甲', size: 123, createdAt: 1_700_000_000_000 }],
};

const bobState = {
  user: { email: 'bob@example.com', phone: '13800000002', hasPassword: false, isAdmin: false },
  team: {
    id: 'team-b', name: '乙队', owner: false, paidUntil: null, active: false,
    members: [{ phone: '13800000002', email: 'bob@example.com', owner: false }],
  },
  shares: [],
};

test('访客状态与本地工程列表不依赖 Relay，非法地址配置被拒绝', async (t) => {
  const { root, store } = await scratch(t);
  const saved = await store.save(makeProject('本机工程', '第一镜讲开场。第二镜讲过程，包含足够字数来形成分镜。'));
  const previous = process.env.VMAKER_RELAY_URL;
  process.env.VMAKER_RELAY_URL = 'http://127.0.0.1:1';
  t.after(() => {
    if (previous === undefined) delete process.env.VMAKER_RELAY_URL;
    else process.env.VMAKER_RELAY_URL = previous;
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  const started = Date.now();
  assert.deepEqual(await relay.dispatch('team.state', {}), { user: null, team: null, shares: [] });
  assert.ok(Date.now() - started < 1000, '访客状态不应等待 Relay');
  assert.deepEqual(await relay.dispatch('team.projects', {}), {
    projects: [{ id: saved.id, name: saved.name, revision: saved.revision }],
  });
  await expectTeamError(relay.dispatch('team.unknown', {}), 'METHOD_NOT_FOUND');
  await expectTeamError(relay.dispatch('team.catalog', 'bad' as unknown as Record<string, unknown>), 'BAD_REQUEST');

  for (const bad of ['http://example.com', 'ftp://127.0.0.1:5291', 'http://user:pass@127.0.0.1:5291', 'http://127.0.0.1:5291/?x=1']) {
    process.env.VMAKER_RELAY_URL = bad;
    await expectTeamError(relay.dispatch('team.code', { email: 'a@example.com', purpose: 'login' }), 'RELAY_CONFIG');
  }
  process.env.VMAKER_RELAY_URL = 'http://127.0.0.1:1';
  await expectTeamError(relay.dispatch('team.code', { email: 'a@example.com', purpose: 'login' }), 'RELAY_UNAVAILABLE');
});

test('验证码登录只在服务端保存 token，登录替换、失败保留与注销清除不串号', async (t) => {
  const { root, store } = await scratch(t);
  const calls: { method: string; params: Record<string, unknown>; auth?: string }[] = [];
  await mockRelay(t, async (req, res, body) => {
    const rpc = parseRpc(body);
    calls.push({ method: rpc.method, params: rpc.params, auth: req.headers.authorization });
    if (rpc.method === 'team.code') return rpcOk(res, { sent: true });
    if (rpc.method === 'team.login') {
      if (rpc.params.email === 'alice@example.com' && rpc.params.code === '123456') {
        return rpcOk(res, { token: 'tok-alice-secret', state: aliceState });
      }
      if (rpc.params.email === 'bob@example.com' && rpc.params.password === 'bob-pass') {
        return rpcOk(res, { token: 'tok-bob-secret', state: bobState });
      }
      if (rpc.params.email === 'slow@example.com') {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return rpcOk(res, { token: 'tok-slow', state: bobState });
      }
      return rpcError(res, 400, 'LOGIN_FAILED', '邮箱验证码或密码不正确。');
    }
    if (rpc.method === 'team.state') {
      if (req.headers.authorization === 'Bearer tok-alice-secret') return rpcOk(res, aliceState);
      if (req.headers.authorization === 'Bearer tok-bob-secret') return rpcOk(res, bobState);
      return rpcError(res, 401, 'UNAUTHORIZED', 'expired');
    }
    if (rpc.method === 'team.logout') {
      if (req.headers.authorization !== 'Bearer tok-bob-secret' && req.headers.authorization !== 'Bearer tok-alice-secret') {
        return rpcError(res, 401, 'UNAUTHORIZED', 'expired');
      }
      return rpcOk(res, { ok: true });
    }
    return rpcError(res, 404, 'NOT_FOUND', 'bad method');
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  assert.deepEqual(await relay.dispatch('team.code', { email: 'alice@example.com', purpose: 'login' }), { sent: true });
  assert.equal(calls[0]?.auth, undefined);
  assert.deepEqual(calls[0]?.params, { email: 'alice@example.com', purpose: 'login' });

  await expectTeamError(relay.dispatch('team.password', { code: '123456', password: 'x' }), 'UNAUTHORIZED');
  const stateA = await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  assert.deepEqual(stateA, aliceState);
  assert.ok(!JSON.stringify(stateA).includes('tok-alice-secret'));
  assert.equal('token' in (stateA as Record<string, unknown>), false);
  assert.equal(calls.at(-1)?.method, 'team.login');
  assert.deepEqual(calls.at(-1)?.params, { email: 'alice@example.com', phone: '13800000001', code: '123456' });

  assert.deepEqual(await relay.dispatch('team.state', {}), aliceState);
  assert.equal(calls.at(-1)?.auth, 'Bearer tok-alice-secret');

  await expectTeamError(
    relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '000000' }),
    'LOGIN_FAILED',
  );
  assert.deepEqual(await relay.dispatch('team.state', {}), aliceState, '失败登录不应清掉已有会话');

  const stateB = await relay.dispatch('team.login', { email: 'bob@example.com', phone: '13800000002', password: 'bob-pass' });
  assert.deepEqual(stateB, bobState);
  assert.deepEqual(await relay.dispatch('team.state', {}), bobState);
  assert.equal(calls.at(-1)?.auth, 'Bearer tok-bob-secret');

  assert.deepEqual(await relay.dispatch('team.logout', {}), { ok: true });
  assert.equal(calls.at(-1)?.method, 'team.logout');
  assert.equal(calls.at(-1)?.auth, 'Bearer tok-bob-secret');
  assert.deepEqual(await relay.dispatch('team.state', {}), { user: null, team: null, shares: [] });
  await expectTeamError(relay.dispatch('team.create', { name: '新队' }), 'UNAUTHORIZED');

  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  const slow = relay.dispatch('team.login', { email: 'slow@example.com', phone: '13800000003', password: 'x' });
  const logout = relay.dispatch('team.logout', {});
  assert.deepEqual(await logout, { ok: true });
  await expectTeamError(slow, 'SESSION_CHANGED');
  assert.deepEqual(await relay.dispatch('team.state', {}), { user: null, team: null, shares: [] });

});

test('失效 token 在 team.state 与受保护方法中被清除并回到访客状态', async (t) => {
  const { root, store } = await scratch(t);
  let expired = false;
  await mockRelay(t, async (_req, res, body) => {
    const rpc = parseRpc(body);
    if (rpc.method === 'team.login') return rpcOk(res, { token: 'tok-expired', state: aliceState });
    if (rpc.method === 'team.state' && !expired) return rpcOk(res, aliceState);
    if (rpc.method === 'team.create' && !expired) return rpcOk(res, { ok: true });
    return rpcError(res, 401, 'UNAUTHORIZED', 'expired');
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  expired = true;
  assert.deepEqual(await relay.dispatch('team.state', {}), { user: null, team: null, shares: [] });
  await expectTeamError(relay.dispatch('team.create', { name: '新队' }), 'UNAUTHORIZED');

  expired = false;
  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  expired = true;
  await expectTeamError(relay.dispatch('team.create', { name: '新队' }), 'UNAUTHORIZED');
  assert.deepEqual(await relay.dispatch('team.state', {}), { user: null, team: null, shares: [] });
});

test('team.* RPC 白名单：参数校验、敏感字段不转发、游客可查目录、错误信息脱敏', async (t) => {
  const { root, store } = await scratch(t);
  const calls: { method: string; params: Record<string, unknown>; auth?: string }[] = [];
  await mockRelay(t, async (req, res, body) => {
    const rpc = parseRpc(body);
    calls.push({ method: rpc.method, params: rpc.params, auth: req.headers.authorization });
    const auth = req.headers.authorization;
    if (rpc.method === 'team.login') return rpcOk(res, { token: 'tok-1', state: aliceState });
    if (rpc.method === 'team.logout') return rpcOk(res, { ok: true });
    if (rpc.method === 'team.catalog') {
      return rpcOk(res, {
        items: [{
          id: 'item-1', name: '演示模型', kind: 'model', priceCents: 990, size: 1024,
          description: '虚拟演示', owned: auth === 'Bearer tok-1', secret: 'should-not-forward',
        }],
      });
    }
    if (rpc.method === 'team.code') return rpcOk(res, { sent: true });
    if (rpc.method === 'team.invite') {
      return rpcOk(res, { url: 'https://team.example/invite?code=inv-1', code: 'inv-1', expiresAt: 1_800_000_000_000, extra: true });
    }
    if (rpc.method === 'team.admin.list') {
      return rpcOk(res, { teams: [{ id: 'team-a', name: '甲队', paidUntil: null, active: false, secret: 'x' }] });
    }
    if (rpc.method === 'team.admin.set' && rpc.params.paidUntil !== null && rpc.params.paidUntil !== 1_800_000_000_000) {
      return rpcError(res, 400, 'BAD_REQUEST', 'bad paidUntil');
    }
    if (rpc.method === 'team.login' || rpc.method === 'team.state') return rpcError(res, 400, 'BAD_REQUEST', 'bad');
    const authed = [
      'team.code', 'team.password', 'team.create', 'team.invite', 'team.join', 'team.remove',
      'team.admin.set', 'team.admin.list', 'team.admin.grant',
    ];
    if (authed.includes(rpc.method) && auth !== 'Bearer tok-1') return rpcError(res, 401, 'UNAUTHORIZED', 'expired');
    if (rpc.method === 'team.admin.grant' && rpc.params.email === 'deny@example.com') {
      return rpcError(res, 400, 'NOT_OWNER', 'Bearer secret-token password: hunter2 无法操作');
    }
    return rpcOk(res, { ok: true });
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  const guestCatalog = await relay.dispatch('team.catalog', { url: 'http://evil.example', token: 'evil' });
  assert.deepEqual(guestCatalog, {
    items: [{ id: 'item-1', name: '演示模型', kind: 'model', priceCents: 990, size: 1024, description: '虚拟演示', listed: true, owned: false }],
  });
  assert.equal(calls.at(-1)?.auth, undefined);

  await expectTeamError(relay.dispatch('team.code', { email: 'a@example.com', purpose: 'password' }), 'UNAUTHORIZED');
  await expectTeamError(relay.dispatch('team.login', { email: 'a@example.com', phone: '13800000001', code: '1', password: 'x' }), 'BAD_REQUEST');
  await expectTeamError(relay.dispatch('team.join', { code: 'x' }), 'UNAUTHORIZED');
  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  assert.deepEqual(await relay.dispatch('team.catalog', {}), {
    items: [{ id: 'item-1', name: '演示模型', kind: 'model', priceCents: 990, size: 1024, description: '虚拟演示', listed: true, owned: true }],
  });
  assert.equal(calls.at(-1)?.auth, 'Bearer tok-1');

  assert.deepEqual(await relay.dispatch('team.code', { email: 'alice@example.com', purpose: 'password' }), { sent: true });
  assert.deepEqual(calls.at(-1)?.params, { email: 'alice@example.com', purpose: 'password' });
  assert.equal(calls.at(-1)?.auth, 'Bearer tok-1');
  assert.deepEqual(await relay.dispatch('team.password', { code: '654321', password: 'new-pass' }), { ok: true });
  assert.deepEqual(calls.at(-1)?.params, { code: '654321', password: 'new-pass' });
  assert.deepEqual(await relay.dispatch('team.create', { name: '新团队', id: 'drop' }), { ok: true });
  assert.deepEqual(calls.at(-1)?.params, { name: '新团队' });
  assert.deepEqual(await relay.dispatch('team.invite', { email: 'b@example.com', phone: '13800000002' }), {
    url: 'https://team.example/invite?code=inv-1', code: 'inv-1', expiresAt: 1_800_000_000_000,
  });
  assert.deepEqual(await relay.dispatch('team.join', { code: 'inv-1' }), { ok: true });
  assert.deepEqual(calls.at(-1)?.params, { code: 'inv-1' });
  assert.deepEqual(await relay.dispatch('team.remove', { phone: '13800000002', email: 'b@example.com' }), { ok: true });
  assert.deepEqual(calls.at(-1)?.params, { phone: '13800000002', email: 'b@example.com' });
  assert.deepEqual(await relay.dispatch('team.admin.set', { teamId: 'team-a', paidUntil: 1_800_000_000_000 }), { ok: true });
  assert.deepEqual(calls.at(-1)?.params, { teamId: 'team-a', paidUntil: 1_800_000_000_000 });
  assert.deepEqual(await relay.dispatch('team.admin.set', { teamId: 'team-a', paidUntil: null }), { ok: true });
  assert.deepEqual(calls.at(-1)?.params, { teamId: 'team-a', paidUntil: null });
  await expectTeamError(relay.dispatch('team.admin.set', { teamId: 'team-a', paidUntil: '2026-01-01' }), 'BAD_REQUEST');
  assert.deepEqual(await relay.dispatch('team.admin.list', {}), {
    teams: [{ id: 'team-a', name: '甲队', paidUntil: null, active: false }],
  });
  assert.deepEqual(await relay.dispatch('team.admin.grant', { email: 'b@example.com', itemId: 'item-1', enabled: true }), { ok: true });
  assert.deepEqual(calls.at(-1)?.params, { email: 'b@example.com', itemId: 'item-1', enabled: true });
  await expectTeamError(relay.dispatch('team.admin.grant', { email: 'b@example.com', itemId: 'item-1', enabled: 'yes' }), 'BAD_REQUEST');
  await expectTeamError(relay.dispatch('team.invite', { email: 'bad', phone: '13800000002' }), 'BAD_REQUEST');
  await expectTeamError(relay.dispatch('team.join', { code: 'a'.repeat(600) }), 'BAD_REQUEST');

  const leak = await expectTeamError(
    relay.dispatch('team.admin.grant', { email: 'deny@example.com', itemId: 'item-1', enabled: true }),
    'NOT_OWNER',
  );
  assert.equal(leak.message.includes('secret-token'), false);
  assert.equal(leak.message.includes('hunter2'), false);
  assert.ok(leak.message.includes('Bearer ***'));
});

test('Relay 重定向、超大响应与网络错误被安全拒绝', async (t) => {
  const { root, store } = await scratch(t);
  let mode = 'redirect';
  await mockRelay(t, async (_req, res) => {
    if (mode === 'redirect') {
      res.writeHead(302, { Location: 'http://example.com/steal' });
      res.end();
      return;
    }
    if (mode === 'huge') {
      const huge = Buffer.alloc(8 * 1024 * 1024 + 1024, 0x20);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(huge.length) });
      res.end(huge);
      return;
    }
    if (mode === 'badjson') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('not json');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: { code: 'BAD_CODE', message: 'Bearer abc.def token: topsecret' } }));
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  await expectTeamError(relay.dispatch('team.code', { email: 'a@example.com', purpose: 'login' }), 'RELAY_REDIRECT');
  mode = 'huge';
  await expectTeamError(relay.dispatch('team.code', { email: 'a@example.com', purpose: 'login' }), 'RELAY_RESPONSE_TOO_LARGE');
  mode = 'badjson';
  await expectTeamError(relay.dispatch('team.code', { email: 'a@example.com', purpose: 'login' }), 'RELAY_BAD_RESPONSE');
  mode = 'error';
  const err = await expectTeamError(relay.dispatch('team.code', { email: 'a@example.com', purpose: 'login' }), 'BAD_CODE');
  assert.equal(err.message.includes('abc.def'), false);
  assert.equal(err.message.includes('topsecret'), false);
});

test('team.share 流式 PUT 上传并清理临时包，team.import 下载校验为独立工程副本', async (t) => {
  const { root, store } = await scratch(t);
  const projectName = '团队 分享/测试';
  const original = await store.save(makeProject(projectName, '第一镜讲开场。第二镜讲过程，包含足够字数来形成分镜。'));
  let uploaded: Buffer | null = null;
  let uploadStatus = 200;
  const requests: { method: string; url: string; headers: Record<string, unknown> }[] = [];
  await mockRelay(t, async (req, res, body, url) => {
    requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    if (req.method === 'PUT' && url.pathname === '/v1/shares') {
      assert.equal(req.headers.authorization, 'Bearer tok-share');
      assert.equal(req.headers['content-type'], 'application/octet-stream');
      assert.equal(req.headers['content-length'], String(body.length));
      assert.equal(url.searchParams.get('name'), projectName);
      assert.ok(req.url?.includes('name=' + encodeURIComponent(projectName)));
      uploaded = body;
      if (uploadStatus === 200) return rpcOk(res, { ok: true });
      return rpcError(res, uploadStatus, 'FORBIDDEN', '团队未激活或已到期。');
    }
    if (req.method === 'GET' && url.pathname === '/v1/shares/share-1') {
      assert.equal(req.headers.authorization, 'Bearer tok-share');
      assert.ok(uploaded);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(uploaded.length) });
      res.end(uploaded);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/shares/broken') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end('not a bundle');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/rpc') {
      const rpc = parseRpc(body);
      if (rpc.method === 'team.login') return rpcOk(res, { token: 'tok-share', state: aliceState });
      if (rpc.method === 'team.logout') return rpcOk(res, { ok: true });
      return rpcError(res, 404, 'NOT_FOUND', 'bad method');
    }
    res.writeHead(404).end();
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  await expectTeamError(relay.dispatch('team.share', { projectId: original.id }), 'UNAUTHORIZED');
  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  assert.deepEqual(await relay.dispatch('team.share', { projectId: original.id }), { ok: true });
  assert.ok(uploaded && (uploaded as Buffer).length > 0);
  assert.equal((await readdir(root)).some((name) => name.startsWith('.team-bundle-')), false);

  const imported = await relay.dispatch('team.import', { shareId: 'share-1' });
  assert.ok(imported && typeof imported === 'object');
  const copy = imported as { id: string; name: string };
  assert.notEqual(copy.id, original.id);
  assert.equal(copy.name, projectName);
  const savedCopy = await store.get(copy.id);
  assert.equal(savedCopy.name, projectName);
  assert.equal(savedCopy.revision, 1);
  const mediaEntries = await readdir(join(root, 'media')).catch(() => []);
  assert.equal(mediaEntries.some((name) => name.startsWith('.clip-')), false);
  assert.equal((await readdir(root)).some((name) => name.startsWith('.team-bundle-')), false);

  await expectTeamError(relay.dispatch('team.import', { shareId: 'broken' }), 'IMPORT_FAILED');
  await expectTeamError(relay.dispatch('team.import', { shareId: '../escape' }), 'BAD_REQUEST');
  await expectTeamError(relay.dispatch('team.share', { projectId: 'not-a-project' }), 'BAD_REQUEST');

  uploadStatus = 403;
  await expectTeamError(relay.dispatch('team.share', { projectId: original.id }), 'FORBIDDEN');
  assert.equal((await readdir(root)).some((name) => name.startsWith('.team-bundle-')), false);

  // GET 401 清掉会话，回到访客。
  requests.length = 0;
  uploadStatus = 401;
  await expectTeamError(relay.dispatch('team.share', { projectId: original.id }), 'UNAUTHORIZED');
  assert.deepEqual(await relay.dispatch('team.state', {}), { user: null, team: null, shares: [] });
});

test('team.download 只按目录校验购买状态、校验 GLB 并写入持久化模型库', async (t) => {
  const { root, store } = await scratch(t);
  const glb = await readFile(GLB_URL);
  const requests: string[] = [];
  await mockRelay(t, async (req, res, body, url) => {
    requests.push(`${req.method} ${url.pathname} ${req.headers.authorization ?? ''}`);
    if (req.method === 'POST' && url.pathname === '/v1/rpc') {
      const rpc = parseRpc(body);
      if (rpc.method === 'team.login') return rpcOk(res, { token: 'tok-buyer', state: aliceState });
      if (rpc.method === 'team.catalog') {
        if (req.headers.authorization !== 'Bearer tok-buyer') return rpcError(res, 401, 'UNAUTHORIZED', 'expired');
        return rpcOk(res, {
          items: [
            { id: 'item-model', name: '目录模型名称', kind: 'model', priceCents: 100, size: glb.length, description: '虚拟模型', owned: true },
            { id: 'item-scene', name: '未购场景', kind: 'scene', priceCents: 200, size: glb.length, description: '', owned: false },
            { id: 'item-bad', name: '损坏模型', kind: 'model', priceCents: 100, size: 5, description: '', owned: true },
          ],
        });
      }
      return rpcError(res, 404, 'NOT_FOUND', 'bad method');
    }
    if (req.method === 'GET' && url.pathname === '/v1/catalog/item-model') {
      if (req.headers.authorization !== 'Bearer tok-buyer') return rpcError(res, 401, 'UNAUTHORIZED', 'expired');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(glb.length) });
      res.end(glb);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/catalog/item-bad') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(5) });
      res.end('notgl');
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/v1/catalog/')) {
      requests.push('UNEXPECTED_DOWNLOAD ' + url.pathname);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(glb);
      return;
    }
    res.writeHead(404).end();
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  await expectTeamError(relay.dispatch('team.download', { itemId: 'item-model' }), 'UNAUTHORIZED');
  requests.length = 0;
  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  await expectTeamError(relay.dispatch('team.download', { itemId: 'item-scene' }), 'FORBIDDEN');
  assert.equal(requests.some((line) => line.includes('GET /v1/catalog/')), false, '未购买不得请求文件');
  await expectTeamError(relay.dispatch('team.download', { itemId: 'missing' }), 'NOT_FOUND');
  assert.equal(requests.some((line) => line.includes('GET /v1/catalog/')), false, '不存在不得请求文件');

  const first = await relay.dispatch('team.download', { itemId: 'item-model', name: '伪造名称' });
  const firstCopy = first as { id: string; name: string };
  assert.equal(firstCopy.name, '目录模型名称');
  const src = sha256Hex(glb);
  assert.deepEqual(await readFile(join(root, 'models', src + '.glb')), glb);
  const library = JSON.parse(await readFile(join(root, 'models.json'), 'utf8')) as {
    revision: number; assets: { id: string; name: string; spec: { base?: { src: string } } }[];
  };
  assert.equal(library.assets.length, 1);
  assert.equal(library.assets[0]?.id, firstCopy.id);
  assert.equal(library.assets[0]?.name, '目录模型名称');
  assert.equal(library.assets[0]?.spec.base?.src, src);

  const again = await relay.dispatch('team.download', { itemId: 'item-model' });
  assert.deepEqual(again, first);
  const libraryAgain = JSON.parse(await readFile(join(root, 'models.json'), 'utf8')) as { revision: number; assets: unknown[] };
  assert.equal(libraryAgain.assets.length, 1, '重复下载不产生重复素材');

  await expectTeamError(relay.dispatch('team.download', { itemId: 'item-bad' }), 'DOWNLOAD_FAILED');
  const libraryAfterBad = JSON.parse(await readFile(join(root, 'models.json'), 'utf8')) as { assets: unknown[] };
  assert.equal(libraryAfterBad.assets.length, 1);
  const after = await readdir(root);
  assert.equal(after.some((name) => name.startsWith('.team-bundle-')), false);
  const mediaEntries = await readdir(join(root, 'media')).catch(() => []);
  assert.equal(mediaEntries.some((name) => name.startsWith('.clip-')), false);
});

test('team.code 仅在本机投递时透传 delivery:local，真实邮件保持 {sent:true}', async (t) => {
  const { root, store } = await scratch(t);
  let reply: Record<string, unknown> = { sent: true };
  let authHeader: string | undefined;
  await mockRelay(t, async (req, res, body) => {
    const rpc = parseRpc(body);
    if (rpc.method === 'team.code') {
      authHeader = req.headers.authorization;
      return rpcOk(res, reply);
    }
    if (rpc.method === 'team.login') return rpcOk(res, { token: 'tok-code-delivery', state: aliceState });
    return rpcError(res, 404, 'not_found', 'bad method');
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  assert.deepEqual(
    await relay.dispatch('team.code', { email: 'alice@example.com', purpose: 'login' }),
    { sent: true },
  );
  assert.equal(authHeader, undefined);
  reply = { sent: true, delivery: 'local' };
  assert.deepEqual(
    await relay.dispatch('team.code', { email: 'alice@example.com', purpose: 'login' }),
    { sent: true, delivery: 'local' },
  );
  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  reply = { sent: true };
  assert.deepEqual(
    await relay.dispatch('team.code', { email: 'alice@example.com', purpose: 'password' }),
    { sent: true },
  );
  assert.equal(authHeader, 'Bearer tok-code-delivery');
  reply = { sent: true, delivery: 'local' };
  assert.deepEqual(
    await relay.dispatch('team.code', { email: 'alice@example.com', purpose: 'password' }),
    { sent: true, delivery: 'local' },
  );
});

test('登录失败按 Relay 错误码返回明确中文提示，非登录 401 仍为登录失效且不泄露内部信息', async (t) => {
  const { root, store } = await scratch(t);
  let loginReply: { status: number; code: string; message: string; okEnvelope?: boolean } | null = null;
  await mockRelay(t, async (req, res, body) => {
    const rpc = parseRpc(body);
    if (rpc.method === 'team.login') {
      if (!loginReply) return rpcOk(res, { token: 'tok-login-errors', state: aliceState });
      if (loginReply.okEnvelope) {
        sendJson(res, 200, { ok: false, error: { code: loginReply.code, message: loginReply.message } });
        return;
      }
      return rpcError(res, loginReply.status, loginReply.code, loginReply.message);
    }
    if (rpc.method === 'team.create') {
      return rpcError(res, 401, 'auth_required', '请先登录');
    }
    return rpcError(res, 404, 'not_found', 'bad method');
  });
  const relay = createTeamRelay({ store, mediaRoot: root });

  loginReply = {
    status: 401,
    code: 'invalid_credentials',
    message: '邮箱、手机号或密码不正确 Bearer topsecret /srv/relay password: hunter2',
  };
  const badPassword = await expectTeamError(
    relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', password: 'wrong' }),
    'invalid_credentials',
  );
  assert.equal(badPassword.message, '邮箱、手机号或密码不正确。');
  assert.equal(badPassword.message.includes('登录已失效'), false);
  assert.equal(badPassword.message.includes('topsecret'), false);
  assert.equal(badPassword.message.includes('hunter2'), false);

  loginReply = { status: 400, code: 'invalid_code', message: '验证码错误或已过期' };
  const badCode = await expectTeamError(
    relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '000000' }),
    'invalid_code',
  );
  assert.equal(badCode.message, '验证码错误或已过期。');

  loginReply = { status: 200, code: 'invalid_code', message: '验证码错误或已过期', okEnvelope: true };
  const badCodeEnvelope = await expectTeamError(
    relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '000000' }),
    'invalid_code',
  );
  assert.equal(badCodeEnvelope.message, '验证码错误或已过期。');

  loginReply = { status: 403, code: 'email_phone_mismatch', message: '邮箱与手机号不匹配' };
  const mismatch = await expectTeamError(
    relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000009', code: '123456' }),
    'email_phone_mismatch',
  );
  assert.equal(mismatch.message, '邮箱与手机号不匹配。');

  loginReply = { status: 429, code: 'rate_limited', message: '操作过于频繁，请稍后再试' };
  const limited = await expectTeamError(
    relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', password: 'wrong' }),
    'rate_limited',
  );
  assert.equal(limited.message, '操作过于频繁，请稍后再试。');

  loginReply = { status: 500, code: 'internal_error', message: 'Error: ENOENT /srv/internal/db secret token: abc' };
  const internal = await expectTeamError(
    relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', password: 'wrong' }),
    'internal_error',
  );
  assert.equal(internal.message.includes('ENOENT'), false);
  assert.equal(internal.message.includes('secret'), false);
  assert.equal(internal.message.includes('/srv'), false);

  loginReply = { status: 400, code: 'mail_not_configured', message: '邮件服务未配置：请设置 RESEND_API_KEY 与 VMAKER_RELAY_FROM' };
  const mailConfig = await expectTeamError(
    relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' }),
    'mail_not_configured',
  );
  assert.equal(mailConfig.message.includes('RESEND_API_KEY'), false);
  assert.equal(mailConfig.message, '验证码邮件发送失败，请稍后重试。');

  loginReply = null;
  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  const expired = await expectTeamError(relay.dispatch('team.create', { name: '新团队' }), 'UNAUTHORIZED');
  assert.equal(expired.message, '登录已失效，请重新登录。');
  assert.deepEqual(await relay.dispatch('team.state', {}), { user: null, team: null, shares: [] });
});

test('team.download 支持首字符为 - 与 _ 的 Relay 随机 ID，重复下载不产生重复素材', async (t) => {
  const { root, store } = await scratch(t);
  const glb = await readFile(GLB_URL);
  const ids = ['-AbCdEfGhIjKlMnOp', '_AbCdEfGhIjKlMnOp'];
  const requests: string[] = [];
  await mockRelay(t, async (req, res, body, url) => {
    if (req.method === 'POST' && url.pathname === '/v1/rpc') {
      const rpc = parseRpc(body);
      if (rpc.method === 'team.login') return rpcOk(res, { token: 'tok-b64-ids', state: aliceState });
      if (rpc.method === 'team.catalog') {
        return rpcOk(res, {
          items: ids.map((id) => ({
            id, name: '随机编号模型', kind: 'model', priceCents: 100, size: glb.length, description: '', owned: true,
          })),
        });
      }
      return rpcError(res, 404, 'not_found', 'bad method');
    }
    if (req.method === 'GET' && ids.some((id) => url.pathname === '/v1/catalog/' + id)) {
      requests.push(url.pathname);
      res.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Content-Length': String(glb.length) });
      res.end(glb);
      return;
    }
    res.writeHead(404).end();
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  const first = await relay.dispatch('team.download', { itemId: ids[0] });
  const again = await relay.dispatch('team.download', { itemId: ids[0] });
  assert.deepEqual(again, first);
  const viaUnderscore = await relay.dispatch('team.download', { itemId: ids[1] });
  assert.deepEqual(viaUnderscore, first);
  assert.deepEqual(requests, [
    '/v1/catalog/' + ids[0],
    '/v1/catalog/' + ids[0],
    '/v1/catalog/' + ids[1],
  ]);
  const library = JSON.parse(await readFile(join(root, 'models.json'), 'utf8')) as { assets: unknown[] };
  assert.equal(library.assets.length, 1, '重复下载不产生重复素材');
});

test('Relay 素材与分享 ID 接受 base64url 与兼容短 ID，拒绝路径和非法字符', async (t) => {
  const { root, store } = await scratch(t);
  const accepted: string[] = [];
  await mockRelay(t, async (_req, res, body) => {
    const rpc = parseRpc(body);
    if (rpc.method === 'team.login') return rpcOk(res, { token: 'tok-id-check', state: aliceState });
    if (rpc.method === 'team.admin.grant') {
      accepted.push(String(rpc.params.itemId));
      return rpcOk(res, { ok: true });
    }
    return rpcError(res, 404, 'not_found', 'bad method');
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  const valid = ['-AbCdEfGhIjKlMnOp', '_AbCdEfGhIjKlMnOp', 'item-1', 'a'.repeat(64)];
  for (const itemId of valid) {
    assert.deepEqual(
      await relay.dispatch('team.admin.grant', { email: 'b@example.com', itemId, enabled: true }),
      { ok: true },
    );
  }
  assert.deepEqual(accepted, valid);
  const invalid = ['../escape', 'a/b', 'a\\b', '.hidden', 'a.b', 'a:b', '-..', '', 'a'.repeat(65), '标识'];
  for (const itemId of invalid) {
    await expectTeamError(
      relay.dispatch('team.admin.grant', { email: 'b@example.com', itemId, enabled: true }),
      'BAD_REQUEST',
    );
  }
  await expectTeamError(relay.dispatch('team.import', { shareId: '../escape' }), 'BAD_REQUEST');
});

const adminState = {
  ...aliceState,
  user: { ...aliceState.user, isAdmin: true },
};

test('team.admin.publish 仅管理员可从本机原始 GLB 发布，元数据与内容原样上传', async (t) => {
  const { root, store } = await scratch(t);
  const glb = await readFile(GLB_URL);
  const { src } = await saveModel(root, glb, new AbortController().signal);
  const calls: { method: string; path: string; auth?: string }[] = [];
  const puts: { meta: unknown; headers: Record<string, string | string[] | undefined>; body: Buffer }[] = [];
  let failMode: '' | 'redirect' | 'denied' = '';
  await mockRelay(t, async (req, res, body, url) => {
    calls.push({ method: req.method ?? '', path: url.pathname, auth: req.headers.authorization });
    if (req.method === 'POST' && url.pathname === '/v1/rpc') {
      const rpc = parseRpc(body);
      if (rpc.method === 'team.login') {
        if (rpc.params.email === 'alice@example.com') return rpcOk(res, { token: 'tok-admin-secret', state: adminState });
        return rpcOk(res, { token: 'tok-user-secret', state: aliceState });
      }
      if (rpc.method === 'team.state') {
        if (req.headers.authorization !== 'Bearer tok-admin-secret' && req.headers.authorization !== 'Bearer tok-user-secret') {
          return rpcError(res, 401, 'UNAUTHORIZED', 'expired');
        }
        return rpcOk(res, req.headers.authorization === 'Bearer tok-admin-secret' ? adminState : aliceState);
      }
      return rpcError(res, 404, 'NOT_FOUND', 'bad method');
    }
    if (req.method === 'PUT' && url.pathname === '/v1/catalog') {
      assert.equal(req.headers.authorization, 'Bearer tok-admin-secret');
      const rawMeta = String(req.headers['x-vmaker-meta'] ?? '');
      assert.match(rawMeta, /^[A-Za-z0-9_-]+$/);
      const meta = JSON.parse(Buffer.from(rawMeta, 'base64url').toString('utf8')) as Record<string, unknown>;
      puts.push({ meta, headers: req.headers, body });
      if (failMode === 'redirect') {
        res.writeHead(302, { Location: 'http://evil.example/catalog' }).end();
        return;
      }
      if (failMode === 'denied') {
        return rpcError(res, 403, 'FORBIDDEN', 'Bearer tok-admin-secret ' + 'tok-admin-secret 无权发布');
      }
      return rpcOk(res, {
        item: {
          id: 'item-new', name: meta.name, kind: meta.kind, priceCents: meta.priceCents,
          size: body.length, description: meta.description, listed: true, owned: false,
        },
      });
    }
    res.writeHead(404).end();
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  const valid = {
    src,
    name: '  中文模型名称  ',
    kind: 'model',
    priceCents: 1990,
    description: '  中文描述，含标点与 emoji 🚀  ',
  };
  await expectTeamError(relay.dispatch('team.admin.publish', valid), 'UNAUTHORIZED');
  assert.equal(calls.length, 0, '访客不得触发远端请求');

  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  const badInputs: Record<string, unknown>[] = [
    { ...valid, src: src.toUpperCase() },
    { ...valid, src: '../' + src.slice(3) },
    { ...valid, src: 'abc' },
    { ...valid, name: '   ' },
    { ...valid, name: 'x'.repeat(121) },
    { ...valid, name: '名称\n换行' },
    { ...valid, kind: 'video' },
    { ...valid, priceCents: 0 },
    { ...valid, priceCents: 1.5 },
    { ...valid, priceCents: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, priceCents: '1990' },
    { ...valid, description: '   ' },
    { ...valid, description: 'x'.repeat(2001) },
    { ...valid, description: '描述\u0007响铃' },
  ];
  const beforeInputs = calls.length;
  for (const input of badInputs) {
    await expectTeamError(relay.dispatch('team.admin.publish', input), 'BAD_REQUEST');
  }
  assert.equal(calls.length, beforeInputs, '输入校验失败不应请求 Relay');
  const missing = await expectTeamError(
    relay.dispatch('team.admin.publish', { ...valid, src: 'a'.repeat(64) }),
    'MODEL_UNAVAILABLE',
  );
  assert.ok(missing.message.includes('原模型'));
  assert.equal(calls.slice(beforeInputs).some((c) => c.method === 'PUT'), false, '本地文件无效不得上传');

  const published = await relay.dispatch('team.admin.publish', valid);
  assert.deepEqual(published, {
    item: {
      id: 'item-new', name: '中文模型名称', kind: 'model', priceCents: 1990,
      size: glb.length, description: '中文描述，含标点与 emoji 🚀', listed: true, owned: false,
    },
  });
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0]!.meta, {
    name: '中文模型名称', kind: 'model', priceCents: 1990, description: '中文描述，含标点与 emoji 🚀',
  });
  assert.equal(puts[0]!.headers['content-type'], 'application/octet-stream');
  assert.equal(puts[0]!.headers['content-length'], String(glb.length));
  assert.equal(puts[0]!.headers.authorization, 'Bearer tok-admin-secret');
  assert.ok(puts[0]!.body.equals(glb), '上传内容应与原始 GLB 完全一致');
  assert.equal(puts[0]!.body.length, glb.length);

  // 普通登录用户先经 team.state 确认不是管理员，不进入上传。
  await relay.dispatch('team.logout', {});
  await relay.dispatch('team.login', { email: 'bob@example.com', phone: '13800000002', password: 'bob-pass' });
  const before = calls.length;
  const forbidden = await expectTeamError(relay.dispatch('team.admin.publish', valid), 'FORBIDDEN');
  assert.ok(forbidden.message.includes('管理员'));
  assert.deepEqual(calls.slice(before).map((c) => c.path), ['/v1/rpc']);
  assert.equal(calls.slice(before).some((c) => c.method === 'PUT'), false, '非管理员不得上传');

  // 管理员上传遇到重定向与远端错误时安全失败，错误信息不泄露 token。
  await relay.dispatch('team.logout', {});
  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  failMode = 'redirect';
  await expectTeamError(relay.dispatch('team.admin.publish', valid), 'RELAY_REDIRECT');
  failMode = 'denied';
  const denied = await expectTeamError(relay.dispatch('team.admin.publish', valid), 'FORBIDDEN');
  assert.equal(denied.message.includes('tok-admin-secret'), false);
  assert.equal(denied.message.includes('Bearer tok-admin-secret'), false);
});

test('team.admin.edit 与 team.admin.listing 使用服务端会话并校验参数', async (t) => {
  const { root, store } = await scratch(t);
  const seen: { method: string; params: Record<string, unknown>; auth?: string }[] = [];
  await mockRelay(t, async (req, res, body) => {
    const rpc = parseRpc(body);
    if (rpc.method === 'team.login') {
      return rpcOk(res, { token: 'tok-admin-secret', state: adminState });
    }
    if (req.headers.authorization !== 'Bearer tok-admin-secret') {
      return rpcError(res, 401, 'UNAUTHORIZED', 'expired');
    }
    seen.push({ method: rpc.method, params: rpc.params, auth: req.headers.authorization });
    if (rpc.method === 'team.admin.edit' && rpc.params.itemId === 'item-deny') {
      return rpcError(res, 403, 'NOT_OWNER', 'Bearer tok-admin-secret token=tok-admin-secret 不可编辑');
    }
    if (rpc.method === 'team.admin.edit' || rpc.method === 'team.admin.listing') {
      return rpcOk(res, { ok: true });
    }
    return rpcError(res, 404, 'NOT_FOUND', 'bad method');
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  const edit = { itemId: 'item-1', name: '  新名称  ', kind: 'scene', priceCents: 250, description: '  新描述  ' };
  await expectTeamError(relay.dispatch('team.admin.edit', edit), 'UNAUTHORIZED');
  await expectTeamError(relay.dispatch('team.admin.listing', { itemId: 'item-1', listed: false }), 'UNAUTHORIZED');
  assert.equal(seen.length, 0, '无服务端会话不得调用远端');

  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  assert.deepEqual(await relay.dispatch('team.admin.edit', { ...edit, token: 'evil', auth: 'x' }), { ok: true });
  assert.deepEqual(seen.at(-1), {
    method: 'team.admin.edit',
    params: { itemId: 'item-1', name: '新名称', kind: 'scene', priceCents: 250, description: '新描述' },
    auth: 'Bearer tok-admin-secret',
  });
  assert.deepEqual(await relay.dispatch('team.admin.listing', { itemId: 'item_2-x', listed: false, token: 'evil' }), { ok: true });
  assert.deepEqual(seen.at(-1), {
    method: 'team.admin.listing',
    params: { itemId: 'item_2-x', listed: false },
    auth: 'Bearer tok-admin-secret',
  });

  for (const bad of [
    { ...edit, itemId: '../escape' },
    { ...edit, name: '   ' },
    { ...edit, name: 'x'.repeat(121) },
    { ...edit, name: '含\t制表符' },
    { ...edit, kind: 'other' },
    { ...edit, priceCents: 0 },
    { ...edit, priceCents: 2.5 },
    { ...edit, description: '' },
    { ...edit, description: 'x'.repeat(2001) },
    { ...edit, description: '描述\u0000空字符' },
  ]) {
    await expectTeamError(relay.dispatch('team.admin.edit', bad), 'BAD_REQUEST');
  }
  await expectTeamError(relay.dispatch('team.admin.listing', { itemId: 'item-1', listed: 'false' }), 'BAD_REQUEST');
  await expectTeamError(relay.dispatch('team.admin.listing', { itemId: 'bad/id', listed: true }), 'BAD_REQUEST');

  const denied = await expectTeamError(
    relay.dispatch('team.admin.edit', { ...edit, itemId: 'item-deny' }),
    'NOT_OWNER',
  );
  assert.equal(denied.message.includes('tok-admin-secret'), false);
});

test('team.catalog 穿透 listed 字段，缺省视为上架，已购下架素材仍可下载', async (t) => {
  const { root, store } = await scratch(t);
  const glb = await readFile(GLB_URL);
  const downloads: string[] = [];
  await mockRelay(t, async (req, res, body, url) => {
    if (req.method === 'POST' && url.pathname === '/v1/rpc') {
      const rpc = parseRpc(body);
      if (rpc.method === 'team.login') return rpcOk(res, { token: 'tok-buyer', state: aliceState });
      if (rpc.method === 'team.catalog') {
        return rpcOk(res, {
          items: [
            { id: 'item-off', name: '下架已购模型', kind: 'model', priceCents: 100, size: glb.length, description: '已购', listed: false, owned: true },
            { id: 'item-old', name: '旧服务素材', kind: 'scene', priceCents: 200, size: 10, description: '缺省', owned: false },
          ],
        });
      }
      return rpcError(res, 404, 'NOT_FOUND', 'bad method');
    }
    if (req.method === 'GET' && url.pathname === '/v1/catalog/item-off') {
      downloads.push(url.pathname);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(glb.length) });
      res.end(glb);
      return;
    }
    res.writeHead(404).end();
  });
  const relay = createTeamRelay({ store, mediaRoot: root });
  await relay.dispatch('team.login', { email: 'alice@example.com', phone: '13800000001', code: '123456' });
  assert.deepEqual(await relay.dispatch('team.catalog', {}), {
    items: [
      { id: 'item-off', name: '下架已购模型', kind: 'model', priceCents: 100, size: glb.length, description: '已购', listed: false, owned: true },
      { id: 'item-old', name: '旧服务素材', kind: 'scene', priceCents: 200, size: 10, description: '缺省', listed: true, owned: false },
    ],
  });
  await expectTeamError(relay.dispatch('team.download', { itemId: 'item-old' }), 'FORBIDDEN');
  assert.equal(downloads.length, 0);
  const downloaded = await relay.dispatch('team.download', { itemId: 'item-off' }) as { id: string; name: string };
  assert.equal(downloaded.name, '下架已购模型');
  assert.deepEqual(downloads, ['/v1/catalog/item-off']);
  const again = await relay.dispatch('team.download', { itemId: 'item-off' });
  assert.deepEqual(again, downloaded, '原授权可重复下载');
});
