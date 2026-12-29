import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  filmChat, generateImage, generateMusic, generateVoice, getModelStatus, suggestEdit,
} from './ai-provider.js';
import { getClipTarget, getFilmTargets } from './ai-provider.js';
import { dispatchMusic } from './music.js';
import { isM4ActionTarget } from './model-review.js';
import { readProviderSettings, saveProviderSettings } from './provider-settings.js';

const SECRET = 'sk-choices-test-secret-123456';
const ENV_SENTINEL = 'sk-env-sentinel-never-used-654321';
const ENV_CN_SENTINEL = 'sk-env-cn-sentinel-never-used-654320';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]);
const all = (source: 'mcode' | 'minimax' | 'local') => ({
  director: source, code: source, agent: source, reason: source, image: source, tts: source,
}) as const;
const ENV_KEYS = ['HOME', 'PATH', 'MINIMAX_CN_API_KEY', 'MINIMAX_API_KEY', 'MINIMAX_BASE_URL'] as const;

function setMiniMaxEnv(values: { cn?: string; api?: string; base?: string }) {
  if (values.cn === undefined) delete process.env.MINIMAX_CN_API_KEY; else process.env.MINIMAX_CN_API_KEY = values.cn;
  if (values.api === undefined) delete process.env.MINIMAX_API_KEY; else process.env.MINIMAX_API_KEY = values.api;
  if (values.base === undefined) delete process.env.MINIMAX_BASE_URL; else process.env.MINIMAX_BASE_URL = values.base;
}

const missingKeyError = (err: unknown) => {
  const text = String(err);
  return /设置|MiniMax API Key/.test(text) && /模型设置/.test(text)
    && !text.includes(SECRET) && !text.includes(ENV_SENTINEL) && !text.includes(ENV_CN_SENTINEL);
};

async function temp(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'vmaker-choices-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of ENV_KEYS) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const empty = path.join(root, 'empty-bin');
  await mkdir(empty, { recursive: true });
  process.env.HOME = root;
  process.env.PATH = empty;
  setMiniMaxEnv({});
  return root;
}

async function writeV5(root: string, extra: Record<string, unknown> = {}) {
  const file = path.join(root, 'music-settings.json');
  const doc = {
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: SECRET,
    ...extra,
  };
  await writeFile(file, JSON.stringify(doc) + '\n', { mode: 0o600 });
  return file;
}

test('v5 设置是唯一配置源：只读加载且非法 choices 不回退不联网', async (t) => {
  const root = await temp(t);
  const file = await writeV5(root, {
    routes: all('minimax'),
    choices: { director: 'MiniMax-M3.1-Flash', image: 'MiniMax-H3-Image-Highspeed' },
  });
  const before = await readFile(file, 'utf8');
  let net = 0;
  t.mock.method(globalThis, 'fetch', async () => { net += 1; throw new Error('不应联网'); });
  assert.deepEqual(await getModelStatus(root), {
    image: 'MiniMax-H3-Image-Highspeed', tts: 'speech-2.8-hd', reason: 'MiniMax-M3.1-Flash',
  });
  const targets = await getFilmTargets(root);
  assert.equal(targets.director.modelId, 'MiniMax-M3.1-Flash');
  assert.equal(targets.director.root, 'https://api.minimaxi.com');
  assert.equal(targets.director.apiKey, SECRET);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal(net, 0);

  const badRoot = path.join(root, 'invalid');
  await mkdir(badRoot, { recursive: true });
  const badFile = await writeV5(badRoot, { routes: all('minimax'), choices: { image: 'image-01' } });
  const badBefore = await readFile(badFile, 'utf8');
  assert.deepEqual(await getModelStatus(badRoot), { image: '', tts: '', reason: '' });
  await assert.rejects(generateImage('一只猫', AbortSignal.timeout(5000), undefined, undefined, badRoot), /损坏/);
  await assert.rejects(getFilmTargets(badRoot), /损坏/);
  assert.equal(await readFile(badFile, 'utf8'), badBefore);
  assert.equal(net, 0);
});

