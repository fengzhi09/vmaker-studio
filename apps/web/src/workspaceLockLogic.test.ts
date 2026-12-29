import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LOCK_CONFIG_KEY,
  LOCK_STATE_KEY,
  createLockConfig,
  parseLockConfig,
  parseLockState,
  readLockSnapshot,
  removeLockConfig,
  removeLockState,
  saveLockConfig,
  saveLockState,
  validatePin,
  verifyPin,
} from './workspaceLock';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => (values.has(key) ? values.get(key)! : null),
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    values,
  } as unknown as Storage & { values: Map<string, string> };
}

describe('workspace lock PIN rules', () => {
  it('requires 4 to 12 digits', () => {
    assert.equal(validatePin(''), '请输入 PIN。');
    assert.match(validatePin('12a4') ?? '', /只能包含数字/);
    assert.match(validatePin('123') ?? '', /至少需要 4 位/);
    assert.equal(validatePin('1234'), null);
    assert.equal(validatePin('123456789012'), null);
    assert.match(validatePin('1234567890123') ?? '', /最多 12 位/);
  });
});

describe('workspace lock PBKDF2 config', () => {
  it('stores a salted hash instead of plaintext and verifies only the right PIN', async () => {
    const first = await createLockConfig('2580', 123, 10_000);
    const second = await createLockConfig('2580', 123, 10_000);
    assert.equal(first.version, 1);
    assert.equal(first.iterations, 10_000);
    assert.notEqual(first.salt, second.salt);
    assert.notEqual(first.hash, second.hash);
    assert.ok(!JSON.stringify(first).includes('2580'));
    assert.equal(Buffer.from(first.salt, 'base64').length, 16);
    assert.equal(Buffer.from(first.hash, 'base64').length, 32);
    assert.equal(await verifyPin('2580', first), true);
    assert.equal(await verifyPin('2581', first), false);
    assert.equal(await verifyPin('123', first), false);
  });

  it('rejects malformed config records without crashing', () => {
    assert.deepEqual(parseLockConfig(null), { config: null, corrupted: false });
    for (const raw of ['', '{', 'null', '[]', JSON.stringify({ version: 2 }), JSON.stringify({ version: 1, salt: 'bad', hash: 'bad', iterations: 10000, createdAt: 1 })]) {
      assert.deepEqual(parseLockConfig(raw), { config: null, corrupted: true });
    }
    assert.equal(parseLockState(null), false);
    assert.equal(parseLockState('{"locked":"true","updatedAt":1}'), false);
    assert.equal(parseLockState('{"locked":true,"updatedAt":1}'), true);
  });

  it('never treats a locked flag without a valid config as locked', () => {
    const storage = memoryStorage({
      [LOCK_STATE_KEY]: JSON.stringify({ locked: true, updatedAt: 1 }),
    });
    const snapshot = readLockSnapshot(storage);
    assert.equal(snapshot.locked, false);
    assert.equal(snapshot.configured, false);

    storage.setItem(LOCK_CONFIG_KEY, '{broken');
    const corrupted = readLockSnapshot(storage);
    assert.equal(corrupted.locked, false);
    assert.equal(corrupted.corruptedConfig, true);
  });

  it('round-trips config and lock state through storage', async () => {
    const storage = memoryStorage();
    const config = await createLockConfig('4321', 77, 10_000);
    saveLockConfig(storage, config);
    saveLockState(storage, true);
    let snapshot = readLockSnapshot(storage);
    assert.equal(snapshot.configured, true);
    assert.equal(snapshot.locked, true);
    assert.deepEqual(snapshot.config, config);

    saveLockState(storage, false);
    snapshot = readLockSnapshot(storage);
    assert.equal(snapshot.locked, false);

    removeLockConfig(storage);
    removeLockState(storage);
    assert.equal(storage.values.size, 0);
  });

  it('reports unreadable or unwritable storage instead of pretending success', async () => {
    assert.equal(readLockSnapshot(null).readable, false);
    const throwing = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
      removeItem: () => { throw new Error('blocked'); },
    } as unknown as Storage;
    assert.equal(readLockSnapshot(throwing).readable, false);
    const config = await createLockConfig('4321', 77, 10_000);
    assert.throws(() => saveLockConfig(throwing, config), /无法写入浏览器本地存储/);
    assert.throws(() => saveLockState(throwing, true), /无法写入浏览器本地存储/);
    assert.throws(() => removeLockConfig(throwing), /无法移除本地 PIN 配置/);
    assert.doesNotThrow(() => removeLockState(throwing));
  });
});
