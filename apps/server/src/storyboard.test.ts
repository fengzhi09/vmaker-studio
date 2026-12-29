import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { FPS, readMvSource, type AiRoutes } from '@vmaker/shared';
import { dispatchAI } from './assets.js';
import { readProviderSettings, saveProviderSettings } from './provider-settings.js';
import { storyboardSystemPrompt } from './storyboard.js';
import { listUsage } from './usage.js';
import { ProjectStore } from './store.js';
import { createRoutes } from './routes.js';

const secret = 'sk-synthetic-storyboard-secret';
const MINIMAX_ENV_KEYS = ['MINIMAX_CN_API_KEY', 'MINIMAX_API_KEY'] as const;
for (const key of MINIMAX_ENV_KEYS) delete process.env[key];
const ALL_MINIMAX: AiRoutes = {
  director: 'minimax', code: 'minimax', agent: 'minimax',
  reason: 'minimax', image: 'minimax', tts: 'minimax',
};

type Chat = {
  url: string;
  auth: string;
  payload: { model: string; messages: { role: string; content: string }[]; stream?: boolean };
  system: string;
  data: Record<string, unknown>;
  signal: AbortSignal;
  respond: (content: string, status?: number) => void;
};

async function fixture(
  t: test.TestContext,
  options: {
    storedKey?: string | null;
    env?: Partial<Record<(typeof MINIMAX_ENV_KEYS)[number], string>>;
  } = {},
) {
  const parent = path.join(tmpdir(), 'studio', 'storyboard');
  await mkdir(parent, { recursive: true });
  const home = await mkdtemp(path.join(parent, 'home-'));
  const storedKey = options.storedKey === undefined ? secret : options.storedKey;
  await saveProviderSettings(home, {
    revision: 0, routes: ALL_MINIMAX, ...(storedKey ? { minimaxKey: storedKey } : {}),
  });
  if (options.env) {
    for (const key of MINIMAX_ENV_KEYS) {
      const value = options.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    t.after(() => {
      for (const key of MINIMAX_ENV_KEYS) delete process.env[key];
    });
  }
  const fetch = globalThis.fetch;
  const originalRequest = https.request;
  const chats: Chat[] = [];
  globalThis.fetch = (async () => { throw new Error('分镜不应访问其他网络'); }) as typeof fetch;
  https.request = ((url: string, { signal, headers }: { signal: AbortSignal; headers?: Record<string, string> }, done: (response: object) => void) => ({
    on(_: string, reject: (err: Error) => void) {
      signal.addEventListener('abort', () => reject(new Error('取消')), { once: true });
    },
    end(body: string) {
      const payload = JSON.parse(body);
      const id = `trace-${chats.length + 1}`;
      const chat: Chat = {
        url,
        auth: headers?.authorization ?? '',
        payload,
        system: payload.messages[0].content,
        data: JSON.parse(payload.messages[1].content),
        signal,
        respond(content: string, status = 200) {
          const json = status === 200
            ? { model: payload.model, usage: { total_tokens: 123 }, trace_id: id,
                choices: [{ finish_reason: 'stop', message: { content } }] }
            : { error: 'bad' };
          done({ statusCode: status, headers: {}, destroy() {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(json)); } });
        },
      };
      chats.push(chat);
    },
  })) as unknown as typeof https.request;
  t.after(async () => {
    https.request = originalRequest;
    globalThis.fetch = fetch;
    await rm(home, { recursive: true, force: true });
  });
  const until = async (check: () => boolean) => {
    const end = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > end) assert.fail('等待分镜请求超时');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  return { home, chats, until };
}

