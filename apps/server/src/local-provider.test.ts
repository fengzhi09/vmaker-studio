import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import test, { type TestContext } from 'node:test';
import { localChat, localImage, localVoice, type LocalTarget } from './local-provider.js';

type Handler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('vmaker-local-png')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('vmaker-local-jpeg')]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.from('vmaker-local-mp3')]);

async function startServer(t: TestContext, handler: Handler) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('error', () => undefined);
    res.on('error', () => undefined);
    req.on('end', () => {
      Promise.resolve(handler(req, res, Buffer.concat(chunks))).catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
        if (!res.writableEnded) res.end('test handler failed');
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  t.after(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器未监听端口');
  return { base: `http://127.0.0.1:${address.port}`, port: address.port };
}

function sendJson(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length), ...headers });
  res.end(body);
}

function sendBytes(res: ServerResponse, status: number, value: Buffer) {
  res.writeHead(status, { 'content-type': 'image/png', 'content-length': String(value.length) });
  res.end(value);
}

const chatResponse = (content: string) => ({ choices: [{ finish_reason: 'stop', message: { content } }] });

test('本地文本按根地址、/v1 和反代子路径拼接并保留原 usage', async (t) => {
  const calls: Array<{ path: string; auth: string | undefined; body: Record<string, unknown> }> = [];
  let includeUsage = true;
  const usage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17, detail: { reasoning: 2 } };
  const { base } = await startServer(t, (req, res, body) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    calls.push({ path: url.pathname, auth: req.headers.authorization, body: parsed });
    sendJson(res, 200, {
      choices: [{ finish_reason: 'stop', message: { content: '  结果文本  ' } }],
      ...(includeUsage ? { usage } : {}),
    });
  });
  const urls = [
    base, `${base}/`, `${base}/v1`, `${base}/v1/`, `${base}/proxy/v1`, `${base}/proxy`, `${base}/proxy/v1/chat/completions`,
  ];
  const expectedPaths = [
    '/v1/chat/completions', '/v1/chat/completions', '/v1/chat/completions', '/v1/chat/completions',
    '/proxy/v1/chat/completions', '/proxy/v1/chat/completions', '/proxy/v1/chat/completions',
  ];
  const signal = AbortSignal.timeout(5000);
  for (let i = 0; i < urls.length; i += 1) {
    const result = await localChat(
      {
        url: urls[i] as string,
        model: i % 2 ? 'meta-llama/Llama-3.1-8B-Instruct' : 'qwen2.5:14b',
        ...(i > 0 ? { apiKey: `local-key-${i}` } : {}),
      },
      { model: 'ignored-model', system: '你是助手', data: { a: 1 } },
      signal,
    );
    assert.equal(result.answer, '结果文本');
    assert.deepEqual(result.usage, usage);
  }
  assert.deepEqual(calls.map((call) => call.path), expectedPaths);
  assert.equal(calls[0]?.auth, undefined);
  assert.equal(calls[1]?.auth, 'Bearer local-key-1');
  assert.equal(calls[0]?.body.model, 'qwen2.5:14b');
  assert.deepEqual(calls[0]?.body.messages, [
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '{"a":1}' },
  ]);
  assert.equal('tools' in (calls[0]?.body ?? {}), false);
  assert.equal(calls[1]?.body.model, 'meta-llama/Llama-3.1-8B-Instruct');
  assert.ok(!JSON.stringify(calls[1]?.body).includes('local-key-1'));

  includeUsage = false;
  const noUsage = await localChat({ url: base, model: 'qwen2.5:14b' }, { model: 'm', system: 's', data: { b: 2 } }, signal);
  assert.equal(noUsage.answer, '结果文本');
  assert.equal(noUsage.usage, undefined);
  assert.equal(Object.hasOwn(noUsage, 'usage'), false);
});

