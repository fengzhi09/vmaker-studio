import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeDemo, type Project } from '@vmaker/shared';
import { WebSocket } from 'ws';
import type { renderMp4 } from './render.js';
import { createRoutes } from './routes.js';
import { ProjectStore } from './store.js';

function projectNamed(name: string): Project {
  return { ...makeDemo(), name: '渲染队列-' + name } as Project;
}

function connect(port: number) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
  const messages: Array<Record<string, unknown>> = [];
  ws.on('message', (data) => {
    messages.push(JSON.parse(data.toString()) as Record<string, unknown>);
  });
  async function waitFor(predicate: (message: Record<string, unknown>) => boolean, label = '消息') {
    for (let i = 0; i < 400; i += 1) {
      const found = messages.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('等待超时：' + label + '，已收到 ' + JSON.stringify(messages));
  }
  return {
    ws,
    messages,
    async open() {
      await once(ws, 'open');
    },
    send(method: string, params: object): string {
      const id = randomUUID();
      ws.send(JSON.stringify({ id, method, params }));
      return id;
    },
    waitFor,
    async response(id: string) {
      return await waitFor(
        (message) => message.id === id && (message.ok === true || message.ok === false),
        '响应 ' + id,
      );
    },
    async event(id: string, event: string, position?: number) {
      return await waitFor(
        (message) => message.id === id && message.event === event && (position === undefined || message.position === position),
        event + ' ' + id,
      );
    },
    close() {
      ws.close();
    },
  };
}

interface FakeRenderCall {
  project: Project;
  signal: AbortSignal;
  mute: boolean;
  agent: boolean;
  preset: string;
  succeed: () => void;
  fail: (message?: string) => void;
}