test('未配置 MiniMax API Key 时分镜失败并指引到设置 → 模型设置，且不访问网络', async t => {
  const parent = path.join(tmpdir(), 'studio', 'storyboard');
  await mkdir(parent, { recursive: true });
  const home = await mkdtemp(path.join(parent, 'home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fetchSpy = t.mock.method(globalThis, 'fetch', () => assert.fail('分镜不应访问网络'));
  const requestSpy = t.mock.method(https, 'request', () => assert.fail('分镜不应访问网络'));
  await assert.rejects(
    dispatchAI('media.storyboard.plan', { kind: 'product', raw: productRaw }, home, new AbortController().signal),
    (err: unknown) => err instanceof Error
      && err.message.includes('尚未配置 MiniMax API Key，请在『设置 → 模型设置』中'),
  );
  assert.equal(fetchSpy.mock.callCount(), 0);
  assert.equal(requestSpy.mock.callCount(), 0);
});

test('无已保存密钥时由环境变量提供 MiniMax 授权，分镜使用隔离密钥且不改写设置不回显', async t => {
  const envSecret = 'sk-synthetic-storyboard-env-secret';
  const { home, chats, until } = await fixture(t, {
    storedKey: null,
    env: { MINIMAX_CN_API_KEY: envSecret },
  });
  const settings = await readProviderSettings(home);
  assert.equal(settings.minimaxKeySource, 'environment');
  assert.equal(settings.minimaxHasKey, true);
  assert.ok(!JSON.stringify(settings).includes(envSecret));
  const file = path.join(home, 'music-settings.json');
  const before = await readFile(file, 'utf8');
  const signal = new AbortController().signal;
  const pending = dispatchAI('media.storyboard.plan', { kind: 'product', raw: productRaw }, home, signal);
  await until(() => chats.length === 1);
  assert.equal(chats[0].url, 'https://api.minimaxi.com/v1/chat/completions');
  assert.equal(chats[0].auth, `Bearer ${envSecret}`);
  assert.ok(!JSON.stringify(chats[0].payload).includes(envSecret));
  chats[0].respond(JSON.stringify(productPlan));
  const result = await pending as { shots: unknown[] };
  assert.equal(result.shots.length, productPlan.shots.length);
  assert.ok(!JSON.stringify(result).includes(envSecret));
  assert.equal(await readFile(file, 'utf8'), before);
});

function mvDraft(): string {
  const parts: string[] = [];
  const names = ['一', '二', '三', '四'];
  for (let c = 0; c < 4; c++) {
    parts.push(`## 第${names[c]}段`);
    parts.push('**景**：旧公寓窗边，暖黄台灯与雨痕玻璃');
    parts.push('**人**：林夏坐在窗边，手指轻敲杯沿');
    parts.push('**词**：');
    for (let i = 1; i <= 24; i++) {
      parts.push(`雨落在旧街第${c + 1}-${i}盏灯下我数着你的脚步慢慢走回家`);
    }
    parts.push('**曲**：慢板，钢琴与弦乐，副歌加入鼓点');
    parts.push('');
  }
  return parts.join('\n');
}

function mvPlan(raw: string, trackFrames = 180 * FPS) {
  const source = readMvSource(raw);
  const lines = source.lines;
  assert.ok(lines.length >= 24, 'MV 结构化稿应解析出歌词行');
  const groups: typeof lines[] = [];
  for (let i = 0, take = 1; i < lines.length; i += take, take = take === 1 ? 2 : 1) {
    groups.push(lines.slice(i, i + take));
  }
  for (const group of groups) {
    const caption = group.map(line => line.text).join('\n');
    assert.ok(Array.from(caption).length <= 64, '每镜按 lyricIds 回填的字幕不得超过 64 字');
  }
  const total = trackFrames / FPS;
  const instSeconds = 2;
  const remainingCents = Math.round((total - instSeconds) * 100);
  const base = Math.floor(remainingCents / groups.length);
  let rest = remainingCents - base * groups.length;
  const shots = groups.map(group => {
    const extra = rest > 0 ? 1 : 0;
    if (rest > 0) rest -= 1;
    return {
      chapter: group[0].chapter || source.chapters[0] || '第一段',
      seconds: (base + extra) / 100,
      direction: '雨夜窗边近景，歌手轻声开口，镜头缓慢推近',
      scene: '旧公寓窗边，暖黄台灯',
      lyricIds: group.map(line => line.id),
    };
  });
  shots.push({
    chapter: '间奏',
    seconds: instSeconds,
    direction: '雨夜街角空镜，霓虹倒映在积水中，镜头缓慢横移',
    scene: '雨夜街角',
    lyricIds: [] as number[],
    caption: '间奏·雨夜街角',
  } as unknown as typeof shots[number]);
  return { plan: { shots }, source };
}

const productRaw = '产品：轻量手持搅拌杯。全新轻量机身，单手也能稳稳握持。三步备好早餐，清洗只需冲一下。';
const productPlan = {
  shots: [
    { chapter: '开场亮相', seconds: 3, direction: '桌面棚拍近景，产品缓慢旋转半圈', scene: '浅灰无缝背景', caption: '全新轻量机身，单手也能稳稳握持' },
    { chapter: '使用过程', seconds: 5, direction: '手部动作中景，从开盖到放入食材一次完成', scene: '明亮厨房台面', caption: '三步备好早餐，清洗只需冲一下' },
  ],
};
const dramaRaw = '第一场 雨夜门口\n林夏：三年了，这盏灯还亮着。\n陈默：你终于肯回来了。';
const dramaPlan = {
  shots: [
    { chapter: '第一场 雨夜门口', seconds: 4, direction: '门廊中景，林夏收起雨伞抬头看见灯光', scene: '老宅门口，雨夜', speaker: '林夏', caption: '三年了，这盏灯还亮着。' },
    { chapter: '第一场 雨夜门口', seconds: 3, direction: '屋内过肩近景，陈默放下茶杯起身', scene: '老宅客厅', speaker: '陈默', caption: '你终于肯回来了。' },
  ],
};
const generalRaw = '天刚亮，河面还浮着一层薄雾。阿青：趁现在人少，我们先把货送过去。';
const generalPlan = {
  shots: [
    { chapter: '开篇', seconds: 4, direction: '清晨窗边中景，人物推开窗户望向远处', scene: '临河小屋，晨雾', caption: '天刚亮，河面还浮着一层薄雾' },
    { chapter: '推进', seconds: 5, direction: '街市中景跟随人物穿行', scene: '早市街道', speaker: '阿青', caption: '趁现在人少，我们先把货送过去' },
  ],
};

test('四类场景系统提示词彼此独立，缺省与未识别值走通用兜底', () => {
  const mv = storyboardSystemPrompt('mv');
  const product = storyboardSystemPrompt('product');
  const drama = storyboardSystemPrompt('drama');
  const general = storyboardSystemPrompt('general');
  assert.equal(new Set([mv, product, drama, general]).size, 4);
  assert.equal(storyboardSystemPrompt(undefined), general);
  assert.equal(storyboardSystemPrompt(''), general);
  assert.equal(storyboardSystemPrompt('unknown-kind'), general);
  assert.equal(storyboardSystemPrompt(123), general);
  assert.match(mv, /lyricIds/);
  assert.match(mv, /trackSeconds/);
  assert.match(mv, /主歌/);
  assert.match(mv, /LRC/);
  assert.match(mv, /短 MV 可参考 4 到 8 镜/);
  assert.match(mv, /仅建议|不强制/);
  assert.match(mv, /2000 字/);
  assert.match(mv, /不要为了凑数合并/);
  assert.match(mv, /换行/);
  assert.match(mv, /64 字/);
  assert.match(mv, /绝不改动/);
  assert.match(mv, /不跨段/);
  assert.match(product, /卖点/);
  assert.match(product, /使用过程/);
  assert.match(drama, /场次/);
  assert.match(drama, /speaker/);
  assert.match(general, /通用/);
  assert.ok(!product.includes('lyricIds') && !drama.includes('lyricIds') && !general.includes('lyricIds'));
  assert.ok(!mv.includes('使用过程') && !drama.includes('使用过程') && !general.includes('使用过程'));
  assert.ok(!mv.includes('场次') && !product.includes('场次') && !general.includes('场次'));
});

test('MV 长稿走独立分镜：结构化歌词只作数据，返回覆盖全部歌词的计划并记录已确认用量', async t => {
  const { home, chats, until } = await fixture(t);
  const raw = mvDraft();
  assert.ok(raw.length > 2000, '测试原稿需长于 2000 字');
  const { plan, source } = mvPlan(raw);
  assert.ok(source.structured);
  assert.equal(source.lines.length, 96);
  assert.ok(plan.shots.length > 8, '长稿应生成远多于固定 8 镜的镜头');
  assert.equal(plan.shots.some(shot => (shot.lyricIds ?? []).length > 2), false);
  const projectId = randomUUID();
  const shotId = randomUUID();
  const signal = new AbortController().signal;
  const result = dispatchAI('media.storyboard.plan', {
    kind: 'mv', raw, trackFrames: 180 * FPS, style: '雨夜胶片',
  }, home, signal, { projectId, shot: 2, shotId });
  await until(() => chats.length === 1);
  const chat = chats[0];
  assert.equal(chat.url, 'https://api.minimaxi.com/v1/chat/completions');
  assert.equal(chat.auth, `Bearer ${secret}`);
  assert.ok(chat.system.startsWith(storyboardSystemPrompt('mv')));
  assert.equal(chat.payload.messages[1].content.includes(projectId), false);
  assert.equal(chat.payload.messages[1].content.includes(shotId), false);
  assert.equal(chat.data.kind, 'mv');
  assert.equal(chat.data.raw, raw);
  assert.equal(chat.data.style, '雨夜胶片');
  assert.equal(chat.data.trackFrames, 180 * FPS);
  assert.equal(chat.data.trackSeconds, 180);
  const dataSource = chat.data.source as { structured: boolean; lines: unknown[]; chapters: string[] };
  assert.equal(dataSource.structured, true);
  assert.equal(dataSource.lines.length, 96);
  assert.equal('lyrics' in dataSource, false);
  assert.deepEqual(Object.keys(dataSource).sort(), ['chapters', 'lines', 'structured']);
  assert.ok(!JSON.stringify(dataSource).includes('**景**'));
  assert.equal(chat.payload.messages[1].content.split(JSON.stringify(raw)).length - 1, 1);
  const report = chat.data.durationReport as { trackSeconds: number; lyricCharacterCount: number };
  assert.equal(report.trackSeconds, 180);
  assert.ok(report.lyricCharacterCount > 0);
  chat.respond(JSON.stringify(plan));
  const resultPlan = await result as { shots: Array<{ lyricIds?: number[]; caption?: string }> };
  assert.equal(resultPlan.shots.length, plan.shots.length);
  const covered = resultPlan.shots.flatMap(shot => shot.lyricIds ?? []);
  assert.deepEqual(covered, source.lines.map(line => line.id));
  assert.equal(new Set(covered).size, source.lines.length);
  const { entries } = await listUsage(home, { projectId });
  assert.equal(entries.length, 1);
  assert.deepEqual(entries.map(e => [e.stage, e.model, e.status, e.total, e.shot]), [['director', 'MiniMax-M4', 'ok', 123, 2]]);
  assert.equal(chats.length, 1);
});

test('广告、短剧与通用各自使用对应提示词；缺省场景走通用，返回合规计划', async t => {
  const { home, chats, until } = await fixture(t);
  const signal = new AbortController().signal;
  const cases = [
    { kind: 'product', raw: productRaw, plan: productPlan },
    { kind: 'drama', raw: dramaRaw, plan: dramaPlan },
    { kind: 'general', raw: generalRaw, plan: generalPlan },
  ] as const;
  let index = 0;
  for (const item of cases) {
    const pending = dispatchAI('media.storyboard.plan', { kind: item.kind, raw: item.raw }, home, signal);
    await until(() => chats.length === index + 1);
    assert.ok(chats[index].system.startsWith(storyboardSystemPrompt(item.kind)));
    assert.equal(chats[index].data.kind, item.kind);
    assert.equal(chats[index].data.raw, item.raw);
    chats[index].respond(JSON.stringify(item.plan));
    const result = await pending as { shots: unknown[] };
    assert.equal(result.shots.length, item.plan.shots.length);
    index += 1;
  }
  const fallback = dispatchAI('media.storyboard.plan', { raw: generalRaw }, home, signal);
  await until(() => chats.length === index + 1);
  assert.ok(chats[index].system.startsWith(storyboardSystemPrompt('general')));
  assert.equal(chats[index].data.kind, 'general');
  chats[index].respond(JSON.stringify(generalPlan));
  assert.equal((await fallback as { shots: unknown[] }).shots.length, 2);
  const unknown = dispatchAI('media.storyboard.plan', { kind: 'weird-kind', raw: generalRaw }, home, signal);
  await until(() => chats.length === index + 2);
  assert.ok(chats[index + 1].system.startsWith(storyboardSystemPrompt('general')));
  assert.equal(chats[index + 1].data.kind, 'general');
  chats[index + 1].respond(JSON.stringify(generalPlan));
  assert.equal((await unknown as { shots: unknown[] }).shots.length, 2);
});

test('损坏返回、结构不合规与缺失字幕直接报错且不自动重试', async t => {
  const { home, chats, until } = await fixture(t);
  const signal = new AbortController().signal;
  const request = { kind: 'product', raw: productRaw };
  const badJson = dispatchAI('media.storyboard.plan', request, home, signal);
  await until(() => chats.length === 1);
  chats[0].respond('这不是 JSON');
  await assert.rejects(badJson, /JSON/);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(chats.length, 1);

  const missingCaption = dispatchAI('media.storyboard.plan', request, home, signal);
  await until(() => chats.length === 2);
  chats[1].respond(JSON.stringify({ shots: [{ chapter: '开场', seconds: 4, direction: '镜头缓推', scene: '棚拍' }] }));
  await assert.rejects(missingCaption, /caption|字幕|文案|画面/);
  assert.equal(chats.length, 2);

  const badShape = dispatchAI('media.storyboard.plan', request, home, signal);
  await until(() => chats.length === 3);
  chats[2].respond(JSON.stringify({ shots: [] }));
  await assert.rejects(badShape, /镜|shots|不能为空|至少/);
  assert.equal(chats.length, 3);

  const failed = dispatchAI('media.storyboard.plan', request, home, signal);
  await until(() => chats.length === 4);
  chats[3].respond('', 401);
  await assert.rejects(failed, /凭据无效/);
  assert.equal(chats.length, 4);
});

test('参数校验在调用模型前拦截空稿、非法字符与非法类型，未知字段被 strict 拒绝', async t => {
  const { home, chats } = await fixture(t);
  const signal = new AbortController().signal;
  for (const bad of [
    { kind: 'mv', raw: '' },
    { kind: 'mv', raw: '歌词\uD800非法' },
    { kind: 'product', raw: productRaw, trackFrames: 'abc' },
    { kind: 'product', raw: productRaw, unexpected: true },
  ]) {
    await assert.rejects(dispatchAI('media.storyboard.plan', bad as Record<string, unknown>, home, signal),
      (err: unknown) => err instanceof Error && /[\u4e00-\u9fff]/.test(err.message));
  }
  await assert.rejects(dispatchAI('media.storyboard.plan', { kind: 'product', raw: productRaw, unexpected: true },
    home, signal), /不支持的参数.*unexpected/);
  assert.equal(chats.length, 0);
});

test('30001 字分镜原稿不被当作非法或截断，模型收到完整原文', async t => {
  const { home, chats, until } = await fixture(t);
  const signal = new AbortController().signal;
  const raw = productRaw + '字'.repeat(30001 - productRaw.length);
  assert.equal(raw.length, 30001);
  assert.equal(Array.from(raw).length, 30001);
  const pending = dispatchAI('media.storyboard.plan', { kind: 'product', raw }, home, signal);
  await until(() => chats.length === 1);
  assert.equal(chats[0].data.raw, raw);
  assert.equal(Array.from(String(chats[0].data.raw)).length, 30001);
  chats[0].respond(JSON.stringify(productPlan));
  const result = await pending as { shots: unknown[] };
  assert.equal(result.shots.length, productPlan.shots.length);
});

test('取消进行中的分镜会中止请求且不发起重试，用量记为 cancelled', async t => {
  const { home, chats, until } = await fixture(t);
  const controller = new AbortController();
  const projectId = randomUUID();
  const pending = dispatchAI('media.storyboard.plan', { kind: 'product', raw: productRaw }, home, controller.signal, { projectId });
  await until(() => chats.length === 1);
  controller.abort();
  await assert.rejects(pending, /取消/);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(chats.length, 1);
  const { entries } = await listUsage(home, { projectId });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, 'cancelled');
  assert.equal(entries[0].stage, 'director');
});

test('WS 路由允许 media.storyboard.plan 并透传 usageContext 计量', async t => {
  const { home, chats, until } = await fixture(t);
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;
  const routes = createRoutes({ store: new ProjectStore(home), port, exportsDir: path.join(home, 'exports') });
  server.on('upgrade', routes.handleUpgrade);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.after(() => { ws.terminate(); routes.dispose(); server.close(); });
  await once(ws, 'open');
  const projectId = randomUUID();
  const id = randomUUID();
  const reply = once(ws, 'message');
  ws.send(JSON.stringify({
    id, method: 'media.storyboard.plan',
    params: { kind: 'drama', raw: dramaRaw, usageContext: { projectId } },
  }));
  await until(() => chats.length === 1);
  assert.ok(chats[0].system.startsWith(storyboardSystemPrompt('drama')));
  assert.equal(chats[0].payload.messages[1].content.includes(projectId), false);
  chats[0].respond(JSON.stringify(dramaPlan));
  const [data] = await reply;
  const message = JSON.parse(data.toString());
  assert.equal(message.id, id);
  assert.equal(message.ok, true);
  assert.equal(message.result.shots.length, dramaPlan.shots.length);
  const { entries } = await listUsage(home, { projectId });
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0].stage, entries[0].status, entries[0].total], ['director', 'ok', 123]);
});