test('本地文本拒绝非法地址、疑似密钥模型和非法输入，且不发送请求', async (t) => {
  let hits = 0;
  const { base } = await startServer(t, (_req, res) => {
    hits += 1;
    sendJson(res, 200, chatResponse('不应调用'));
  });
  const signal = AbortSignal.timeout(5000);
  const target = (over: Record<string, unknown> = {}) => ({ url: base, model: 'qwen2.5:14b', ...over }) as LocalTarget;
  const input = { model: 'm', system: 's', data: { a: 1 } };
  const badUrls = [
    'ftp://127.0.0.1:1234', 'not-a-url', 'http://user:pass@127.0.0.1:1234',
    'http://user@127.0.0.1:1234', 'http://@127.0.0.1:1234', 'http://127.0.0.1:1234/?x=1',
    'http://127.0.0.1:1234/v1?', 'http://127.0.0.1:1234/v1#hash', 'http://127.0.0.1:1234/a b',
    `http://127.0.0.1:1234/${'a'.repeat(1100)}`,
  ];
  for (const url of badUrls) {
    await assert.rejects(localChat(target({ url }), input, signal), /地址/, url);
  }
  for (const model of ['sk-secret-123456', 'api-key-abc', 'key-abc', 'Bearer token']) {
    await assert.rejects(localChat(target({ model }), input, signal), /模型名/, model);
  }
  await assert.rejects(localChat(target({ model: 'samekey', apiKey: 'samekey' }), input, signal), /模型名/);
  await assert.rejects(localChat(target({ timeoutMs: 0 }), input, signal), /超时设置/);
  await assert.rejects(localChat(target({ timeoutMs: 700_000 }), input, signal), /超时设置/);
  await assert.rejects(localChat(target({ model: '' }), { ...input, model: '' }, signal), /模型未配置/);
  const badInputs: unknown[] = [
    { ...input, system: 5 },
    { ...input, data: null },
    { ...input, data: [] },
    { ...input, tool: { name: 'bad name', description: 'd', parameters: {} } },
    { ...input, tool: { name: 'ok_tool', description: 'd', parameters: [] } },
    { ...input, images: ['data:image/jpeg;base64,abc'] },
    { ...input, images: [''] },
    { ...input, images: 'bad' },
  ];
  for (const bad of badInputs) {
    await assert.rejects(localChat(target(), bad as Parameters<typeof localChat>[1], signal));
  }
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(localChat(target(), input, preAborted.signal), /取消/);
  assert.equal(hits, 0);
});

test('本地文本图片审核请求携带 base64 图片', async (t) => {
  let captured: Record<string, unknown> | undefined;
  const { base } = await startServer(t, (_req, res, body) => {
    captured = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    sendJson(res, 200, chatResponse('已审核'));
  });
  const image = Buffer.from('fake-jpeg-bytes').toString('base64');
  const result = await localChat(
    { url: base, model: 'vision-local', apiKey: 'vision-key' },
    { model: 'm', system: '审图', data: { id: 1 }, images: [image, image] },
    AbortSignal.timeout(5000),
  );
  assert.equal(result.answer, '已审核');
  const messages = captured?.messages as Array<{ role: string; content: unknown }>;
  assert.deepEqual(messages[1]?.content, [
    { type: 'text', text: '{"id":1}' },
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}` } },
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}` } },
  ]);
});

