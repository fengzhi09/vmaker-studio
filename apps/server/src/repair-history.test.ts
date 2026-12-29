import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { ModelReviewCheck, ModelReviewResult } from './model-review.js';
import {
  beginRound, cancelRound, finish, history, list, saveVersion, settleRound, type Patch, type Version,
} from './repair-history.js';
import { createRoutes } from './routes.js';
import { ProjectStore, StoreError } from './store.js';

const signal = new AbortController().signal;
const digest = (char: string) => char.repeat(64);
const baseSrc = digest('a');
const nextSrc = digest('b');
const thirdSrc = digest('c');
const key = 'clip:0';

function checks(issue = false): ModelReviewCheck[] {
  return [
    { kind: '穿模', status: issue ? 'issue' : 'clear', frame: 1, angle: 0, evidence: '正面未见明显插入。', fix: issue ? '上移模型。' : '保持。' },
    { kind: '动作', status: 'clear', frame: 2, angle: 90, evidence: '侧面动作自然。', fix: '保持。' },
    { kind: '协调', status: 'clear', frame: 1, angle: 0, evidence: '手脚配合协调。', fix: '保持。' },
    { kind: '保真度', status: 'clear', frame: 2, angle: 90, evidence: '与设计图一致。', fix: '保持。' },
  ];
}

function review(): ModelReviewResult {
  return { model: 'MiniMax-M4', requestId: 'trace-1', tokens: 12, checks: checks() };
}

function version(overrides: Partial<Version> = {}): Version {
  const runId = overrides.runId ?? randomUUID();
  const round = overrides.round ?? 1;
  const src = overrides.src ?? nextSrc;
  return {
    id: randomUUID(),
    runId,
    round,
    limit: overrides.limit ?? 3,
    baseSrc: overrides.baseSrc ?? baseSrc,
    parentSrc: overrides.parentSrc ?? (round === 1 ? (overrides.baseSrc ?? baseSrc) : baseSrc),
    src,
    key: overrides.key ?? key,
    action: '下蹲',
    createdAt: Date.now(),
    summary: '修正鞋底穿地。',
    patch: { liftCm: 1 },
    before: checks(true),
    ...overrides,
  };
}

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'vmaker-repair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function isCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (err: unknown) => err instanceof StoreError && err.code === code);
}

test('轮次防重入、防跳轮、轮数上限与复验前不可推进', async t => {
  const root = await fixture(t);
  const runId = randomUUID();
  await beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: baseSrc, key }, signal);
  await isCode(beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: baseSrc, key }, signal), 'BUSY');
  const first = version({ runId, round: 1, limit: 2, src: nextSrc });
  await saveVersion(root, first, signal);
  await isCode(beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: baseSrc, key }, signal), 'CONFLICT');
  await isCode(beginRound(root, { runId, round: 3, limit: 2, baseSrc, src: first.src, key }, signal), 'BAD_REQUEST');
  await isCode(beginRound(root, { runId, round: 2, limit: 2, baseSrc, src: first.src, key }, signal), 'BAD_REQUEST');
  await finish(root, first.id, review(), signal);
  await isCode(beginRound(root, { runId, round: 2, limit: 3, baseSrc, src: first.src, key }, signal), 'BAD_REQUEST');
  await beginRound(root, { runId, round: 2, limit: 2, baseSrc, src: first.src, key }, signal);
  const second = version({ runId, round: 2, limit: 2, parentSrc: first.src, src: thirdSrc });
  await saveVersion(root, second, signal);
  const saved = await list(root, { baseSrc, key }, signal);
  assert.deepEqual(saved.map(item => [item.round, item.src]), [[1, first.src], [2, second.src]]);
  assert.ok(saved[0].review);
  await isCode(beginRound(root, { runId, round: 2, limit: 2, baseSrc, src: first.src, key }, signal), 'CONFLICT');
});

test('首轮必须从起点开始，后续输入只能来自本运行已复验版本或起点', async t => {
  const root = await fixture(t);
  const runId = randomUUID();
  await isCode(beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: nextSrc, key }, signal), 'BAD_REQUEST');
  await isCode(beginRound(root, { runId, round: 2, limit: 2, baseSrc, src: baseSrc, key }, signal), 'BAD_REQUEST');
  await beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: baseSrc, key }, signal);
  const first = version({ runId, round: 1, limit: 2, src: nextSrc });
  await saveVersion(root, first, signal);
  await finish(root, first.id, review(), signal);
  await isCode(beginRound(root, { runId, round: 2, limit: 2, baseSrc, src: digest('d'), key }, signal), 'BAD_REQUEST');
  await beginRound(root, { runId, round: 2, limit: 2, baseSrc, src: baseSrc, key }, signal);
  await saveVersion(root, version({ runId, round: 2, limit: 2, parentSrc: baseSrc, src: thirdSrc }), signal);
});