const mvRecoverRaw = [
  '## 第一段 主歌',
  '**景**：傍晚的修理铺，卷帘门只剩半人高',
  '**人**：老陈拧亮台灯，小林把搪瓷杯放到工作台',
  '**词**：',
  '卷帘门把晚霞折成两半',
  '你把一杯热茶挪到我手边',
  '## 第二段 副歌',
  '**景**：铺门外的老街，水洼里亮起一排路灯',
  '**人**：小林推车出门，骑过水洼，回头按铃',
  '**词**：',
  '叮一声，整条街都亮起来',
  '风从我的袖口跑进人海',
  '## 第三段 尾奏',
  '**景**：修理铺门口，两辆车并排靠在墙边',
  '**词**：无歌词',
].join('\n');

async function runMvPlan(t: test.TestContext, planObj: unknown, raw = mvRecoverRaw) {
  const { home, chats, until } = await fixture(t);
  const pending = dispatchAI('media.storyboard.plan', { kind: 'mv', raw }, home, new AbortController().signal);
  await until(() => chats.length === 1);
  chats[0].respond(JSON.stringify(planObj));
  return pending;
}

const mvShot = (chapter: string, extra: Record<string, unknown>) => ({
  chapter, seconds: 4, direction: '雨夜街角近景，镜头缓慢推近', scene: '雨夜街角', ...extra,
});

