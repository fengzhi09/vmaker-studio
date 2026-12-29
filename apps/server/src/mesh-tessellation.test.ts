import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { MASTER_PROFILES, detailLevels, type DetailLevel } from '@vmaker/shared';

type Vec3 = [number, number, number];
type AuditCheck = {
  kind: string; segments: number; radiusM?: number; sweepDeg?: number;
  chordErrorM: number; turnAngleDeg: number; toleranceFraction: number;
  effectiveChordLimitM: number; pass: boolean; capped: boolean; method: string;
};
type PartAudit = {
  schema: string; targetLevel: DetailLevel;
  target: { chordRatio: number; angleDeg: number; sceneFeatureMm: number; minVertices: number; chordLimitM: number };
  shape: string; design: { diagonalM: number; basis: string };
  checks: Record<string, AuditCheck>;
  actual: { maxDirectionalChordErrorM: number; maxSurfaceErrorM: number; maxTurnAngleDeg: number; chordPass: boolean; anglePass: boolean; pass: boolean };
  verdict: 'pass' | 'not_met';
  failures: string[];
  unverified: Array<{ item: string; reason: string }>;
  evidence: string[];
};
interface GeometryLike {
  userData: Record<string, unknown>;
  computeBoundingBox(): void;
  boundingBox: { min: { toArray(): number[] }; max: { toArray(): number[] } };
  getAttribute(name: string): { count: number; getX(i: number): number; getY(i: number): number; getZ(i: number): number };
  getIndex(): { count: number } | null;
}
type SceneBuilderModule = {
  buildGeometry(part: Record<string, unknown>, detail?: DetailLevel): GeometryLike;
};
type TessellationModule = {
  chordSagitta(radiusM: number, stepRad: number): number;
  tessellateArc(opts: {
    radiusM: number; sweepRad: number; diagonalM: number; profile: typeof MASTER_PROFILES[DetailLevel];
    toleranceFraction?: number; minSegments?: number; maxSegments?: number;
  }): AuditCheck;
  DEFAULT_MAX_SEGMENTS: number;
};

async function bundleModule<T>(relativeEntry: string): Promise<T> {
  const webNodeModules = fileURLToPath(new URL('../../web/node_modules', import.meta.url));
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relativeEntry, import.meta.url))],
    bundle: true, format: 'cjs', platform: 'node', target: 'node22',
    minify: false, write: false, nodePaths: [webNodeModules],
  });
  (globalThis as unknown as { window?: Record<string, unknown> }).window ??= {};
  const module = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', result.outputFiles[0]!.text)(module, module.exports);
  return module.exports as T;
}

let sceneBuilderPromise: Promise<SceneBuilderModule> | undefined;
const loadSceneBuilder = () => (sceneBuilderPromise ??= bundleModule<SceneBuilderModule>('../../../engines/threejs/scene-builder.ts'));
const tessellation = await bundleModule<TessellationModule>('../../../engines/threejs/mesh-tessellation');
const { buildGeometry } = await loadSceneBuilder();
const { chordSagitta, tessellateArc } = tessellation;

function auditOf(geo: GeometryLike): PartAudit {
  const audit = geo.userData.masterAudit as PartAudit | undefined;
  assert.ok(audit, 'geometry.userData.masterAudit 必须存在');
  return audit;
}

function triangleCount(geo: GeometryLike): number {
  const index = geo.getIndex();
  if (index) return Math.floor(index.count / 3);
  return Math.floor(geo.getAttribute('position').count / 3);
}

function ringAtHeight(geo: GeometryLike, y: number, tolerance = 1e-4): Array<[number, number]> {
  const pos = geo.getAttribute('position');
  const unique = new Map<string, [number, number]>();
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const py = pos.getY(i);
    const z = pos.getZ(i);
    if (Math.abs(py - y) > tolerance || Math.hypot(x, z) <= 1e-4) continue;
    unique.set(String(Math.round(Math.atan2(z, x) * 1e6)), [x, z]);
  }
  return [...unique.values()].sort((a, b) => Math.atan2(a[1], a[0]) - Math.atan2(b[1], b[0]));
}

