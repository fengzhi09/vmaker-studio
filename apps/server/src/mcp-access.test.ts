import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { McpTokenGeneratedSchema, McpTokenStatusSchema } from '@vmaker/shared';
import { createMcpAccess, isMcpMethodAllowed } from './mcp-access.js';
import { ProjectStore } from './store.js';
import { createRoutes } from './routes.js';

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mcp-auth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function startServer(t: TestContext) {
  const root = await tempRoot(t);
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;
  const routes = createRoutes({ store: new ProjectStore(root), port, exportsDir: join(root, 'exports') });
  server.on('upgrade', routes.handleUpgrade);
  const clients: WebSocket[] = [];
  t.after(async () => {
    for (const client of clients) {
      try { client.terminate(); } catch { /* ignore */ }
    }
    routes.dispose();
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const track = (ws: WebSocket): WebSocket => {
    clients.push(ws);
    return ws;
  };
  return { root, port, routes, track };
}

async function openWs(url: string, origin?: string): Promise<WebSocket> {
  const ws = origin === undefined ? new WebSocket(url) : new WebSocket(url, { origin });
  await once(ws, 'open');
  return ws;
}

function rpc(ws: WebSocket, method: string, params: object = {}, extra: Record<string, unknown> = {}): Promise<any> {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`rpc timeout: ${method}`));
    }, 4000);
    const onMessage = (data: WebSocket.RawData) => {
      let payload: any;
      try { payload = JSON.parse(data.toString()); } catch { return; }
      if (payload.id !== id) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(payload);
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify({ id, method, params, ...extra }));
  });
}

function upgradeStatus(url: string, origin?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = origin === undefined ? new WebSocket(url) : new WebSocket(url, { origin });
    let settled = false;
    const finish = (status: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(status);
    };
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('upgrade timeout'));
    }, 4000);
    ws.on('open', () => {
      ws.terminate();
      finish(101);
    });
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      finish(res.statusCode ?? 0);
    });
    ws.on('error', () => finish(0));
    ws.on('close', () => finish(0));
  });
}

test('shared 令牌 schema 校验状态与一次性生成响应', () => {
  assert.equal(McpTokenStatusSchema.safeParse({ revision: 0, configured: false }).success, true);
  assert.equal(McpTokenStatusSchema.safeParse({ revision: 1, configured: true, token: 'sk-vmk-' + '0123456789abcdef' }).success, false);
  assert.equal(McpTokenStatusSchema.safeParse({ revision: -1, configured: false }).success, false);
  assert.equal(McpTokenStatusSchema.safeParse({ revision: 0, configured: false, extra: true }).success, false);
  assert.equal(McpTokenGeneratedSchema.safeParse({ revision: 1, configured: true, token: 'sk-vmk-' + '0123456789abcdef' }).success, true);
  assert.equal(McpTokenGeneratedSchema.safeParse({ revision: 1, configured: true, token: 'sk-vmk-' + '0123456789ABCDEF' }).success, false);
  assert.equal(McpTokenGeneratedSchema.safeParse({ revision: 1, configured: true, token: 'sk-vmk-' + '0123456789abcde' }).success, false);
  assert.equal(McpTokenGeneratedSchema.safeParse({ revision: 1, configured: true }).success, false);
});

test('生成、校验、轮换、撤销只落盘摘要且文件 0600，重启后读取', async t => {
  const root = await tempRoot(t);
  const access = createMcpAccess(root);
  assert.deepEqual(await access.status({}), { revision: 0, configured: false });
  assert.equal(await access.verify('sk-vmk-' + '0123456789abcdef'), false);

  const generated = await access.generate({ revision: 0 });
  assert.deepEqual({ revision: generated.revision, configured: generated.configured }, { revision: 1, configured: true });
  assert.match(generated.token, /^sk-vmk-[0-9a-f]{16}$/);
  assert.equal(await access.verify(generated.token), true);
  assert.equal(await access.verify(generated.token.toUpperCase()), false);
  assert.equal(await access.verify(generated.token.slice(0, -1)), false);
  assert.equal(await access.verify(`Bearer ${generated.token}`), false);
  assert.deepEqual(await access.status({}), { revision: 1, configured: true });

  const file = join(root, 'mcp-access.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const raw = await readFile(file, 'utf8');
  assert.equal(raw.includes(generated.token), false);
  assert.equal(raw.includes(generated.token.slice(7)), false);
  const stored = JSON.parse(raw);
  assert.deepEqual(Object.keys(stored).sort(), ['revision', 'sha256']);
  assert.equal(stored.revision, 1);
  assert.match(stored.sha256, /^[0-9a-f]{64}$/);

  const restarted = createMcpAccess(root);
  assert.deepEqual(await restarted.status({}), { revision: 1, configured: true });
  assert.equal(await restarted.verify(generated.token), true);

  await assert.rejects(restarted.generate({ revision: 0 }), (err: any) => err.code === 'CONFLICT');
  await assert.rejects(restarted.revoke({ revision: 0 }), (err: any) => err.code === 'CONFLICT');
  await assert.rejects(restarted.status({ unexpected: true }), (err: any) => err.code === 'BAD_REQUEST');
  await assert.rejects(restarted.generate({ revision: 1, extra: true }), (err: any) => err.code === 'BAD_REQUEST');

  const rotated = await restarted.generate({ revision: 1 });
  assert.equal(rotated.revision, 2);
  assert.notEqual(rotated.token, generated.token);
  assert.equal(await restarted.verify(generated.token), false);
  assert.equal(await access.verify(rotated.token), true);

  const revoked = await restarted.revoke({ revision: 2 });
  assert.deepEqual(revoked, { revision: 3, configured: false });
  assert.equal('token' in revoked, false);
  assert.equal(await restarted.verify(rotated.token), false);
  const afterRevoke = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(afterRevoke).sort(), ['revision']);
  assert.equal(afterRevoke.revision, 3);

  const next = await restarted.generate({ revision: 3 });
  assert.equal(next.revision, 4);
  assert.equal(await access.verify(next.token), true);
});

