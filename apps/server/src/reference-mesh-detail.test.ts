import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { MASTER_PROFILES, ModelPartSchema, ModelSpecSchema, type DetailLevel, type ModelSpec } from '@vmaker/shared';
import { generateModel, normalizeModelOutput } from './model-program.js';
import { attachReferenceDetails, decodeReferenceJpeg, measureReferenceBox } from './model-reference-detail.js';
import { V5_MODELS } from './provider-targets.js';

const signal = new AbortController().signal;
const REF_ID = 'a'.repeat(64);

function clamp01(v: number) { return Math.min(1, Math.max(0, v)); }
function makeImage(w: number, h: number, fn: (x: number, y: number) => number) {
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = Math.max(0, Math.min(255, Math.round(fn(x, y))));
    const i = (y * w + x) * 3;
    rgb[i] = v; rgb[i + 1] = v; rgb[i + 2] = v;
  }
  return { width: w, height: h, rgb };
}
function boxBlur(img: ReturnType<typeof makeImage>, r: number) {
  const { width: w, height: h, rgb } = img;
  const out = new Uint8Array(rgb.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const xx = Math.min(w - 1, Math.max(0, x + dx));
      const yy = Math.min(h - 1, Math.max(0, y + dy));
      s += rgb[(yy * w + xx) * 3]!; n++;
    }
    const i = (y * w + x) * 3;
    out[i] = out[i + 1] = out[i + 2] = Math.round(s / n);
  }
  return { width: w, height: h, rgb: out };
}
function bilinear(img: ReturnType<typeof makeImage>, nw: number, nh: number) {
  const { width: w, height: h, rgb } = img;
  const out = new Uint8Array(nw * nh * 3);
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
    const sx = (x * (w - 1)) / (nw - 1);
    const sy = (y * (h - 1)) / (nh - 1);
    const x0 = Math.floor(sx), y0 = Math.floor(sy);
    const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    const fx = sx - x0, fy = sy - y0;
    const mix = (a: number, b: number, t: number) => a * (1 - t) + b * t;
    for (let c = 0; c < 3; c++) {
      const p00 = rgb[(y0 * w + x0) * 3 + c]!, p10 = rgb[(y0 * w + x1) * 3 + c]!;
      const p01 = rgb[(y1 * w + x0) * 3 + c]!, p11 = rgb[(y1 * w + x1) * 3 + c]!;
      out[(y * nw + x) * 3 + c] = Math.round(mix(mix(p00, p10, fx), mix(p01, p11, fx), fy));
    }
  }
  return { width: nw, height: nh, rgb: out };
}
const grid = (size: number, step: number, thick = 1) => makeImage(size, size, (x, y) =>
  (x % step === 0 || y % step === 0) ? 20 : (x % step <= thick || y % step <= thick) ? 120 : 220);
const detailedPattern = (size: number) => makeImage(size, size, (x, y) => {
  const fine = (x % 8 === 0 || y % 8 === 0) ? 20 : 220;
  const tile = ((Math.floor(x / (size / 16)) + Math.floor(y / (size / 16))) % 2) ? 0 : 40;
  return fine + tile;
});

function makeJpeg(args: string[]): Buffer {
  return execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', ...args, '-frames:v', '1', '-threads', '2',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '2', 'pipe:1',
  ]);
}
const detailedJpeg = makeJpeg(['-f', 'lavfi', '-i', 'color=white:s=512x512', '-vf', 'drawgrid=w=16:h=16:t=2:c=black']);
const flatJpeg = makeJpeg(['-f', 'lavfi', '-i', 'color=0x3366aa:s=512x512']);
const LEGACY_BROKEN_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

