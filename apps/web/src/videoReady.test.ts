import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const code = readFileSync(new URL('../public/media-art.js', import.meta.url), 'utf8');

// 在解码事件和实际画面之间插入可控间隙，避免依赖 Chrome 的调度速度。
function player(samples: (number | Error)[]) {
  const video = Object.assign(new EventTarget(), {
    readyState: 4, seeking: false, videoWidth: 320, videoHeight: 180, paused: true,
    currentTime: 0, duration: 1, pause() {}, removeAttribute() {}, load() {},
  });
  const drawn: number[] = [], closed: number[] = [];
  class Frame {
    timestamp: number;
    constructor() {
      const sample = samples.shift();
      if (sample instanceof Error) throw sample;
      assert.notEqual(sample, undefined);
      this.timestamp = sample as number;
    }
    close() { closed.push(this.timestamp); }
  }
  let deadline: (() => void) | undefined;
  let pending: (() => void) | undefined;
  const canvas = { getContext: () => ({ drawImage(frame: Frame) { drawn.push(frame.timestamp); } }) };
  const window = {} as {
    drawVideoShot(...args: unknown[]): Promise<void>;
    clearMediaShot(canvas: object): void; drawMediaStatus(): void;
  };
  vm.runInNewContext(code, {
    window, document: { createElement: () => video }, VideoFrame: Frame, AbortController,
    URL: { createObjectURL: () => 'blob:clip', revokeObjectURL() {} },
    requestAnimationFrame(cb: () => void) { pending = cb; return 1; },
    cancelAnimationFrame() { pending = undefined; },
    setTimeout(cb: () => void, ms: number) { assert.equal(ms, 15000); deadline = cb; return 1; },
    clearTimeout() { deadline = undefined; },
  });
  window.drawMediaStatus = () => {};
  return {
    video, drawn, closed,
    draw(source = 0) {
      const scene = { animation: { id: 'test', frames: 30 } };
      return window.drawVideoShot(canvas, scene, source, {}, 0, undefined, source, 30, true);
    },
    clear() { window.clearMediaShot(canvas); },
    tick() { const next = pending; pending = undefined; assert.ok(next); next(); },
    expire() { assert.ok(deadline); deadline(); },
    idle() { assert.equal(pending, undefined); assert.equal(deadline, undefined); },
  };
}

test('导出首帧在 loadeddata 后短暂无帧时等待，丢弃时间戳不符的画面', async () => {
  const p = player([new DOMException('Invalid source state', 'InvalidStateError'), 33333, 0]);
  p.video.readyState = 1;
  const result = p.draw();
  await Promise.resolve();
  p.video.readyState = 4;
  p.video.dispatchEvent(new Event('loadeddata'));
  await Promise.resolve();
  assert.equal(p.video.currentTime, .25 / 30);
  p.tick();
  p.tick();
  await result;
  assert.deepEqual(p.drawn, [0]);
  assert.deepEqual(p.closed, [33333, 0]);
  p.idle();
});

test('seeked 早于画面可用，等定位完成后才读目标帧', async () => {
  const p = player([33333]);
  const result = p.draw(1);
  await Promise.resolve();
  p.video.seeking = true;
  p.video.dispatchEvent(new Event('seeked'));
  await Promise.resolve();
  p.video.seeking = false;
  p.tick();
  await result;
  assert.deepEqual(p.drawn, [33333]);
  p.idle();
});

test('持续无帧沿用超时，清除画布立即取消，解码错误与其他异常不重试', async () => {
  for (const [end, reason] of [['timeout', /解码超时/], ['abort', /已取消/], ['error', /无法解码/]] as const) {
    const p = player([new DOMException('暂未就绪', 'InvalidStateError')]);
    const result = p.draw();
    await Promise.resolve();
    if (end === 'timeout') p.expire();
    if (end === 'abort') p.clear();
    if (end === 'error') p.video.dispatchEvent(new Event('error'));
    await assert.rejects(result, reason);
    p.idle();
  }
  const p = player([new TypeError('坏帧')]);
  await assert.rejects(p.draw(), /无法读取视频解码帧/);
  p.idle();
});
