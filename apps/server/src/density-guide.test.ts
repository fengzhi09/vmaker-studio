import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DensityGuideSchema, IndustrialAuditResultSchema } from '@vmaker/shared';
import { auditIndustrialModel, fitPropAssembly } from './reconstruction.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const DESIGN = { style: 'industrial', shell: 'paint', form: 'rounded', gloss: 'satin', color: 'split' };
const GUIDE = {
  version: 1,
  design: DESIGN,
  items: [
    {
      name: '外壳', instances: 1, pixels: 700, triangles: 1500,
      input: {
        sizeM: [0.24, 0.3, 0.18], shape: 'rounded_box', region: 'upper',
        roughness: 0.25, metalness: 0.2, colorDetail: 0.6, complexity: 0.5, fiber: false,
      },
    },
    {
      name: '滚刷', instances: 2, pixels: 300, triangles: 500,
      input: {
        sizeM: [0.08, 0.08, 0.18], shape: 'cylinder', region: 'brush',
        roughness: 0.7, metalness: 0, colorDetail: 0.2, complexity: 0.7, fiber: true,
      },
    },
  ],
};
const MEASUREMENTS = {
  subjectPixels: 1000,
  validTriangles: 2000,
  degenerateTriangles: 0,
  sizeM: [0.24, 0.3, 0.18],
  iou: { front: 0.7, left: 0.7, back: 0.7 },
  rotors: [],
  warnings: [],
};

function makeGlb(extras?: unknown, sceneExtras?: unknown): Buffer {
  const gltf: Record<string, unknown> = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0], ...(sceneExtras ? { extras: sceneExtras } : {}) }],
    nodes: [{ name: 'SceneRoot', mesh: 0, ...(extras ? { extras } : {}) }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, type: 'VEC3', componentType: 5126, count: 3 }],
  };
  const json = Buffer.from(JSON.stringify(gltf));
  const padded = Math.ceil(json.length / 4) * 4;
  const bin = Buffer.alloc(36);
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
  const root = await mkdtemp(join(tmpdir(), 'vmaker-density-guide-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function putMedia(root: string): Promise<string> {
  const id = sha256(JPEG);
  await mkdir(join(root, 'media'), { recursive: true });
  await writeFile(join(root, 'media', id + '.jpg'), JPEG);
  return id;
}

async function putModel(root: string, bytes: Buffer): Promise<string> {
  const src = sha256(bytes);
  await mkdir(join(root, 'models'), { recursive: true });
  await writeFile(join(root, 'models', src + '.glb'), bytes);
  return src;
}

async function fakeScript(root: string, measurements: unknown): Promise<string> {
  const file = join(root, 'audit.cjs');
  await writeFile(file, 'process.stdout.write(' + JSON.stringify(JSON.stringify(measurements)) + ');', { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

test('auditIndustrialModel：仅返回与实测闭合的 SceneRoot.extras.densityGuide', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root);
  const src = await putModel(root, makeGlb({ densityGuide: GUIDE }));
  const script = await fakeScript(root, MEASUREMENTS);
  const result = await auditIndustrialModel({ sheet, src, heightM: 0.3 }, root, new AbortController().signal, {
    scriptPath: script, python: process.execPath,
  });
  assert.equal(IndustrialAuditResultSchema.safeParse(result).success, true);
  assert.equal(DensityGuideSchema.safeParse(result.densityGuide).success, true);
  assert.deepEqual(result.densityGuide, GUIDE);
  assert.equal(result.ratio, 2, '实测面素比不受预算记录影响');
});

test('auditIndustrialModel：旧 GLB、缺失、非法、篡改总和与无效 JSON 不返回 guide 且不失败', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root);
  const script = await fakeScript(root, MEASUREMENTS);
  const tampered = { ...GUIDE, items: [{ ...GUIDE.items[0], triangles: 1499 }, GUIDE.items[1]] };
  const badGlbs = [
    makeGlb(),
    makeGlb({ densityGuide: { ...GUIDE, version: 2 } }),
    makeGlb({ densityGuide: { ...GUIDE, extra: true } }),
    makeGlb({ densityGuide: tampered }),
    makeGlb({ densityGuide: { ...GUIDE, items: [{ ...GUIDE.items[0], pixels: 900 }, GUIDE.items[1]] } }),
    makeGlb({ densityGuide: { ...GUIDE, items: [{ ...GUIDE.items[0] }, { ...GUIDE.items[1], name: '外壳' }] } }),
    makeGlb({ densityGuide: { ...GUIDE, items: [{ ...GUIDE.items[0], input: { ...GUIDE.items[0]!.input, colorDetail: 2 } }, GUIDE.items[1]] } }),
    makeGlb({ densityGuide: { ...GUIDE, design: { ...GUIDE.design, gloss: 'mirror' } } }),
  ];
  for (const [i, glb] of badGlbs.entries()) {
    const src = await putModel(root, glb);
    const result = await auditIndustrialModel({ sheet, src, heightM: 0.3 }, root, new AbortController().signal, {
      scriptPath: script, python: process.execPath,
    });
    assert.equal(result.densityGuide, undefined, 'case ' + i);
    assert.equal(result.validTriangles, 2000);
    assert.equal(result.subjectPixels, 1000);
  }
  const sceneRootSrc = await putModel(root, makeGlb(undefined, { densityGuide: GUIDE }));
  const sceneResult = await auditIndustrialModel({ sheet, src: sceneRootSrc, heightM: 0.3 }, root, new AbortController().signal, {
    scriptPath: script, python: process.execPath,
  });
  assert.deepEqual(sceneResult.densityGuide, GUIDE);
});


