import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import test from 'node:test';
import { MAX_MODEL_BYTES } from '@vmaker/shared';
import { sha256Hex } from './media-files.js';
import { InvalidGlb, validateGlb } from './model-glb.js';
import { readBounded, readModel, saveModel } from './model-files.js';

const MiB = 1048576;
const source = new URL('../../../engines/godot/cast/musicians.glb', import.meta.url);
const signal = new AbortController().signal;
type UploadHeaders = { Origin: string; 'Content-Type': string };
type Reply = { status: number; error?: string; src?: string };
// PNG 签名和 4096×4096 的 IHDR。校验只读取画幅，不解码像素。
const png = Buffer.from('89504e470d0a1a0a0000000d494844520000100000001000', 'hex');

/** 把乐手模型扩到指定总长：几何照旧，BIN 新增的部分作为一张内嵌纹理。 */
async function largeGlb(total: number) {
  const bytes = await readFile(source);
  const end = 20 + bytes.readUInt32LE(12);
  const base = bytes.length - end - 8;
  const doc = JSON.parse(bytes.toString('utf8', 20, end));
  const view = doc.bufferViews.length;
  // JSON 长度随字节数的位数变化，算两轮即可稳定。
  let span = 0, image = 0, json = Buffer.alloc(0);
  for (let round = 0; round < 2; round++) {
    image = total - base - 28 - span;
    doc.buffers = [{ byteLength: base + image }];
    doc.images = [{ mimeType: 'image/png', bufferView: view }];
    doc.bufferViews[view] = { buffer: 0, byteOffset: base, byteLength: image };
    json = Buffer.from(JSON.stringify(doc));
    span = json.length + (4 - json.length % 4) % 4;
  }
  const data = Buffer.alloc(total);
  bytes.copy(data, 0, 0, 20);
  data.writeUInt32LE(total, 8);
  data.writeUInt32LE(span, 12);
  data.write('JSON', 16, 'latin1');
  json.copy(data, 20);
  data.fill(32, 20 + json.length, 20 + span);
  data.writeUInt32LE(base + image, 20 + span);
  data.write('BIN\0', 24 + span, 'latin1');
  bytes.copy(data, 28 + span, end + 8);
  png.copy(data, 28 + span + base);
  return data;
}

async function startServer(t: test.TestContext) {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  server.close();
  await once(server, 'close');
  const home = await mkdtemp(join(tmpdir(), 'vmaker-model-import-'));
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(import.meta.dirname, 'index.ts')], {
    env: { HOME: home, TMPDIR: tmpdir(), PATH: process.env.PATH, VMAKER_V5_HOME: home, VMAKER_V5_PORT: String(address.port) },
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 60_000,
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

async function reply(res: IncomingMessage): Promise<Reply> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk);
  return { status: res.statusCode ?? 0, ...JSON.parse(Buffer.concat(chunks).toString('utf8')) };
}

/** 只声明超限的 Content-Length，不发送请求体。 */
async function declared(url: string, headers: UploadHeaders, length: number) {
  const req = request(url, { method: 'POST', headers: { ...headers, 'Content-Length': String(length) } });
  req.on('error', () => {});
  req.end();
  return reply((await once(req, 'response'))[0]);
}

/** 分块上传且不声明 Content-Length，服务端只能按实际收到的字节数判断。 */
async function streamed(url: string, headers: UploadHeaders, size: number) {
  const req = request(url, { method: 'POST', headers });
  req.on('error', () => {});
  const responded = once(req, 'response');
  const block = Buffer.alloc(MiB, 0x78);
  for (let sent = 0; sent < size; sent += block.length) {
    req.write(sent + block.length > size ? block.subarray(0, size - sent) : block);
  }
  req.end();
  return reply((await responded)[0]);
}

test('GLB 上限恰为 300 MiB：等值且带大纹理的模型通过校验，多 1 字节即拒绝', async () => {
  assert.equal(MAX_MODEL_BYTES, 300 * 1024 * 1024);
  const data = await largeGlb(MAX_MODEL_BYTES);
  assert.equal(data.length, MAX_MODEL_BYTES);
  assert.ok(validateGlb(data).length > 1);
  const over = Buffer.alloc(MAX_MODEL_BYTES + 8);
  data.copy(over);
  for (const size of [MAX_MODEL_BYTES + 1, MAX_MODEL_BYTES + 4]) {
    over.writeUInt32LE(size, 8);
    assert.throws(() => validateGlb(over.subarray(0, size)), InvalidGlb);
  }
});

test('落盘与回读沿用 300 MiB：等值文件可保存并原样读回，多 1 字节的文件拒绝', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-model-size-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = await largeGlb(MAX_MODEL_BYTES);
  const file = join(root, 'edge.glb');
  await writeFile(file, data);
  assert.equal((await readBounded(file, MAX_MODEL_BYTES)).length, MAX_MODEL_BYTES);
  await truncate(file, MAX_MODEL_BYTES + 1);
  await assert.rejects(readBounded(file, MAX_MODEL_BYTES), /大小无效/);
  const { src } = await saveModel(root, data, signal);
  assert.equal(src, sha256Hex(data));
  assert.ok((await readModel(root, src)).equals(data));
});

test('网页导入入口按 300 MiB 收 GLB：声明超限提前拒绝，实际字节超限拒绝，等值模型可导入并原样取回', async t => {
  const { origin } = await startServer(t);
  const url = origin + '/models/import';
  const headers: UploadHeaders = { Origin: origin, 'Content-Type': 'application/octet-stream' };
  assert.deepEqual(await declared(url, headers, MAX_MODEL_BYTES + 1), { status: 413, error: '文件不能超过 300 MiB' });
  // 64 MiB 的通用素材上限不拦 GLB，只在超过 300 MiB 的实际字节处拒绝。
  assert.equal((await streamed(url, headers, 64 * MiB + 1)).status, 422);
  assert.deepEqual(await streamed(url, headers, MAX_MODEL_BYTES + 1), { status: 413, error: 'GLB 不能超过 300 MiB' });
  const model = await largeGlb(MAX_MODEL_BYTES);
  const res = await fetch(url, { method: 'POST', headers, body: new Uint8Array(model) });
  const saved = await res.json();
  assert.equal(res.status, 200, JSON.stringify(saved));
  assert.equal(saved.src, sha256Hex(model));
  const served = await fetch(`${origin}/models/${saved.src}.glb`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'model/gltf-binary');
  assert.ok(Buffer.from(await served.arrayBuffer()).equals(model));
});

test('通用素材入口仍是 64 MiB，拾取图仍是 32 MiB，不随 GLB 上限放宽', async t => {
  const { home, origin } = await startServer(t);
  const url = origin + '/media/import';
  const headers: UploadHeaders = { Origin: origin, 'Content-Type': 'application/octet-stream' };
  const tooLarge = { status: 413, error: '文件不能超过 64 MiB' };
  assert.deepEqual(await declared(url, headers, 64 * MiB + 1), tooLarge);
  assert.deepEqual(await streamed(url, headers, 64 * MiB + 1), tooLarge);
  const id = 'a'.repeat(64);
  const file = join(home, 'model-picks', id + '.png');
  await mkdir(path.dirname(file), { recursive: true });
  const status = async () => {
    const response = await fetch(`${origin}/models/picks/${id}.png`);
    await response.arrayBuffer();
    return response.status;
  };
  await writeFile(file, Buffer.alloc(32 * MiB));
  assert.equal(await status(), 200);
  await appendFile(file, Buffer.alloc(1));
  assert.equal(await status(), 404);
});
