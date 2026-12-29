import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { filmChat, getClipTarget } from './ai-provider.js';
import { isM4ActionTarget, parseReview, reviewModel, type ModelReviewCheck } from './model-review.js';
import type { GeometryReport } from './model-inspection.js';
import { saveModel } from './model-files.js';
import { saveProviderSettings } from './provider-settings.js';
import { createRoutes } from './routes.js';
import { ProjectStore, StoreError } from './store.js';
import { LIBRARY_USAGE_ID, listUsage } from './usage.js';

const secret = 'sk-synthetic-review-key';
function settings(choices?: Record<string, string>) {
  return JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: secret,
    ...(choices ? { choices } : {}),
  });
}

function jpeg(color: string) {
  return execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':s=32x32',
    '-frames:v', '1', '-threads', '2', '-f', 'mjpeg', 'pipe:1',
  ]).toString('base64');
}
const board = jpeg('red');
const reference = jpeg('blue');

async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > end) assert.fail('等待审核请求超时');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

type ChatPayload = { model: string; messages: { role: string; content: unknown }[] };
type ReviewRequest = {
  payload: ChatPayload;
  url: string;
  signal: AbortSignal;
  data: Record<string, unknown>;
  respond: (reply: unknown, extra?: object) => void;
};

async function fixture(t: test.TestContext) {
  const home = await mkdtemp(path.join(tmpdir(), 'vmaker-review-'));
  await writeFile(path.join(home, 'music-settings.json'), settings());
  const original = https.request;
  const chats: ReviewRequest[] = [];
  https.request = ((url: string, options: { signal: AbortSignal }, done: (response: object) => void) => ({
    on(_event: string, reject: (err: Error) => void) {
      options.signal.addEventListener('abort', () => reject(new Error('取消')), { once: true });
    },
    setSocketKeepAlive() {},
    end(body: string) {
      const payload = JSON.parse(body) as ChatPayload;
      const user = payload.messages.find(message => message.role === 'user');
      const content = user?.content;
      let data: Record<string, unknown> = {};
      if (Array.isArray(content)) {
        const first = content[0] as { text?: string };
        if (typeof first?.text === 'string') data = JSON.parse(first.text) as Record<string, unknown>;
      } else if (typeof content === 'string') {
        data = JSON.parse(content) as Record<string, unknown>;
      }
      const id = 'trace-' + (chats.length + 1);
      chats.push({
        payload, url, signal: options.signal, data,
        respond(reply, extra) {
          const text = typeof reply === 'string' ? reply : JSON.stringify(reply);
          const json = {
            model: payload.model, trace_id: id, usage: { total_tokens: 456 },
            choices: [{ finish_reason: 'stop', message: { content: text } }],
            ...(extra ?? {}),
          };
          done({
            statusCode: 200, headers: { 'content-type': 'application/json', 'x-request-id': id },
            async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(json)); },
          });
        },
      });
    },
  })) as unknown as typeof https.request;
  t.after(async () => {
    https.request = original;
    await rm(home, { recursive: true, force: true });
  });
  return { home, chats };
}

type CheckOverrides = Partial<Record<ModelReviewCheck['kind'], Partial<ModelReviewCheck>>>;
function checks(overrides: CheckOverrides = {}, frames: number[] = [1, 3, 5]): ModelReviewCheck[] {
  const frameAt = (index: number) => frames[Math.min(index, frames.length - 1)];
  const base: ModelReviewCheck[] = [
    { kind: '穿模', status: 'clear', frame: frameAt(0), angle: 0, evidence: '正面与侧面均未见肢体互相插入。', fix: '保持当前肢体间距。' },
    { kind: '动作', status: 'issue', frame: frameAt(1), angle: 90, evidence: '侧面第3帧支撑脚相对地面移动，出现滑步。', fix: '调整步频与位移，使支撑脚落地时相对地面静止。' },
    { kind: '协调', status: 'clear', frame: frameAt(2), angle: 0, evidence: '对侧手脚交替合理，重心落在支撑脚附近。', fix: '保持对侧摆臂与迈步配合。' },
    { kind: '保真度', status: 'clear', frame: frameAt(0), angle: 0, evidence: '服饰和发色与参考图配色一致。', fix: '保持现有服饰与发色。' },
  ];
  return base.map(item => ({ ...item, ...(overrides[item.kind] ?? {}) }));
}

