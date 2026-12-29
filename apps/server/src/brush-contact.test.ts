import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const webNodeModules = fileURLToPath(new URL('../../web/node_modules', import.meta.url));

type Attr = { count: number; getX(i: number): number; getY(i: number): number; getZ(i: number): number };
type AuditCheck = {
  kind: string; segments: number; chordErrorM: number; turnAngleDeg: number;
  toleranceFraction: number; effectiveChordLimitM: number; pass: boolean; capped: boolean;
};
type Audit = {
  schema: string; targetLevel: string; shape: string;
  target: { chordRatio: number; angleDeg: number; chordLimitM: number };
  design: { diagonalM: number; basis: string };
  checks: Record<string, AuditCheck>;
  actual: { maxSurfaceErrorM: number; maxTurnAngleDeg: number; chordPass: boolean; anglePass: boolean; pass: boolean };
  verdict: string;
  failures: string[];
  evidence: string[];
};
type Geo = {
  userData: Record<string, any>;
  getAttribute(name: string): Attr;
  getIndex(): { count: number } | null;
  computeBoundingBox(): void;
  boundingBox: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } };
};
type Builder = { buildGeometry(part: Record<string, unknown>, detail?: string): Geo };

async function loadBuilder(): Promise<Builder> {
  const res = await build({
    entryPoints: [fileURLToPath(new URL('../../../engines/threejs/scene-builder.ts', import.meta.url))],
    bundle: true, format: 'cjs', platform: 'node', target: 'node22',
    minify: false, write: false, nodePaths: [webNodeModules],
  });
  (globalThis as unknown as { window?: Record<string, unknown> }).window ??= {};
  const module = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', res.outputFiles[0]!.text)(module, module.exports);
  return module.exports as Builder;
}

const { buildGeometry } = await loadBuilder();

function triangles(geo: Geo): number {
  const index = geo.getIndex();
  return index ? index.count / 3 : geo.getAttribute('position').count / 3;
}

const BRISTLE = {
  name: '测试刷毛', role: 'rotor', shape: 'cone', size: [0.014, 0.1, 0.014],
  polarCount: 24, polarRadius: 0.075, polarTilt: 90,
};

test('buildGeometry emits deterministic 7-strand bristle tufts with truthful masterAudit across all detail levels', () => {
  const ratioByLevel: Record<string, number> = { low: 600, medium: 2000, high: 5000, ultra: 10000 };
  const segmentsSeen: number[] = [];
  for (const level of ['low', 'medium', 'high', 'ultra']) {
    const geo = buildGeometry(BRISTLE, level);
    const meta = geo.userData.bristleTuft;
    const audit = geo.userData.masterAudit as Audit;
    assert.equal(meta.schema, 'vmaker.bristleTuft.v1');
    assert.equal(meta.strandCount, 7);
    assert.equal(meta.envelope.length, 3);
    assert.ok(audit && audit.schema === 'vmaker.masterAudit.part.v1');
    assert.equal(audit.shape, 'bristle_tuft');
    assert.equal(audit.verdict, 'pass', level + ' tuft audit must pass');
    assert.deepEqual(audit.failures, []);
    assert.ok(audit.design.basis.includes('bristle-tuft'));
    const check = audit.checks.strandCircumference!;
    assert.ok(check && check.pass && !check.capped);
    assert.equal(check.chordErrorM <= check.effectiveChordLimitM + 1e-12, true);
    assert.equal(check.turnAngleDeg <= 40 + 1e-9, true);
    assert.ok(Math.abs(check.effectiveChordLimitM - audit.target.chordLimitM * check.toleranceFraction) < 1e-9);
    assert.ok(Math.abs(audit.target.chordRatio - ratioByLevel[level]!) < 1e-9);
    assert.ok(Math.abs(audit.target.chordLimitM - audit.design.diagonalM / audit.target.chordRatio) < 1e-6);
    assert.ok(Math.abs(audit.design.diagonalM - Math.hypot(0.014, 0.1, 0.014)) < 1e-9);
    assert.equal(audit.actual.chordPass, true);
    assert.equal(audit.actual.anglePass, true);
    assert.equal(audit.actual.pass, true);
    assert.ok(Math.abs(audit.actual.maxSurfaceErrorM - check.chordErrorM) < 1e-9);
    // 7 股闭口截头锥刷丝：每段 4 个三角形，三角面数如实对应几何
    assert.equal(triangles(geo), meta.strandCount * 4 * check.segments, level + ' triangles match strands');
    assert.equal(audit.checks.strandCircumference!.segments, meta.radialSegments);
    segmentsSeen.push(check.segments);

    geo.computeBoundingBox();
    const box = geo.boundingBox!;
    assert.ok(box.min.y >= -0.05 - 5e-4 && box.max.y <= 0.05 + 5e-4, 'root/tip plane within nominal length');
    assert.ok(Math.max(Math.abs(box.min.x), Math.abs(box.max.x)) <= 0.007 + 1e-5);
    assert.ok(Math.max(Math.abs(box.min.z), Math.abs(box.max.z)) <= 0.007 + 1e-5);
    assert.ok(Math.max(Math.abs(box.max.x), Math.abs(box.max.z)) > 0.004, 'tuft has real width, not thin needle');
    // 审计记录的真实三角面数会由 scene-builder 按 index/3 * instances 统计（此处直接核对 index）
    assert.ok(triangles(geo) >= 7 * 4 * 9);
  }
  assert.ok(segmentsSeen[0]! <= segmentsSeen[1]! && segmentsSeen[1]! <= segmentsSeen[2]! && segmentsSeen[2]! <= segmentsSeen[3]!,
    'higher detail never reduces strand segments: ' + segmentsSeen.join(','));
});

