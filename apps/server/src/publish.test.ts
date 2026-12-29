import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createPublish, PublishError, type PublishOptions } from './publish.js';

const QA_ROOT = fileURLToPath(new URL('../../../tmp/xhs-settings/server-qa', import.meta.url));

async function scratch(t: TestContext) {
  await mkdir(QA_ROOT, { recursive: true });
  const root = await mkdtemp(join(QA_ROOT, 'run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exportsDir = join(root, 'exports');
  await mkdir(exportsDir, { recursive: true });
  return { root, exportsDir };
}

async function makeVideo(t: TestContext, exportsDir: string): Promise<{ id: string; url: string; filePath: string }> {
  const id = randomUUID();
  const bytes = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom', 'latin1'),
    Buffer.alloc(64, 1),
  ]);
  const filePath = join(exportsDir, `${id}.mp4`);
  await writeFile(filePath, bytes);
  t.after(() => rm(filePath, { force: true }));
  return { id, url: `/exports/${id}.mp4`, filePath };
}

interface Call { url: string; init: RequestInit }
type Handler = (url: string, init: RequestInit, body: BodyInit | null | undefined) => Response | Promise<Response>;

function jsonResponse(data: unknown, status = 200, envelope = true): Response {
  const payload = envelope ? { code: 0, message: '请求成功', data } : data;
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function mockFetch(handler: Handler) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const normalized = init ?? {};
    calls.push({ url, init: normalized });
    return await handler(url, normalized, normalized.body);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function baseAccounts(): Response {
  return jsonResponse({
    total: 8,
    list: [
      { id: 'yt_1', type: 'youtube', nickname: '我的 YouTube', status: 1 },
      { id: 'bili_1', type: 'bilibili', account: 'B站账号', status: 1 },
      { id: 'tw_1', type: 'twitter', nickname: 'X 账号', status: 1 },
      { id: 'dy_1', type: 'douyin', nickname: '抖音号', status: 1 },
      { id: 'tk_1', type: 'tiktok', nickname: 'TikTok 账号', status: 1 },
      { id: 'yt_expired', type: 'youtube', nickname: '失效 YouTube', status: 0 },
      { id: 'xhs_should_ignore', type: 'xhs', nickname: 'AiToEarn 小红书', status: 1 },
      { id: 'fb_1', type: 'facebook', nickname: '不支持平台', status: 1 },
    ],
  });
}

function makeApi(handler: Handler, opts: Partial<PublishOptions> & { exportsDir: string; mediaRoot: string }) {
  const mock = mockFetch(handler);
  const api = createPublish({
    exportsDir: opts.exportsDir,
    mediaRoot: opts.mediaRoot,
    fetchImpl: mock.fetchImpl,
    now: opts.now ?? (() => Date.parse('2026-12-23T08:00:00.000Z')),
    env: opts.env ?? {},
    aitoBaseUrl: 'https://aitoearn.cn',
    xhsBaseUrl: opts.xhsBaseUrl ?? 'http://127.0.0.1:18060',
    timeouts: opts.timeouts,
    ...(opts.xhsServiceStart ? { xhsServiceStart: opts.xhsServiceStart } : {}),
    ...(opts.xhsStartAttempts !== undefined ? { xhsStartAttempts: opts.xhsStartAttempts } : {}),
    ...(opts.xhsStartDelayMs !== undefined ? { xhsStartDelayMs: opts.xhsStartDelayMs } : {}),
  });
  return { api, calls: mock.calls };
}

test('未配置时返回空配置且不调用 AiToEarn', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const { api, calls } = makeApi((url) => {
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false);
    throw new Error(`unexpected ${url}`);
  }, { exportsDir, mediaRoot: root });
  const config = await api.dispatch('publish.settings.get', {}) as any;
  assert.deepEqual(config, { configured: false, source: 'none', accounts: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'error');
});

test('保存密钥写入 0600 文件、环境变量优先、清除文件后恢复未配置', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const env: Record<string, string | undefined> = {};
  const handler: Handler = (url, init) => {
    if (url.endsWith('/api/v2/channels/accounts')) {
      assert.equal((init.headers as Record<string, string>)['X-Api-Key'], 'file-key-123456');
      return baseAccounts();
    }
    if (url.endsWith('/api/v1/login/status')) {
      return jsonResponse({ success: true, data: { is_logged_in: true, username: '本机小红' } }, 200, false);
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api } = makeApi(handler, { exportsDir, mediaRoot: root, env });
  const saved = await api.dispatch('publish.settings.save', { apiKey: ' file-key-123456 ' }) as any;
  assert.equal(saved.configured, true);
  assert.equal(saved.source, 'file');
  assert.equal(JSON.stringify(saved).includes('file-key-123456'), false);
  assert.equal(saved.accounts.some((a: any) => a.platform === 'xhs' && a.accountId === 'local' && a.name === '本机小红'), true);
  assert.equal(saved.accounts.some((a: any) => a.platform === 'facebook' || a.accountId === 'xhs_should_ignore' || a.accountId === 'yt_expired'), false);
  assert.equal(saved.accounts.some((a: any) => a.accountId === 'yt_1'), true);
  const filePath = join(root, 'publish-settings.json');
  const info = await stat(filePath);
  assert.equal(info.mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), { apiKey: 'file-key-123456' });

  env.AITOEARN_API_KEY = 'env-key-abcdef';
  const envConfig = await api.dispatch('publish.settings.get', {}) as any;
  assert.equal(envConfig.source, 'env');
  assert.equal(JSON.stringify(envConfig).includes('env-key-abcdef'), false);
  delete env.AITOEARN_API_KEY;

  const cleared = await api.dispatch('publish.settings.save', { apiKey: '' }) as any;
  assert.equal(cleared.configured, false);
  assert.equal(cleared.source, 'none');
  await assert.rejects(() => stat(filePath));
});

test('设置文件为符号链接或损坏时拒绝且不回显密钥', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const filePath = join(root, 'publish-settings.json');
  await writeFile(join(root, 'real.json'), JSON.stringify({ apiKey: 'leak-key-999999' }));
  await symlink(join(root, 'real.json'), filePath);
  const { api } = makeApi(() => { throw new Error('no fetch'); }, { exportsDir, mediaRoot: root });
  await assert.rejects(
    () => api.dispatch('publish.settings.get', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'BAD_REQUEST' && !err.message.includes('leak-key') && !err.message.includes(root),
  );
  await rm(filePath);
  await writeFile(filePath, '{bad json');
  await assert.rejects(() => api.dispatch('publish.settings.get', {}), (err: unknown) => err instanceof PublishError && err.code === 'BAD_REQUEST');
  await assert.rejects(
    () => api.dispatch('publish.settings.save', { apiKey: 'has space' }),
    (err: unknown) => err instanceof PublishError && err.code === 'BAD_REQUEST',
  );
});

