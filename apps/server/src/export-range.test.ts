import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AnimationAssetSchema, ImageAssetSchema, makeDemo } from '@vmaker/shared';
import { WebSocket } from 'ws';
import { sha256Hex, sniffImage } from './media-files.js';

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function startServer(t: test.TestContext) {
  const port = await freePort();
  const parent = path.join(tmpdir(), 'studio', 'seek');
  await mkdir(parent, { recursive: true });
  const home = await mkdtemp(path.join(parent, 'export-'));
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(import.meta.dirname, 'index.ts')], {
    env: { HOME: home, TMPDIR: tmpdir(), PATH: process.env.PATH, VMAKER_V5_HOME: home, VMAKER_V5_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 30_000,
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    await rm(home, { recursive: true, force: true });
  });
  const [message] = await Promise.race([once(child.stdout, 'data'), closed]);
  assert.ok(String(message).includes(origin), '临时服务启动失败');
  return { home, origin };
}

test('实时渲染接口限制同源、请求大小和已登记场景', async t => {
  const { home, origin } = await startServer(t);
  const url = origin + '/models/live';
  const headers = { Origin: origin, 'Content-Type': 'application/json' };
  const request = {
    source: '1'.repeat(64), frame: 0, pass: 'mask',
    live: { asset: { id: randomUUID(), name: '舞台', spec: { base: { src: '2'.repeat(64) }, parts: [] } } },
  };
  const post = (body: string, extra = {}) => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body });
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await post('{}', { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await post('{}', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(' '.repeat(65537))).status, 413);
  assert.equal((await post('{')).status, 400);
  assert.equal((await post(JSON.stringify({ ...request, program: 'stage.gd' }))).status, 400);
  assert.equal((await post(JSON.stringify(request))).status, 404);
  assert.ok(!(await readdir(home)).includes('tmp'));
});

test('导出 MP4 支持按字节跳转', async (t) => {
  const { home, origin } = await startServer(t);
  const name = `${randomUUID()}.mp4`;
  const url = `${origin}/exports/${name}`;
  await writeFile(path.join(home, 'exports', name), '0123456789');

  const cases = [
    { range: undefined, status: 200, contentRange: null, body: '0123456789' },
    { range: 'bytes=0-', status: 206, contentRange: 'bytes 0-9/10', body: '0123456789' },
    { range: 'bytes=2-4', status: 206, contentRange: 'bytes 2-4/10', body: '234' },
    { range: 'bytes=6-', status: 206, contentRange: 'bytes 6-9/10', body: '6789' },
    { range: 'bytes=-3', status: 206, contentRange: 'bytes 7-9/10', body: '789' },
    { range: 'bytes=9-99', status: 206, contentRange: 'bytes 9-9/10', body: '9' },
    { range: 'bytes=10-', status: 416, contentRange: 'bytes */10', body: '' },
    { range: 'bytes=4-2', status: 416, contentRange: 'bytes */10', body: '' },
  ];
  for (const method of ['GET', 'HEAD']) {
    for (const { range, status, contentRange, body } of cases) {
      await t.test(`${method} ${range ?? '完整文件'}`, async () => {
        const res = await fetch(url, { method, headers: range ? { Range: range } : undefined });
        assert.equal(res.status, status);
        assert.equal(res.headers.get('accept-ranges'), 'bytes');
        assert.equal(res.headers.get('content-type'), 'video/mp4');
        assert.equal(res.headers.get('content-range'), contentRange);
        assert.equal(res.headers.get('content-length'), String(body.length));
        assert.equal(await res.text(), method === 'HEAD' ? '' : body);
      });
    }
    await t.test(`${method} 缺失文件返回 404`, async () => {
      const res = await fetch(`${origin}/exports/${randomUUID()}.mp4`, { method, headers: { Range: 'bytes=0-' } });
      assert.equal(res.status, 404);
      assert.equal(res.headers.get('content-range'), null);
      await res.arrayBuffer();
    });
  }
});

function sample(file: string, ...args: string[]) {
  const result = spawnSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=96x64:r=24:d=0.5', ...args, file]);
  assert.equal(result.status, 0, result.stderr.toString());
  return readFile(file);
}

test('同源导入图片和视频，素材可按范围预览，原音轨和来源信息不入库', async t => {
  const { origin, home } = await startServer(t);
  const post = (data: Buffer) => fetch(origin + '/media/import', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(data),
  });
  for (const ext of ['png', 'jpg', 'webp']) {
    const data = await sample(path.join(home, 'input.' + ext), '-frames:v', '1', '-threads', '1', '-update', '1');
    const res = await post(data);
    const result = await res.json();
    assert.equal(res.status, 200, JSON.stringify(result));
    const image = ImageAssetSchema.parse(result.image);
    assert.equal(image.model, 'local');
    const stored = await readFile(path.join(home, 'media', image.id + '.jpg'));
    assert.equal(sniffImage(stored), 'jpeg');
    assert.equal(image.id, sha256Hex(stored));
  }
  const input = await sample(path.join(home, 'input.mp4'), '-f', 'lavfi', '-i', 'sine=duration=0.5',
    '-metadata', 'title=本地原视频', '-c:v', 'libx264', '-c:a', 'aac');
  const res = await post(input);
  const result = await res.json();
  assert.equal(res.status, 200, JSON.stringify(result));
  const animation = AnimationAssetSchema.parse(result.animation);
  assert.equal(animation.model, 'local');
  assert.equal(animation.frames, 15);
  const file = animation.id + '.mp4';
  const saved = path.join(home, 'media', file);
  const bytes = await readFile(saved);
  assert.equal(animation.id, sha256Hex(bytes));
  assert.ok(!bytes.includes(Buffer.from('本地原视频')));
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_name,width,height,r_frame_rate,nb_frames,start_time,has_b_frames', '-of', 'json', saved], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout).streams, [{
    codec_name: 'h264', width: 1280, height: 720, r_frame_rate: '30/1', nb_frames: '15', start_time: '0.000000', has_b_frames: 0,
  }]);
  for (const method of ['GET', 'HEAD']) {
    const clip = await fetch(origin + '/media/' + file, { method, headers: { Range: 'bytes=2-5' } });
    assert.equal(clip.status, 206);
    assert.equal(clip.headers.get('content-type'), 'video/mp4');
    assert.equal(clip.headers.get('content-range'), `bytes 2-5/${bytes.length}`);
    assert.equal(clip.headers.get('content-length'), '4');
    assert.deepEqual(Buffer.from(await clip.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : bytes.subarray(2, 6));
  }
  await writeFile(path.join(home, 'media', animation.id + '.program.json'), '私有回执');
  const denied = await fetch(origin + '/media/' + animation.id + '.program.json');
  assert.equal(denied.status, 404);
  await denied.text();
});

