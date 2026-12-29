import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateImage, type ImageEdit } from './ai-provider.js';

const SECRET = 'sk-image-error-test-secret-123456';
const PROMPT = '画面只含一只橘猫和敏感提示词内容';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'vmaker-image-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: SECRET,
  }) + '\n', { mode: 0o600 });
  return root;
}

const edit: ImageEdit = { size: '5120x3328', outputFormat: 'jpeg', images: [{ mime: 'image/jpeg', bytes: JPEG }] };

test('参考图编辑 HTTP 400 安全解码官方错误：给出字段、分类与错误码，不回显上游原文和请求内容', async (t) => {
  const root = await tempRoot(t);
  const upstream = `invalid params, size 3840x2496 secret-upstream-fragment ${PROMPT} (2013)`;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return Response.json({
      type: 'error',
      error: { type: 'bad_request_error', message: upstream, http_code: '400' },
      request_id: '00000000-0000-0000-0000-000000000000',
    }, { status: 400 });
  });
  await assert.rejects(generateImage(PROMPT, AbortSignal.timeout(5000), edit, undefined, root), (err: unknown) => {
    assert.ok(err instanceof Error);
    const message = err.message;
    assert.match(message, /MiniMax 生图请求失败（HTTP 400）/);
    assert.match(message, /输出尺寸或宽高比不符合限制/);
    assert.match(message, /涉及字段 size/);
    assert.match(message, /错误码 2013（请求参数无效）/);
    assert.match(message, /请检查输出尺寸、宽高比、参考图格式或提示词长度/);
    for (const leaked of [upstream, 'invalid params', '3840x2496', 'secret-upstream-fragment', PROMPT, SECRET]) {
      assert.ok(!message.includes(leaked), `不得回显：${leaked}`);
    }
    return true;
  });
  assert.equal(calls, 1, '不自动重试');
});

test('参考图数量与 output_format 错误只输出白名单字段名和固定分类', async (t) => {
  const root = await tempRoot(t);
  const cases: Array<{ body: string; status: number; expect: RegExp[]; forbid: string[] }> = [
    {
      body: JSON.stringify({ type: 'error', error: { type: 'bad_request_error', message: 'invalid params, images must contain at most 16 items (2013)' } }),
      status: 400,
      expect: [/涉及字段 images/, /参数超出数量或大小上限/, /错误码 2013/],
      forbid: ['invalid params', 'must contain at most 16 items'],
    },
    {
      body: JSON.stringify({ error: { code: 'invalid_format', message: 'output_format is not supported for model MiniMax-H3-Image (2013)' } }),
      status: 400,
      expect: [/涉及字段 .*output_format/, /包含不支持的参数或功能/, /错误码 2013（请求参数无效）/],
      forbid: ['not supported', 'MiniMax-H3-Image'],
    },
    {
      body: JSON.stringify({ type: 'error', error: { type: 'bad_request_error', message: 'invalid params, b64_json total output area (n x width x height) 33554432 exceeds 20000000 for png, use url or jpeg/webp instead (2013)' } }),
      status: 400,
      expect: [/涉及字段 n/, /参数超出数量或大小上限/, /输出尺寸或宽高比不符合限制/, /错误码 2013/],
      forbid: ['b64_json', '33554432', '20000000'],
    },
    {
      body: JSON.stringify({ error: { message: `raw upstream ${PROMPT} ${SECRET} (19999)` } }),
      status: 422,
      expect: [/HTTP 422/, /错误码 19999/],
      forbid: [PROMPT, SECRET, 'raw upstream'],
    },
  ];
  for (const item of cases) {
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(item.body, { status: item.status }));
    await assert.rejects(generateImage(PROMPT, AbortSignal.timeout(5000), edit, undefined, root), (err: unknown) => {
      assert.ok(err instanceof Error);
      for (const pattern of item.expect) assert.match(err.message, pattern);
      assert.ok(err.message.includes('未回显上游原文'));
      for (const leaked of item.forbid) assert.ok(!err.message.includes(leaked), `不得回显：${leaked}`);
      return true;
    });
    fetchMock.mock.restore();
  }
});