test('多平台一次提交：同一 MP4 仅上传一次、单 Flow、小红书独立发布', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  const key = 'aito-key-secret-123456';
  let flowBody: any;
  const handler: Handler = (url, init, body) => {
    if (url === 'https://aitoearn.cn/api/v2/channels/accounts') return baseAccounts();
    if (url === 'https://aitoearn.cn/api/assets/uploadSign') {
      const parsed = JSON.parse(String(body));
      assert.equal(parsed.type, 'publishMedia');
      assert.equal(parsed.size > 12, true);
      return jsonResponse({ id: 'asset_1', path: 'u/v.mp4', url: 'https://assets.aitoearn.cn/u/v.mp4', uploadUrl: 'https://upload.example.test/put?X-Amz-Signature=sign-secret' });
    }
    if (url.startsWith('https://upload.example.test/')) {
      assert.equal(init.method, 'PUT');
      const headers = init.headers as Record<string, string>;
      assert.equal(headers['X-Api-Key'], undefined);
      assert.equal(headers['Content-Type'], 'video/mp4');
      assert.equal((init.body as Uint8Array).length > 12, true);
      return new Response('', { status: 200 });
    }
    if (url === 'https://aitoearn.cn/api/assets/asset_1/confirm') {
      assert.equal(init.method, 'POST');
      assert.equal((init.headers as Record<string, string>)['X-Api-Key'], key);
      return jsonResponse({ id: 'asset_1', url: 'https://assets.aitoearn.cn/u/v.mp4', status: 'confirmed' });
    }
    if (url === 'https://aitoearn.cn/api/v2/channels/publish/flows') {
      flowBody = JSON.parse(String(body));
      return jsonResponse({
        flowId: 'flow-abc-123',
        tasks: [
          { id: 't1', platform: 'youtube', accountId: 'yt_1', status: 0 },
          { id: 't2', platform: 'bilibili', accountId: 'bili_1', status: 1, workLink: 'https://b23.tv/video1' },
          { id: 't3', platform: 'douyin', accountId: 'dy_1', status: 8 },
        ],
      });
    }
    if (url === 'https://aitoearn.cn/api/v2/channels/publish/records/t3/user-action') {
      assert.equal((init.headers as Record<string, string>)['X-Api-Key'], key);
      return jsonResponse({ recordId: 't3', platform: 'douyin', shareId: 's', schemeUrl: 'snssdk://x', shortLink: 'https://aitoearn.cn/s/dy123' });
    }
    if (url === 'http://127.0.0.1:18060/api/v1/login/status') {
      return jsonResponse({ success: true, data: { is_logged_in: true, username: '本机小红' } }, 200, false);
    }
    if (url === 'http://127.0.0.1:18060/api/v1/publish_video') {
      const parsed = JSON.parse(String(body));
      assert.equal(parsed.title, '测试标题');
      assert.equal(parsed.content, '测试正文\n含 AI 生成内容');
      assert.equal(parsed.video, video.filePath);
      assert.equal(parsed.is_ai_generated, true);
      assert.equal(parsed.visibility, '仅自己可见');
      const headers = init.headers as Record<string, string>;
      assert.equal(headers['X-Api-Key'], undefined);
      assert.equal(String(body).includes(key), false);
      return jsonResponse({ success: true, status: 'ok' }, 200, false);
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api, calls } = makeApi(handler, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: key } });
  const requestId = randomUUID();
  const receipt = await api.dispatch('publish.send', {
    url: video.url,
    title: '测试标题',
    body: '测试正文',
    requestId,
    targets: [
      { platform: 'youtube', accountId: 'yt_1', option: { privacyStatus: 'private', containsSyntheticMedia: true } },
      { platform: 'bilibili', accountId: 'bili_1', option: { tid: 138, copyright: 1 } },
      { platform: 'douyin', accountId: 'dy_1', option: { private_status: 0 } },
      { platform: 'xhs', accountId: 'local', option: { is_ai_generated: true, visibility: '仅自己可见' } },
    ],
  }) as any;
  assert.equal(receipt.flowId, 'flow-abc-123');
  assert.equal(receipt.results.length, 4);
  assert.equal(receipt.results[0].status, 'pending');
  assert.equal(receipt.results[1].status, 'success');
  assert.equal(receipt.results[1].url, 'https://b23.tv/video1');
  assert.equal(receipt.results[2].status, 'action');
  assert.equal(receipt.results[2].url, 'https://aitoearn.cn/s/dy123');
  assert.equal(receipt.results[3].status, 'submitted');
  assert.equal(receipt.results[3].platform, 'xhs');
  assert.equal(receipt.results[3].message.includes('已提交'), true);
  assert.equal(receipt.results[3].message.includes('已发布'), false);

  assert.equal(flowBody.content.title, '测试标题');
  assert.equal(flowBody.content.body, '测试正文');
  assert.deepEqual(flowBody.content.media, [{ url: 'https://assets.aitoearn.cn/u/v.mp4' }]);
  assert.equal(flowBody.publishAt, '2026-12-23T08:00:00.000Z');
  assert.equal(flowBody.flowId, requestId);
  assert.deepEqual(flowBody.items, [
    { platform: 'youtube', accountId: 'yt_1', option: { privacyStatus: 'private', containsSyntheticMedia: true } },
    { platform: 'bilibili', accountId: 'bili_1', option: { tid: 138, copyright: 1 } },
    { platform: 'douyin', accountId: 'dy_1', option: { private_status: 0 } },
  ]);
  const signCalls = calls.filter(c => c.url.includes('/api/assets/uploadSign'));
  assert.equal(signCalls.length, 1);
  assert.equal(calls.filter(c => c.url.includes('/publish/flows')).length, 1);
  assert.equal(calls.filter(c => c.url.includes('/publish_video')).length, 1);
  assert.equal(calls.filter(c => c.url.startsWith('https://upload.example.test/')).length, 1);
  for (const call of calls) assert.equal(call.init.redirect, 'error');
  for (const call of calls) {
    if (call.url.startsWith('https://aitoearn.cn/')) {
      assert.equal((call.init.headers as Record<string, string>)['X-Api-Key'], key);
    } else {
      assert.equal(JSON.stringify(call.init.headers ?? {}).includes(key), false);
    }
  }
  assert.equal(JSON.stringify(receipt).includes(key), false);
  assert.equal(JSON.stringify(receipt).includes(root), false);
});

test('uploadFields 模式使用 multipart 表单且不带密钥', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  const key = 'multipart-key-777777';
  let uploaded = false;
  const handler: Handler = (url, init) => {
    if (url === 'https://aitoearn.cn/api/v2/channels/accounts') return baseAccounts();
    if (url === 'https://aitoearn.cn/api/assets/uploadSign') {
      return jsonResponse({
        id: 'asset_2',
        url: 'https://assets.aitoearn.cn/x.mp4',
        uploadUrl: 'https://bucket.example.test/form',
        uploadFields: { key: 'uploads/x.mp4', policy: 'abc', 'x-amz-signature': 'sig-secret' },
      });
    }
    if (url === 'https://bucket.example.test/form') {
      assert.equal(init.method, 'POST');
      assert.equal((init.headers as Record<string, string> | undefined)?.['X-Api-Key'], undefined);
      assert.equal(init.body instanceof FormData, true);
      const form = init.body as FormData;
      assert.equal(form.get('key'), 'uploads/x.mp4');
      assert.equal(form.get('policy'), 'abc');
      assert.equal(form.get('file') instanceof Blob, true);
      uploaded = true;
      return new Response('', { status: 200 });
    }
    if (url === 'https://aitoearn.cn/api/assets/asset_2/confirm') {
      return jsonResponse({ id: 'asset_2', url: 'https://assets.aitoearn.cn/x.mp4' });
    }
    if (url === 'https://aitoearn.cn/api/v2/channels/publish/flows') {
      return jsonResponse({ flowId: 'flow-2', tasks: [{ id: 't1', platform: 'youtube', accountId: 'yt_1', status: 1, workLink: 'https://youtu.be/1' }] });
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api } = makeApi(handler, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: key } });
  const receipt = await api.dispatch('publish.send', {
    url: video.url, title: 't', body: 'b', requestId: randomUUID(),
    targets: [{ platform: 'youtube', accountId: 'yt_1' }],
  }) as any;
  assert.equal(uploaded, true);
  assert.equal(receipt.results[0].status, 'success');
});

