import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Writable } from 'node:stream';
import { voiceState, type Project, type Shot, type VoiceAsset } from '@vmaker/shared';
import { getModelStatus, generateImage, generateVoice, suggestEdit } from './ai-provider.js';
import { dispatchAI, serveMedia } from './assets.js';
import { mediaFileNameFromPath, parseByteRange } from './media-files.js';
import { mixAudioTrack, planVoices } from './mix.js';

const SECRET = 'sk-offline-synthetic-SECRET-9f8e7d6c';
const HEX = 'a'.repeat(64); const VOICE_ID = 'b'.repeat(64);

async function tempRoot(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vmaker-v5-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function v5Settings(minimaxKey?: string): string {
  return JSON.stringify({ revision: 1, provider: 'mcode', profiles: {}, ...(minimaxKey ? { minimaxKey } : {}) });
}

async function useProvider(t: test.TestContext, content: string | null): Promise<string> {
  const root = await tempRoot(t);
  if (content !== null) await writeFile(path.join(root, 'music-settings.json'), content, 'utf8');
  return root;
}

function stubFetch(t: test.TestContext): { calls: () => number } {
  const original = globalThis.fetch; let calls = 0;
  globalThis.fetch = (async () => { calls += 1; throw new Error('离线测试禁止联网'); }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  return { calls: () => calls };
}

async function rejectsAll(cases: Array<[Promise<unknown>, RegExp]>): Promise<void> {
  await Promise.all(cases.map(([promise, pattern]) => assert.rejects(promise, pattern)));
}

function secretSafe(err: unknown): boolean {
  assert.ok(err instanceof Error);
  assert.ok(!err.message.includes(SECRET) && !/sk-/.test(err.message));
  return true;
}

test('未保存 v5 密钥或配置损坏时不暴露凭据且不联网', async (t) => {
  const net = stubFetch(t);
  await t.test('配置缺失', async (t2) => {
    const root = await useProvider(t2, null);
    assert.deepEqual(await getModelStatus(root), { image: '', tts: '', reason: '' });
    const signal = new AbortController().signal;
    await rejectsAll([
      [generateImage('一只猫', signal, undefined, undefined, root), /模型设置|MiniMax API Key/],
      [generateVoice('你好', 'male-qn-qingse', 1, signal, undefined, undefined, root), /模型设置|MiniMax API Key/],
      [suggestEdit({ title: '题', caption: '文', instruction: '改', style: 'paper' }, signal, undefined, root), /模型设置|MiniMax API Key/],
    ]);
  });
  await t.test('配置损坏时拒绝且不泄露内容', async (t2) => {
    const root = await useProvider(t2, `{"revision":1,"provider":"mcode","profiles":{},"minimaxKey":"${SECRET}"`);
    assert.deepEqual(await getModelStatus(root), { image: '', tts: '', reason: '' });
    await assert.rejects(generateImage('一只猫', new AbortController().signal, undefined, undefined, root), (err: unknown) => {
      assert.match((err as Error).message, /损坏/);
      return secretSafe(err);
    });
  });
  assert.equal(net.calls(), 0);
});

test('仅从调用方 root 读取 v5 配置，使用默认模型且不回落 HOME', async (t) => {
  const net = stubFetch(t);
  const root = await useProvider(t, null);
  const configured = await useProvider(t, v5Settings(SECRET));
  const fakeHome = await tempRoot(t);
  await writeFile(path.join(fakeHome, 'music-settings.json'), v5Settings(SECRET), 'utf8');
  const prevHome = process.env.HOME;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  });
  process.env.HOME = fakeHome;
  const signal = new AbortController().signal;
  assert.deepEqual(await getModelStatus(root), { image: '', tts: '', reason: '' });
  await rejectsAll([
    [generateImage('一只猫', signal, undefined, undefined, root), /模型设置|MiniMax API Key/],
    [generateVoice('你好', 'male-qn-qingse', 1, signal, undefined, undefined, root), /模型设置|MiniMax API Key/],
    [suggestEdit({ title: '题', caption: '文', instruction: '改', style: 'paper' }, signal, undefined, root), /模型设置|MiniMax API Key/],
  ]);
  assert.deepEqual(await getModelStatus(configured), {
    image: 'MiniMax-H3-Image', tts: 'speech-2.8-hd', reason: 'MiniMax-M3.1-Flash',
  });
  assert.equal(net.calls(), 0);
});

