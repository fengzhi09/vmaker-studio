import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { CHOICE_MODELS, type AiRoutes } from '@vmaker/shared';
import {
  loadProviders, readProviderSettings, saveProviderSettings,
  loadMusicSettings, readMusicSettings, saveMusicSettings,
} from './provider-settings.js';
import { choiceFor, loadRouteConfig, localRoleTarget, mcodeTextModel, v5Key } from './provider-targets.js';
import { ProjectStore } from './store.js';
import { createRoutes } from './routes.js';

const ENV_BASE = join(tmpdir(), 'provider', 'choiceStore');
mkdirSync(ENV_BASE, { recursive: true });
const ENV_ROOT = mkdtempSync(join(ENV_BASE, 'env-'));
process.env.HOME = ENV_ROOT;
process.env.PATH = join(ENV_ROOT, 'bin');
const MINIMAX_ENV_KEYS = ['MINIMAX_CN_API_KEY', 'MINIMAX_API_KEY'] as const;
for (const key of MINIMAX_ENV_KEYS) delete process.env[key];
after(() => rmSync(ENV_ROOT, { recursive: true, force: true }));

function setMinimaxEnv(
  t: TestContext,
  values: Partial<Record<(typeof MINIMAX_ENV_KEYS)[number], string | undefined>>,
) {
  for (const key of MINIMAX_ENV_KEYS) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const key of MINIMAX_ENV_KEYS) delete process.env[key];
  });
}

const ALL_MINIMAX: AiRoutes = {
  director: 'minimax', code: 'minimax', agent: 'minimax',
  reason: 'minimax', image: 'minimax', tts: 'minimax',
};

