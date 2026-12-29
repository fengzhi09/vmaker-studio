import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  AssemblyFitReportSchema,
  AssemblyFitRequestSchema,
  AssemblyFitResultSchema,
  type AssemblyFitRequest,
  type AssemblyFitResult,
  type ModelSpec,
} from '@vmaker/shared';
import { fitPropAssembly } from './reconstruction.js';
import { readModel } from './model-files.js';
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

const INPUT_SPEC: ModelSpec = {
  parts: [
    { name: '机身', shape: 'box', color: '#c0573c', position: [0, 0.25, 0], size: [0.6, 0.5, 0.4], rotation: [0, 0, 0] },
    { name: '左后轮', shape: 'cylinder', color: '#222222', position: [-0.3, 0.08, 0], size: [0.16, 0.16, 0.06], rotation: [0, 0, 90], role: 'rotor' },
  ],
};

const EXPECTED_REPORT = {
  sizeM: [0.64, 0.5, 0.46] as [number, number, number],
  beforePx: 12.5,
  afterPx: 3.25,
  groups: [{
    name: '轮组', kind: 'wheel' as const, axis: 'X' as const,
    centerM: [-0.28, 0.08, 0.03] as [number, number, number],
    radiusM: 0.08, gapMm: 2.5, source: 'front' as const,
  }],
  warnings: ['按三视图约束装配；旋向未知。'],
};

const VIEWS_SPEC: ModelSpec = {
  parts: [
    { name: '壳体', shape: 'box', color: '#888888', position: [0, 0.4, 0], size: [0.7, 0.8, 0.5], rotation: [0, 0, 0] },
    { name: '滚轮', shape: 'cylinder', color: '#222222', position: [-0.3, 0.1, 0], size: [0.2, 0.2, 0.08], rotation: [0, 0, 90], role: 'rotor' },
  ],
};

const VIEWS_REPORT = {
  sizeM: [0.8, 0.8, 0.5] as [number, number, number],
  beforePx: 10,
  afterPx: 2,
  groups: [{
    name: '滚轮', kind: 'wheel' as const, axis: 'X' as const,
    centerM: [-0.3, 0.1, 0] as [number, number, number],
    radiusM: 0.1, gapMm: 0, source: 'front' as const,
  }],
  warnings: ['滚轮位置与半径来自三视图观测。', '未观测壳体背面按左右对称假设补足。'],
};