test('错误输入与已取消请求不发送', async (t) => {
  const root = await useProvider(t, v5Settings(SECRET));
  const net = stubFetch(t);
  const signal = new AbortController().signal;
  const aborted = AbortSignal.abort();
  await rejectsAll([
    [dispatchAI('media.image.generate', { prompt: '   ' }, root, signal), /提示词不能为空/],
    [dispatchAI('media.image.generate', { prompt: '画'.repeat(1501) }, root, signal), /最长 1500/],
    [dispatchAI('media.voice.generate', { text: '你好', voice: 'male-qn-qingse', speed: 2.5 }, root, signal), /语速/],
    [dispatchAI('media.voice.generate', { text: '你好', voice: 'male-qn-qingse', speed: 1, extra: 1 }, root, signal), /不支持的参数/],
    [dispatchAI('media.ai.suggest', { title: '题', caption: '文', instruction: '改', style: 'paper', region: { x: 0, y: 0, w: 101, h: 10 } }, root, signal), /区域数值需在 0 到 100/],
    [dispatchAI('media.nope', {}, root, signal), /不支持的媒体操作/],
    [dispatchAI('media.ai.status', [] as unknown as Record<string, unknown>, root, signal), /参数格式无效/],
    [generateImage('', signal, undefined, undefined, root), /提示词/],
    [generateVoice('   ', 'male-qn-qingse', 1, signal, undefined, undefined, root), /配音文本/],
    [dispatchAI('media.image.generate', { prompt: '一只猫' }, root, aborted), /取消/],
    [dispatchAI('media.ai.status', {}, root, aborted), /取消/],
    [generateImage('一只猫', aborted, undefined, undefined, root), /操作已取消/],
    [generateVoice('你好', 'male-qn-qingse', 1, aborted, undefined, undefined, root), /操作已取消/],
    [suggestEdit({ title: '题', caption: '文', instruction: '改', style: 'paper' }, aborted, undefined, root), /操作已取消/],
  ]);
  assert.equal(net.calls(), 0);
});

class FakeResponse extends Writable {
  statusCode = 200;
  headers: Record<string, string> = {};
  body = Buffer.alloc(0);
  setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; }
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.body = Buffer.concat([this.body, chunk]);
    done();
  }
}

async function callServe(root: string, decodedPath: string, method = 'GET', range?: string): Promise<FakeResponse> {
  const res = new FakeResponse();
  const req = { method, headers: range === undefined ? {} : { range } } as unknown as IncomingMessage;
  await serveMedia(req, res as unknown as ServerResponse, root, decodedPath);
  return res;
}

test('媒体接口字节范围、方法与路径检查', async (t) => {
  assert.equal(parseByteRange(undefined, 10), null);
  for (const [h, size, exp] of [['bytes=0-0', 10, { start: 0, end: 0 }], ['bytes=5-', 10, { start: 5, end: 9 }], ['bytes=-20', 10, { start: 0, end: 9 }]] as const) assert.deepEqual(parseByteRange(h, size), exp);
  for (const bad of ['bytes=5-2', 'bytes=0-1,3-4', 'items=0-1']) assert.equal(parseByteRange(bad, 10), 'unsatisfiable');
  assert.equal(parseByteRange('bytes=0-1', 0), 'unsatisfiable');
  assert.equal(mediaFileNameFromPath(`/media/${HEX}.mp3?t=1`), `${HEX}.mp3`);
  for (const bad of [`/media/../${HEX}.jpg`, `/media/${HEX}.jpg/extra`, '/etc/passwd', `/media/${HEX}.gif`]) assert.equal(mediaFileNameFromPath(bad), null);

  const root = await tempRoot(t);
  const mediaDir = path.join(root, 'media');
  await mkdir(mediaDir);
  const file = `${HEX}.jpg`;
  await writeFile(path.join(mediaDir, file), Buffer.from('0123456789'));

  const full = await callServe(root, `/media/${file}`);
  assert.deepEqual([full.statusCode, full.headers['content-type'], full.headers['accept-ranges'], full.headers['content-length'], full.body.toString()], [200, 'image/jpeg', 'bytes', '10', '0123456789']);
  const head = await callServe(root, `/media/${file}`, 'HEAD');
  assert.deepEqual([head.statusCode, head.headers['content-length'], head.body.length], [200, '10', 0]);
  const post = await callServe(root, `/media/${file}`, 'POST');
  assert.deepEqual([post.statusCode, post.headers['allow']], [405, 'GET, HEAD']);

  const part = await callServe(root, `media/${file}`, 'GET', 'bytes=2-5');
  assert.deepEqual([part.statusCode, part.headers['content-range'], part.headers['content-length'], part.body.toString()], [206, 'bytes 2-5/10', '4', '2345']);
  const suffix = await callServe(root, `/media/${file}`, 'GET', 'bytes=-3');
  assert.deepEqual([suffix.statusCode, suffix.headers['content-range'], suffix.body.toString()], [206, 'bytes 7-9/10', '789']);
  const badRange = await callServe(root, `/media/${file}`, 'GET', 'bytes=10-');
  assert.deepEqual([badRange.statusCode, badRange.headers['content-range'], badRange.body.length], [416, 'bytes */10', 0]);

  const outside = path.join(root, 'outside.jpg');
  await writeFile(outside, 'TOP-SECRET-OUTSIDE');
  const badPaths = [`/media/../outside.jpg`, `/media/${file}/../outside.jpg`, '/etc/passwd', `/media/${'A'.repeat(64)}.jpg`, `/media/${HEX}.png`, `/media/../media/${file}`];
  for (const bad of badPaths) {
    const denied = await callServe(root, bad);
    assert.equal(denied.statusCode, 404);
    assert.ok(!denied.body.toString().includes('TOP-SECRET-OUTSIDE'));
  }
  const linkName = `${'c'.repeat(64)}.jpg`;
  await symlink(outside, path.join(mediaDir, linkName));
  const linked = await callServe(root, `/media/${linkName}`);
  assert.equal(linked.statusCode, 404);
  assert.ok(!linked.body.toString().includes('TOP-SECRET-OUTSIDE'));

  const root2 = await tempRoot(t); const realDir = path.join(root2, 'real');
  await mkdir(realDir); await writeFile(path.join(realDir, file), Buffer.from('0123456789')); await symlink(realDir, path.join(root2, 'media'));
  assert.equal((await callServe(root2, `/media/${file}`)).statusCode, 404);
});