test('MV 缺 lyricIds 时按原词字幕与相邻编号确定性恢复，空镜补 [] 与章名标签', async t => {
  const source = readMvSource(mvRecoverRaw);
  assert.deepEqual(source.lines.map(line => line.text), [
    '卷帘门把晚霞折成两半', '你把一杯热茶挪到我手边', '叮一声，整条街都亮起来', '风从我的袖口跑进人海',
  ]);
  const plan = {
    shots: [
      mvShot('第一段 主歌', { lyricIds: [1] }),
      mvShot('第一段 主歌', { caption: source.lines[1]!.text }),
      mvShot('第二段 副歌', { lyricIds: [3, 4] }),
      mvShot('第三段 尾奏', {}),
    ],
  };
  const result = await runMvPlan(t, plan) as { shots: Array<{ lyricIds?: number[]; caption?: string }> };
  assert.deepEqual(result.shots.map(shot => shot.lyricIds), [[1], [2], [3, 4], []]);
  assert.equal(result.shots[3]!.caption, '第三段 尾奏');
});

test('MV 多行字幕精确对应连续原词时恢复，非歌词空镜标签保留', async t => {
  const source = readMvSource(mvRecoverRaw);
  const plan = {
    shots: [
      mvShot('第一段 主歌', { lyricIds: [1] }),
      mvShot('第一段 主歌', { caption: [source.lines[1]!.text, source.lines[2]!.text].join('\n') }),
      mvShot('第二段 副歌', { lyricIds: [4] }),
      mvShot('第三段 尾奏', { caption: '尾奏·空镜' }),
    ],
  };
  const result = await runMvPlan(t, plan) as { shots: Array<{ lyricIds?: number[]; caption?: string }> };
  assert.deepEqual(result.shots.map(shot => shot.lyricIds), [[1], [2, 3], [4], []]);
  assert.equal(result.shots[3]!.caption, '尾奏·空镜');
});

