import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { MusicSettingsSaveSchema, MusicSettingsSchema, SoundAssetSchema } from '@vmaker/shared';
import { loadMusicSettings, readMusicSettings, saveMusicSettings } from './music-settings.js';
import { dispatchMusic } from './music.js';
import { ProjectStore } from './store.js';
import { createRoutes } from './routes.js';

async function temp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-music-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('音乐设置缺失默认、原子保存 0600，密钥不回显但服务端可读', async t => {
  const root = await temp(t);
  assert.deepEqual(await readMusicSettings(root), { revision: 0, provider: 'mcode', profiles: {} });
  const saved = await saveMusicSettings(root, {
    revision: 0, provider: 'ace-step', url: 'http://127.0.0.1:7860', model: '', apiKey: 'server-only-key',
  });
  assert.deepEqual(saved, {
    revision: 1, provider: 'ace-step',
    profiles: { 'ace-step': { url: 'http://127.0.0.1:7860', model: '', hasKey: true } },
  });
  assert.ok(!JSON.stringify(saved).includes('server-only-key'));
  const info = await stat(join(root, 'music-settings.json'));
  assert.equal(info.mode & 0o777, 0o600);
  const raw = await readFile(join(root, 'music-settings.json'), 'utf8');
  assert.match(raw, /server-only-key/);
  assert.deepEqual(await loadMusicSettings(root), {
    revision: 1, provider: 'ace-step',
    profiles: { 'ace-step': { url: 'http://127.0.0.1:7860', model: '', apiKey: 'server-only-key' } },
  });
  assert.equal(MusicSettingsSchema.safeParse(saved).success, true);
  assert.equal(MusicSettingsSchema.safeParse({ ...saved, apiKey: 'x' }).success, false);
});

test('切换官方或 MCODE 保留档案，同规范地址沿用密钥，换地址或清空清除，过期修订拒绝', async t => {
  const root = await temp(t);
  const first = await saveMusicSettings(root, {
    revision: 0, provider: 'minimax-compatible', url: 'http://127.0.0.1:9000/', apiKey: 'compat-key',
  });
  assert.deepEqual(first, {
    revision: 1, provider: 'minimax-compatible',
    profiles: { 'minimax-compatible': { url: 'http://127.0.0.1:9000', model: 'music-2.6', hasKey: true } },
  });
  const second = await saveMusicSettings(root, {
    revision: 1, provider: 'ace-step', url: 'http://127.0.0.1:7860', model: 'ace-model', apiKey: 'ace-key',
  });
  assert.equal(second.profiles['minimax-compatible']?.hasKey, true);
  assert.equal(second.provider, 'ace-step');
  const third = await saveMusicSettings(root, { revision: 2, provider: 'official' });
  assert.deepEqual(third.profiles, second.profiles);
  assert.equal(third.provider, 'official');
  await assert.rejects(saveMusicSettings(root, {
    revision: 2, provider: 'mcode',
  }), /刷新/);
  const fourth = await saveMusicSettings(root, {
    revision: 3, provider: 'ace-step', url: 'http://127.0.0.1:7860', model: 'ace-model', apiKey: '  ',
  });
  assert.equal(fourth.profiles['ace-step']?.hasKey, true);
  assert.equal((await loadMusicSettings(root)).profiles['ace-step']?.apiKey, 'ace-key');
  const fifth = await saveMusicSettings(root, {
    revision: 4, provider: 'ace-step', url: 'http://127.0.0.1:7860', model: 'ace-model', clearKey: true,
  });
  assert.equal(fifth.profiles['ace-step']?.hasKey, false);
  assert.equal('apiKey' in ((await loadMusicSettings(root)).profiles['ace-step'] ?? {}), false);
  const sixth = await saveMusicSettings(root, {
    revision: 5, provider: 'minimax-compatible', url: 'http://127.0.0.1:9000', model: 'music-2.6', apiKey: 'new-key',
  });
  assert.equal(sixth.profiles['minimax-compatible']?.hasKey, true);
  const seventh = await saveMusicSettings(root, {
    revision: 6, provider: 'minimax-compatible', url: 'http://127.0.0.1:9001', model: 'music-2.6', apiKey: '',
  });
  assert.equal(seventh.profiles['minimax-compatible']?.hasKey, false);
  const eighth = await saveMusicSettings(root, {
    revision: 7, provider: 'minimax-compatible', url: 'http://127.0.0.1:9001', model: ' music-3.0 ',
  });
  assert.equal(eighth.profiles['minimax-compatible']?.model, 'music-3.0');
  assert.equal(eighth.profiles['minimax-compatible']?.hasKey, false);
});