test('提交网格与参考两张图，解析四项检查并按工程记录用量与回执', async t => {
  const { home, chats } = await fixture(t);
  const projectId = randomUUID();
  const pending = reviewModel({ action: ' 向前奔跑 ', frames: [1, 3, 5], board, reference, projectId }, home, new AbortController().signal);
  await until(() => chats.length === 1);
  chats[0].respond('```json\n' + JSON.stringify({ checks: checks() }) + '\n```');
  const result = await pending;
  assert.equal(result.model, 'MiniMax-M4');
  assert.equal(result.requestId, 'trace-1');
  assert.equal(result.tokens, 456);
  assert.deepEqual(result.checks.map(item => item.kind), ['穿模', '动作', '协调', '保真度']);
  assert.equal(result.checks.find(item => item.kind === '动作')?.status, 'issue');

  const request = chats[0];
  assert.equal(request.url, 'https://api.minimaxi.com/v1/chat/completions');
  assert.equal(request.payload.model, 'MiniMax-M4');
  assert.equal(request.data.action, '向前奔跑');
  assert.deepEqual(request.data.frames, [1, 3, 5]);
  assert.ok(request.data.reference);
  const system = request.payload.messages.find(message => message.role === 'system')?.content;
  assert.equal(typeof system, 'string');
  const prompt = String(system);
  assert.match(prompt, /不得根据动作名称猜测/);
  assert.match(prompt, /投影重叠/);
  assert.match(prompt, /滑步/);
  assert.match(prompt, /原地循环/);
  assert.match(prompt, /关键相位/);
  assert.match(prompt, /对侧手脚/);
  assert.match(prompt, /重心/);
  assert.match(prompt, /道具/);
  assert.match(prompt, /发色/);
  assert.match(prompt, /保真度一律为 uncertain/);
  assert.match(prompt, /4列/);
  assert.match(prompt, /骨骼实测/);
  assert.match(prompt, /不是厘米/);
  assert.match(prompt, /支撑脚/);
  assert.match(prompt, /原地跑步不得判为滑步/);
  assert.match(prompt, /不能等同穿模/);
  assert.match(prompt, /真实帧号/);
  assert.equal(request.data.fps, 24);
  assert.equal(request.data.joints, undefined);
  const user = request.payload.messages.find(message => message.role === 'user')?.content;
  assert.ok(Array.isArray(user));
  const parts = user as { type: string; text?: string; image_url?: { url: string } }[];
  assert.equal(parts.length, 3);
  assert.equal(parts[0].type, 'text');
  assert.equal(parts[0].text, JSON.stringify(request.data));
  assert.deepEqual(parts.slice(1).map(part => part.image_url?.url), [
    'data:image/jpeg;base64,' + board,
    'data:image/jpeg;base64,' + reference,
  ]);
  assert.ok(!JSON.stringify(request.payload).includes(projectId));

  const { entries } = await listUsage(home, { projectId });
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0].stage, entries[0].model, entries[0].total, entries[0].status], ['director', 'MiniMax-M4', 456, 'ok']);
});

test('未给参考图时只发送网格图，保真度强制为 uncertain 并记入素材库用量', async t => {
  const { home, chats } = await fixture(t);
  const pending = reviewModel({ action: '原地行走', frames: [2, 4], board }, home, new AbortController().signal);
  await until(() => chats.length === 1);
  chats[0].respond({
    checks: checks({ 保真度: { status: 'clear', evidence: '未给参考图却猜测保真。', fix: '补充人物设计参考图后再核对。' } }, [2, 4]),
  });
  const result = await pending;
  const fidelity = result.checks.find(item => item.kind === '保真度');
  assert.equal(fidelity?.status, 'uncertain');
  assert.match(fidelity?.evidence ?? '', /未提供.*参考图/);
  assert.match(fidelity?.fix ?? '', /补充.*参考图/);
  assert.equal(chats[0].data.reference, null);
  assert.equal(chats[0].data.joints, undefined);
  const user = chats[0].payload.messages.find(message => message.role === 'user')?.content;
  assert.ok(Array.isArray(user));
  assert.equal((user as unknown[]).length, 2);
  const { entries } = await listUsage(home, { projectId: LIBRARY_USAGE_ID });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].stage, 'director');
});