function fakeSource(logPath: string, body: string): string {
  const header = [
    '#!/usr/bin/env node',
    '"use strict";',
    'const fs = require("node:fs");',
    'const crypto = require("node:crypto");',
    'const LOG = ' + JSON.stringify(logPath) + ';',
    'const rawArgs = process.argv.slice(2);',
    'const args = rawArgs[0] && rawArgs[0].endsWith("assembly.py") ? rawArgs.slice(1) : rawArgs;',
    'const value = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };',
    'function record(extra) { fs.writeFileSync(LOG, JSON.stringify(Object.assign({ rawArgs, args }, extra || {}))); }',
    'function readRequest() { const p = value("--request"); return p ? JSON.parse(fs.readFileSync(p, "utf8")) : null; }',
    'function viewHashes() {',
    '  const files = {};',
    '  for (const name of ["sheet", "front", "left", "back"]) {',
    '    const p = value("--" + name);',
    '    if (p) files[name] = { hash: crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex"), path: p };',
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
  const root = await mkdtemp(join(tmpdir(), 'vmaker-assembly-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function putMedia(root: string, bytes: Buffer): Promise<string> {
  const id = sha256(bytes);
  await mkdir(join(root, 'media'), { recursive: true });
  await writeFile(join(root, 'media', id + '.jpg'), bytes);
  return id;
}

async function noModelsSaved(root: string): Promise<boolean> {
  const dir = join(root, 'models');
  if (!existsSync(dir)) return true;
  return (await readdir(dir)).length === 0;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

type Logged = {
  rawArgs: string[];
  args: string[];
  request?: AssemblyFitRequest;
  files?: Record<string, { hash: string; path: string }>;
};

const okBody = [
  'const request = readRequest();',
  'record({ request, files: viewHashes() });',
  'const spec = JSON.parse(JSON.stringify(request.spec));',
  'const rotor = spec.parts.find((part) => part.role === "rotor");',
  'rotor.position = [-0.28, 0.08, 0.03];',
  'const report = ' + JSON.stringify(EXPECTED_REPORT) + ';',
  'process.stdout.write(JSON.stringify({ spec, report }));',
].join('\n');

test('共享协议：装配拟合只接受纯部件带转子模型，报告与结果严格校验', () => {
  const base = {
    name: '装配拟合',
    spec: INPUT_SPEC,
    views: { sheet: 'a'.repeat(64) },
    heightM: 0.8,
    detail: 'high',
  };
  assert.equal(AssemblyFitRequestSchema.safeParse(base).success, true);
  assert.equal(AssemblyFitRequestSchema.safeParse({
    ...base, views: { front: 'a'.repeat(64), left: 'b'.repeat(64), back: 'c'.repeat(64) }, heightM: 0.05,
  }).success, true);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, heightM: 5 }).success, true);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, heightM: 4.99 }).success, true);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, heightM: 0.049 }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, heightM: 5.01 }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, name: '' }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, name: 'x'.repeat(41) }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, extra: true }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({
    ...base, spec: { parts: INPUT_SPEC.parts, base: { src: 'f'.repeat(64) } },
  }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({
    ...base, spec: { parts: INPUT_SPEC.parts.map((part) => ({ ...part, role: part.role === 'rotor' ? undefined : part.role })) },
  }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({
    ...base, spec: { parts: INPUT_SPEC.parts, scultaScript: 'console.log(1)' },
  }).success, false);

  assert.equal(AssemblyFitReportSchema.safeParse(EXPECTED_REPORT).success, true);
  assert.equal(AssemblyFitReportSchema.safeParse({
    ...EXPECTED_REPORT,
    groups: [{ ...EXPECTED_REPORT.groups[0], gapMm: -2 }],
  }).success, true);
  assert.equal(AssemblyFitReportSchema.safeParse({
    ...EXPECTED_REPORT,
    groups: [{ ...EXPECTED_REPORT.groups[0], kind: 'rotor' }],
  }).success, false);
  assert.equal(AssemblyFitReportSchema.safeParse({
    ...EXPECTED_REPORT,
    groups: [{ ...EXPECTED_REPORT.groups[0], axis: 'A' }],
  }).success, false);
  assert.equal(AssemblyFitReportSchema.safeParse({ ...EXPECTED_REPORT, sizeM: [0.6, 0.5] }).success, false);
  assert.equal(AssemblyFitReportSchema.safeParse({ ...EXPECTED_REPORT, afterPx: -1 }).success, false);

  assert.equal(AssemblyFitResultSchema.safeParse({ src: 'a'.repeat(64), spec: INPUT_SPEC, report: EXPECTED_REPORT }).success, true);
  assert.equal(AssemblyFitResultSchema.safeParse({ src: 'A'.repeat(64), spec: INPUT_SPEC, report: EXPECTED_REPORT }).success, false);
  assert.equal(AssemblyFitResultSchema.safeParse({
    src: 'a'.repeat(64), spec: { parts: INPUT_SPEC.parts, base: { src: 'f'.repeat(64) } }, report: EXPECTED_REPORT,
  }).success, false);
});

test('共享协议：无模板 views 分支显式 source 且与模板分支严格互斥', () => {
  const base = { name: '三视图无模板', views: { sheet: 'a'.repeat(64) }, heightM: 0.8, detail: 'high' };
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, source: 'views' }).success, true);
  assert.equal(AssemblyFitRequestSchema.safeParse({
    ...base, source: 'views', views: { front: 'a'.repeat(64), left: 'b'.repeat(64), back: 'c'.repeat(64) },
  }).success, true);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, source: 'views', spec: INPUT_SPEC }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, spec: INPUT_SPEC, source: 'views' }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, source: 'template' }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, source: 'prior' }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse(base).success, false, '缺少 source 与 spec 不得隐式进入任何分支');
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, source: 'views', heightM: 6 }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, source: 'views', extra: true }).success, false);
  assert.equal(AssemblyFitRequestSchema.safeParse({ ...base, spec: INPUT_SPEC, source: undefined }).success, false);
});

