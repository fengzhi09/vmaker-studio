import { scrypt as scryptCb, randomBytes, createHash, timingSafeEqual, randomInt } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scryptCb);

export async function hashSecret(secret, saltHex) {
  const buf = await scryptAsync(String(secret), Buffer.from(saltHex, 'hex'), 64);
  return Buffer.from(buf).toString('hex');
}

export function randomSalt() {
  return randomBytes(16).toString('hex');
}

export function randomCode() {
  return String(randomInt(0, 1000000)).padStart(6, '0');
}

export function randomToken() {
  return randomBytes(32).toString('base64url');
}

export function randomId(prefix = '') {
  return prefix + randomBytes(12).toString('hex');
}

export function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export function createLimiter({ maxConcurrent = 2, maxQueue = 32 } = {}) {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new Error('maxConcurrent must be a positive integer');
  }
  if (!Number.isInteger(maxQueue) || maxQueue < 0) {
    throw new Error('maxQueue must be a non-negative integer');
  }
  let active = 0;
  const queue = [];

  function release() {
    active -= 1;
    const next = queue.shift();
    if (next) start(next);
  }

  function start(entry) {
    active += 1;
    Promise.resolve()
      .then(entry.task)
      .then(
        (value) => { entry.resolve(value); release(); },
        (err) => { entry.reject(err); release(); }
      );
  }

  function run(task) {
    if (typeof task !== 'function') return Promise.reject(new TypeError('task must be a function'));
    return new Promise((resolve, reject) => {
      const entry = { task, resolve, reject };
      if (active < maxConcurrent) {
        start(entry);
      } else if (queue.length < maxQueue) {
        queue.push(entry);
      } else {
        const err = new Error('limiter queue is full');
        err.code = 'limiter_busy';
        reject(err);
      }
    });
  }

  return {
    run,
    get active() { return active; },
    get queued() { return queue.length; },
  };
}

export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) return false;
  try {
    const ba = Buffer.from(a, 'hex');
    const bb = Buffer.from(b, 'hex');
    if (ba.length !== bb.length) return false;
    return timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}
