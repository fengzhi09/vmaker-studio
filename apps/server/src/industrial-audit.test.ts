import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  IndustrialAuditMeasurementsSchema,
  IndustrialAuditRequestSchema,
  IndustrialAuditResultSchema,
} from '@vmaker/shared';
import { auditIndustrialModel, fitPropAssembly, reconstructProp } from './reconstruction.js';
import { StoreError } from './store.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function makeGlb(): Buffer {
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'synthetic-box', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, type: 'VEC3', componentType: 5126, count: 3 }],
  }));
  const padded = Math.ceil(json.length / 4) * 4;
  const bin = Buffer.alloc(36);
  [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, i) => bin.writeFloatLE(v, i * 4));
  const total = 12 + 8 + padded + 8 + bin.length;
  const out = Buffer.alloc(total);
  out.write('glTF', 0, 'latin1');
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(padded, 12);
  out.write('JSON', 16, 'latin1');
  json.copy(out, 20);
  out.fill(0x20, 20 + json.length, 20 + padded);
  out.writeUInt32LE(bin.length, 20 + padded);
  out.write('BIN\0', 24 + padded, 'latin1');
  bin.copy(out, 28 + padded);
  return out;
}

async function makeRoot(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-industrial-audit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function putMedia(root: string, bytes = JPEG): Promise<string> {
  const id = sha256(bytes);
  await mkdir(join(root, 'media'), { recursive: true });
  await writeFile(join(root, 'media', id + '.jpg'), bytes);
  return id;
}

async function putModel(root: string, bytes = makeGlb()): Promise<string> {
  const src = sha256(bytes);
  await mkdir(join(root, 'models'), { recursive: true });
  await writeFile(join(root, 'models', src + '.glb'), bytes);
  return src;
}

function fakeSource(logPath: string, body: string): string {
  return [
    '"use strict";',
    'const fs = require("node:fs");',
    'const crypto = require("node:crypto");',
    'const LOG = ' + JSON.stringify(logPath) + ';',
    'const args = process.argv.slice(2);',
    'const value = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };',
    'function viewHashes() {',
    '  return { sheet: crypto.createHash("sha256").update(fs.readFileSync(value("--sheet"))).digest("hex"),',
    '    model: crypto.createHash("sha256").update(fs.readFileSync(value("--model"))).digest("hex") };',
    '}',
    body,
  ].join('\n');
}

async function writeFake(dir: string, name: string, logPath: string, body: string): Promise<string> {
  const file = join(dir, name + '.cjs');
  await writeFile(file, fakeSource(logPath, body), { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

const MEASUREMENTS = {
  subjectPixels: 1000,
  validTriangles: 2000,
  degenerateTriangles: 3,
  sizeM: [0.24, 0.3, 0.18] as [number, number, number],
  iou: { front: 0.72, left: 0.65, back: 0.61 },
  rotors: [{ name: '滚刷', axis: [0, 1, 0] as [number, number, number], minGapMm: 0, maxGapMm: 2.5 }],
  warnings: ['复核仅对照输入图与模型体积，不代表制造合格。'],
};

const okBody = [
  'fs.writeFileSync(LOG, JSON.stringify({ args, files: viewHashes() }));',
  'process.stdout.write(' + JSON.stringify(JSON.stringify(MEASUREMENTS)) + ');',
].join('\n');

test('共享契约：请求、量测与结果严格校验并保留边界', () => {
  const baseReq = { sheet: 'a'.repeat(64), src: 'b'.repeat(64), heightM: 1 };
  assert.equal(IndustrialAuditRequestSchema.safeParse(baseReq).success, true);
  assert.equal(IndustrialAuditRequestSchema.safeParse({ ...baseReq, heightM: 0.05 }).success, true);
  assert.equal(IndustrialAuditRequestSchema.safeParse({ ...baseReq, heightM: 5 }).success, true);
  assert.equal(IndustrialAuditRequestSchema.safeParse({ ...baseReq, heightM: 0.049 }).success, false);
  assert.equal(IndustrialAuditRequestSchema.safeParse({ ...baseReq, heightM: 5.01 }).success, false);
  assert.equal(IndustrialAuditRequestSchema.safeParse({ ...baseReq, sheet: 'A'.repeat(64) }).success, false);
  assert.equal(IndustrialAuditRequestSchema.safeParse({ ...baseReq, src: 'b'.repeat(63) }).success, false);
  assert.equal(IndustrialAuditRequestSchema.safeParse({ ...baseReq, extra: true }).success, false);
  assert.equal(IndustrialAuditRequestSchema.safeParse({ ...baseReq, heightM: Number.NaN }).success, false);

  assert.equal(IndustrialAuditMeasurementsSchema.safeParse(MEASUREMENTS).success, true);
  const m = MEASUREMENTS;
  const bad = [
    { ...m, subjectPixels: 0 },
    { ...m, subjectPixels: 18_000_001 },
    { ...m, validTriangles: 0 },
    { ...m, validTriangles: 2_000_001 },
    { ...m, degenerateTriangles: -1 },
    { ...m, sizeM: [0, 0.3, 0.2] },
    { ...m, iou: { front: 1.1, left: 0.5, back: 0.5 } },
    { ...m, rotors: [{ ...m.rotors[0], axis: [1, 1, 0] }] },
    { ...m, rotors: [{ ...m.rotors[0], name: '   ' }] },
    { ...m, rotors: [{ ...m.rotors[0], name: 'x'.repeat(161) }] },
    { ...m, rotors: Array.from({ length: 121 }, () => m.rotors[0]) },
    { ...m, warnings: Array.from({ length: 65 }, () => 'w') },
    { ...m, warnings: ['x'.repeat(501)] },
    { ...m, extra: 1 },
  ];
  for (const [i, item] of bad.entries()) {
    assert.equal(IndustrialAuditMeasurementsSchema.safeParse(item).success, false, 'invalid measurement ' + i);
  }

  const result = {
    ...m,
    schema: 'vmaker.industrial-audit.v1',
    sheet: baseReq.sheet,
    src: baseReq.src,
    heightM: 1,
    ratio: 2,
    heightErrorMm: -700,
    reviewRequired: true,
  };
  assert.equal(IndustrialAuditResultSchema.safeParse(result).success, true);
  assert.equal(IndustrialAuditResultSchema.safeParse({ ...result, reviewRequired: false }).success, false);
  assert.equal(IndustrialAuditResultSchema.safeParse({ ...result, schema: 'other' }).success, false);
  assert.equal(IndustrialAuditResultSchema.safeParse({ ...result, ratio: Number.POSITIVE_INFINITY }).success, false);
  assert.equal(IndustrialAuditResultSchema.safeParse({ ...result, extra: true }).success, false);
});

test('auditIndustrialModel：隔离读取两份文件、只传两参数并由服务端组装结果', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root);
  const glb = makeGlb();
  const src = await putModel(root, glb);
  const logPath = join(root, 'ok.log');
  const script = await writeFake(root, 'ok', logPath, okBody);
  const request = { sheet, src, heightM: 0.3 };
  const result = await auditIndustrialModel(request, root, new AbortController().signal, {
    scriptPath: script,
    python: process.execPath,
  });
  assert.equal(IndustrialAuditResultSchema.safeParse(result).success, true);
  assert.deepEqual(request, { sheet, src, heightM: 0.3 });
  assert.equal(result.schema, 'vmaker.industrial-audit.v1');
  assert.equal(result.sheet, sheet);
  assert.equal(result.src, src);
  assert.equal(result.heightM, 0.3);
  assert.deepEqual(result.sizeM, MEASUREMENTS.sizeM);
  assert.equal(result.ratio, 2);
  assert.equal(result.heightErrorMm, 0);
  assert.equal(result.reviewRequired, true);
  assert.deepEqual(result.rotors, MEASUREMENTS.rotors);

  const logged = JSON.parse(await readFile(logPath, 'utf8')) as {
    args: string[]; files: { sheet: string; model: string };
  };
  assert.equal(logged.args.length, 4);
  assert.deepEqual(logged.args.filter((a) => a.startsWith('--')), ['--sheet', '--model']);
  assert.equal(logged.args[0], '--sheet');
  assert.equal(logged.args[2], '--model');
  assert.equal(logged.files.sheet, sheet);
  assert.equal(logged.files.model, src);
  assert.equal(existsSync(logged.args[1]!), false, '临时工作区应清理');
  assert.equal(existsSync(logged.args[3]!), false, '临时工作区应清理');
  assert.deepEqual(await readdir(join(root, 'media')), [sheet + '.jpg']);
  assert.deepEqual(await readdir(join(root, 'models')), [src + '.glb']);
  assert.ok((await readFile(join(root, 'models', src + '.glb'))).equals(glb), '原模型不得被修改');
  assert.deepEqual((await readdir(root)).sort(), ['media', 'models', 'ok.cjs', 'ok.log']);
});

test('auditIndustrialModel：无效参数、缺失文件与取消不启动子进程', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root);
  const src = await putModel(root);
  const logPath = join(root, 'never.log');
  const script = await writeFake(root, 'never', logPath, 'fs.writeFileSync(LOG, "{}");');
  const badInputs: unknown[] = [
    { sheet, src, heightM: 1, extra: true },
    { sheet, src, heightM: 0.01 },
    { sheet, src, heightM: 6 },
    { sheet: 'a'.repeat(64), src, heightM: 1 },
    { sheet, src: 'b'.repeat(64), heightM: 1 },
    null,
  ];
  for (const bad of badInputs) {
    await assert.rejects(
      auditIndustrialModel(bad, root, new AbortController().signal, { scriptPath: script, python: process.execPath }),
      (err: unknown) => err instanceof StoreError,
    );
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    auditIndustrialModel({ sheet, src, heightM: 1 }, root, controller.signal, { scriptPath: script, python: process.execPath }),
    (err: unknown) => err instanceof Error && err.message === '操作已取消',
  );
  assert.equal(existsSync(logPath), false, '无效或取消请求不得启动引擎');
});