test('本地工具模式只回传对应函数的参数字符串', async (t) => {
  let mode = 'ok';
  let captured: Record<string, unknown> | undefined;
  const { base } = await startServer(t, (_req, res, body) => {
    captured = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    if (mode === 'ok') {
      return sendJson(res, 200, {
        choices: [{
          finish_reason: 'tool_calls',
          message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'propose_edit', arguments: ' {"title":"新标题"} ' } }] },
        }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      });
    }
    if (mode === 'legacy') {
      return sendJson(res, 200, { choices: [{ finish_reason: 'function_call', message: { function_call: { name: 'propose_edit', arguments: '{"a":2}' } } }] });
    }
    if (mode === 'wrong') {
      return sendJson(res, 200, { choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ function: { name: 'other', arguments: '{}' } }] } }] });
    }
    if (mode === 'two') {
      return sendJson(res, 200, {
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            tool_calls: [
              { function: { name: 'propose_edit', arguments: '{}' } },
              { function: { name: 'propose_edit', arguments: '{}' } },
            ],
          },
        }],
      });
    }
    if (mode === 'content') return sendJson(res, 200, chatResponse('普通文本'));
    if (mode === 'length') {
      return sendJson(res, 200, {
        choices: [{ finish_reason: 'length', message: { tool_calls: [{ function: { name: 'propose_edit', arguments: '{}' } }] } }],
      });
    }
    return sendJson(res, 200, { choices: [] });
  });
  const signal = AbortSignal.timeout(5000);
  const target: LocalTarget = { url: base, model: 'tool-local' };
  const tool = { name: 'propose_edit', description: '提议修改', parameters: { type: 'object', properties: { title: { type: 'string' } } } };
  const input = { model: 'm', system: 's', data: { q: 1 }, tool };
  const result = await localChat(target, input, signal);
  assert.equal(result.answer, '{"title":"新标题"}');
  assert.deepEqual(result.usage, { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 });
  assert.deepEqual(captured?.tools, [{ type: 'function', function: tool }]);

  mode = 'legacy';
  assert.equal((await localChat(target, input, signal)).answer, '{"a":2}');
  const failures: Array<[string, RegExp]> = [
    ['wrong', /工具调用/], ['two', /工具调用/], ['content', /工具调用/], ['length', /长度/], ['empty', /结构/],
  ];
  for (const [next, pattern] of failures) {
    mode = next;
    await assert.rejects(localChat(target, input, signal), pattern);
  }
});

test('本地文本错误含限流区分且脱敏，不自动重试', async (t) => {
  const secret = 'local-secret-key-987654';
  let hits = 0;
  let mode = '429';
  const { base } = await startServer(t, (_req, res) => {
    hits += 1;
    if (mode === '429') return sendJson(res, 429, { error: { message: `too many requests ${secret}` } });
    if (mode === '400') return sendJson(res, 400, { error: { message: `invalid credential ${secret} Bearer ${secret}` } });
    if (mode === '401') return sendJson(res, 401, { error: 'unauthorized' });
    if (mode === '503') return sendJson(res, 503, { error: `overloaded ${secret}` });
    return sendJson(res, 200, chatResponse('ok'));
  });
  const target: LocalTarget = { url: `${base}/v1`, model: 'local-model', apiKey: secret };
  const input = { model: 'm', system: 's', data: { a: 1 } };
  const signal = AbortSignal.timeout(5000);
  mode = '429';
  await assert.rejects(localChat(target, input, signal), (error: Error) => /限流/.test(error.message) && !error.message.includes(secret) && /429/.test(error.message));
  mode = '400';
  await assert.rejects(localChat(target, input, signal), (error: Error) => /HTTP 400/.test(error.message) && !error.message.includes(secret) && error.message.includes('***'));
  mode = '401';
  await assert.rejects(localChat(target, input, signal), /密钥无效/);
  mode = '503';
  await assert.rejects(localChat(target, input, signal), (error: Error) => /不可用/.test(error.message) && !error.message.includes(secret));
  assert.equal(hits, 4);
});

test('本地文本有界超时、拒绝重定向、拒绝超大响应并支持取消', async (t) => {
  let hits = 0;
  let mode = 'hang';
  const { base } = await startServer(t, (_req, res) => {
    hits += 1;
    if (mode === 'hang') return;
    if (mode === 'redirect') {
      res.writeHead(302, { location: '/v1/chat/completions' });
      res.end();
      return;
    }
    if (mode === 'oversize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const chunk = Buffer.alloc(1024 * 1024, 0x20);
      for (let i = 0; i < 6; i += 1) res.write(chunk);
      res.end();
    }
  });
  const signal = AbortSignal.timeout(5000);
  const input = { model: 'm', system: 's', data: { a: 1 } };
  mode = 'hang';
  await assert.rejects(localChat({ url: base, model: 'local', timeoutMs: 60 }, input, signal), /超时/);
  mode = 'redirect';
  await assert.rejects(localChat({ url: base, model: 'local' }, input, signal), /重定向/);
  mode = 'oversize';
  await assert.rejects(localChat({ url: base, model: 'local' }, input, signal), /响应过大/);
  mode = 'hang';
  const controller = new AbortController();
  const pending = localChat({ url: base, model: 'local' }, input, controller.signal);
  setTimeout(() => controller.abort(), 40);
  await assert.rejects(pending, /取消/);
  assert.equal(hits, 4);
});

