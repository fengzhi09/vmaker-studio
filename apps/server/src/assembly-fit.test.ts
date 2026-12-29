import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const webNodeModules = fileURLToPath(new URL('../../web/node_modules', import.meta.url));

type FitFn = (root: unknown) => {
  applied: boolean;
  alreadyFitted: boolean;
  prop: boolean;
  shell?: string;
  moves: Array<{ group: string; kind: string; translation: [number, number, number]; rotationDeg: number; layerShifts: number }>;
};

async function loadAssemblyFit(): Promise<{ THREE: any; fitPropAssembly: FitFn }> {
  const res = await build({
    stdin: {
      contents: `export * as THREE from 'three'; export { fitPropAssembly } from './engines/threejs/assembly-fit.ts';`,
      resolveDir: repoRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    write: false,
    nodePaths: [webNodeModules],
  });
  const module = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', res.outputFiles[0]!.text)(module, module.exports);
  return module.exports as { THREE: any; fitPropAssembly: FitFn };
}

const { THREE, fitPropAssembly } = await loadAssemblyFit();

function auditMesh(name: string, shape = 'rounded_box'): any {
  const mesh = new THREE.Mesh();
  mesh.name = name;
  mesh.userData = { masterAudit: { schema: 'vmaker.masterAudit.part.v1', shape } };
  return mesh;
}

function boxMesh(name: string, size: [number, number, number], color = '#ffffff'): any {
  const mesh = auditMesh(name);
  mesh.geometry = new THREE.BoxGeometry(size[0], size[1], size[2]);
  mesh.material = new THREE.MeshStandardMaterial({ color, roughness: 0.4 });
  return mesh;
}

function makeShell(): any {
  const shell = boxMesh('主体外壳', [1, 0.6, 0.8], '#efe7d6');
  shell.geometry.translate(0, 0.3, 0);
  shell.userData.masterAudit.shape = 'extrude';
  return shell;
}

function snapshot(root: any): Map<string, number[]> {
  const out = new Map<string, number[]>();
  root.updateMatrixWorld(true);
  root.traverse((o: any) => {
    if (!o.isMesh) return;
    const p = new THREE.Vector3().setFromMatrixPosition(o.matrixWorld);
    out.set(o.name, p.toArray().map((v: number) => +v.toFixed(5)));
  });
  return out;
}

test('embedded front panel group aligns to shell, preserves layers, and is idempotent', () => {
  const root = new THREE.Group();
  const shell = makeShell();
  const body = new THREE.Group();
  body.name = 'Group__机身主体';
  body.add(shell);
  root.add(body);

  const panel = new THREE.Group();
  panel.name = 'Group__前脸交互';
  panel.position.set(0, 0, 0);

  const backing = boxMesh('玻璃背板', [0.4, 0.12, 0.01], '#050607');
  backing.position.set(0, 0.33, 0.35);
  backing.rotation.x = -22 * Math.PI / 180;
  const glass = boxMesh('前脸玻璃', [0.42, 0.13, 0.01], '#0a0d0e');
  glass.position.set(0, 0.33, 0.357);
  glass.rotation.x = -22 * Math.PI / 180;
  glass.material = new THREE.MeshPhysicalMaterial({ color: '#0a0d0e', transmission: 0.94, roughness: 0.05 });
  const light = boxMesh('左发光眼__role_light', [0.05, 0.05, 0.01], '#8ff5c8');
  light.position.set(-0.1, 0.335, 0.367);
  light.rotation.x = -22 * Math.PI / 180;
  light.material = new THREE.MeshStandardMaterial({ color: '#8ff5c8', emissive: '#8ff5c8', emissiveIntensity: 6 });
  panel.add(backing, glass, light);
  root.add(panel);

  const decor = boxMesh('外部装饰件', [0.05, 0.05, 0.05], '#123456');
  decor.userData.masterAudit = undefined;
  decor.position.set(0.7, 0.3, 0.1);
  root.add(decor);

  const shellBefore = snapshot(root).get('主体外壳');
  const decorBefore = snapshot(root).get('外部装饰件');
  const panelBefore = new THREE.Box3().setFromObject(panel);
  const relBefore = snapshot(root);
  const relGlassBacking = new THREE.Vector3().fromArray(relBefore.get('前脸玻璃')!).sub(new THREE.Vector3().fromArray(relBefore.get('玻璃背板')!));
  const relLightGlass = new THREE.Vector3().fromArray(relBefore.get('左发光眼__role_light')!).sub(new THREE.Vector3().fromArray(relBefore.get('前脸玻璃')!));

  const result = fitPropAssembly(root);
  assert.ok(result.prop, '应识别为硬表面道具');
  assert.ok(result.applied, '应执行装配拟合');
  const panelMove = result.moves.find((m) => m.kind === 'front-panel');
  assert.ok(panelMove, '应记录前脸组拟合');
  assert.ok(panelMove!.translation[2] > 0.01, '前脸组应沿正面外移');
  assert.ok(Math.abs(panelMove!.rotationDeg) > 1, '倾斜前脸应对齐外壳法向');

  const shellAfter = snapshot(root).get('主体外壳');
  const decorAfter = snapshot(root).get('外部装饰件');
  assert.deepEqual(shellAfter, shellBefore, '主外壳不得被移动');
  assert.deepEqual(decorAfter, decorBefore, '无关网格不得被移动');

  const panelBox = new THREE.Box3().setFromObject(panel);
  const shellBox = new THREE.Box3().setFromObject(shell);
  assert.ok(panelBox.max.z > shellBox.max.z + 0.01, '前脸组应位于外壳前方可见');
  assert.ok(panelBox.min.z > panelBefore.min.z, '整组只向前不后移');

  const after = snapshot(root);
  const rot = new THREE.Quaternion().setFromRotationMatrix(panel.matrixWorld);
  const relGlassBackingAfter = new THREE.Vector3().fromArray(after.get('前脸玻璃')!).sub(new THREE.Vector3().fromArray(after.get('玻璃背板')!));
  const relLightGlassAfter = new THREE.Vector3().fromArray(after.get('左发光眼__role_light')!).sub(new THREE.Vector3().fromArray(after.get('前脸玻璃')!));
  assert.ok(Math.abs(relGlassBackingAfter.length() - relGlassBacking.length()) < 1e-4, '整组保持内部相对距离');
  assert.ok(Math.abs(relLightGlassAfter.length() - relLightGlass.length()) < 1e-4, '灯与其他层保持装配距离');
  assert.ok(rot.length() > 0.5);

  // 重复调用幂等：状态完全不变
  const snapBefore2 = snapshot(root);
  const result2 = fitPropAssembly(root);
  assert.equal(result2.alreadyFitted, true);
  assert.equal(result2.applied, false);
  assert.deepEqual(snapshot(root), snapBefore2, '重复调用不得再次移动');
});

test('layer depth order is corrected: backing < glass < frame < light with no coplanar/buried faces', () => {
  const root = new THREE.Group();
  const shell = makeShell();
  root.add(shell);
  const panel = new THREE.Group();
  panel.name = 'Group__前脸面板';
  const z = 0.36;
  const backing = boxMesh('玻璃背板', [0.4, 0.12, 0.01], '#050607');
  backing.position.set(0, 0.33, z);
  const glass = boxMesh('前脸玻璃', [0.4, 0.12, 0.01], '#0a0d0e');
  glass.position.set(0, 0.33, z);
  glass.material = new THREE.MeshPhysicalMaterial({ color: '#0a0d0e', transmission: 0.94 });
  const frame = boxMesh('左眼框', [0.06, 0.06, 0.01], '#06100d');
  frame.position.set(-0.1, 0.335, z);
  const light = boxMesh('左发光眼__role_light', [0.04, 0.04, 0.01], '#8ff5c8');
  light.position.set(-0.1, 0.335, z);
  light.material = new THREE.MeshStandardMaterial({ color: '#8ff5c8', emissive: '#8ff5c8', emissiveIntensity: 6 });
  panel.add(backing, glass, frame, light);
  root.add(panel);

  const result = fitPropAssembly(root);
  const move = result.moves.find((m) => m.kind === 'front-panel');
  assert.ok(move, '应执行前脸拟合');
  assert.equal(move!.layerShifts, 3, '玻璃、眼框、灯三层应依次前移避免共面/埋藏');

  root.updateMatrixWorld(true);
  const normal = new THREE.Vector3(0, 0, 1);
  const frontZ = (mesh: any) => {
    const bb = new THREE.Box3().setFromObject(mesh);
    return bb.max.dot(normal);
  };
  const zb = frontZ(backing);
  const zg = frontZ(glass);
  const zf = frontZ(frame);
  const zl = frontZ(light);
  assert.ok(zg > zb + 0.0003, '玻璃前表面必须在背板前方');
  assert.ok(zf > zg + 0.0003, '眼框必须在玻璃前方');
  assert.ok(zl > zf + 0.0003, '发光眼必须在眼框前方可见');
});

test('front-mounted rotor assembly moves clear of shell; grounded wheels and unrelated meshes stay', () => {
  const root = new THREE.Group();
  const shell = makeShell();
  root.add(shell);

  const brush = new THREE.Group();
  brush.name = 'Group__左侧边刷';
  const bracket = boxMesh('左边刷支架', [0.05, 0.05, 0.05], '#15191b');
  bracket.position.set(-0.25, 0.14, 0.36);
  const rotor = auditMesh('左内旋刷盘__role_rotor', 'cylinder');
  rotor.geometry = new THREE.CylinderGeometry(0.04, 0.04, 0.016, 24);
  rotor.rotation.x = Math.PI / 2;
  rotor.position.set(-0.25, 0.14, 0.385);
  rotor.material = new THREE.MeshStandardMaterial({ color: '#1c1e20' });
  brush.add(bracket, rotor);
  root.add(brush);

  const wheels = new THREE.Group();
  wheels.name = 'Group__轮组';
  const tire = auditMesh('左后轮胎__role_rotor', 'lathe');
  tire.geometry = new THREE.CylinderGeometry(0.05, 0.05, 0.04, 24);
  tire.rotation.z = Math.PI / 2;
  tire.position.set(-0.35, 0.05, 0);
  tire.material = new THREE.MeshStandardMaterial({ color: '#1b1d1f' });
  wheels.add(tire);
  root.add(wheels);

  const before = snapshot(root);
  const result = fitPropAssembly(root);
  const rotorMove = result.moves.find((m) => m.kind === 'rotor-mount' && m.group.includes('左侧边刷'));
  assert.ok(rotorMove, '前向边刷组应整体外移');
  assert.ok(rotorMove!.translation[2] > 0.03, '边刷组应向前脱离外壳');
  const after = snapshot(root);
  assert.deepEqual(after.get('左后轮胎__role_rotor'), before.get('左后轮胎__role_rotor'), '接地轮不得被推移');
  assert.ok(after.get('左边刷支架')![2] > before.get('左边刷支架')![2]! + 0.02, '支架随整组外移');
  const brushBox = new THREE.Box3().setFromObject(brush);
  const shellBox = new THREE.Box3().setFromObject(shell);
  assert.ok(brushBox.min.z >= shellBox.max.z, '支架与刷盘不再插入外壳');
});

test('non-declarative meshes and plain groups are untouched', () => {
  const root = new THREE.Group();
  const shell = new THREE.Mesh(new THREE.BoxGeometry(1, 0.6, 0.8), new THREE.MeshStandardMaterial());
  shell.name = '外壳';
  shell.position.set(0, 0.3, 0);
  root.add(shell);
  const panel = new THREE.Group();
  panel.name = 'Group__前脸';
  const glass = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.12, 0.01), new THREE.MeshStandardMaterial());
  glass.name = '前脸玻璃';
  glass.position.set(0, 0.33, 0.35);
  panel.add(glass);
  root.add(panel);
  const before = snapshot(root);
  const res = fitPropAssembly(root);
  assert.equal(res.prop, false, '无 masterAudit 声明式硬表面部件时不处理');
  assert.equal(res.applied, false);
  assert.deepEqual(snapshot(root), before);
});

