import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  BRISTLE_TUFT_STRAND_COUNT,
  bristleStrandRadius,
  buildBristleTuftGeometry,
  isBristleTuftPart,
} from './brush-geometry.js';
import { buildPolarArrayGroup } from './polar-array.js';
import { fitPropAssembly } from './assembly-fit.js';
import { setupRotorControls } from './rotor-assembly.js';
import { createPartAudit, tessellateArc, type MasterAuditCheck } from './mesh-tessellation.js';

const near = (a: number, b: number, eps = 1e-3) => assert.ok(Math.abs(a - b) <= eps, a + ' vs ' + b);
const PROFILE = { chordRatio: 2000, angleDeg: 40, sceneFeatureMm: 50, minVertices: 10000 };

function planarAudit(shape: string, diagonalM: number) {
  const check: MasterAuditCheck = {
    kind: 'planar', segments: 0, chordErrorM: 0, turnAngleDeg: 0,
    toleranceFraction: 1, effectiveChordLimitM: diagonalM / PROFILE.chordRatio,
    pass: true, capped: false, method: 'synthetic-fixture-planar',
  };
  return createPartAudit({
    targetLevel: 'medium', profile: PROFILE, shape, diagonalM, designBasis: 'synthetic-fixture',
    checks: { planar: check }, surfaceErrorBoundM: 0, evidence: ['synthetic fixture'],
  });
}

function worldMinY(node: THREE.Object3D): number {
  node.updateWorldMatrix(true, true);
  let minY = Infinity;
  const v = new THREE.Vector3();
  node.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const pos = mesh.geometry.getAttribute('position');
    if (!pos) return;
    for (let i = 0; i < pos.count; i++) {
      v.set(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(mesh.matrixWorld);
      if (v.y < minY) minY = v.y;
    }
  });
  return minY;
}

test('bristle tuft geometry: 7 visible frustum strands, root gathered, tip splayed, envelope and root preserved', () => {
  const sx = 0.016, sy = 0.08, sz = 0.016;
  const strandRadius = bristleStrandRadius(sx, sz);
  const D = Math.hypot(sx, sy, sz);
  const segments = 10;
  const geo = buildBristleTuftGeometry({ sx, sy, sz, radialSegments: segments });
  const meta = (geo.userData as any).bristleTuft;
  assert.equal(meta.schema, 'vmaker.bristleTuft.v1');
  assert.equal(meta.strandCount, BRISTLE_TUFT_STRAND_COUNT);
  assert.equal(BRISTLE_TUFT_STRAND_COUNT, 7);
  near(meta.strandRadius, strandRadius, 1e-9);
  near(meta.rootLocalY, -sy / 2, 5e-4);

  const pos = geo.getAttribute('position');
  const index = geo.getIndex();
  // 每个闭口截头锥刷丝 = 4*segments 个三角形（侧面 2s + 两端盖 2s）
  assert.equal(index ? index.count / 3 : pos.count / 3, BRISTLE_TUFT_STRAND_COUNT * 4 * segments);
  geo.computeBoundingBox();
  const box = geo.boundingBox!;
  assert.ok(box.min.y >= -sy / 2 - 5e-4 && box.max.y <= sy / 2 + 5e-4, 'overall height stays at original bristle length');
  const halfX = Math.max(Math.abs(box.min.x), Math.abs(box.max.x));
  const halfZ = Math.max(Math.abs(box.min.z), Math.abs(box.max.z));
  assert.ok(halfX > sx * 0.3 && halfX <= sx / 2 + 1e-5, 'tuft stays inside nominal cross-section envelope');
  assert.ok(halfZ > sz * 0.3 && halfZ <= sz / 2 + 1e-5);

  let rootMaxR = 0;
  let tipMaxR = 0;
  const height = box.max.y - box.min.y;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (y <= box.min.y + 0.12 * height) rootMaxR = Math.max(rootMaxR, r);
    if (y >= box.max.y - 0.12 * height) tipMaxR = Math.max(tipMaxR, r);
  }
  assert.ok(tipMaxR > rootMaxR * 1.4, 'outer ends splay wider than gathered root, rootR=' + rootMaxR + ' tipR=' + tipMaxR);
  assert.ok(rootMaxR < Math.min(sx, sz) * 0.3, 'root cluster gathers near hub');
  assert.ok(tipMaxR <= Math.min(sx, sz) / 2 + 1e-5, 'tip splay stays within envelope');

  // 刷丝束审计用单股最大弦高与其负载体一致
  const check = tessellateArc({
    radiusM: strandRadius, sweepRad: Math.PI * 2, diagonalM: D, profile: PROFILE,
    toleranceFraction: 1, minSegments: 4, maxSegments: 256,
  });
  assert.equal(check.pass, true);
  assert.ok(check.segments >= segments);
});