async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'render-queue-'));
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const renders: FakeRenderCall[] = [];
  const render = ((
    project: Project,
    _filePath: string,
    _onProgress: (done: number, total: number) => void,
    signal: AbortSignal,
    mute = false,
    agent = false,
    preset = '720p',
  ) => {
    if (signal.aborted) {
      const err = new Error('渲染已取消');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    return new Promise<void>((resolve, reject) => {
      renders.push({
        project,
        signal,
        mute,
        agent,
        preset,
        succeed: () => resolve(),
        fail: (message = '模拟渲染失败') => reject(new Error(message)),
      });
      signal.addEventListener('abort', () => {
        const err = new Error('渲染已取消');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    });
  }) as unknown as typeof renderMp4;
  const routes = createRoutes({
    store: new ProjectStore(root),
    port,
    exportsDir: join(root, 'exports'),
    render,
  });
  server.on('upgrade', routes.handleUpgrade);
  t.after(async () => {
    routes.dispose();
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  return { port, renders };
}

async function waitUntil(predicate: () => boolean, label: string) {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('等待超时：' + label);
}

test('本机导出显式排队：自动导出不 BUSY，成功/失败/取消后继续调度，手动导出与 agent 契约不变', async (t) => {
  const { port, renders } = await setup(t);
  const a = connect(port);
  await a.open();
  const b = connect(port);
  await b.open();
  const c = connect(port);
  await c.open();
  const manual = connect(port);
  await manual.open();
  const agent = connect(port);
  await agent.open();
  const badQueue = connect(port);
  await badQueue.open();
  const d = connect(port);
  await d.open();
  t.after(() => {
    for (const client of [a, b, c, manual, agent, badQueue, d]) client.close();
  });

  const idA = a.send('media.render.mp4', { project: projectNamed('A'), queue: true, preset: 'portrait' });
  await waitUntil(() => renders.length === 1, 'A 开始渲染');
  assert.equal(renders[0]!.project.name, '渲染队列-A');
  assert.equal(renders[0]!.mute, false);
  assert.equal(renders[0]!.agent, false);
  assert.equal(renders[0]!.preset, 'portrait');

  const idB = b.send('media.render.mp4', { project: projectNamed('B'), queue: true });
  await b.event(idB, 'render.queued', 1);
  const idC = c.send('media.render.mp4', { project: projectNamed('C'), queue: true });
  await c.event(idC, 'render.queued', 2);

  const idManual = manual.send('media.render.mp4', { project: projectNamed('手动') });
  const manualReply = await manual.response(idManual);
  assert.equal((manualReply.error as { code: string }).code, 'BUSY');
  assert.match((manualReply.error as { message: string }).message, /已有渲染任务进行中/);
  const idFalse = manual.send('media.render.mp4', { project: projectNamed('手动2'), queue: false });
  assert.equal(((await manual.response(idFalse)).error as { code: string }).code, 'BUSY');

  const idAgent = agent.send('media.render.mp4', { project: projectNamed('付费'), queue: true, agent: true });
  assert.equal(((await agent.response(idAgent)).error as { code: string }).code, 'BAD_REQUEST');
  const idBadQueue = badQueue.send('media.render.mp4', { project: projectNamed('坏参数'), queue: 'yes' });
  assert.equal(((await badQueue.response(idBadQueue)).error as { code: string }).code, 'BAD_REQUEST');
  assert.equal(renders.length, 1, '被拒请求不得启动渲染或付费调用');

  renders[0]!.succeed();
  const replyA = await a.response(idA);
  assert.equal(replyA.ok, true);
  assert.match(String((replyA.result as { url: string }).url), /^\/exports\/.*\.mp4$/);
  await waitUntil(() => renders.length === 2, 'B 接续渲染');
  await b.event(idB, 'render.started');
  assert.equal(renders[1]!.project.name, '渲染队列-B');

  renders[1]!.fail();
  const replyB = await b.response(idB);
  assert.equal(replyB.ok, false);
  assert.equal((replyB.error as { code: string }).code, 'RENDER_FAILED');
  await waitUntil(() => renders.length === 3, 'B 失败后 C 接续渲染');
  await c.event(idC, 'render.started');
  assert.equal(renders[2]!.project.name, '渲染队列-C');

  const idD = d.send('media.render.mp4', { project: projectNamed('D'), queue: true });
  await d.event(idD, 'render.queued', 1);
  c.close();
  await waitUntil(() => renders[2]!.signal.aborted, 'C 断开后取消副本');
  await waitUntil(() => renders.length === 4, 'C 取消后 D 接续渲染');
  await d.event(idD, 'render.started');
  assert.equal(renders[3]!.project.name, '渲染队列-D');
  renders[3]!.succeed();
  assert.equal((await d.response(idD)).ok, true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(renders.length, 4, '成功/失败/取消均只调度队列中的下一个，不重复调度');
});

test('本机导出排队有界：等待中断开或取消即释放并更新位次，不额外触发渲染', async (t) => {
  const { port, renders } = await setup(t);
  const a = connect(port);
  await a.open();
  const b = connect(port);
  await b.open();
  const c = connect(port);
  await c.open();
  const d = connect(port);
  await d.open();
  const e = connect(port);
  await e.open();
  const e2 = connect(port);
  await e2.open();
  t.after(() => {
    for (const client of [a, b, c, d, e, e2]) client.close();
  });

  const idA = a.send('media.render.mp4', { project: projectNamed('A'), queue: true });
  await waitUntil(() => renders.length === 1, 'A 开始渲染');
  const idB = b.send('media.render.mp4', { project: projectNamed('B'), queue: true });
  await b.event(idB, 'render.queued', 1);
  const idC = c.send('media.render.mp4', { project: projectNamed('C'), queue: true });
  await c.event(idC, 'render.queued', 2);
  const idD = d.send('media.render.mp4', { project: projectNamed('D'), queue: true });
  await d.event(idD, 'render.queued', 3);

  const idFull = e.send('media.render.mp4', { project: projectNamed('满'), queue: true });
  const fullReply = await e.response(idFull);
  assert.equal((fullReply.error as { code: string }).code, 'BUSY');
  assert.match((fullReply.error as { message: string }).message, /队列已满/);

  b.close();
  await c.event(idC, 'render.queued', 1);
  await d.event(idD, 'render.queued', 2);
  const idE = e2.send('media.render.mp4', { project: projectNamed('E'), queue: true });
  await e2.event(idE, 'render.queued', 3);

  const idCancel = c.send('media.render.cancel', { requestId: idC });
  const cancelReply = await c.response(idCancel);
  assert.deepEqual(cancelReply.result, { cancelled: true });
  const cancelled = await c.response(idC);
  assert.equal((cancelled.error as { code: string }).code, 'CANCELLED');
  await d.event(idD, 'render.queued', 1);
  await e2.event(idE, 'render.queued', 2);

  d.close();
  await e2.event(idE, 'render.queued', 1);

  renders[0]!.succeed();
  assert.equal((await a.response(idA)).ok, true);
  await waitUntil(() => renders.length === 2, 'E 接续渲染');
  await e2.event(idE, 'render.started');
  assert.equal(renders[1]!.project.name, '渲染队列-E');
  renders[1]!.succeed();
  assert.equal((await e2.response(idE)).ok, true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(renders.length, 2, '被断开或取消的等待任务不得产生渲染');
});