test('v5 key 下 choices 驱动模型状态、成片目标与媒体请求', async (t) => {
  const root = await temp(t);
  const saved = await saveProviderSettings(root, {
    revision: 0,
    routes: all('minimax'),
    minimaxKey: SECRET,
    choices: {
      director: 'MiniMax-M3.1-Flash', code: 'MiniMax-M4', agent: 'MiniMax-M4', reason: 'MiniMax-M4',
      image: 'MiniMax-H3-Image-Highspeed', tts: 'speech-2.8-turbo',
    },
  });
  assert.equal(saved.revision, 1);
  assert.equal(saved.minimaxHasKey, true);
  assert.equal(saved.minimaxKeySource, 'stored');
  assert.equal(saved.choices?.image, 'MiniMax-H3-Image-Highspeed');
  assert.equal('boundModels' in saved, false);
  const stored = JSON.parse(await readFile(path.join(root, 'music-settings.json'), 'utf8'));
  assert.deepEqual({
    revision: stored.revision, provider: stored.provider, profiles: stored.profiles, minimaxKey: stored.minimaxKey,
  }, { revision: 1, provider: 'mcode', profiles: {}, minimaxKey: SECRET });
  assert.equal('boundModels' in (await readProviderSettings(root)), false);
  assert.deepEqual(await getModelStatus(root), {
    image: 'MiniMax-H3-Image-Highspeed', tts: 'speech-2.8-turbo', reason: 'MiniMax-M4',
  });
  const targets = await getFilmTargets(root);
  assert.deepEqual(
    [targets.director.modelId, targets.code.modelId, targets.agent.modelId, targets.tts.modelId],
    ['MiniMax-M3.1-Flash', 'MiniMax-M4', 'MiniMax-M4', 'speech-2.8-turbo'],
  );
  assert.equal(targets.director.actualModel, 'MiniMax-M3.1-Flash');
  assert.equal(targets.director.root, 'https://api.minimaxi.com');
  assert.equal(isM4ActionTarget(targets.director), false);
  const calls: { url: string; model: string; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
    calls.push({ url, model: body.model, auth: new Headers(init?.headers).get('authorization') });
    if (url.includes('/images/')) return Response.json({ data: [{ b64_json: JPEG.toString('base64') }] });
    if (url.includes('/t2a_v2')) return Response.json({ data: { audio: MP3.toString('hex') } });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ note: '好', patch: {} }) } }] });
  });
  const image = await generateImage('一只猫', AbortSignal.timeout(5000), undefined, undefined, root);
  assert.equal(image.model, 'MiniMax-H3-Image-Highspeed');
  const voice = await generateVoice('你好', 'male-qn-qingse', 1, AbortSignal.timeout(5000), undefined, undefined, root);
  assert.equal(voice.model, 'speech-2.8-turbo');
  const suggestion = await suggestEdit({ title: '题', caption: '文', instruction: '改', style: 'paper' }, AbortSignal.timeout(5000), undefined, root);
  assert.equal(suggestion.note, '好');
  assert.deepEqual(calls.map(c => [c.url, c.model, c.auth]), [
    ['https://api.minimaxi.com/v1/images/generations', 'MiniMax-H3-Image-Highspeed', 'Bearer ' + SECRET],
    ['https://api.minimaxi.com/v1/t2a_v2', 'speech-2.8-turbo', 'Bearer ' + SECRET],
    ['https://api.minimaxi.com/v1/chat/completions', 'MiniMax-M4', 'Bearer ' + SECRET],
  ]);
  for (const result of [image, voice, suggestion]) {
    assert.ok(!JSON.stringify(result).includes(SECRET));
  }
});

