import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test, { type TestContext } from 'node:test';
import { generateImage, generateVoice, getFilmTargets, suggestEdit } from './ai-provider.js';
import { dispatchAI } from './assets.js';
import { dispatchMusic } from './music.js';
import { saveProviderSettings } from './provider-settings.js';
import { createFilms } from './film.js';

const SECRET = 'sk-test-routing-secret-123456';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]);

async function temp(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'vmaker-routing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const all = (source: 'mcode' | 'minimax' | 'local') => ({
  director: source, code: source, agent: source, reason: source, image: source, tts: source,
}) as const;

async function localServer(t: TestContext, audio: Buffer = MP3) {
  const calls: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    calls.push({ url: req.url ?? '', auth: String(req.headers.authorization ?? ''), body });
    if (req.url === '/v1/images/generations') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ b64_json: JPEG.toString('base64') }] }));
    } else if (req.url === '/v1/chat/completions') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ note: '本地建议', patch: { title: '新题' } }) } }] }));
    } else if (req.url === '/v1/audio/speech') {
      res.setHeader('content-type', 'audio/mpeg');
      res.end(audio);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { url: 'http://127.0.0.1:' + address.port, calls };
}

function noFetch(t: TestContext) {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    throw new Error('不应联网');
  });
  return () => calls;
}

test('单项选择 local 缺失配置直接报错不回落', async (t) => {
  const root = await temp(t);
  const local = await localServer(t);
  const original = globalThis.fetch;
  let external = 0;
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    if (!String(url).startsWith(local.url)) {
      external += 1;
      throw new Error('不应联网');
    }
    return original(url, init);
  });
  const net = () => external;
  await saveProviderSettings(root, {
    revision: 0,
    routes: { ...all('minimax'), image: 'local', reason: 'local', tts: 'local' },
    local: {
      text: { url: local.url, model: 'qwen-local' },
      image: { url: local.url, model: 'flux-local' },
      tts: { url: local.url, model: 'voice-local', voice: '默认音色' },
    },
  });
  const image = await generateImage('一只猫', AbortSignal.timeout(5000), undefined, undefined, root);
  assert.equal(image.model, 'local:flux-local');
  assert.ok(image.bytes.length > 0);
  const suggestion = await suggestEdit({ title: '题', caption: '文', instruction: '改', style: 'paper' }, AbortSignal.timeout(5000), undefined, root);
  assert.equal(suggestion.note, '本地建议');
  assert.equal(suggestion.patch.title, '新题');
  let started = '';
  const voice = await generateVoice('你好', 'male-qn-qingse', 1, AbortSignal.timeout(5000), undefined, (model) => { started = model; }, root);
  assert.equal(voice.model, 'local:voice-local');
  assert.equal(voice.voice, '默认音色');
  assert.equal(started, 'local:voice-local');
  const custom = await generateVoice('你好', 'female-1', 1, AbortSignal.timeout(5000), undefined, undefined, root);
  assert.equal(custom.model, 'local:voice-local');
  assert.equal(custom.voice, 'female-1');
  assert.ok(local.calls.some(c => c.url === '/v1/images/generations'));
  assert.ok(local.calls.some(c => c.url === '/v1/chat/completions'));
  const speech = local.calls.filter(c => c.url === '/v1/audio/speech');
  assert.equal(speech[0]?.body.model, 'voice-local');
  assert.equal(speech[0]?.body.voice, '默认音色');
  assert.equal(speech[1]?.body.voice, 'female-1');
  assert.equal(net(), 0);

  const missing = await temp(t);
  await saveProviderSettings(missing, {
    revision: 0,
    routes: { ...all('minimax'), tts: 'local' },
  });
  await assert.rejects(
    generateVoice('你好', 'male-qn-qingse', 1, AbortSignal.timeout(5000), undefined, undefined, missing),
    /本地语音服务未配置/,
  );
  assert.equal(net(), 0);
});