test('并发生成与轮换共享互斥队列，仅一次成功', async t => {
  const root = await tempRoot(t);
  const a = createMcpAccess(root);
  const b = createMcpAccess(root);
  const results = await Promise.allSettled([
    a.generate({ revision: 0 }),
    b.generate({ revision: 0 }),
    a.generate({ revision: 0 }),
  ]);
  const ok = results.filter(result => result.status === 'fulfilled');
  const failed = results.filter(result => result.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(failed.length, 2);
  for (const failure of failed) {
    assert.equal(failure.status, 'rejected');
    assert.equal((failure.reason as any).code, 'CONFLICT');
  }
  const first = (ok[0] as PromiseFulfilledResult<any>).value;
  const status = await b.status({});
  assert.deepEqual(status, { revision: 1, configured: true });
  assert.equal(await b.verify(first.token), true);

  const revokeResults = await Promise.allSettled([
    a.revoke({ revision: 1 }),
    b.revoke({ revision: 1 }),
  ]);
  assert.equal(revokeResults.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(revokeResults.filter(result => result.status === 'rejected').length, 1);
  assert.deepEqual(await a.status({}), { revision: 2, configured: false });
});

test('损坏、缺失和符号链接令牌文件鉴权失败且拒绝覆盖', async t => {
  const root = await tempRoot(t);
  const access = createMcpAccess(root);
  assert.deepEqual(await access.status({}), { revision: 0, configured: false });

  const file = join(root, 'mcp-access.json');
  await writeFile(file, '{broken', 'utf8');
  await assert.rejects(access.status({}), (err: any) => err.code === 'CORRUPT');
  assert.equal(await access.verify('sk-vmk-' + '0123456789abcdef'), false);
  await assert.rejects(access.generate({ revision: 0 }), (err: any) => err.code === 'CORRUPT');
  assert.equal(await readFile(file, 'utf8'), '{broken');

  await rm(file);
  const target = join(root, 'target.txt');
  await writeFile(target, 'target-content', 'utf8');
  await symlink(target, file);
  assert.equal(await access.verify('sk-vmk-' + '0123456789abcdef'), false);
  await assert.rejects(access.status({}), (err: any) => err.code === 'CORRUPT');
  await assert.rejects(access.generate({ revision: 0 }), (err: any) => err.code === 'CORRUPT');
  await assert.rejects(access.revoke({ revision: 0 }), (err: any) => err.code === 'CORRUPT');
  assert.equal(await readFile(target, 'utf8'), 'target-content');

  const missingRoot = join(root, 'missing');
  await mkdir(missingRoot);
  const missing = createMcpAccess(missingRoot);
  assert.deepEqual(await missing.status({}), { revision: 0, configured: false });
  assert.equal(await missing.verify('sk-vmk-' + '0123456789abcdef'), false);
});

test('允许清单显式覆盖本机方法与 MCP 心跳，不含付费、设置或任意方法', () => {
  for (const method of [
    'mcp.ping', 'project.list.all', 'project.get.one', 'project.import.check', 'project.save.one', 'project.delete.one',
    'demo.list.all', 'demo.get.one', 'workspace.list.all', 'workspace.save.one', 'workspace.delete.one',
    'library.list.all', 'library.save.one', 'library.delete.one',
    'model.list.all', 'model.save.one', 'model.delete.one', 'model.inspect.one', 'model.repair.list',
    'model.industrial.audit', 'model.density.catalog', 'model.density.lookup', 'model.reconstruct.status',
    'model.reconstruct.one', 'model.assembly.fit', 'model.rig.one', 'model.replace.one', 'model.rerender.one',
    'parts.list.all', 'parts.save.one', 'parts.delete.one', 'audio.list.all', 'audio.save.one', 'audio.delete.one',
    'assets.series.clone', 'assets.series.export', 'assets.series.import', 'usage.overview', 'usage.list',
    'scene.info', 'scene.preview', 'scene.render', 'media.render.mp4', 'media.render.cancel',
  ]) {
    assert.equal(isMcpMethodAllowed(method), true, method);
  }
  for (const method of [
    'provider.settings.save', 'music.settings.save', 'media.image.generate', 'media.video.generate',
    'media.voice.generate', 'media.music.generate', 'media.ai.suggest', 'scene.suggest',
    'model.review.one', 'model.repair.one', 'model.sculta.generate', 'tripo.create', 'tripo.rig',
    'publish.create', 'team.login', 'film.start', 'mcp.token.status', 'mcp.token.generate', 'mcp.token.revoke',
    'arbitrary.method', '',
  ]) {
    assert.equal(isMcpMethodAllowed(method), false, method);
  }
});

test('/ws 管理令牌需同源 Origin，拒绝令牌字段和非管理 mcp.*', async t => {
  const { port, track } = await startServer(t);
  const origin = `http://127.0.0.1:${port}`;
  const base = `ws://127.0.0.1:${port}/ws`;

  const noOrigin = track(await openWs(base));
  const denied = await rpc(noOrigin, 'mcp.token.status', {});
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'FORBIDDEN');
  const oldBusiness = await rpc(noOrigin, 'project.list.all', {});
  assert.equal(oldBusiness.ok, true);

  const admin = track(await openWs(base, origin));
  const initial = await rpc(admin, 'mcp.token.status', {});
  assert.equal(initial.ok, true);
  assert.deepEqual(initial.result, { revision: 0, configured: false });
  assert.equal('token' in initial.result, false);

  const tokenField = await rpc(admin, 'project.list.all', {}, { token: 'sk-vmk-' + '0'.repeat(16) });
  assert.equal(tokenField.ok, false);
  assert.equal(tokenField.error.code, 'FORBIDDEN');

  const nonManagement = await rpc(admin, 'mcp.ping', {});
  assert.equal(nonManagement.ok, false);
  assert.equal(nonManagement.error.code, 'FORBIDDEN');

  const generated = await rpc(admin, 'mcp.token.generate', { revision: 0 });
  assert.equal(generated.ok, true);
  assert.equal(generated.result.revision, 1);
  assert.equal(generated.result.configured, true);
  assert.match(generated.result.token, /^sk-vmk-[0-9a-f]{16}$/);
  const status = await rpc(admin, 'mcp.token.status', {});
  assert.deepEqual(status.result, { revision: 1, configured: true });
  assert.equal(JSON.stringify(status).includes(generated.result.token), false);

  await assert.rejects(rpc(admin, 'mcp.token.generate', { revision: 0 }).then((res: any) => {
    if (res.ok) throw new Error('should fail');
    throw Object.assign(new Error('conflict'), { code: res.error.code });
  }), (err: any) => err.code === 'CONFLICT');

  const revoked = await rpc(admin, 'mcp.token.revoke', { revision: 1 });
  assert.equal(revoked.ok, true);
  assert.deepEqual(revoked.result, { revision: 2, configured: false });
  assert.equal(JSON.stringify(revoked).includes('token'), false);
});

test('/mcp/ws 独立升级：允许无 Origin，拒绝查询串 token 与跨源 Origin', async t => {
  const { port } = await startServer(t);
  const url = `ws://127.0.0.1:${port}/mcp/ws`;
  assert.equal(await upgradeStatus(`${url}?token=` + 'sk-vmk-' + '0123456789abcdef'), 403);
  assert.equal(await upgradeStatus(`${url}?foo=bar`), 403);
  assert.equal(await upgradeStatus(url, 'http://evil.example'), 403);
  assert.equal(await upgradeStatus(url, `http://127.0.0.1:${port}`), 101);
  assert.equal(await upgradeStatus(url), 101);
});

test('/mcp/ws 鉴权、区分 UNAUTHORIZED 与 FORBIDDEN、白名单及旧连接即时失效', async t => {
  const { port, track } = await startServer(t);
  const origin = `http://127.0.0.1:${port}`;
  const admin = track(await openWs(`ws://127.0.0.1:${port}/ws`, origin));
  const generated = await rpc(admin, 'mcp.token.generate', { revision: 0 });
  assert.equal(generated.ok, true);
  const token = generated.result.token as string;

  const mcp = track(await openWs(`ws://127.0.0.1:${port}/mcp/ws`));
  const noToken = await rpc(mcp, 'mcp.ping', {});
  assert.equal(noToken.ok, false);
  assert.equal(noToken.error.code, 'UNAUTHORIZED');
  const wrongToken = await rpc(mcp, 'mcp.ping', {}, { token: 'sk-vmk-' + '0'.repeat(16) });
  assert.equal(wrongToken.error.code, 'UNAUTHORIZED');
  const wrongFormat = await rpc(mcp, 'mcp.ping', {}, { token: 'sk-vmk-' + 'xyz' });
  assert.equal(wrongFormat.error.code, 'UNAUTHORIZED');

  const ping = await rpc(mcp, 'mcp.ping', {}, { token });
  assert.equal(ping.ok, true);
  assert.deepEqual(ping.result, { online: true });

  const pingParams = await rpc(mcp, 'mcp.ping', { extra: true }, { token });
  assert.equal(pingParams.ok, false);
  assert.equal(pingParams.error.code, 'BAD_REQUEST');

  for (const method of [
    'provider.settings.save', 'music.settings.save', 'media.image.generate', 'media.video.generate',
    'media.voice.generate', 'media.music.generate', 'scene.suggest', 'model.review.one', 'model.repair.one',
    'tripo.create', 'publish.create', 'team.login', 'film.start', 'mcp.token.status', 'mcp.token.generate',
    'mcp.token.revoke', 'unknown.method',
  ]) {
    const res = await rpc(mcp, method, {}, { token });
    assert.equal(res.ok, false, method);
    assert.equal(res.error.code, 'FORBIDDEN', method);
  }

  const allowedList = await rpc(mcp, 'project.list.all', {}, { token });
  assert.equal(allowedList.ok, true);
  const usage = await rpc(mcp, 'usage.overview', {}, { token });
  assert.equal(usage.ok, true);

  const cancelNoToken = await rpc(mcp, 'media.render.cancel', { requestId: 'r1' });
  assert.equal(cancelNoToken.ok, false);
  assert.equal(cancelNoToken.error.code, 'UNAUTHORIZED');
  const cancelWrongToken = await rpc(mcp, 'media.render.cancel', { requestId: 'r1' }, { token: 'sk-vmk-' + '1'.repeat(16) });
  assert.equal(cancelWrongToken.error.code, 'UNAUTHORIZED');
  const cancelAllowed = await rpc(mcp, 'media.render.cancel', { requestId: 'r1' }, { token });
  assert.equal(cancelAllowed.ok, true);
  assert.deepEqual(cancelAllowed.result, { cancelled: false });

  const stale = await rpc(mcp, 'media.render.mp4', { project: {}, agent: true }, { token });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'FORBIDDEN');

  const rotated = await rpc(admin, 'mcp.token.generate', { revision: 1 });
  assert.equal(rotated.ok, true);
  const newToken = rotated.result.token as string;
  assert.notEqual(newToken, token);
  const oldSocketOldToken = await rpc(mcp, 'mcp.ping', {}, { token });
  assert.equal(oldSocketOldToken.ok, false);
  assert.equal(oldSocketOldToken.error.code, 'UNAUTHORIZED');
  const oldSocketNewToken = await rpc(mcp, 'mcp.ping', {}, { token: newToken });
  assert.equal(oldSocketNewToken.ok, true);
  const oldTokenCancel = await rpc(mcp, 'media.render.cancel', { requestId: 'r1' }, { token });
  assert.equal(oldTokenCancel.error.code, 'UNAUTHORIZED');

  const revoked = await rpc(admin, 'mcp.token.revoke', { revision: 2 });
  assert.equal(revoked.ok, true);
  const afterRevoke = await rpc(mcp, 'mcp.ping', {}, { token: newToken });
  assert.equal(afterRevoke.ok, false);
  assert.equal(afterRevoke.error.code, 'UNAUTHORIZED');
  const fresh = track(await openWs(`ws://127.0.0.1:${port}/mcp/ws`));
  const freshPing = await rpc(fresh, 'mcp.ping', {}, { token: newToken });
  assert.equal(freshPing.error.code, 'UNAUTHORIZED');
});

test('/ws 跨源 Origin 升级被拒绝', async t => {
  const { port } = await startServer(t);
  assert.equal(await upgradeStatus(`ws://127.0.0.1:${port}/ws`, 'http://evil.example'), 403);
  assert.equal(await upgradeStatus(`ws://127.0.0.1:${port}/ws`, `http://127.0.0.1:${port}`), 101);
});