test('本地生图使用 b64_json 并拒绝外链下载与异常结果', async (t) => {
  let hits = 0;
  let externalHits = 0;
  let mode = 'ok';
  let captured: { headers: IncomingMessage['headers']; body: Record<string, unknown> } | undefined;
  const other = await startServer(t, (_req, res) => {
    externalHits += 1;
    sendBytes(res, 200, PNG);
  });
  const secret = 'image-secret-key-12345';
  const { base } = await startServer(t, (req, res, body) => {
    hits += 1;
    captured = { headers: req.headers, body: JSON.parse(body.toString('utf8')) as Record<string, unknown> };
    if (mode === 'ok') {
      return sendJson(res, 200, {
        data: [{ b64_json: PNG.toString('base64'), url: `${other.base}/should-not-download.png` }],
        usage: { total_tokens: 9 },
      });
    }
    if (mode === 'url') return sendJson(res, 200, { data: [{ url: `${other.base}/secret.png` }] });
    if (mode === 'item-error') return sendJson(res, 200, { data: [{ error: { code: 'bad', message: `failed ${secret}` } }] });
    if (mode === 'bad-b64') return sendJson(res, 200, { data: [{ b64_json: '!!!' }] });
    if (mode === 'not-image') return sendJson(res, 200, { data: [{ b64_json: Buffer.from('not an image').toString('base64') }] });
    return sendJson(res, 200, { error: { message: `upstream ${secret}` } });
  });
  const target: LocalTarget = { url: `${base}/v1`, model: 'local-image', apiKey: secret };
  const signal = AbortSignal.timeout(5000);
  const result = await localImage(target, { prompt: '  一只猫  ', size: '1024x1024', images: [] }, signal);
  assert.deepEqual(result, PNG);
  assert.deepEqual(captured?.body, { model: 'local-image', prompt: '一只猫', n: 1, size: '1024x1024', response_format: 'b64_json' });
  assert.equal(captured?.headers.authorization, `Bearer ${secret}`);
  assert.equal(externalHits, 0);

  mode = 'url';
  await assert.rejects(localImage(target, { prompt: '猫', size: '1024x1024', images: [] }, signal), /外链/);
  assert.equal(externalHits, 0);
  mode = 'item-error';
  await assert.rejects(
    localImage(target, { prompt: '猫', size: '1024x1024', images: [] }, signal),
    (error: Error) => /生图失败/.test(error.message) && !error.message.includes(secret),
  );
  mode = 'bad-b64';
  await assert.rejects(localImage(target, { prompt: '猫', size: '1024x1024', images: [] }, signal), /base64/);
  mode = 'not-image';
  await assert.rejects(localImage(target, { prompt: '猫', size: '1024x1024', images: [] }, signal), /有效图片/);
  mode = 'envelope';
  await assert.rejects(
    localImage(target, { prompt: '猫', size: '1024x1024', images: [] }, signal),
    (error: Error) => /失败/.test(error.message) && !error.message.includes(secret),
  );
  assert.equal(hits, 6);
  assert.equal(externalHits, 0);
});