test('bristle tuft gating: only explicit bristle-token rotor slender radial polar arrays convert', () => {
  const base = {
    name: '测试刷毛', role: 'rotor', shape: 'cone',
    size: [0.016, 0.08, 0.016] as [number, number, number],
    polarCount: 12, polarRadius: 0.05, polarTilt: 90,
  };
  assert.equal(isBristleTuftPart(base), true);
  assert.equal(isBristleTuftPart({ ...base, name: 'Bristle_Tuft', shape: 'cylinder' }), true);
  assert.equal(isBristleTuftPart({ ...base, name: '刷束' }), true);
  assert.equal(isBristleTuftPart({ ...base, name: '刷丝' }), true);
  // 普通尖刺、无 rotor 角色、非径向、非细长、盒体、单件阵列全部保持原逻辑
  assert.equal(isBristleTuftPart({ ...base, name: '普通尖刺' }), false);
  assert.equal(isBristleTuftPart({ ...base, role: 'default' }), false);
  assert.equal(isBristleTuftPart({ ...base, polarTilt: 0 }), false);
  assert.equal(isBristleTuftPart({ ...base, polarTilt: -90 }), false);
  assert.equal(isBristleTuftPart({ ...base, polarCount: 1 }), false);
  assert.equal(isBristleTuftPart({ ...base, polarCount: undefined }), false);
  assert.equal(isBristleTuftPart({ ...base, shape: 'box' }), false);
  assert.equal(isBristleTuftPart({ ...base, shape: 'cone', size: [0.08, 0.08, 0.016] }), false);
});

type FixtureOpts = {
  diskY?: number;
  withWheel?: boolean;
  withDisk?: boolean;
  diskAxisHorizontal?: boolean;
  arrayShiftX?: number;
  arrayName?: string;
  polarRadius?: number;
  singleBristle?: boolean;
};