test('补丁范围、实际变化、模型摘要与记录大小严格校验', async t => {
  const root = await fixture(t);
  const start = async (runId: string, actionKey = key) =>
    beginRound(root, { runId, round: 1, limit: 1, baseSrc, src: baseSrc, key: actionKey }, signal);
  const reject = async (patch: Patch, extra: Partial<Version> = {}, actionKey = key) => {
    const runId = randomUUID();
    await start(runId, actionKey);
    await isCode(saveVersion(root, version({
      runId, round: 1, limit: 1, key: actionKey, patch, ...extra,
    }), signal), 'BAD_REQUEST');
    await cancelRound(root, { baseSrc, key: actionKey, runId, round: 1 }, signal);
  };
  await reject({});
  await reject({ liftCm: 0, swing: 1, curl: 0, leanDeg: 0, smooth: 0, refit: false });
  await reject({ liftCm: 4.1 });
  await reject({ armOutDeg: -3.1 });
  await reject({ swing: 1.26 });
  await reject({ curl: 0.26 });
  await reject({ leanDeg: 8.1 });
  await reject({ smooth: 0.66 });
  await reject({ hair: 'red' });
  await reject({ refit: true }, { src: digest('e') }, 'crouch');
  await reject({ liftCm: 1 }, { src: baseSrc });
  await reject({ liftCm: 1 }, { summary: '字'.repeat(301) });
  await reject({ liftCm: 1 }, { id: 'not-uuid' });
  await reject({ liftCm: 1 }, { before: checks(true).slice(0, 3) });

  // 不同动作键互不干扰，且无实际变化不落盘。
  const runId = randomUUID();
  await start(runId);
  await saveVersion(root, version({ runId, round: 1, limit: 1, patch: { refit: true } }), signal);
  assert.deepEqual((await history(root, { baseSrc, key }, signal)).map(item => item.patch), [{ refit: true }]);
  const saved = await list(root, { baseSrc, key }, signal);
  assert.equal(saved.length, 1);
  assert.equal((await list(root, { baseSrc, key: 'crouch' }, signal)).length, 0);
});

test('结束记录阻止同轮重复登记且保持有限，新运行与取消后重试不受影响', async t => {
  const root = await fixture(t);
  const runId = randomUUID();
  await beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: baseSrc, key }, signal);
  await settleRound(root, { baseSrc, key, runId, round: 1, summary: '修正后内容没有变化，未创建新版本。' }, signal);
  await isCode(beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: baseSrc, key }, signal), 'CONFLICT');
  assert.equal((await list(root, { baseSrc, key }, signal)).length, 0);
  for (let i = 0; i < 23; i++) {
    const id = randomUUID();
    await beginRound(root, { runId: id, round: 1, limit: 1, baseSrc, src: baseSrc, key }, signal);
    await settleRound(root, { baseSrc, key, runId: id, round: 1, summary: '无变化。' }, signal);
  }
  const file = JSON.parse(await readFile(path.join(root, 'model-repairs', baseSrc, key + '.json'), 'utf8')) as {
    settled?: unknown[]; pending?: unknown;
  };
  assert.ok((file.settled?.length ?? 0) > 0 && (file.settled?.length ?? 0) <= 20);
  assert.equal(file.pending, undefined);
  const retry = randomUUID();
  await beginRound(root, { runId: retry, round: 1, limit: 1, baseSrc, src: baseSrc, key }, signal);
  await cancelRound(root, { baseSrc, key, runId: retry, round: 1 }, signal);
  await beginRound(root, { runId: retry, round: 1, limit: 1, baseSrc, src: baseSrc, key }, signal);
  await cancelRound(root, { baseSrc, key, runId: retry, round: 1 }, signal);
});

test('复验写回只能一次，复验失败不破坏版本，取消轮次后可重试', async t => {
  const root = await fixture(t);
  const runId = randomUUID();
  await beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: baseSrc, key }, signal);
  await cancelRound(root, { baseSrc, key, runId, round: 1 }, signal);
  await beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: baseSrc, key }, signal);
  const first = version({ runId, round: 1, limit: 2, src: nextSrc });
  await saveVersion(root, first, signal);
  const done = await finish(root, first.id, review(), signal);
  assert.equal(done.review?.model, 'MiniMax-M4');
  await isCode(finish(root, first.id, review(), signal), 'CONFLICT');
  const stored = await list(root, { baseSrc, key }, signal);
  assert.equal(stored[0].review?.requestId, 'trace-1');
  assert.equal(stored.length, 1);
});