test('本地生图校验提示词、尺寸和参考图，不发送非法请求', async (t) => {
  let hits = 0;
  const { base } = await startServer(t, (_req, res) => {
    hits += 1;
    sendJson(res, 200, { data: [{ b64_json: PNG.toString('base64') }] });
  });
  const signal = AbortSignal.timeout(5000);
  const target: LocalTarget = { url: base, model: 'local-image' };
  const ok = { prompt: '猫', size: '512x512', images: [] as { mime: string; bytes: Buffer }[] };
  await assert.rejects(localImage(target, { ...ok, prompt: '   ' }, signal));
  await assert.rejects(localImage(target, { ...ok, prompt: '字'.repeat(1501) }, signal));
  for (const size of ['', '10x', '0x10', '1024*1024', '20000x10', '1024X1024']) {
    await assert.rejects(localImage(target, { ...ok, size }, signal), /尺寸/, size);
  }
  const badImages: unknown[] = [
    [{ mime: 'image/gif', bytes: PNG }],
    [{ mime: 'image/png', bytes: Buffer.alloc(0) }],
    [{ mime: 'image/png', bytes: 'not-buffer' }],
  ];
  for (const images of badImages) {
    await assert.rejects(localImage(target, { ...ok, images: images as { mime: string; bytes: Buffer }[] }, signal));
  }
  await assert.rejects(localImage({ ...target, model: 'sk-image-secret' }, ok, signal), /模型名/);
  assert.equal(hits, 0);
});

test('本地图片编辑走 multipart 并上传参考图', async (t) => {
  const captured: Array<{ headers: IncomingMessage['headers']; body: Buffer }> = [];
  let reply = JPEG;
  const { base } = await startServer(t, (req, res, body) => {
    captured.push({ headers: req.headers, body });
    sendJson(res, 200, { data: [{ b64_json: reply.toString('base64') }] });
  });
  const signal = AbortSignal.timeout(5000);
  const target: LocalTarget = { url: base, model: 'local-edit', apiKey: 'edit-key' };
  const single = await localImage(target, {
    prompt: '换成蓝色', size: '768x768', images: [{ mime: 'image/png', bytes: PNG }],
  }, signal);
  assert.deepEqual(single, JPEG);
  const first = captured[0];
  assert.ok(first);
  const contentType = String(first.headers['content-type']);
  assert.match(contentType, /^multipart\/form-data; boundary=/);
  const boundary = contentType.split('boundary=')[1];
  assert.ok(boundary);
  assert.equal(first.headers.authorization, 'Bearer edit-key');
  const raw = first.body.toString('latin1');
  assert.ok(raw.includes(`--${boundary}\r\n`));
  assert.ok(raw.endsWith(`--${boundary}--\r\n`));
  assert.ok(first.body.includes(Buffer.from('Content-Disposition: form-data; name="model"\r\n\r\nlocal-edit\r\n')));
  assert.ok(first.body.includes(Buffer.from('Content-Disposition: form-data; name="prompt"\r\n\r\n换成蓝色\r\n', 'utf8')));
  assert.ok(first.body.includes(Buffer.from('Content-Disposition: form-data; name="size"\r\n\r\n768x768\r\n')));
  assert.ok(first.body.includes(Buffer.from('Content-Disposition: form-data; name="n"\r\n\r\n1\r\n')));
  assert.ok(first.body.includes(Buffer.from('Content-Disposition: form-data; name="response_format"\r\n\r\nb64_json\r\n')));
  assert.ok(first.body.includes(Buffer.from('Content-Disposition: form-data; name="image"; filename="image-0.png"\r\nContent-Type: image/png\r\n\r\n')));
  assert.ok(first.body.includes(PNG));

  reply = PNG;
  const multiple = await localImage(target, {
    prompt: '合并', size: '1024x1024', images: [
      { mime: 'image/png', bytes: PNG }, { mime: 'image/jpeg', bytes: JPEG },
    ],
  }, signal);
  assert.deepEqual(multiple, PNG);
  const second = captured[1];
  assert.ok(second);
  assert.equal(second.body.toString('latin1').split('name="image[]"').length - 1, 2);
  assert.ok(second.body.includes(Buffer.from('; filename="image-0.png"\r\nContent-Type: image/png\r\n\r\n')));
  assert.ok(second.body.includes(Buffer.from('; filename="image-1.jpg"\r\nContent-Type: image/jpeg\r\n\r\n')));
  assert.ok(second.body.includes(JPEG));
});