test('MV 无字幕缺号镜头仅由相邻明确编号唯一确定归属时补齐', async t => {
  const plan = {
    shots: [
      mvShot('第一段 主歌', { lyricIds: [1, 2] }),
      mvShot('第二段 副歌', {}),
      mvShot('第二段 副歌', { lyricIds: [4] }),
    ],
  };
  const result = await runMvPlan(t, plan) as { shots: Array<{ lyricIds?: number[] }> };
  assert.deepEqual(result.shots.map(shot => shot.lyricIds), [[1, 2], [3], [4]]);
});

test('MV 缺号恢复拒绝歧义、错乱重复非法编号、跳过未覆盖歌词与不匹配字幕', async t => {
  const { home, chats, until } = await fixture(t);
  const signal = new AbortController().signal;
  const cases: Array<{ plan: unknown; expected: RegExp }> = [
    {
      plan: { shots: [
        mvShot('第一段 主歌', { lyricIds: [1] }),
        mvShot('第一段 主歌', {}),
        mvShot('第二段 副歌', {}),
        mvShot('第二段 副歌', { lyricIds: [4] }),
      ] },
      expected: /第 2 镜.*歌词编号/,
    },
    {
      plan: { shots: [
        mvShot('第一段 主歌', { lyricIds: [1, 2] }),
        mvShot('第二段 副歌', { lyricIds: [2, 3] }),
        mvShot('第二段 副歌', { lyricIds: [4] }),
      ] },
      expected: /重复/,
    },
    {
      plan: { shots: [
        mvShot('第一段 主歌', { lyricIds: [1, 3] }),
        mvShot('第一段 主歌', { lyricIds: [2, 4] }),
      ] },
      expected: /期望编号 2|顺序/,
    },
    {
      plan: { shots: [mvShot('第一段 主歌', { lyricIds: [9] })] },
      expected: /超出范围/,
    },
    {
      plan: { shots: [
        mvShot('第一段 主歌', { lyricIds: [1] }),
        mvShot('第一段 主歌', { caption: '间奏·雨夜街角' }),
        mvShot('第二段 副歌', { lyricIds: [3, 4] }),
      ] },
      expected: /第 2 镜.*歌词编号/,
    },
    {
      plan: { shots: [
        mvShot('第一段 主歌', { lyricIds: [1] }),
        mvShot('第一段 主歌', { caption: readMvSource(mvRecoverRaw).lines[2]!.text }),
        mvShot('第二段 副歌', { lyricIds: [4] }),
      ] },
      expected: /第 2 镜.*歌词编号/,
    },
  ];
  let index = 0;
  for (const item of cases) {
    const pending = dispatchAI('media.storyboard.plan', { kind: 'mv', raw: mvRecoverRaw }, home, signal);
    await until(() => chats.length === index + 1);
    chats[index].respond(JSON.stringify(item.plan));
    await assert.rejects(pending, item.expected);
    assert.equal(chats.length, index + 1);
    index += 1;
  }
});

