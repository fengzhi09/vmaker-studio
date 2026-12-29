import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPublish, PublishError, type PublishOptions } from './publish.js';

const QA_ROOT = fileURLToPath(new URL('../../../tmp/xhs-settings/oapi-qa', import.meta.url));
const BASE_NOW = Date.parse('2026-12-23T08:00:00.000Z');
const KEY = 'auth-test-key-123456';

async function scratch(t: TestContext) {
  await mkdir(QA_ROOT, { recursive: true });
  const root = await mkdtemp(join(QA_ROOT, 'run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exportsDir = join(root, 'exports');
  await mkdir(exportsDir, { recursive: true });
  return { root, exportsDir };
}

interface Call { url: string; init: RequestInit }
type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, message: '请求成功', data }), { status, headers: { 'content-type': 'application/json' } });
}

function envelope(code: number, message: string, status = 200, data: unknown = null): Response {
  return new Response(JSON.stringify({ code, message, data }), { status, headers: { 'content-type': 'application/json' } });
}

const QR_PNG = 'data:image/png;base64,' + Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]).toString('base64');

function makeApi(handler: Handler, opts: { exportsDir: string; mediaRoot: string; env?: Record<string, string | undefined>; now?: () => number }) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const normalized = init ?? {};
    calls.push({ url, init: normalized });
    return await handler(url, normalized);
  }) as typeof fetch;
  const env = opts.env ?? { AITOEARN_API_KEY: KEY };
  const api = createPublish({
    exportsDir: opts.exportsDir,
    mediaRoot: opts.mediaRoot,
    fetchImpl,
    now: opts.now ?? (() => BASE_NOW),
    env,
    aitoBaseUrl: 'https://aitoearn.cn',
    xhsBaseUrl: 'http://127.0.0.1:18060',
  });
  return { api, calls, env };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<PublishError> {
  let found: PublishError | undefined;
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof PublishError);
    assert.equal(err.code, code);
    found = err;
    return true;
  });
  return found!;
}

test('publish.auth 无 Key 明确 NOT_CONFIGURED，平台与字段白名单拒绝 xhs/多余字段且不发请求', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const { api, calls } = makeApi(() => { throw new Error('must not fetch'); }, { exportsDir, mediaRoot: root, env: {} });
  await expectCode(api.dispatch('publish.auth.start', { platform: 'youtube' }), 'NOT_CONFIGURED');
  await expectCode(api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-1' }), 'NOT_CONFIGURED');
  await expectCode(api.dispatch('publish.auth.start', { platform: 'xhs' }), 'BAD_REQUEST');
  await expectCode(api.dispatch('publish.auth.status', { platform: 'xhs', sessionId: 'sess-1' }), 'BAD_REQUEST');
  await expectCode(api.dispatch('publish.auth.start', { platform: 'facebook' }), 'BAD_REQUEST');
  await expectCode(api.dispatch('publish.auth.start', { platform: 'youtube', redirectUri: 'https://evil.example' }), 'BAD_REQUEST');
  await expectCode(api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-1', extra: true }), 'BAD_REQUEST');
  await expectCode(api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: '../bad' }), 'BAD_REQUEST');
  assert.equal(calls.length, 0);
});

test('publish.auth.start 使用官方 GET 路径、不传回调参数并只返回最小信息（HTTPS 与内嵌二维码）', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const httpsUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz';
  const calls: Call[] = [];
  const handler: Handler = (url, init) => {
    calls.push({ url, init });
    if (url === 'https://aitoearn.cn/api/v2/channels/accounts/auth/youtube') {
      return jsonResponse({
        url: httpsUrl,
        sessionId: 'sess-yt-001',
        expiresAt: '2026-12-23T08:10:00Z',
        authInstructions: { 'zh-CN': '请在浏览器完成授权', 'en-US': 'Authorize in browser' },
        apiKey: 'should-not-leak',
        extra: 'should-not-leak',
      });
    }
    if (url === 'https://aitoearn.cn/api/v2/channels/accounts/auth/tiktok') {
      return jsonResponse({ url: QR_PNG, sessionId: 'sess-tk-002', expiresAt: '2026-12-23T08:15:00.000Z' });
    }
    throw new Error('unexpected ' + url);
  };
  const { api } = makeApi(handler, { exportsDir, mediaRoot: root });
  const started = await api.dispatch('publish.auth.start', { platform: 'youtube' }) as any;
  assert.deepEqual(started, {
    url: httpsUrl,
    sessionId: 'sess-yt-001',
    expiresAt: '2026-12-23T08:10:00.000Z',
    instruction: '请在浏览器完成授权',
  });
  assert.equal(JSON.stringify(started).includes(KEY), false);
  assert.equal(JSON.stringify(started).includes('should-not-leak'), false);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal((calls[0].init.headers as Record<string, string>)['X-Api-Key'], KEY);
  assert.equal(new URL(calls[0].url).search, '');

  const qrStarted = await api.dispatch('publish.auth.start', { platform: 'tiktok' }) as any;
  assert.deepEqual(qrStarted, { url: QR_PNG, sessionId: 'sess-tk-002', expiresAt: '2026-12-23T08:15:00.000Z' });
});