test('fitPropAssembly：新建服务端查表写入含 profile 的 densityDesign，Python 仅收 densityEnabled，未选不注入', async (t) => {
  const root = await makeRoot(t);
  const sheet = await putMedia(root);
  const logPath = join(root, 'fit.log');
  const spec = {
    parts: [
      { name: '壳体', shape: 'box', color: '#888888', position: [0, 0.4, 0], size: [0.7, 0.8, 0.5], rotation: [0, 0, 0] },
      { name: '滚轮', shape: 'cylinder', color: '#222222', position: [-0.3, 0.1, 0], size: [0.2, 0.2, 0.08], rotation: [0, 0, 90], role: 'rotor' },
    ],
  };
  const report = {
    sizeM: [0.8, 0.8, 0.5], beforePx: 10, afterPx: 2,
    groups: [{ name: '滚轮', kind: 'wheel', axis: 'X', centerM: [-0.3, 0.1, 0], radiusM: 0.1, gapMm: 0, source: 'front' }],
    warnings: ['滚轮位置与半径来自三视图观测。'],
  };
  const script = join(root, 'fit.cjs');
  await writeFile(script, [
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'const i = args.indexOf("--request");',
    'fs.writeFileSync(' + JSON.stringify(logPath) + ', fs.readFileSync(args[i + 1], "utf8"));',
    'process.stdout.write(' + JSON.stringify(JSON.stringify({ spec, report })) + ');',
  ].join('\n'), { mode: 0o755 });
  await chmod(script, 0o755);
  const request = { name: '设计注入', source: 'views', views: { sheet }, heightM: 0.9, detail: 'high', densityDesign: DESIGN };
  const result = await fitPropAssembly(request, root, new AbortController().signal, { scriptPath: script, python: process.execPath });
  const saved = result.spec.densityDesign as typeof DESIGN & { profile?: { detail: string; ratios: Record<string, number>; prompt: string } };
  assert.deepEqual({ ...saved, profile: undefined }, { ...DESIGN, profile: undefined });
  assert.equal(saved.profile?.detail, 'high');
  assert.deepEqual(saved.profile?.ratios, { low: 0.8, medium: 1.6, high: 6.4, ultra: 10 });
  assert.ok(saved.profile?.prompt && Array.from(saved.profile.prompt).length <= 86);
  const logged = JSON.parse(await (await import('node:fs/promises')).readFile(logPath, 'utf8'));
  assert.equal('densityDesign' in logged, false, 'Python 请求不得携带 densityDesign');
  assert.equal(logged.densityEnabled, true);

  const low = await fitPropAssembly({ ...request, detail: 'low', name: '低档设计' }, root, new AbortController().signal, {
    scriptPath: script, python: process.execPath,
  });
  assert.equal((low.spec.densityDesign as { profile?: { detail: string } }).profile?.detail, 'low');

  const plain = await fitPropAssembly({ ...request, densityDesign: undefined, name: '旧请求' }, root, new AbortController().signal, {
    scriptPath: script, python: process.execPath,
  });
  assert.equal('densityDesign' in plain.spec, false, '未选择设计不得注入');
  const plainLogged = JSON.parse(await (await import('node:fs/promises')).readFile(logPath, 'utf8'));
  assert.equal('densityEnabled' in plainLogged, false);

  await assert.rejects(
    fitPropAssembly({ ...request, detail: 'bad' as never }, root, new AbortController().signal, { scriptPath: script, python: process.execPath }),
    (err: unknown) => (err as { code?: string }).code === 'BAD_REQUEST',
  );
  const fakeProfile = { version: 1, styleLabel: 'x', materialLabel: 'y', formLabel: 'z', roughness: 0.5, metalness: 0, clearcoat: 0, materialFactor: 1, formFactor: 1, styleFactor: 1, ratios: { low: 1, medium: 1, high: 1, ultra: 1 }, detail: 'high', prompt: '伪造' };
  await assert.rejects(
    fitPropAssembly({ ...request, densityDesign: { ...DESIGN, profile: fakeProfile } }, root, new AbortController().signal, { scriptPath: script, python: process.execPath }),
    (err: unknown) => (err as { code?: string }).code === 'BAD_REQUEST',
  );
  await assert.rejects(
    fitPropAssembly({ ...request, name: '未知组合', densityDesign: { ...DESIGN, shell: 'unknown' } }, root, new AbortController().signal, { scriptPath: script, python: process.execPath }),
    (err: unknown) => (err as { code?: string }).code === 'BAD_REQUEST',
  );
});