test('共享可选契约：refBox/referenceDetail 合法解析，坏框与越界增强被拒绝，旧部件不变', () => {
  const base = {
    name: '外壳', shape: 'cylinder', color: '#8899aa', position: [0, 0.5, 0], rotation: [0, 0, 0], size: [0.2, 1, 0.2],
  };
  assert.equal(ModelPartSchema.safeParse(base).success, true);
  const goodRef = ModelPartSchema.safeParse({ ...base, refBox: [0.1, 0.2, 0.5, 0.7] });
  assert.equal(goodRef.success, true);
  assert.equal(ModelPartSchema.safeParse({ ...base, refBox: [0.5, 0.2, 0.4, 0.7] }).success, false, '反框');
  assert.equal(ModelPartSchema.safeParse({ ...base, refBox: [0, 0, 1.2, 1] }).success, false, '越界框');
  assert.equal(ModelPartSchema.safeParse({ ...base, refBox: [0.1, 0.1, 0.1, 0.5] }).success, false, '零宽框');
  const detail = {
    schema: 'vmaker.referenceDetail.v1', referenceId: REF_ID, imageSize: [512, 384],
    box: [0.1, 0.2, 0.5, 0.7], regionSize: [205, 192], sharpness: 0.5, edgeSharpness: 0.6,
    fineEnergy: 0.1, edgeDensity: 0.2, crispness: 0.5, detailScore: 0.4, boost: 1.23,
  };
  assert.equal(ModelPartSchema.safeParse({ ...base, refBox: [0.1, 0.2, 0.5, 0.7], referenceDetail: detail }).success, true);
  assert.equal(ModelPartSchema.safeParse({ ...base, referenceDetail: { ...detail, boost: 1.6 } }).success, false, 'boost 上限');
  assert.equal(ModelPartSchema.safeParse({ ...base, referenceDetail: { ...detail, boost: 1.5 } }).success, true);
  assert.equal(ModelPartSchema.safeParse({ ...base, referenceDetail: { ...detail, extra: 1 } }).success, false);
});

test('normalizeModelOutput 容错解析 refBox（数组/字符串/轻微越界），丢弃坏框与伪造 referenceDetail', () => {
  const raw = {
    parts: [
      { name: 'A', shape: 'cylinder', color: '#8899aa', refBox: [0.1, 0.2, 0.5, 0.7] },
      { name: 'B', shape: 'sphere', color: '#8899aa', refBox: '[0.05,0.05,0.95,0.95]' },
      { name: 'C', shape: 'box', color: '#8899aa', refBox: [-0.02, 0, 1.02, 1] },
      { name: 'D', shape: 'box', color: '#8899aa', refBox: [0.6, 0.2, 0.4, 0.8] },
      { name: 'E', shape: 'box', color: '#8899aa', refBox: [0, 0, 0.00001, 1] },
      { name: 'F', shape: 'box', color: '#8899aa', refBox: [0, 0, 5, 5] },
      { name: 'G', shape: 'box', color: '#8899aa', refBox: ['x', 0, 1, 1] },
      {
        name: 'H', shape: 'box', color: '#8899aa', refBox: [0.2, 0.2, 0.8, 0.8],
        referenceDetail: { schema: 'vmaker.referenceDetail.v1', referenceId: REF_ID, imageSize: [9, 9], box: [0, 0, 1, 1], regionSize: [9, 9], sharpness: 1, edgeSharpness: 1, fineEnergy: 1, edgeDensity: 1, crispness: 1, detailScore: 1, boost: 1.5 },
      },
    ],
  };
  const out = normalizeModelOutput(raw, { hasBase: false }) as { parts: Array<Record<string, unknown>> };
  assert.equal(out.parts.length, 8);
  assert.deepEqual(out.parts[0]!.refBox, [0.1, 0.2, 0.5, 0.7]);
  assert.deepEqual(out.parts[1]!.refBox, [0.05, 0.05, 0.95, 0.95]);
  assert.deepEqual(out.parts[2]!.refBox, [0, 0, 1, 1]);
  for (const index of [3, 4, 5, 6]) assert.equal('refBox' in out.parts[index]!, false, `坏框 ${index} 应丢弃`);
  assert.deepEqual(out.parts[7]!.refBox, [0.2, 0.2, 0.8, 0.8]);
  assert.equal('referenceDetail' in out.parts[7]!, false, '模型提供的 referenceDetail 不可信，必须由服务端重建');
  assert.equal(ModelSpecSchema.safeParse({ parts: out.parts }).success, true);
});