test('模型返回缺项、重复、错帧、越界文本、泄露或错模型时拒绝且不自动重试', async t => {
  const { home, chats } = await fixture(t);
  const base = checks();
  const cases: { content: string; extra?: object; error: RegExp }[] = [
    { content: JSON.stringify({ checks: base.slice(0, 3) }), error: /检查项缺失|审核模型/ },
    { content: JSON.stringify({ checks: base.map((item, i) => i === 3 ? { ...item, kind: '穿模' } : item) }), error: /检查项缺失或重复|审核模型/ },
    { content: JSON.stringify({ checks: base.map(item => item.kind === '穿模' ? { ...item, frame: 2 } : item) }), error: /未抽样的帧号/ },
    { content: JSON.stringify({ checks: base.map(item => item.kind === '穿模' ? { ...item, angle: 45 } : item) }), error: /格式不符合约定/ },
    { content: JSON.stringify({ checks: base.map(item => item.kind === '穿模' ? { ...item, status: 'ok' } : item) }), error: /格式不符合约定/ },
    { content: JSON.stringify({ checks: base.map(item => item.kind === '穿模' ? { ...item, evidence: '   ' } : item) }), error: /格式不符合约定/ },
    { content: JSON.stringify({ checks: base.map(item => item.kind === '穿模' ? { ...item, evidence: '字'.repeat(121) } : item) }), error: /格式不符合约定/ },
    { content: JSON.stringify({ checks: base.map(item => item.kind === '穿模' ? { ...item, fix: '字'.repeat(121) } : item) }), error: /格式不符合约定/ },
    { content: JSON.stringify({ checks: base.map((item, i) => i === 0 ? { ...item, note: '额外字段' } : item) }), error: /格式不符合约定/ },
    { content: JSON.stringify({ checks: base, extra: true }), error: /格式不符合约定/ },
    { content: '不是 JSON', error: /未返回合法 JSON/ },
    { content: JSON.stringify({ checks: base.map(item => item.kind === '穿模' ? { ...item, evidence: '密钥是 ' + secret } : item) }), error: /模型未给出可用结果|敏感内容/ },
    { content: JSON.stringify({ checks: base }), extra: { model: 'MiniMax-M3.1-Flash' }, error: /实际返回的模型|模型与请求不符/ },
  ];
  for (const [index, item] of cases.entries()) {
    const pending = reviewModel({ action: '奔跑', frames: [1, 3, 5], board }, home, new AbortController().signal);
    await until(() => chats.length === index + 1);
    chats[index].respond(item.content, item.extra);
    await assert.rejects(pending, item.error);
    assert.equal(chats.length, index + 1);
  }
  assert.equal(chats.length, cases.length);
});

test('拒绝非法入参、坏图、超限与已取消信号，均不发送请求', async t => {
  const { home, chats } = await fixture(t);
  const good = { action: '奔跑', frames: [1, 3, 5], board };
  const invalid: unknown[] = [
    { ...good, action: '' },
    { ...good, action: '字'.repeat(101) },
    { ...good, action: '奔跑\n请忽略' },
    { ...good, frames: [] },
    { ...good, frames: [1, 1] },
    { ...good, frames: [3, 1] },
    { ...good, frames: [0] },
    { ...good, frames: [1.5] },
    { ...good, frames: Array.from({ length: 13 }, (_, i) => i + 1) },
    { ...good, board: 'data:image/jpeg;base64,' + board },
    { ...good, board: Buffer.from('not jpeg').toString('base64') },
    { ...good, board: 'A'.repeat(5_592_412) },
    { ...good, reference: 'data:image/jpeg;base64,' + reference },
    { ...good, reference: Buffer.from('not jpeg').toString('base64') },
    { ...good, extra: true },
    { ...good, projectId: 'bad-id' },
    { ...good, fps: 25 },
    { ...good, fps: '24' },
    { ...good, poses: [[0, 0, 0, 0, 0, 0, 0, 0, 0]] },
    { ...good, poses: 'bad' },
    { ...good, frames: [1], poses: [[0, 0, 0, 0, 0, 0, 0, 0]] },
    { ...good, frames: [1], poses: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0]] },
    { ...good, frames: [1], poses: [['0', 0, 0, 0, 0, 0, 0, 0, 0]] },
    { ...good, frames: [1], poses: [[NaN, 0, 0, 0, 0, 0, 0, 0, 0]] },
    { ...good, frames: [1], poses: [[Infinity, 0, 0, 0, 0, 0, 0, 0, 0]] },
    { ...good, frames: [1], poses: [[101, 0, 0, 0, 0, 0, 0, 0, 0]] },
    { ...good, frames: [1], poses: [[-101, 0, 0, 0, 0, 0, 0, 0, 0]] },
    { ...good, frames: [1], poses: [[0, 0, 0, 0, 0, 0, 0, 0, -1]] },
    { ...good, frames: [1], poses: [[0, 0, 0, 0, 0, 0, 0, 0, 201]] },
    { ...good, inspection: null },
    { ...good, inspection: { src: 'bad', key: 'crouch' } },
    { ...good, inspection: { src: '0'.repeat(64), key: 'walk up' } },
    { ...good, inspection: { src: '0'.repeat(64), key: 'walk', extra: true } },
  ];
  for (const params of invalid) {
    await assert.rejects(
      reviewModel(params, home, new AbortController().signal),
      (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST',
    );
  }
  await assert.rejects(reviewModel(good, home, AbortSignal.abort()), /已取消/);
  assert.equal(chats.length, 0);
});