test('非方形衣料图从中间裁成正方形，四周无黑边，拒绝视频贴图', async t => {
  const { origin, home } = await startServer(t);
  const post = (data: Buffer) => fetch(origin + '/media/import', {
    method: 'POST', body: new Uint8Array(data),
    headers: { Origin: origin, 'Content-Type': 'application/octet-stream', 'X-Vmaker-Kind': 'texture' },
  });
  const tile = await sample(path.join(home, 'tile.png'), '-vf', 'drawbox=color=red:t=fill',
    '-frames:v', '1', '-threads', '1', '-update', '1');
  const response = await post(tile);
  assert.equal(response.status, 200);
  const { image } = await response.json();
  const saved = path.join(home, 'media', image.id + '.jpg');
  const decoded = spawnSync('ffmpeg', ['-v', 'error', '-i', saved, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
    { maxBuffer: 4 * 1024 * 1024 });
  assert.equal(decoded.stdout.length, 1024 * 1024 * 3);
  for (const position of [0, 1023, 1024 * 1023, 1024 * 1024 - 1]) assert.ok(decoded.stdout[position * 3] > 200);
  const clip = await sample(path.join(home, 'clip.mp4'), '-c:v', 'libx264');
  assert.equal((await post(clip)).status, 415);
});

test('导入拒绝跨域、超限、伪装、解码失败与超长视频，失败后清理工作目录', async t => {
  const { home, origin } = await startServer(t);
  const url = origin + '/media/import';
  const binary = { 'Content-Type': 'application/octet-stream' };
  const valid = { ...binary, Origin: origin };
  for (const [headers, status] of [
    [binary, 403], [{ ...binary, Origin: 'null' }, 403], [{ ...binary, Origin: 'https://example.com' }, 403],
    [{ ...binary, Origin: origin.replace('127.0.0.1', 'localhost') }, 403],
    [{ ...valid, 'Sec-Fetch-Site': 'cross-site' }, 403], [{ Origin: origin }, 415],
  ] as const) {
    const res = await fetch(url, { method: 'POST', headers, body: 'abc' });
    assert.equal(res.status, status);
    assert.equal(typeof (await res.json()).error, 'string');
  }
  const oversized = request(url, { method: 'POST', headers: { ...valid, 'Content-Length': 64 * 1024 * 1024 + 1 } });
  const response = once(oversized, 'response');
  oversized.end('x');
  const [tooLarge] = await response;
  assert.equal(tooLarge.statusCode, 413);
  tooLarge.resume();
  const long = await sample(path.join(home, 'long.mp4'), '-vf', 'setpts=PTS*200', '-fps_mode', 'vfr');
  for (const [data, status] of [
    [Buffer.alloc(0), 400], [Buffer.from('#EXTM3U'), 415], [Buffer.from('GIF89a'), 415],
    [Buffer.from([255, 216, 255, 1, 2]), 422], [Buffer.from('xxxxftypisomfake'), 422], [long, 422],
  ] as const) {
    const res = await fetch(url, { method: 'POST', headers: valid, body: new Uint8Array(data) });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result));
    assert.equal(typeof result.error, 'string');
    if (data === long) assert.match(result.error, /60 秒/);
  }
  assert.deepEqual(await readdir(path.join(home, 'media')), []);
});

test('WebSocket 新增两条素材请求并拒绝无效的 AI 合成参数', async t => {
  const { origin } = await startServer(t);
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { origin });
  await once(ws, 'open');
  try {
    for (const [method, params, expected] of [
      ['media.script.generate', { brief: '过江' }, 'AI_FAILED'],
      ['media.animation.generate', { title: '过江', caption: '行船', prompt: '推镜头', frames: 30 }, 'AI_FAILED'],
      ['media.render.mp4', { project: makeDemo(), agent: 'true' }, 'BAD_REQUEST'],
    ] as const) {
      const id = randomUUID();
      ws.send(JSON.stringify({ id, method, params }));
      const [data] = await once(ws, 'message');
      const message = JSON.parse(data.toString());
      assert.equal(message.id, id);
      assert.equal(message.error.code, expected);
      assert.match(message.error.message, expected === 'BAD_REQUEST' ? /agent/ : /设置|MiniMax API Key/);
    }
  } finally {
    ws.close();
  }
});