test('本地语音要求 MP3 并使用配置的默认音色', async (t) => {
  const captured: Array<{ headers: IncomingMessage['headers']; body: Record<string, unknown>; path: string }> = [];
  let mode = 'ok';
  const secret = 'voice-secret-key-12345';
  const { base } = await startServer(t, (req, res, body) => {
    const url = new URL(req.url ?? '/', 'http://local');
    captured.push({ headers: req.headers, body: JSON.parse(body.toString('utf8')) as Record<string, unknown>, path: url.pathname });
    if (mode === 'ok') {
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(MP3.length) });
      res.end(MP3);
      return;
    }
    if (mode === 'wav') {
      const bytes = Buffer.from('RIFF0000WAVE');
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(bytes.length) });
      res.end(bytes);
      return;
    }
    if (mode === 'json200') return sendJson(res, 200, { error: { message: `bad voice ${secret}` } });
    return sendJson(res, 429, { error: { message: `limit ${secret}` } });
  });
  const signal = AbortSignal.timeout(5000);
  const target: LocalTarget = { url: base, model: 'local-tts', apiKey: secret, voice: 'zh-local-voice' };
  const audio = await localVoice(target, { text: '  你好  ', voice: 'male-qn-qingse', speed: 1.2 }, signal);
  assert.deepEqual(audio, MP3);
  assert.equal(captured[0]?.path, '/v1/audio/speech');
  assert.equal(captured[0]?.headers.authorization, `Bearer ${secret}`);
  assert.deepEqual(captured[0]?.body, { model: 'local-tts', input: '你好', voice: 'zh-local-voice', speed: 1.2, response_format: 'mp3' });

  await localVoice(target, { text: '你好', voice: 'female-1', speed: 1 }, signal);
  assert.equal(captured[1]?.body.voice, 'female-1');
  await localVoice({ url: base, model: 'local-tts' }, { text: '你好', voice: 'male-qn-qingse', speed: 1 }, signal);
  assert.equal(captured[2]?.body.voice, 'male-qn-qingse');

  mode = 'wav';
  await assert.rejects(localVoice(target, { text: '你好', voice: 'male-qn-qingse', speed: 1 }, signal), /MP3/);
  mode = 'json200';
  await assert.rejects(
    localVoice(target, { text: '你好', voice: 'male-qn-qingse', speed: 1 }, signal),
    (error: Error) => /失败/.test(error.message) && !error.message.includes(secret),
  );
  mode = '429';
  await assert.rejects(
    localVoice(target, { text: '你好', voice: 'male-qn-qingse', speed: 1 }, signal),
    (error: Error) => /限流/.test(error.message) && !error.message.includes(secret),
  );
});

test('本地语音校验文本、语速、音色和模型，不发非法请求', async (t) => {
  let hits = 0;
  const { base } = await startServer(t, (_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(MP3.length) });
    res.end(MP3);
  });
  const signal = AbortSignal.timeout(5000);
  const target: LocalTarget = { url: base, model: 'local-tts' };
  const ok = { text: '你好', voice: 'alloy', speed: 1 };
  const bad: Array<[unknown, unknown]> = [
    [target, { ...ok, text: '' }],
    [target, { ...ok, text: '字'.repeat(5001) }],
    [target, { ...ok, speed: 0.4 }],
    [target, { ...ok, speed: 2.5 }],
    [target, { ...ok, speed: Number.NaN }],
    [target, { ...ok, voice: 'x'.repeat(101) }],
    [{ ...target, voice: 'bad\u0000voice' }, ok],
    [{ ...target, model: 'sk-tts-secret' }, ok],
  ];
  for (const [tgt, input] of bad) {
    await assert.rejects(localVoice(tgt as LocalTarget, input as Parameters<typeof localVoice>[1], signal));
  }
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(localImage(target, { prompt: '猫', size: '512x512', images: [] }, preAborted.signal), /取消/);
  await assert.rejects(localVoice({ ...target, url: 'ftp://127.0.0.1/tts' }, ok, signal), /地址/);
  assert.equal(hits, 0);
});