test('publish.auth.start 接受大于 4KB 的安全内嵌 PNG，仍限制图片上限与 HTTPS 长度且错误不回显上游 Key', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const expiresAt = '2026-12-23T08:10:00Z';
  const pngHeader = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
  const largePngUrl = 'data:image/png;base64,' + Buffer.concat([pngHeader, Buffer.alloc(5000, 0x41)]).toString('base64');
  assert.ok(largePngUrl.length > 4096);
  const startWith = (url: unknown) => makeApi(
    () => jsonResponse({ url, sessionId: 'sess-1', expiresAt, apiKey: KEY }),
    { exportsDir, mediaRoot: root },
  ).api;

  const accepted = await startWith(largePngUrl).dispatch('publish.auth.start', { platform: 'tiktok' }) as any;
  assert.deepEqual(accepted, { url: largePngUrl, sessionId: 'sess-1', expiresAt: new Date(expiresAt).toISOString() });

  const httpsWithin = 'https://accounts.google.com/o/oauth2/v2/auth?state=' + 'a'.repeat(3000);
  assert.ok(httpsWithin.length <= 4096);
  const httpsAccepted = await startWith(httpsWithin).dispatch('publish.auth.start', { platform: 'youtube' }) as any;
  assert.equal(httpsAccepted.url, httpsWithin);

  const httpsTooLong = 'https://accounts.google.com/o/oauth2/v2/auth?state=' + 'a'.repeat(4096);
  assert.ok(httpsTooLong.length > 4096);
  const pngTooLarge = 'data:image/png;base64,' + Buffer.concat([pngHeader, Buffer.alloc(1024 * 1024, 0x41)]).toString('base64');
  const invalidLargePng = 'data:image/png;base64,' + Buffer.alloc(5000, 0x41).toString('base64');
  const badLargeBase64 = 'data:image/png;base64,' + 'A'.repeat(5000);
  const rejected: Array<[string, Promise<unknown>]> = [
    ['httpsTooLong', startWith(httpsTooLong).dispatch('publish.auth.start', { platform: 'youtube' })],
    ['pngTooLarge', startWith(pngTooLarge).dispatch('publish.auth.start', { platform: 'tiktok' })],
    ['invalidLargePng', startWith(invalidLargePng).dispatch('publish.auth.start', { platform: 'tiktok' })],
    ['badLargeBase64', startWith(badLargeBase64).dispatch('publish.auth.start', { platform: 'tiktok' })],
  ];
  for (const [label, promise] of rejected) {
    const err = await expectCode(promise, 'UPSTREAM');
    assert.equal(err.message, 'AiToEarn 平台授权返回的授权地址无效', label);
    assert.equal(err.message.includes(KEY), false, label);
    assert.equal(JSON.stringify({ code: err.code, message: err.message }).includes(KEY), false, label);
  }
});