test('重复提交与并发提交被拒绝，不重复调用外部接口', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  let releaseFlow: (() => void) | undefined;
  let flowCalls = 0;
  const gate = new Promise<void>(resolve => { releaseFlow = resolve; });
  const handler: Handler = async (url) => {
    if (url === 'https://aitoearn.cn/api/v2/channels/accounts') return baseAccounts();
    if (url === 'https://aitoearn.cn/api/assets/uploadSign') {
      return jsonResponse({ id: 'a', url: 'https://assets.aitoearn.cn/a.mp4', uploadUrl: 'https://upload.example.test/x' });
    }
    if (url.startsWith('https://upload.example.test/')) return new Response('', { status: 200 });
    if (url.endsWith('/confirm')) return jsonResponse({ id: 'a', url: 'https://assets.aitoearn.cn/a.mp4' });
    if (url.endsWith('/publish/flows')) {
      flowCalls += 1;
      await gate;
      return jsonResponse({ flowId: 'flow-dup', tasks: [{ id: 't1', platform: 'youtube', accountId: 'yt_1', status: 0 }] });
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api } = makeApi(handler, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: 'dup-key-123456' } });
  const requestId = randomUUID();
  const params = { url: video.url, title: 't', body: 'b', requestId, targets: [{ platform: 'youtube', accountId: 'yt_1' }] };
  const first = api.dispatch('publish.send', params);
  await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(
    () => api.dispatch('publish.send', { ...params, requestId: randomUUID() }),
    (err: unknown) => err instanceof PublishError && err.code === 'BUSY',
  );
  await assert.rejects(
    () => api.dispatch('publish.send', params),
    (err: unknown) => err instanceof PublishError && ['BUSY', 'DUPLICATE'].includes(err.code),
  );
  releaseFlow?.();
  const receipt = await first as any;
  assert.equal(receipt.flowId, 'flow-dup');
  await assert.rejects(
    () => api.dispatch('publish.send', params),
    (err: unknown) => err instanceof PublishError && err.code === 'DUPLICATE',
  );
  assert.equal(flowCalls, 1);
  await assert.rejects(
    () => api.dispatch('publish.send', { ...params, requestId: 'not-a-uuid' }),
    (err: unknown) => err instanceof PublishError && err.code === 'BAD_REQUEST',
  );
});

test('路径、视频、目标和选项校验拒绝非法输入', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  const emptyId = randomUUID();
  await writeFile(join(exportsDir, `${emptyId}.mp4`), Buffer.alloc(0));
  const badId = randomUUID();
  await writeFile(join(exportsDir, `${badId}.mp4`), Buffer.from('not an mp4 file at all'));
  const linkId = randomUUID();
  await symlink(video.filePath, join(exportsDir, `${linkId}.mp4`));
  const dirId = randomUUID();
  await mkdir(join(exportsDir, `${dirId}.mp4`));
  const handler: Handler = (url) => {
    if (url.endsWith('/api/v2/channels/accounts')) return baseAccounts();
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: true } }, 200, false);
    throw new Error(`unexpected fetch ${url}`);
  };
  const { api, calls } = makeApi(handler, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: 'valid-key-123456' } });
  const base = {
    title: 't', body: 'b', requestId: randomUUID(),
    targets: [{ platform: 'youtube', accountId: 'yt_1' }],
  };
  const badUrls = [
    '/etc/passwd', '/exports/../publish-settings.json', `/exports/${'a'.repeat(8)}-${'a'.repeat(4)}-${'a'.repeat(4)}-${'a'.repeat(4)}-${'a'.repeat(12)}.mp4?x=1`,
    `/exports/${randomUUID()}.mp4`, `/exports/${emptyId}.mp4`, `/exports/${badId}.mp4`,
    `/exports/${linkId}.mp4`, `/exports/${dirId}.mp4`, 'file:///tmp/x.mp4',
  ];
  for (const url of badUrls) {
    await assert.rejects(
      () => api.dispatch('publish.send', { ...base, url }),
      (err: unknown) => err instanceof PublishError && err.code === 'BAD_REQUEST' && !String(err.message).includes(root),
      url,
    );
  }
  await assert.rejects(() => api.dispatch('publish.send', { ...base, url: video.url, targets: [] }), (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.send', {
    ...base, url: video.url,
    targets: [{ platform: 'youtube', accountId: 'yt_1' }, { platform: 'youtube', accountId: 'yt_1' }],
  }), (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.send', { ...base, url: video.url, targets: [{ platform: 'youtube', accountId: 'unknown' }] }),
    (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.send', { ...base, url: video.url, targets: [{ platform: 'youtube', accountId: 'yt_expired' }] }),
    (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.send', { ...base, url: video.url, targets: [{ platform: 'xhs', accountId: 'other' }] }),
    (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.send', { ...base, url: video.url, targets: [{ platform: 'bilibili', accountId: 'bili_1' }] }),
    (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.send', { ...base, url: video.url, targets: [{ platform: 'bilibili', accountId: 'bili_1', option: { copyright: 1 } }] }),
    (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.send', { ...base, url: video.url, targets: [{ platform: 'bilibili', accountId: 'bili_1', option: { tid: 138, copyright: 2 } }] }),
    (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.send', { ...base, url: video.url, targets: [{ platform: 'tiktok', accountId: 'tk_1' }] }),
    (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.send', { ...base, url: video.url, targets: [{ platform: 'tiktok', accountId: 'tk_1', option: { is_aigc: true } }] }),
    (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.send', { ...base, url: video.url, targets: [{ platform: 'douyin', accountId: 'dy_1', option: { private_status: 9 } }] }),
    (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.send', { ...base, url: video.url, targets: [{ platform: 'xhs', accountId: 'local', option: { workLink: 'https://x' } }] }),
    (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  assert.equal(calls.some(c => c.url.includes('uploadSign') || c.url.includes('flows')), false);
});

test('未配置 Key 时 AiToEarn 目标被拒绝，纯小红书仍可提交', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  const handler: Handler = (url) => {
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: true } }, 200, false);
    if (url.endsWith('/api/v1/publish_video')) return jsonResponse({ success: true }, 200, false);
    throw new Error(`unexpected ${url}`);
  };
  const { api } = makeApi(handler, { exportsDir, mediaRoot: root, env: {} });
  await assert.rejects(() => api.dispatch('publish.send', {
    url: video.url, title: 't', body: 'b', requestId: randomUUID(),
    targets: [{ platform: 'youtube', accountId: 'yt_1' }],
  }), (e: unknown) => e instanceof PublishError && e.code === 'NOT_CONFIGURED');
  const receipt = await api.dispatch('publish.send', {
    url: video.url, title: 't', body: 'b', requestId: randomUUID(),
    targets: [{ platform: 'xhs', accountId: 'local' }],
  }) as any;
  assert.equal(receipt.results[0].status, 'submitted');
  assert.equal(receipt.results[0].message.includes('已提交'), true);
  assert.equal(receipt.flowId, undefined);
});

test('单渠道故障不掩盖其它渠道，错误信息不回显密钥/签名/本地路径', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  const key = 'flow-fail-key-555555';
  const handler: Handler = (url) => {
    if (url.endsWith('/api/v2/channels/accounts')) return baseAccounts();
    if (url.endsWith('/api/assets/uploadSign')) {
      return jsonResponse({ id: 'a', url: 'https://assets.aitoearn.cn/a.mp4', uploadUrl: 'https://upload.example.test/x?sig=secret-sig' });
    }
    if (url.startsWith('https://upload.example.test/')) return new Response('', { status: 200 });
    if (url.endsWith('/confirm')) return jsonResponse({ id: 'a', url: 'https://assets.aitoearn.cn/a.mp4' });
    if (url.endsWith('/publish/flows')) {
      return new Response(JSON.stringify({ code: 40001, message: `invalid key ${key} at ${root} sig secret-sig` }), { status: 200 });
    }
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: true } }, 200, false);
    if (url.endsWith('/api/v1/publish_video')) return jsonResponse({ success: true }, 200, false);
    throw new Error(`unexpected ${url}`);
  };
  const { api } = makeApi(handler, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: key } });
  const receipt = await api.dispatch('publish.send', {
    url: video.url, title: 't', body: 'b', requestId: randomUUID(),
    targets: [
      { platform: 'youtube', accountId: 'yt_1' },
      { platform: 'twitter', accountId: 'tw_1' },
      { platform: 'xhs', accountId: 'local' },
    ],
  }) as any;
  const failedAito = receipt.results.filter((r: any) => r.platform !== 'xhs');
  assert.equal(failedAito.every((r: any) => r.status === 'failed'), true);
  assert.equal(receipt.flowId, undefined);
  assert.equal(receipt.results.find((r: any) => r.platform === 'xhs').status, 'submitted');
  const text = JSON.stringify(receipt);
  assert.equal(text.includes(key), false);
  assert.equal(text.includes(root), false);
  assert.equal(text.includes('secret-sig'), false);
});