test('front/rear baffle-named rotor groups keep true axis and polar pivot group is detected', () => {
  const root = new THREE.Group();
  const shell = makeShell();
  root.add(shell);

  const makeBaffleRotor = (name: string, x: number, z: number, childPrefix: string) => {
    const group = new THREE.Group();
    group.name = name;
    const bracket = boxMesh('刷支架', [0.05, 0.05, 0.05], '#15191b');
    bracket.position.set(x, 0.25, z);
    group.add(bracket);
    const arr = new THREE.Group();
    arr.name = childPrefix + '__role_rotor';
    arr.position.set(x, 0.25, z + (z > 0 ? 0.03 : -0.03));
    arr.rotation.x = Math.PI / 2;
    for (let k = 0; k < 4; k++) {
      const ang = (k / 4) * Math.PI * 2;
      const cone = auditMesh(childPrefix + '_' + (k + 1), 'cone');
      cone.geometry = new THREE.ConeGeometry(0.007, 0.05, 8);
      cone.material = new THREE.MeshStandardMaterial({ color: '#1c1e20' });
      cone.position.set(Math.sin(ang) * 0.05, 0, Math.cos(ang) * 0.05);
      arr.add(cone);
    }
    group.add(arr);
    return { group, arr };
  };

  const front = makeBaffleRotor('Group__前脸挡板总成', -0.25, 0.36, '左挡板刷毛');
  const rear = makeBaffleRotor('Group__后挡板总成', 0.25, -0.36, '右挡板刷毛');
  root.add(front.group, rear.group);
  root.updateMatrixWorld(true);

  const axisBeforeFront = new THREE.Vector3(0, 1, 0).transformDirection(front.arr.matrixWorld).normalize();
  const axisBeforeRear = new THREE.Vector3(0, 1, 0).transformDirection(rear.arr.matrixWorld).normalize();
  assert.ok(Math.abs(axisBeforeFront.z) > 0.99, 'front array pivot axis is world Z');

  const result = fitPropAssembly(root);
  assert.ok(result.applied, '应检测到父组标记的极轴阵列转子');
  const frontMove = result.moves.find((m) => m.kind === 'rotor-mount' && m.group.includes('前脸挡板总成'));
  const rearMove = result.moves.find((m) => m.kind === 'rotor-mount' && m.group.includes('后挡板总成'));
  assert.ok(frontMove, '前挡板内转子组应沿真实轴外移');
  assert.ok(rearMove, '后挡板内转子组应沿真实轴外移');
  assert.equal(frontMove!.rotationDeg, 0, '不得按面板旋转改变转子轴');
  assert.equal(rearMove!.rotationDeg, 0);
  assert.ok(frontMove!.translation[2] > 0.02, '前组沿 +Z 外移');
  assert.ok(rearMove!.translation[2] < -0.02, '后组沿 -Z 外移');
  assert.ok(Math.abs(frontMove!.translation[0]) < 1e-6 && Math.abs(frontMove!.translation[1]) < 1e-6);
  assert.ok(!result.moves.some((m) => m.kind === 'front-panel'), '含转子挡板组不得进入面板旋转拟合');

  root.updateMatrixWorld(true);
  const axisAfterFront = new THREE.Vector3(0, 1, 0).transformDirection(front.arr.matrixWorld).normalize();
  const axisAfterRear = new THREE.Vector3(0, 1, 0).transformDirection(rear.arr.matrixWorld).normalize();
  assert.ok(axisAfterFront.distanceTo(axisBeforeFront) < 1e-6, '前挡板装配不得改变真实旋转轴');
  assert.ok(axisAfterRear.distanceTo(axisBeforeRear) < 1e-6, '后挡板装配不得改变真实旋转轴');
});