test('本地像素测量：纯色/模糊/双线性放大不增强，清晰细节更多与像素更多时保守递增', () => {
  const solid = makeImage(256, 256, () => 128);
  const dense = grid(256, 8, 1);
  const sparse = grid(256, 12, 1);
  const blurred = boxBlur(dense, 3);
  const upscaled = bilinear(dense, 1024, 1024);
  const noise = makeImage(256, 256, (x, y) => 128 + ((((x * 374761393 + y * 668265263) ^ (x * y)) >>> 0) % 11) - 5);

  const mSolid = measureReferenceBox(solid, [0, 0, 1, 1], REF_ID)!;
  const mDense = measureReferenceBox(dense, [0, 0, 1, 1], REF_ID)!;
  const mSparse = measureReferenceBox(sparse, [0, 0, 1, 1], REF_ID)!;
  const mBlur = measureReferenceBox(blurred, [0, 0, 1, 1], REF_ID)!;
  const mUp = measureReferenceBox(upscaled, [0, 0, 1, 1], REF_ID)!;
  const mNoise = measureReferenceBox(noise, [0, 0, 1, 1], REF_ID)!;

  assert.equal(mSolid.boost, 1);
  assert.equal(mSolid.detailScore, 0);
  assert.equal(mBlur.boost, 1, '模糊不增强');
  assert.equal(mUp.boost, 1, '双线性放大不增强');
  assert.equal(mNoise.boost, 1, '低幅噪声不增强');
  assert.ok(mDense.boost > 1, `清晰网格应增强，实际 ${mDense.boost}`);
  assert.ok(mSparse.boost > 1);
  assert.ok(mDense.boost > mSparse.boost, '同一档/同尺寸下可辨识细节更多应获得更高 boost');
  assert.ok(mDense.boost <= 1.5);
  for (const m of [mSolid, mDense, mSparse, mBlur, mUp, mNoise]) {
    assert.deepEqual(m.imageSize, [m === mUp ? 1024 : 256, m === mUp ? 1024 : 256]);
    assert.ok(m.sharpness >= 0 && m.sharpness <= 1);
    assert.ok(m.fineEnergy >= 0 && m.fineEnergy <= 1);
    assert.ok(m.edgeDensity >= 0 && m.edgeDensity <= 1);
    assert.ok(m.detailScore >= 0 && m.detailScore <= 1);
  }
  const small = measureReferenceBox(detailedPattern(128), [0, 0, 1, 1], REF_ID)!;
  const large = measureReferenceBox(detailedPattern(1024), [0, 0, 1, 1], REF_ID)!;
  assert.ok(large.boost > 1 && small.boost > 1);
  assert.ok(large.detailScore > small.detailScore && large.boost >= small.boost, '更多可辨识像素的区域应更细');
  assert.deepEqual(measureReferenceBox(dense, [0, 0, 1, 1], REF_ID), mDense, '测量确定性可复算');

  // 参考框是估算区域：裁剪越界/小区域/坏框安全返回 null
  assert.equal(measureReferenceBox(dense, [0.6, 0.6, 0.4, 0.4], REF_ID), null);
  assert.equal(measureReferenceBox(dense, [0.9, 0.9, 0.91, 0.91], REF_ID), null);
  assert.equal(measureReferenceBox(dense, [Number.NaN, 0, 1, 1], REF_ID), null);
  const crop = measureReferenceBox(dense, [0, 0, 0.5, 0.5], REF_ID)!;
  assert.deepEqual(crop.box, [0, 0, 0.5, 0.5]);
  assert.deepEqual(crop.regionSize, [128, 128]);
});

