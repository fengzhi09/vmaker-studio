import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RenderProgress as RenderProgressView } from './RenderProgress';
import { rpc, type RenderProgress } from './rpc';
import { describeReplaceProgress, elapsedText, replaceFrameProgress, replaceStageText } from './replaceProgress';

test('逐阶段文案只来自真实状态，准备首帧和收尾使用不定进度', () => {
  assert.equal(elapsedText(0), '00:00');
  assert.equal(elapsedText(65_999), '01:05');
  assert.equal(replaceStageText({ phase: 'preparing' }), '正在准备首帧…');
  assert.equal(replaceStageText(null), '正在准备首帧…');
  assert.equal(replaceStageText({ phase: 'rendering', pass: 'image', done: 0, total: 378 }), '正在准备首帧…');
  assert.equal(replaceStageText({ phase: 'rendering', pass: 'image', done: 3, total: 378 }), '1/2 · 渲染画面');
  assert.equal(replaceStageText({ phase: 'rendering', pass: 'mask', done: 201, total: 378 }), '2/2 · 生成部件索引');
  assert.equal(replaceStageText({ phase: 'rendering', pass: 'mask', done: 378, total: 378 }), '正在处理渲染结果…');
  assert.equal(replaceStageText({ phase: 'rendering' }), '正在重渲当前镜头…');
  assert.equal(replaceStageText({ phase: 'compositing' }), '正在合成新镜头…');
  assert.equal(replaceStageText({ phase: 'verifying' }), '正在校验并保存新镜头…');

  const image = describeReplaceProgress({ phase: 'rendering', pass: 'image', done: 3, total: 378 });
  assert.equal(image.stage, '1/2 · 渲染画面');
  assert.equal(image.frames, '画面 3 / 189 帧');
  assert.equal(image.percent, '两阶段进度 0.8%');
  assert.deepEqual(image.bar, { value: 8, max: 1000 });

  const mask = describeReplaceProgress({ phase: 'rendering', pass: 'mask', done: 201, total: 378 });
  assert.equal(mask.stage, '2/2 · 生成部件索引');
  assert.equal(mask.frames, '部件索引 12 / 189 帧');
  assert.equal(mask.percent, '两阶段进度 53.2%');
  assert.deepEqual(mask.bar, { value: 532, max: 1000 });

  const tiny = describeReplaceProgress({ phase: 'rendering', pass: 'image', done: 1, total: 3600 });
  assert.equal(tiny.frames, '画面 1 / 1800 帧');
  assert.deepEqual(tiny.bar, { value: 1, max: 1000 });
  assert.equal(tiny.percent, '两阶段进度 0.1%');

  const preparing = describeReplaceProgress({ phase: 'rendering', pass: 'image', done: 0, total: 378 });
  assert.equal(preparing.stage, '正在准备首帧…');
  assert.equal(preparing.bar, null);
  assert.equal(preparing.frames, '');

  const full = describeReplaceProgress({ phase: 'rendering', pass: 'mask', done: 378, total: 378 });
  assert.equal(full.stage, '正在处理渲染结果…');
  assert.equal(full.bar, null);
  assert.equal(full.frames, '部件索引 189 / 189 帧');
  assert.equal(full.percent, '');

  assert.deepEqual(replaceFrameProgress({ phase: 'rendering', pass: 'image', done: 3, total: 378 }), {
    pass: 'image', done: 3, total: 189, combined: 3, overallTotal: 378,
  });
  assert.equal(replaceFrameProgress({ phase: 'preparing' }), null);
  assert.equal(replaceFrameProgress({ phase: 'rendering', done: 1, total: 0 }), null);
  assert.equal(replaceFrameProgress({ phase: 'rendering', done: Number.NaN, total: 4 }), null);
});

test('总体进度条合计单调，文字百分比与进度条值一致且未完成不报 100%', () => {
  let previous = 0;
  for (let done = 1; done < 378; done += 1) {
    const pass = done <= 189 ? 'image' : 'mask';
    const view = describeReplaceProgress({ phase: 'rendering', pass, done, total: 378 });
    assert.ok(view.bar);
    assert.ok(view.bar.value >= previous, `进度回退: ${done}`);
    assert.ok(view.bar.value < 1000);
    assert.equal(view.percent, '两阶段进度 ' + (view.bar.value / 10).toFixed(1) + '%');
    assert.doesNotMatch(view.percent, / 0\.0%/);
    previous = view.bar.value;
  }
});