test('音乐设置严校验模型名、地址与字段，损坏文件读取报错且保存不覆盖', async t => {
  const root = await temp(t);
  for (const bad of [
    { revision: 0, provider: 'ace-step', url: 'ftp://127.0.0.1/x' },
    { revision: 0, provider: 'ace-step', url: 'not a url' },
    { revision: 0, provider: 'ace-step', url: 'http://127.0.0.1:7860', model: 'sk-secret-model' },
    { revision: 0, provider: 'minimax-compatible', url: 'http://127.0.0.1:9000', model: 'bad model' },
    { revision: 0, provider: 'mcode', extra: true },
    { revision: -1, provider: 'mcode' },
  ]) {
    await assert.rejects(saveMusicSettings(root, bad));
  }
  assert.equal(MusicSettingsSaveSchema.safeParse({ revision: 0, provider: 'official' }).success, true);
  const corrupt = '{not json';
  await writeFile(join(root, 'music-settings.json'), corrupt);
  await assert.rejects(readMusicSettings(root), /损坏/);
  await assert.rejects(saveMusicSettings(root, { revision: 0, provider: 'mcode' }), /损坏/);
  assert.equal(await readFile(join(root, 'music-settings.json'), 'utf8'), corrupt);
  await writeFile(join(root, 'music-settings.json'), JSON.stringify({
    revision: 4, provider: 'mcode', profiles: { 'ace-step': { url: 'http://127.0.0.1:1', model: 'sk-bad', apiKey: 'k' } },
  }));
  await assert.rejects(readMusicSettings(root), /损坏/);
  await writeFile(join(root, 'music-settings.json'), JSON.stringify({ revision: 0, provider: 'mcode', profiles: {}, secret: 1 }));
  await assert.rejects(readMusicSettings(root), /损坏/);
  for (const badUrl of ['ftp://127.0.0.1:7860', 'http://user:pass@127.0.0.1:7860', 'http://127.0.0.1:7860/?a=1', 'http://127.0.0.1:7860/']) {
    const content = JSON.stringify({
      revision: 2, provider: 'ace-step', profiles: { 'ace-step': { url: badUrl, model: 'ace-model', apiKey: 'k' } },
    });
    await writeFile(join(root, 'music-settings.json'), content);
    await assert.rejects(readMusicSettings(root), /损坏/);
    await assert.rejects(dispatchMusic('media.music.status', { provider: 'ace-step' }, root, AbortSignal.timeout(5_000)), /损坏/);
    await assert.rejects(saveMusicSettings(root, { revision: 2, provider: 'mcode' }), /损坏/);
    assert.equal(await readFile(join(root, 'music-settings.json'), 'utf8'), content);
  }
});

test('并发保存同一修订只有一次成功，其他拒绝刷新', async t => {
  const root = await temp(t);
  const results = await Promise.allSettled([
    saveMusicSettings(root, { revision: 0, provider: 'mcode' }),
    saveMusicSettings(root, { revision: 0, provider: 'official' }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const failed = results.find(result => result.status === 'rejected');
  assert.ok(failed && failed.status === 'rejected' && /刷新/.test(String(failed.reason)));
  assert.equal((await readMusicSettings(root)).revision, 1);
});

test('WS 注册 music.settings.get/save，自定义状态只读档案不请求网络', async t => {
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
    const result = JSON.parse(data.toString());
    assert.equal(result.id, id);
    return result;
  }
  const fetchSpy = t.mock.method(globalThis, 'fetch', () => assert.fail('不应访问网络'));
  assert.deepEqual((await invoke('music.settings.get', {})).result, { revision: 0, provider: 'mcode', profiles: {} });
  const saved = await invoke('music.settings.save', {
    revision: 0, provider: 'ace-step', url: 'http://127.0.0.1:7860', apiKey: 'hidden-key',
  });
  assert.deepEqual(saved.result, {
    revision: 1, provider: 'ace-step',
    profiles: { 'ace-step': { url: 'http://127.0.0.1:7860', model: '', hasKey: true } },
  });
  assert.ok(!JSON.stringify(saved).includes('hidden-key'));
  const status = await invoke('media.music.status', { provider: 'ace-step' });
  assert.deepEqual(status.result, { music: 'ace-step:default' });
  await assert.rejects(dispatchMusic('media.music.generate', {
    provider: 'ace-step', kind: 'music', revision: 0, prompt: '雨夜钢琴',
  }, join(root), AbortSignal.timeout(5_000)), /刷新/);
  assert.equal(fetchSpy.mock.callCount(), 0);
  const badSave = await invoke('music.settings.save', { revision: 1, provider: 'mcode', apiKey: 'leak' });
  assert.equal(badSave.result.revision, 2);
  assert.ok(!JSON.stringify(badSave).includes('leak'));
});

test('共享声音模型允许自定义标签并拒绝伪造标签', () => {
  const base = { src: 'a'.repeat(64), sourceFrames: 30 };
  for (const model of ['local', 'music-2.6', 'mcode-music', 'ace-step:default', 'ace-step:my-model', 'minimax-compatible:music-2.6']) {
    assert.equal(SoundAssetSchema.safeParse({ ...base, model }).success, true, model);
  }
  for (const model of ['ace-step:', 'ace-step:sk-x', 'minimax-compatible:', 'minimax-compatible:bad model', 'other:x']) {
    assert.equal(SoundAssetSchema.safeParse({ ...base, model }).success, false, model);
  }
});
