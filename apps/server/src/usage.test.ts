import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeProject } from '@vmaker/shared';
import { WebSocket } from 'ws';
import { createRoutes } from './routes.js';
import { ProjectStore } from './store.js';
import { listUsage, measureAudio, measureRequest } from './usage.js';

const signal = new AbortController().signal;
const model = 'MiniMax-M4';

async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectId = randomUUID();
  return { root, projectId, dir: join(root, 'usage', projectId) };
}

test('未保存的工程可并发记录独立请求，离线补录按真实时间排序，未知字段保留空缺', async t => {
  const { root, projectId, dir } = await setup(t);
  const target = { root, projectId, stage: 'code' } as const;
  assert.deepEqual(await listUsage(root, { projectId }), { entries: [] });
  await Promise.all(Array.from({ length: 20 }, (_, i) =>
    measureRequest({ ...target, shot: i + 1 }, model, signal, async capture => {
      capture({ usage: { prompt_tokens: 200, completion_tokens: i, prompt_tokens_details: { cached_tokens: 105 } } });
    })));
  const previous = {
    id: randomUUID(), at: '2025-04-03T12:00:00+08:00', stage: 'director', model, status: 'unknown', total: 600,
  };
  await writeFile(join(dir, previous.id + '.json'), JSON.stringify(previous));
  const { entries } = await listUsage(root, { projectId });
  assert.deepEqual(entries[0], previous);
  assert.equal(entries.length, 21);
  assert.equal(new Set(entries.map(e => e.id)).size, 21);
  for (const e of entries.slice(1)) {
    assert.equal(e.total, 199 + e.shot!);
    assert.equal(e.cached, 105);
    assert.equal(e.status, 'ok');
    assert.ok(e.elapsedMs && e.elapsedMs > 0);
  }
  assert.deepEqual(await listUsage(root, { projectId: randomUUID() }), { entries: [] });
  assert.equal((await readdir(dir)).length, 21);
});

test('异常数据不能混入用量，拒绝符号链接，保存失败不影响已完成请求', async t => {
  const { root, projectId, dir } = await setup(t);
  const target = { root, projectId, stage: 'director' } as const;
  await mkdir(join(root, 'usage'));
  await symlink(root, dir);
  const warning = t.mock.method(console, 'warn', () => {});
  assert.equal(await measureRequest(target, model, signal, async () => '剧本'), '剧本');
  assert.equal(warning.mock.callCount(), 1);
  await assert.rejects(listUsage(root, { projectId }), { code: 'CORRUPT' });
  assert.deepEqual(await readdir(root), ['usage']);
  await rm(dir);
  const [restored, concurrent] = await Promise.all([listUsage(root, { projectId }), listUsage(root, { projectId })]);
  assert.deepEqual(concurrent, restored);
  assert.equal(restored.entries.length, 1);
  assert.equal(restored.entries[0].status, 'ok');
  assert.equal(restored.entries[0].total, undefined);
  assert.deepEqual(await listUsage(root, { projectId }), restored);
  const id = randomUUID();
  const file = join(dir, id + '.json');
  await writeFile(file, JSON.stringify({ id, at: new Date().toISOString(), stage: 'agent', model, status: 'ok', text: '原文' }));
  await assert.rejects(listUsage(root, { projectId }), { code: 'CORRUPT' });
  await rm(file);
  await symlink(join(root, 'usage'), file);
  await assert.rejects(listUsage(root, { projectId }), { code: 'CORRUPT' });
});

const modelId = 'MiniMax-M3.1-Flash';
const imageModel = 'MiniMax-H3-Image';
const voiceModel = 'speech-2.8-hd';
const musicModel = 'music-2.6';

async function rpcFixture(t: test.TestContext) {
  const { root, projectId, dir } = await setup(t);
  const secret = 'sk-offline-dummy-key';
  await writeFile(join(root, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: secret,
  }));
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;
  const routes = createRoutes({ store: new ProjectStore(root), port, exportsDir: join(root, 'exports') });
  server.on('upgrade', routes.handleUpgrade);
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
  t.after(() => { ws.terminate(); routes.dispose(); server.close(); });
  await once(ws, 'open');
  async function invoke(method: string, params: object) {
    const id = randomUUID();
    ws.send(JSON.stringify({ id, method, params }));
    const [data] = await once(ws, 'message');
    const result = JSON.parse(data.toString());
    assert.equal(result.id, id);
    return result;
  }
  return { root, projectId, dir, invoke };
}