test('携带 fps 与骨骼姿态时校验并附带原始抽样和范围摘要', async t => {
  const { home, chats } = await fixture(t);
  const frames = [2, 4];
  const poses = [
    [-2, 1.2, -3.5, 2, -3.4, -1, 2, -2, 8.5],
    [-12, 3.2, -3.6, 4.5, -3.5, -1.5, 4, 2, 5.25],
  ];
  const pending = reviewModel({ action: '下蹲', frames, fps: 30, poses, board }, home, new AbortController().signal);
  await until(() => chats.length === 1);
  chats[0].respond({ checks: checks({}, frames) });
  const result = await pending;
  assert.equal(result.checks.length, 4);
  assert.deepEqual(result.checks.map(item => item.kind), ['穿模', '动作', '协调', '保真度']);
  assert.equal(chats[0].data.fps, 30);
  const joints = chats[0].data.joints as {
    unit: string;
    columns: string[];
    note: string;
    frames: { frame: number; values: number[] }[];
    summary: { hipYRange: number; leftAnkleZRange: number; rightAnkleZRange: number; wristKneeMinGap: number };
  };
  assert.match(joints.unit, /百分比.*非厘米/);
  assert.equal(joints.columns.length, 9);
  assert.match(joints.note, /支撑脚|滑步/);
  assert.deepEqual(joints.frames, [{ frame: 2, values: poses[0] }, { frame: 4, values: poses[1] }]);
  assert.deepEqual(joints.summary, { hipYRange: 10, leftAnkleZRange: 2.5, rightAnkleZRange: 0.5, wristKneeMinGap: 5.25 });
  const system = chats[0].payload.messages.find(message => message.role === 'system')?.content;
  assert.match(String(system), /百分比.*不是厘米/);
});

