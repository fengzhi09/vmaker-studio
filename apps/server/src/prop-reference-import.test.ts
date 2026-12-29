import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { importMedia } from './media-import.js';
import { MAX_IMAGE_BYTES, probeImageSize, sha256Hex, sniffImage } from './media-files.js';

function sample(size: string, format: 'jpeg' | 'png' | 'webp') {
  const encode = format === 'jpeg'
    ? ['-f', 'mjpeg']
    : format === 'png' ? ['-f', 'image2pipe', '-vcodec', 'png'] : ['-c:v', 'libwebp', '-f', 'webp'];
  return execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=' + size,
    '-frames:v', '1', '-threads', '2', ...encode, 'pipe:1',
  ], { maxBuffer: MAX_IMAGE_BYTES });
}

async function startImportServer(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'vmaker-prop-ref-'));
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void importMedia(req, res, root, true);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
    await rm(root, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + address.port;
  const post = (data: Buffer, kind?: string) => fetch(origin + '/media/import', {
    method: 'POST',
    body: new Uint8Array(data),
    headers: {
      Origin: origin, 'Content-Type': 'application/octet-stream',
      ...(kind ? { 'x-vmaker-kind': kind } : {}),
    },
  });
  return { origin, root, post };
}

test('道具参考图 JPEG 保留原生分辨率与原字节 SHA，普通媒体仍走 1280x720 封面', async t => {
  const { root, post } = await startImportServer(t);
  const jpeg = sample('64x40', 'jpeg');
  const res = await post(jpeg, 'prop-reference');
  const result = await res.json();
  assert.equal(res.status, 200, JSON.stringify(result));
  assert.equal(result.image.id, sha256Hex(jpeg));
  const stored = await readFile(path.join(root, 'media', result.image.id + '.jpg'));
  assert.ok(stored.equals(jpeg));
  assert.deepEqual(await probeImageSize(stored, 'jpeg', new AbortController().signal), { width: 64, height: 40 });

  const normal = await post(jpeg);
  const plain = await normal.json();
  assert.equal(normal.status, 200, JSON.stringify(plain));
  const plainBytes = await readFile(path.join(root, 'media', plain.image.id + '.jpg'));
  assert.equal(plain.image.id, sha256Hex(plainBytes));
  assert.deepEqual(await probeImageSize(plainBytes, 'jpeg', new AbortController().signal), { width: 1280, height: 720 });
});

test('道具参考图 PNG 与 WebP 保持原生像素尺寸转 JPEG，不补黑边', async t => {
  const { root, post } = await startImportServer(t);
  for (const [size, format, expected] of [
    ['96x64', 'png', { width: 96, height: 64 }],
    ['80x50', 'webp', { width: 80, height: 50 }],
  ] as const) {
    const input = sample(size, format);
    const res = await post(input, 'prop-reference');
    const result = await res.json();
    assert.equal(res.status, 200, JSON.stringify(result));
    const stored = await readFile(path.join(root, 'media', result.image.id + '.jpg'));
    assert.equal(sniffImage(stored), 'jpeg');
    assert.equal(result.image.id, sha256Hex(stored));
    assert.deepEqual(await probeImageSize(stored, 'jpeg', new AbortController().signal), expected);
  }
});

test('道具参考图超过 4096 边时等比缩小到上限内，不补边不放大', async t => {
  const { root, post } = await startImportServer(t);
  const input = sample('5000x500', 'png');
  const res = await post(input, 'prop-reference');
  const result = await res.json();
  assert.equal(res.status, 200, JSON.stringify(result));
  const stored = await readFile(path.join(root, 'media', result.image.id + '.jpg'));
  const size = await probeImageSize(stored, 'jpeg', new AbortController().signal);
  assert.ok(size);
  assert.equal(size.width, 4096);
  assert.ok(size.height <= 500 && size.height >= 400, 'height=' + size.height);
  assert.ok(Math.abs(size.width / size.height - 10) < 0.1);
});

test('道具参考图拒绝视频与损坏图片，超过 24 MiB 提前拒绝', async t => {
  const { origin, post } = await startImportServer(t);
  const video = execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x40:r=12:d=0.2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ]);
  const videoRes = await post(video, 'prop-reference');
  assert.equal(videoRes.status, 415);
  assert.match((await videoRes.json()).error, /JPEG、PNG 或 WebP/);
  const badRes = await post(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]), 'prop-reference');
  assert.equal(badRes.status, 422);
  assert.match((await badRes.json()).error, /无法安全解码|无法解码/);

  const oversized = request(origin + '/media/import', {
    method: 'POST',
    headers: {
      Origin: origin, 'Content-Type': 'application/octet-stream',
      'x-vmaker-kind': 'prop-reference', 'Content-Length': String(MAX_IMAGE_BYTES + 1),
    },
  });
  const response = once(oversized, 'response');
  oversized.end('x');
  const [reply] = await response;
  assert.equal(reply.statusCode, 413);
  const body = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    reply.on('data', (chunk: Buffer) => chunks.push(chunk));
    reply.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    reply.on('error', reject);
  });
  assert.match(body, /24 MiB/);
});
