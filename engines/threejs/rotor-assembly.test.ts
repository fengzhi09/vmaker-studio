import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildPolarArrayGroup } from './polar-array.js';
import {
  applyRotorAssemblyAngles,
  collectRotorNodes,
  setupRotorControls,
} from './rotor-assembly.js';
import { computeRotorAngle } from './stage-rig.js';

const near = (a: number, b: number, eps = 1e-3) => assert.ok(Math.abs(a - b) <= eps, a + ' vs ' + b);
const angDiff = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));

test('radial polar array: brush cones point root-inward/tip-outward, share hub/ground, no +Z needles', () => {
  const coneGeo = new THREE.ConeGeometry(0.007, 0.1, 8);
  const material = new THREE.MeshStandardMaterial();
  const group = buildPolarArrayGroup({
    name: '左边刷毛__role_rotor',
    childNamePrefix: '左边刷毛',
    position: [-0.225, 0.135, 0.44],
    rotationDeg: [90, 0, 0],
    shape: 'cone',
    count: 24,
    radius: 0.075,
    tiltDeg: 90,
    geometry: coneGeo,
    material,
  });
  const parent = new THREE.Group();
  parent.add(group);
  parent.updateMatrixWorld(true);
  const center = new THREE.Vector3(-0.225, 0.135, 0.44);
  assert.equal(group.children.length, 24);
  assert.equal(new Set(group.children.map((c) => (c as THREE.Mesh).geometry)).size, 1, 'shared geometry keeps triangle budget');
  const pos = coneGeo.getAttribute('position');
  const v = new THREE.Vector3();
  let minY = Infinity;
  let maxAbsZ = 0;
  for (const child of group.children) {
    const mesh = child as THREE.Mesh;
    mesh.updateWorldMatrix(false, false);
    const tip = new THREE.Vector3(0, 0.05, 0).applyMatrix4(mesh.matrixWorld);
    const base = new THREE.Vector3(0, -0.05, 0).applyMatrix4(mesh.matrixWorld);
    const relTip = tip.clone().sub(center);
    const relBase = base.clone().sub(center);
    near(relTip.length(), 0.125, 0.01);
    near(relBase.length(), 0.025, 0.01);
    assert.ok(relTip.length() > relBase.length() + 0.08, 'tip must point outward, root toward turntable');
    assert.ok(relBase.length() < 0.05, 'root overlaps turntable disc radius');
    near(relTip.z, 0, 0.01);
    near(relBase.z, 0, 0.01);
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
      if (v.y < minY) minY = v.y;
      maxAbsZ = Math.max(maxAbsZ, Math.abs(v.z - 0.44));
    }
  }
  assert.ok(minY > -0.005 && minY < 0.015, 'brush tips reach ground, minY=' + minY);
  assert.ok(maxAbsZ < 0.02, 'bristles stay in brush plane, not +Z needles, maxAbsZ=' + maxAbsZ);

  // 长圆柱同语义：局部 +Y 映射径向；box 保持旧 Y 轴 yaw 语义
  const cylGroup = buildPolarArrayGroup({
    name: '柱阵列',
    childNamePrefix: '柱',
    position: [0, 0, 0],
    rotationDeg: [0, 0, 0],
    shape: 'cylinder',
    count: 4,
    radius: 0.2,
    tiltDeg: 90,
    geometry: new THREE.CylinderGeometry(0.01, 0.01, 0.1, 8),
    material,
  });
  const q = cylGroup.children[0]!.quaternion;
  const dir = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
  near(dir.x, 0, 1e-6);
  near(dir.y, 0, 1e-6);
  near(dir.z, 1, 1e-6);

  const boxGroup = buildPolarArrayGroup({
    name: '盒阵列',
    childNamePrefix: '盒',
    position: [0, 0, 0],
    rotationDeg: [0, 0, 0],
    shape: 'box',
    count: 4,
    radius: 0.2,
    tiltDeg: 30,
    geometry: new THREE.BoxGeometry(0.05, 0.1, 0.02),
    material,
  });
  const boxQ = boxGroup.children[1]!.quaternion;
  near(boxQ.x, 0, 1e-6);
  near(boxQ.z, 0, 1e-6);
  const boxDir = new THREE.Vector3(0, 0, 1).applyQuaternion(boxQ);
  const expectedYaw = Math.PI / 2 + Math.PI / 6;
  near(boxDir.x, Math.sin(expectedYaw), 1e-5);
  near(boxDir.z, Math.cos(expectedYaw), 1e-5);
});