test('本地语音把映射后的真实音色写入 VoiceAsset', async (t) => {
  const root = await temp(t);
  const mp3 = execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3:sample_rate=32000', '-f', 'mp3', 'pipe:1',
  ], { timeout: 30_000 });
  const local = await localServer(t, mp3);
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init?: RequestInit) => {
    if (!String(url).startsWith(local.url)) throw new Error('不应联网');
    return original(url, init);
  });
  await saveProviderSettings(root, {
    revision: 0,
    routes: { ...all('minimax'), tts: 'local' },
    local: { tts: { url: local.url, model: 'voice-local', voice: '默认音色' } },
  });
  const asset = await dispatchAI(
    'media.voice.generate', { text: '你好', voice: 'male-qn-qingse', speed: 1 }, root, AbortSignal.timeout(15_000),
  ) as { model: string; voice: string };
  assert.equal(asset.model, 'local:voice-local');
  assert.equal(asset.voice, '默认音色');
  assert.equal(local.calls[0]?.body.model, 'voice-local');
  assert.equal(local.calls[0]?.body.voice, '默认音色');
});

test('MCODE 与 local 角色成片模型标识可区分来源', async (t) => {
  const root = await temp(t);
  const local = await localServer(t);
  await saveProviderSettings(root, { revision: 0, routes: all('mcode'), music: { provider: 'mcode' } });
  const mcode = await getFilmTargets(root);
  assert.deepEqual(
    [mcode.director.modelId, mcode.code.modelId, mcode.agent.modelId, mcode.tts.modelId],
    ['mcode-MiniMax-M4', 'mcode-MiniMax-M4', 'mcode-MiniMax-M3.1-Flash', 'mcode-speech'],
  );
  assert.equal(mcode.director.source, 'mcode');
  assert.equal(mcode.tts.source, 'mcode');

  const localRoot = await temp(t);
  await saveProviderSettings(localRoot, {
    revision: 0,
    routes: all('local'),
    local: {
      text: { url: local.url, model: 'qwen-local' },
      image: { url: local.url, model: 'flux-local' },
      tts: { url: local.url, model: 'voice-local' },
    },
  });
  const localTargets = await getFilmTargets(localRoot);
  assert.equal(localTargets.code.modelId, 'local-qwen-local');
  assert.equal(localTargets.tts.modelId, 'local-voice-local');
  assert.equal(localTargets.director.source, 'local');
  assert.notEqual(localTargets.code.modelId, mcode.code.modelId);
  const films = createFilms(localRoot);
  t.after(() => films.dispose());
  const status = await films.dispatch('film.status', {}) as { ready: boolean; models: Record<string, string> };
  assert.equal(status.ready, true);
  assert.equal(status.models.director, 'local-qwen-local');
});

test('v5 minimax key 只发 api.minimaxi.com 使用固定模型', async (t) => {
  const root = await temp(t);
  await saveProviderSettings(root, { revision: 0, routes: all('minimax'), minimaxKey: SECRET });
  const calls: { url: string; model: string; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
    calls.push({ url, model: body.model, auth: new Headers(init?.headers).get('authorization') });
    if (url.includes('/images/')) {
      return Response.json({ data: [{ b64_json: JPEG.toString('base64') }] });
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify({ note: '好', patch: {} }) } }] });
  });
  const image = await generateImage('一只猫', AbortSignal.timeout(5000), undefined, undefined, root);
  assert.equal(image.model, 'MiniMax-H3-Image');
  const suggestion = await suggestEdit({ title: '题', caption: '文', instruction: '改', style: 'paper' }, AbortSignal.timeout(5000), undefined, root);
  assert.equal(suggestion.note, '好');
  assert.equal(calls[0]?.url, 'https://api.minimaxi.com/v1/images/generations');
  assert.equal(calls[0]?.model, 'MiniMax-H3-Image');
  assert.equal(calls[1]?.url, 'https://api.minimaxi.com/v1/chat/completions');
  assert.equal(calls[1]?.model, 'MiniMax-M3.1-Flash');
  assert.equal(calls[0]?.auth, 'Bearer ' + SECRET);
  assert.ok(!JSON.stringify(image).includes(SECRET));
  const targets = await getFilmTargets(root);
  assert.deepEqual(
    [targets.director.modelId, targets.code.modelId, targets.agent.modelId, targets.tts.modelId],
    ['MiniMax-M4', 'MiniMax-M4', 'MiniMax-M3.1-Flash', 'speech-2.8-hd'],
  );
  assert.equal(targets.director.root, 'https://api.minimaxi.com');
  assert.equal(targets.director.apiKey, SECRET);
});