test('历史按模型和动作隔离，保存多个运行与完整轮次，重新读取仍存在', async t => {
  const root = await fixture(t);
  const runA = randomUUID();
  const runB = randomUUID();
  for (const runId of [runA, runB]) {
    await beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: baseSrc, key }, signal);
    const one = version({ runId, round: 1, limit: 2, src: nextSrc });
    await saveVersion(root, one, signal);
    await finish(root, one.id, review(), signal);
    await beginRound(root, { runId, round: 2, limit: 2, baseSrc, src: nextSrc, key }, signal);
    await saveVersion(root, version({ runId, round: 2, limit: 2, parentSrc: nextSrc, src: thirdSrc }), signal);
  }
  await beginRound(root, { runId: randomUUID(), round: 1, limit: 1, baseSrc: digest('f'), src: digest('f'), key }, signal);
  const otherKey = randomUUID();
  await beginRound(root, { runId: otherKey, round: 1, limit: 1, baseSrc, src: baseSrc, key: 'crouch' }, signal);
  await saveVersion(root, version({ runId: otherKey, round: 1, limit: 1, baseSrc, src: nextSrc, key: 'crouch' }), signal);

  const versions = await list(root, { baseSrc, key }, signal);
  assert.deepEqual(versions.map(item => item.runId), [runA, runA, runB, runB]);
  assert.deepEqual(versions.map(item => item.round), [1, 2, 1, 2]);
  const other = await list(root, { baseSrc, key: 'crouch' }, signal);
  assert.deepEqual(other.map(item => item.runId), [otherKey]);
  const otherModel = await list(root, { baseSrc: digest('f'), key }, signal);
  assert.equal(otherModel.length, 0);
  assert.deepEqual(await list(root, { baseSrc, key }, signal), versions);
});

test('路由读取历史且复验入口拦截 repairId 并核对动作、模型与 inspection', async t => {
  const root = await fixture(t);
  const runId = randomUUID();
  await beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: baseSrc, key }, signal);
  const first = version({ runId, round: 1, limit: 2, src: nextSrc, action: '下蹲' });
  await saveVersion(root, first, signal);
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const routes = createRoutes({ store: new ProjectStore(root), port, exportsDir: path.join(root, 'exports') });
  server.on('upgrade', routes.handleUpgrade);
  t.after(() => {
    routes.dispose();
    server.close();
  });
  async function rpc(method: string, params: object) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
    await once(ws, 'open');
    const id = randomUUID();
    ws.send(JSON.stringify({ id, method, params }));
    const [message] = await once(ws, 'message');
    ws.close();
    return JSON.parse(message.toString()) as { ok: boolean; result?: { versions: Version[] }; error?: { code: string; message: string } };
  }
  const listed = await rpc('model.repair.list', { baseSrc, key });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.result?.versions.map(item => item.id), [first.id]);

  const badId = await rpc('model.review.one', { action: '下蹲', frames: [1], board: 'x', repairId: 'bad' });
  assert.equal(badId.ok, false);
  assert.equal(badId.error?.code, 'BAD_REQUEST');
  const wrongAction = await rpc('model.review.one', {
    action: '奔跑', frames: [1], board: 'x', repairId: first.id,
    inspection: { src: first.src, key },
  });
  assert.equal(wrongAction.ok, false);
  assert.equal(wrongAction.error?.code, 'BAD_REQUEST');
  const wrongInspection = await rpc('model.review.one', {
    action: '下蹲', frames: [1], board: 'x', repairId: first.id,
    inspection: { src: baseSrc, key },
  });
  assert.equal(wrongInspection.ok, false);
  assert.equal(wrongInspection.error?.code, 'BAD_REQUEST');
  const notFound = await rpc('model.review.one', {
    action: '下蹲', frames: [1], board: 'x', repairId: randomUUID(),
    inspection: { src: first.src, key },
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.error?.code, 'NOT_FOUND');
  const after = await list(root, { baseSrc, key }, signal);
  assert.equal(after[0].review, undefined);
});

test('历史修复记录兼容旧裤腿缺省报告与新裙摆 contactTarget 报告', async t => {
  const root = await fixture(t);
  const runId = randomUUID();
  await beginRound(root, { runId, round: 1, limit: 2, baseSrc, src: baseSrc, key }, signal);
  const legacy = version({ runId, round: 1, limit: 2, src: nextSrc });
  await saveVersion(root, legacy, signal);
  const legacyReview: ModelReviewResult = {
    ...review(),
    inspection: {
      supported: true, samples: 120, hz: 120,
      contact: { count: 12, frame: 2 },
    },
  };
  await finish(root, legacy.id, legacyReview, signal);
  await beginRound(root, { runId, round: 2, limit: 2, baseSrc, src: nextSrc, key }, signal);
  const skirt = version({ runId, round: 2, limit: 2, parentSrc: nextSrc, src: thirdSrc });
  await saveVersion(root, skirt, signal);
  const skirtReview: ModelReviewResult = {
    ...review(),
    inspection: {
      supported: true, samples: 120, hz: 120,
      contactTarget: 'skirt', contact: { count: 100, frame: 4 },
    },
  };
  await finish(root, skirt.id, skirtReview, signal);
  const listed = await list(root, { baseSrc, key }, signal);
  assert.equal(listed.length, 2);
  const legacyInspection = listed[0].review?.inspection;
  const skirtInspection = listed[1].review?.inspection;
  assert.ok(legacyInspection?.supported && legacyInspection.contactTarget === undefined);
  assert.ok(skirtInspection?.supported && skirtInspection.contactTarget === 'skirt');
  assert.ok(skirtInspection?.supported && skirtInspection.contact?.count === 100);
});