test('JPEG 本地解码：真实 JPEG 取原始尺寸，旧坏夹具/超限安全回退，AbortSignal 可中止', async () => {
  const decoded = await decodeReferenceJpeg(detailedJpeg, signal);
  assert.ok(decoded);
  assert.deepEqual([decoded.width, decoded.height], [512, 512]);
  const measured = measureReferenceBox(decoded, [0, 0, 1, 1], REF_ID)!;
  assert.ok(measured.boost > 1, '真实清晰网格 JPEG 应测得细节增强');
  assert.equal(await decodeReferenceJpeg(LEGACY_BROKEN_JPEG, signal), null);
  assert.equal(await decodeReferenceJpeg(Buffer.from('not-a-jpeg'), signal), null);
  await assert.rejects(decodeReferenceJpeg(detailedJpeg, AbortSignal.abort()), (err: Error) => err.name === 'AbortError');

  const spec = ModelSpecSchema.parse({
    parts: [{ name: '球', shape: 'sphere', color: '#8899aa', position: [0, 0.5, 0], rotation: [0, 0, 0], size: [0.4, 0.4, 0.4], refBox: [0, 0, 1, 1] }],
  });
  const fallback = await attachReferenceDetails(spec, LEGACY_BROKEN_JPEG, REF_ID, signal);
  assert.equal(fallback.parts[0]!.referenceDetail, undefined, '旧坏夹具不阻断，也不伪造测量');
  const attached = await attachReferenceDetails(spec, detailedJpeg, REF_ID, signal);
  assert.equal(attached.parts[0]!.referenceDetail?.referenceId, REF_ID);
  assert.deepEqual(attached.parts[0]!.referenceDetail?.imageSize, [512, 512]);
  assert.equal(attached.parts[0]!.referenceDetail?.boost, measured.boost);
});

function mockChat(replies: Array<{ content?: string; model?: string }>) {
  const posts: Array<Record<string, unknown>> = [];
  let index = 0;
  const original = https.request;
  https.request = ((_url: string, _opts: object, respond: (arg: object) => void) => ({
    on() {},
    end(payload: string) {
      posts.push(JSON.parse(payload) as Record<string, unknown>);
      const reply = replies[index++] ?? replies[replies.length - 1]!;
      const data = {
        model: reply.model ?? V5_MODELS.code,
        usage: { total_tokens: 77 },
        choices: [{ finish_reason: 'stop', message: { content: reply.content ?? '' } }],
      };
      respond({
        statusCode: 200, headers: {},
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(data)); },
      });
    },
  })) as unknown as typeof https.request;
  return { posts, restore: () => { https.request = original; } };
}

async function makeRoot(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-refdetail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: 'sk-not-real-refdetail-test',
  }));
  return root;
}
async function writeRef(root: string, bytes: Buffer): Promise<string> {
  const id = createHash('sha256').update(bytes).digest('hex');
  await mkdir(join(root, 'media'), { recursive: true });
  await writeFile(join(root, 'media', `${id}.jpg`), bytes);
  return id;
}
function validFakeDetail() {
  return {
    schema: 'vmaker.referenceDetail.v1', referenceId: 'f'.repeat(64), imageSize: [9, 9], box: [0, 0, 1, 1],
    regionSize: [9, 9], sharpness: 1, edgeSharpness: 1, fineEnergy: 1, edgeDensity: 1, crispness: 1,
    detailScore: 1, boost: 1.5,
  };
}