test('fitPropAssembly：无模板 source=views 透传 Python 并校验纯部件转子壳体与有效报告', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root, jpegVariant(20));
  const logPath = join(root, 'views-ok.log');
  const body = [
    'const request = readRequest();',
    'record({ request, files: viewHashes() });',
    'const spec = ' + JSON.stringify(VIEWS_SPEC) + ';',
    'const report = ' + JSON.stringify(VIEWS_REPORT) + ';',
    'process.stdout.write(JSON.stringify({ spec, report }));',
  ].join('\n');
  const script = await writeFake(root, 'views-ok', logPath, body);
  const request: AssemblyFitRequest = {
    name: '无模板生成', source: 'views', views: { sheet }, heightM: 0.9, detail: 'medium',
  };
  const result: AssemblyFitResult = await fitPropAssembly(request, root, signal, {
    scriptPath: script, python: process.execPath,
  });
  assert.equal(AssemblyFitResultSchema.safeParse(result).success, true);
  assert.equal(result.src, sha256(await readModel(root, result.src)));
  assert.equal(result.spec.parts.length, VIEWS_SPEC.parts.length);
  assert.ok(result.spec.parts.some((part) => part.role === 'rotor'));
  assert.ok(result.spec.parts.some((part) => part.role !== 'rotor'));
  assert.deepEqual(result.report, VIEWS_REPORT);

  const logged = JSON.parse(await readFile(logPath, 'utf8')) as Logged;
  assert.equal((logged.request as Record<string, unknown> | undefined)?.source, 'views');
  assert.equal('spec' in (logged.request ?? {}), false, '无模板请求不得携带先验 spec');
  assert.deepEqual(logged.request, request);
  assert.equal(logged.files?.sheet?.hash, sheet);
  assert.equal(logged.args.length, 5);
  assert.ok(logged.args[1]!.endsWith('/request.json'));
  assert.ok(logged.args[3]!.endsWith('/sheet.jpg'));
  assert.equal(logged.args[4], '--require-structure');
  assert.deepEqual(await readdir(join(root, 'media')), [sheet + '.jpg']);
  assert.equal(await noModelsSaved(root), false);
});

test('fitPropAssembly：无模板结果拒绝 base、脚本、空部件、缺转子或壳体及无轮观测报告', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root, jpegVariant(21));
  const request: AssemblyFitRequest = {
    name: '拒绝不可信无模板结果', source: 'views', views: { sheet }, heightM: 1, detail: 'low',
  };
  const makeBody = (mutate: string, output = 'JSON.stringify({ spec, report })') => [
    'record({ files: viewHashes() });',
    'const spec = ' + JSON.stringify(VIEWS_SPEC) + ';',
    'const report = ' + JSON.stringify(VIEWS_REPORT) + ';',
    mutate,
    'process.stdout.write(' + output + ');',
  ].join('\n');
  const variants: Array<[string, string, string?]> = [
    ['base', 'spec.base = { src: "a".repeat(64) };'],
    ['script', 'spec.scultaScript = "console.log(1)";'],
    ['empty', 'spec.parts = [];'],
    ['no-rotor', 'spec.parts = [spec.parts[0]];'],
    ['no-shell', 'spec.parts = [spec.parts[1]];'],
    ['no-wheel-obs', 'report.groups[0].source = "prior";'],
    ['brush-only', 'report.groups[0].kind = "brush";'],
    ['empty-warnings', 'report.warnings = [];'],
    ['blank-warnings', 'report.warnings = ["  "];'],
    ['invalid-report', 'report.groups[0].axis = "W";'],
    ['extra', '', 'JSON.stringify({ spec, report, extra: true })'],
    ['missing-report', '', 'JSON.stringify({ spec })'],
    ['garbage', '', '"not json"'],
  ];
  for (const [name, mutate, output] of variants) {
    const script = await writeFake(root, 'views-reject-' + name, join(root, name + '.log'), makeBody(mutate, output));
    await assert.rejects(
      fitPropAssembly(request, root, signal, { scriptPath: script, python: process.execPath }),
      (err: unknown) => err instanceof StoreError && err.code === 'ASSEMBLY_FIT_FAILED',
      name,
    );
  }
  assert.equal(await noModelsSaved(root), true, '不可信无模板结果不得保存模型');
});