test('签名上传非 HTTPS 或确认地址不可信时拒绝上传', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  for (const scenario of ['http-upload', 'bad-confirm']) {
    const handler: Handler = (url) => {
      if (url.endsWith('/api/v2/channels/accounts')) return baseAccounts();
      if (url.endsWith('/api/assets/uploadSign')) {
        return jsonResponse({ id: 'a', url: 'https://assets.aitoearn.cn/a.mp4', uploadUrl: scenario === 'http-upload' ? 'http://upload.example.test/x' : 'https://upload.example.test/x' });
      }
      if (url.startsWith('https://upload.example.test/')) return new Response('', { status: 200 });
      if (url.endsWith('/confirm')) return jsonResponse({ id: 'a', url: scenario === 'bad-confirm' ? 'https://evil.example.test/a.mp4' : 'https://assets.aitoearn.cn/a.mp4' });
      if (url.endsWith('/publish/flows')) throw new Error('flow must not be called');
      if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: true } }, 200, false);
      if (url.endsWith('/api/v1/publish_video')) return jsonResponse({ success: true }, 200, false);
      throw new Error(`unexpected ${url}`);
    };
    const { api, calls } = makeApi(handler, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: 'upload-guard-key-1' } });
    const receipt = await api.dispatch('publish.send', {
      url: video.url, title: 't', body: 'b', requestId: randomUUID(),
      targets: [{ platform: 'youtube', accountId: 'yt_1' }, { platform: 'xhs', accountId: 'local' }],
    }) as any;
    assert.equal(receipt.results[0].status, 'failed');
    assert.equal(receipt.results[1].status, 'submitted');
    if (scenario === 'http-upload') assert.equal(calls.some(c => c.url.startsWith('http://upload.example.test')), false);
  }
});

test('小红书未安装/未登录/失败均显式提示且不掩盖 AiToEarn', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  const aitoOk: Handler = (url) => {
    if (url.endsWith('/api/v2/channels/accounts')) return baseAccounts();
    if (url.endsWith('/api/assets/uploadSign')) return jsonResponse({ id: 'a', url: 'https://assets.aitoearn.cn/a.mp4', uploadUrl: 'https://upload.example.test/x' });
    if (url.startsWith('https://upload.example.test/')) return new Response('', { status: 200 });
    if (url.endsWith('/confirm')) return jsonResponse({ id: 'a', url: 'https://assets.aitoearn.cn/a.mp4' });
    if (url.endsWith('/publish/flows')) return jsonResponse({ flowId: 'f-ok', tasks: [{ id: 't', platform: 'youtube', accountId: 'yt_1', status: 1, workLink: 'https://youtu.be/ok' }] });
    throw new Error(`unexpected ${url}`);
  };
  const scenarios: Array<{ name: string; xhs: (url: string) => Response | Promise<Response>; expectStatus: string; expectText: string }> = [
    {
      name: 'unreachable',
      xhs: () => { throw new TypeError('fetch failed'); },
      expectStatus: 'failed', expectText: '未检测到本机小红书服务',
    },
    {
      name: 'not-logged-in',
      xhs: () => jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false),
      expectStatus: 'failed', expectText: '小红书未登录',
    },
    {
      name: 'publish-failed',
      xhs: (url) => url.endsWith('/login/status')
        ? jsonResponse({ success: true, data: { is_logged_in: true } }, 200, false)
        : jsonResponse({ success: false, message: '需要登录' }, 200, false),
      expectStatus: 'failed', expectText: '需要登录',
    },
    {
      name: 'login-check-http-failed',
      xhs: () => new Response('', { status: 500 }),
      expectStatus: 'failed', expectText: '登录状态检查失败',
    },
    {
      name: 'login-check-format-failed',
      xhs: () => jsonResponse({ success: true, data: {} }, 200, false),
      expectStatus: 'failed', expectText: '登录状态检查失败',
    },
    {
      name: 'login-check-blank-mcp',
      xhs: () => new Response('', { status: 200 }),
      expectStatus: 'failed', expectText: '登录状态检查失败',
    },
  ];
  for (const s of scenarios) {
    const handler: Handler = (url) => {
      if (url.startsWith('http://127.0.0.1:18060/')) return s.xhs(url);
      return aitoOk(url, {}, undefined);
    };
    const { api } = makeApi(handler, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: 'xhs-case-key-123' } });
    const receipt = await api.dispatch('publish.send', {
      url: video.url, title: 't', body: 'b', requestId: randomUUID(),
      targets: [{ platform: 'youtube', accountId: 'yt_1' }, { platform: 'xhs', accountId: 'local' }],
    }) as any;
    assert.equal(receipt.results[0].status, 'success', s.name);
    assert.equal(receipt.results[1].status, s.expectStatus, s.name);
    assert.equal(receipt.results[1].message.includes(s.expectText), true, `${s.name}: ${receipt.results[1].message}`);
    if (s.name.startsWith('login-check-')) {
      assert.equal(receipt.results[1].message.includes('未检测到本机小红书服务'), false, s.name);
    }
  }
});