test('generateModel：同一参考图请求要求紧凑 refBox，服务端实测写入 referenceDetail；坏框/漏框/伪造不阻断', async (t) => {
  const root = await makeRoot(t);
  const id = await writeRef(root, detailedJpeg);
  const decoded = (await decodeReferenceJpeg(detailedJpeg, signal))!;
  const expected = measureReferenceBox(decoded, [0, 0, 1, 1], id)!;
  const content = JSON.stringify({
    parts: [
      {
        name: '外壳', shape: 'cylinder', color: '#8899aa', position: [0, 0.5, 0], rotation: [0, 0, 0],
        size: [0.3, 1, 0.3], refBox: [0, 0, 1, 1], referenceDetail: validFakeDetail(),
      },
      {
        name: '面板', shape: 'box', color: '#8899aa', position: [0, 0.5, 0.2], rotation: [0, 0, 0],
        size: [0.5, 0.5, 0.05], refBox: [0, 0, 1, 1],
      },
      {
        name: '坏框球', shape: 'sphere', color: '#8899aa', position: [0.5, 0.3, 0], rotation: [0, 0, 0],
        size: [0.3, 0.3, 0.3], refBox: [0.8, 0.8, 0.2, 0.2],
      },
      {
        name: '漏框球', shape: 'sphere', color: '#8899aa', position: [-0.5, 0.3, 0], rotation: [0, 0, 0],
        size: [0.3, 0.3, 0.3],
      },
    ],
  });
  const mock = mockChat([{ content }]);
  t.after(() => mock.restore());
  const projectId = randomUUID();
  const result = await generateModel({
    projectId, prompt: '按参考图做通用产品', referenceImageId: id, detail: 'high', subject: 'prop', review: false,
  }, root, signal);
  assert.equal(mock.posts.length, 1);
  const payload = mock.posts[0]!;
  assert.equal(payload.tools, undefined);
  const messages = payload.messages as Array<{ role: string; content: unknown }>;
  const system = String(messages[0]!.content);
  assert.match(system, /refBox/);
  assert.match(system, /不要填写像素总数/);
  assert.equal(result.parts.length, 4, '坏框/漏框不得导致建模失败或丢部件');
  const shell = result.parts[0]!;
  assert.deepEqual(shell.refBox, [0, 0, 1, 1]);
  assert.ok(shell.referenceDetail, '服务端应写入可验证 referenceDetail');
  assert.equal(shell.referenceDetail!.referenceId, id, '必须覆盖模型伪造的 referenceId');
  assert.deepEqual(shell.referenceDetail!.imageSize, [512, 512]);
  assert.equal(shell.referenceDetail!.boost, expected.boost);
  assert.equal(shell.referenceDetail!.detailScore, expected.detailScore);
  assert.ok(shell.referenceDetail!.boost > 1);
  assert.ok(result.parts[1]!.referenceDetail, '同一请求的第二个带框部件也测量');
  assert.equal(result.parts[2]!.refBox, undefined, '坏框归一化时丢弃');
  assert.equal(result.parts[2]!.referenceDetail, undefined);
  assert.equal(result.parts[3]!.refBox, undefined);
  assert.equal(result.parts[3]!.referenceDetail, undefined);
  assert.ok(!JSON.stringify(mock.posts[0]).includes('sk-not-real-refdetail-test'));
});

test('generateModel：纯色参考图测得 boost=1；无参考图不要求 refBox；旧坏 JPEG 夹具安全走原标准', async (t) => {
  const root = await makeRoot(t);
  const flatId = await writeRef(root, flatJpeg);
  const mock = mockChat([
    { content: JSON.stringify({ parts: [{ name: '外壳', shape: 'cylinder', color: '#8899aa', position: [0, 0.5, 0], rotation: [0, 0, 0], size: [0.2, 1, 0.2], refBox: [0, 0, 1, 1] }] }) },
    { content: JSON.stringify({ parts: [{ name: '坏图件', shape: 'cylinder', color: '#8899aa', position: [0, 0.5, 0], rotation: [0, 0, 0], size: [0.2, 1, 0.2], refBox: [0, 0, 1, 1] }] }) },
  ]);
  t.after(() => mock.restore());
  const flat = await generateModel({
    projectId: randomUUID(), prompt: '按纯色参考图做产品', referenceImageId: flatId, detail: 'medium', subject: 'prop', review: false,
  }, root, signal);
  assert.equal(flat.parts[0]!.referenceDetail?.boost, 1);
  assert.equal(flat.parts[0]!.referenceDetail?.detailScore, 0);
  assert.equal(flat.parts[0]!.referenceDetail?.referenceId, flatId);

  const brokenId = await writeRef(root, LEGACY_BROKEN_JPEG);
  const broken = await generateModel({
    projectId: randomUUID(), prompt: '按旧夹具参考图做产品', referenceImageId: brokenId, detail: 'medium', subject: 'prop', review: false,
  }, root, signal);
  assert.equal(broken.parts[0]!.name, '坏图件');
  assert.equal(broken.parts[0]!.referenceDetail, undefined, '无法解码的旧夹具不阻断也不伪造测量');
  assert.equal(mock.posts.length, 2);
});