test('fitPropAssembly：无模板与模板互斥且不靠 source 缺失隐式启动', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root, jpegVariant(22));
  const logPath = join(root, 'views-never.log');
  const script = await writeFake(root, 'views-never', logPath, 'record({}); process.exit(0);');
  const base = { name: '互斥校验', views: { sheet }, heightM: 1, detail: 'low' };
  const badInputs: unknown[] = [
    base,
    { ...base, source: 'views', spec: INPUT_SPEC },
    { ...base, spec: INPUT_SPEC, source: 'views' },
    { ...base, source: 'prior' },
    { ...base, source: 'views', views: { front: sheet, left: sheet, back: sheet } },
  ];
  for (const bad of badInputs) {
    await assert.rejects(
      fitPropAssembly(bad, root, signal, { scriptPath: script, python: process.execPath }),
      (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST',
    );
  }
  assert.equal(existsSync(logPath), false, '无效请求不得启动 Python 求解');
});

test('fitPropAssembly：隔离传参调用 Python 接口并复用 buildScene 产出新 GLB', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root, jpegVariant(1));
  const logPath = join(root, 'ok.log');
  const script = await writeFake(root, 'ok', logPath, okBody);
  const request: AssemblyFitRequest = {
    name: '装配拟合测试', spec: INPUT_SPEC, views: { sheet }, heightM: 0.8, detail: 'medium',
  };
  const result: AssemblyFitResult = await fitPropAssembly(request, root, signal, {
    scriptPath: script, python: process.execPath,
  });
  assert.equal(AssemblyFitResultSchema.safeParse(result).success, true);
  assert.match(result.src, /^[a-f0-9]{64}$/);
  const glb = await readModel(root, result.src);
  assert.equal(sha256(glb), result.src);
  assert.ok(glb.length > 100, '应经 scene.build.one 原生路径生成新 GLB');
  assert.deepEqual(result.spec.parts[1]!.position, [-0.28, 0.08, 0.03]);
  assert.equal(result.spec.parts[1]!.role, 'rotor', '保留可动转子角色');
  assert.deepEqual(result.report, EXPECTED_REPORT);
  assert.deepEqual(INPUT_SPEC.parts[1]!.position, [-0.3, 0.08, 0], '原始输入规格不得被修改');

  const logged = JSON.parse(await readFile(logPath, 'utf8')) as Logged;
  assert.deepEqual(logged.request, request);
  assert.equal(logged.files?.sheet?.hash, sheet);
  assert.equal(logged.args.length, 5);
  assert.equal(logged.args[0], '--request');
  assert.ok(logged.args[1]!.endsWith('/request.json'));
  assert.equal(logged.args[2], '--sheet');
  assert.ok(logged.args[3]!.endsWith('/sheet.jpg'));
  assert.equal(logged.args[4], '--require-structure');
  assert.equal(existsSync(logged.args[1]!), false, '临时请求文件已清理');
  assert.deepEqual(await readdir(join(root, 'media')), [sheet + '.jpg']);
});