test('工作台建议由真实 WebSocket 传递用量归属，严格校验参数，失败与重试分别计入', async t => {
  const { root, projectId, dir, invoke } = await rpcFixture(t);
  const posts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    posts.push(String(init.body));
    if (posts.length === 1) return Response.json({ usage: { total_tokens: 5 } }, { status: 429 });
    return Response.json({
      usage: { prompt_tokens: 120, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 9 }, total_tokens: 142 },
      choices: [{ message: { content: JSON.stringify({ note: '已完成', patch: {} }) } }],
    });
  });
  const request = (usageContext?: unknown) => invoke('media.ai.suggest', {
    title: '标题', caption: '私人正文', style: 'paper', instruction: '收紧措辞', usageContext,
  });
  for (const context of [{ projectId: '../a' }, { projectId, shot: 0 }, { projectId, input: 99 }, null]) {
    assert.equal((await request(context)).error.code, 'BAD_REQUEST');
  }
  assert.equal(posts.length, 0);
  assert.equal((await invoke('usage.list', { projectId, shot: 1 })).error.code, 'BAD_REQUEST');
  assert.equal((await invoke('usage.save', { projectId })).error.code, 'METHOD_NOT_FOUND');
  const ctx = { projectId, shot: 2, shotId: randomUUID() };
  for (const invalid of [{ ...ctx, shotId: 'bad' }, { ...ctx, frames: 60 }]) {
    const response = await invoke('media.animation.generate', { usageContext: invalid });
    assert.equal(response.error.code, 'BAD_REQUEST');
  }
  assert.equal((await request(ctx)).error.code, 'AI_FAILED');
  assert.equal((await request(ctx)).ok, true);
  assert.equal((await request()).ok, true);
  const result = await invoke('usage.list', { projectId });
  assert.equal(result.ok, true);
  assert.deepEqual(result.result, await listUsage(root, { projectId }));
  const { entries } = await listUsage(root, { projectId });
  entries.sort((a, b) => a.status.localeCompare(b.status));
  assert.deepEqual(entries.map(e => [e.status, e.stage, e.shot, e.model, e.total]), [
    ['error', 'assistant', 2, modelId, 5], ['ok', 'assistant', 2, modelId, 142],
  ]);
  assert.deepEqual([entries[1].input, entries[1].cached, entries[1].output], [120, 100, 20]);
  assert.equal(entries[1].reasoning, 9);
  assert.equal(entries[0].reasoning, undefined);
  assert.ok(entries.every(e => !('shotId' in e) && !('frames' in e)));
  for (const body of posts) assert.ok(!body.includes(projectId) && !body.includes(ctx.shotId) && !body.includes('usageContext'));
  for (const name of await readdir(dir)) {
    const json = await readFile(join(dir, name), 'utf8');
    assert.doesNotMatch(json, /私人正文|收紧措辞|sk-offline|已完成/);
  }
});