test('环境变量密钥优先于存储密钥，忽略 MINIMAX_BASE_URL 且不改写原配置', async (t) => {
  const root = await temp(t);
  const file = await writeV5(root, { routes: all('minimax') });
  const before = await readFile(file, 'utf8');
  setMiniMaxEnv({ cn: ENV_CN_SENTINEL, api: ENV_SENTINEL, base: 'https://api.evil.example.com/v1' });
  const settings = await readProviderSettings(root);
  assert.equal(settings.minimaxHasKey, true);
  assert.equal(settings.minimaxKeySource, 'environment');
  assert.equal('minimaxKey' in settings, false);
  const targets = await getFilmTargets(root);
  assert.equal(targets.director.root, 'https://api.minimaxi.com');
  assert.equal(targets.director.apiKey, ENV_CN_SENTINEL);
  assert.deepEqual(await getModelStatus(root), {
    image: 'MiniMax-H3-Image', tts: 'speech-2.8-hd', reason: 'MiniMax-M3.1-Flash',
  });
  const calls: { url: string; model: string; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
    calls.push({ url, model: body.model, auth: new Headers(init?.headers).get('authorization') });
    if (url.includes('/images/')) return Response.json({ data: [{ b64_json: JPEG.toString('base64') }] });
    if (url.includes('/t2a_v2')) return Response.json({ data: { audio: MP3.toString('hex') } });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ note: '环境密钥', patch: {} }) } }] });
  });
  const image = await generateImage('一只猫', AbortSignal.timeout(5000), undefined, undefined, root);
  const voice = await generateVoice('你好', 'male-qn-qingse', 1, AbortSignal.timeout(5000), undefined, undefined, root);
  const suggestion = await suggestEdit({ title: '题', caption: '文', instruction: '改', style: 'paper' }, AbortSignal.timeout(5000), undefined, root);
  assert.equal(image.model, 'MiniMax-H3-Image');
  assert.equal(voice.model, 'speech-2.8-hd');
  assert.equal(suggestion.note, '环境密钥');
  assert.deepEqual(calls.map(c => [c.url, c.model, c.auth]), [
    ['https://api.minimaxi.com/v1/images/generations', 'MiniMax-H3-Image', 'Bearer ' + ENV_CN_SENTINEL],
    ['https://api.minimaxi.com/v1/t2a_v2', 'speech-2.8-hd', 'Bearer ' + ENV_CN_SENTINEL],
    ['https://api.minimaxi.com/v1/chat/completions', 'MiniMax-M3.1-Flash', 'Bearer ' + ENV_CN_SENTINEL],
  ]);
  const visible = JSON.stringify([image, voice, suggestion, settings, await getModelStatus(root)]);
  assert.ok(!visible.includes(SECRET));
  assert.ok(!visible.includes(ENV_SENTINEL));
  assert.ok(!visible.includes(ENV_CN_SENTINEL));

  // CN 变量空白时落到通用变量，仍固定官方主机且仍忽略 MINIMAX_BASE_URL。
  setMiniMaxEnv({ cn: '   ', api: ENV_SENTINEL, base: 'http://api.evil.example.com:8080/v1' });
  calls.length = 0;
  const fallback = await generateImage('一只猫', AbortSignal.timeout(5000), undefined, undefined, root);
  assert.equal(fallback.model, 'MiniMax-H3-Image');
  assert.deepEqual(calls.map(c => [c.url, c.model, c.auth]), [
    ['https://api.minimaxi.com/v1/images/generations', 'MiniMax-H3-Image', 'Bearer ' + ENV_SENTINEL],
  ]);
  assert.equal((await readProviderSettings(root)).minimaxKeySource, 'environment');

  // 两种环境变量都为空白时才回退到已保存密钥。
  setMiniMaxEnv({ cn: '  ', api: '' });
  const storedSettings = await readProviderSettings(root);
  assert.equal(storedSettings.minimaxHasKey, true);
  assert.equal(storedSettings.minimaxKeySource, 'stored');
  const storedTargets = await getFilmTargets(root);
  assert.equal(storedTargets.director.root, 'https://api.minimaxi.com');
  assert.equal(storedTargets.director.apiKey, SECRET);
  assert.equal(await readFile(file, 'utf8'), before);
});