test('grounded horizontal brush still clears shell along Z; grounded vertical-axis disc is not lifted', () => {
  const root = new THREE.Group();
  const shell = makeShell();
  root.add(shell);

  const zBrush = new THREE.Group();
  zBrush.name = 'Group__前扫地刷';
  const bracket = boxMesh('扫地刷支架', [0.05, 0.05, 0.05], '#15191b');
  bracket.position.set(-0.25, 0.03, 0.36);
  const disc = auditMesh('前扫地刷盘__role_rotor', 'cylinder');
  disc.geometry = new THREE.CylinderGeometry(0.04, 0.04, 0.016, 24);
  disc.rotation.x = Math.PI / 2;
  disc.position.set(-0.25, 0.045, 0.385);
  disc.material = new THREE.MeshStandardMaterial({ color: '#1c1e20' });
  zBrush.add(bracket, disc);
  root.add(zBrush);

  const yBrush = new THREE.Group();
  yBrush.name = 'Group__水平圆盘刷';
  const pad = auditMesh('水平圆盘刷__role_rotor', 'cylinder');
  pad.geometry = new THREE.CylinderGeometry(0.05, 0.05, 0.02, 24);
  pad.position.set(0.25, 0.01, 0.385);
  pad.material = new THREE.MeshStandardMaterial({ color: '#1c1e20' });
  yBrush.add(pad);
  root.add(yBrush);

  const before = snapshot(root);
  const result = fitPropAssembly(root);
  const zMove = result.moves.find((m) => m.kind === 'rotor-mount' && m.group.includes('前扫地刷'));
  assert.ok(zMove, '贴地水平轴刷盘仍应沿真实轴外移脱离外壳');
  assert.ok(zMove!.translation[2] > 0.02);
  const after = snapshot(root);
  assert.deepEqual(after.get('水平圆盘刷__role_rotor'), before.get('水平圆盘刷__role_rotor'), '贴地竖直轴刷盘不得抬升/移动');
});