const voiceFor = (text: string, frames: number): VoiceAsset => ({ id: VOICE_ID, text, voice: 'male-qn-qingse', speed: 1, frames, model: 'speech-01' });

function shotFor(caption: string, frames: number, voice?: VoiceAsset): Shot {
  const scene = { title: '镜头', caption, style: 'paper' as const, accent: '' };
  return { id: randomUUID(), frames, art: 'type', draft: { title: '镜头', caption }, choices: [scene], selected: 0, placed: { ...scene }, ...(voice ? { voice } : {}) };
}

const projectFor = (shots: Shot[]): Project => ({ id: randomUUID(), name: '离线测试项目', revision: 0, shots });

test('配音计划识别过期、时长不足与静音间隔', async (t) => {
  const readyA = voiceFor('第一镜', 60), readyC = voiceFor('第三镜', 70);
  const shotA = shotFor('第一镜', 90, readyA), shotB = shotFor('第二镜', 90), shotC = shotFor('第三镜', 90, readyC);
  assert.equal(voiceState(shotA), 'ready'); assert.equal(voiceState(shotB), 'none');
  assert.deepEqual(planVoices(projectFor([shotA, shotB, shotC])), [readyA, null, readyC]);

  const stale = shotFor('已改正文', 90, voiceFor('旧正文', 60));
  assert.equal(voiceState(stale), 'stale'); assert.throws(() => planVoices(projectFor([stale])), /第 1 镜配音已过期/);

  const shortShot = shotFor('太短', 45, voiceFor('太短', 60));
  assert.equal(voiceState(shortShot), 'short'); assert.throws(() => planVoices(projectFor([shortShot])), /第 1 镜镜头时长不足/);

  const root = await tempRoot(t); const out = path.join(root, 'out', 'video.mp4');
  const missing: VoiceAsset = { ...voiceFor('缺文件', 60), id: 'd'.repeat(64) };
  const gapProject = projectFor([shotB, shotFor('缺文件', 90, missing)]);
  const base = { project: gapProject, mediaRoot: path.join(root, 'media'), videoPath: path.join(root, 'v.mp4'), outPath: out };
  await assert.rejects(mixAudioTrack({ ...base, voices: [null, missing], signal: new AbortController().signal }), /第 2 镜配音文件缺失/);
  await assert.rejects(mixAudioTrack({ ...base, voices: [null], signal: new AbortController().signal }), /配音计划与镜头数量不一致/);
  await assert.rejects(mixAudioTrack({ ...base, voices: [null, missing], signal: AbortSignal.abort() }),
    (err: unknown) => { assert.ok(err instanceof Error); assert.equal(err.name, 'AbortError'); return true; });
});