test('fitPropAssembly：三文件视图在执行前拒绝，不启动求解进程', async (t) => {
  const root = await makeRoot(t);
  const front = await putMedia(root, jpegVariant(2));
  const left = await putMedia(root, jpegVariant(3));
  const back = await putMedia(root, jpegVariant(4));
  const logPath = join(root, 'split.log');
  const script = await writeFake(root, 'split', logPath, 'record({}); process.exit(0);');
  for (const request of [
    { name: '分图装配', spec: INPUT_SPEC, views: { front, left, back }, heightM: 1.2, detail: 'ultra' },
    { name: '分图无模板', source: 'views', views: { front, left: back, back: front }, heightM: 1.2, detail: 'ultra' },
  ]) {
    await assert.rejects(
      fitPropAssembly(request, root, signal, { scriptPath: script, python: process.execPath }),
      (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST'
        && err.message === '请生成或导入一张6列×5行的30格结构设计稿',
    );
  }
  assert.equal(existsSync(logPath), false, '三文件请求不得启动 Python 求解');
  assert.equal(await noModelsSaved(root), true);
});

test('fitPropAssembly：拒绝改动部件清单、base、丢失转子或不符合契约的解算结果', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root, jpegVariant(5));
  const request: AssemblyFitRequest = {
    name: '拒绝不可信结果', spec: INPUT_SPEC, views: { sheet }, heightM: 1, detail: 'low',
  };
  const makeBody = (mutate: string, output = 'JSON.stringify({ spec, report })') => [
    'const request = readRequest();',
    'record({ files: viewHashes() });',
    'const spec = JSON.parse(JSON.stringify(request.spec));',
    'const report = ' + JSON.stringify(EXPECTED_REPORT) + ';',
    mutate,
    'process.stdout.write(' + output + ');',
  ].join('\n');
  const variants: Array<[string, string, string?]> = [
    ['rename', 'spec.parts[0].name = "被改名";'],
    ['shape', 'spec.parts[0].shape = "sphere";'],
    ['count', 'const extra = JSON.parse(JSON.stringify(spec.parts[0])); extra.name = "新增部件"; spec.parts.push(extra);'],
    ['base', 'spec.base = { src: "a".repeat(64) };'],
    ['script', 'spec.scultaScript = "console.log(1)";'],
    ['rotor', 'delete spec.parts[1].role;'],
    ['report', 'report.groups = [{ name: "轮组", kind: "wheel", axis: "W", centerM: [0, 0, 0], radiusM: 0.1, gapMm: 0, source: "front" }];'],
    ['extra', '', 'JSON.stringify({ spec, report, extra: true })'],
    ['missing-report', '', 'JSON.stringify({ spec })'],
    ['garbage', '', '"not json"'],
  ];
  for (const [name, mutate, output] of variants) {
    const script = await writeFake(root, 'reject-' + name, join(root, name + '.log'), makeBody(mutate, output));
    await assert.rejects(
      fitPropAssembly(request, root, signal, { scriptPath: script, python: process.execPath }),
      (err: unknown) => err instanceof StoreError && err.code === 'ASSEMBLY_FIT_FAILED',
      name,
    );
  }
  assert.equal(await noModelsSaved(root), true, '不可信结果不得保存模型');
});

test('fitPropAssembly：请求校验失败不启动求解进程', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root, jpegVariant(6));
  const logPath = join(root, 'never.log');
  const script = await writeFake(root, 'never', logPath, 'record({}); process.exit(0);');
  const good: AssemblyFitRequest = { name: '校验', spec: INPUT_SPEC, views: { sheet }, heightM: 1, detail: 'low' };
  const badInputs: unknown[] = [
    { ...good, spec: { parts: INPUT_SPEC.parts, base: { src: 'a'.repeat(64) } } },
    { ...good, spec: { parts: [INPUT_SPEC.parts[0]] } },
    { ...good, heightM: 6 },
    { ...good, name: '' },
    { ...good, views: { front: sheet, left: sheet, back: sheet } },
    { ...good, extra: true },
    { ...good, views: { sheet: '0'.repeat(64) } },
  ];
  for (const bad of badInputs) {
    await assert.rejects(
      fitPropAssembly(bad, root, signal, { scriptPath: script, python: process.execPath }),
      (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST',
    );
  }
  assert.equal(existsSync(logPath), false, '无效请求不得启动 Python 求解');
});

test('fitPropAssembly：子进程失败仅透传安全中文原因，不泄露路径或凭据', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root, jpegVariant(7));
  const request: AssemblyFitRequest = {
    name: '失败原因', spec: INPUT_SPEC, views: { sheet }, heightM: 1, detail: 'low',
  };
  const loggedErrors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { loggedErrors.push(args.map(String).join(' ')); };
  t.after(() => { console.error = originalError; });

  const failScript = await writeFake(root, 'fail', join(root, 'fail.log'), [
    'record({ files: viewHashes() });',
    'process.stderr.write("api_key=secret-value-123456\\n");',
    'process.stdout.write(JSON.stringify({ error: "三视图与参数模型不匹配。" }));',
    'process.exitCode = 3;',
  ].join('\n'));
  await assert.rejects(
    fitPropAssembly(request, root, signal, { scriptPath: failScript, python: process.execPath }),
    (err: unknown) => err instanceof StoreError && err.code === 'ASSEMBLY_FIT_FAILED'
      && err.message === '道具装配拟合失败：三视图与参数模型不匹配。',
  );
  assert.equal(await noModelsSaved(root), true);
  assert.equal(loggedErrors.some((line) => line.includes('secret-value-123456')), false, '日志不得泄露凭据');
  assert.equal(loggedErrors.some((line) => line.includes('api_key=***')), true);

  const unsafeScript = await writeFake(root, 'unsafe', join(root, 'unsafe.log'), [
    'record({});',
    'process.stdout.write(JSON.stringify({ error: "/tmp/secret 路径不可读" }));',
    'process.exitCode = 2;',
  ].join('\n'));
  await assert.rejects(
    fitPropAssembly(request, root, signal, { scriptPath: unsafeScript, python: process.execPath }),
    (err: unknown) => err instanceof StoreError && err.code === 'ASSEMBLY_FIT_FAILED'
      && err.message === '道具装配拟合失败，未生成可用模型。' && !err.message.includes('/tmp'),
  );
});