function makeFixture(opts: FixtureOpts = {}) {
  const root = new THREE.Group();
  const material = new THREE.MeshStandardMaterial();
  const wheelRadius = 0.12;
  const diskY = opts.diskY ?? 0.11;
  const diskRadius = 0.06;
  const polarRadius = opts.polarRadius ?? 0.06;
  const sx = 0.016, sy = 0.08, sz = 0.016;
  const D = Math.hypot(sx, sy, sz);

  if (opts.withWheel !== false) {
    const wheel = new THREE.Mesh(new THREE.CylinderGeometry(wheelRadius, wheelRadius, 0.05, 20), material);
    wheel.name = '测试轮胎__role_rotor';
    wheel.rotation.z = Math.PI / 2;
    wheel.position.set(-0.35, wheelRadius, 0);
    wheel.userData = { masterAudit: planarAudit('cylinder', wheelRadius * 2) };
    root.add(wheel);
  }
  if (opts.withDisk !== false) {
    const disk = new THREE.Mesh(new THREE.CylinderGeometry(diskRadius, diskRadius, 0.03, 24), material);
    disk.name = '测试刷盘__role_rotor';
    if (opts.diskAxisHorizontal !== false) disk.rotation.x = Math.PI / 2;
    disk.position.set(0, diskY, 0.2);
    disk.userData = { masterAudit: planarAudit('cylinder', diskRadius * 2) };
    root.add(disk);
  }
  const strandRadius = bristleStrandRadius(sx, sz);
  const arcCheck = tessellateArc({
    radiusM: strandRadius, sweepRad: Math.PI * 2, diagonalM: D, profile: PROFILE,
    toleranceFraction: 1, minSegments: 4, maxSegments: 256,
  });
  const tuftGeo = buildBristleTuftGeometry({ sx, sy, sz, radialSegments: arcCheck.segments });
  const audit = createPartAudit({
    targetLevel: 'medium', profile: PROFILE, shape: 'bristle_tuft', diagonalM: D,
    designBasis: 'synthetic-bristle-tuft', checks: { strandCircumference: arcCheck },
    surfaceErrorBoundM: arcCheck.chordErrorM, evidence: ['synthetic fixture'],
  });
  tuftGeo.userData = { ...tuftGeo.userData, masterAudit: audit };
  const cleanName = opts.arrayName ?? '测试刷毛';
  let bristleNode: THREE.Object3D;
  if (opts.singleBristle) {
    const mesh = new THREE.Mesh(tuftGeo, material);
    mesh.name = cleanName + '__role_rotor';
    mesh.position.set(opts.arrayShiftX ?? 0, diskY, 0.2);
    mesh.rotation.x = Math.PI / 2;
    mesh.userData = { masterAudit: audit };
    bristleNode = mesh;
  } else {
    bristleNode = buildPolarArrayGroup({
      name: cleanName + '__role_rotor',
      childNamePrefix: cleanName,
      position: [opts.arrayShiftX ?? 0, diskY, 0.2],
      rotationDeg: [90, 0, 0],
      shape: 'cone',
      count: 16,
      radius: polarRadius,
      tiltDeg: 90,
      geometry: tuftGeo,
      material,
      userData: { masterAudit: audit },
    });
  }
  root.add(bristleNode);
  root.updateMatrixWorld(true);
  return { root, bristleNode, tuftGeo, audit, sy };
}