test('publish.status 映射成功/失败/处理中/待操作/未知并只返回 AiToEarn 项', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const key = 'status-key-987654';
  const handler: Handler = (url) => {
    if (url === 'https://aitoearn.cn/api/v2/channels/publish/flows/flow-1') {
      return jsonResponse({
        flowId: 'flow-1',
        tasks: [
          { id: 't1', platform: 'youtube', accountId: 'yt_1', status: 1, workLink: 'https://youtu.be/abc' },
          { id: 't2', platform: 'bilibili', accountId: 'bili_1', status: -1, errorMsg: '投稿失败' },
          { id: 't3', platform: 'douyin', accountId: 'dy_1', status: 8 },
          { id: 't4', platform: 'tiktok', accountId: 'tk_1', status: 0 },
          { id: 't5', platform: 'twitter', accountId: 'tw_1', status: 5 },
          { id: 't6', platform: 'xhs', accountId: 'xhs_should_ignore', status: 1 },
          { id: 't7', platform: 'twitter', accountId: 'tw_9', status: 9 },
          { id: 't8', platform: 'tiktok', accountId: 'tk_2', status: 2 },
          { id: 't9', platform: 'tiktok', accountId: 'tk_3', status: 3 },
          { id: 't10', platform: 'tiktok', accountId: 'tk_4', status: 4 },
          { id: 't11', platform: 'bilibili', accountId: 'bili_2', status: 6 },
          { id: 't12', platform: 'bilibili', accountId: 'bili_3', status: 7 },
          { id: 't13', platform: 'youtube', accountId: 'yt_unknown', status: 99 },
        ],
      });
    }
    if (url === 'https://aitoearn.cn/api/v2/channels/publish/records/t3/user-action') {
      return jsonResponse({ recordId: 't3', platform: 'douyin', shareId: 's', schemeUrl: 'snssdk://x', shortLink: 'https://aitoearn.cn/s/wait' });
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api, calls } = makeApi(handler, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: key } });
  const receipt = await api.dispatch('publish.status', { flowId: 'flow-1' }) as any;
  assert.equal(receipt.flowId, 'flow-1');
  assert.deepEqual(receipt.results.map((r: any) => [r.accountId, r.status]), [
    ['yt_1', 'success'], ['bili_1', 'failed'], ['dy_1', 'action'], ['tk_1', 'pending'],
    ['tw_1', 'failed'], ['tw_9', 'failed'], ['tk_2', 'pending'], ['tk_3', 'pending'],
    ['tk_4', 'pending'], ['bili_2', 'pending'], ['bili_3', 'pending'], ['yt_unknown', 'unknown'],
  ]);
  assert.equal(receipt.results[0].url, 'https://youtu.be/abc');
  assert.equal(receipt.results[1].message, '投稿失败');
  assert.equal(receipt.results[2].url, 'https://aitoearn.cn/s/wait');
  assert.equal(receipt.results[4].message, '发布更新失败');
  assert.equal(receipt.results[5].message, '发布已取消');
  assert.equal(receipt.results[6].message, '发布中');
  assert.equal(receipt.results[10].message, '等待平台定时发布');
  assert.equal(receipt.results[11].message.includes('99'), true);
  assert.equal(calls.every(c => c.init.method === 'GET'), true);
  assert.equal(calls.every(c => c.init.redirect === 'error'), true);
  await assert.rejects(() => api.dispatch('publish.status', {}), (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
});

test('网络异常返回告警与超时错误', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const key = 'warn-key-24681357';
  const failing: Handler = (url) => {
    if (url.endsWith('/api/v2/channels/accounts')) {
      return new Response(JSON.stringify({ code: 500, message: `bad key ${key}` }), { status: 200 });
    }
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false);
    throw new Error(`unexpected ${url}`);
  };
  const { api } = makeApi(failing, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: key } });
  const config = await api.dispatch('publish.settings.get', {}) as any;
  assert.equal(config.configured, true);
  assert.equal(config.source, 'env');
  assert.equal(typeof config.warning === 'string' && config.warning.length > 0, true);
  assert.equal(config.warning.includes('bad key'), true);
  assert.equal(JSON.stringify(config).includes(key), false);

  const slowHandler: Handler = (_url, init) => new Promise<Response>((_resolve, reject) => {
    const signal = init.signal;
    if (signal) {
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }
  });
  const { api: slowApi } = makeApi(slowHandler, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: key }, timeouts: { api: 20, xhs: 20 } });
  await assert.rejects(
    () => slowApi.dispatch('publish.status', { flowId: 'flow-slow' }),
    (e: unknown) => e instanceof PublishError && e.code === 'TIMEOUT',
  );
});

test('只列出 status===1 的授权账号，失效账号发送前拒绝', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  const handler: Handler = (url) => {
    if (url.endsWith('/api/v2/channels/accounts')) return baseAccounts();
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false);
    throw new Error(`unexpected ${url}`);
  };
  const { api, calls } = makeApi(handler, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: 'account-status-key-1' } });
  const config = await api.dispatch('publish.settings.get', {}) as any;
  const ids = config.accounts.map((a: any) => a.accountId);
  assert.equal(ids.includes('yt_1'), true);
  assert.equal(ids.includes('tk_1'), true);
  assert.equal(ids.includes('yt_expired'), false);
  const before = calls.length;
  await assert.rejects(() => api.dispatch('publish.send', {
    url: video.url, title: 't', body: 'b', requestId: randomUUID(),
    targets: [{ platform: 'youtube', accountId: 'yt_expired' }],
  }), (e: unknown) => e instanceof PublishError && e.code === 'BAD_REQUEST');
  const after = calls.slice(before);
  assert.equal(after.some(c => c.url.includes('uploadSign') || c.url.includes('/publish/flows')), false);
  assert.equal(JSON.stringify(config).includes('account-status-key-1'), false);
});

test('AiToEarn 部分目标已创建时取短链失败不影响整批回执', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  const key = 'partial-link-key-123456';
  const handler: Handler = (url) => {
    if (url.endsWith('/api/v2/channels/accounts')) return baseAccounts();
    if (url.endsWith('/api/assets/uploadSign')) return jsonResponse({ id: 'a', url: 'https://assets.aitoearn.cn/a.mp4', uploadUrl: 'https://upload.example.test/x' });
    if (url.startsWith('https://upload.example.test/')) return new Response('', { status: 200 });
    if (url.endsWith('/confirm')) return jsonResponse({ id: 'a', url: 'https://assets.aitoearn.cn/a.mp4' });
    if (url.endsWith('/publish/flows')) {
      return jsonResponse({
        flowId: 'flow-partial-1',
        tasks: [
          { id: 't1', platform: 'youtube', accountId: 'yt_1', status: 1, workLink: 'https://youtu.be/part' },
          { id: 't2', platform: 'douyin', accountId: 'dy_1', status: 8 },
        ],
      });
    }
    if (url.endsWith('/api/v2/channels/publish/records/t2/user-action')) throw new TypeError('fetch failed');
    throw new Error(`unexpected ${url}`);
  };
  const { api } = makeApi(handler, { exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: key } });
  const receipt = await api.dispatch('publish.send', {
    url: video.url, title: 't', body: 'b', requestId: randomUUID(),
    targets: [
      { platform: 'youtube', accountId: 'yt_1' },
      { platform: 'douyin', accountId: 'dy_1' },
    ],
  }) as any;
  assert.equal(receipt.flowId, 'flow-partial-1');
  assert.equal(receipt.results[0].status, 'success');
  assert.equal(receipt.results[0].url, 'https://youtu.be/part');
  assert.equal(receipt.results[1].status, 'action');
  assert.equal(receipt.results[1].url, undefined);
  assert.equal(receipt.results[1].message.includes('刷新获取操作链接'), true);
  assert.equal(JSON.stringify(receipt).includes(key), false);
});