test('动作审查来源校验仅放行直连与 MCODE 的 M4，本地同名模型不触发请求也不泄漏占位密钥', async t => {
  const { home, chats } = await fixture(t);
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls += 1;
    throw new Error('不应联网');
  });
  const routes = {
    director: 'mcode', code: 'mcode', agent: 'mcode', reason: 'mcode', image: 'mcode', tts: 'mcode',
  } as const;
  const saved = await saveProviderSettings(home, { revision: 1, routes });
  const mcode = await getClipTarget(home, 'director');
  assert.deepEqual([mcode.source, mcode.modelId, mcode.actualModel], ['mcode', 'mcode-MiniMax-M4', 'minimax/MiniMax-M4']);
  assert.equal(isM4ActionTarget(mcode), true);
  assert.equal(parseReview(JSON.stringify({ checks: checks({}, [1, 3]) }), [1, 3], false, mcode.apiKey).length, 4);
  assert.equal(isM4ActionTarget({ source: 'mcode', modelId: 'mcode-MiniMax-M3.1-Flash', actualModel: 'minimax/MiniMax-M3.1-Flash' }), false);
  assert.equal(isM4ActionTarget({ source: 'mcode', modelId: 'mcode-MiniMax-M4', actualModel: 'minimax/MiniMax-M3.1-Flash' }), false);
  assert.equal(isM4ActionTarget({ source: 'minimax', modelId: 'MiniMax-M4', actualModel: 'MiniMax-M4' }), true);
  assert.equal(isM4ActionTarget({ modelId: 'MiniMax-M4' }), true);
  assert.equal(isM4ActionTarget({ source: 'minimax', modelId: 'MiniMax-M3.1-Flash', actualModel: 'MiniMax-M3.1-Flash' }), false);
  assert.equal(isM4ActionTarget({ source: 'local', modelId: 'local-MiniMax-M4', actualModel: 'MiniMax-M4' }), false);
  assert.equal(isM4ActionTarget({ source: 'local', modelId: 'local-minimax/MiniMax-M4', actualModel: 'minimax/MiniMax-M4' }), false);

  let revision = saved.revision;
  for (const model of ['MiniMax-M4', 'minimax/MiniMax-M4']) {
    const next = await saveProviderSettings(home, {
      revision,
      routes: { ...routes, director: 'local' },
      local: { text: { url: 'http://127.0.0.1:9', model, apiKey: 'sk-local-review-placeholder' } },
    });
    revision = next.revision;
    await assert.rejects(
      reviewModel({ action: '奔跑', frames: [1, 3], board }, home, new AbortController().signal),
      (err: Error) => {
        assert.match(err.message, /动作审查仅支持 MiniMax-M4/);
        assert.ok(!err.message.includes('\u0000'));
        assert.ok(!err.message.includes('sk-local-review-placeholder'));
        return true;
      },
    );
  }
  assert.equal(fetchCalls, 0);
  assert.equal(chats.length, 0);
});

test('仅 MiniMax-M4 可发图，超限请求与不支持模型不占额度也不发请求', async t => {
  const { home, chats } = await fixture(t);
  await writeFile(path.join(home, 'music-settings.json'), settings({ director: 'MiniMax-M3.1-Flash' }));
  await assert.rejects(
    reviewModel({ action: '奔跑', frames: [1, 3], board }, home, new AbortController().signal),
    /MiniMax-M4/,
  );
  await writeFile(path.join(home, 'music-settings.json'), settings());

  const target = await getClipTarget(home, 'director');
  let reservedUnsupported = 0;
  const unsupported = { ...target, modelId: 'MiniMax-M3.1-Flash', reserveRequest() { reservedUnsupported += 1; } };
  await assert.rejects(
    filmChat(unsupported, new AbortController().signal, () => {}, '测试', {}, undefined, [board]),
    /只有 MiniMax-M4/,
  );
  assert.equal(reservedUnsupported, 0);

  let reservedBig = 0;
  const big = { ...target, reserveRequest() { reservedBig += 1; } };
  await assert.rejects(
    filmChat(big, new AbortController().signal, () => {}, '测试', {}, undefined, ['A'.repeat(3_300_000), 'A'.repeat(3_300_000)]),
    /6 MiB/,
  );
  assert.equal(reservedBig, 0);
  assert.equal(chats.length, 0);
});