// ─────────────────────────── Three.js builder / GLB 验证 ───────────────────────────
type GeometryLike = {
  userData: Record<string, unknown>;
  getAttribute(name: string): { count: number };
  getIndex(): { count: number } | null;
};
type AuditLike = {
  schema: string;
  targetLevel: DetailLevel;
  target: { chordRatio: number; angleDeg: number; chordLimitM: number };
  actual: { maxSurfaceErrorM: number; maxTurnAngleDeg: number; pass: boolean };
  verdict: 'pass' | 'not_met';
  checks: Record<string, { segments: number; pass: boolean; capped: boolean; chordErrorM: number }>;
  referenceDetail?: {
    schema: string; referenceId?: string; imageSize?: [number, number]; box?: [number, number, number, number];
    detailScore?: number; boostRequested: number; boostApplied: number; boostedChecks: number; planarOnly: boolean;
  };
  evidence: string[];
};
type SceneBuilderModule = {
  buildGeometry(part: Record<string, unknown>, detail?: DetailLevel, limit?: { maxSegments?: number }): GeometryLike;
  referenceBoostOf(part: Record<string, unknown>): number;
};
let sceneBuilderPromise: Promise<SceneBuilderModule> | undefined;
async function loadSceneBuilder(): Promise<SceneBuilderModule> {
  if (sceneBuilderPromise) return sceneBuilderPromise;
  const webNodeModules = fileURLToPath(new URL('../../web/node_modules', import.meta.url));
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../../../engines/threejs/scene-builder.ts', import.meta.url))],
    bundle: true, format: 'cjs', platform: 'node', target: 'node22',
    minify: false, write: false, nodePaths: [webNodeModules],
  });
  (globalThis as unknown as { window?: Record<string, unknown> }).window ??= {};
  const module = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', result.outputFiles[0]!.text)(module, module.exports);
  sceneBuilderPromise = Promise.resolve(module.exports as SceneBuilderModule);
  return sceneBuilderPromise;
}
function triangleCount(geo: GeometryLike): number {
  const index = geo.getIndex();
  if (index) return Math.floor(index.count / 3);
  return Math.floor(geo.getAttribute('position').count / 3);
}
function auditOf(geo: GeometryLike): AuditLike {
  const audit = geo.userData.masterAudit as AuditLike | undefined;
  assert.ok(audit, 'geometry.userData.masterAudit 必须存在');
  return audit;
}
function refDetailFrom(metrics: ReturnType<typeof measureReferenceBox>, id = REF_ID) {
  assert.ok(metrics);
  return { ...metrics, referenceId: id };
}

