import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import test from 'node:test';
import { filmChat, FilmLimitError, type Receipt } from './ai-provider.js';
import { listUsage } from './usage.js';

const model = 'MiniMax-M4';
const secret = 'sk-synthetic-offline-key';
const frame = (data: object) => `data: ${JSON.stringify(data)}\r\n\r\n`;
const text = (content: string) => frame({ choices: [{ delta: { content } }] });
const stop = frame({ choices: [{ delta: {}, finish_reason: 'stop' }] });
const done = 'data: [DONE]\n\n';

function simulate(t: test.TestContext, headers: object = { 'content-type': 'text/event-stream; charset=utf-8' }) {
  const controller = new AbortController();
  const receipts: Receipt[] = [];
  const posts: { model: string; stream?: boolean; stream_options?: object; reasoning_split: boolean }[] = [];
  let reservations = 0;
  let body: Iterable<Buffer> | AsyncIterable<Buffer> = [];
  let statusCode = 200;
  let keepAlive: [boolean, number] | undefined;
  t.mock.method(https, 'request', (_url: string, _opts: object, respond: (value: object) => void) => ({
    on() {},
    setSocketKeepAlive(enabled: boolean, ms: number) { keepAlive = [enabled, ms]; },
    end(payload: string) {
      posts.push(JSON.parse(payload));
      respond({
        statusCode, headers,
        destroy() {}, async *[Symbol.asyncIterator]() { yield* body; },
      });
    },
  }));
  const target = {
    root: 'https://api.minimaxi.com', apiKey: secret, modelId: model,
    reserveRequest() { reservations++; }, remainingRequests: () => 22 - reservations,
  };
  return {
    controller, receipts, posts, target, keepAlive: () => keepAlive,
    send(data: string | Iterable<Buffer> | AsyncIterable<Buffer>, status = 200, tool?: Parameters<typeof filmChat>[5]) {
      body = typeof data === 'string' ? [Buffer.from(data)] : data;
      statusCode = status;
      return filmChat(target, controller.signal, r => receipts.push(r), '离线测试', {}, tool);
    },
  };
}

test('M4 跨字节和事件分片只拼正文，末尾回执保留模型、追踪号和用量', async t => {
  const fake = simulate(t);
  const sse = ': ping\r\n\r\n'
    + frame({ model, id: 'id-first', choices: [{ delta: { reasoning_content: secret } }] })
    + text('第一段') + text('。🌊')
    + stop + frame({ trace_id: 'trace-last', choices: [], usage: { total_tokens: 128 } }) + done;
  const result = await fake.send(Array.from(Buffer.from(sse), byte => Buffer.from([byte])));
  assert.equal(result, '第一段。🌊');
  assert.deepEqual(fake.receipts, [{ returnedModel: model, requestId: 'trace-last', tokens: 128 }]);
  assert.equal(fake.posts.length, 1);
  assert.equal(fake.posts[0].stream, true);
  assert.equal(fake.posts[0].reasoning_split, true);
  assert.deepEqual(fake.posts[0].stream_options, { include_usage: true });
  assert.deepEqual(fake.keepAlive(), [true, 15_000]);
});

test('M4 正文在结束块中，忽略末尾重复的 message 和推理字段，保留首块回执', async t => {
  const fake = simulate(t);
  const sse = 'event: message\ndata: {"id":"id-first",\ndata: "choices":[{"delta":{"content":null}}]}\n\n'
    + frame({ model, choices: [{ delta: { content: '成片', reasoning_details: [secret] }, finish_reason: 'stop' }] })
    + frame({ choices: [{ delta: null, message: { content: secret }, finish_reason: 'stop' }], usage: { total_tokens: 9 } })
    + done;
  assert.equal(await fake.send(sse), '成片');
  assert.deepEqual(fake.receipts, [{ returnedModel: model, requestId: 'id-first', tokens: 9 }]);
});

test('M4 也能接收 JSON，Flash 工具调用不请求流式响应', async t => {
  const fake = simulate(t, { 'content-type': 'application/json', 'x-request-id': 'header-123' });
  const json = JSON.stringify({ model, choices: [{ message: { content: '剧本', reasoning_content: secret } }] });
  assert.equal(await fake.send(json), '剧本');
  assert.equal(fake.receipts[0].requestId, 'header-123');
  const tool = { name: 'compose_film', description: '合成', parameters: {} };
  fake.target.modelId = 'MiniMax-M3.1-Flash';
  const call = { type: 'function', function: { name: tool.name, arguments: '{"cuts":[]}' } };
  const edit = JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }] });
  assert.equal(await fake.send(edit, 200, tool), call.function.arguments);
  assert.equal(fake.posts[1].stream, undefined);
  assert.equal(fake.posts[1].stream_options, undefined);
});

test('中途换模型立即停止，回执保留错配模型并过滤凭据', async t => {
  const fake = simulate(t);
  const mismatch = 'MiniMax-M3.1-Flash';
  const sse = frame({ model, choices: [{ delta: { content: '前文' } }] })
    + frame({ model: mismatch, trace_id: secret, choices: [{ delta: { content: secret } }] })
    + frame({ model, choices: [{ finish_reason: 'stop' }] }) + done;
  await assert.rejects(fake.send(sse), /模型与请求不符/);
  assert.equal(fake.receipts[0].returnedModel, mismatch);
  assert.equal(fake.receipts[0].requestId, undefined);
  assert.equal(fake.target.remainingRequests(), 21);
  assert.equal(fake.posts.length, 1);
});