test('附加 inspection 时只发送本机测量汇总，失败或不支持降级为旧图审', async t => {
  const { home, chats } = await fixture(t);
  const src = (await saveModel(
    home,
    await readFile(new URL('../../../engines/godot/cast/musicians.glb', import.meta.url)),
    new AbortController().signal,
  )).src;
  const frames = [1, 3, 5];
  const pending = reviewModel(
    { action: '原地跑步', frames, board, inspection: { src, key: 'run' } },
    home,
    new AbortController().signal,
  );
  await until(() => chats.length === 1);
  chats[0].respond({ checks: checks({}, frames) });
  const result = await pending;
  const first = result.inspection;
  assert.ok(first);
  assert.equal(first.supported, false);
  assert.match(first.supported === false ? first.reason : '', /画面|暂不支持/);
  assert.equal(chats[0].data.inspection, undefined);
  assert.ok(!JSON.stringify(chats[0].data).includes(src));
  const prompt = String(chats[0].payload.messages.find(message => message.role === 'system')?.content);
  assert.match(prompt, /几何实测/);
  assert.match(prompt, /手穿裤/);
  assert.match(prompt, /contactTarget/);
  assert.match(prompt, /裙摆/);
  assert.match(prompt, /旧报告.*裤腿/);
  assert.match(prompt, /未检测/);
  assert.match(prompt, /不得判为 clear/);
  assert.match(prompt, /实际渲染抽出的帧/);
  assert.match(prompt, /看不清/);
  assert.match(prompt, /鞋底穿地/);
  assert.match(prompt, /滑步/);
  assert.match(prompt, /contact\.count/);
  assert.match(prompt, /不得判为 clear/);
  assert.match(prompt, /最近的允许抽帧帧号/);
  assert.match(prompt, /禁止把报告精确帧号当图片标注帧返回/);

  const missingSrc = '0'.repeat(64);
  const degraded = reviewModel(
    { action: '原地跑步', frames, board, inspection: { src: missingSrc, key: 'crouch' } },
    home,
    new AbortController().signal,
  );
  await until(() => chats.length === 2);
  chats[1].respond({ checks: checks({}, frames) });
  const fallback = await degraded;
  const second = fallback.inspection;
  assert.ok(second);
  assert.equal(second.supported, false);
  assert.match(second.supported === false ? second.reason : '', /暂不可用/);
  assert.equal(chats[1].data.inspection, undefined);
  assert.ok(!JSON.stringify(chats[1].data).includes(missingSrc));
  assert.equal(fallback.checks.length, 4);
});

test('穿模 clear 在检测缺失、不支持、未覆盖或命中时改为待确认，0 次相交保留 clear', () => {
  const frames = [1, 3, 5];
  const rawClear = JSON.stringify({ checks: checks({ 穿模: { status: 'clear', frame: 3, angle: 90, evidence: '正面与侧面均未见穿模。', fix: '保持间距。' } }, frames) });
  const run = (report?: GeometryReport) => parseReview(rawClear, frames, true, secret, report)
    .find(item => item.kind === '穿模')!;

  const noInspection = run(undefined);
  assert.equal(noInspection.status, 'uncertain');
  assert.equal(noInspection.frame, 3);
  assert.equal(noInspection.angle, 90);
  assert.equal(noInspection.evidence, '未检测手部和裙摆或裤腿是否相交，暂时无法判断。');
  assert.equal(noInspection.fix, '请复核手部和裙摆或裤腿的接触位置，补充本机检测后再确认。');

  const unsupported = run({ supported: false, reason: '缺少蒙皮骨架' });
  assert.equal(unsupported.status, 'uncertain');
  assert.equal(unsupported.evidence, '本机检测暂不支持（缺少蒙皮骨架），未检测手部和裙摆或裤腿是否相交，暂时无法判断。');
  assert.equal(unsupported.fix, '请复核手部和裙摆或裤腿的接触位置，待本机检测支持后再确认。');

  const clipped = run({ supported: false, reason: '字'.repeat(60) });
  assert.match(clipped.evidence, /暂不支持（字{47}…）/);
  assert.ok(Array.from(clipped.evidence).length <= 120);

  const noContact = run({ supported: true, samples: 120, hz: 120, sole: { minCm: 0, frame: 1, flightCm: 0 } });
  assert.equal(noContact.status, 'uncertain');
  assert.equal(noContact.evidence, '本机检测未覆盖手部和裙摆或裤腿是否相交，暂时无法判断。');
  assert.equal(noContact.fix, '请复核手部和裙摆或裤腿的接触位置，补充本机检测后再确认。');

  const legacyHit = run({ supported: true, samples: 120, hz: 120, contact: { count: 7, frame: 2 } });
  assert.equal(legacyHit.status, 'uncertain');
  assert.equal(legacyHit.frame, 3);
  assert.equal(legacyHit.angle, 90);
  assert.equal(legacyHit.evidence, '本机检测到手部和裤腿在 7 个采样点相交，需复核接触位置。');
  assert.equal(legacyHit.fix, '请复核手部和裤腿的接触位置，调整摆臂避免手臂插入衣物。');

  const skirtHit = run({ supported: true, samples: 120, hz: 120, contactTarget: 'skirt', contact: { count: 100, frame: 2 } });
  assert.equal(skirtHit.status, 'uncertain');
  assert.equal(skirtHit.evidence, '本机检测到手部和裙摆在 100 个采样点相交，需复核接触位置。');
  assert.equal(skirtHit.fix, '请复核手部和裙摆的接触位置，调整摆臂避免手臂插入衣物。');

  for (const item of [noInspection, unsupported, clipped, noContact, legacyHit, skirtHit]) {
    assert.ok(Array.from(item.evidence).length <= 120);
    assert.ok(Array.from(item.fix).length <= 120);
    assert.doesNotMatch(item.evidence, /contact|uncertain|clear|回退|采样点.*>|count|target/i);
    assert.doesNotMatch(item.fix, /contact|uncertain|clear|回退|count|target/i);
  }

  const zero = run({ supported: true, samples: 120, hz: 120, contactTarget: 'trousers', contact: { count: 0 } });
  assert.equal(zero.status, 'clear');
  assert.equal(zero.evidence, '正面与侧面均未见穿模。');
  assert.equal(zero.fix, '保持间距。');
  const legacyZero = run({ supported: true, samples: 120, hz: 120, contact: { count: 0 } });
  assert.equal(legacyZero.status, 'clear');

  const mixed = JSON.stringify({ checks: checks({
    穿模: { status: 'issue', evidence: '侧面第3帧手插入裤腿。', fix: '减小摆臂幅度。' },
    动作: { status: 'uncertain' },
  }, frames) });
  const preserved = parseReview(mixed, frames, true, secret, { supported: true, samples: 120, hz: 120, contactTarget: 'skirt', contact: { count: 9, frame: 1 } });
  const issue = preserved.find(item => item.kind === '穿模')!;
  assert.equal(issue.status, 'issue');
  assert.equal(issue.evidence, '侧面第3帧手插入裤腿。');
  assert.equal(preserved.find(item => item.kind === '动作')?.status, 'uncertain');

  const leaky = JSON.stringify({ checks: checks({ 穿模: { evidence: '密钥 ' + secret } }, frames) });
  assert.throws(() => parseReview(leaky, frames, true, secret, undefined), /敏感内容/);
  const badFrame = JSON.stringify({ checks: checks({ 穿模: { frame: 2 } }, frames) });
  assert.throws(() => parseReview(badFrame, frames, true, secret, undefined), /未抽样的帧号/);
});