test('publish.auth.start 拒绝不安全链接、无效会话与有效期、非法响应和上游错误信息', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const badUrls = [
    'http://accounts.google.com/auth',
    'javascript:alert(1)',
    'https://user:pass@accounts.google.com/auth',
    'https://accounts.google.com/qr.png',
    'https://accounts.google.com/qr.webp?x=1',
    'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'),
    'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
    'data:image/png;base64,' + Buffer.from('not a png').toString('base64'),
    'not a url',
  ];
  for (const url of badUrls) {
    const { api } = makeApi(() => jsonResponse({ url, sessionId: 'sess-1', expiresAt: '2026-12-23T08:10:00.000Z' }), { exportsDir, mediaRoot: root });
    const err = await expectCode(api.dispatch('publish.auth.start', { platform: 'youtube' }), 'UPSTREAM');
    assert.equal(err.message.includes(url), false);
    assert.equal(err.message.includes('pass'), false);
  }
  const badPayloads: unknown[] = [
    null,
    { url: 'https://accounts.google.com/auth', sessionId: 'bad/id', expiresAt: '2026-12-23T08:10:00Z' },
    { url: 'https://accounts.google.com/auth', sessionId: 'has space', expiresAt: '2026-12-23T08:10:00Z' },
    { url: 'https://accounts.google.com/auth', sessionId: 'sess-1', expiresAt: '2026-12-23T07:59:59Z' },
    { url: 'https://accounts.google.com/auth', sessionId: 'sess-1', expiresAt: 'not-a-date' },
    { url: 'https://accounts.google.com/auth', sessionId: 'sess-1', expiresAt: '2027-12-23T08:10:00Z' },
  ];
  for (const data of badPayloads) {
    const { api } = makeApi(() => jsonResponse(data), { exportsDir, mediaRoot: root });
    const err = await expectCode(api.dispatch('publish.auth.start', { platform: 'youtube' }), 'UPSTREAM');
    assert.equal(err.message.includes('https://accounts.google.com/auth'), false);
  }
  const upstreamMessage = 'fake key ' + KEY + ' token=secret-upstream';
  const { api: bizApi } = makeApi(() => envelope(401, upstreamMessage), { exportsDir, mediaRoot: root });
  const bizErr = await expectCode(bizApi.dispatch('publish.auth.start', { platform: 'youtube' }), 'UPSTREAM');
  assert.equal(bizErr.message.includes(KEY), false);
  assert.equal(bizErr.message.includes('secret-upstream'), false);
  assert.equal(bizErr.message.includes('fake key'), false);
  const { api: httpApi } = makeApi(() => new Response('', { status: 500 }), { exportsDir, mediaRoot: root });
  const httpErr = await expectCode(httpApi.dispatch('publish.auth.start', { platform: 'youtube' }), 'UPSTREAM');
  assert.equal(httpErr.message.includes('HTTP'), false);

  const { api: instructionApi } = makeApi(() => jsonResponse({
    url: 'https://accounts.google.com/auth',
    sessionId: 'sess-1',
    expiresAt: '2026-12-23T08:10:00Z',
    authInstructions: { 'zh-CN': 'bad\u0000control', 'en-US': 'English only' },
  }), { exportsDir, mediaRoot: root });
  const noInstruction = await instructionApi.dispatch('publish.auth.start', { platform: 'youtube' }) as any;
  assert.deepEqual(Object.keys(noInstruction).sort(), ['expiresAt', 'sessionId', 'url']);
});