async function temp(t: TestContext) {
  const base = ENV_BASE;
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('默认无设置：六角色 minimax、音乐 mcode，只读不写文件不联网', async t => {
  const root = await temp(t);
  const fetchSpy = t.mock.method(globalThis, 'fetch', () => assert.fail('不应访问网络'));
  const settings = await readProviderSettings(root);
  assert.equal(settings.revision, 0);
  assert.deepEqual(settings.routes, ALL_MINIMAX);
  assert.deepEqual(settings.local, {});
  assert.equal(settings.minimaxHasKey, false);
  assert.equal(settings.minimaxKeySource, 'none');
  assert.equal(settings.mcodeInstalled, false);
  assert.deepEqual(settings.music, { revision: 0, provider: 'mcode', profiles: {} });
  assert.equal(fetchSpy.mock.callCount(), 0);
  await assert.rejects(lstat(join(root, 'music-settings.json')), /ENOENT/);
  const loaded = await loadProviders(root);
  assert.deepEqual(loaded, {
    revision: 0, routes: ALL_MINIMAX, local: {},
    music: { revision: 0, provider: 'mcode', profiles: {} },
  });
  assert.equal('minimaxKey' in loaded, false);
  const legacy = await loadRouteConfig();
  assert.deepEqual(legacy.routes, ALL_MINIMAX);
  assert.deepEqual(legacy.local, {});
  assert.equal('minimaxKey' in legacy, false);
  assert.deepEqual(await readMusicSettings(root), { revision: 0, provider: 'mcode', profiles: {} });
  assert.deepEqual(await loadMusicSettings(root), { revision: 0, provider: 'mcode', profiles: {} });
});

test('保存三种来源、本地档案、MiniMax 密钥和音乐，统一修订，响应不回显密钥且文件 0600', async t => {
  const root = await temp(t);
  const routes: AiRoutes = {
    director: 'mcode', code: 'local', agent: 'minimax', reason: 'mcode', image: 'local', tts: 'local',
  };
  const saved = await saveProviderSettings(root, {
    revision: 0,
    routes,
    local: {
      text: { url: 'http://127.0.0.1:11434/v1/', model: 'qwen2.5:7b', apiKey: ' local-secret ' },
      image: { url: 'https://gpu.local/proxy/images/', model: 'Qwen/Qwen-Image', apiKey: 'img-secret' },
      tts: { url: 'http://127.0.0.1:9880', model: 'tts-local', apiKey: 'tts-secret', voice: 'female-1' },
    },
    minimaxKey: ' mini-secret ',
    music: { provider: 'ace-step', url: 'http://127.0.0.1:7860/', model: 'ace-model', apiKey: 'music-secret' },
  });
  assert.equal(saved.revision, 1);
  assert.deepEqual(saved.routes, routes);
  assert.deepEqual(saved.local, {
    text: { url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', hasKey: true },
    image: { url: 'https://gpu.local/proxy/images', model: 'Qwen/Qwen-Image', hasKey: true },
    tts: { url: 'http://127.0.0.1:9880', model: 'tts-local', hasKey: true, voice: 'female-1' },
  });
  assert.equal(saved.minimaxHasKey, true);
  assert.deepEqual(saved.music, {
    revision: 1, provider: 'ace-step',
    profiles: { 'ace-step': { url: 'http://127.0.0.1:7860', model: 'ace-model', hasKey: true } },
  });
  const publicJson = JSON.stringify(saved);
  for (const secret of ['local-secret', 'img-secret', 'tts-secret', 'mini-secret', 'music-secret']) {
    assert.ok(!publicJson.includes(secret), secret);
  }
  const file = join(root, 'music-settings.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const raw = await readFile(file, 'utf8');
  for (const secret of ['local-secret', 'img-secret', 'tts-secret', 'mini-secret', 'music-secret']) {
    assert.match(raw, new RegExp(secret));
  }
  const loaded = await loadProviders(root);
  assert.equal(loaded.revision, 1);
  assert.deepEqual(loaded.routes, routes);
  assert.deepEqual(loaded.local, {
    text: { url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', apiKey: 'local-secret' },
    image: { url: 'https://gpu.local/proxy/images', model: 'Qwen/Qwen-Image', apiKey: 'img-secret' },
    tts: { url: 'http://127.0.0.1:9880', model: 'tts-local', apiKey: 'tts-secret', voice: 'female-1' },
  });
  assert.equal(loaded.minimaxKey, 'mini-secret');
  assert.deepEqual(loaded.music, {
    revision: 1, provider: 'ace-step',
    profiles: { 'ace-step': { url: 'http://127.0.0.1:7860', model: 'ace-model', apiKey: 'music-secret' } },
  });
  assert.deepEqual(await readMusicSettings(root), saved.music);
  assert.deepEqual(await loadMusicSettings(root), loaded.music);
  assert.deepEqual((await readProviderSettings(root)).local, saved.local);
});

test('本地档案沿用同地址密钥、换地址清除、支持清空密钥与音色，省略类型保留', async t => {
  const root = await temp(t);
  const base = { revision: 0, routes: ALL_MINIMAX, minimaxKey: 'mini-1' };
  await saveProviderSettings(root, {
    ...base,
    local: {
      text: { url: 'http://127.0.0.1:11434/v1', model: 'm1', apiKey: 'text-key' },
      tts: { url: 'http://127.0.0.1:9880', model: 'tts-1', apiKey: 'tts-key', voice: 'voice-a' },
    },
  });
  const changed = await saveProviderSettings(root, {
    revision: 1, routes: { ...ALL_MINIMAX, code: 'local', tts: 'local' },
    local: {
      text: { url: 'http://127.0.0.1:11434/v1/', model: 'm2' },
      tts: { url: 'http://127.0.0.1:9880', model: 'tts-2', clearKey: true, voice: '' },
    },
  });
  assert.equal(changed.revision, 2);
  assert.equal(changed.minimaxHasKey, true);
  assert.deepEqual(changed.local, {
    text: { url: 'http://127.0.0.1:11434/v1', model: 'm2', hasKey: true },
    tts: { url: 'http://127.0.0.1:9880', model: 'tts-2', hasKey: false },
  });
  assert.equal((await loadProviders(root)).local.text?.apiKey, 'text-key');
  assert.equal((await loadProviders(root)).local.tts?.apiKey, undefined);
  assert.equal((await loadProviders(root)).local.tts?.voice, undefined);
  const moved = await saveProviderSettings(root, {
    revision: 2, routes: ALL_MINIMAX,
    local: { text: { url: 'http://127.0.0.1:11435/v1', model: 'm2', apiKey: '  ' } },
  });
  assert.deepEqual(moved.local, {
    text: { url: 'http://127.0.0.1:11435/v1', model: 'm2', hasKey: false },
    tts: { url: 'http://127.0.0.1:9880', model: 'tts-2', hasKey: false },
  });
  assert.equal((await loadProviders(root)).minimaxKey, 'mini-1');
  await assert.rejects(saveProviderSettings(root, {
    revision: 3, routes: ALL_MINIMAX,
    local: { text: { url: 'http://127.0.0.1:11435/v1', model: 'm2', apiKey: 'new-key', clearKey: true } },
  }), /同时使用/);
  const cleared = await saveProviderSettings(root, {
    revision: 3, routes: ALL_MINIMAX, clearMinimaxKey: true,
  });
  assert.equal(cleared.minimaxHasKey, false);
  assert.equal('minimaxKey' in (await loadProviders(root)), false);
  await assert.rejects(saveProviderSettings(root, {
    revision: 4, routes: ALL_MINIMAX, minimaxKey: 'new', clearMinimaxKey: true,
  }), /同时使用/);
});

test('本地模式预设可保存未配置音乐，切换保留已有档案与密钥，旧接口仍要求音乐地址', async t => {
  const root = await temp(t);
  const localRoutes: AiRoutes = {
    director: 'local', code: 'local', agent: 'local', reason: 'local', image: 'local', tts: 'local',
  };
  const unconfigured = await saveProviderSettings(root, {
    revision: 0, routes: localRoutes, music: { provider: 'ace-step' },
  });
  assert.equal(unconfigured.revision, 1);
  assert.deepEqual(unconfigured.music, { revision: 1, provider: 'ace-step', profiles: {} });
  const compat = await saveProviderSettings(root, {
    revision: 1, routes: localRoutes, music: { provider: 'minimax-compatible' },
  });
  assert.deepEqual(compat.music, { revision: 2, provider: 'minimax-compatible', profiles: {} });
  const configured = await saveProviderSettings(root, {
    revision: 2, routes: localRoutes,
    music: { provider: 'minimax-compatible', url: 'http://127.0.0.1:9000/', apiKey: 'compat-key' },
  });
  assert.deepEqual(configured.music, {
    revision: 3, provider: 'minimax-compatible',
    profiles: { 'minimax-compatible': { url: 'http://127.0.0.1:9000', model: 'music-2.6', hasKey: true } },
  });
  const kept = await saveProviderSettings(root, {
    revision: 3, routes: ALL_MINIMAX, music: { provider: 'minimax-compatible' },
  });
  assert.equal(kept.music.profiles['minimax-compatible']?.url, 'http://127.0.0.1:9000');
  assert.equal((await loadProviders(root)).music.profiles['minimax-compatible']?.apiKey, 'compat-key');
  const preset = await saveProviderSettings(root, {
    revision: 4, routes: localRoutes, music: { provider: 'mcode' },
  });
  assert.equal(preset.music.provider, 'mcode');
  assert.equal(preset.music.profiles['minimax-compatible']?.hasKey, true);
  await assert.rejects(saveMusicSettings(root, {
    revision: preset.revision, provider: 'ace-step',
  }), /服务地址/);
  await assert.rejects(saveProviderSettings(root, {
    revision: preset.revision, routes: ALL_MINIMAX,
    music: { provider: 'ace-step', apiKey: 'key-without-url' },
  }), /服务地址/);
});

test('严格校验路由、本地配置、密钥和音乐字段，失败不落盘', async t => {
  const root = await temp(t);
  const goodLocal = { url: 'http://127.0.0.1:11434', model: 'qwen2.5:7b' };
  const cases: unknown[] = [
    { revision: 0 },
    { revision: 0, routes: { director: 'minimax' } },
    { revision: 0, routes: { ...ALL_MINIMAX, tts: 'cloud' } },
    { revision: 0, routes: { ...ALL_MINIMAX, video: 'mcode' } },
    { revision: 0, routes: ALL_MINIMAX, extra: true },
    { revision: -1, routes: ALL_MINIMAX },
    { revision: 0, routes: ALL_MINIMAX, local: { video: goodLocal } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { ...goodLocal, extra: 1 } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'ftp://127.0.0.1', model: 'm' } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'http://user:pass@127.0.0.1', model: 'm' } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'http://127.0.0.1:1/?a=1', model: 'm' } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'http://127.0.0.1:1/#x', model: 'm' } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'http://127.0.0.1:1/a b', model: 'm' } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'not a url', model: 'm' } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'http://127.0.0.1:1', model: '' } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'http://127.0.0.1:1', model: 'bad model' } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'http://127.0.0.1:1', model: 'sk-secret-model' } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'http://127.0.0.1:1', model: 'x'.repeat(101) } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'http://127.0.0.1:1', model: 'm', voice: 'v1' } } },
    { revision: 0, routes: ALL_MINIMAX, local: { tts: { url: 'http://127.0.0.1:1', model: 'm', voice: '-bad' } } },
    { revision: 0, routes: ALL_MINIMAX, local: { text: { url: 'http://127.0.0.1:1', model: 'm', apiKey: 'a\nb' } } },
    { revision: 0, routes: ALL_MINIMAX, minimaxKey: 'bad\nkey' },
    { revision: 0, routes: ALL_MINIMAX, music: { provider: 'bogus' } },
    { revision: 0, routes: ALL_MINIMAX, music: { provider: 'mcode', extra: true } },
    { revision: 0, routes: ALL_MINIMAX, music: { provider: 'mcode', revision: 0 } },
    { revision: 0, routes: ALL_MINIMAX, music: { provider: 'ace-step', url: 'ftp://127.0.0.1' } },
    { revision: 0, routes: ALL_MINIMAX, music: { provider: 'minimax-compatible', url: 'http://127.0.0.1:9', model: 'sk-secret' } },
    { revision: 0, routes: ALL_MINIMAX, music: { provider: 'minimax-compatible', url: 'http://127.0.0.1:9', model: 'bad model' } },
  ];
  for (const input of cases) {
    await assert.rejects(saveProviderSettings(root, input));
  }
  await assert.rejects(lstat(join(root, 'music-settings.json')), /ENOENT/);
  await saveProviderSettings(root, { revision: 0, routes: ALL_MINIMAX });
  const before = await readFile(join(root, 'music-settings.json'), 'utf8');
  await assert.rejects(saveProviderSettings(root, {
    revision: 1, routes: ALL_MINIMAX, local: { text: { url: 'http://127.0.0.1:1', model: 'm', apiKey: 'leak-secret', clearKey: true } },
  }), /同时使用/);
  await assert.rejects(saveProviderSettings(root, {
    revision: 1, routes: ALL_MINIMAX, local: { text: { url: 'http://127.0.0.1:1', model: 'm' } },
    music: { provider: 'bogus' },
  }));
  assert.equal(await readFile(join(root, 'music-settings.json'), 'utf8'), before);
  await assert.rejects(saveProviderSettings(root, { revision: 0, routes: ALL_MINIMAX }), /刷新/);
});