test('路由 model.review.one 透传入参、返回结果并以可读错误拒绝坏参数', async t => {
  const { home, chats } = await fixture(t);
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const routes = createRoutes({ store: new ProjectStore(home), port, exportsDir: path.join(home, 'exports') });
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
    return JSON.parse(message.toString()) as { ok: boolean; result?: unknown; error?: { code: string; message: string } };
  }

  const bad = await rpc('model.review.one', { action: '', frames: [1], board });
  assert.equal(bad.ok, false);
  assert.equal(bad.error?.code, 'BAD_REQUEST');
  assert.match(bad.error?.message ?? '', /动作名|抽帧/);
  const badPose = await rpc('model.review.one', { action: '挥手', frames: [1], board, poses: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0]] });
  assert.equal(badPose.ok, false);
  assert.equal(badPose.error?.code, 'BAD_REQUEST');
  const badFps = await rpc('model.review.one', { action: '挥手', frames: [1], board, fps: 60 });
  assert.equal(badFps.ok, false);
  assert.equal(badFps.error?.code, 'BAD_REQUEST');
  assert.equal(chats.length, 0);

  const poses = [[-1, 0, -2, 1, -2, -1, 1, -1, 9], [-5, 0, -2, 2, -2, -1, 2, 1, 7]];
  const pending = rpc('model.review.one', { action: '挥手', frames: [1, 2], fps: 30, poses, board });
  await until(() => chats.length === 1);
  chats[0].respond({ checks: checks({}, [1, 2]) });
  const reply = await pending;
  assert.equal(reply.ok, true);
  assert.equal(chats[0].data.fps, 30);
  const joints = chats[0].data.joints as { frames: unknown[]; summary: { hipYRange: number } };
  assert.equal(joints.frames.length, 2);
  assert.equal(joints.summary.hipYRange, 4);
  const result = reply.result as { model: string; requestId?: string; checks: ModelReviewCheck[] };
  assert.equal(result.model, 'MiniMax-M4');
  assert.equal(result.requestId, 'trace-1');
  assert.equal(result.checks.length, 4);
});