test('Flow 提交超时或连接失败时保留 externalFlowId 且不误报失败', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  for (const scenario of ['timeout', 'connection'] as const) {
    const handler: Handler = (url, init) => {
      if (url.endsWith('/api/v2/channels/accounts')) return baseAccounts();
      if (url.endsWith('/api/assets/uploadSign')) return jsonResponse({ id: 'a', url: 'https://assets.aitoearn.cn/a.mp4', uploadUrl: 'https://upload.example.test/x' });
      if (url.startsWith('https://upload.example.test/')) return new Response('', { status: 200 });
      if (url.endsWith('/confirm')) return jsonResponse({ id: 'a', url: 'https://assets.aitoearn.cn/a.mp4' });
      if (url.endsWith('/publish/flows')) {
        if (scenario === 'connection') throw new TypeError('fetch failed');
        return new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          if (signal) signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      throw new Error(`unexpected ${url}`);
    };
    const { api } = makeApi(handler, {
      exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: 'uncertain-flow-key-1' },
      timeouts: { api: 30, upload: 2000, xhs: 30 },
    });
    const requestId = randomUUID();
    const receipt = await api.dispatch('publish.send', {
      url: video.url, title: 't', body: 'b', requestId,
      targets: [
        { platform: 'youtube', accountId: 'yt_1' },
        { platform: 'twitter', accountId: 'tw_1' },
      ],
    }) as any;
    assert.equal(receipt.flowId, requestId, scenario);
    assert.equal(receipt.results.length, 2, scenario);
    for (const row of receipt.results) {
      assert.equal(row.status, 'unknown', scenario);
      assert.equal(row.status === 'failed', false, scenario);
      assert.equal(row.message.includes('未知') || row.message.includes('超时'), true, `${scenario}: ${row.message}`);
    }
  }
});

test('小红书登录检查失败在设置中提示，旧版 MCP 正文附加 AI 声明', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const video = await makeVideo(t, exportsDir);
  const broken: Handler = (url) => {
    if (url.endsWith('/api/v1/login/status')) return new Response('', { status: 500 });
    throw new Error(`unexpected ${url}`);
  };
  const { api } = makeApi(broken, { exportsDir, mediaRoot: root, env: {} });
  const config = await api.dispatch('publish.settings.get', {}) as any;
  assert.equal(typeof config.warning, 'string');
  assert.equal(config.warning.includes('登录状态检查失败'), true);
  assert.equal(config.warning.includes('未检测到本机小红书服务'), false);
  assert.equal(config.accounts.some((a: any) => a.platform === 'xhs'), false);

  const blank: Handler = (url) => {
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: false, message: 'not implemented' }, 200, false);
    throw new Error(`unexpected ${url}`);
  };
  const { api: blankApi } = makeApi(blank, { exportsDir, mediaRoot: root, env: {} });
  const blankConfig = await blankApi.dispatch('publish.settings.get', {}) as any;
  assert.equal(typeof blankConfig.warning === 'string' && blankConfig.warning.includes('登录状态检查失败'), true);
  assert.equal(String(blankConfig.warning).includes('not implemented'), false);

  const bodies: string[] = [];
  const oldMcp: Handler = (url, _init, body) => {
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: true } }, 200, false);
    if (url.endsWith('/api/v1/publish_video')) {
      const parsed = JSON.parse(String(body));
      bodies.push(parsed.content);
      return jsonResponse({ success: true }, 200, false);
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api: xhsApi } = makeApi(oldMcp, { exportsDir, mediaRoot: root, env: {} });
  const first = await xhsApi.dispatch('publish.send', {
    url: video.url, title: '标题', body: '正文', requestId: randomUUID(),
    targets: [{ platform: 'xhs', accountId: 'local', option: { is_ai_generated: true, visibility: '公开可见' } }],
  }) as any;
  assert.equal(first.results[0].status, 'submitted');
  assert.equal(first.results[0].message.includes('已提交'), true);
  assert.equal(first.results[0].message.includes('已发布'), false);
  const second = await xhsApi.dispatch('publish.send', {
    url: video.url, title: '标题', body: '正文\n含 AI 生成内容', requestId: randomUUID(),
    targets: [{ platform: 'xhs', accountId: 'local', option: { is_ai_generated: true } }],
  }) as any;
  assert.equal(second.results[0].status, 'submitted');
  assert.deepEqual(bodies, ['正文\n含 AI 生成内容', '正文\n含 AI 生成内容']);
});

const QR_PNG = 'data:image/png;base64,' + Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString('base64');

test(' publish.xhs.login 未登录返回安全二维码、已登录直接连接、并发去重且手刷可重取', async (t) => {
  const { root, exportsDir } = await scratch(t);
  let qrcodeCalls = 0;
  let statusCalls = 0;
  const handler: Handler = async (url) => {
    if (url.endsWith('/health')) return new Response('', { status: 200 });
    if (url.endsWith('/api/v1/login/status')) {
      statusCalls += 1;
      return jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false);
    }
    if (url.endsWith('/api/v1/login/qrcode')) {
      qrcodeCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 5));
      return jsonResponse({
        success: true,
        data: { is_logged_in: false, img: QR_PNG, timeout: '4m0s' },
      }, 200, false);
    }
    throw new Error(`unexpected ${url}`);
  };
  const started: number[] = [];
  const { api, calls } = makeApi(handler, {
    exportsDir, mediaRoot: root, env: {},
    xhsServiceStart: async () => { started.push(1); },
  });
  const [a, b] = await Promise.all([
    api.dispatch('publish.xhs.login', {}),
    api.dispatch('publish.xhs.login', {}),
  ]) as any[];
  assert.deepEqual(a, { status: 'waiting', image: QR_PNG, expiresIn: 240 });
  assert.deepEqual(b, a);
  assert.equal(qrcodeCalls, 1);
  assert.equal(statusCalls, 0);
  assert.equal(started.length, 0);
  const loginCall = calls.find(c => c.url.endsWith('/api/v1/login/qrcode'))!;
  assert.equal(loginCall.init.method, 'GET');
  assert.equal(loginCall.init.redirect, 'error');
  assert.equal((loginCall.init.headers as Record<string, string>).Accept, 'application/json');
  const again = await api.dispatch('publish.xhs.login', {}) as any;
  assert.equal(again.status, 'waiting');
  assert.equal(qrcodeCalls, 2);
  assert.equal(JSON.stringify(await api.dispatch('publish.xhs.login', {})).includes('../'), false);

  const qrLoggedHandler: Handler = (url) => {
    if (url.endsWith('/health')) return new Response('', { status: 200 });
    if (url.endsWith('/api/v1/login/status')) throw new Error('login must not pre-check status');
    if (url.endsWith('/api/v1/login/qrcode')) {
      return jsonResponse({ success: true, data: { is_logged_in: true, username: '已登录小红', timeout: '0s' } }, 200, false);
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api: qrLoggedApi } = makeApi(qrLoggedHandler, { exportsDir, mediaRoot: root, env: {} });
  const connected = await qrLoggedApi.dispatch('publish.xhs.login', {}) as any;
  assert.deepEqual(connected, { status: 'connected', name: '已登录小红' });
  assert.equal('image' in connected, false);
});

function connRefused(): Error {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:18060'), { code: 'ECONNREFUSED' }),
  });
}