function maxRingSagitta(ring: Array<[number, number]>, radius: number): number {
  let max = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const midR = Math.hypot((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    max = Math.max(max, radius - midR);
  }
  return max;
}

test('200×50mm 理想圆柱四档最少分段 33/59/93/132（解析 + 实际网格顶点复核）', () => {
  const size: Vec3 = [0.2, 0.05, 0.2];
  const diagonal = Math.hypot(...size);
  const radius = 0.1;
  const expected: Record<DetailLevel, number> = { low: 33, medium: 59, high: 93, ultra: 132 };
  for (const level of detailLevels) {
    const profile = MASTER_PROFILES[level];
    const check = tessellateArc({
      radiusM: radius, sweepRad: Math.PI * 2, diagonalM: diagonal, profile, toleranceFraction: 1, minSegments: 3,
    });
    const n = expected[level];
    assert.equal(check.segments, n, `${level} 解析分段`);
    assert.equal(check.pass, true);
    assert.ok(check.chordErrorM <= diagonal / profile.chordRatio + 1e-12);
    assert.ok(check.turnAngleDeg <= profile.angleDeg + 1e-9);
    // 最小性：少一段时至少弦高或转角超限
    const prevSag = chordSagitta(radius, Math.PI * 2 / (n - 1));
    const prevTurn = 360 / (n - 1);
    assert.ok(prevSag > diagonal / profile.chordRatio || prevTurn > profile.angleDeg, `${level} n-1 应超限`);

    const geo = buildGeometry({ shape: 'cylinder', size }, level);
    const audit = auditOf(geo);
    assert.equal(audit.verdict, 'pass');
    assert.equal(audit.checks.circumference!.segments, n);
    assert.equal(audit.target.chordRatio, profile.chordRatio);
    assert.ok(audit.actual.maxSurfaceErrorM <= audit.target.chordLimitM + 1e-12);
    assert.ok(audit.actual.maxTurnAngleDeg <= profile.angleDeg + 1e-9);
    assert.ok(audit.evidence.length > 0);
    assert.ok(audit.unverified.some((u) => /design-silhouette/.test(u.item)));
    assert.ok(audit.unverified.some((u) => /cim/.test(u.item)));

    const ring = ringAtHeight(geo, 0.025);
    assert.equal(ring.length, n, `${level} 实际环顶点数`);
    for (const [x, z] of ring) {
      assert.ok(Math.abs(Math.hypot(x, z) - radius) < 1e-6, '顶点应落在理想半径上');
    }
    const actualSag = maxRingSagitta(ring, radius);
    const formulaSag = radius * (1 - Math.cos(Math.PI / n));
    assert.ok(Math.abs(actualSag - formulaSag) < 2e-8, `${level} 实际弦高 ${actualSag} vs 理论 ${formulaSag}`);
    assert.ok(actualSag <= diagonal / profile.chordRatio + 1e-9, `${level} 实际弦高 ${actualSag} ≤ 上限`);
    assert.ok(360 / n <= profile.angleDeg + 1e-9);
  }
});

test('雷达顶盖 132×10mm 高档 94 段、超高 132 段并算出原 96 段超高不达标', () => {
  const size: Vec3 = [0.132, 0.01, 0.132];
  const diagonal = Math.hypot(...size);
  const radius = 0.066;
  const radiusTol = diagonal / MASTER_PROFILES.ultra.chordRatio;
  // ADR-006 旧 GLB 复核：96 段时弦高约 0.0353mm，超高超高上限约 0.01869mm
  const old96 = radius * (1 - Math.cos(Math.PI / 96));
  assert.ok(Math.abs(old96 * 1000 - 0.03534) < 0.0002, `旧 96 段弦高 ${old96 * 1000}mm`);
  assert.ok(old96 > radiusTol, '96 段应不满足超高档');
  assert.ok(Math.abs(radiusTol * 1000 - 0.0186944) < 0.0001);

  for (const [level, expected] of [['high', 94], ['ultra', 132]] as Array<[DetailLevel, number]>) {
    const profile = MASTER_PROFILES[level];
    const check = tessellateArc({
      radiusM: radius, sweepRad: Math.PI * 2, diagonalM: diagonal, profile, toleranceFraction: 1, minSegments: 3,
    });
    assert.equal(check.segments, expected, `${level} 顶盖分段`);
    assert.ok(check.chordErrorM <= diagonal / profile.chordRatio + 1e-12);
    assert.ok(check.turnAngleDeg <= profile.angleDeg + 1e-9);

    const geo = buildGeometry({ shape: 'cylinder', size }, level);
    const audit = auditOf(geo);
    assert.equal(audit.verdict, 'pass');
    assert.equal(audit.checks.circumference!.segments, expected);
    const ring = ringAtHeight(geo, 0.005);
    assert.equal(ring.length, expected);
    const actualSag = maxRingSagitta(ring, radius);
    // Float32 顶点在 0.066m 半径处的表示误差约 1e-8m 量级，按 1e-8m 机器精度容差复核
    assert.ok(actualSag <= diagonal / profile.chordRatio + 1e-8, `${level} 实际弦高 ${actualSag} vs 上限 ${diagonal / profile.chordRatio}`);
    assert.ok(Math.abs(actualSag - chordSagitta(radius, Math.PI * 2 / expected)) < 1e-8);
  }
});

test('全域曲面按部件 D/半径/曲率自适应并逐件通过审计，无盲目巨量细分', () => {
  const parts: Array<Record<string, unknown>> = [
    { name: '球', shape: 'sphere', size: [1, 1, 1] },
    { name: '圆柱', shape: 'cylinder', size: [0.2, 0.05, 0.2] },
    { name: '圆台', shape: 'cone', size: [0.8, 0.8, 0.8] },
    { name: '圆角盒', shape: 'rounded_box', size: [2, 2, 1.4], bevel: 0.1 },
    { name: '倒角盒', shape: 'box', size: [0.8, 0.8, 0.16], bevel: 0.02 },
    { name: '圆环', shape: 'torus', size: [2.4, 2.4, 0.2] },
    { name: '车削', shape: 'lathe', size: [0.6, 1, 0.6], profile: [[0, 0], [0.3, 0.05], [0.34, 0.4], [0.2, 0.85], [0, 1]] },
    { name: '拉伸', shape: 'extrude', size: [0.8, 0.8, 0.16], profile: [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]], bevel: 0.06 },
    { name: '弯管', shape: 'tube', size: [0.6, 0.8, 0.6], path: [[0, -0.5, 0], [0.2, 0, 0.1], [0, 0.5, 0]], tubeRadius: 0.05 },
  ];
  for (const part of parts) {
    for (const level of detailLevels) {
      const geo = buildGeometry(part, level);
      const audit = auditOf(geo);
      const profile = MASTER_PROFILES[level];
      assert.equal(audit.schema, 'vmaker.masterAudit.part.v1');
      assert.equal(audit.targetLevel, level);
      assert.equal(audit.verdict, 'pass', `${part.name} ${level}: ${audit.failures.join('; ')}`);
      assert.equal(audit.failures.length, 0, `${part.name} ${level} 无失败项`);
      assert.ok(audit.design.diagonalM > 0);
      assert.ok(audit.actual.maxSurfaceErrorM <= audit.target.chordLimitM + 1e-9, `${part.name} ${level} 表面误差`);
      assert.ok(audit.actual.maxTurnAngleDeg <= profile.angleDeg + 1e-9, `${part.name} ${level} 转角`);
      for (const check of Object.values(audit.checks)) {
        assert.equal(check.pass, true, `${part.name} ${level} check ${check.kind}`);
        assert.equal(check.capped, false);
        assert.ok(check.segments <= tessellation.DEFAULT_MAX_SEGMENTS);
      }
      assert.ok(audit.evidence.length >= 2);
      assert.ok(audit.unverified.length >= 3);
      assert.ok(triangleCount(geo) > 0);
      if (level === 'ultra') {
        assert.ok(triangleCount(geo) <= 45000, `${part.name} ultra 三角面 ${triangleCount(geo)} 不应盲目巨量细分`);
      }
    }
  }
  // 网格曲面内部误差必须由实际几何复核：单位球 ultra 的三角面质心/边中点径向偏差不超弦高上限
  const sphere = buildGeometry({ shape: 'sphere', size: [1, 1, 1] }, 'ultra');
  const audit = auditOf(sphere);
  const pos = sphere.getAttribute('position');
  let nearestY = Infinity;
  for (let i = 0; i < pos.count; i++) {
    const py = pos.getY(i);
    if (Math.abs(py) < Math.abs(nearestY)) nearestY = py;
  }
  const ring = ringAtHeight(sphere, nearestY);
  assert.ok(ring.length >= 100, '球 ultra 经纬分段应足够细');
  assert.ok(audit.actual.maxSurfaceErrorM <= audit.target.chordLimitM + 1e-12);
  // 抽查最接近赤道的实际纬度环内接弦高（该环半径 r = sqrt(0.5² - y²)）
  const ringRadius = Math.sqrt(Math.max(0, 0.25 - nearestY * nearestY));
  const equatorSag = maxRingSagitta(ring, ringRadius);
  assert.ok(equatorSag <= audit.target.chordLimitM + 1e-9);
  const idx = (sphere as unknown as { getIndex(): { array: ArrayLike<number> } }).getIndex();
  const tri = idx ? idx.array : null;
  let maxFaceGap = 0;
  const vertexAt = (i: number): Vec3 => [pos.getX(i), pos.getY(i), pos.getZ(i)];
  const radialGap = (p: Vec3) => 0.5 - Math.hypot(p[0], p[1], p[2]);
  if (tri) {
    for (let t = 0; t < tri.length; t += 3) {
      const a = vertexAt(tri[t]!);
      const b = vertexAt(tri[t + 1]!);
      const c = vertexAt(tri[t + 2]!);
      const cen: Vec3 = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
      maxFaceGap = Math.max(maxFaceGap, radialGap(cen));
      for (const [u, v] of [[a, b], [b, c], [c, a]] as Array<[Vec3, Vec3]>) {
        maxFaceGap = Math.max(maxFaceGap, radialGap([(u[0] + v[0]) / 2, (u[1] + v[1]) / 2, (u[2] + v[2]) / 2]));
      }
    }
  }
  assert.ok(maxFaceGap <= audit.target.chordLimitM * (1 + 1e-5), `实际球面三角面内偏差 ${maxFaceGap} ≤ ${audit.target.chordLimitM}`);
  assert.ok(maxFaceGap > audit.target.chordLimitM * 0.9, '实际误差应接近由整数分段决定的极限，而不是虚假 0');

  // 按半径自适应而非全局固定：细长杆分段应远少于同档圆盘
  const rod = buildGeometry({ shape: 'cylinder', size: [0.01, 1, 0.01] }, 'high');
  const disc = buildGeometry({ shape: 'cylinder', size: [0.2, 0.05, 0.2] }, 'high');
  assert.ok(auditOf(rod).checks.circumference!.segments < auditOf(disc).checks.circumference!.segments / 3);
});

