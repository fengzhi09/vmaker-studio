import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  PropReconstructionRequestSchema,
  PropReconstructionResultSchema,
  PropReconstructionStatusSchema,
  type PropReconstructionRequest,
  type PropReconstructionResult,
  type PropReconstructionStatus,
} from '@vmaker/shared';
import { reconstructProp, reconstructStatus } from './reconstruction.js';
import { readModel } from './model-files.js';
import { validateGlb } from './model-glb.js';
import { createRoutes } from './routes.js';
import { ProjectStore, StoreError } from './store.js';

const signal = new AbortController().signal;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

function jpegVariant(n: number): Buffer {
  return Buffer.from([...JPEG.subarray(0, 10), 0x41 + n, ...JPEG.subarray(10)]);
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeGlb(): Buffer {
  const verts = Buffer.alloc(36);
  const values = [0, 0, 0, 1, 0, 0, 0, 1, 0];
  for (let i = 0; i < values.length; i += 1) verts.writeFloatLE(values[i]!, i * 4);
  const idx = Buffer.alloc(8);
  idx.writeUInt16LE(0, 0);
  idx.writeUInt16LE(1, 2);
  idx.writeUInt16LE(2, 4);
  const bin = Buffer.concat([verts, idx]);
  const doc = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
  };
  let json = Buffer.from(JSON.stringify(doc), 'utf8');
  while (json.length % 4 !== 0) json = Buffer.concat([json, Buffer.from(' ')]);
  const total = 12 + 8 + json.length + 8 + bin.length;
  const out = Buffer.alloc(total);
  out.write('glTF', 0, 'latin1');
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(json.length, 12);
  out.write('JSON', 16, 'latin1');
  json.copy(out, 20);
  const binStart = 20 + json.length;
  out.writeUInt32LE(bin.length, binStart);
  out.write('BIN\0', binStart + 4, 'latin1');
  bin.copy(out, binStart + 8);
  return out;
}

const GLB = makeGlb();
const GLB_B64 = GLB.toString('base64');

function fakeSource(logPath: string, body: string): string {
  const header = [
    '#!/usr/bin/env node',
    '"use strict";',
    'const fs = require("node:fs");',
    'const crypto = require("node:crypto");',
    'const GLB = Buffer.from(' + JSON.stringify(GLB_B64) + ', "base64");',
    'const LOG = ' + JSON.stringify(logPath) + ';',
    'const rawArgs = process.argv.slice(2);',
    'const args = rawArgs[0] && rawArgs[0].endsWith("reconstruct.py") ? rawArgs.slice(1) : rawArgs;',
    'const value = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };',
    'function writeGlb() { const out = value("--output"); if (!out) throw new Error("no output"); fs.writeFileSync(out, GLB); }',
    'function record(extra) { fs.writeFileSync(LOG, JSON.stringify(Object.assign({ args }, extra || {}))); }',
    'function hashes() {',
    '  const files = {};',
    '  for (const name of ["sheet", "front", "left", "back"]) {',
    '    const p = value("--" + name);',
    '    if (p) files[name] = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");',
    '  }',
    '  return files;',
    '}',
  ].join('\n');
  return header + '\n' + body + '\n';
}

