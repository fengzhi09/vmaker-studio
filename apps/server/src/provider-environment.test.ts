import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const ENV_BASE = join(tmpdir(), 'provider', 'environment');
mkdirSync(ENV_BASE, { recursive: true });
const ROOT = mkdtempSync(join(ENV_BASE, 'root-'));
const FAKE_CN = 'sk-fake-cn-environment-secret';
const FAKE_GENERIC = 'sk-fake-generic-environment-secret';

test('显式隔离 MiniMax 环境密钥：导入无副作用、清除环境变量、授权与存储不回显密钥', async () => {
  process.env.VMAKER_V5_HOME = ROOT;
  process.env.MINIMAX_CN_API_KEY = `  ${FAKE_CN}  `;
  process.env.MINIMAX_API_KEY = FAKE_GENERIC;
  process.env.VMAKER_TEST_SENTINEL = 'unchanged-value';
  const otherBefore = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    VMAKER_V5_HOME: process.env.VMAKER_V5_HOME,
    VMAKER_TEST_SENTINEL: process.env.VMAKER_TEST_SENTINEL,
  };
  try {
    const mod = await import('./provider-settings.js');

    assert.equal(process.env.MINIMAX_CN_API_KEY, `  ${FAKE_CN}  `, '导入不应有副作用');
    assert.equal(process.env.MINIMAX_API_KEY, FAKE_GENERIC, '导入不应有副作用');
    assert.deepEqual(mod.resolveMinimaxAuth(), { key: FAKE_CN, source: 'environment' });

    mod.isolateMinimaxEnvironment();

    assert.equal(process.env.MINIMAX_CN_API_KEY, undefined);
    assert.equal(process.env.MINIMAX_API_KEY, undefined);
    assert.equal(process.env.HOME, otherBefore.HOME);
    assert.equal(process.env.PATH, otherBefore.PATH);
    assert.equal(process.env.VMAKER_V5_HOME, otherBefore.VMAKER_V5_HOME);
    assert.equal(process.env.VMAKER_TEST_SENTINEL, 'unchanged-value');
    assert.deepEqual(mod.resolveMinimaxAuth(), { key: FAKE_CN, source: 'environment' });
    assert.deepEqual(mod.resolveMinimaxAuth('sk-fake-stored-secret'), { key: FAKE_CN, source: 'environment' });

    mod.isolateMinimaxEnvironment();
    assert.deepEqual(mod.resolveMinimaxAuth(), { key: FAKE_CN, source: 'environment' }, '初始化可重入');
    assert.equal(existsSync(join(ROOT, 'music-settings.json')), false, '初始化不应写盘');

    const loaded = await mod.loadProviders(ROOT);
    assert.equal(loaded.minimaxKey, FAKE_CN);
    const settings = await mod.readProviderSettings(ROOT);
    assert.equal(settings.minimaxKeySource, 'environment');
    assert.equal(settings.minimaxHasKey, true);
    assert.ok(!JSON.stringify(settings).includes(FAKE_CN));
    assert.ok(!JSON.stringify(settings).includes(FAKE_GENERIC));
    assert.equal(existsSync(join(ROOT, 'music-settings.json')), false, '读取不应写盘');

    const saved = await mod.saveProviderSettings(ROOT, {
      revision: settings.revision,
      routes: { ...settings.routes, code: 'mcode' },
    });
    assert.equal(saved.minimaxKeySource, 'environment');
    assert.equal(saved.minimaxHasKey, true);
    assert.ok(!JSON.stringify(saved).includes(FAKE_CN));
    assert.ok(!JSON.stringify(saved).includes(FAKE_GENERIC));

    const file = join(ROOT, 'music-settings.json');
    const rawText = readFileSync(file, 'utf8');
    assert.ok(!rawText.includes(FAKE_CN), '密钥不得写入磁盘');
    assert.ok(!rawText.includes(FAKE_GENERIC), '密钥不得写入磁盘');
    const raw = JSON.parse(rawText);
    assert.equal('minimaxKey' in raw, false);
    assert.equal(raw.routes.code, 'mcode');
    assert.deepEqual(readdirSync(ROOT), ['music-settings.json']);
    assert.equal(process.env.MINIMAX_CN_API_KEY, undefined);
    assert.equal(process.env.MINIMAX_API_KEY, undefined);
  } finally {
    delete process.env.MINIMAX_CN_API_KEY;
    delete process.env.MINIMAX_API_KEY;
    delete process.env.VMAKER_V5_HOME;
    delete process.env.VMAKER_TEST_SENTINEL;
  }
});