test('fitPropAssembly：超时与取消会终止子进程树', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root, jpegVariant(8));
  const request: AssemblyFitRequest = {
    name: '超时取消', spec: INPUT_SPEC, views: { sheet }, heightM: 1, detail: 'low',
  };
  const treeBody = [
    'const { spawn } = require("node:child_process");',
    'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });',
    'record({ pid: process.pid, childPid: child.pid });',
    'setTimeout(() => {}, 60000);',
  ].join('\n');

  const timeoutLog = join(root, 'timeout.log');
  const timeoutScript = await writeFake(root, 'timeout', timeoutLog, treeBody);
  await assert.rejects(
    fitPropAssembly(request, root, signal, { scriptPath: timeoutScript, python: process.execPath, timeoutMs: 400 }),
    (err: unknown) => err instanceof StoreError && err.code === 'ASSEMBLY_FIT_TIMEOUT',
  );
  assert.equal(await waitFor(() => existsSync(timeoutLog)), true, '超时脚本已启动');
  const timed = JSON.parse(await readFile(timeoutLog, 'utf8')) as { pid: number; childPid: number };
  assert.equal(
    await waitFor(() => !processAlive(timed.pid) && !processAlive(timed.childPid)),
    true,
    '超时后子进程与孙进程都已终止',
  );

  const abortLog = join(root, 'abort.log');
  const abortScript = await writeFake(root, 'abort', abortLog, treeBody);
  const controller = new AbortController();
  const pending = fitPropAssembly(
    request, root, controller.signal,
    { scriptPath: abortScript, python: process.execPath, timeoutMs: 5000 },
  );
  assert.equal(await waitFor(() => existsSync(abortLog)), true, '中止脚本已启动');
  const aborted = JSON.parse(await readFile(abortLog, 'utf8')) as { pid: number; childPid: number };
  controller.abort();
  await assert.rejects(pending, /操作已取消/);
  assert.equal(
    await waitFor(() => !processAlive(aborted.pid) && !processAlive(aborted.childPid)),
    true,
    '中止后子进程与孙进程都已终止',
  );
  assert.equal(await noModelsSaved(root), true);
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

test('WS：model.assembly.fit 校验参数、复用 buildScene 且不修改原模型库', async (t) => {
  const root = await makeRoot(t);
  restorePythonEnv(t);
  const sheet = await putMedia(root, jpegVariant(30));
  const modelsJson = join(root, 'models.json');
  const sentinel = Buffer.from(JSON.stringify({
    revision: 7,
    assets: [{ id: randomUUID(), name: '小青 · 3D道具', spec: INPUT_SPEC }],
  }));
  await writeFile(modelsJson, sentinel);
  const logPath = join(root, 'ws-ok.log');
  const okScript = await writeFake(root, 'ws-ok', logPath, okBody);
  process.env.VMAKER_V5_RECON_PYTHON = okScript;
  const port = await startRoutes(t, root);

  const request: AssemblyFitRequest = {
    name: 'WS 装配拟合', spec: INPUT_SPEC, views: { sheet }, heightM: 0.9, detail: 'low',
  };
  const res = await rpc(port, 'model.assembly.fit', request);
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const result = res.result as AssemblyFitResult;
  assert.equal(AssemblyFitResultSchema.safeParse(result).success, true);
  assert.equal(result.src, sha256(await readModel(root, result.src)));
  assert.deepEqual(result.spec.parts[1]!.position, [-0.28, 0.08, 0.03]);
  assert.deepEqual(result.report, EXPECTED_REPORT);

  const logged = JSON.parse(await readFile(logPath, 'utf8')) as Logged;
  assert.ok(logged.rawArgs[0]!.endsWith('/engines/reconstruction/assembly.py'), '必须调用 engines/reconstruction/assembly.py');
  assert.deepEqual(logged.args.slice(0, 1), ['--request']);
  assert.equal(logged.args.length, 5);
  assert.ok(logged.args[1]!.endsWith('/request.json'));
  assert.equal(logged.args[2], '--sheet');
  assert.ok(logged.args[3]!.endsWith('/sheet.jpg'));
  assert.equal(logged.args[4], '--require-structure');
  assert.deepEqual(logged.request, request);
  assert.equal(logged.files?.sheet?.hash, sheet);
  assert.deepEqual(await readFile(modelsJson), sentinel, '原模型库文件不得被改写');
  assert.deepEqual(await readdir(join(root, 'media')), [sheet + '.jpg']);

  const noRotor = structuredClone(INPUT_SPEC);
  delete (noRotor.parts[1] as { role?: string }).role;
  const badRequests: unknown[] = [
    { ...request, spec: { parts: INPUT_SPEC.parts, base: { src: 'a'.repeat(64) } } },
    { ...request, spec: noRotor },
    { ...request, heightM: 6 },
    { ...request, extra: true },
    { ...request, views: { sheet: '0'.repeat(64) } },
  ];
  for (const bad of badRequests) {
    const response = await rpc(port, 'model.assembly.fit', bad as object);
    assert.equal(response.ok, false);
    assert.equal(response.error?.code, 'BAD_REQUEST');
  }
});