test('仅 v5 key 的 TTS 只发 api.minimaxi.com 并使用 speech-2.8-hd', async (t) => {
  const root = await temp(t);
  await saveProviderSettings(root, { revision: 0, routes: all('minimax'), minimaxKey: SECRET });
  const calls: { url: string; model: string; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
    calls.push({ url, model: body.model, auth: new Headers(init?.headers).get('authorization') });
    return Response.json({ data: { audio: MP3.toString('hex') } });
  });
  let started = '';
  const voice = await generateVoice(
    '你好', 'male-qn-qingse', 1, AbortSignal.timeout(5000), undefined, (model) => { started = model; }, root,
  );
  assert.equal(voice.model, 'speech-2.8-hd');
  assert.equal(voice.voice, 'male-qn-qingse');
  assert.equal(started, 'speech-2.8-hd');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://api.minimaxi.com/v1/t2a_v2');
  assert.equal(calls[0]?.model, 'speech-2.8-hd');
  assert.equal(calls[0]?.auth, 'Bearer ' + SECRET);
  assert.ok(!JSON.stringify(voice).includes(SECRET));
});

test('全本地音乐阻止云端旧请求，允许显式本地保存服务；全 MCODE 阻止音效直连', async (t) => {
  const root = await temp(t);
  const net = noFetch(t);
  await saveProviderSettings(root, {
    revision: 0,
    routes: all('local'),
    local: { text: { url: 'http://127.0.0.1:1', model: 'qwen' } },
    music: { provider: 'ace-step', url: 'http://127.0.0.1:2', model: 'ace-model' },
  });
  for (const params of [{ kind: 'music', prompt: '雨夜' }, { kind: 'effect', prompt: '叮咚' }]) {
    await assert.rejects(
      dispatchMusic('media.music.generate', params, root, AbortSignal.timeout(5000)),
      /全本地模式/,
    );
  }
  await assert.rejects(dispatchMusic('media.music.status', {}, root, AbortSignal.timeout(5000)), /全本地模式/);
  assert.deepEqual(
    await dispatchMusic('media.music.status', { provider: 'ace-step' }, root, AbortSignal.timeout(5000)),
    { music: 'ace-step:ace-model' },
  );
  await assert.rejects(
    dispatchMusic('media.music.status', { provider: 'mcode' }, root, AbortSignal.timeout(5000)),
    /全本地模式/,
  );
  await assert.rejects(
    dispatchMusic('media.music.generate', { provider: 'mcode', kind: 'music', prompt: '雨夜轻音乐旋律' }, root, AbortSignal.timeout(5000)),
    /全本地模式/,
  );
  assert.equal(net(), 0);

  const localMcodeRoot = await temp(t);
  await saveProviderSettings(localMcodeRoot, {
    revision: 0,
    routes: all('local'),
    local: { text: { url: 'http://127.0.0.1:1', model: 'qwen' } },
    music: { provider: 'mcode' },
  });
  await assert.rejects(dispatchMusic('media.music.status', {}, localMcodeRoot, AbortSignal.timeout(5000)), /全本地模式/);
  await assert.rejects(
    dispatchMusic('media.music.generate', { kind: 'effect', prompt: '叮咚' }, localMcodeRoot, AbortSignal.timeout(5000)),
    /全本地模式/,
  );
  await assert.rejects(
    dispatchMusic('media.music.generate', { kind: 'music', prompt: '雨夜' }, localMcodeRoot, AbortSignal.timeout(5000)),
    /全本地模式/,
  );
  assert.equal(net(), 0);

  const mcodeRoot = await temp(t);
  await saveProviderSettings(mcodeRoot, { revision: 0, routes: all('mcode'), music: { provider: 'mcode' } });
  await assert.rejects(
    dispatchMusic('media.music.generate', { kind: 'effect', prompt: '叮咚' }, mcodeRoot, AbortSignal.timeout(5000)),
    /MCODE.*音效/,
  );
  await assert.rejects(
    dispatchMusic('media.music.generate', { kind: 'music', prompt: '雨夜' }, mcodeRoot, AbortSignal.timeout(5000)),
    /MCODE/,
  );
  assert.equal(net(), 0);

  const officialRoot = await temp(t);
  await saveProviderSettings(officialRoot, {
    revision: 0,
    routes: all('mcode'),
    minimaxKey: SECRET,
    music: { provider: 'official' },
  });
  assert.deepEqual(
    await dispatchMusic('media.music.status', {}, officialRoot, AbortSignal.timeout(5000)),
    { music: 'music-2.6' },
  );
});