test('共享进度条使用原生 progress 与可见阶段标签，每个阶段只播报一次', () => {
  const preparing = renderToStaticMarkup(createElement(RenderProgressView, { startedAt: Date.now(), progress: { phase: 'preparing' } }));
  assert.match(preparing, /<progress aria-labelledby="[^"]+">/);
  assert.doesNotMatch(preparing, /value="/);
  assert.equal((preparing.match(/role="status"/g) ?? []).length, 1);
  assert.match(preparing, />正在准备首帧…</);
  assert.doesNotMatch(preparing, /aria-hidden="true"/);
  assert.doesNotMatch(preparing, /srOnly/);
  assert.match(preparing, /已用 00:00/);

  const rendering = renderToStaticMarkup(createElement(RenderProgressView, {
    startedAt: Date.now(),
    progress: { phase: 'rendering', pass: 'image', done: 3, total: 378 },
  }));
  assert.match(rendering, /<progress aria-labelledby="[^"]+" value="8" max="1000">/);
  assert.match(rendering, /1\/2 · 渲染画面/);
  assert.match(rendering, /画面 3 \/ 189 帧/);
  assert.match(rendering, /两阶段进度 0\.8%/);
  assert.doesNotMatch(rendering, /378 帧/);

  const mask = renderToStaticMarkup(createElement(RenderProgressView, {
    startedAt: Date.now(),
    progress: { phase: 'rendering', pass: 'mask', done: 201, total: 378 },
  }));
  assert.match(mask, /2\/2 · 生成部件索引/);
  assert.match(mask, /部件索引 12 \/ 189 帧/);

  const processing = renderToStaticMarkup(createElement(RenderProgressView, {
    startedAt: Date.now(),
    progress: { phase: 'rendering', pass: 'mask', done: 378, total: 378 },
  }));
  assert.doesNotMatch(processing, /value="/);
  assert.match(processing, /正在处理渲染结果…/);
  assert.match(processing, /部件索引 189 \/ 189 帧/);
  assert.doesNotMatch(processing, /100%|100\.0%/);

  const composing = renderToStaticMarkup(createElement(RenderProgressView, { startedAt: Date.now(), progress: { phase: 'compositing' } }));
  assert.doesNotMatch(composing, /value="/);
  assert.match(composing, /正在合成新镜头…/);
});

class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static last: FakeSocket | undefined;
  readyState = 0;
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: Array<Record<string, unknown>> = [];
  constructor(url: string) {
    this.url = url;
    FakeSocket.last = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
  }
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

test('render.progress 仍按请求 id 定向，旧回调只收数字帧，新回调收到有类型的阶段', async t => {
  const globals = globalThis as unknown as { WebSocket?: unknown; location?: unknown };
  const previous = { WebSocket: globals.WebSocket, location: globals.location };
  t.after(() => {
    if (previous.WebSocket === undefined) delete globals.WebSocket;
    else globals.WebSocket = previous.WebSocket;
    if (previous.location === undefined) delete globals.location;
    else globals.location = previous.location;
  });
  globals.WebSocket = FakeSocket;
  globals.location = { protocol: 'http:', host: '127.0.0.1:5288' };
  const legacy: Array<[number, number]> = [];
  const events: RenderProgress[] = [];
  const pending = rpc<{ ok: boolean }>('model.replace.one', {}, {
    onProgress: (done, total) => legacy.push([done, total]),
    onRenderProgress: progress => events.push(progress),
  });
  await new Promise(resolve => setTimeout(resolve, 5));
  const socket = FakeSocket.last!;
  const request = socket.sent[0];
  assert.equal(request.method, 'model.replace.one');
  socket.emit({ event: 'render.progress', id: 'another-request', phase: 'rendering', done: 90, total: 100 });
  socket.emit({ event: 'render.progress', id: request.id, done: 5, total: 10 });
  socket.emit({ event: 'render.progress', id: request.id, phase: 'preparing' });
  socket.emit({ event: 'render.progress', id: request.id, phase: 'rendering', pass: 'image', done: 3, total: 10 });
  socket.emit({ event: 'render.progress', id: request.id, phase: 'compositing' });
  socket.emit({ id: request.id, ok: true, result: { ok: true } });
  assert.deepEqual(await pending, { ok: true });
  assert.deepEqual(legacy, [[5, 10], [3, 10]]);
  assert.deepEqual(events, [
    { done: 5, total: 10 },
    { phase: 'preparing' },
    { phase: 'rendering', pass: 'image', done: 3, total: 10 },
    { phase: 'compositing' },
  ]);

  const aborted = new AbortController();
  const late: RenderProgress[] = [];
  const cancelled = rpc('model.replace.one', {}, {
    signal: aborted.signal,
    onRenderProgress: progress => late.push(progress),
  });
  await new Promise(resolve => setTimeout(resolve, 5));
  const second = FakeSocket.last!;
  second.emit({ event: 'render.progress', id: second.sent[0].id, phase: 'preparing' });
  aborted.abort();
  second.emit({ event: 'render.progress', id: second.sent[0].id, phase: 'compositing' });
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(late, [{ phase: 'preparing' }]);
});