test('fitPropAssembly grounds coaxial bristle tufts to wheel bottom, keeps roots/disc fixed, updates audit truthfully', () => {
  const { root, bristleNode, tuftGeo, audit, sy } = makeFixture();
  const wheel = root.getObjectByName('测试轮胎__role_rotor')!;
  const disk = root.getObjectByName('测试刷盘__role_rotor')!;
  const wheelMinY = worldMinY(wheel);
  const tipBefore = worldMinY(bristleNode);
  const errorBefore = tipBefore - wheelMinY;
  const length = tuftGeo.boundingBox!.max.y - tuftGeo.boundingBox!.min.y;
  assert.ok(errorBefore > 0.001 && errorBefore <= 0.2 * length, 'fixture tip gap within 1mm..20% small-fix boundary');

  const arr = bristleNode as THREE.Group;
  const geomBefore = arr.children.map((c) => c.geometry);
  const childNames = arr.children.map((c) => c.name);
  const childPositions = arr.children.map((c) => new THREE.Vector3().setFromMatrixPosition(c.matrixWorld).toArray());
  const rootPos = new THREE.Vector3().setFromMatrixPosition(arr.matrixWorld).toArray();
  const diskPos = new THREE.Vector3().setFromMatrixPosition(disk.matrixWorld).toArray();
  const rootLocalMinY = tuftGeo.boundingBox!.min.y;
  const diagBefore = audit.design.diagonalM;
  const chordLimitBefore = audit.target.chordLimitM;
  const checkLimitBefore = audit.checks.strandCircumference.effectiveChordLimitM;
  const meta = (tuftGeo.userData as any).bristleTuft;
  const envelopeBefore = [...meta.envelope] as [number, number, number];

  const result = fitPropAssembly(root);
  assert.equal(result.applied, true);
  assert.equal(result.prop, true);
  const move = result.moves.find((m) => m.kind === 'brush-ground');
  assert.ok(move, 'brush-ground move recorded');
  assert.equal(move!.group, '测试刷毛__role_rotor');
  assert.deepEqual(move!.translation, [0, 0, 0]);
  assert.equal(move!.rotationDeg, 0);
  assert.ok((move!.axialScale ?? 0) > 1 && (move!.axialScale ?? 0) <= 1.5);
  assert.ok((move!.groundErrorM ?? Infinity) < 0.001);

  root.updateMatrixWorld(true);
  const tipAfter = worldMinY(bristleNode);
  const wheelAfter = worldMinY(wheel);
  assert.ok(Math.abs(tipAfter - wheelAfter) < 0.001, 'brush tip lands on wheel support plane within 1mm, err=' + (tipAfter - wheelAfter));
  near(wheelAfter, wheelMinY, 1e-9);
  // 根部、刷盘、阵列节点与整机姿态不动
  near(tuftGeo.boundingBox!.min.y, rootLocalMinY, 1e-9);
  const metaAfter = (tuftGeo.userData as any).bristleTuft;
  near(metaAfter.envelope[1], envelopeBefore[1] * move!.axialScale!, 1e-6);
  near(metaAfter.envelope[0], envelopeBefore[0], 1e-12);
  near(metaAfter.envelope[2], envelopeBefore[2], 1e-12);
  assert.deepEqual(arr.children.map((c) => c.name), childNames, 'picking names preserved');
  for (let i = 0; i < arr.children.length; i++) {
    const child = arr.children[i] as THREE.Mesh;
    assert.equal(child.geometry, geomBefore[i], 'shared geometry reference preserved');
    assert.deepEqual(new THREE.Vector3().setFromMatrixPosition(child.matrixWorld).toArray().map((v) => +v.toFixed(6)),
      childPositions[i]!.map((v) => +v.toFixed(6)), 'child pivot unmoved (root fixed)');
  }
  assert.equal(new Set(arr.children.map((c) => (c as THREE.Mesh).geometry)).size, 1, 'all instances share one extended geometry');
  assert.deepEqual(new THREE.Vector3().setFromMatrixPosition(arr.matrixWorld).toArray(), rootPos);
  assert.deepEqual(new THREE.Vector3().setFromMatrixPosition(disk.matrixWorld).toArray(), diskPos);

  // 审计如实更新：对角线/弦高上限随轴向延长重算且继续 pass，证据记录接地拟合
  assert.ok(audit.design.diagonalM > diagBefore);
  near(audit.design.diagonalM, Math.hypot(envelopeBefore[0], envelopeBefore[1] * move!.axialScale!, envelopeBefore[2]), 1e-6);
  assert.ok(audit.target.chordLimitM > chordLimitBefore);
  near(audit.target.chordLimitM, audit.design.diagonalM / PROFILE.chordRatio, 1e-6);
  assert.ok(audit.checks.strandCircumference.effectiveChordLimitM > checkLimitBefore);
  assert.equal(audit.verdict, 'pass');
  assert.equal(audit.actual.pass, true);
  assert.deepEqual(audit.failures, []);
  assert.ok(audit.evidence[audit.evidence.length - 1]!.includes('bristle-ground-fit'));
  assert.equal((tuftGeo.userData as any).masterAudit, audit, 'geometry audit shares updated record');

  // 幂等：重复调用不再次延长
  const tipIdempotent = worldMinY(bristleNode);
  const second = fitPropAssembly(root);
  assert.equal(second.alreadyFitted, true);
  assert.equal(second.applied, false);
  near(worldMinY(bristleNode), tipIdempotent, 1e-9);
});