const dramaFullRaw = [
  '短剧《步道测试》，90秒。',
  '导演说明：清晨暖光，以人物对白为主。',
  '布景：小区银杏步道。',
  '第一场：长椅旁。周叔拦住正在清扫的小青。',
  '周叔：小陈，你让它慢点。',
  '陈姐：周叔，您别急。',
  '周叔：它把我那排叶子也扫走了。',
  '陈姐：难怪，我昨天看见二十九片。',
  '第二场：银杏树下。周叔向前走了两步。',
  '周叔：出院头一天，我走三步就喘。',
  '陈姐：这事怪我。',
  '周叔：会动的记号？你说那小青灯？',
  '陈姐：咱不如找个会动的记号。',
  '第三场：石板路。小青缓缓前进。',
  '陈姐：我让小青先走一米，停一下。',
  '周叔：它扫它的路，我练我的腿。',
  '陈姐：二十八，二十九。好，三十！',
  '周叔：谁说走到三十就得停啊？',
  '陈姐：小青，听见没？明早咱们还来。',
].join('\n');

function dramaFullShots() {
  return [
    { chapter: '第一场', seconds: 3, direction: '门廊中景，周叔抬手指向步道', scene: '步道长椅旁', speaker: '周叔', caption: '小陈，你让它慢点。' },
    { chapter: '第一场', seconds: 3, direction: '陈姐转身近景', scene: '步道长椅旁', speaker: '陈姐', caption: '周叔，您别急。' },
    { chapter: '第一场', seconds: 3, direction: '周叔低头看落叶', scene: '步道长椅旁', speaker: '周叔', caption: '它把我那排叶子也扫走了。' },
    { chapter: '第一场', seconds: 3, direction: '陈姐俯身看地面', scene: '步道长椅旁', speaker: '陈姐', caption: '难怪，我昨天看见二十九片。' },
    { chapter: '第二场', seconds: 3, direction: '银杏树下中景', scene: '银杏树下', speaker: '周叔', caption: '出院头一天，我走三步就喘。' },
    { chapter: '第二场', seconds: 3, direction: '陈姐低头听着', scene: '银杏树下', speaker: '陈姐', caption: '这事怪我。' },
    { chapter: '第二场', seconds: 3, direction: '周叔抬头询问', scene: '银杏树下', speaker: '周叔', caption: '会动的记号？你说那小青灯？' },
    { chapter: '第二场', seconds: 3, direction: '陈姐看向小青', scene: '银杏树下', speaker: '陈姐', caption: '咱不如找个会动的记号。' },
    { chapter: '第三场', seconds: 3, direction: '低机位跟随小青前进', scene: '石板路', speaker: '陈姐', caption: '我让小青先走一米，停一下。' },
    { chapter: '第三场', seconds: 3, direction: '周叔迈步跟随', scene: '石板路', speaker: '周叔', caption: '它扫它的路，我练我的腿。' },
    { chapter: '第三场', seconds: 3, direction: '陈姐计数近景', scene: '石板路', speaker: '陈姐', caption: '二十八，二十九。好，三十！' },
    { chapter: '第三场', seconds: 3, direction: '周叔笑着继续向前', scene: '石板路', speaker: '周叔', caption: '谁说走到三十就得停啊？' },
    { chapter: '第三场', seconds: 3, direction: '三人并排走向门口，镜头拉远', scene: '石板路', speaker: '陈姐', caption: '小青，听见没？明早咱们还来。' },
  ];
}