test('builder：同一档真实清晰细节增加时曲面三角面提升，平面不灌水，档位标准不变', async () => {
  const { buildGeometry } = await loadSceneBuilder();
  const detailedImg = (await decodeReferenceJpeg(detailedJpeg, signal))!;
  const flatImg = (await decodeReferenceJpeg(flatJpeg, signal))!;
  const detailedRef = refDetailFrom(measureReferenceBox(detailedImg, [0, 0, 1, 1], REF_ID));
  const flatRef = refDetailFrom(measureReferenceBox(flatImg, [0, 0, 1, 1], REF_ID));
  assert.ok(detailedRef.boost > 1 && flatRef.boost === 1);

  for (const shapePart of [
    { name: '球', shape: 'sphere', size: [1, 1, 1] },
    { name: '柱', shape: 'cylinder', size: [0.4, 1, 0.4] },
    { name: '圆角', shape: 'rounded_box', size: [0.6, 0.5, 0.4], bevel: 0.05 },
    { name: '车削', shape: 'lathe', size: [1, 1, 1], profile: [[0, 0], [0.12, 0], [0.24, 0.08], [0.2, 0.22], [0.1, 0.3]] },
  ]) {
    const base = buildGeometry(shapePart, 'high');
    const flat = buildGeometry({ ...shapePart, referenceDetail: flatRef }, 'high');
    const detailed = buildGeometry({ ...shapePart, referenceDetail: detailedRef }, 'high');
    const baseTri = triangleCount(base);
    const flatTri = triangleCount(flat);
    const detailedTri = triangleCount(detailed);
    assert.equal(flatTri, baseTri, `${shapePart.name}: boost=1 不应改变面数`);
    assert.ok(detailedTri > baseTri, `${shapePart.name}: 清晰细节应提升面数 ${baseTri} -> ${detailedTri}`);
    const baseAudit = auditOf(base);
    const detailedAudit = auditOf(detailed);
    assert.equal(detailedAudit.verdict, 'pass');
    assert.equal(detailedAudit.target.chordRatio, MASTER_PROFILES.high.chordRatio, '不得降低目标档标准');
    assert.equal(detailedAudit.target.angleDeg, MASTER_PROFILES.high.angleDeg);
    assert.ok(detailedAudit.actual.maxSurfaceErrorM <= baseAudit.actual.maxSurfaceErrorM + 1e-12);
    const baseSeg = Math.max(...Object.values(baseAudit.checks).map((c) => c.segments));
    const detailedSeg = Math.max(...Object.values(detailedAudit.checks).map((c) => c.segments));
    assert.ok(detailedSeg > baseSeg, `${shapePart.name}: 曲线分段应提升`);
    assert.equal(detailedAudit.referenceDetail?.boostRequested, detailedRef.boost);
    assert.ok((detailedAudit.referenceDetail?.boostApplied ?? 1) > 1);
    assert.equal(detailedAudit.referenceDetail?.planarOnly, false);
    assert.ok(detailedAudit.referenceDetail?.referenceId === REF_ID);
    assert.ok(detailedAudit.evidence.some((line) => /referenceDetail/.test(line)));
  }

  // 平面/直边：不增加任何三角面，记录 planarOnly
  for (const planarPart of [
    { name: '方盒', shape: 'box', size: [1, 1, 1] },
    { name: '直板', shape: 'extrude', size: [1, 1, 0.02], bevel: 0, profile: [[0, 0], [0.8, 0], [0.8, 0.5], [0, 0.5]] },
  ]) {
    const base = buildGeometry(planarPart, 'high');
    const boosted = buildGeometry({ ...planarPart, referenceDetail: detailedRef }, 'high');
    assert.equal(triangleCount(boosted), triangleCount(base), `${planarPart.name}: 平面不得灌三角面`);
    const audit = auditOf(boosted);
    assert.equal(audit.referenceDetail?.planarOnly, true);
    assert.equal(audit.referenceDetail?.boostApplied, 1);
    assert.equal(audit.referenceDetail?.boostedChecks, 0);
  }

  // 预算上限仍生效：cap 只降不升，如实不达标
  const capped = buildGeometry({ shape: 'sphere', size: [1, 1, 1], referenceDetail: detailedRef }, 'high', { maxSegments: 12 });
  const cappedAudit = auditOf(capped);
  for (const check of Object.values(cappedAudit.checks)) assert.ok(check.segments <= 12);
  assert.equal(cappedAudit.verdict, 'not_met');
  assert.equal(cappedAudit.referenceDetail?.boostRequested, detailedRef.boost);
  assert.equal(cappedAudit.referenceDetail?.boostApplied, 1);

  // 非法 boost/错误 schema 回退标准
  const { buildGeometry: _, referenceBoostOf } = await loadSceneBuilder();
  assert.equal(referenceBoostOf({ referenceDetail: { ...detailedRef, schema: 'bad' } }), 1);
  assert.equal(referenceBoostOf({ referenceDetail: { ...detailedRef, boost: 99 } }), 1.5);
  assert.equal(triangleCount(buildGeometry({ shape: 'sphere', size: [1, 1, 1], referenceDetail: { ...detailedRef, schema: 'bad' } }, 'high')),
    triangleCount(buildGeometry({ shape: 'sphere', size: [1, 1, 1] }, 'high')));
});