test('六项本地但音乐保存 mcode 时显式 MCODE 状态和生成入口可用，旧请求仍拒绝', async (t) => {
  const root = await temp(t);
  const net = noFetch(t);
  const previous = { HOME: process.env.HOME, PATH: process.env.PATH };
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.HOME = root;
  process.env.PATH = path.join(root, 'empty');
  const bin = path.join(root, '.minimax-code', 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, 'mcode'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await saveProviderSettings(root, {
    revision: 0,
    routes: all('local'),
    local: { text: { url: 'http://127.0.0.1:1', model: 'qwen' } },
    music: { provider: 'mcode' },
  });
  assert.deepEqual(
    await dispatchMusic('media.music.status', { provider: 'mcode' }, root, AbortSignal.timeout(5000)),
    { music: 'mcode-music' },
  );
  await assert.rejects(
    dispatchMusic('media.music.generate', { provider: 'mcode', kind: 'effect', prompt: '叮咚' }, root, AbortSignal.timeout(5000)),
    /只支持生成音乐/,
  );
  await assert.rejects(
    dispatchMusic('media.music.generate', { provider: 'mcode', kind: 'music', prompt: '短' }, root, AbortSignal.timeout(5000)),
    /音乐描述/,
  );
  for (const [method, params] of [
    ['media.music.status', {}],
    ['media.music.generate', { kind: 'effect', prompt: '叮咚' }],
    ['media.music.generate', { kind: 'music', prompt: '雨夜' }],
  ] as const) {
    await assert.rejects(
      dispatchMusic(method, params, root, AbortSignal.timeout(5000)),
      /全本地模式/,
    );
  }
  assert.equal(net(), 0);
});

test('六项本地但音乐保存 official 时无 provider 请求仍走官方协议', async (t) => {
  const root = await temp(t);
  await saveProviderSettings(root, {
    revision: 0,
    routes: all('local'),
    local: { text: { url: 'http://127.0.0.1:1', model: 'qwen' } },
    minimaxKey: SECRET,
    music: { provider: 'official' },
  });
  assert.deepEqual(
    await dispatchMusic('media.music.status', {}, root, AbortSignal.timeout(5000)),
    { music: 'music-2.6' },
  );
  const mp3 = execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3:sample_rate=48000', '-f', 'mp3', 'pipe:1',
  ], { timeout: 30_000 });
  const calls: { url: string; model: unknown; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model?: unknown };
    calls.push({ url, model: body.model, auth: new Headers(init?.headers).get('authorization') });
    return Response.json({ base_resp: { status_code: 0 }, data: { audio: mp3.toString('hex'), status: 2 } });
  });
  const asset = await dispatchMusic(
    'media.music.generate', { kind: 'effect', prompt: '叮咚' }, root, AbortSignal.timeout(15_000),
  );
  assert.ok('model' in asset);
  assert.equal(asset.model, 'music-2.6');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://api.minimaxi.com/v1/music_generation');
  assert.equal(calls[0]?.model, 'music-2.6');
  assert.equal(calls[0]?.auth, 'Bearer ' + SECRET);
  assert.ok(!JSON.stringify(asset).includes(SECRET));
});