test('短剧分镜向模型附上全部明确角色对白清单（按序编号，排除场次与说明），完整覆盖才成功', async t => {
  const { home, chats, until } = await fixture(t);
  const pending = dispatchAI('media.storyboard.plan', { kind: 'drama', raw: dramaFullRaw }, home, new AbortController().signal);
  await until(() => chats.length === 1);
  const checklist = chats[0].data.dialogueChecklist as Array<{ id: number; scene: string; speaker: string; text: string }>;
  assert.equal(checklist.length, 13);
  assert.deepEqual(checklist.map(line => line.id), Array.from({ length: 13 }, (_, index) => index + 1));
  assert.equal(checklist[0]!.speaker, '周叔');
  assert.equal(checklist[0]!.scene, '第一场 长椅旁');
  assert.equal(checklist[12]!.speaker, '陈姐');
  assert.equal(checklist[12]!.scene, '第三场 石板路');
  assert.equal(checklist.some(line => /导演说明|布景|第一场|第二场|第三场/.test(line.speaker)), false);
  assert.equal(checklist.some(line => /导演说明|布景/.test(line.text)), false);
  assert.match(chats[0].system, /全部章节与场次/);
  assert.match(chats[0].system, /最后一场/);
  assert.match(chats[0].system, /dialogueChecklist/);
  chats[0].respond(JSON.stringify({ shots: dramaFullShots() }));
  const result = await pending as { shots: unknown[] };
  assert.equal(result.shots.length, 13);
});

