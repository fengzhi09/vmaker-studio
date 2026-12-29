export const LOCK_CONFIG_KEY = 'vmaker.workspaceLock.config.v1';
export const LOCK_STATE_KEY = 'vmaker.workspaceLock.state.v1';
export const PIN_MIN_LENGTH = 4;
export const PIN_MAX_LENGTH = 12;
export const PBKDF2_ITERATIONS = 120_000;

const SALT_BYTES = 16;
const HASH_BYTES = 32;
const MIN_ITERATIONS = 10_000;
const MAX_ITERATIONS = 1_000_000;

export type LockConfig = {
  version: 1;
  salt: string;
  hash: string;
  iterations: number;
  createdAt: number;
};

export type LockSnapshot = {
  config: LockConfig | null;
  configured: boolean;
  corruptedConfig: boolean;
  locked: boolean;
  readable: boolean;
};

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return null;
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function subtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('当前浏览器不支持标准 WebCrypto，无法安全使用锁屏。');
  return subtle;
}

export function validatePin(pin: string): string | null {
  if (!pin) return '请输入 PIN。';
  if (!/^\d+$/.test(pin)) return 'PIN 只能包含数字。';
  if (pin.length < PIN_MIN_LENGTH) return `PIN 至少需要 ${PIN_MIN_LENGTH} 位数字。`;
  if (pin.length > PIN_MAX_LENGTH) return `PIN 最多 ${PIN_MAX_LENGTH} 位数字。`;
  return null;
}

async function derivePinHash(pin: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array<ArrayBuffer>> {
  const subtle = subtleCrypto();
  const key = await subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    HASH_BYTES * 8,
  );
  return new Uint8Array(bits as ArrayBuffer);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

export async function createLockConfig(pin: string, now = Date.now(), iterations = PBKDF2_ITERATIONS): Promise<LockConfig> {
  const invalid = validatePin(pin);
  if (invalid) throw new Error(invalid);
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new Error('锁屏哈希参数无效。');
  }
  if (!globalThis.crypto?.getRandomValues) throw new Error('当前浏览器不支持标准 WebCrypto 随机数，无法安全设置锁屏。');
  const salt = new Uint8Array(SALT_BYTES);
  globalThis.crypto.getRandomValues(salt);
  const hash = await derivePinHash(pin, salt, iterations);
  return {
    version: 1,
    salt: bytesToBase64(salt),
    hash: bytesToBase64(hash),
    iterations,
    createdAt: now,
  };
}

export function parseLockConfig(raw: string | null): { config: LockConfig | null; corrupted: boolean } {
  if (raw === null) return { config: null, corrupted: false };
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return { config: null, corrupted: true };
    const record = value as Record<string, unknown>;
    const iterations = record.iterations;
    const createdAt = record.createdAt;
    if (
      record.version !== 1 ||
      typeof record.salt !== 'string' ||
      typeof record.hash !== 'string' ||
      typeof iterations !== 'number' ||
      !Number.isInteger(iterations) ||
      iterations < MIN_ITERATIONS ||
      iterations > MAX_ITERATIONS ||
      typeof createdAt !== 'number' ||
      !Number.isFinite(createdAt)
    ) {
      return { config: null, corrupted: true };
    }
    const salt = base64ToBytes(record.salt);
    const hash = base64ToBytes(record.hash);
    if (!salt || salt.length !== SALT_BYTES || !hash || hash.length !== HASH_BYTES) {
      return { config: null, corrupted: true };
    }
    return {
      config: {
        version: 1,
        salt: record.salt,
        hash: record.hash,
        iterations,
        createdAt,
      },
      corrupted: false,
    };
  } catch {
    return { config: null, corrupted: true };
  }
}

export function parseLockState(raw: string | null): boolean {
  if (raw === null) return false;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return false;
    const record = value as Record<string, unknown>;
    if (record.locked !== true || typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt)) return false;
    return true;
  } catch {
    return false;
  }
}

export function serializeLockConfig(config: LockConfig): string {
  return JSON.stringify(config);
}

export function serializeLockState(locked: boolean, now = Date.now()): string {
  return JSON.stringify({ locked, updatedAt: now });
}

export async function verifyPin(pin: string, config: LockConfig): Promise<boolean> {
  if (validatePin(pin)) return false;
  const salt = base64ToBytes(config.salt);
  const expected = base64ToBytes(config.hash);
  if (!salt || salt.length !== SALT_BYTES || !expected || expected.length !== HASH_BYTES) return false;
  const actual = await derivePinHash(pin, salt, config.iterations);
  return sameBytes(actual, expected);
}

export function readLockSnapshot(storage: Storage | null): LockSnapshot {
  if (!storage) {
    return { config: null, configured: false, corruptedConfig: false, locked: false, readable: false };
  }
  let configRaw: string | null;
  let stateRaw: string | null;
  try {
    configRaw = storage.getItem(LOCK_CONFIG_KEY);
    stateRaw = storage.getItem(LOCK_STATE_KEY);
  } catch {
    return { config: null, configured: false, corruptedConfig: false, locked: false, readable: false };
  }
  const parsed = parseLockConfig(configRaw);
  return {
    config: parsed.config,
    configured: parsed.config !== null,
    corruptedConfig: parsed.corrupted,
    locked: parsed.config !== null && parseLockState(stateRaw),
    readable: true,
  };
}

export function saveLockConfig(storage: Storage, config: LockConfig): void {
  try {
    storage.setItem(LOCK_CONFIG_KEY, serializeLockConfig(config));
  } catch {
    throw new Error('无法写入浏览器本地存储，PIN 未保存。请检查隐私模式或存储空间。');
  }
}

export function saveLockState(storage: Storage, locked: boolean): void {
  try {
    storage.setItem(LOCK_STATE_KEY, serializeLockState(locked));
  } catch {
    throw new Error('无法写入浏览器本地存储，锁屏状态未保存。');
  }
}

export function removeLockConfig(storage: Storage): void {
  try {
    storage.removeItem(LOCK_CONFIG_KEY);
  } catch {
    throw new Error('无法移除本地 PIN 配置，锁屏未关闭。请检查浏览器存储设置。');
  }
}

export function removeLockState(storage: Storage): void {
  try {
    storage.removeItem(LOCK_STATE_KEY);
  } catch {
    // 状态键清理失败不影响关闭锁屏：缺少 PIN 配置时不会误锁。
  }
}