test('未保存 v5 密钥但环境变量提供密钥时官方能力可用且不改写原配置', async (t) => {
  const root = await temp(t);
  const file = await writeV5(root, { minimaxKey: undefined, routes: all('minimax') });
  const before = await readFile(file, 'utf8');
  setMiniMaxEnv({ api: ENV_SENTINEL, base: 'https://api.evil.example.com/v1' });
  const settings = await readProviderSettings(root);
  assert.equal(settings.minimaxHasKey, true);
  assert.equal(settings.minimaxKeySource, 'environment');
  assert.equal('minimaxKey' in settings, false);
  assert.deepEqual(await getModelStatus(root), {
    image: 'MiniMax-H3-Image', tts: 'speech-2.8-hd', reason: 'MiniMax-M3.1-Flash',
  });
  const calls: { url: string; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
    return Response.json({ data: [{ b64_json: JPEG.toString('base64') }] });
  });
  const image = await generateImage('一只猫', AbortSignal.timeout(5000), undefined, undefined, root);
  assert.equal(image.model, 'MiniMax-H3-Image');
  assert.deepEqual(calls, [
    { url: 'https://api.minimaxi.com/v1/images/generations', auth: 'Bearer ' + ENV_SENTINEL },
  ]);
  assert.ok(!JSON.stringify(image).includes(ENV_SENTINEL));

  setMiniMaxEnv({ cn: ENV_CN_SENTINEL });
  const cnTargets = await getFilmTargets(root);
  assert.equal(cnTargets.director.root, 'https://api.minimaxi.com');
  assert.equal(cnTargets.director.apiKey, ENV_CN_SENTINEL);
  assert.equal(await readFile(file, 'utf8'), before);
});

test('未保存 v5 密钥且环境变量空白时官方能力未授权并指引设置，不联网也不回退', async (t) => {
  const root = await temp(t);
  const file = await writeV5(root, { minimaxKey: undefined, routes: all('minimax') });
  const before = await readFile(file, 'utf8');
  setMiniMaxEnv({ cn: '   ', api: '' });
  const settings = await readProviderSettings(root);
  assert.equal(settings.minimaxHasKey, false);
  assert.equal(settings.minimaxKeySource, 'none');
  let net = 0;
  t.mock.method(globalThis, 'fetch', async () => { net += 1; throw new Error('不应联网'); });
  assert.deepEqual(await getModelStatus(root), { image: '', tts: '', reason: '' });
  await assert.rejects(generateImage('一只猫', AbortSignal.timeout(5000), undefined, undefined, root), missingKeyError);
  await assert.rejects(generateVoice('你好', 'male-qn-qingse', 1, AbortSignal.timeout(5000), undefined, undefined, root), missingKeyError);
  await assert.rejects(
    suggestEdit({ title: '题', caption: '文', instruction: '改', style: 'paper' }, AbortSignal.timeout(5000), undefined, root),
    missingKeyError,
  );
  await assert.rejects(getFilmTargets(root), missingKeyError);
  await assert.rejects(dispatchMusic('media.music.status', {}, root, AbortSignal.timeout(5000)), missingKeyError);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal(net, 0);
});