test('损坏或非法存储文件拒绝读取与保存且不覆盖', async t => {
  const root = await temp(t);
  const file = join(root, 'music-settings.json');
  const docs: string[] = ['{not json'];
  const badDocs: unknown[] = [
    { revision: 0, provider: 'mcode', profiles: {}, secret: 1 },
    { revision: 0, provider: 'mcode', profiles: {}, routes: { director: 'minimax' } },
    { revision: 0, provider: 'mcode', profiles: {}, routes: { ...ALL_MINIMAX, tts: 'x' } },
    { revision: 0, provider: 'mcode', profiles: {}, local: { text: { url: 'http://127.0.0.1:1/', model: 'm' } } },
    { revision: 0, provider: 'mcode', profiles: {}, local: { text: { url: 'http://127.0.0.1:1', model: 'sk-bad' } } },
    { revision: 0, provider: 'mcode', profiles: {}, local: { image: { url: 'http://127.0.0.1:1', model: 'm', voice: 'v' } } },
    { revision: 0, provider: 'mcode', profiles: {}, minimaxKey: ' key ' },
    { revision: 0, provider: 'mcode', profiles: { 'ace-step': { url: 'http://127.0.0.1:1/', model: '' } } },
    { revision: 0, provider: 'mcode', profiles: {}, routes: ALL_MINIMAX, choices: { director: 'minimax/MiniMax-M4' } },
    { revision: 0, provider: 'mcode', profiles: {}, routes: { ...ALL_MINIMAX, image: 'mcode' }, choices: { image: 'MiniMax-H3-Image' } },
    { revision: 0, provider: 'mcode', profiles: {}, routes: ALL_MINIMAX, choices: { video: 'MiniMax-M4' } },
    { revision: 0, provider: 'mcode', profiles: {}, routes: ALL_MINIMAX, choices: { director: '' } },
    { revision: 0, provider: 'mcode', profiles: {}, routes: { ...ALL_MINIMAX, code: 'local' }, choices: { code: 'sk-secret-model' } },
  ];
  for (const doc of badDocs) docs.push(JSON.stringify(doc));
  for (const content of docs) {
    await writeFile(file, content);
    await assert.rejects(readProviderSettings(root), /损坏/);
    await assert.rejects(loadProviders(root), /损坏/);
    await assert.rejects(readMusicSettings(root), /损坏/);
    await assert.rejects(saveProviderSettings(root, { revision: 0, routes: ALL_MINIMAX }), /损坏/);
    await assert.rejects(saveMusicSettings(root, { revision: 0, provider: 'mcode' }), /损坏/);
    assert.equal(await readFile(file, 'utf8'), content);
  }
});

