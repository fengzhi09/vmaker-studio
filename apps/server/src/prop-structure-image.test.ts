import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { PropStructurePurposeSchema } from '@vmaker/shared';
import { dispatchAI } from './assets.js';
import { probeImageSize, sha256Hex } from './media-files.js';

const SECRET = 'sk-prop-structure-test-secret';
const PROMPT = '白底6列×5行30格产品结构设计稿，含正交六面、六斜视、装配机械特写与换肤格';

function imageBytes(size: string, format: 'jpeg' | 'png' = 'jpeg') {
  return execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=' + size,
    '-frames:v', '1', '-threads', '2', '-f', format === 'jpeg' ? 'mjpeg' : 'image2pipe',
    ...(format === 'jpeg' ? [] : ['-vcodec', 'png']), 'pipe:1',
  ]);
}

async function rootWith(t: TestContext, imageRoute: 'minimax' | 'mcode'): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'vmaker-prop-structure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: SECRET,
    routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: imageRoute, tts: 'minimax' },
  }) + '\n', { mode: 0o600 });
  return root;
}

test('prop-structure 用途严格校验且默认省略不受影响', () => {
  assert.equal(PropStructurePurposeSchema.parse('prop-structure'), 'prop-structure');
  for (const bad of ['prop-structure ', 'structure', '', 1, null, undefined]) {
    assert.equal(PropStructurePurposeSchema.safeParse(bad).success, false);
  }
});

test('新分支只请求 /generations、保留原始 5120x3328 JPEG 并按 SHA256 入库', async (t) => {
  const root = await rootWith(t, 'minimax');
  const sheet = imageBytes('5120x3328');
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return Response.json({ data: [{ b64_json: sheet.toString('base64') }] });
  });
  const result = await dispatchAI('media.image.generate', { prompt: PROMPT, purpose: 'prop-structure' }, root, new AbortController().signal) as { id: string };
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.minimaxi.com/v1/images/generations');
  assert.deepEqual(
    [calls[0].body.model, calls[0].body.size, calls[0].body.output_format, calls[0].body.n, calls[0].body.images],
    ['MiniMax-H3-Image', '5120x3328', 'jpeg', 1, undefined],
  );
  assert.equal(result.id, sha256Hex(sheet));
  assert.ok((await readFile(path.join(root, 'media', result.id + '.jpg'))).equals(sheet));
});

test('新分支非法参考图、非法 purpose 与 mcode 路由均在发出前拒绝', async (t) => {
  const root = await rootWith(t, 'minimax');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls += 1; throw new Error('不应联网'); });
  const signal = new AbortController().signal;
  await assert.rejects(dispatchAI('media.image.generate', { prompt: PROMPT, purpose: 'prop-structure', reference: 'a'.repeat(64) }, root, signal), /无参考图/);
  await assert.rejects(dispatchAI('media.image.generate', { prompt: PROMPT, purpose: 'other' }, root, signal), /purpose|参数|无效/);
  calls = 0;
  const mcodeRoot = await rootWith(t, 'mcode');
  await assert.rejects(dispatchAI('media.image.generate', { prompt: PROMPT, purpose: 'prop-structure' }, mcodeRoot, signal), /MiniMax-H3-Image.*MCODE|MCODE.*MiniMax-H3-Image/);
  assert.equal(calls, 0);
});

test('新分支 PNG 回复等比转 JPEG 不拉伸不裁切，默认路径仍走旧 1280x720 封面转码', async (t) => {
  const root = await rootWith(t, 'minimax');
  const png = imageBytes('64x40', 'png');
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return Response.json({ data: [{ b64_json: png.toString('base64') }] });
  });
  const signal = new AbortController().signal;
  const result = await dispatchAI('media.image.generate', { prompt: PROMPT, purpose: 'prop-structure' }, root, signal) as { id: string };
  assert.equal(requests[0].size, '5120x3328');
  const stored = await readFile(path.join(root, 'media', result.id + '.jpg'));
  assert.equal(result.id, sha256Hex(stored));
  const size = await probeImageSize(stored, 'jpeg', signal);
  assert.deepEqual(size, { width: 5120, height: 3328 });

  const cover = imageBytes('64x40');
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return Response.json({ data: [{ b64_json: cover.toString('base64') }] });
  });
  const legacy = await dispatchAI('media.image.generate', { prompt: PROMPT }, root, signal) as { id: string };
  assert.equal(requests[1].size, '1280x720');
  assert.equal(requests[1].output_format, undefined);
  const legacySize = await probeImageSize(await readFile(path.join(root, 'media', legacy.id + '.jpg')), 'jpeg', signal);
  assert.deepEqual(legacySize, { width: 1280, height: 720 });
});