test('publish.xhs.login 仅在明确 ECONNREFUSED 时启动一次并用 /health 限时探活，不重复查登录状态', async (t) => {
  const { root, exportsDir } = await scratch(t);
  let healthCalls = 0;
  let statusCalls = 0;
  let qrcodeCalls = 0;
  let started = 0;
  const handler: Handler = (url) => {
    if (url.endsWith('/health')) {
      healthCalls += 1;
      if (healthCalls === 1) throw connRefused();
      return new Response('', { status: 200 });
    }
    if (url.endsWith('/api/v1/login/status')) {
      statusCalls += 1;
      throw new Error('login must not poll status');
    }
    if (url.endsWith('/api/v1/login/qrcode')) {
      qrcodeCalls += 1;
      return jsonResponse({ success: true, data: { is_logged_in: false, img: QR_PNG, timeout: '1m30s' } }, 200, false);
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api } = makeApi(handler, {
    exportsDir, mediaRoot: root, env: {},
    xhsServiceStart: async () => { started += 1; },
    xhsStartAttempts: 3,
    xhsStartDelayMs: 1,
  });
  const result = await api.dispatch('publish.xhs.login', {}) as any;
  assert.equal(result.status, 'waiting');
  assert.equal(result.expiresIn, 90);
  assert.equal(started, 1);
  assert.equal(healthCalls, 2);
  assert.equal(statusCalls, 0);
  assert.equal(qrcodeCalls, 1);

  let startFailedCalls = 0;
  const startFailed: Handler = (url) => {
    if (url.endsWith('/health')) throw connRefused();
    throw new Error(`unexpected ${url}`);
  };
  const { api: failApi } = makeApi(startFailed, {
    exportsDir, mediaRoot: root, env: {},
    xhsServiceStart: async () => { startFailedCalls += 1; throw new Error('systemctl failed'); },
    xhsStartAttempts: 2,
    xhsStartDelayMs: 1,
  });
  await assert.rejects(
    () => failApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'XHS_START_FAILED' && err.message.includes('启动本机小红书服务失败') && !err.message.includes('systemctl'),
  );
  assert.equal(startFailedCalls, 1);

  let timeoutStartCalls = 0;
  const { api: timeoutApi } = makeApi((url) => {
    if (url.endsWith('/health')) throw connRefused();
    throw new Error(`unexpected ${url}`);
  }, {
    exportsDir, mediaRoot: root, env: {},
    xhsServiceStart: async () => { timeoutStartCalls += 1; },
    xhsStartAttempts: 2,
    xhsStartDelayMs: 0,
  });
  await assert.rejects(
    () => timeoutApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'XHS_START_FAILED' && err.message.includes('启动超时'),
  );
  assert.equal(timeoutStartCalls, 1);

  let customStarted = 0;
  const { api: customApi } = makeApi(() => { throw connRefused(); }, {
    exportsDir, mediaRoot: root, env: {},
    xhsBaseUrl: 'http://127.0.0.1:19999',
    xhsServiceStart: async () => { customStarted += 1; },
    xhsStartAttempts: 2,
    xhsStartDelayMs: 1,
  });
  await assert.rejects(
    () => customApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'XHS_UNREACHABLE' && err.message.includes('请在 vmaker 设置中登录小红书'),
  );
  assert.equal(customStarted, 0);
  // 非明确 ECONNREFUSED 的网络错误不触发启动
  let genericStarted = 0;
  const { api: genericApi } = makeApi(() => { throw new TypeError('fetch failed'); }, {
    exportsDir, mediaRoot: root, env: {},
    xhsServiceStart: async () => { genericStarted += 1; },
    xhsStartAttempts: 2,
    xhsStartDelayMs: 1,
  });
  await assert.rejects(
    () => genericApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'XHS_UNREACHABLE',
  );
  assert.equal(genericStarted, 0);
  // 注入 fetchImpl 的测试场景未注入启动函数时也不能触发真实 systemctl
  const { api: noStartApi } = makeApi(() => { throw connRefused(); }, {
    exportsDir, mediaRoot: root, env: {}, xhsStartAttempts: 1, xhsStartDelayMs: 0,
  });
  await assert.rejects(
    () => noStartApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'XHS_UNREACHABLE',
  );
});

test('publish.xhs.status 轻量查账号：已连接、离线、不可达与异常，不启动服务也不查 AiToEarn', async (t) => {
  const { root, exportsDir } = await scratch(t);
  const calls: string[] = [];
  const started: number[] = [];
  const make = (handler: Handler) => makeApi((url, init, body) => {
    calls.push(url);
    return handler(url, init, body);
  }, {
    exportsDir, mediaRoot: root, env: { AITOEARN_API_KEY: 'status-key-123' },
    xhsServiceStart: async () => { started.push(1); },
    xhsStartAttempts: 1,
    xhsStartDelayMs: 0,
  }).api;

  const connected = make((url) => {
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: true, username: '小红账号' } }, 200, false);
    throw new Error(`unexpected ${url}`);
  });
  assert.deepEqual(await connected.dispatch('publish.xhs.status', {}), { status: 'connected', name: '小红账号' });

  const offline = make((url) => {
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false);
    throw new Error(`unexpected ${url}`);
  });
  assert.deepEqual(await offline.dispatch('publish.xhs.status', {}), { status: 'offline' });

  const unreachable = make(() => { throw new TypeError('fetch failed'); });
  assert.deepEqual(await unreachable.dispatch('publish.xhs.status', {}), { status: 'offline' });

  const broken = make((url) => {
    if (url.endsWith('/api/v1/login/status')) return new Response('', { status: 500 });
    throw new Error(`unexpected ${url}`);
  });
  await assert.rejects(
    () => broken.dispatch('publish.xhs.status', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'XHS_CHECK_FAILED' && err.message.includes('登录状态检查失败'),
  );
  assert.equal(started.length, 0);
  assert.equal(calls.some(u => u.includes('aitoearn.cn')), false);
  assert.equal(calls.every(u => u.startsWith('http://127.0.0.1:18060/api/v1/login/status')), true);
});