test('auditIndustrialModel：脚本失败、路径与密钥脱敏、非法输出和超时均拒绝', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root);
  const src = await putModel(root);
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  t.after(() => { console.error = original; });

  const fail = await writeFake(root, 'fail', join(root, 'fail.log'), [
    'process.stderr.write("api_key=secret-value-123456\\n");',
    'process.stdout.write(JSON.stringify({ error: "参考图与模型尺度不匹配。" }));',
    'process.exitCode = 3;',
  ].join('\n'));
  await assert.rejects(
    auditIndustrialModel({ sheet, src, heightM: 1 }, root, new AbortController().signal, { scriptPath: fail, python: process.execPath }),
    (err: unknown) => err instanceof StoreError && err.code === 'INDUSTRIAL_AUDIT_FAILED'
      && err.message === '工业产品复核失败：参考图与模型尺度不匹配。',
  );
  assert.equal(logs.some((line) => line.includes('secret-value-123456')), false);
  assert.equal(logs.some((line) => line.includes('api_key=***')), true);

  const unsafe = await writeFake(root, 'unsafe', join(root, 'unsafe.log'), [
    'process.stdout.write(JSON.stringify({ error: "/tmp/secret 无法读取" }));',
    'process.exitCode = 2;',
  ].join('\n'));
  await assert.rejects(
    auditIndustrialModel({ sheet, src, heightM: 1 }, root, new AbortController().signal, { scriptPath: unsafe, python: process.execPath }),
    (err: unknown) => err instanceof StoreError && err.message === '工业产品复核失败，未生成可用结果。' && !err.message.includes('/tmp'),
  );

  const invalidBodies = [
    'process.stdout.write("not json");',
    'process.stdout.write(JSON.stringify({ error: "错误契约" }));',
    'process.stdout.write(JSON.stringify(' + JSON.stringify({ ...MEASUREMENTS, extra: true }) + '));',
    'process.stdout.write(JSON.stringify(' + JSON.stringify({ ...MEASUREMENTS, rotors: [{ ...MEASUREMENTS.rotors[0], axis: [0, 0, 2] }] }) + '));',
  ];
  for (const [i, body] of invalidBodies.entries()) {
    const script = await writeFake(root, 'invalid-' + i, join(root, 'invalid-' + i + '.log'), body);
    await assert.rejects(
      auditIndustrialModel({ sheet, src, heightM: 1 }, root, new AbortController().signal, { scriptPath: script, python: process.execPath }),
      (err: unknown) => err instanceof StoreError && err.code === 'INDUSTRIAL_AUDIT_FAILED',
    );
  }

  const slow = await writeFake(root, 'slow-timeout', join(root, 'slow.log'), [
    'setTimeout(() => process.stdout.write(' + JSON.stringify(JSON.stringify(MEASUREMENTS)) + '), 5000);',
  ].join('\n'));
  await assert.rejects(
    auditIndustrialModel({ sheet, src, heightM: 1 }, root, new AbortController().signal, {
      scriptPath: slow, python: process.execPath, timeoutMs: 40,
    }),
    (err: unknown) => err instanceof StoreError && err.code === 'INDUSTRIAL_AUDIT_TIMEOUT',
  );
});