test('清除已保存 v5 密钥后立即未授权且不改写其它设置', async (t) => {
  const root = await temp(t);
  const saved = await saveProviderSettings(root, {
    revision: 0,
    routes: all('minimax'),
    minimaxKey: SECRET,
    choices: { image: 'MiniMax-H3-Image-Highspeed' },
  });
  assert.equal(saved.revision, 1);
  assert.equal(saved.minimaxHasKey, true);
  assert.equal(saved.minimaxKeySource, 'stored');
  setMiniMaxEnv({ cn: '  ', api: '' });
  const cleared = await saveProviderSettings(root, {
    revision: saved.revision,
    routes: all('minimax'),
    clearMinimaxKey: true,
  });
  assert.equal(cleared.revision, 2);
  assert.equal(cleared.minimaxHasKey, false);
  assert.equal(cleared.minimaxKeySource, 'none');
  assert.equal(cleared.choices?.image, 'MiniMax-H3-Image-Highspeed');
  assert.equal('boundModels' in cleared, false);
  const file = path.join(root, 'music-settings.json');
  const raw = await readFile(file, 'utf8');
  assert.ok(!raw.includes(SECRET));
  assert.equal(JSON.parse(raw).choices.image, 'MiniMax-H3-Image-Highspeed');
  let net = 0;
  t.mock.method(globalThis, 'fetch', async () => { net += 1; throw new Error('不应联网'); });
  assert.deepEqual(await getModelStatus(root), { image: '', tts: '', reason: '' });
  await assert.rejects(generateImage('一只猫', AbortSignal.timeout(5000), undefined, undefined, root), missingKeyError);
  await assert.rejects(generateVoice('你好', 'male-qn-qingse', 1, AbortSignal.timeout(5000), undefined, undefined, root), missingKeyError);
  await assert.rejects(
    suggestEdit({ title: '题', caption: '文', instruction: '改', style: 'paper' }, AbortSignal.timeout(5000), undefined, root),
    missingKeyError,
  );
  await assert.rejects(getFilmTargets(root), missingKeyError);
  await assert.rejects(dispatchMusic('media.music.status', {}, root, AbortSignal.timeout(5000)), missingKeyError);
  assert.equal(await readFile(file, 'utf8'), raw);
  assert.equal(net, 0);
});

