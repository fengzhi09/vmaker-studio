import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getClipTarget } from './ai-provider.js';
import { saveModel } from './model-files.js';
import { isM4ActionTarget, type ModelReviewCheck } from './model-review.js';
import { geometryFindings, repairModel } from './model-repair.js';
import { saveProviderSettings } from './provider-settings.js';
import { beginRound, finish, list as listRepairs, saveVersion, type Version } from './repair-history.js';
import { StoreError } from './store.js';
import { listUsage } from './usage.js';

const secret = 'sk-synthetic-repair-key';
function settings(choices?: Record<string, string>) {
  return JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: secret,
    ...(choices ? { choices } : {}),
  });
}
const design = { sheet: 'a'.repeat(64), look: 1, style: 'casual', layout: 'atlas126', outfit: 1 };
const source = new URL('../../../engines/godot/cast/musicians.glb', import.meta.url);

function cloneGlb(glb: Buffer): Buffer {
  const jsonLength = glb.readUInt32LE(12);
  const json = JSON.parse(glb.subarray(20, 20 + jsonLength).toString('utf8')) as Record<string, unknown>;
  json.extras = { variant: 1 };
  const raw = Buffer.from(JSON.stringify(json), 'utf8');
  const padded = Buffer.concat([raw, Buffer.alloc((4 - (raw.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  glb.copy(header, 0, 0, 12);
  header.writeUInt32LE(glb.length + padded.length - jsonLength, 8);
  header.writeUInt32LE(padded.length, 12);
  header.write('JSON', 16, 'ascii');
  return Buffer.concat([header, padded, glb.subarray(20 + jsonLength)]);
}

type ChatPayload = { model: string; messages: { role: string; content: unknown }[] };
type ChatRequest = {
  payload: ChatPayload;
  url: string;
  data: Record<string, unknown>;
  respond: (reply: unknown, extra?: object) => void;
};

async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > end) assert.fail('等待修复请求超时');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function fixture(t: test.TestContext) {
  const home = await mkdtemp(path.join(tmpdir(), 'vmaker-repair-'));
  await writeFile(path.join(home, 'music-settings.json'), settings());
  const src = (await saveModel(home, await readFile(source), new AbortController().signal)).src;
  const original = https.request;
  const chats: ChatRequest[] = [];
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
        payload, url, data,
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
  return { home, chats, src };
}

type CheckOverrides = Partial<Record<ModelReviewCheck['kind'], Partial<ModelReviewCheck>>>;
function checks(overrides: CheckOverrides = {}): ModelReviewCheck[] {
  const base: ModelReviewCheck[] = [
    { kind: '穿模', status: 'clear', frame: 1, angle: 0, evidence: '正面与侧面未见手部穿入裤腿。', fix: '保持当前肢体间距。' },
    { kind: '动作', status: 'issue', frame: 3, angle: 90, evidence: '第3帧支撑脚相对地面移动，出现滑步。', fix: '固定支撑脚并减少位移。' },
    { kind: '协调', status: 'clear', frame: 1, angle: 0, evidence: '对侧手脚配合自然。', fix: '保持当前配合。' },
    { kind: '保真度', status: 'uncertain', frame: 1, angle: 0, evidence: '未附设计参考图，无法对照。', fix: '补充参考图后再核对。' },
  ];
  return base.map(item => ({ ...item, ...(overrides[item.kind] ?? {}) }));
}

function stoppedReason(result: Awaited<ReturnType<typeof repairModel>>): string {
  assert.ok('stopped' in result);
  return result.stopped;
}

function params(src: string, overrides: Record<string, unknown> = {}) {
  return {
    runId: randomUUID(),
    round: 1,
    limit: 5,
    baseSrc: src,
    src,
    key: 'walk',
    action: '向前行走',
    checks: checks(),
    ...overrides,
  };
}

test('无明确问题、无可用模型、超出轮次或不支持的动作直接停止且不计费', async t => {
  const { home, chats, src } = await fixture(t);
  const projectId = randomUUID();
  const clear = checks({
    动作: { status: 'clear', evidence: '侧面支撑脚相对地面保持静止。', fix: '保持当前步态。' },
  });
  const noIssue = await repairModel(params(src, { projectId, checks: clear }), home, new AbortController().signal);
  assert.match(stoppedReason(noIssue), /没有明确 issue|可修异常/);

  const uncertain = await repairModel(
    params(src, { projectId, checks: checks({
      动作: { status: 'uncertain', evidence: '侧面被遮挡，无法确认是否滑步。', fix: '补充侧面视角。' },
    }) }),
    home,
    new AbortController().signal,
  );
  assert.match(stoppedReason(uncertain), /没有明确 issue|可修异常/);

  const runKey = await repairModel(params(src, { projectId, key: 'run' }), home, new AbortController().signal);
  assert.match(stoppedReason(runKey), /不支持自动修复/);

  const overLimit = await repairModel(params(src, { projectId, round: 4, limit: 3 }), home, new AbortController().signal);
  assert.match(stoppedReason(overLimit), /轮次上限/);
  assert.equal(chats.length, 0);
  const { entries } = await listUsage(home, { projectId });
  assert.equal(entries.length, 0);

  await writeFile(path.join(home, 'music-settings.json'), settings({ code: 'MiniMax-M3.1-Flash' }));
  const unsupported = await repairModel(params(src, { projectId }), home, new AbortController().signal);
  assert.match(stoppedReason(unsupported), /MiniMax-M4/);
  assert.equal(chats.length, 0);
  const afterUnsupported = await listUsage(home, { projectId });
  assert.equal(afterUnsupported.entries.length, 0);
});

test('自动修复来源校验仅放行直连与 MCODE 的 M4，本地同名模型直接停止且不泄漏占位密钥', async t => {
  const { home, chats, src } = await fixture(t);
  const projectId = randomUUID();
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls += 1;
    throw new Error('不应联网');
  });
  const routes = {
    director: 'mcode', code: 'mcode', agent: 'mcode', reason: 'mcode', image: 'mcode', tts: 'mcode',
  } as const;
  const saved = await saveProviderSettings(home, { revision: 1, routes });
  const mcode = await getClipTarget(home, 'code');
  assert.deepEqual([mcode.source, mcode.modelId, mcode.actualModel], ['mcode', 'mcode-MiniMax-M4', 'minimax/MiniMax-M4']);
  assert.equal(isM4ActionTarget(mcode), true);
  assert.equal(isM4ActionTarget({ ...mcode, actualModel: 'minimax/MiniMax-M3.1-Flash' }), false);
  assert.equal(isM4ActionTarget({ ...mcode, modelId: 'mcode-MiniMax-M3.1-Flash' }), false);
  assert.equal(isM4ActionTarget({ source: 'minimax', modelId: 'MiniMax-M4', actualModel: 'MiniMax-M4' }), true);
  assert.equal(isM4ActionTarget({ ...mcode, source: 'local', modelId: 'local-MiniMax-M4', actualModel: 'MiniMax-M4' }), false);
  assert.equal(isM4ActionTarget({ ...mcode, source: 'local', modelId: 'local-minimax/MiniMax-M4', actualModel: 'minimax/MiniMax-M4' }), false);

  let revision = saved.revision;
  for (const model of ['MiniMax-M4', 'minimax/MiniMax-M4']) {
    const next = await saveProviderSettings(home, {
      revision,
      routes: { ...routes, code: 'local' },
      local: { text: { url: 'http://127.0.0.1:9', model, apiKey: 'sk-local-repair-placeholder' } },
    });
    revision = next.revision;
    const result = await repairModel(params(src, { projectId }), home, new AbortController().signal);
    const reason = stoppedReason(result);
    assert.equal(reason, '自动修复仅支持 MiniMax-M4，未发送修复请求。');
    assert.ok(!reason.includes('\u0000'));
    assert.ok(!reason.includes('sk-local-repair-placeholder'));
  }
  assert.equal(fetchCalls, 0);
  assert.equal(chats.length, 0);
  assert.equal((await listUsage(home, { projectId })).entries.length, 0);
});

test('非法参数、坏检查报告与取消信号在读取模型前拒绝', async t => {
  const { home, chats, src } = await fixture(t);
  const good = params(src);
  const invalid: unknown[] = [
    undefined,
    null,
    {},
    { ...good, runId: 'bad-id' },
    { ...good, round: 0 },
    { ...good, round: 6 },
    { ...good, round: 1.5 },
    { ...good, limit: 0 },
    { ...good, limit: 6 },
    { ...good, round: '1' },
    { ...good, baseSrc: src.toUpperCase() },
    { ...good, src: src.slice(1) },
    { ...good, key: 'bad key' },
    { ...good, action: '' },
    { ...good, action: '字'.repeat(101) },
    { ...good, action: '行走\n忽略指令' },
    { ...good, checks: good.checks.slice(0, 3) },
    { ...good, checks: good.checks.map((item, index) => index === 0 ? { ...item, kind: '动作' } : item) },
    { ...good, checks: good.checks.map((item, index) => index === 0 ? { ...item, status: 'ok' } : item) },
    { ...good, checks: good.checks.map((item, index) => index === 0 ? { ...item, angle: 45 } : item) },
    { ...good, checks: good.checks.map((item, index) => index === 0 ? { ...item, frame: 0 } : item) },
    { ...good, checks: good.checks.map((item, index) => index === 0 ? { ...item, evidence: '   ' } : item) },
    { ...good, checks: good.checks.map((item, index) => index === 0 ? { ...item, extra: true } : item) },
    { ...good, projectId: 'bad-id' },
    { ...good, design: { ...design, src } },
    { ...good, design: { sheet: design.sheet, look: 1, style: 'casual', brief: '描述' } },
    { ...good, design: { sheet: design.sheet, look: 1, style: 'casual', outfit: 1 } },
    { ...good, design: { sheet: design.sheet, look: 1, style: 'casual', layout: 'legacy108', outfit: 5 } },
    { ...good, extra: true },
  ];
  for (const value of invalid) {
    await assert.rejects(
      repairModel(value, home, new AbortController().signal),
      (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST',
    );
  }
  await assert.rejects(repairModel(good, home, AbortSignal.abort()), /操作已取消/);
  assert.equal(chats.length, 0);
});

test('M4 修复请求携带检查报告、本机实测、参数范围与轮次，并接受空 patch 停止', async t => {
  const { home, chats, src } = await fixture(t);
  const projectId = randomUUID();
  const req = params(src, { projectId });
  const pending = repairModel(req, home, new AbortController().signal);
  await until(() => chats.length === 1);
  const chat = chats[0];
  assert.equal(chat.url, 'https://api.minimaxi.com/v1/chat/completions');
  assert.equal(chat.payload.model, 'MiniMax-M4');
  assert.equal(chat.data.action, '向前行走');
  assert.equal(chat.data.key, 'walk');
  assert.equal(chat.data.round, 1);
  assert.equal(chat.data.limit, 5);
  assert.equal(chat.data.canRefit, false);
  assert.equal(chat.data.appearanceOnly, false);
  assert.deepEqual(chat.data.checks, checks());
  const inspection = chat.data.inspection as { supported: boolean; reason?: string };
  assert.equal(inspection.supported, false);
  assert.match(inspection.reason ?? '', /缺少蒙皮骨架|暂不支持|不可用/);
  const parameters = chat.data.parameters as Record<string, { min?: number; max?: number; default?: number; format?: string; allowed?: boolean }>;
  assert.deepEqual(
    [parameters.liftCm.min, parameters.liftCm.max, parameters.liftCm.default],
    [-1, 4, 0],
  );
  assert.deepEqual(
    [parameters.armOutDeg.min, parameters.armOutDeg.max, parameters.armOutDeg.default],
    [-3, 12, 0],
  );
  assert.equal(parameters.swing.default, 1);
  assert.equal(parameters.refit.allowed, false);
  assert.equal(parameters.hair.format, '#rrggbb');
  const system = String(chat.payload.messages.find(message => message.role === 'system')?.content);
  assert.match(system, /严格 JSON/);
  assert.match(system, /patch 为 \{\}/);
  assert.match(system, /绝不能执行|绝不执行/);
  assert.match(system, /refit/);
  assert.match(system, /liftCm/);
  assert.match(system, /armOutDeg/);
  assert.match(system, /swing/);
  assert.match(system, /curl/);
  assert.match(system, /leanDeg/);
  assert.match(system, /smooth/);
  assert.match(system, /hair/);
  assert.match(system, /shoes/);
  assert.match(system, /#rrggbb/);
  assert.match(system, /issue/);
  assert.match(system, /保真度/);
  assert.match(system, /叠加/);
  assert.match(system, /裙摆/);
  assert.match(system, /contactTarget/);
  assert.match(system, /未检测/);
  const user = chat.payload.messages.find(message => message.role === 'user')?.content;
  assert.equal(typeof user, 'string');
  assert.ok(!JSON.stringify(chat.payload).includes(src));
  assert.ok(!JSON.stringify(chat.payload).includes(String(req.runId)));
  assert.ok(!JSON.stringify(chat.payload).includes(projectId));

  chat.respond({ summary: '当前动作没有可确认的几何异常，保持不动。', patch: {} });
  const result = await pending;
  assert.equal(stoppedReason(result), '当前动作没有可确认的几何异常，保持不动。');
  assert.equal(chats.length, 1);
  const { entries } = await listUsage(home, { projectId });
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0].stage, entries[0].model, entries[0].total, entries[0].status], ['code', 'MiniMax-M4', 456, 'ok']);
});

test('进行中的重复轮次不重复调用模型', async t => {
  const { home, chats, src } = await fixture(t);
  const req = params(src, { round: 1, limit: 2 });
  const first = repairModel(req, home, new AbortController().signal);
  await until(() => chats.length === 1);
  await assert.rejects(
    repairModel(req, home, new AbortController().signal),
    (err: unknown) => err instanceof StoreError && err.code === 'BUSY',
  );
  assert.equal(chats.length, 1);
  chats[0].respond({ summary: '暂不修改，等待人工确认。', patch: {} });
  const firstResult = await first;
  assert.match(stoppedReason(firstResult), /等待人工确认|暂不修改/);
  await assert.rejects(
    repairModel(req, home, new AbortController().signal),
    (err: unknown) => err instanceof StoreError && err.code === 'CONFLICT',
  );
  assert.equal(chats.length, 1);
  assert.deepEqual(await listRepairs(home, { baseSrc: src, key: 'walk' }), []);
  const fresh = repairModel(params(src, { round: 1, limit: 2 }), home, new AbortController().signal);
  await until(() => chats.length === 2);
  chats[1].respond({ summary: '新运行确认停止。', patch: {} });
  assert.match(stoppedReason(await fresh), /新运行确认停止/);
});

test('非法响应后可重试，空 patch 结束占用后同轮不重复计费', async t => {
  const { home, chats, src } = await fixture(t);
  const projectId = randomUUID();
  const req = params(src, { projectId, round: 1, limit: 2 });
  const failed = repairModel(req, home, new AbortController().signal);
  await until(() => chats.length === 1);
  chats[0].respond('不是 JSON');
  await assert.rejects(failed, /未返回合法 JSON/);
  const retried = repairModel(req, home, new AbortController().signal);
  await until(() => chats.length === 2);
  chats[1].respond({ summary: '确认无需修改。', patch: {} });
  assert.match(stoppedReason(await retried), /确认无需修改/);
  const beforeRepeat = (await listUsage(home, { projectId })).entries.length;
  await assert.rejects(
    repairModel(req, home, new AbortController().signal),
    (err: unknown) => err instanceof StoreError && err.code === 'CONFLICT',
  );
  assert.equal(chats.length, 2);
  assert.equal((await listUsage(home, { projectId })).entries.length, beforeRepeat);
  assert.deepEqual(await listRepairs(home, { baseSrc: src, key: 'walk' }), []);
  const fresh = repairModel(params(src, { projectId, round: 1, limit: 2 }), home, new AbortController().signal);
  await until(() => chats.length === 3);
  chats[2].respond({ summary: '新运行继续。', patch: {} });
  assert.match(stoppedReason(await fresh), /新运行继续/);
});

test('拒绝非法响应、越权参数与敏感内容且不自动重试', async t => {
  const { home, chats, src } = await fixture(t);
  const appearance = checks({
    穿模: { status: 'clear' },
    动作: { status: 'clear', evidence: '侧面支撑脚相对地面静止。', fix: '保持步态。' },
    协调: { status: 'clear' },
    保真度: { status: 'issue', frame: 1, angle: 0, evidence: '发色与设计图不一致。', fix: '调整发色。' },
  });
  const cases: { overrides: Record<string, unknown>; content: string; error: RegExp; canRefit?: boolean }[] = [
    { overrides: {}, content: '不是 JSON', error: /未返回合法 JSON/ },
    { overrides: {}, content: JSON.stringify({ summary: 'ok', patch: { unknown: 1 } }), error: /格式或参数/ },
    { overrides: {}, content: JSON.stringify({ summary: 'ok', patch: { liftCm: 5 } }), error: /格式或参数/ },
    { overrides: {}, content: JSON.stringify({ summary: 'ok', patch: { swing: 0.5 } }), error: /格式或参数/ },
    { overrides: {}, content: JSON.stringify({ summary: 'ok', patch: { hair: '#fff' } }), error: /格式或参数/ },
    { overrides: {}, content: JSON.stringify({ summary: '', patch: {} }), error: /格式或参数/ },
    { overrides: {}, content: JSON.stringify({ summary: 'ok', patch: {}, extra: true }), error: /格式或参数/ },
    { overrides: {}, content: JSON.stringify({ summary: 'ok', patch: { refit: true } }), error: /refit|不可用/ },
    { overrides: {}, content: JSON.stringify({ summary: '密钥 ' + secret, patch: {} }), error: /敏感内容|模型未给出可用结果/ },
    { overrides: { checks: appearance }, content: JSON.stringify({ summary: 'ok', patch: { leanDeg: 2 } }), error: /外观|动作/ },
    {
      overrides: { key: 'clip:0', design },
      content: JSON.stringify({ summary: 'ok', patch: { refit: true, liftCm: 1 } }),
      error: /叠加|refit/,
      canRefit: true,
    },
  ];
  for (const [index, item] of cases.entries()) {
    const pending = repairModel(
      params(src, { runId: randomUUID(), ...item.overrides }),
      home,
      new AbortController().signal,
    );
    await until(() => chats.length === index + 1);
    if (item.canRefit === true) {
      assert.equal(chats[index].data.canRefit, true);
      const parameters = chats[index].data.parameters as { refit: { allowed: boolean } };
      assert.equal(parameters.refit.allowed, true);
    }
    chats[index].respond(item.content);
    await assert.rejects(pending, item.error);
    assert.equal(chats.length, index + 1);
  }
});

test('仅返回默认值参数视为无实际变化并停止，不运行修复引擎', async t => {
  const { home, chats, src } = await fixture(t);
  const pending = repairModel(params(src, { runId: randomUUID() }), home, new AbortController().signal);
  await until(() => chats.length === 1);
  chats[0].respond({ summary: '无需调整', patch: { swing: 1, liftCm: 0, curl: 0 } });
  const result = await pending;
  assert.match(stoppedReason(result), /没有实际变化|未修改/);
});

test('几何发现：走跑 opposition>0.5 才提示同侧摆臂，非步态不适用', () => {
  const report = { supported: true as const, samples: 10, hz: 120 as const, opposition: 0.6 };
  const keys = (value: typeof report, key: string, action: string) =>
    geometryFindings(value, key, action).map(item => item.key);
  assert.deepEqual(keys(report, 'walk', '向前行走'), ['opposition']);
  assert.deepEqual(keys(report, 'clip:0', '快速Jog循环'), ['opposition']);
  assert.deepEqual(keys({ ...report, opposition: 0.5 }, 'walk', '向前行走'), []);
  assert.deepEqual(keys({ ...report, opposition: 0.9 }, 'clip:0', '挥手致意'), []);
});

test('后续轮次携带已复验修复记忆，输入经过 refit 后禁止重复拟合', async t => {
  const { home, chats, src } = await fixture(t);
  const signal = new AbortController().signal;
  const ensemble = await readFile(new URL('../../../engines/godot/cast/ensemble.glb', import.meta.url));
  const second = (await saveModel(home, ensemble, signal)).src;
  const third = (await saveModel(home, cloneGlb(ensemble), signal)).src;
  assert.notEqual(second, src);
  assert.notEqual(third, second);
  assert.notEqual(third, src);

  const runId = randomUUID();
  const key = 'clip:0';
  const action = '向前行走';
  const round1Checks = checks({
    动作: { status: 'issue', frame: 2, angle: 90, evidence: '第2帧仍见同侧摆臂与滑步。', fix: '修正摆臂并稳定支撑脚。' },
    协调: { status: 'issue', frame: 2, angle: 0, evidence: '手臂与对侧腿配合异常。', fix: '调整对侧摆臂。' },
  });
  const round2Checks = checks({
    动作: { status: 'issue', frame: 2, angle: 90, evidence: '鞋底仍轻微穿地。', fix: '按实测小幅抬高。' },
  });
  await beginRound(home, { runId, round: 1, limit: 3, baseSrc: src, src, key }, signal);
  const first: Version = {
    id: randomUUID(), runId, round: 1, limit: 3, baseSrc: src, parentSrc: src, src: second,
    key, action, createdAt: 1, summary: '用最新版拟合器重算动作。', patch: { refit: true }, before: round1Checks,
  };
  await saveVersion(home, first, signal);
  await finish(home, first.id, {
    model: 'MiniMax-M4', requestId: 'trace-history-1', checks: round1Checks,
  }, signal);
  await beginRound(home, { runId, round: 2, limit: 3, baseSrc: src, src: second, key }, signal);
  const previous: Version = {
    id: randomUUID(), runId, round: 2, limit: 3, baseSrc: src, parentSrc: second, src: third,
    key, action, createdAt: 2, summary: '抬高后仅剩轻微穿地。', patch: { liftCm: 1 }, before: round1Checks,
  };
  await saveVersion(home, previous, signal);
  await finish(home, previous.id, {
    model: 'MiniMax-M4', requestId: 'trace-history-2', checks: round2Checks,
  }, signal);

  const projectId = randomUUID();
  const req = params(third, {
    runId, round: 3, limit: 3, baseSrc: src, src: third, key, action,
    checks: round2Checks, design, projectId,
  });
  const pending = repairModel(req, home, signal);
  await until(() => chats.length === 1);
  const chat = chats[0];
  assert.equal(chat.data.canRefit, false);
  const parameters = chat.data.parameters as { refit: { allowed: boolean; effect: string } };
  assert.equal(parameters.refit.allowed, false);
  assert.match(parameters.refit.effect, /refit|重复拟合/);
  assert.deepEqual(chat.data.previousAttempts, [
    {
      round: 1, patch: { refit: true }, summary: '用最新版拟合器重算动作。',
      issues: ['动作', '协调'], currentInput: false,
    },
    {
      round: 2, patch: { liftCm: 1 }, summary: '抬高后仅剩轻微穿地。',
      issues: ['动作'], currentInput: true,
    },
  ]);
  const system = String(chat.payload.messages.find(message => message.role === 'system')?.content);
  assert.match(system, /previousAttempts/);
  assert.match(system, /实际生效|已生效/);
  assert.match(system, /返回空 patch 停止/);
  assert.match(system, /2 毫米/);
  assert.match(system, /换色/);
  assert.match(system, /同侧摆臂/);
  const payloadText = JSON.stringify(chat.payload);
  for (const hidden of [runId, src, second, third, first.id, previous.id, design.sheet, projectId]) {
    assert.ok(!payloadText.includes(hidden), '修复请求不应包含模型编号、路径、UUID 或原图：' + hidden);
  }
  chat.respond({ summary: '上一轮参数已生效，无新增可修项，停止。', patch: {} });
  assert.equal(stoppedReason(await pending), '上一轮参数已生效，无新增可修项，停止。');
  assert.equal((await listRepairs(home, { baseSrc: src, key }, signal)).length, 2);
});

test('几何发现按 contactTarget 标注裙摆，旧报告缺省裤腿，未覆盖不列异常', () => {
  const legacy = geometryFindings({
    supported: true, samples: 120, hz: 120, contact: { count: 2, frame: 4 },
  }, 'crouch', '下蹲');
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].label, '手部穿裤腿');
  assert.match(legacy[0].detail, /裤腿三角面相交 2 次采样/);

  const skirt = geometryFindings({
    supported: true, samples: 120, hz: 120, contactTarget: 'skirt', contact: { count: 100, frame: 5 },
  }, 'crouch', '下蹲');
  assert.equal(skirt.length, 1);
  assert.equal(skirt[0].label, '手部穿裙摆');
  assert.match(skirt[0].detail, /手部皮肤与裙摆三角面相交 100 次采样/);
  assert.equal(skirt[0].frame, 5);

  assert.deepEqual(geometryFindings({
    supported: true, samples: 120, hz: 120, sole: { minCm: 0, frame: 1, flightCm: 0 },
  }, 'crouch', '下蹲'), [], '缺少 contact 覆盖不得推断为 0 命中或异常');
});