test('GLB 母版记录：节点与根场景 extras.masterAudit 保存 referenceDetail 与增强证据', async (t) => {
  class StubFileReader {
    result: ArrayBuffer | string | null = null;
    onloadend: (() => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      blob.arrayBuffer().then((buf) => { this.result = buf; this.onloadend?.(); });
    }
    readAsDataURL(blob: Blob) {
      blob.arrayBuffer().then((buf) => {
        this.result = 'data:application/octet-stream;base64,' + Buffer.from(buf).toString('base64');
        this.onloadend?.();
      });
    }
  }
  const originalFileReader = (globalThis as { FileReader?: unknown }).FileReader;
  (globalThis as { FileReader: unknown }).FileReader = StubFileReader;
  t.after(() => {
    if (originalFileReader === undefined) delete (globalThis as { FileReader?: unknown }).FileReader;
    else (globalThis as { FileReader: unknown }).FileReader = originalFileReader;
  });
  const win = globalThis as unknown as { window?: { buildThreeSceneGlb?: (input: unknown) => Promise<string> } };
  win.window ??= {};
  await loadSceneBuilder();
  const buildGlb = win.window.buildThreeSceneGlb;
  assert.equal(typeof buildGlb, 'function');
  const detailedImg = (await decodeReferenceJpeg(detailedJpeg, signal))!;
  const refDetail = refDetailFrom(measureReferenceBox(detailedImg, [0, 0, 1, 1], REF_ID));
  const b64 = await buildGlb!({
    name: '参考增强验收', color: '#8899aa', detail: 'high',
    spec: { parts: [
      { name: '增强圆柱', shape: 'cylinder', color: '#8899aa', position: [0, 0.5, 0], rotation: [0, 0, 0], size: [0.2, 1, 0.2], refBox: [0, 0, 1, 1], referenceDetail: refDetail },
      { name: '平面盒', shape: 'box', color: '#8899aa', position: [1, 0.5, 0], rotation: [0, 0, 0], size: [0.5, 1, 0.5], refBox: [0, 0, 1, 1], referenceDetail: refDetail },
    ] },
  });
  const bytes = Buffer.from(b64, 'base64');
  assert.equal(bytes.toString('latin1', 0, 4), 'glTF');
  const jsonLen = bytes.readUInt32LE(12);
  const doc = JSON.parse(bytes.toString('utf8', 20, 20 + jsonLen)) as {
    nodes?: Array<{ name?: string; extras?: Record<string, unknown> }>;
  };
  const cylAudit = doc.nodes?.find((n) => n.name === '增强圆柱')?.extras?.masterAudit as AuditLike;
  assert.ok(cylAudit?.referenceDetail);
  assert.equal(cylAudit.referenceDetail.schema, 'vmaker.referenceDetail.v1');
  assert.equal(cylAudit.referenceDetail.referenceId, REF_ID);
  assert.equal(cylAudit.referenceDetail.boostRequested, refDetail.boost);
  assert.ok(cylAudit.referenceDetail.boostApplied > 1);
  assert.equal(cylAudit.referenceDetail.planarOnly, false);
  assert.equal(cylAudit.target.chordRatio, MASTER_PROFILES.high.chordRatio);
  assert.equal(cylAudit.verdict, 'pass');
  const boxAudit = doc.nodes?.find((n) => n.name === '平面盒')?.extras?.masterAudit as AuditLike;
  assert.equal(boxAudit.referenceDetail?.planarOnly, true);
  assert.equal(boxAudit.referenceDetail?.boostedChecks, 0);
  const rootAudit = doc.nodes?.find((n) => n.name === 'SceneRoot')?.extras?.masterAudit as {
    schema?: string; evidence?: string[];
    referenceDetail?: { schema?: string; referenceId?: string; parts?: Array<{ name: string; boostRequested: number; planarOnly: boolean }> };
  };
  assert.ok(rootAudit);
  assert.equal(rootAudit.schema, 'vmaker.masterAudit.scene.v1');
  assert.equal(rootAudit.referenceDetail?.schema, 'vmaker.referenceDetail.scene.v1');
  assert.equal(rootAudit.referenceDetail?.referenceId, REF_ID);
  assert.equal(rootAudit.referenceDetail?.parts?.length, 2);
  assert.ok(rootAudit.referenceDetail?.parts?.some((p) => p.name === '增强圆柱' && p.boostRequested === refDetail.boost && !p.planarOnly));
  assert.ok(rootAudit.referenceDetail?.parts?.some((p) => p.name === '平面盒' && p.planarOnly));
  assert.ok(rootAudit.evidence?.some((line) => /参考图细节增强/.test(line)));
});