test('短剧漏掉完整场次或大量对白时报中文错误并指明最后保留与缺失范围，不自动重试', async t => {
  const { home, chats, until } = await fixture(t);
  const signal = new AbortController().signal;
  const allShots = dramaFullShots();
  const partial = dispatchAI('media.storyboard.plan', { kind: 'drama', raw: dramaFullRaw }, home, signal);
  await until(() => chats.length === 1);
  chats[0].respond(JSON.stringify({ shots: allShots.slice(0, 4) }));
  await assert.rejects(partial, (err: unknown) => err instanceof Error
    && err.message.includes('最后保留到第 4 句')
    && err.message.includes('缺失范围')
    && err.message.includes('第二场')
    && err.message.includes('第三场')
    && err.message.includes('未自动重试'));
  assert.equal(chats.length, 1);

  const smallRaw = [
    '第一场：门口。',
    '林夏：你回来了。',
    '陈默：嗯，我回来了。',
    '第二场：客厅。',
    '林夏：茶还热着。',
    '第三场：阳台。',
    '陈默：外面下雨了。',
  ].join('\n');
  const tinyShots = [
    { chapter: '第一场', seconds: 3, direction: '门口中景', scene: '门口', speaker: '林夏', caption: '你回来了。' },
    { chapter: '第一场', seconds: 3, direction: '陈默入画', scene: '门口', speaker: '陈默', caption: '嗯，我回来了。' },
    { chapter: '第二场', seconds: 3, direction: '客厅近景', scene: '客厅', speaker: '林夏', caption: '茶还热着。' },
  ];
  const missingScene = dispatchAI('media.storyboard.plan', { kind: 'drama', raw: smallRaw }, home, signal);
  await until(() => chats.length === 2);
  chats[1].respond(JSON.stringify({ shots: tinyShots }));
  await assert.rejects(missingScene, (err: unknown) => err instanceof Error
    && err.message.includes('最后保留到第 3 句')
    && err.message.includes('整场缺失：第三场 阳台')
    && err.message.includes('第 4 句'));
  assert.equal(chats.length, 2);
});

test('短剧无明确对白的散文自由形式仍兼容，不生成对白清单也不误报缺失', async t => {
  const { home, chats, until } = await fixture(t);
  const prose = '清晨的步道很安静。一个人慢慢走向远处的门口，镜头跟着他的脚步。';
  const pending = dispatchAI('media.storyboard.plan', { kind: 'drama', raw: prose }, home, new AbortController().signal);
  await until(() => chats.length === 1);
  assert.equal('dialogueChecklist' in chats[0].data, false);
  chats[0].respond(JSON.stringify({ shots: [
    { chapter: '清晨', seconds: 4, direction: '步道中景，人物慢慢走向门口', scene: '清晨步道', caption: '清晨的步道很安静。' },
    { chapter: '脚步', seconds: 4, direction: '低机位跟拍脚步', scene: '清晨步道', caption: '一个人慢慢走向远处的门口' },
  ] }));
  const result = await pending as { shots: unknown[] };
  assert.equal(result.shots.length, 2);
});