test('publish.auth.status 轮询 pending/requiresSelection/completed/failed 且只返回最小状态', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const statuses: Array<Record<string, unknown>> = [
    { status: 'pending', requiresSelection: false, errorCode: 0, accountId: 'acct-1' },
    { status: 'pending', requiresSelection: true },
    { status: 'completed', accounts: [{ accountId: 'acct-1' }], sessionId: 'sess-poll' },
    { status: 'failed', errorCode: 500, message: 'upstream secret detail' },
  ];
  let index = 0;
  const calls: Call[] = [];
  const handler: Handler = (url, init) => {
    calls.push({ url, init });
    if (url === 'https://aitoearn.cn/api/v2/channels/accounts/auth/youtube') {
      return jsonResponse({ url: 'https://accounts.google.com/auth', sessionId: 'sess-poll', expiresAt: '2026-12-23T08:10:00Z' });
    }
    if (url === 'https://aitoearn.cn/api/v2/channels/accounts/auth/youtube/status/sess-poll') {
      const next = statuses[index++];
      return jsonResponse(next);
    }
    throw new Error('unexpected ' + url);
  };
  const { api } = makeApi(handler, { exportsDir, mediaRoot: root });
  await api.dispatch('publish.auth.start', { platform: 'youtube' });
  assert.deepEqual(await api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-poll' }), { status: 'pending' });
  assert.deepEqual(await api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-poll' }), { status: 'pending', requiresSelection: true });
  assert.deepEqual(await api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-poll' }), { status: 'completed' });
  const failed = await api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-poll' }) as any;
  assert.deepEqual(failed, { status: 'failed' });
  assert.equal(JSON.stringify(failed).includes('upstream secret detail'), false);
  const statusCalls = calls.filter(c => c.url.includes('/status/'));
  assert.equal(statusCalls.length, 4);
  for (const call of statusCalls) {
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.redirect, 'error');
    assert.equal((call.init.headers as Record<string, string>)['X-Api-Key'], KEY);
  }
});

test('publish.auth.status 只接受本应用发起且未过期、平台与 Key 匹配的会话', async (t) => {
  const { root, exportsDir } = await scratch(t);
  let clock = BASE_NOW;
  const env: Record<string, string | undefined> = { AITOEARN_API_KEY: KEY };
  const calls: Call[] = [];
  const handler: Handler = (url) => {
    calls.push({ url, init: {} });
    if (url.endsWith('/api/v2/channels/accounts/auth/youtube')) {
      return jsonResponse({ url: 'https://accounts.google.com/auth', sessionId: 'sess-1', expiresAt: '2026-12-23T08:10:00Z' });
    }
    if (url.endsWith('/status/sess-1')) return jsonResponse({ status: 'pending' });
    throw new Error('unexpected ' + url);
  };
  const { api } = makeApi(handler, { exportsDir, mediaRoot: root, env, now: () => clock });

  // 未发起的会话不请求上游
  await expectCode(api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-unknown' }), 'BAD_REQUEST');
  assert.equal(calls.length, 0);

  await api.dispatch('publish.auth.start', { platform: 'youtube' });
  assert.equal(calls.length, 1);

  // 平台不匹配不请求上游
  await expectCode(api.dispatch('publish.auth.status', { platform: 'tiktok', sessionId: 'sess-1' }), 'BAD_REQUEST');
  assert.equal(calls.length, 1);

  // 换 Key 后会话失效且不请求上游
  env.AITOEARN_API_KEY = 'other-key-abcdef';
  await expectCode(api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-1' }), 'BAD_REQUEST');
  assert.equal(calls.length, 1);

  // 恢复原 Key 也不能复用已被判定失效的会话
  env.AITOEARN_API_KEY = KEY;
  await expectCode(api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-1' }), 'BAD_REQUEST');
  assert.equal(calls.length, 1);

  // 过期会话不请求上游
  await api.dispatch('publish.auth.start', { platform: 'youtube' });
  assert.equal(calls.length, 2);
  clock = Date.parse('2026-12-23T08:10:00.000Z');
  await expectCode(api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-1' }), 'BAD_REQUEST');
  assert.equal(calls.length, 2);
});

test('publish.auth.status 上游错误固定文案，非法响应与 sessionId 不匹配均拒绝', async (t) => {
  const { root, exportsDir } = await scratch(t);
  let mode: 'error' | 'http' | 'malformed' | 'mismatch' | 'badSelection' | 'badStatus' = 'malformed';
  const handler: Handler = (url) => {
    if (url.endsWith('/api/v2/channels/accounts/auth/youtube')) {
      return jsonResponse({ url: 'https://accounts.google.com/auth', sessionId: 'sess-1', expiresAt: '2026-12-23T08:10:00Z' });
    }
    if (mode === 'error') return envelope(500, 'secret upstream error ' + KEY);
    if (mode === 'http') return new Response('', { status: 403 });
    if (mode === 'mismatch') return jsonResponse({ status: 'completed', sessionId: 'sess-other' });
    if (mode === 'badSelection') return jsonResponse({ status: 'pending', requiresSelection: 'yes' });
    if (mode === 'badStatus') return jsonResponse({ status: 'weird' });
    return jsonResponse({ unexpected: true });
  };
  const { api } = makeApi(handler, { exportsDir, mediaRoot: root });
  await api.dispatch('publish.auth.start', { platform: 'youtube' });
  for (const next of ['error', 'http'] as const) {
    mode = next;
    const err = await expectCode(api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-1' }), 'UPSTREAM');
    assert.equal(err.message.includes(KEY), false);
    assert.equal(err.message.includes('secret'), false);
    assert.equal(err.message.includes('HTTP'), false);
  }
  for (const next of ['malformed', 'mismatch', 'badSelection', 'badStatus'] as const) {
    mode = next;
    const err = await expectCode(api.dispatch('publish.auth.status', { platform: 'youtube', sessionId: 'sess-1' }), 'UPSTREAM');
    assert.equal(err.message.includes('sess-other'), false);
  }
});