test('显式 choices 走受限清单，换型号后沿用 v5 授权与固定官方端点', async (t) => {
  const root = await temp(t);
  const file = await writeV5(root, { routes: all('minimax') });
  const before = await readFile(file, 'utf8');
  await assert.rejects(saveProviderSettings(root, {
    revision: 1,
    routes: all('minimax'),
    choices: { image: 'image-01' },
  }), /所选模型/);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.deepEqual(await getModelStatus(root), {
    image: 'MiniMax-H3-Image', tts: 'speech-2.8-hd', reason: 'MiniMax-M3.1-Flash',
  });
  const targets = await getFilmTargets(root);
  assert.deepEqual(
    [targets.director.modelId, targets.code.modelId, targets.agent.modelId, targets.tts.modelId],
    ['MiniMax-M4', 'MiniMax-M4', 'MiniMax-M3.1-Flash', 'speech-2.8-hd'],
  );
  assert.equal(targets.director.root, 'https://api.minimaxi.com');
  assert.equal(targets.director.apiKey, SECRET);
  assert.equal(isM4ActionTarget(targets.director), true);
  assert.equal(isM4ActionTarget(targets.agent), false);
  const calls: { url: string; model: string; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
    calls.push({ url, model: body.model, auth: new Headers(init?.headers).get('authorization') });
    if (url.includes('/images/')) return Response.json({ data: [{ b64_json: JPEG.toString('base64') }] });
    if (url.includes('/t2a_v2')) return Response.json({ data: { audio: MP3.toString('hex') } });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ note: '默认', patch: {} }) } }] });
  });
  const image = await generateImage('一只猫', AbortSignal.timeout(5000), undefined, undefined, root);
  assert.equal(image.model, 'MiniMax-H3-Image');
  const voice = await generateVoice('你好', 'male-qn-qingse', 1, AbortSignal.timeout(5000), undefined, undefined, root);
  assert.equal(voice.model, 'speech-2.8-hd');
  const suggestion = await suggestEdit({ title: '题', caption: '文', instruction: '改', style: 'paper' }, AbortSignal.timeout(5000), undefined, root);
  assert.equal(suggestion.note, '默认');
  assert.deepEqual(calls.map(c => [c.url, c.model, c.auth]), [
    ['https://api.minimaxi.com/v1/images/generations', 'MiniMax-H3-Image', 'Bearer ' + SECRET],
    ['https://api.minimaxi.com/v1/t2a_v2', 'speech-2.8-hd', 'Bearer ' + SECRET],
    ['https://api.minimaxi.com/v1/chat/completions', 'MiniMax-M3.1-Flash', 'Bearer ' + SECRET],
  ]);
  const saved = await saveProviderSettings(root, {
    revision: 1,
    routes: all('minimax'),
    choices: { image: 'MiniMax-H3-Image-Highspeed', tts: 'speech-2.8-turbo', reason: 'MiniMax-M4' },
  });
  assert.equal(saved.revision, 2);
  calls.length = 0;
  const chosenImage = await generateImage('一只猫', AbortSignal.timeout(5000), undefined, undefined, root);
  assert.equal(chosenImage.model, 'MiniMax-H3-Image-Highspeed');
  const chosenVoice = await generateVoice('你好', 'male-qn-qingse', 1, AbortSignal.timeout(5000), undefined, undefined, root);
  assert.equal(chosenVoice.model, 'speech-2.8-turbo');
  const chosenSuggestion = await suggestEdit({ title: '题', caption: '文', instruction: '改', style: 'paper' }, AbortSignal.timeout(5000), undefined, root);
  assert.equal(chosenSuggestion.note, '默认');
  assert.deepEqual(calls.map(c => [c.url, c.model, c.auth]), [
    ['https://api.minimaxi.com/v1/images/generations', 'MiniMax-H3-Image-Highspeed', 'Bearer ' + SECRET],
    ['https://api.minimaxi.com/v1/t2a_v2', 'speech-2.8-turbo', 'Bearer ' + SECRET],
    ['https://api.minimaxi.com/v1/chat/completions', 'MiniMax-M4', 'Bearer ' + SECRET],
  ]);
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(stored.minimaxKey, SECRET);
  assert.equal(stored.revision, 2);
  assert.deepEqual(stored.choices, { image: 'MiniMax-H3-Image-Highspeed', tts: 'speech-2.8-turbo', reason: 'MiniMax-M4' });
});

test('MCODE choices 映射为宿主正式模型且媒体角色不传型号', async (t) => {
  const root = await temp(t);
  const file = await writeV5(root, {
    minimaxKey: undefined,
    routes: all('mcode'),
    choices: { director: 'MiniMax-M3.1-Flash', code: 'MiniMax-M3.1-Flash', agent: 'MiniMax-M4', reason: 'MiniMax-M4' },
  });
  const before = await readFile(file, 'utf8');
  let net = 0;
  t.mock.method(globalThis, 'fetch', async () => { net += 1; throw new Error('不应联网'); });
  const targets = await getFilmTargets(root);
  assert.deepEqual(
    [targets.director.modelId, targets.director.actualModel, targets.code.modelId, targets.agent.modelId, targets.agent.actualModel, targets.tts.modelId],
    ['mcode-MiniMax-M3.1-Flash', 'minimax/MiniMax-M3.1-Flash', 'mcode-MiniMax-M3.1-Flash', 'mcode-MiniMax-M4', 'minimax/MiniMax-M4', 'mcode-speech'],
  );
  assert.equal(isM4ActionTarget(targets.director), false);
  assert.equal(isM4ActionTarget(targets.code), false);
  assert.deepEqual(await getModelStatus(root), {
    image: 'mcode-image', tts: 'mcode-speech', reason: 'minimax/MiniMax-M4',
  });
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal(net, 0);
});