test('auditIndustrialModel：同工作目录互斥并可与取消后释放锁', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root);
  const src = await putModel(root);
  const slow = await writeFake(root, 'slow', join(root, 'slow-ok.log'), [
    'setTimeout(() => process.stdout.write(' + JSON.stringify(JSON.stringify(MEASUREMENTS)) + '), 250);',
  ].join('\n'));
  const options = { scriptPath: slow, python: process.execPath, timeoutMs: 5000 };
  const first = auditIndustrialModel({ sheet, src, heightM: 0.3 }, root, new AbortController().signal, options);
  await assert.rejects(
    auditIndustrialModel({ sheet, src, heightM: 0.3 }, root, new AbortController().signal, options),
    (err: unknown) => err instanceof StoreError && err.code === 'BUSY',
  );
  await assert.rejects(
    fitPropAssembly({
      name: '互斥', views: { sheet }, heightM: 1, detail: 'low',
      spec: { parts: [
        { name: '机身', shape: 'box', color: '#ffffff', position: [0, 0.5, 0], size: [1, 1, 1], rotation: [0, 0, 0] },
        { name: '轮', shape: 'cylinder', color: '#222222', position: [0.5, 0.1, 0], size: [0.2, 0.2, 0.1], rotation: [0, 0, 90], role: 'rotor' },
      ] },
    }, root, new AbortController().signal, { scriptPath: slow, python: process.execPath }),
    (err: unknown) => err instanceof StoreError && err.code === 'BUSY',
  );
  await assert.rejects(
    reconstructProp({ engine: 'visual-hull', detail: 'low', views: { sheet } }, root, new AbortController().signal, {
      scriptPath: slow, python: process.execPath,
    }),
    (err: unknown) => err instanceof StoreError && err.code === 'BUSY',
  );
  const done = await first;
  assert.equal(done.schema, 'vmaker.industrial-audit.v1');

  const controller = new AbortController();
  const cancelled = auditIndustrialModel({ sheet, src, heightM: 0.3 }, root, controller.signal, options);
  controller.abort();
  await assert.rejects(cancelled, (err: unknown) => err instanceof Error && err.message === '操作已取消');
  const again = await auditIndustrialModel({ sheet, src, heightM: 0.3 }, root, new AbortController().signal, {
    scriptPath: await writeFake(root, 'fast', join(root, 'fast.log'), okBody),
    python: process.execPath,
  });
  assert.equal(again.ratio, 2);
  assert.ok((await stat(join(root, 'media', sheet + '.jpg'))).isFile());
});