test('GLB 导出在节点与根节点 extras.masterAudit 写入目标/实际/证据/未核验原因', async (t) => {
  class StubFileReader {
    result: ArrayBuffer | string | null = null;
    onloadend: (() => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      blob.arrayBuffer().then((buf) => {
        this.result = buf;
        this.onloadend?.();
      });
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
  const b64 = await buildGlb!({
    name: '验收圆柱', color: '#8899aa', detail: 'high',
    spec: { parts: [
      { name: '圆柱', shape: 'cylinder', color: '#8899aa', position: [0, 0, 0], rotation: [0, 0, 0], size: [0.2, 0.05, 0.2], material: 'default' },
    ] },
  });
  const bytes = Buffer.from(b64, 'base64');
  assert.equal(bytes.toString('latin1', 0, 4), 'glTF');
  const jsonLen = bytes.readUInt32LE(12);
  const doc = JSON.parse(bytes.toString('utf8', 20, 20 + jsonLen)) as {
    nodes?: Array<{ name?: string; extras?: Record<string, unknown> }>;
    meshes?: Array<{ primitives?: Array<{ extras?: Record<string, unknown> }> }>;
  };
  const partNode = doc.nodes?.find((n) => n.name === '圆柱');
  const partAudit = partNode?.extras?.masterAudit as PartAudit | undefined;
  assert.ok(partAudit, 'GLB 部件节点 extras.masterAudit');
  assert.equal(partAudit.verdict, 'pass');
  assert.equal(partAudit.checks.circumference!.segments, 93);
  assert.equal(partAudit.target.chordRatio, 5000);
  assert.ok(partAudit.actual.maxSurfaceErrorM <= partAudit.target.chordLimitM);
  assert.ok(partAudit.unverified.length >= 3);
  assert.ok(partAudit.evidence.length >= 2);
  const primitiveExtras = doc.meshes?.[0]?.primitives?.[0]?.extras;
  assert.ok(primitiveExtras?.masterAudit, '几何 primitive extras.masterAudit 同步存在');
  const rootAudit = doc.nodes?.find((n) => n.name === 'SceneRoot')?.extras?.masterAudit as {
    schema?: string; targetLevel?: string; geometryVerdict?: string;
    summary?: { parts?: number; geometryPassed?: number; triangles?: number };
    unverified?: unknown[]; evidence?: string[];
  } | undefined;
  assert.ok(rootAudit, 'GLB 根节点 extras.masterAudit');
  assert.equal(rootAudit.schema, 'vmaker.masterAudit.scene.v1');
  assert.equal(rootAudit.targetLevel, 'high');
  assert.equal(rootAudit.geometryVerdict, 'pass');
  assert.equal(rootAudit.summary?.parts, 1);
  assert.equal(rootAudit.summary?.geometryPassed, 1);
  assert.ok((rootAudit.summary?.triangles ?? 0) > 0);
  assert.ok((rootAudit.unverified?.length ?? 0) >= 3);
  assert.ok((rootAudit.evidence?.length ?? 0) >= 1);
});