test('buildGeometry keeps ordinary spikes, tires, boxes, single models and non-rotor/fat bristle names unchanged', () => {
  const base = { ...BRISTLE };
  const medium = buildGeometry({ ...base, name: '普通尖刺' }, 'medium') as any;
  assert.equal(medium.userData.bristleTuft, undefined);
  assert.equal((medium.userData.masterAudit as Audit).shape, 'cone');
  assert.ok(!(medium.userData.masterAudit as Audit).evidence.join(' ').includes('刷丝束'));

  const tire = buildGeometry({
    name: '测试轮胎', role: 'rotor', shape: 'lathe', size: [1, 1, 1],
    profile: [[0.2, -0.05], [0.35, -0.05], [0.35, 0.05], [0.2, 0.05]],
  }, 'medium') as any;
  assert.equal(tire.userData.bristleTuft, undefined);
  assert.equal((tire.userData.masterAudit as Audit).shape, 'lathe');

  const box = buildGeometry({ ...base, shape: 'box', size: [0.016, 0.08, 0.016] }, 'medium') as any;
  assert.equal(box.userData.bristleTuft, undefined);
  assert.equal((box.userData.masterAudit as Audit).shape, 'box');
  assert.equal(triangles(box), 12);

  const single = buildGeometry({ ...base, polarCount: undefined }, 'medium') as any;
  assert.equal(single.userData.bristleTuft, undefined);
  assert.equal((single.userData.masterAudit as Audit).shape, 'cone');
  const singleCheck = (single.userData.masterAudit as Audit).checks.baseCircumference!;
  assert.equal(triangles(single), 2 * singleCheck.segments, 'single bristle model stays a plain cone');

  const nonRotor = buildGeometry({ ...base, role: 'default' }, 'medium') as any;
  assert.equal(nonRotor.userData.bristleTuft, undefined);
  assert.equal((nonRotor.userData.masterAudit as Audit).shape, 'cone');

  const fat = buildGeometry({ ...base, size: [0.08, 0.08, 0.016] }, 'medium') as any;
  assert.equal(fat.userData.bristleTuft, undefined);
  assert.equal((fat.userData.masterAudit as Audit).shape, 'cone');

  const nonRadial = buildGeometry({ ...base, polarTilt: 0 }, 'medium') as any;
  assert.equal(nonRadial.userData.bristleTuft, undefined);
  assert.equal((nonRadial.userData.masterAudit as Audit).shape, 'cone');
});