test('fitPropAssembly does not auto-ground without wheel plane, vertical disc, coaxial contact, or within 20% length', () => {
  const cases: Array<{ name: string; opts: FixtureOpts }> = [
    { name: 'already grounded within 1mm', opts: { diskY: 0.1005 } },
    { name: 'suspended beyond 20% length', opts: { diskY: 0.16 } },
    { name: 'no tire support plane', opts: { withWheel: false } },
    { name: 'no brush disc', opts: { withDisk: false } },
    { name: 'horizontal disc instead of vertical', opts: { diskAxisHorizontal: false } },
    { name: 'non-coaxial bristle array', opts: { arrayShiftX: 0.03 } },
    { name: 'roots detached from disc footprint', opts: { polarRadius: 0.13, diskY: 0.18 } },
    { name: 'ordinary spike array (no bristle token)', opts: { arrayName: '普通尖刺' } },
    { name: 'single bristle model not polar array', opts: { singleBristle: true } },
  ];
  for (const c of cases) {
    const { root, bristleNode, tuftGeo, audit } = makeFixture(c.opts);
    const boxBefore = tuftGeo.boundingBox!.clone();
    const diagBefore = audit.design.diagonalM;
    const result = fitPropAssembly(root);
    assert.ok(!result.moves.some((m) => m.kind === 'brush-ground'), c.name + ' must not auto-fit');
    root.updateMatrixWorld(true);
    assert.ok(tuftGeo.boundingBox!.min.y >= boxBefore.min.y - 1e-9, c.name + ' root must stay');
    assert.ok(tuftGeo.boundingBox!.max.y <= boxBefore.max.y + 1e-9, c.name + ' geometry must stay unscaled');
    assert.equal(audit.design.diagonalM, diagBefore, c.name + ' audit must stay untouched');
    assert.ok(!audit.evidence.some((e) => e.includes('bristle-ground-fit')), c.name + ' no ground-fit evidence');
    // 仍可识别为带审计道具，只是不触发接地拟合
    assert.ok(bristleNode);
  }
});

test('fitPropAssembly corrects small ground penetration within 20% length by shortening bristles from fixed root', () => {
  const { root, bristleNode, tuftGeo, audit } = makeFixture({ diskY: 0.098 });
  const wheel = root.getObjectByName('测试轮胎__role_rotor')!;
  const disc = root.getObjectByName('测试刷盘__role_rotor')!;
  const wheelMinY = worldMinY(wheel);
  const tipBefore = worldMinY(bristleNode);
  const length = tuftGeo.boundingBox!.max.y - tuftGeo.boundingBox!.min.y;
  assert.ok(tipBefore < wheelMinY - 0.001, 'fixture starts penetrating ground');
  assert.ok(Math.abs(tipBefore - wheelMinY) <= 0.2 * length);
  const rootLocalMinY = tuftGeo.boundingBox!.min.y;
  const discPos = new THREE.Vector3().setFromMatrixPosition(disc.matrixWorld).toArray();
  const result = fitPropAssembly(root);
  const move = result.moves.find((m) => m.kind === 'brush-ground');
  assert.ok(move, 'penetration within small-fix boundary is fitted');
  assert.ok((move!.axialScale ?? 1) < 1 && (move!.axialScale ?? 0) >= 0.5);
  root.updateMatrixWorld(true);
  assert.ok(Math.abs(worldMinY(bristleNode) - wheelMinY) < 0.001);
  near(tuftGeo.boundingBox!.min.y, rootLocalMinY, 1e-9);
  assert.deepEqual(new THREE.Vector3().setFromMatrixPosition(disc.matrixWorld).toArray(), discPos);
  assert.ok(audit.evidence[audit.evidence.length - 1]!.includes('回缩'));
});

test('rotor-assembly classifies explicit bristle markers as brush even on X-axis arrays', () => {
  const root = new THREE.Group();
  const array = buildPolarArrayGroup({
    name: 'bristle_tuft__role_rotor',
    childNamePrefix: 'bristle_tuft',
    position: [0, 0, 0],
    rotationDeg: [0, 0, 90],
    shape: 'cone',
    count: 6,
    radius: 0.05,
    tiltDeg: 90,
    geometry: new THREE.ConeGeometry(0.005, 0.05, 8),
    material: new THREE.MeshStandardMaterial(),
  });
  array.userData = { ...array.userData, masterAudit: planarAudit('bristle_tuft', 0.06) };
  root.add(array);
  const controls = setupRotorControls(root, root);
  assert.equal(controls.length, 1);
  assert.equal(controls[0]!.kind, 'brush');
  assert.equal(controls[0]!.isGroup, true);
});