test('本地 choices 按角色覆盖型号但不改写本地服务默认型号', async (t) => {
  const root = await temp(t);
  const localUrl = 'http://127.0.0.1:9';
  const saved = await saveProviderSettings(root, {
    revision: 0,
    routes: all('local'),
    local: {
      text: { url: localUrl, model: 'base-text' },
      image: { url: localUrl, model: 'base-image' },
      tts: { url: localUrl, model: 'base-tts', voice: '默认音色' },
    },
    choices: {
      director: 'story-model', code: 'code-model', agent: 'agent-model', reason: 'reason-model',
      image: 'image-model', tts: 'voice-model',
    },
  });
  assert.equal(saved.local.text?.model, 'base-text');
  assert.equal(saved.choices?.director, 'story-model');
  const targets = await getFilmTargets(root);
  assert.deepEqual(
    [targets.director.modelId, targets.code.modelId, targets.agent.modelId, targets.tts.modelId],
    ['local-story-model', 'local-code-model', 'local-agent-model', 'local-voice-model'],
  );
  assert.deepEqual(await getModelStatus(root), {
    image: 'image-model', tts: 'voice-model', reason: 'reason-model',
  });
  const calls: { model: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
    calls.push({ model: body.model });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ note: '本地', patch: {} }) } }] });
  });
  const target = await getClipTarget(root, 'director');
  const raw = await filmChat(target, AbortSignal.timeout(5000), () => {}, '系统', { brief: 'x' });
  assert.equal(JSON.parse(raw).note, '本地');
  assert.equal(calls[0]?.model, 'story-model');
  const settings = await readProviderSettings(root);
  assert.equal(settings.local.text?.model, 'base-text');
});

test('无 choices 时保持 v5 默认型号；移除 choices 后恢复默认', async (t) => {
  const root = await temp(t);
  const first = await saveProviderSettings(root, {
    revision: 0, routes: all('minimax'), minimaxKey: SECRET,
    choices: { director: 'MiniMax-M3.1-Flash', tts: 'speech-2.8-turbo' },
  });
  const targets = await getFilmTargets(root);
  assert.equal(targets.director.modelId, 'MiniMax-M3.1-Flash');
  assert.equal(targets.code.modelId, 'MiniMax-M4');
  const second = await saveProviderSettings(root, {
    revision: first.revision, routes: all('minimax'), choices: {},
  });
  assert.equal(second.choices, undefined);
  const restored = await getFilmTargets(root);
  assert.equal(restored.director.modelId, 'MiniMax-M4');
  assert.equal(restored.tts.modelId, 'speech-2.8-hd');
  assert.equal(restored.director.root, 'https://api.minimaxi.com');
  assert.equal(restored.director.apiKey, SECRET);
});

test('v5 官方音乐状态与实际生成一致使用 music-2.6', async (t) => {
  const root = await temp(t);
  await writeV5(root, { provider: 'official', routes: all('minimax') });
  assert.deepEqual(
    await dispatchMusic('media.music.status', {}, root, AbortSignal.timeout(5000)),
    { music: 'music-2.6' },
  );
  const calls: { url: string; model: unknown; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model?: unknown };
    calls.push({ url, model: body.model, auth: new Headers(init?.headers).get('authorization') });
    return Response.json({
      model: 'music-2.6', base_resp: { status_code: 0 },
      data: { status: 2, audio: MP3.toString('hex') },
    });
  });
  const asset = await generateMusic('雨夜轻音乐', 'music', AbortSignal.timeout(5000), undefined, root);
  assert.equal(asset.model, 'music-2.6');
  assert.deepEqual(asset.bytes, MP3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://api.minimaxi.com/v1/music_generation');
  assert.equal(calls[0]?.model, 'music-2.6');
  assert.equal(calls[0]?.auth, 'Bearer ' + SECRET);
  assert.ok(!JSON.stringify({ model: asset.model, bytes: asset.bytes.toString('hex') }).includes(SECRET));
});