function makeWav(seconds = 0.2, sampleRate = 24000): Buffer {
  const samples = Math.max(1, Math.floor(sampleRate * seconds));
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    data.writeInt16LE(Math.round(Math.sin((i / sampleRate) * Math.PI * 2 * 440) * 12000), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function mp3DurationSeconds(bytes: Buffer): number {
  const decoded = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
    '-f', 's16le', '-ac', '1', '-ar', '44100', 'pipe:1',
  ], { input: bytes, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(decoded.status, 0, String(decoded.stderr));
  const duration = decoded.stdout.length / 2 / 44100;
  assert.ok(Number.isFinite(duration) && duration > 0, '无法解码 MP3 时长');
  return duration;
}

const FFMPEG_AVAILABLE = spawnSync('ffmpeg', ['-version']).status === 0;

test('OmniVoice 发送中文 WAV 请求并转成 MP3，默认音色映射到本地默认', { skip: !FFMPEG_AVAILABLE }, async (t) => {
  const captured: Array<{ headers: IncomingMessage['headers']; body: Record<string, unknown>; path: string }> = [];
  const SECRET = 'omni-secret-key-54321';
  const wav = makeWav();
  let mode = 'ok';
  const { base } = await startServer(t, (req, res, body) => {
    const url = new URL(req.url ?? '/', 'http://local');
    captured.push({ headers: req.headers, body: JSON.parse(body.toString('utf8')) as Record<string, unknown>, path: url.pathname });
    if (mode === 'ok') {
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(wav.length) });
      res.end(wav);
      return;
    }
    if (mode === 'json200') return sendJson(res, 200, { error: { message: `bad voice ${SECRET}` } });
    if (mode === '429') return sendJson(res, 429, { error: { message: `limit ${SECRET}` } });
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(Buffer.from('not-a-wav'));
  });
  const signal = AbortSignal.timeout(10_000);
  const target: LocalTarget = { url: `${base}/v1`, model: 'omnivoice', apiKey: SECRET };
  const first = await localVoice(target, { text: '  你好世界  ', voice: 'male-qn-qingse', speed: 1 }, signal);
  assert.equal(first.subarray(0, 3).toString('ascii'), 'ID3');
  assert.equal(captured[0]?.path, '/v1/audio/speech');
  assert.equal(captured[0]?.headers.authorization, `Bearer ${SECRET}`);
  assert.deepEqual(captured[0]?.body, {
    model: 'omnivoice', input: '你好世界', voice: 'zh-m-youth-1', language: 'Chinese', seed: 42, response_format: 'wav',
  });

  await localVoice(target, { text: 'Hello there', voice: 'en-f-teen-4', speed: 1 }, signal);
  assert.equal(captured[1]?.body.voice, 'en-f-teen-4');
  assert.equal(captured[1]?.body.language, 'English');

  await localVoice({ ...target, voice: 'zh-f-senior-2' }, { text: '你好', voice: 'male-qn-qingse', speed: 1 }, signal);
  assert.equal(captured[2]?.body.voice, 'zh-f-senior-2');
  assert.equal(captured[2]?.body.language, 'Chinese');

  await localVoice(target, { text: '自定义音色中文', voice: 'my-custom-voice', speed: 1 }, signal);
  assert.equal(captured[3]?.body.language, 'Chinese');
  await localVoice(target, { text: 'custom voice english', voice: 'my-custom-voice', speed: 1 }, signal);
  assert.equal(captured[4]?.body.language, 'English');

  mode = 'json200';
  await assert.rejects(
    localVoice(target, { text: '你好', voice: 'zh-m-youth-1', speed: 1 }, signal),
    (error: Error) => /失败/.test(error.message) && !error.message.includes(SECRET),
  );
  mode = '429';
  await assert.rejects(
    localVoice(target, { text: '你好', voice: 'zh-m-youth-1', speed: 1 }, signal),
    (error: Error) => /限流/.test(error.message) && !error.message.includes(SECRET),
  );
  mode = 'not-wav';
  await assert.rejects(localVoice(target, { text: '你好', voice: 'zh-m-youth-1', speed: 1 }, signal), /WAV/);

  // 兼容流式 WAV（RIFF/data 块长度为 0xFFFFFFFF 哨兵值）
  mode = 'ok';
  const savedWav = Buffer.from(wav);
  wav.writeUInt32LE(0xffffffff, 4);
  wav.writeUInt32LE(0xffffffff, 40);
  const streamed = await localVoice(target, { text: '流式测试', voice: 'zh-m-youth-1', speed: 1 }, signal);
  assert.equal(streamed.subarray(0, 3).toString('ascii'), 'ID3');
  wav.set(savedWav);
});