test('rotor assembly: coaxial sync, real Y/Z/X axes, side signs, parent pivot and legacy compatibility', () => {
  const root = new THREE.Group();
  const material = new THREE.MeshStandardMaterial();
  const makeMesh = (name: string, geom: THREE.BufferGeometry, rotDeg: [number, number, number], pos: [number, number, number]) => {
    const mesh = new THREE.Mesh(geom, material);
    mesh.name = name;
    mesh.rotation.set(THREE.MathUtils.degToRad(rotDeg[0]), THREE.MathUtils.degToRad(rotDeg[1]), THREE.MathUtils.degToRad(rotDeg[2]));
    mesh.position.set(pos[0], pos[1], pos[2]);
    return mesh;
  };

  const wheelGroup = new THREE.Group();
  wheelGroup.name = 'Group__轮组';
  const wheelSpecs: Array<{ label: string; x: number; z: number; rot: [number, number, number] }> = [
    { label: '左后', x: -0.32, z: -0.2, rot: [0, 0, 90] },
    { label: '左前', x: -0.32, z: 0.17, rot: [0, 0, 90] },
    { label: '右后', x: 0.32, z: -0.2, rot: [0, 0, -90] },
    { label: '右前', x: 0.32, z: 0.17, rot: [0, 0, -90] },
  ];
  for (const w of wheelSpecs) {
    const tire = makeMesh(`${w.label}轮胎__role_rotor`, new THREE.CylinderGeometry(0.15, 0.15, 0.083, 16), w.rot, [w.x, 0.15, w.z]);
    const cover = makeMesh(`${w.label}轮盖__role_rotor`, new THREE.CylinderGeometry(0.1, 0.1, 0.065, 16), w.rot, [w.x, 0.15, w.z]);
    const hub = makeMesh(`${w.label}轮毂__role_rotor`, new THREE.CylinderGeometry(0.035, 0.035, 0.01, 16), w.rot, [w.x + (w.x < 0 ? -0.035 : 0.035), 0.15, w.z]);
    wheelGroup.add(tire, cover, hub);
  }
  root.add(wheelGroup);

  const coneGeo = new THREE.ConeGeometry(0.007, 0.1, 8);
  let leftArray: THREE.Group | null = null;
  for (const side of [{ label: '左', x: -0.225 }, { label: '右', x: 0.225 }]) {
    const g = new THREE.Group();
    g.name = `Group__${side.label}侧边刷`;
    const disc = makeMesh(`${side.label}内旋刷盘__role_rotor`, new THREE.CylinderGeometry(0.05, 0.05, 0.03, 16), [90, 0, 0], [side.x, 0.135, 0.44]);
    const cover = makeMesh(`${side.label}边刷轴盖__role_rotor`, new THREE.CylinderGeometry(0.03, 0.03, 0.01, 16), [90, 0, 0], [side.x, 0.135, 0.458]);
    const array = buildPolarArrayGroup({
      name: `${side.label}边刷毛__role_rotor`,
      childNamePrefix: `${side.label}边刷毛`,
      position: [side.x, 0.135, 0.44],
      rotationDeg: [90, 0, 0],
      shape: 'cone',
      count: 12,
      radius: 0.075,
      tiltDeg: 90,
      geometry: coneGeo,
      material,
    });
    if (side.label === '左') leftArray = array;
    g.add(disc, cover, array);
    root.add(g);
  }

  const rollerGroup = new THREE.Group();
  rollerGroup.name = 'Group__滚刷';
  rollerGroup.add(
    makeMesh('横向滚刷__role_rotor', new THREE.CylinderGeometry(0.06, 0.06, 0.3, 16), [0, 0, 90], [0, 0.32, 0]),
    makeMesh('滚刷端盖__role_rotor', new THREE.CylinderGeometry(0.04, 0.04, 0.02, 16), [0, 0, 90], [0.16, 0.32, 0]),
  );
  root.add(rollerGroup);

  const controls = setupRotorControls(root, root);
  assert.equal(controls.length, 20);
  assert.equal(collectRotorNodes(root).length, 20, 'parent-covered children are not collected twice');
  assert.ok(!controls.some((c) => /边刷毛_\d+/.test(c.target.name)), 'array children never become independent rotors');
  const byName = (name: string) => {
    const c = controls.find((x) => x.target.name === name);
    assert.ok(c, 'missing control ' + name);
    return c!;
  };

  // 轮胎/轮盖/轮毂同轴同速、左右前后按同一直线分组且不同轴心不同组
  const lt = byName('左后轮胎__role_rotor');
  const lc = byName('左后轮盖__role_rotor');
  const lh = byName('左后轮毂__role_rotor');
  assert.equal(lt.kind, 'wheel');
  assert.equal(lt.assembly, lc.assembly);
  assert.equal(lt.assembly, lh.assembly);
  near(lt.radius, 0.15, 0.01);
  near(lc.radius, lt.radius, 1e-6);
  near(lh.radius, lt.radius, 1e-6);
  const rf = byName('右前轮胎__role_rotor');
  assert.notEqual(lt.assembly, rf.assembly);
  assert.notEqual(byName('左前轮胎__role_rotor').assembly, lt.assembly);
  assert.equal(lt.sideSign, 1);
  assert.equal(rf.sideSign, 1);

  // 刷盘/轴盖/毛束阵列刚性同步；左右向符号由局部 X 与名称决定
  const ld = byName('左内旋刷盘__role_rotor');
  const lcv = byName('左边刷轴盖__role_rotor');
  const la = byName('左边刷毛__role_rotor');
  assert.equal(ld.kind, 'brush');
  assert.equal(ld.assembly, lcv.assembly);
  assert.equal(ld.assembly, la.assembly);
  assert.ok(la.isGroup, 'parent array rotates as a group pivot');
  assert.ok(la.radius > 0.1);
  near(lcv.radius, la.radius, 1e-6);
  near(ld.radius, la.radius, 1e-6);
  const rd = byName('右内旋刷盘__role_rotor');
  const ra = byName('右边刷毛__role_rotor');
  assert.equal(rd.assembly, ra.assembly);
  assert.notEqual(rd.assembly, ld.assembly);
  assert.equal(ld.sideSign, 1);
  assert.equal(rd.sideSign, -1);

  // 横向滚刷轴 X：仍是 brush，不自作左右反向也不当车轮
  const roller = byName('横向滚刷__role_rotor');
  const rollerCap = byName('滚刷端盖__role_rotor');
  assert.equal(roller.kind, 'brush');
  assert.equal(roller.sideSign, 1);
  assert.equal(roller.assembly, rollerCap.assembly);
  near(roller.radius, rollerCap.radius, 1e-6);

  // 旧 GLB 兼容：单 mesh 仍按几何中心为旋转中心
  const legacyRoot = new THREE.Group();
  const legacyGeom = new THREE.CylinderGeometry(0.04, 0.04, 0.02, 12);
  legacyGeom.translate(0.02, 0, 0.03);
  const legacy = new THREE.Mesh(legacyGeom, material);
  legacy.name = '旧端刷__role_rotor';
  legacy.position.set(0.1, 0.2, 0.3);
  legacyRoot.add(legacy);
  const legacyControls = setupRotorControls(legacyRoot, legacyRoot);
  assert.equal(legacyControls.length, 1);
  const legacyCenter = new THREE.Box3().setFromObject(legacy).getCenter(new THREE.Vector3());
  near(legacyCenter.x, 0.1 + 0.02, 1e-4);
  near(legacyCenter.z, 0.3 + 0.03, 1e-4);

  // 施加速度角度：同总成所有零件世界旋转增量完全相同，轴/方向符合真实轴
  const before = new Map<THREE.Object3D, THREE.Quaternion>();
  for (const c of controls) {
    c.target.updateWorldMatrix(true, false);
    before.set(c.target, c.target.getWorldQuaternion(new THREE.Quaternion()));
  }
  const arrChildrenBefore = leftArray!.children.map((child) => {
    child.updateWorldMatrix(true, false);
    return {
      localQuat: child.quaternion.clone(),
      worldPos: child.getWorldPosition(new THREE.Vector3()),
    };
  });
  const pivotCenter = leftArray!.getWorldPosition(new THREE.Vector3());
  const tmpQ = new THREE.Quaternion();
  const pathDistance = 0.6;
  applyRotorAssemblyAngles(controls, (c) => computeRotorAngle({
    kind: c.kind,
    sideSign: c.sideSign,
    radius: c.radius,
    pathDistance,
    time: 0,
  }), tmpQ);

  const worldDelta = (c: (typeof controls)[number]) => {
    c.target.updateWorldMatrix(true, false);
    const after = c.target.getWorldQuaternion(new THREE.Quaternion());
    return after.multiply(before.get(c.target)!.clone().invert());
  };
  const signedAngleOn = (delta: THREE.Quaternion, axis: [number, number, number]) => {
    const norm = Math.hypot(delta.x, delta.y, delta.z);
    if (norm < 1e-9) return 0;
    const dotAxis = (delta.x * axis[0] + delta.y * axis[1] + delta.z * axis[2]) / norm;
    const mag = 2 * Math.atan2(norm, Math.abs(delta.w));
    const signed = delta.w >= 0 ? mag : -mag;
    return dotAxis >= 0 ? signed : -signed;
  };
  const expectAngle = (c: (typeof controls)[number]) => computeRotorAngle({
    kind: c.kind, sideSign: c.sideSign, radius: c.radius, pathDistance, time: 0,
  });
  const axisFor = (c: (typeof controls)[number]): [number, number, number] => {
    const w = c.localAxis.clone().applyQuaternion(before.get(c.target)!).normalize();
    return [w.x, w.y, w.z];
  };
  for (const c of controls) {
    const delta = worldDelta(c);
    const got = signedAngleOn(delta, axisFor(c));
    assert.ok(Math.abs(angDiff(got, expectAngle(c))) < 1e-3, `${c.target.name} angle ${got} expected ${expectAngle(c)}`);
  }
  // 左/右刷盘与毛束同速反向（绕真实 +Z），滚刷按 X 轴同向
  const leftBrushAngle = signedAngleOn(worldDelta(ld), axisFor(ld));
  const rightBrushAngle = signedAngleOn(worldDelta(rd), axisFor(rd));
  near(leftBrushAngle, -rightBrushAngle, 1e-3);
  assert.ok(leftBrushAngle > 0 && rightBrushAngle < 0);
  near(signedAngleOn(worldDelta(la), axisFor(la)), leftBrushAngle, 1e-3);
  near(signedAngleOn(worldDelta(lcv), axisFor(lcv)), leftBrushAngle, 1e-3);
  assert.ok(Math.abs(angDiff(signedAngleOn(worldDelta(roller), axisFor(roller)), expectAngle(roller))) < 1e-3);
  assert.ok(Math.abs(angDiff(signedAngleOn(worldDelta(rollerCap), axisFor(rollerCap)), expectAngle(rollerCap))) < 1e-3);
  // 轮胎/轮盖/轮毂世界旋转增量同轴同速（X 轴）
  const wheelAngle = signedAngleOn(worldDelta(lt), axisFor(lt));
  near(signedAngleOn(worldDelta(lc), axisFor(lc)), wheelAngle, 1e-3);
  near(signedAngleOn(worldDelta(lh), axisFor(lh)), wheelAngle, 1e-3);
  assert.ok(Math.abs(angDiff(wheelAngle, pathDistance / lt.radius)) < 1e-3);

  // 父组阵列绕共同枢轴旋转（子件局部姿态不变，世界位置绕枢轴整体转）
  leftArray!.updateMatrixWorld(true);
  leftArray!.children.forEach((child, i) => {
    const b = arrChildrenBefore[i]!;
    near(child.quaternion.x, b.localQuat.x, 1e-6);
    near(child.quaternion.y, b.localQuat.y, 1e-6);
    near(child.quaternion.z, b.localQuat.z, 1e-6);
    near(child.quaternion.w, b.localQuat.w, 1e-6);
    const afterPos = child.getWorldPosition(new THREE.Vector3());
    const axisVec = new THREE.Vector3(...axisFor(ld));
    const expected = b.worldPos.clone().sub(pivotCenter).applyAxisAngle(axisVec, leftBrushAngle).add(pivotCenter);
    assert.ok(afterPos.distanceTo(expected) < 1e-4, 'child orbits common pivot');
  });
});