test('与旧音乐接口共用文件和修订号，旧响应保持原形并保留扩展字段', async t => {
  const root = await temp(t);
  await saveProviderSettings(root, {
    revision: 0,
    routes: { ...ALL_MINIMAX, director: 'mcode', code: 'local' },
    local: { text: { url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', apiKey: 'text-key' } },
    minimaxKey: 'mini-key',
    music: { provider: 'ace-step', url: 'http://127.0.0.1:7860', model: 'ace-model', apiKey: 'ace-key' },
  });
  const musicSaved = await saveMusicSettings(root, { revision: 1, provider: 'official' });
  assert.deepEqual(musicSaved, {
    revision: 2, provider: 'official',
    profiles: { 'ace-step': { url: 'http://127.0.0.1:7860', model: 'ace-model', hasKey: true } },
  });
  assert.equal('routes' in musicSaved, false);
  assert.equal('local' in musicSaved, false);
  assert.equal('minimaxHasKey' in musicSaved, false);
  const loaded = await loadProviders(root);
  assert.equal(loaded.revision, 2);
  assert.deepEqual(loaded.routes, { ...ALL_MINIMAX, director: 'mcode', code: 'local' });
  assert.equal(loaded.local.text?.apiKey, 'text-key');
  assert.equal(loaded.minimaxKey, 'mini-key');
  assert.equal(loaded.music.revision, 2);
  assert.equal(loaded.music.provider, 'official');
  const providerSaved = await saveProviderSettings(root, {
    revision: 2, routes: { ...ALL_MINIMAX, director: 'mcode' },
    music: { provider: 'ace-step', url: 'http://127.0.0.1:7860', model: 'ace-v2' },
  });
  assert.deepEqual(providerSaved.music, {
    revision: 3, provider: 'ace-step',
    profiles: { 'ace-step': { url: 'http://127.0.0.1:7860', model: 'ace-v2', hasKey: true } },
  });
  assert.equal((await loadProviders(root)).minimaxKey, 'mini-key');
  assert.equal((await loadProviders(root)).local.text?.model, 'qwen2.5:7b');
});

test('并发保存和旧音乐保存共用队列与修订号，仅一次成功', async t => {
  const root = await temp(t);
  const results = await Promise.allSettled([
    saveProviderSettings(root, { revision: 0, routes: ALL_MINIMAX }),
    saveMusicSettings(root, { revision: 0, provider: 'official' }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const failed = results.find(result => result.status === 'rejected');
  assert.ok(failed && failed.status === 'rejected' && /刷新/.test(String(failed.reason)));
  const settings = await readProviderSettings(root);
  assert.equal(settings.revision, 1);
  assert.equal(settings.music.revision, 1);
});

test('WS 注册 provider.settings.get/save，仅返回布尔密钥状态且不访问网络', async t => {
  const root = await temp(t);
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
    const payload = JSON.parse(data.toString());
    assert.equal(payload.id, id);
    return payload;
  }
  const fetchSpy = t.mock.method(globalThis, 'fetch', () => assert.fail('不应访问网络'));
  const initial = await invoke('provider.settings.get', {});
  assert.equal(initial.ok, true);
  assert.equal(initial.result.revision, 0);
  assert.deepEqual(initial.result.routes, ALL_MINIMAX);
  assert.deepEqual(initial.result.music, { revision: 0, provider: 'mcode', profiles: {} });
  const saved = await invoke('provider.settings.save', {
    revision: 0,
    routes: { ...ALL_MINIMAX, code: 'mcode', image: 'local' },
    local: { image: { url: 'http://127.0.0.1:7861', model: 'img-model', apiKey: 'hidden-image-key' } },
    minimaxKey: 'hidden-minimax-key',
    music: { provider: 'mcode' },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.result.revision, 1);
  assert.equal(saved.result.minimaxHasKey, true);
  assert.equal(saved.result.local.image.hasKey, true);
  assert.ok(!JSON.stringify(saved).includes('hidden-'));
  assert.equal(fetchSpy.mock.callCount(), 0);
  const bad = await invoke('provider.settings.save', {
    revision: 1, routes: ALL_MINIMAX,
    local: { text: { url: 'http://127.0.0.1:7861', model: 'm' } },
    minimaxKey: 'super-secret-value', clearMinimaxKey: true,
  });
  assert.equal(bad.ok, false);
  assert.ok(!JSON.stringify(bad).includes('super-secret-value'));
  const listed = await invoke('music.settings.get', {});
  assert.deepEqual(listed.result, { revision: 1, provider: 'mcode', profiles: {} });
});

test('choices 常量按渠道与角色给出推荐顺序，MCODE 媒体为空', () => {
  assert.deepEqual(CHOICE_MODELS.minimax.director, ['MiniMax-M4', 'MiniMax-M3.1-Flash']);
  assert.deepEqual(CHOICE_MODELS.minimax.code, ['MiniMax-M4', 'MiniMax-M3.1-Flash']);
  assert.deepEqual(CHOICE_MODELS.minimax.agent, ['MiniMax-M3.1-Flash', 'MiniMax-M4']);
  assert.deepEqual(CHOICE_MODELS.minimax.reason, ['MiniMax-M3.1-Flash', 'MiniMax-M4']);
  assert.deepEqual(CHOICE_MODELS.minimax.image, ['MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed']);
  assert.deepEqual(CHOICE_MODELS.minimax.tts, ['speech-2.8-hd', 'speech-2.8-turbo']);
  assert.deepEqual(CHOICE_MODELS.mcode, {
    director: ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
    code: ['MiniMax-M4', 'MiniMax-M3.1-Flash'],
    agent: ['MiniMax-M3.1-Flash', 'MiniMax-M4'],
    reason: ['MiniMax-M3.1-Flash', 'MiniMax-M4'],
    image: [],
    tts: [],
  });
});

test('choices 按角色保存与同源保留，切换来源清除原型号，显式传入整体替换', async t => {
  const root = await temp(t);
  const routes: AiRoutes = {
    director: 'minimax', code: 'mcode', agent: 'mcode',
    reason: 'minimax', image: 'minimax', tts: 'minimax',
  };
  const choices = {
    director: 'MiniMax-M4', code: 'MiniMax-M3.1-Flash', agent: 'MiniMax-M4',
    reason: 'MiniMax-M4', image: 'MiniMax-H3-Image-Highspeed', tts: 'speech-2.8-turbo',
  };
  const saved = await saveProviderSettings(root, { revision: 0, routes, choices });
  assert.equal(saved.revision, 1);
  assert.deepEqual(saved.choices, choices);
  assert.equal('boundModels' in saved, false);
  assert.deepEqual((await readProviderSettings(root)).choices, choices);
  assert.deepEqual((await loadProviders(root)).choices, choices);
  const stored = JSON.parse(await readFile(join(root, 'music-settings.json'), 'utf8'));
  assert.deepEqual(stored.choices, choices);

  const sameSource = await saveProviderSettings(root, { revision: 1, routes });
  assert.deepEqual(sameSource.choices, choices, '未填 choices 且来源不变时保留原型号');
  assert.deepEqual((await loadProviders(root)).choices, choices);

  const switched = await saveProviderSettings(root, {
    revision: 2, routes: { ...routes, code: 'minimax' },
  });
  assert.equal('code' in (switched.choices ?? {}), false, '切换来源且未重新指定时清除原型号');
  assert.deepEqual(switched.choices, {
    director: 'MiniMax-M4', agent: 'MiniMax-M4',
    reason: 'MiniMax-M4', image: 'MiniMax-H3-Image-Highspeed', tts: 'speech-2.8-turbo',
  });

  const replaced = await saveProviderSettings(root, {
    revision: 3, routes: { ...routes, code: 'minimax' },
    choices: { director: 'MiniMax-M3.1-Flash' },
  });
  assert.deepEqual(replaced.choices, { director: 'MiniMax-M3.1-Flash' }, '显式传入 choices 整体替换');
  assert.deepEqual((await loadProviders(root)).choices, { director: 'MiniMax-M3.1-Flash' });

  const localRoutes: AiRoutes = {
    director: 'local', code: 'local', agent: 'local',
    reason: 'local', image: 'local', tts: 'local',
  };
  const localSaved = await saveProviderSettings(root, {
    revision: 4, routes: localRoutes,
    local: {
      text: { url: 'http://127.0.0.1:11434/v1', model: 'qwen-default' },
      image: { url: 'http://127.0.0.1:11434/v1', model: 'image-default', apiKey: 'local-image-key' },
      tts: { url: 'http://127.0.0.1:9880', model: 'tts-default', voice: 'female-1' },
    },
    choices: { director: 'qwen-long:32b', code: 'Qwen/Qwen-Image', tts: 'tts-custom' },
  });
  assert.deepEqual(localSaved.choices, { director: 'qwen-long:32b', code: 'Qwen/Qwen-Image', tts: 'tts-custom' });
  assert.equal(localSaved.local.text?.model, 'qwen-default');
  assert.equal(localSaved.local.image?.hasKey, true);
  assert.ok(!JSON.stringify(localSaved).includes('local-image-key'));
  const loadedLocal = await loadProviders(root);
  assert.deepEqual(loadedLocal.choices, { director: 'qwen-long:32b', code: 'Qwen/Qwen-Image', tts: 'tts-custom' });
  assert.equal(loadedLocal.local.image?.apiKey, 'local-image-key');

  const cleared = await saveProviderSettings(root, { revision: 5, routes: localRoutes, choices: {} });
  assert.equal(cleared.choices, undefined);
  assert.equal('choices' in (await loadProviders(root)), false);
});

test('非法 choices 被拒绝且不落盘，校验来源白名单与本地模型名', async t => {
  const root = await temp(t);
  await saveProviderSettings(root, {
    revision: 0, routes: ALL_MINIMAX,
    choices: { director: 'MiniMax-M4' },
  });
  const file = join(root, 'music-settings.json');
  const before = await readFile(file, 'utf8');
  const cases: unknown[] = [
    { revision: 1, routes: ALL_MINIMAX, choices: { director: 'minimax/MiniMax-M4' } },
    { revision: 1, routes: ALL_MINIMAX, choices: { director: 'unknown-model' } },
    { revision: 1, routes: ALL_MINIMAX, choices: { agent: 'MiniMax-H3-Image' } },
    { revision: 1, routes: ALL_MINIMAX, choices: { image: 'MiniMax-M4' } },
    { revision: 1, routes: ALL_MINIMAX, choices: { tts: 'MiniMax-H3-Image' } },
    { revision: 1, routes: ALL_MINIMAX, choices: { director: '' } },
    { revision: 1, routes: ALL_MINIMAX, choices: { director: 1 } },
    { revision: 1, routes: ALL_MINIMAX, choices: { director: 'MiniMax-M4', video: 'x' } },
    { revision: 1, routes: ALL_MINIMAX, choices: { music: 'MiniMax-M4' } },
    { revision: 1, routes: ALL_MINIMAX, choices: null },
    { revision: 1, routes: ALL_MINIMAX, choices: ['MiniMax-M4'] },
    { revision: 1, routes: ALL_MINIMAX, choices: 'MiniMax-M4' },
    { revision: 1, routes: { ...ALL_MINIMAX, image: 'mcode' }, choices: { image: 'MiniMax-H3-Image' } },
    { revision: 1, routes: { ...ALL_MINIMAX, tts: 'mcode' }, choices: { tts: 'speech-2.8-hd' } },
    { revision: 1, routes: { ...ALL_MINIMAX, code: 'local' }, choices: { code: 'bad model' } },
    { revision: 1, routes: { ...ALL_MINIMAX, code: 'local' }, choices: { code: 'sk-secret-model' } },
    { revision: 1, routes: { ...ALL_MINIMAX, code: 'local' }, choices: { code: '../secret' } },
    { revision: 1, routes: { ...ALL_MINIMAX, code: 'local' }, choices: { code: 'x'.repeat(101) } },
    { revision: 1, routes: { ...ALL_MINIMAX, code: 'mcode' }, choices: { code: 'MiniMax-M3.1-Flash', image: 'x' } },
  ];
  for (const input of cases) {
    await assert.rejects(saveProviderSettings(root, input));
  }
  assert.equal(await readFile(file, 'utf8'), before);
  const settings = await readProviderSettings(root);
  assert.equal(settings.revision, 1);
  assert.deepEqual(settings.choices, { director: 'MiniMax-M4' });
  await assert.rejects(saveProviderSettings(root, {
    revision: 0, routes: ALL_MINIMAX, choices: { director: 'MiniMax-M4' },
  }), /刷新/);
});

test('设置接口不再公开旧绑定字段，仅返回 v5 密钥布尔状态且不联网', async t => {
  const root = await temp(t);
  const fetchSpy = t.mock.method(globalThis, 'fetch', () => assert.fail('不应访问网络'));
  const initial = await readProviderSettings(root);
  assert.equal('boundModels' in initial, false);
  const saved = await saveProviderSettings(root, {
    revision: 0, routes: ALL_MINIMAX, minimaxKey: 'v5-only-secret',
  });
  assert.equal(saved.minimaxHasKey, true);
  assert.equal('boundModels' in saved, false);
  const loaded = await readProviderSettings(root);
  assert.equal('boundModels' in loaded, false);
  assert.ok(!JSON.stringify(saved).includes('v5-only-secret'));
  assert.ok(!JSON.stringify(loaded).includes('v5-only-secret'));
  assert.equal(fetchSpy.mock.callCount(), 0);
});

test('授权来源：非空环境密钥 CN 优先于通用再优先于已保存密钥，非法环境值回退且不改写存储', async t => {
  const root = await temp(t);
  const stored = 'sk-stored-source-secret';
  const generic = 'sk-generic-source-secret';
  const cn = 'sk-cn-source-secret';
  await saveProviderSettings(root, { revision: 0, routes: ALL_MINIMAX, minimaxKey: stored });
  const file = join(root, 'music-settings.json');
  const before = await readFile(file, 'utf8');

  const storedView = await readProviderSettings(root);
  assert.equal(storedView.minimaxKeySource, 'stored');
  assert.equal(storedView.minimaxHasKey, true);
  assert.equal((await loadProviders(root)).minimaxKey, stored);
  assert.equal((await loadRouteConfig(root)).minimaxKey, stored);
  assert.equal('minimaxKey' in await loadRouteConfig(), false);

  setMinimaxEnv(t, { MINIMAX_API_KEY: `  ${generic}  ` });
  const genericView = await readProviderSettings(root);
  assert.equal(genericView.minimaxKeySource, 'environment');
  assert.equal(genericView.minimaxHasKey, true);
  assert.ok(!JSON.stringify(genericView).includes(generic));
  assert.ok(!JSON.stringify(genericView).includes(stored));
  assert.equal((await loadProviders(root)).minimaxKey, generic);
  assert.equal((await loadRouteConfig(root)).minimaxKey, generic);
  assert.equal((await loadRouteConfig()).minimaxKey, generic);
  assert.equal(await readFile(file, 'utf8'), before);

  setMinimaxEnv(t, { MINIMAX_CN_API_KEY: ` ${cn} `, MINIMAX_API_KEY: generic });
  const cnView = await readProviderSettings(root);
  assert.equal(cnView.minimaxKeySource, 'environment');
  assert.equal(cnView.minimaxHasKey, true);
  assert.ok(!JSON.stringify(cnView).includes(cn));
  assert.equal((await loadProviders(root)).minimaxKey, cn);
  assert.equal((await loadRouteConfig(root)).minimaxKey, cn);
  assert.equal((await loadRouteConfig()).minimaxKey, cn);

  setMinimaxEnv(t, { MINIMAX_CN_API_KEY: '   ', MINIMAX_API_KEY: generic });
  assert.equal((await loadProviders(root)).minimaxKey, generic);

  setMinimaxEnv(t, { MINIMAX_CN_API_KEY: 'bad key', MINIMAX_API_KEY: 'x'.repeat(2049) });
  const fallback = await readProviderSettings(root);
  assert.equal(fallback.minimaxKeySource, 'stored');
  assert.equal(fallback.minimaxHasKey, true);
  assert.equal((await loadProviders(root)).minimaxKey, stored);
  assert.equal((await loadRouteConfig(root)).minimaxKey, stored);

  setMinimaxEnv(t, { MINIMAX_CN_API_KEY: 'sk-invalid\nnewline', MINIMAX_API_KEY: undefined });
  assert.equal((await readProviderSettings(root)).minimaxKeySource, 'stored');
  assert.equal((await loadProviders(root)).minimaxKey, stored);
  assert.equal((await loadRouteConfig()).minimaxKey, undefined);
  assert.equal(await readFile(file, 'utf8'), before);
});

test('环境接管下拒绝修改或清除 MiniMax 密钥，其余设置可保存且不写入环境密钥', async t => {
  const root = await temp(t);
  const stored = 'sk-stored-preserve-secret';
  const envKey = 'sk-env-takeover-secret';
  const saved = await saveProviderSettings(root, { revision: 0, routes: ALL_MINIMAX, minimaxKey: stored });
  const file = join(root, 'music-settings.json');
  setMinimaxEnv(t, { MINIMAX_CN_API_KEY: envKey });
  const before = await readFile(file, 'utf8');
  const leaked = (err: Error) => !err.message.includes(envKey) && !err.message.includes(stored)
    && !err.message.includes('sk-attempted-new-secret');
  await assert.rejects(saveProviderSettings(root, {
    revision: saved.revision, routes: ALL_MINIMAX, clearMinimaxKey: true,
  }), (err: unknown) => err instanceof Error && /环境变量/.test(err.message) && leaked(err));
  await assert.rejects(saveProviderSettings(root, {
    revision: saved.revision, routes: ALL_MINIMAX, minimaxKey: 'sk-attempted-new-secret',
  }), (err: unknown) => err instanceof Error && /环境变量/.test(err.message) && leaked(err));
  await assert.rejects(saveProviderSettings(root, {
    revision: saved.revision, routes: ALL_MINIMAX, minimaxKey: 'sk-attempted-new-secret', clearMinimaxKey: true,
  }), leaked);
  assert.equal(await readFile(file, 'utf8'), before);

  const updated = await saveProviderSettings(root, {
    revision: saved.revision,
    routes: { ...ALL_MINIMAX, director: 'mcode', code: 'local', image: 'minimax' },
    local: { text: { url: 'http://127.0.0.1:11434/v1', model: 'qwen-local', apiKey: 'local-secret' } },
    choices: { image: 'MiniMax-H3-Image-Highspeed' },
    music: { provider: 'ace-step', url: 'http://127.0.0.1:7860', model: 'ace-model' },
  });
  assert.equal(updated.minimaxKeySource, 'environment');
  assert.equal(updated.minimaxHasKey, true);
  const updatedJson = JSON.stringify(updated);
  for (const secret of [stored, envKey, 'local-secret']) assert.ok(!updatedJson.includes(secret), secret);
  const after = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(after.minimaxKey, stored);
  assert.equal(JSON.stringify(after).includes(envKey), false);
  assert.equal(after.local.text.apiKey, 'local-secret');
  assert.equal((await loadProviders(root)).minimaxKey, envKey);

  const blankKey = await saveProviderSettings(root, {
    revision: updated.revision, routes: ALL_MINIMAX, minimaxKey: '   ',
  });
  assert.equal(blankKey.minimaxKeySource, 'environment');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).minimaxKey, stored);
  const musicSaved = await saveMusicSettings(root, { revision: blankKey.revision, provider: 'mcode' });
  assert.equal(musicSaved.revision, blankKey.revision + 1);
  const finalDoc = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(finalDoc.minimaxKey, stored);
  assert.equal(JSON.stringify(finalDoc).includes(envKey), false);

  const fresh = await temp(t);
  setMinimaxEnv(t, { MINIMAX_CN_API_KEY: undefined, MINIMAX_API_KEY: envKey });
  const first = await saveProviderSettings(fresh, { revision: 0, routes: ALL_MINIMAX });
  assert.equal(first.minimaxKeySource, 'environment');
  assert.equal(first.minimaxHasKey, true);
  assert.ok(!JSON.stringify(first).includes(envKey));
  await assert.rejects(saveProviderSettings(fresh, {
    revision: first.revision, routes: ALL_MINIMAX, minimaxKey: 'sk-attempted-new-secret',
  }), /环境变量/);
  await assert.rejects(saveProviderSettings(fresh, {
    revision: first.revision, routes: ALL_MINIMAX, clearMinimaxKey: true,
  }), /环境变量/);
  const onlyRoutes = await saveProviderSettings(fresh, {
    revision: first.revision, routes: { ...ALL_MINIMAX, code: 'mcode' },
  });
  assert.equal(onlyRoutes.minimaxKeySource, 'environment');
  assert.equal(onlyRoutes.minimaxHasKey, true);
  const raw = JSON.parse(await readFile(join(fresh, 'music-settings.json'), 'utf8'));
  assert.equal('minimaxKey' in raw, false);
  assert.equal(JSON.stringify(raw).includes(envKey), false);
  assert.ok(!JSON.stringify(onlyRoutes).includes(envKey));
});

test('环境授权按角色路由生效，MCODE、本地与型号选择互不串扰', async t => {
  const root = await temp(t);
  const stored = 'sk-stored-role-secret';
  const envKey = 'sk-env-role-secret';
  const routes: AiRoutes = {
    director: 'minimax', code: 'mcode', agent: 'local', reason: 'mcode', image: 'local', tts: 'minimax',
  };
  await saveProviderSettings(root, {
    revision: 0, routes, minimaxKey: stored,
    local: {
      text: { url: 'http://127.0.0.1:11434/v1', model: 'qwen-default' },
      image: { url: 'http://127.0.0.1:11434/v1', model: 'img-default' },
    },
    choices: { director: 'MiniMax-M3.1-Flash', tts: 'speech-2.8-turbo', agent: 'qwen-role' },
  });
  const file = join(root, 'music-settings.json');
  const before = await readFile(file, 'utf8');
  const storedConfig = await loadRouteConfig(root);
  assert.equal(v5Key(storedConfig), stored);
  assert.equal(choiceFor(storedConfig, 'director', 'minimax'), 'MiniMax-M3.1-Flash');
  assert.equal(choiceFor(storedConfig, 'tts', 'minimax'), 'speech-2.8-turbo');
  assert.equal(mcodeTextModel(storedConfig, 'code'), 'minimax/MiniMax-M4');
  assert.equal(mcodeTextModel(storedConfig, 'reason'), 'minimax/MiniMax-M3.1-Flash');
  assert.equal(localRoleTarget(storedConfig, 'agent').model, 'qwen-role');
  assert.equal(localRoleTarget(storedConfig, 'image').model, 'img-default');

  setMinimaxEnv(t, { MINIMAX_CN_API_KEY: envKey });
  const envConfig = await loadRouteConfig(root);
  assert.equal(v5Key(envConfig), envKey);
  assert.equal(choiceFor(envConfig, 'director', 'minimax'), 'MiniMax-M3.1-Flash');
  assert.equal(choiceFor(envConfig, 'tts', 'minimax'), 'speech-2.8-turbo');
  assert.equal(mcodeTextModel(envConfig, 'code'), 'minimax/MiniMax-M4');
  assert.equal(localRoleTarget(envConfig, 'agent').model, 'qwen-role');
  assert.equal(localRoleTarget(envConfig, 'image').model, 'img-default');
  const detached = await loadRouteConfig();
  assert.equal(v5Key(detached), envKey);
  assert.deepEqual(detached.routes, ALL_MINIMAX);
  assert.deepEqual(detached.local, {});
  assert.equal(await readFile(file, 'utf8'), before);
});