test('H3 记录文生图、参考图和失败回执，图片数据不落入用量，文本统计保持独立', async t => {
  const { root, projectId, dir, invoke } = await rpcFixture(t);
  const jpeg = execFileSync('ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x36',
    '-frames:v', '1', '-f', 'mjpeg', 'pipe:1',
  ]).toString('base64');
  const data = [{ b64_json: jpeg, revised_prompt: '保密', url: 'https://example.invalid/private.jpg' }];
  const posts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    posts.push(String(init.body));
    switch (posts.length) {
      case 1: return Response.json({ data, usage: {
        input_tokens: 3174, input_tokens_details: { text_tokens: 3174, image_tokens: 0 },
        output_tokens: 4080, total_tokens: 7254,
      } });
      case 2: return Response.json({ data, usage: {
        input_tokens_details: { text_tokens: 80, image_tokens: 900 }, output_tokens_details: { image_tokens: 1500 },
      } });
      case 3: return Response.json({ usage: {
        input_tokens: 0, output_tokens: 0, total_tokens: 0, input_tokens_details: { image_tokens: 0 },
      } }, { status: 429 });
      default: return Response.json({ data: [{ error: { code: '1027' } }] });
    }
  });
  const generate = (shot: number, reference?: string) => invoke('media.image.generate', {
    prompt: '保密提示词', usageContext: { projectId, shot }, reference,
  });
  assert.equal((await generate(0)).error.code, 'BAD_REQUEST');
  const picture = await generate(1);
  assert.equal(picture.ok, true);
  assert.equal((await generate(2, picture.result.id)).ok, true);
  assert.equal((await generate(3)).error.code, 'AI_FAILED');
  assert.equal((await generate(4)).error.code, 'AI_FAILED');
  assert.equal(posts.length, 4);
  assert.match(posts[1], /image_url/);
  for (const post of posts) assert.ok(!post.includes(projectId) && !post.includes('usageContext'));
  const result = (await invoke('usage.list', { projectId })).result;
  assert.deepEqual(result.entries, []);
  const { images } = await listUsage(root, { projectId });
  assert.ok(images);
  assert.deepEqual(result.images, images);
  images.sort((a, b) => a.shot! - b.shot!);
  assert.deepEqual(images.map(e => [e.model, e.stage, e.status, e.input, e.imageInput, e.output, e.total]), [
    [imageModel, 'image', 'ok', 3174, 0, 4080, 7254],
    [imageModel, 'image', 'ok', 980, 900, 1500, 2480],
    [imageModel, 'image', 'error', 0, 0, 0, 0],
    [imageModel, 'image', 'error', undefined, undefined, undefined, undefined],
  ]);
  for (const name of await readdir(dir)) {
    const json = await readFile(join(dir, name), 'utf8');
    assert.doesNotMatch(json, /保密|sk-offline|private.jpg|b64_json|image_url/);
    assert.ok(!json.includes(jpeg));
  }
  await measureRequest({ root, projectId, stage: 'code' }, model, signal, async capture => {
    capture({ usage: { total_tokens: 53 } });
  });
  const mixed = (await invoke('usage.list', { projectId })).result;
  assert.equal(mixed.images.length, 4);
  assert.equal(mixed.entries.length, 1);
  assert.equal(mixed.entries[0].total, 53);
});

test('跨工程总览保留原始日期和未保存工程，省略私有内容，隔离损坏文件和符号链接', async t => {
  const { root, projectId, dir, invoke } = await rpcFixture(t);
  const query = () => invoke('usage.overview', {});
  assert.deepEqual((await query()).result, { projects: [] });
  assert.equal((await invoke('usage.overview', { projectId })).error.code, 'BAD_REQUEST');
  const store = new ProjectStore(root);
  const saved = await store.save(makeProject('日落', '不应出现在回执里的原文。'));
  const empty = await store.save(makeProject('空工程', '脚本。'));
  const badProject = randomUUID();
  await writeFile(join(root, 'projects', badProject + '.json'), '{');
  await measureRequest({ root, projectId: saved.id, stage: 'code', shot: 1 }, model, signal, async capture => {
    capture({ usage: { completion_tokens_details: { reasoning_tokens: 4 } } });
    capture({ usage: { prompt_tokens: 30, completion_tokens: 8 } });
  });
  await mkdir(dir);
  const historical = { id: randomUUID(), status: 'unknown', at: '2024-03-10T23:30:00-08:00', stage: 'voice', model: 'speech-2.8-hd' };
  await writeFile(join(dir, historical.id + '.json'), JSON.stringify(historical));
  await measureRequest({ root, projectId, stage: 'image' }, imageModel, signal, async () => {});
  const first = (await query()).result.projects;
  assert.equal(first.length, 4);
  assert.doesNotMatch(JSON.stringify(first), /原文|脚本|shots|revision/);
  const lookup = (id: string) => first.find((p: { id: string }) => p.id === id);
  const [text] = lookup(saved.id).entries;
  assert.deepEqual([text.reasoning, text.output, text.total], [4, 8, 38]);
  assert.equal(lookup(saved.id).name, '日落');
  assert.deepEqual(lookup(empty.id), { id: empty.id, name: empty.name, entries: [], images: [], audio: [] });
  assert.equal(lookup(badProject).unavailable, true);
  assert.match(lookup(projectId).name, /未保存工程/);
  assert.equal(lookup(projectId).images.length, 1);
  assert.deepEqual(lookup(projectId).audio, [historical]);
  assert.ok(!('unavailable' in lookup(projectId)));
  const link = randomUUID();
  await symlink(dir, join(root, 'usage', link));
  await symlink(join(dir, historical.id + '.json'), join(dir, randomUUID() + '.json'));
  const bad = { ...historical, id: randomUUID(), prompt: '不得转发' };
  await writeFile(join(dir, bad.id + '.json'), JSON.stringify(bad));
  const damaged = (await query()).result.projects;
  assert.doesNotMatch(JSON.stringify(damaged), /不得转发/);
  assert.equal(damaged.filter((p: { unavailable?: boolean }) => p.unavailable).length, 3);
  assert.deepEqual(damaged.find((p: { id: string }) => p.id === link).audio, []);
  assert.deepEqual(damaged.find((p: { id: string }) => p.id === projectId).audio, [historical]);
  await assert.rejects(listUsage(root, { projectId }), { code: 'CORRUPT' });
});