test('截断保留 FilmLimitError 和用量，等待明确续做', async t => {
  const fake = simulate(t);
  const length = frame({ choices: [{ finish_reason: 'length' }] });
  await assert.rejects(fake.send(text('半句') + length + frame({ usage: { total_tokens: 500 } }) + done), FilmLimitError);
  assert.equal(fake.receipts[0].tokens, 500);
  await assert.rejects(fake.send(length), FilmLimitError);
  assert.equal(fake.posts.length, 2);
});

test('拒绝缺少结束信号、业务错误、畸形消息、凭据与内嵌思维，错误不回显响应正文', async t => {
  const fake = simulate(t);
  const invalid = [
    text('前半段'), text('前半段') + done, text('前半段') + stop,
    text('前文') + frame({ choices: [{ finish_reason: 'content_filter' }] }) + done,
    text('前文') + stop + text('后文') + done,
    frame({ choices: [{ delta: { content: secret } }, { delta: {} }] }) + stop + done,
    frame({ choices: [{ delta: { content: [secret] } }] }) + stop + done,
    frame({ error: { message: secret } }) + text('后文') + stop + done,
    frame({ base_resp: { status_code: 1004, status_msg: secret } }) + stop + done,
    `event: error\ndata: ${secret}\n\n`, `data: {${secret}\n\n`,
    text('<thi') + text('nk>私密推理</think>') + stop + done,
    text(secret.slice(0, 8)) + text(secret.slice(8)) + stop + done,
  ];
  for (const sse of invalid) {
    await assert.rejects(fake.send(sse), e => e instanceof Error && !e.message.includes(secret) && !e.message.includes('私密推理'));
  }
  assert.equal(fake.posts.length, invalid.length);
  assert.ok(!JSON.stringify(fake.receipts).includes(secret));
});

test('HTTP 限流、网络中断与过大响应均不自动重试', async t => {
  const fake = simulate(t);
  await assert.rejects(fake.send(secret, 429), /HTTP 429/);
  async function* interrupted() {
    yield Buffer.from(text('开头'));
    throw new Error(secret);
  }
  await assert.rejects(fake.send(interrupted()), /网络/);
  await assert.rejects(fake.send([Buffer.alloc(25_000_001)]), /响应过大/);
  assert.equal(fake.posts.length, 3);
});

test('接收中取消与超过 600 秒有独立提示，只有超时触发分批续做', async t => {
  const fake = simulate(t);
  const deadline = new AbortController();
  const timer = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  async function* abort(controller: AbortController) {
    yield Buffer.from(text('开头'));
    controller.abort(new Error(secret));
    yield Buffer.from(stop + done);
  }
  await assert.rejects(fake.send(abort(deadline)), e => e instanceof FilmLimitError && /600 秒/.test(e.message));
  assert.deepEqual(timer.mock.calls[0].arguments, [600_000]);
  timer.mock.restore();
  await assert.rejects(fake.send(abort(fake.controller)), e => e instanceof Error && !(e instanceof FilmLimitError) && /已取消/.test(e.message));
  assert.equal(fake.posts.length, 2);
});

test('流式用量按字段保留最后的累计值，HTTP 错误、截断和中途取消各存一条', async t => {
  const root = await mkdtemp(join(tmpdir(), 'usage-stream-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectId = randomUUID();
  const fake = simulate(t);
  Object.assign(fake.target, { usage: { root, stage: 'director', projectId } });
  const first = frame({ usage: { prompt_tokens: 80, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 47 } } });
  const last = frame({ usage: { completion_tokens: 14, total_tokens: 99 } });
  await fake.send(text('成稿') + first + stop + last + last + done);
  await assert.rejects(fake.send(JSON.stringify({ usage: { total_tokens: 7 } }), 429), /429/);
  await assert.rejects(fake.send(frame({ choices: [{ finish_reason: 'length' }] }) +
    frame({ usage: { completion_tokens: 20, prompt_tokens: -1 } }) + done), FilmLimitError);
  async function* interrupted() {
    yield Buffer.from(first);
    fake.controller.abort();
    yield Buffer.from(stop + done);
  }
  await assert.rejects(fake.send(interrupted()), /取消/);
  const { entries } = await listUsage(root, { projectId });
  assert.equal(entries.length, 4);
  const ok = entries.find(e => e.status === 'ok')!;
  assert.deepEqual([ok.input, ok.cached, ok.output, ok.total], [80, 47, 14, 99]);
  const http = entries.find(e => e.total === 7)!;
  assert.equal(http.status, 'error');
  assert.equal(http.input, undefined);
  assert.equal(http.output, undefined);
  const truncated = entries.find(e => e.output === 20)!;
  assert.equal(truncated.status, 'error');
  assert.equal(truncated.total, undefined);
  assert.equal(truncated.input, undefined);
  assert.equal(entries.find(e => e.status === 'cancelled')?.cached, 47);
});