test('OmniVoice 语速通过 atempo 应用并限制超长 WAV 与异常响应', { skip: !FFMPEG_AVAILABLE }, async (t) => {
  const wav = makeWav(1);
  let mode = 'ok';
  const { base } = await startServer(t, (_req, res, _body) => {
    if (mode === 'ok') {
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(wav.length) });
      res.end(wav);
      return;
    }
    if (mode === 'too-long') {
      const header = Buffer.alloc(44);
      header.write('RIFF', 0);
      header.writeUInt32LE(36 + 1000, 4);
      header.write('WAVE', 8);
      header.write('fmt ', 12);
      header.writeUInt32LE(16, 16);
      header.writeUInt16LE(1, 20);
      header.writeUInt16LE(1, 22);
      header.writeUInt32LE(1, 24);
      header.writeUInt32LE(1, 28);
      header.writeUInt16LE(1, 32);
      header.writeUInt16LE(8, 34);
      header.write('data', 36);
      header.writeUInt32LE(1000, 40);
      const long = Buffer.concat([header, Buffer.alloc(1000)]);
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(long.length) });
      res.end(long);
    }
  });
  const signal = AbortSignal.timeout(10_000);
  const target: LocalTarget = { url: base, model: 'omnivoice' };
  const normal = await localVoice(target, { text: '你好', voice: 'zh-m-youth-1', speed: 1 }, signal);
  const fast = await localVoice(target, { text: '你好', voice: 'zh-m-youth-1', speed: 2 }, signal);
  const normalSec = mp3DurationSeconds(normal);
  const fastSec = mp3DurationSeconds(fast);
  assert.ok(Math.abs(normalSec - 1) < 0.2, `语速 1 时长异常：${normalSec}`);
  assert.ok(fastSec > 0.3 && fastSec < normalSec * 0.75, `语速 2 未缩短：${fastSec} vs ${normalSec}`);
  mode = 'too-long';
  await assert.rejects(localVoice(target, { text: '你好', voice: 'zh-m-youth-1', speed: 1 }, signal), /超过 600 秒/);
});

test('OmniVoice 有界超时、取消与非法输入不发送请求', { skip: !FFMPEG_AVAILABLE }, async (t) => {
  let hits = 0;
  const { base } = await startServer(t, (_req, res) => {
    hits += 1;
    // 故意不响应以触发超时
    void res;
  });
  const signal = AbortSignal.timeout(5000);
  const target: LocalTarget = { url: base, model: 'omnivoice', timeoutMs: 60 };
  await assert.rejects(localVoice(target, { text: '你好', voice: 'zh-m-youth-1', speed: 1 }, signal), /超时/);
  assert.equal(hits, 1);
  const controller = new AbortController();
  const pending = localVoice({ ...target, timeoutMs: 5000 }, { text: '你好', voice: 'zh-m-youth-1', speed: 1 }, controller.signal);
  setTimeout(() => controller.abort(), 40);
  await assert.rejects(pending, /取消/);
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(localVoice({ ...target, url: base }, { text: '你好', voice: 'zh-m-youth-1', speed: 1 }, preAborted.signal), /取消/);
  assert.equal(hits, 2);
});