test('总览不会沿着链接读取工程目录或用量根目录', async t => {
  const { root, invoke } = await rpcFixture(t);
  for (const dir of ['projects', 'usage']) {
    await symlink(root, join(root, dir));
    assert.equal((await invoke('usage.overview', {})).error.code, 'CORRUPT');
    await rm(join(root, dir));
  }
});

test('配音和音乐由实际请求独立记账，按汉字双计及源音频时长统计，失败、重试、取消可追溯', async t => {
  const { root, projectId, dir, invoke } = await rpcFixture(t);
  const posts: string[] = [];
  const mp3 = execFileSync('ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-f', 'mp3', 'pipe:1',
  ]).toString('hex');
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    posts.push(String(init.body));
    if (posts.length === 1) return Response.json({}, { status: 429 });
    return Response.json({ base_resp: { status_code: 0 }, data: { status: 2, audio: mp3 } });
  });
  const voice = (usageContext?: unknown) => invoke('media.voice.generate', {
    voice: 'male-qn-qingse', speed: 1, text: ' 早安，A🎧 ', usageContext,
  });
  const music = (usageContext?: unknown) => invoke('media.music.generate', {
    kind: 'effect', prompt: '古琴节拍', usageContext,
  });
  assert.equal((await voice({ projectId, input: 1 })).error.code, 'BAD_REQUEST');
  assert.equal((await music({ projectId, model: 'x' })).error.code, 'BAD_REQUEST');
  assert.equal((await invoke('media.voice.generate', { usageContext: { projectId } })).error.code, 'AI_FAILED');
  assert.equal(posts.length, 0);
  const ctx = { projectId, shot: 2, shotId: randomUUID() };
  assert.equal((await voice(ctx)).error.code, 'AI_FAILED');
  const spoken = await voice(ctx);
  assert.equal(spoken.ok, true);
  const song = await music({ projectId });
  assert.equal(song.ok, true);
  assert.equal((await voice()).ok, true);
  assert.equal(posts.length, 4);
  for (const body of posts) assert.ok(!body.includes(projectId) && !body.includes(ctx.shotId) && !body.includes('usageContext'));
  const controller = new AbortController();
  await assert.rejects(measureAudio(root, ctx, 'music', controller.signal, async start => {
    start(musicModel);
    controller.abort();
    throw new Error('已取消');
  }), /已取消/);
  const { projects } = (await invoke('usage.overview', {})).result;
  assert.equal(projects.length, 1);
  assert.deepEqual(projects[0].entries, []);
  assert.deepEqual(projects[0].images, []);
  assert.deepEqual((await invoke('usage.list', { projectId })).result, { entries: [] });
  const { audio } = projects[0];
  assert.equal(audio.length, 4);
  const byStatus = (stage: string, status: string) =>
    audio.find((r: { stage: string; status: string }) => r.stage === stage && r.status === status);
  const success = byStatus('voice', 'ok');
  assert.deepEqual([success.shot, success.model, success.characters, success.frames], [2, voiceModel, 7, spoken.result.frames]);
  assert.equal(byStatus('voice', 'error').frames, undefined);
  const generated = byStatus('music', 'ok');
  assert.deepEqual([generated.model, generated.frames, generated.characters], [musicModel, song.result.sourceFrames, undefined]);
  assert.ok(generated.frames >= 30);
  assert.ok(byStatus('music', 'cancelled'));
  for (const record of audio) {
    assert.ok(record.elapsedMs > 0 && Number.isFinite(Date.parse(record.at)));
    const json = await readFile(join(dir, record.id + '.json'), 'utf8');
    assert.doesNotMatch(json, /古琴节拍|早安|male-qn|sk-offline|shotId|prompt|projectId/);
    assert.ok(!json.includes(mp3));
  }
});