test('WS：model.assembly.fit 无模板 views 透传 source、产出 GLB 且不修改原模型库', async (t) => {
  const root = await makeRoot(t);
  restorePythonEnv(t);
  const sheet = await putMedia(root, jpegVariant(31));
  const modelsJson = join(root, 'models.json');
  const sentinel = Buffer.from(JSON.stringify({
    revision: 3,
    assets: [{ id: randomUUID(), name: '既有资产', spec: INPUT_SPEC }],
  }));
  await writeFile(modelsJson, sentinel);
  const logPath = join(root, 'ws-views.log');
  const body = [
    'const request = readRequest();',
    'record({ request, files: viewHashes() });',
    'const spec = ' + JSON.stringify(VIEWS_SPEC) + ';',
    'const report = ' + JSON.stringify(VIEWS_REPORT) + ';',
    'process.stdout.write(JSON.stringify({ spec, report }));',
  ].join('\n');
  const script = await writeFake(root, 'ws-views', logPath, body);
  process.env.VMAKER_V5_RECON_PYTHON = script;
  const port = await startRoutes(t, root);

  const request: AssemblyFitRequest = {
    name: 'WS 无模板', source: 'views', views: { sheet }, heightM: 0.9, detail: 'low',
  };
  const res = await rpc(port, 'model.assembly.fit', request);
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const result = res.result as AssemblyFitResult;
  assert.equal(AssemblyFitResultSchema.safeParse(result).success, true);
  assert.equal(result.src, sha256(await readModel(root, result.src)));
  assert.deepEqual(result.report, VIEWS_REPORT);

  const logged = JSON.parse(await readFile(logPath, 'utf8')) as Logged;
  assert.ok(logged.rawArgs[0]!.endsWith('/engines/reconstruction/assembly.py'));
  assert.equal((logged.request as Record<string, unknown> | undefined)?.source, 'views');
  assert.equal(logged.files?.sheet?.hash, sheet);
  assert.equal(logged.args[logged.args.length - 1], '--require-structure');
  assert.deepEqual(await readFile(modelsJson), sentinel, '原模型库文件不得被改写');

  await rm(logPath);
  const legacy = await rpc(port, 'model.assembly.fit', {
    ...request, views: { front: sheet, left: sheet, back: sheet },
  } as object);
  assert.equal(legacy.ok, false);
  assert.equal(legacy.error?.code, 'BAD_REQUEST');
  assert.equal(legacy.error?.message, '请生成或导入一张6列×5行的30格结构设计稿');
  assert.equal(existsSync(logPath), false, '三文件 RPC 不得启动 Python 求解');

  const bad = await rpc(port, 'model.assembly.fit', { ...request, spec: INPUT_SPEC } as object);
  assert.equal(bad.ok, false);
  assert.equal(bad.error?.code, 'BAD_REQUEST');
});