test('publish.xhs 入参、失败可重试与响应内容安全校验', async (t) => {
  const { root, exportsDir } = await scratch(t);
  let fetchCount = 0;
  const { api } = makeApi((url) => {
    fetchCount += 1;
    if (url.endsWith('/api/v1/login/status')) {
      return jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false);
    }
    throw new Error(`unexpected ${url}`);
  }, { exportsDir, mediaRoot: root, env: {} });
  await assert.rejects(() => api.dispatch('publish.xhs.login', { extra: true }), (err: unknown) => err instanceof PublishError && err.code === 'BAD_REQUEST');
  await assert.rejects(() => api.dispatch('publish.xhs.status', { path: '/x' }), (err: unknown) => err instanceof PublishError && err.code === 'BAD_REQUEST');
  assert.equal(fetchCount, 0);

  let attempt = 0;
  const flaky: Handler = (url) => {
    if (url.endsWith('/health')) return new Response('', { status: 200 });
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false);
    if (url.endsWith('/api/v1/login/qrcode')) {
      attempt += 1;
      if (attempt === 1) return new Response('', { status: 502 });
      if (attempt === 2) return new Response('{bad', { status: 200 });
      return jsonResponse({ success: true, data: { is_logged_in: false, img: QR_PNG, timeout: '4m0s' } }, 200, false);
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api: flakyApi } = makeApi(flaky, { exportsDir, mediaRoot: root, env: {} });
  await assert.rejects(
    () => flakyApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'XHS_LOGIN_FAILED' && err.message.includes('请稍后重试') && err.message.includes('502'),
  );
  await assert.rejects(
    () => flakyApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'XHS_LOGIN_FAILED' && err.message.includes('请稍后重试'),
  );
  const ok = await flakyApi.dispatch('publish.xhs.login', {}) as any;
  assert.equal(ok.status, 'waiting');

  const unsafeImages = [
    'https://evil.example/qr.png',
    'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'),
    'data:image/png;base64,' + Buffer.from('not a png').toString('base64'),
    'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
    QR_PNG.slice(0, 20),
  ];
  for (const img of unsafeImages) {
    const handler: Handler = (url) => {
      if (url.endsWith('/health')) return new Response('', { status: 200 });
      if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false);
      if (url.endsWith('/api/v1/login/qrcode')) {
        return jsonResponse({ success: true, data: { is_logged_in: false, img, timeout: '4m0s' } }, 200, false);
      }
      throw new Error(`unexpected ${url}`);
    };
    const { api: unsafeApi } = makeApi(handler, { exportsDir, mediaRoot: root, env: {} });
    await assert.rejects(
      () => unsafeApi.dispatch('publish.xhs.login', {}),
      (err: unknown) => err instanceof PublishError && err.code === 'XHS_LOGIN_FAILED' && err.message.includes('二维码图片无效') && !err.message.includes('evil'),
    );
  }

  const badTimeout: Handler = (url) => {
    if (url.endsWith('/health')) return new Response('', { status: 200 });
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false);
    if (url.endsWith('/api/v1/login/qrcode')) return jsonResponse({ success: true, data: { is_logged_in: false, img: QR_PNG, timeout: 'forever' } }, 200, false);
    throw new Error(`unexpected ${url}`);
  };
  const { api: badTimeoutApi } = makeApi(badTimeout, { exportsDir, mediaRoot: root, env: {} });
  await assert.rejects(
    () => badTimeoutApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'XHS_LOGIN_FAILED' && err.message.includes('有效期无效'),
  );

  const oversized: Handler = (url) => {
    if (url.endsWith('/health')) return new Response('', { status: 200 });
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false);
    if (url.endsWith('/api/v1/login/qrcode')) {
      return new Response(JSON.stringify({ success: true, data: { is_logged_in: false, img: QR_PNG, timeout: '4m0s' } }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': String(3 * 1024 * 1024) },
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api: oversizedApi } = makeApi(oversized, { exportsDir, mediaRoot: root, env: {} });
  await assert.rejects(
    () => oversizedApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'XHS_LOGIN_FAILED' && err.message.includes('请稍后重试'),
  );

  const slow: Handler = (url, init) => {
    if (url.endsWith('/health')) return new Response('', { status: 200 });
    if (url.endsWith('/api/v1/login/status')) return jsonResponse({ success: true, data: { is_logged_in: false } }, 200, false);
    if (url.endsWith('/api/v1/login/qrcode')) {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api: slowApi } = makeApi(slow, { exportsDir, mediaRoot: root, env: {}, timeouts: { xhsLogin: 25, xhsStatus: 25 } });
  await assert.rejects(
    () => slowApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'TIMEOUT' && err.message.includes('请稍后重试'),
  );
});

test('publish.xhs.login 非200携带网络限制 details 时返回固定中文提示且每轮只取码一次', async (t) => {
  const { root, exportsDir } = await scratch(t);
  let healthCalls = 0;
  let qrcodeCalls = 0;
  let statusCalls = 0;
  const restricted: Handler = (url) => {
    if (url.endsWith('/health')) { healthCalls += 1; return new Response('', { status: 200 }); }
    if (url.endsWith('/api/v1/login/status')) { statusCalls += 1; throw new Error('login must not check status'); }
    if (url.endsWith('/api/v1/login/qrcode')) {
      qrcodeCalls += 1;
      return new Response(JSON.stringify({
        code: 'STATUS_CHECK_FAILED',
        error: '获取登录二维码失败',
        details: 'XHS_NETWORK_RESTRICTED_300012',
        message: 'Bearer secret-upstream-token',
        path: '/home/demo/private/xhs-cookie',
      }), { status: 500, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api } = makeApi(restricted, { exportsDir, mediaRoot: root, env: {} });
  await assert.rejects(
    () => api.dispatch('publish.xhs.login', {}),
    (err: unknown) => {
      if (!(err instanceof PublishError)) return false;
      assert.equal(err.code, 'XHS_NETWORK_RESTRICTED');
      assert.equal(err.message, '当前网络受到小红书限制（300012）。请按平台提示更换可靠网络后重试。');
      assert.equal(err.ambiguous, true);
      for (const leak of ['STATUS_CHECK_FAILED', 'secret-upstream-token', '/home/demo', '获取登录二维码失败']) {
        assert.equal(err.message.includes(leak), false);
      }
      return true;
    },
  );
  // 不自动重取，也不在 HTTP 错误时重新走探活/启动或查状态
  assert.equal(qrcodeCalls, 1);
  assert.equal(healthCalls, 1);
  assert.equal(statusCalls, 0);

  let otherQrcodeCalls = 0;
  const other: Handler = (url) => {
    if (url.endsWith('/health')) return new Response('', { status: 200 });
    if (url.endsWith('/api/v1/login/qrcode')) {
      otherQrcodeCalls += 1;
      return new Response(JSON.stringify({
        code: 'SOME_ERROR',
        message: 'Bearer upstream-secret at /home/demo/path',
        details: 'SOMETHING_ELSE',
      }), { status: 502, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api: otherApi } = makeApi(other, { exportsDir, mediaRoot: root, env: {} });
  await assert.rejects(
    () => otherApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => {
      if (!(err instanceof PublishError)) return false;
      assert.equal(err.code, 'XHS_LOGIN_FAILED');
      assert.equal(err.ambiguous, true);
      assert.equal(err.message.includes('502'), true);
      assert.equal(err.message.includes('请稍后重试'), true);
      for (const leak of ['upstream-secret', '/home/demo', 'SOME_ERROR', 'SOMETHING_ELSE', 'Bearer']) {
        assert.equal(err.message.includes(leak), false);
      }
      return true;
    },
  );
  assert.equal(otherQrcodeCalls, 1);

  // 非200响应体限长读取：超出上限时不解析，返回通用可重试错误
  let bigCalls = 0;
  const big: Handler = (url) => {
    if (url.endsWith('/health')) return new Response('', { status: 200 });
    if (url.endsWith('/api/v1/login/qrcode')) {
      bigCalls += 1;
      return new Response(JSON.stringify({ details: 'XHS_NETWORK_RESTRICTED_300012', pad: 'x'.repeat(32 * 1024) }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api: bigApi } = makeApi(big, { exportsDir, mediaRoot: root, env: {} });
  await assert.rejects(
    () => bigApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => err instanceof PublishError && err.code === 'XHS_LOGIN_FAILED' && err.message.includes('请稍后重试'),
  );
  assert.equal(bigCalls, 1);

  // 业务失败时不回显上游 message 或敏感字段
  let businessCalls = 0;
  const business: Handler = (url) => {
    if (url.endsWith('/health')) return new Response('', { status: 200 });
    if (url.endsWith('/api/v1/login/qrcode')) {
      businessCalls += 1;
      return jsonResponse({
        success: false,
        message: 'Bearer business-secret sessionid=abc /home/demo/cookie',
        error: 'raw-upstream-error',
      }, 200, false);
    }
    throw new Error(`unexpected ${url}`);
  };
  const { api: businessApi } = makeApi(business, { exportsDir, mediaRoot: root, env: {} });
  await assert.rejects(
    () => businessApi.dispatch('publish.xhs.login', {}),
    (err: unknown) => {
      if (!(err instanceof PublishError)) return false;
      assert.equal(err.code, 'XHS_LOGIN_FAILED');
      assert.equal(err.message, '获取小红书登录二维码失败，请稍后重试');
      for (const leak of ['business-secret', 'sessionid', '/home/demo', 'raw-upstream-error', 'Bearer']) {
        assert.equal(err.message.includes(leak), false);
      }
      return true;
    },
  );
  assert.equal(businessCalls, 1);
});