async function writeFake(dir: string, name: string, logPath: string, body: string): Promise<string> {
  const file = join(dir, name + '.cjs');
  await writeFile(file, fakeSource(logPath, body), { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

async function makeRoot(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-recon-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function putMedia(root: string, bytes: Buffer): Promise<string> {
  const id = sha256(bytes);
  await mkdir(join(root, 'media'), { recursive: true });
  await writeFile(join(root, 'media', id + '.jpg'), bytes);
  return id;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function noModelsSaved(root: string): Promise<boolean> {
  const dir = join(root, 'models');
  if (!existsSync(dir)) return true;
  return (await readdir(dir)).length === 0;
}

const okBody = [
  'const result = { engine: value("--engine"), triangles: 1, iou: { front: 0.91, left: 0.82, back: 0.73 }, warnings: ["静态网格；仅按三视图剪影回投检查。"] };',
  'record({ files: hashes() });',
  'writeGlb();',
  'process.stdout.write(JSON.stringify(result));',
].join('\n');

const statusOkBody = [
  'if (!args.includes("--status")) process.exit(2);',
  'process.stdout.write(JSON.stringify({ engines: { "pixal3d-mv": { available: false, reason: "未安装官方源码。" }, "hunyuan3d-2mv": { available: false, reason: "未找到本机权重。" }, "visual-hull": { available: true } } }));',
].join('\n');

const statusExpected: PropReconstructionStatus = {
  engines: {
    'pixal3d-mv': { available: false, reason: '未安装官方源码。' },
    'hunyuan3d-2mv': { available: false, reason: '未找到本机权重。' },
    'visual-hull': { available: true },
  },
};

test('共享协议：请求/结果/状态严格校验与高度范围', () => {
  const sheet: PropReconstructionRequest = PropReconstructionRequestSchema.parse({
    engine: 'visual-hull', detail: 'high', heightM: 0.9, views: { sheet: 'a'.repeat(64) },
  });
  assert.equal(sheet.engine, 'visual-hull');
  const three = PropReconstructionRequestSchema.parse({
    engine: 'pixal3d-mv', detail: 'ultra', views: { front: '1'.repeat(64), left: '2'.repeat(64), back: '3'.repeat(64) },
  });
  assert.equal(PropReconstructionRequestSchema.safeParse({ ...three, heightM: 1 }).success, true);
  const invalid = [
    { ...three, engine: 'other' },
    { ...three, detail: 'extreme' },
    { ...three, heightM: 0.04 },
    { ...three, heightM: 5.01 },
    { ...three, heightM: Number.NaN },
    { ...three, heightM: Number.POSITIVE_INFINITY },
    { ...three, extra: true },
    { ...three, views: { sheet: 'a'.repeat(64), front: '1'.repeat(64), left: '2'.repeat(64), back: '3'.repeat(64) } },
    { ...three, views: { front: '1'.repeat(64), left: '2'.repeat(64) } },
    { ...three, views: { front: 'A'.repeat(64), left: '2'.repeat(64), back: '3'.repeat(64) } },
    { ...three, views: { sheet: 'abc' } },
    { ...three, views: { front: '1'.repeat(64), left: '2'.repeat(64), back: '3'.repeat(64), extra: '4'.repeat(64) } },
  ];
  for (const item of invalid) assert.equal(PropReconstructionRequestSchema.safeParse(item).success, false, JSON.stringify(item));

  const result: PropReconstructionResult = PropReconstructionResultSchema.parse({
    src: 'b'.repeat(64), engine: 'hunyuan3d-2mv', triangles: 1200,
    iou: { front: 0.9, left: 0.8, back: 0.7 }, warnings: ['静态网格，仅三视图回投检查。'],
  });
  assert.equal(result.engine, 'hunyuan3d-2mv');
  for (const bad of [
    { ...result, src: 'xyz' },
    { ...result, triangles: 0 },
    { ...result, triangles: 1.5 },
    { ...result, iou: { front: 1.1, left: 0.8, back: 0.7 } },
    { ...result, iou: { front: 0.9, left: 0.8 } },
    { ...result, warnings: 'none' },
    { ...result, extra: true },
  ]) {
    assert.equal(PropReconstructionResultSchema.safeParse(bad).success, false);
  }

  assert.equal(PropReconstructionStatusSchema.safeParse(statusExpected).success, true);
  assert.equal(PropReconstructionStatusSchema.safeParse({ engines: { 'visual-hull': { available: true } } }).success, false);
  assert.equal(PropReconstructionStatusSchema.safeParse({ ...statusExpected, extra: true }).success, false);
  assert.equal(PropReconstructionStatusSchema.safeParse({ engines: { ...statusExpected.engines, extra: { available: true } } }).success, false);
});

test('status：正常返回、坏参数、无效输出、超时与 Python 缺失都不抛系统错误', async (t) => {
  const root = await makeRoot(t);
  const okLog = join(root, 'status-ok.log');
  const okScript = await writeFake(root, 'status-ok', okLog, statusOkBody);
  const opts = (script: string, extra: object = {}) => ({ scriptPath: script, python: process.execPath, ...extra });

  const status = await reconstructStatus({}, signal, opts(okScript));
  assert.deepEqual(status, statusExpected);
  assert.equal(existsSync(okLog), false, 'status 不写临时业务文件');

  await assert.rejects(
    reconstructStatus({ extra: true }, signal, opts(okScript)),
    (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST',
  );
  await assert.rejects(
    reconstructStatus(undefined, signal, opts(okScript)),
    (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST',
  );

  const badScript = await writeFake(root, 'status-bad', join(root, 'status-bad.log'), 'process.stdout.write(JSON.stringify({ bad: "raw-marker" }));');
  const bad = await reconstructStatus({}, signal, opts(badScript));
  assert.equal(bad.engines['pixal3d-mv'].available, false);
  assert.equal(bad.engines['hunyuan3d-2mv'].available, false);
  assert.equal(bad.engines['visual-hull'].available, false);
  assert.doesNotMatch(JSON.stringify(bad), /raw-marker/);

  const failScript = await writeFake(root, 'status-fail', join(root, 'status-fail.log'), 'process.stderr.write("stderr-marker"); process.exit(4);');
  const failed = await reconstructStatus({}, signal, opts(failScript));
  assert.equal(failed.engines['visual-hull'].available, false);
  assert.doesNotMatch(JSON.stringify(failed), /stderr-marker/);

  const sleepScript = await writeFake(root, 'status-sleep', join(root, 'status-sleep.log'), 'setTimeout(() => {}, 60000);');
  const timedOut = await reconstructStatus({}, signal, opts(sleepScript, { statusTimeoutMs: 150 }));
  assert.equal(timedOut.engines['visual-hull'].available, false);
  assert.match(timedOut.engines['visual-hull'].reason ?? '', /超时/);

  const missing = await reconstructStatus({}, signal, { scriptPath: '/nonexistent/reconstruct.py', python: '/nonexistent/python-xyz' });
  assert.equal(missing.engines['pixal3d-mv'].available, false);
  assert.equal(missing.engines['hunyuan3d-2mv'].available, false);
  assert.equal(missing.engines['visual-hull'].available, false);
  assert.ok(missing.engines['visual-hull'].reason);

  await assert.rejects(
    reconstructStatus({}, AbortSignal.abort(), opts(okScript)),
    /操作已取消/,
  );
});

test('reconstructProp：三格总图默认高度 1，输入快照只读校验且产物真实入库', async (t) => {
  const root = await makeRoot(t);
  const sheetBytes = jpegVariant(1);
  const sheetId = await putMedia(root, sheetBytes);
  const log = join(root, 'ok.log');
  const script = await writeFake(root, 'ok', log, okBody);
  const result = await reconstructProp(
    { engine: 'visual-hull', detail: 'high', views: { sheet: sheetId } },
    root,
    signal,
    { scriptPath: script, python: process.execPath },
  );
  assert.equal(PropReconstructionResultSchema.safeParse(result).success, true);
  assert.equal(result.src, sha256(GLB));
  assert.equal(result.engine, 'visual-hull');
  assert.equal(result.triangles, 1);
  assert.deepEqual(result.iou, { front: 0.91, left: 0.82, back: 0.73 });
  assert.deepEqual(result.warnings, ['静态网格；仅按三视图剪影回投检查。']);
  const saved = await readModel(root, result.src);
  assert.deepEqual(saved, GLB);
  assert.ok(validateGlb(saved).length > 0);

  const logged = JSON.parse(await readFile(log, 'utf8')) as { args: string[]; files: Record<string, string> };
  assert.deepEqual(logged.args.slice(0, 6), ['--engine', 'visual-hull', '--detail', 'high', '--height-m', '1']);
  const outIndex = logged.args.indexOf('--output');
  assert.equal(logged.args[outIndex + 1], join(dirname(logged.args[outIndex + 1]!), 'result.glb'));
  assert.equal(logged.args[logged.args.indexOf('--sheet') + 1], join(dirname(logged.args[outIndex + 1]!), 'sheet.jpg'));
  assert.equal(logged.args[logged.args.length - 1], '--require-structure');
  assert.equal(logged.files.sheet, sheetId);
  assert.deepEqual(await readFile(join(root, 'media', sheetId + '.jpg')), sheetBytes);
  assert.match(dirname(logged.args[outIndex + 1]!), /[\\/]\.clip-/);
  const leftovers = (await readdir(join(root, 'media'))).filter((name) => name.startsWith('.clip-'));
  assert.deepEqual(leftovers, [], '临时目录必须清理');
});

test('reconstructProp：三文件视图在执行前拒绝，sheet 主路径仍校验引擎一致', async (t) => {
  const root = await makeRoot(t);
  const frontId = await putMedia(root, jpegVariant(2));
  const leftId = await putMedia(root, jpegVariant(3));
  const backId = await putMedia(root, jpegVariant(4));
  const log = join(root, 'three.log');
  const script = await writeFake(root, 'three', log, okBody);
  for (const views of [
    { front: frontId, left: leftId, back: backId },
    { front: frontId, left: leftId, back: frontId },
  ]) {
    await assert.rejects(
      reconstructProp(
        { engine: 'hunyuan3d-2mv', detail: 'ultra', heightM: 0.9, views },
        root,
        signal,
        { scriptPath: script, python: process.execPath },
      ),
      (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST'
        && err.message === '请生成或导入一张6列×5行的30格结构设计稿',
    );
  }
  assert.equal(existsSync(log), false, '三文件请求不得启动重建子进程');
  assert.equal(await noModelsSaved(root), true);

  const mismatch = await writeFake(root, 'mismatch', join(root, 'mismatch.log'), [
    'writeGlb();',
    'process.stdout.write(JSON.stringify({ engine: "pixal3d-mv", triangles: 1, iou: { front: 0.9, left: 0.8, back: 0.7 }, warnings: [] }));',
  ].join('\n'));
  await assert.rejects(
    reconstructProp(
      { engine: 'visual-hull', detail: 'high', views: { sheet: frontId } },
      root, signal, { scriptPath: mismatch, python: process.execPath },
    ),
    (err: unknown) => err instanceof StoreError && err.code === 'RECONSTRUCT_FAILED' && /引擎与请求不一致/.test(err.message),
  );
});

test('reconstructProp：非法参数、坏图、SHA 不符、非 JPEG 与符号链接均在启动子进程前拒绝', async (t) => {
  const root = await makeRoot(t);
  const goodBytes = jpegVariant(5);
  const goodId = await putMedia(root, goodBytes);
  const log = join(root, 'never.log');
  const script = await writeFake(root, 'never', log, okBody);
  const opts = { scriptPath: script, python: process.execPath };
  const badParams: unknown[] = [
    undefined,
    null,
    {},
    { engine: 'unknown', detail: 'high', views: { sheet: goodId } },
    { engine: 'visual-hull', detail: 'extreme', views: { sheet: goodId } },
    { engine: 'visual-hull', detail: 'high', heightM: 0.04, views: { sheet: goodId } },
    { engine: 'visual-hull', detail: 'high', heightM: 5.01, views: { sheet: goodId } },
    { engine: 'visual-hull', detail: 'high', heightM: Number.NaN, views: { sheet: goodId } },
    { engine: 'visual-hull', detail: 'high', views: { sheet: goodId }, extra: 1 },
    { engine: 'visual-hull', detail: 'high', views: { sheet: goodId, front: goodId } },
    { engine: 'visual-hull', detail: 'high', views: { front: goodId, left: goodId } },
    { engine: 'visual-hull', detail: 'high', views: { front: goodId, left: goodId, back: goodId } },
    { engine: 'visual-hull', detail: 'high', views: { sheet: 'A'.repeat(64) } },
    { engine: 'visual-hull', detail: 'high', views: { sheet: '0'.repeat(64) } },
  ];
  for (const params of badParams) {
    await assert.rejects(
      reconstructProp(params, root, signal, opts),
      (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST',
    );
  }

  const wrongId = sha256(Buffer.from('different'));
  await mkdir(join(root, 'media'), { recursive: true });
  await writeFile(join(root, 'media', wrongId + '.jpg'), goodBytes);
  await assert.rejects(
    reconstructProp({ engine: 'visual-hull', detail: 'high', views: { sheet: wrongId } }, root, signal, opts),
    (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST',
  );

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const pngId = await putMedia(root, png);
  await assert.rejects(
    reconstructProp({ engine: 'visual-hull', detail: 'high', views: { sheet: pngId } }, root, signal, opts),
    (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST',
  );

  const realBytes = jpegVariant(6);
  const realId = sha256(realBytes);
  await writeFile(join(root, 'outside.jpg'), realBytes);
  await symlink(join(root, 'outside.jpg'), join(root, 'media', realId + '.jpg'));
  await assert.rejects(
    reconstructProp({ engine: 'visual-hull', detail: 'high', views: { sheet: realId } }, root, signal, opts),
    (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST',
  );

  assert.equal(existsSync(log), false, '非法输入不得启动重建子进程');
  await assert.rejects(
    reconstructProp({ engine: 'visual-hull', detail: 'high', views: { sheet: goodId } }, root, AbortSignal.abort(), opts),
    /操作已取消/,
  );
  assert.equal(existsSync(log), false);

  const ok = await reconstructProp({ engine: 'visual-hull', detail: 'high', views: { sheet: goodId } }, root, signal, opts);
  assert.equal(ok.src, sha256(GLB));
});

test('reconstructProp：严格拒绝子进程坏结果、坏 GLB 且不留模型', async (t) => {
  const root = await makeRoot(t);
  const id = await putMedia(root, jpegVariant(7));
  const validResult = JSON.stringify({ engine: 'visual-hull', triangles: 1, iou: { front: 0.9, left: 0.8, back: 0.7 }, warnings: [] });
  const cases: Array<{ name: string; body: string; pattern?: RegExp }> = [
    { name: 'not-json', body: 'process.stdout.write("not-json-raw");', pattern: /格式无效/ },
    { name: 'extra-field', body: 'writeGlb(); process.stdout.write(JSON.stringify(Object.assign({}, ' + validResult + ', { extra: 1 })));', pattern: /不符合契约/ },
    { name: 'src-field', body: 'writeGlb(); process.stdout.write(JSON.stringify(Object.assign({}, ' + validResult + ', { src: "0".repeat(64) })));', pattern: /不符合契约/ },
    { name: 'bad-iou', body: 'writeGlb(); process.stdout.write(JSON.stringify({ engine: "visual-hull", triangles: 1, iou: { front: 1.2, left: 0.8, back: 0.7 }, warnings: [] }));' },
    { name: 'bad-triangles', body: 'writeGlb(); process.stdout.write(JSON.stringify({ engine: "visual-hull", triangles: 0, iou: { front: 0.9, left: 0.8, back: 0.7 }, warnings: [] }));' },
    { name: 'bad-warnings', body: 'writeGlb(); process.stdout.write(JSON.stringify({ engine: "visual-hull", triangles: 1, iou: { front: 0.9, left: 0.8, back: 0.7 }, warnings: "x" }));' },
    { name: 'empty-stdout', body: 'writeGlb();' },
    { name: 'missing-glb', body: 'process.stdout.write(' + JSON.stringify(validResult) + ');', pattern: /未生成有效/ },
    { name: 'garbage-glb', body: 'fs.writeFileSync(value("--output"), "not a glb"); process.stdout.write(' + JSON.stringify(validResult) + ');', pattern: /格式校验/ },
    { name: 'symlink-glb', body: 'fs.symlinkSync(' + JSON.stringify(join(root, 'outside.glb')) + ', value("--output")); process.stdout.write(' + JSON.stringify(validResult) + ');', pattern: /未生成有效|格式校验/ },
  ];
  await writeFile(join(root, 'outside.glb'), GLB);
  for (const item of cases) {
    const script = await writeFake(root, item.name, join(root, item.name + '.log'), item.body);
    await assert.rejects(
      reconstructProp({ engine: 'visual-hull', detail: 'high', views: { sheet: id } }, root, signal, { scriptPath: script, python: process.execPath }),
      (err: unknown) => {
        assert.ok(err instanceof StoreError);
        assert.equal(err.code, 'RECONSTRUCT_FAILED');
        assert.doesNotMatch(err.message, /not-json-raw|\/etc\/|extra/);
        if (item.pattern) assert.match(err.message, item.pattern);
        return true;
      },
      item.name,
    );
    assert.equal(await noModelsSaved(root), true, item.name + ' 不得留下模型');
  }
});

test('reconstructProp：非零退出错误脱敏，stderr 只进本地脱敏日志', async (t) => {
  const root = await makeRoot(t);
  const id = await putMedia(root, jpegVariant(8));
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...items: unknown[]) => { logs.push(items.map(String).join(' ')); };
  t.after(() => { console.error = originalError; });

  const safe = await writeFake(root, 'fail-safe', join(root, 'fail.log'), [
    'process.stderr.write("stderr-marker sk-1234567890abcdef token=abc /secret/path");',
    'process.stdout.write(JSON.stringify({ error: "模型权重不可用。" }));',
    'process.exit(3);',
  ].join('\n'));
  await assert.rejects(
    reconstructProp({ engine: 'hunyuan3d-2mv', detail: 'high', views: { sheet: id } }, root, signal, { scriptPath: safe, python: process.execPath }),
    (err: unknown) => {
      assert.ok(err instanceof StoreError);
      assert.equal(err.code, 'RECONSTRUCT_FAILED');
      assert.match(err.message, /模型权重不可用。/);
      assert.doesNotMatch(err.message, /stderr-marker|sk-1234567890abcdef|token=|\/secret\/path/);
      return true;
    },
  );
  const joined = logs.join(' ');
  assert.match(joined, /stderr-marker/);
  assert.doesNotMatch(joined, /sk-1234567890abcdef|token=abc/);

  for (const [name, body] of [
    ['fail-path', 'process.stdout.write(JSON.stringify({ error: "失败 /etc/passwd" })); process.exit(2);'],
    ['fail-invalid', 'process.stderr.write("boom-raw"); process.stdout.write("raw stdout"); process.exit(1);'],
    ['fail-extra', 'process.stdout.write(JSON.stringify({ error: "安全中文", extra: 1 })); process.exit(1);'],
    ['fail-secret', 'process.stdout.write(JSON.stringify({ error: "失败 hf_abcdefghijklmnop" })); process.exit(1);'],
    ['fail-token', 'process.stdout.write(JSON.stringify({ error: "失败 token=abc" })); process.exit(1);'],
  ] as const) {
    const script = await writeFake(root, name, join(root, name + '.log'), body);
    await assert.rejects(
      reconstructProp({ engine: 'visual-hull', detail: 'high', views: { sheet: id } }, root, signal, { scriptPath: script, python: process.execPath }),
      (err: unknown) => {
        assert.ok(err instanceof StoreError);
        assert.equal(err.code, 'RECONSTRUCT_FAILED');
        assert.equal(err.message, '道具重建失败，未生成可用模型。');
        assert.doesNotMatch(err.message, /\/etc\/passwd|boom-raw|raw stdout|extra/);
        return true;
      },
      name,
    );
  }
  assert.equal(await noModelsSaved(root), true);
});

test('reconstructProp：超时、断连中止杀进程组、并发 BUSY 与锁释放', async (t) => {
  const root = await makeRoot(t);
  const id = await putMedia(root, jpegVariant(9));
  const pidFile = join(root, 'sleep.pid');
  const sleepScript = await writeFake(root, 'sleep', pidFile, 'fs.writeFileSync(LOG, String(process.pid)); setTimeout(() => {}, 60000);');

  await assert.rejects(
    reconstructProp(
      { engine: 'visual-hull', detail: 'high', views: { sheet: id } },
      root, signal, { scriptPath: sleepScript, python: process.execPath, timeoutMs: 300 },
    ),
    (err: unknown) => err instanceof StoreError && err.code === 'RECONSTRUCT_TIMEOUT',
  );
  assert.equal(await waitFor(async () => existsSync(pidFile) && !processAlive(Number(await readFile(pidFile, 'utf8')))), true, '超时后子进程已终止');

  const pidFile2 = join(root, 'abort.pid');
  const abortScript = await writeFake(root, 'abort', pidFile2, 'fs.writeFileSync(LOG, String(process.pid)); setTimeout(() => {}, 60000);');
  const controller = new AbortController();
  const pending = reconstructProp(
    { engine: 'visual-hull', detail: 'high', views: { sheet: id } },
    root, controller.signal, { scriptPath: abortScript, python: process.execPath, timeoutMs: 5000 },
  );
  assert.equal(await waitFor(() => existsSync(pidFile2)), true, '子进程已启动');
  const pid2 = Number(await readFile(pidFile2, 'utf8'));
  controller.abort();
  await assert.rejects(pending, /操作已取消/);
  assert.equal(await waitFor(() => !processAlive(pid2)), true, '中止后子进程已终止');

  const startedFile = join(root, 'slow.started');
  const slowScript = await writeFake(root, 'slow', startedFile, [
    'record({ pid: process.pid });',
    'setTimeout(() => {',
    '  writeGlb();',
    '  process.stdout.write(JSON.stringify({ engine: value("--engine"), triangles: 1, iou: { front: 0.9, left: 0.8, back: 0.7 }, warnings: [] }));',
    '}, 450);',
  ].join('\n'));
  const first = reconstructProp(
    { engine: 'visual-hull', detail: 'high', views: { sheet: id } },
    root, signal, { scriptPath: slowScript, python: process.execPath },
  );
  assert.equal(await waitFor(() => existsSync(startedFile)), true, '首个重建已进入子进程');
  await assert.rejects(
    reconstructProp({ engine: 'visual-hull', detail: 'high', views: { sheet: id } }, root, signal, { scriptPath: slowScript, python: process.execPath }),
    (err: unknown) => err instanceof StoreError && err.code === 'BUSY',
  );
  const done = await first;
  assert.equal(done.src, sha256(GLB));
  const after = await reconstructProp(
    { engine: 'visual-hull', detail: 'high', views: { sheet: id } },
    root, signal, { scriptPath: await writeFake(root, 'after', join(root, 'after.log'), okBody), python: process.execPath },
  );
  assert.equal(after.src, sha256(GLB));
  await assert.rejects(
    reconstructProp({ engine: 'visual-hull', detail: 'high', views: { sheet: id } }, root, signal, { scriptPath: sleepScript, python: '/nonexistent/python-xyz' }),
    (err: unknown) => err instanceof StoreError && err.code === 'ENGINE_UNAVAILABLE',
  );
  assert.equal(await noModelsSaved(root), false);
});

test('reconstructProp：环境变量白名单透传预检缓存变量并排除密钥与自动下载', async (t) => {
  const root = await makeRoot(t);
  const id = await putMedia(root, jpegVariant(11));
  const log = join(root, 'env.log');
  const overrides: Record<string, string> = {
    HF_HUB_CACHE: join(root, 'hf-hub'),
    VMAKER_V5_PIXAL3D_MODEL: join(root, 'pixal-model'),
    HF_HOME: join(root, 'hf-home'),
    HF_TOKEN: 'hf_secret_token_value',
    HUGGINGFACE_HUB_TOKEN: 'hf_other_secret_value',
    OPENAI_API_KEY: 'sk-secret-value',
    AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
    MY_API_KEY: 'my-secret-value',
    HF_HUB_OFFLINE: '0',
  };
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const script = await writeFake(root, 'env', log, [
    'writeGlb();',
    'record({ env: Object.fromEntries(Object.entries(process.env).filter(([k]) => ' +
      JSON.stringify(['HF_HUB_CACHE', 'VMAKER_V5_PIXAL3D_MODEL', 'HF_HOME', 'HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'HF_DATASETS_OFFLINE', 'HF_TOKEN', 'HUGGINGFACE_HUB_TOKEN', 'OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'MY_API_KEY', 'HTTP_PROXY']) +
      '.includes(k))) });',
    'process.stdout.write(JSON.stringify({ engine: value("--engine"), triangles: 1, iou: { front: 0.9, left: 0.8, back: 0.7 }, warnings: [] }));',
  ].join('\n'));
  await reconstructProp(
    { engine: 'visual-hull', detail: 'high', views: { sheet: id } },
    root, signal, { scriptPath: script, python: process.execPath },
  );
  const logged = JSON.parse(await readFile(log, 'utf8')) as { env: Record<string, string | undefined> };
  assert.equal(logged.env.HF_HUB_CACHE, join(root, 'hf-hub'));
  assert.equal(logged.env.VMAKER_V5_PIXAL3D_MODEL, join(root, 'pixal-model'));
  assert.equal(logged.env.HF_HOME, join(root, 'hf-home'));
  assert.equal(logged.env.HF_HUB_OFFLINE, '1');
  assert.equal(logged.env.TRANSFORMERS_OFFLINE, '1');
  assert.equal(logged.env.HF_DATASETS_OFFLINE, '1');
  assert.equal(logged.env.HTTP_PROXY, 'http://127.0.0.1:9');
  for (const key of ['HF_TOKEN', 'HUGGINGFACE_HUB_TOKEN', 'OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'MY_API_KEY']) {
    assert.equal(logged.env[key], undefined, key + ' 不得透传');
  }
});

test('reconstructProp：超时与中止杀进程组会连同子孙进程一起退出', async (t) => {
  const root = await makeRoot(t);
  const id = await putMedia(root, jpegVariant(12));
  const treeBody = [
    'const { spawn } = require("node:child_process");',
    'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });',
    'record({ pid: process.pid, childPid: child.pid });',
    'setTimeout(() => {}, 60000);',
  ].join('\n');

  const timeoutLog = join(root, 'tree-timeout.log');
  const timeoutScript = await writeFake(root, 'tree-timeout', timeoutLog, treeBody);
  await assert.rejects(
    reconstructProp(
      { engine: 'visual-hull', detail: 'high', views: { sheet: id } },
      root, signal, { scriptPath: timeoutScript, python: process.execPath, timeoutMs: 400 },
    ),
    (err: unknown) => err instanceof StoreError && err.code === 'RECONSTRUCT_TIMEOUT',
  );
  assert.equal(await waitFor(() => existsSync(timeoutLog)), true, '超时脚本已启动并记录子孙进程');
  const timed = JSON.parse(await readFile(timeoutLog, 'utf8')) as { pid: number; childPid: number };
  assert.equal(
    await waitFor(() => !processAlive(timed.pid) && !processAlive(timed.childPid)),
    true,
    '超时后子进程与孙进程都已终止',
  );

  const abortLog = join(root, 'tree-abort.log');
  const abortScript = await writeFake(root, 'tree-abort', abortLog, treeBody);
  const controller = new AbortController();
  const pending = reconstructProp(
    { engine: 'visual-hull', detail: 'high', views: { sheet: id } },
    root, controller.signal, { scriptPath: abortScript, python: process.execPath, timeoutMs: 5000 },
  );
  assert.equal(await waitFor(() => existsSync(abortLog)), true, '中止脚本已启动并记录子孙进程');
  const aborted = JSON.parse(await readFile(abortLog, 'utf8')) as { pid: number; childPid: number };
  controller.abort();
  await assert.rejects(pending, /操作已取消/);
  assert.equal(
    await waitFor(() => !processAlive(aborted.pid) && !processAlive(aborted.childPid)),
    true,
    '中止后子进程与孙进程都已终止',
  );
});

async function startRoutes(t: test.TestContext, root: string): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const routes = createRoutes({ store: new ProjectStore(root), port, exportsDir: join(root, 'exports') });
  server.on('upgrade', routes.handleUpgrade);
  t.after(() => {
    routes.dispose();
    server.close();
  });
  return port;
}

async function rpc(port: number, method: string, params: object): Promise<{
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}> {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
  await once(ws, 'open');
  const id = randomUUID();
  ws.send(JSON.stringify({ id, method, params }));
  const [message] = await once(ws, 'message');
  ws.close();
  return JSON.parse(message.toString()) as { ok: boolean; result?: unknown; error?: { code: string; message: string } };
}

function restorePythonEnv(t: test.TestContext): void {
  const previous = process.env.VMAKER_V5_RECON_PYTHON;
  t.after(() => {
    if (previous === undefined) delete process.env.VMAKER_V5_RECON_PYTHON;
    else process.env.VMAKER_V5_RECON_PYTHON = previous;
  });
}

test('WS：model.reconstruct.status 与 model.reconstruct.one 全链路、参数校验与模型落库', async (t) => {
  const root = await makeRoot(t);
  restorePythonEnv(t);
  const id = await putMedia(root, jpegVariant(10));
  const statusScript = await writeFake(root, 'ws-status', join(root, 'ws-status.log'), statusOkBody);
  const log = join(root, 'ws-ok.log');
  const okScript = await writeFake(root, 'ws-ok', log, okBody);
  const port = await startRoutes(t, root);

  process.env.VMAKER_V5_RECON_PYTHON = statusScript;
  const status = await rpc(port, 'model.reconstruct.status', {});
  assert.equal(status.ok, true);
  assert.deepEqual(status.result, statusExpected);
  const badStatus = await rpc(port, 'model.reconstruct.status', { extra: true });
  assert.equal(badStatus.ok, false);
  assert.equal(badStatus.error?.code, 'BAD_REQUEST');

  process.env.VMAKER_V5_RECON_PYTHON = okScript;
  const requestObj: PropReconstructionRequest = {
    engine: 'visual-hull', detail: 'high', views: { sheet: id },
  };
  const res = await rpc(port, 'model.reconstruct.one', requestObj);
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const result = res.result as PropReconstructionResult;
  assert.equal(PropReconstructionResultSchema.safeParse(result).success, true);
  assert.equal(result.src, sha256(GLB));
  assert.equal(result.engine, 'visual-hull');
  assert.deepEqual(await readModel(root, result.src), GLB);
  const logged = JSON.parse(await readFile(log, 'utf8')) as { args: string[]; files: Record<string, string> };
  assert.deepEqual(logged.args.slice(0, 6), ['--engine', 'visual-hull', '--detail', 'high', '--height-m', '1']);
  assert.equal(logged.args[logged.args.length - 1], '--require-structure');
  assert.equal(logged.files.sheet, id);

  await rm(log);
  const legacy = await rpc(port, 'model.reconstruct.one', {
    ...requestObj, views: { front: id, left: id, back: id },
  });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.error?.code, 'BAD_REQUEST');
  assert.equal(legacy.error?.message, '请生成或导入一张6列×5行的30格结构设计稿');
  assert.equal(existsSync(log), false, '三文件 RPC 不得启动重建子进程');

  const bad = await rpc(port, 'model.reconstruct.one', { ...requestObj, extra: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.error?.code, 'BAD_REQUEST');

  const badHeight = await rpc(port, 'model.reconstruct.one', { ...requestObj, heightM: 6 });
  assert.equal(badHeight.ok, false);
  assert.equal(badHeight.error?.code, 'BAD_REQUEST');

  const missing = await rpc(port, 'model.reconstruct.one', { ...requestObj, views: { sheet: '0'.repeat(64) } });
  assert.equal(missing.ok, false);
  assert.equal(missing.error?.code, 'BAD_REQUEST');
});

test('WS：连接断开中止正在运行的重建并清理临时目录', async (t) => {
  const root = await makeRoot(t);
  restorePythonEnv(t);
  const id = await putMedia(root, jpegVariant(11));
  const pidFile = join(root, 'ws-hang.pid');
  const hangScript = await writeFake(root, 'ws-hang', pidFile, 'fs.writeFileSync(LOG, String(process.pid)); setTimeout(() => {}, 60000);');
  process.env.VMAKER_V5_RECON_PYTHON = hangScript;
  const port = await startRoutes(t, root);

  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
  await once(ws, 'open');
  ws.send(JSON.stringify({
    id: randomUUID(), method: 'model.reconstruct.one',
    params: { engine: 'visual-hull', detail: 'high', views: { sheet: id } },
  }));
  assert.equal(await waitFor(() => existsSync(pidFile)), true, '重建子进程已启动');
  const pid = Number(await readFile(pidFile, 'utf8'));
  ws.close();
  assert.equal(await waitFor(() => !processAlive(pid)), true, '断开后子进程被终止');
  assert.equal(await waitFor(async () => {
    const names = await readdir(join(root, 'media'));
    return names.every((name) => !name.startsWith('.clip-'));
  }), true, '断开后临时目录被清理');
  assert.equal(await noModelsSaved(root), true);
});
