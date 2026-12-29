import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { applyStageDetail, type StageDetailDirection } from './stage-detail.js';

const AUDIT = { schema: 'vmaker.masterAudit.scene.v1', geometryVerdict: 'not_met', designVerdict: 'unverified' };

function mat(hex: string, roughness = 0.5, metalness = 0.1): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color: hex, roughness, metalness });
}

function boxMesh(name: string, size: [number, number, number], pos: [number, number, number], material: THREE.Material, parent?: THREE.Object3D): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(size[0], size[1], size[2]), material);
  m.name = name;
  m.position.set(pos[0], pos[1], pos[2]);
  parent?.add(m);
  return m;
}

function makeRoot(): THREE.Group {
  const root = new THREE.Group();
  root.name = 'SceneRoot';
  root.userData.masterAudit = AUDIT;
  return root;
}

function makeTree(root: THREE.Object3D, prefix: string, x: number, z: number): { group: THREE.Group; trunk: THREE.Mesh; canopy: THREE.Mesh } {
  const group = new THREE.Group();
  group.name = 'Group__' + prefix;
  group.position.set(x, 0, z);
  root.add(group);
  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.12, 0.2, 4.2, 14),
    new THREE.MeshStandardMaterial({ color: '#6b4a2f', roughness: 0.7, metalness: 0 }),
  );
  trunk.name = prefix + '主干';
  trunk.position.set(0.3, 2.1, 0);
  group.add(trunk);
  const canopyGeo = new THREE.SphereGeometry(1.6, 96, 64);
  canopyGeo.scale(1.12, 0.9, 1.06);
  const canopy = new THREE.Mesh(
    canopyGeo,
    new THREE.MeshStandardMaterial({ color: '#e2a533', roughness: 0.52, metalness: 0.12 }),
  );
  canopy.name = prefix + '树冠';
  canopy.position.set(0.5, 5.3, 0.2);
  group.add(canopy);
  return { group, trunk, canopy };
}

function worldPositions(mesh: THREE.Mesh): THREE.Vector3[] {
  mesh.updateMatrixWorld(true);
  const g = mesh.geometry.clone().applyMatrix4(mesh.matrixWorld);
  const pos = g.getAttribute('position');
  const out: THREE.Vector3[] = [];
  for (let i = 0; i < pos.count; i++) out.push(new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i)));
  g.dispose();
  return out;
}

function triCount(mesh: THREE.Mesh): number {
  const idx = mesh.geometry.getIndex();
  if (idx) return idx.count / 3;
  return (mesh.geometry.getAttribute('position')?.count ?? 0) / 3;
}

test('gate: scene without masterAudit is untouched', () => {
  const root = new THREE.Group();
  const { canopy } = makeTree(root, '无审计', 0, 0);
  const geomRef = canopy.geometry;
  const matRef = canopy.material;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#f6d9a8');
  const summary = applyStageDetail(root, { scene, mood: 'bright_day', direction: { lighting: { mood: 'bright_day', bgColor: '#f6d9a8', keyColor: '#ffd9a0', rimIntensity: 12 } } });
  assert.equal(summary.applied, false);
  assert.equal(summary.reason, 'no-masterAudit');
  assert.equal(canopy.geometry, geomRef);
  assert.equal(canopy.material, matRef);
  assert.ok(scene.background instanceof THREE.Color);
});

test('canopy: replaces hard sphere with matte 3D leaves + twigs, preserves id/parent/silhouette/colour', () => {
  const root = makeRoot();
  const { group, trunk, canopy } = makeTree(root, '左前', -4, 3);
  root.updateMatrixWorld(true);
  const origBox = new THREE.Box3().setFromObject(canopy);
  const origSize = origBox.getSize(new THREE.Vector3());
  const origColor = (canopy.material as THREE.MeshStandardMaterial).color.getHex();
  const origTris = triCount(canopy);
  const summary = applyStageDetail(root, {});
  assert.equal(summary.canopiesUpgraded, 1);
  assert.ok(summary.leaves >= 1200);
  assert.ok(summary.twigs > 0);
  assert.equal(canopy.name, '左前树冠');
  assert.equal(canopy.parent, group);
  assert.equal(trunk.parent, group);
  assert.equal(root.children.length, 1);
  assert.equal(group.children.length, 2);

  const mats = Array.isArray(canopy.material) ? canopy.material : [canopy.material];
  assert.equal(mats.length, 2, 'leaf + bark groups');
  const leaf = mats[0] as THREE.MeshStandardMaterial;
  assert.equal(leaf.color.getHex(), origColor, 'base colour palette preserved');
  assert.ok(leaf.roughness >= 0.86, 'matte leaves');
  assert.equal(leaf.metalness, 0);
  assert.equal(leaf.vertexColors, true);
  assert.equal(leaf.side, THREE.DoubleSide);
  assert.ok(canopy.geometry.getAttribute('color'), 'per-leaf tint variation');
  assert.equal(canopy.geometry.groups.length, 2, 'leaves + twigs groups');
  assert.ok(canopy.geometry.groups[1]!.count > 100, 'twig geometry present');

  // Triangle budget stays near original master (no cost explosion)
  const trisAfter = canopy.geometry.getAttribute('position').count / 3;
  assert.ok(trisAfter <= origTris * 1.05, `tris ${trisAfter} vs orig ${origTris}`);
  assert.ok(trisAfter >= 1200 * 4, 'real leaf triangles, not a sphere');

  // Silhouette preserved within tolerance
  const newBox = new THREE.Box3().setFromObject(canopy);
  const newSize = newBox.getSize(new THREE.Vector3());
  const newCenter = newBox.getCenter(new THREE.Vector3());
  const oldCenter = origBox.getCenter(new THREE.Vector3());
  assert.ok(newCenter.distanceTo(oldCenter) < 0.25);
  for (const axis of ['x', 'y', 'z'] as const) {
    assert.ok(newSize[axis] >= origSize[axis] * 0.82, axis + ' did not collapse');
    assert.ok(newSize[axis] <= origSize[axis] * 1.16, axis + ' did not balloon');
  }

  // 3D irregular leaf cluster, not a smooth rounded shell
  const pts = worldPositions(canopy);
  const radius = [origSize.x, origSize.y, origSize.z];
  let inner = 0;
  let outer = 0;
  const center = oldCenter;
  for (let i = 0; i < pts.length; i += 9) {
    const p = pts[i]!;
    const d = Math.hypot((p.x - center.x) / (radius[0] * 0.5), (p.y - center.y) / (radius[1] * 0.5), (p.z - center.z) / (radius[2] * 0.5));
    if (d < 0.72) inner++;
    if (d > 0.86) outer++;
  }
  assert.ok(inner > 0 && outer > 0, 'layered foliage depth');
  // vertex colours vary between leaves (not a single glowing colour)
  const col = canopy.geometry.getAttribute('color');
  let minC = Infinity;
  let maxC = -Infinity;
  for (let i = 0; i < col.count; i++) {
    const v = col.getX(i);
    if (v < minC) minC = v;
    if (v > maxC) maxC = v;
  }
  assert.ok(maxC - minC > 0.12, 'leaf colour variation present');

  // second call is a no-op
  const geomRef = canopy.geometry;
  const second = applyStageDetail(root, {});
  assert.equal(second.canopiesUpgraded, 0);
  assert.equal(canopy.geometry, geomRef);
});

test('canopy: deterministic for identical scene content', () => {
  const build = () => {
    const root = makeRoot();
    const { canopy } = makeTree(root, '同种', 2, -3);
    applyStageDetail(root, {});
    const arr = canopy.geometry.getAttribute('position').array as Float32Array;
    return Array.from(arr);
  };
  const a = build();
  const b = build();
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i += 97) assert.ok(Math.abs(a[i]! - b[i]!) < 1e-9, 'deterministic seed');
});

test('canopy: rounded blob without stem evidence is not touched', () => {
  const root = makeRoot();
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(1.2, 40, 24),
    new THREE.MeshStandardMaterial({ color: '#88aa44', roughness: 0.6, metalness: 0.05 }),
  );
  sphere.name = '孤立球';
  root.add(sphere);
  const ref = sphere.geometry;
  const summary = applyStageDetail(root, {});
  assert.equal(summary.canopiesUpgraded, 0);
  assert.equal(sphere.geometry, ref);
});

test('building: hidden/back-only window kit rebuilt as multi-floor facade on all sides + relief', () => {
  const root = makeRoot();
  const group = new THREE.Group();
  group.name = 'Group__左楼';
  root.add(group);
  const bodyPos: [number, number, number] = [-9, 6, -30];
  const body = boxMesh('左楼楼体', [10, 12, 8], bodyPos, mat('#eadfc8', 0.52, 0.12), group);
  const frame = boxMesh('左楼窗框', [6.4, 8.4, 0.12], [-9, 6.6, -30], mat('#ffffff', 0.08, 0.06), group);
  const glass = boxMesh('左楼蓝玻璃', [5.9, 7.9, 0.08], [-9, 6.6, -30], mat('#5f8fd8', 0.08, 0.06), group);
  const mullV = boxMesh('左楼竖窗棂', [0.14, 7.9, 0.1], [-9, 6.6, -30], mat('#ffffff', 0.08, 0.06), group);
  const mullH = boxMesh('左楼横窗棂', [5.9, 0.14, 0.1], [-9, 6.6, -30], mat('#ffffff', 0.08, 0.06), group);
  const slab = boxMesh('左楼阳台板', [7, 0.18, 1.6], [-9, 3.2, -30], mat('#eee4d2', 0.52, 0.12), group);
  const rail = boxMesh('左楼玻璃栏板', [7, 0.9, 0.06], [-9, 3.75, -30], mat('#7fb0e8', 0.05, 0.02), group);
  const childrenBefore = group.children.length;
  const bodyTrisBefore = triCount(body);

  const summary = applyStageDetail(root, {});
  assert.equal(summary.buildingsDetailed, 1);
  assert.ok(summary.facadePieces > 100);
  assert.equal(group.children.length, childrenBefore, 'no extra pickable mesh');
  assert.equal(root.children.length, 1);
  assert.equal(body.name, '左楼楼体');
  assert.ok(triCount(body) > bodyTrisBefore + 200, 'facade relief geometry added');

  // Glass panes now sit on every vertical face and span multiple floors
  const glassPts = worldPositions(glass);
  const bx = { minX: -14, maxX: -4, minZ: -34, maxZ: -26, minY: 0, maxY: 12 };
  const near = { pz: 0, nz: 0, px: 0, nx: 0 };
  let yMin = Infinity, yMax = -Infinity;
  for (const p of glassPts) {
    if (Math.abs(p.z - bx.maxZ) < 0.12) near.pz++;
    if (Math.abs(p.z - bx.minZ) < 0.12) near.nz++;
    if (Math.abs(p.x - bx.maxX) < 0.12) near.px++;
    if (Math.abs(p.x - bx.minX) < 0.12) near.nx++;
    if (p.y > 0 && p.y < 12) { yMin = Math.min(yMin, p.y); yMax = Math.max(yMax, p.y); }
  }
  assert.ok(near.pz > 0 && near.nz > 0 && near.px > 0 && near.nx > 0, 'windows on all four faces');
  assert.ok(triCount(glass) >= 4 * 14 * 2, 'at least 4 floors x 14 bays of panes');
  assert.ok(yMax - yMin > 8, 'vertical floor distribution');
  // Original hidden boxes were single 12-tri boxes; now per-face pane geometry
  assert.ok(triCount(glass) > 100);
  assert.ok(triCount(frame) > 400);
  assert.ok(triCount(mullV) > 100 && triCount(mullH) > 100);
  const slabBox = new THREE.Box3().setFromObject(slab);
  const railBox = new THREE.Box3().setFromObject(rail);
  assert.ok(slabBox.max.z > -26.5 && slabBox.min.z > -26.5, 'balcony slab protrudes from front facade');
  assert.ok(railBox.max.z > -25.4, 'glass railing sits at balcony edge');
  assert.ok(triCount(slab) >= 12 && triCount(rail) >= 12);

  // Materials fixed: frames opaque, glass transmissive-free visible panes
  const frameMat = frame.material as THREE.MeshStandardMaterial & { transmission?: number };
  assert.equal(frameMat.transparent, false);
  assert.equal(frameMat.opacity, 1);
  assert.equal(frameMat.transmission ?? 0, 0);
  const glassMat = glass.material as THREE.MeshStandardMaterial & { transmission?: number };
  assert.equal(glassMat.transparent, true);
  assert.ok(glassMat.opacity >= 0.7 && glassMat.opacity <= 0.95);
  assert.equal(glassMat.transmission ?? 0, 0);
  // colour palette keeps the original blue glass hue
  const hsl = { h: 0, s: 0, l: 0 };
  new THREE.Color().copy(glassMat.color).convertLinearToSRGB().getHSL(hsl, THREE.SRGBColorSpace);
  assert.ok(hsl.h * 360 > 190 && hsl.h * 360 < 250);
});

test('building: windowless body gets real facade groups without adding meshes', () => {
  const root = makeRoot();
  const body = boxMesh('无窗楼', [8, 9, 8], [12, 4.5, -20], mat('#e8dcc4', 0.55, 0.1), root);
  const triBefore = triCount(body);
  const summary = applyStageDetail(root, {});
  assert.equal(summary.buildingsDetailed, 1);
  assert.equal(root.children.length, 1, 'mesh set unchanged');
  assert.ok(Array.isArray(body.material), 'body carries facade materials');
  const mats = body.material as THREE.Material[];
  assert.ok(mats.length >= 4);
  assert.ok(body.geometry.groups.length >= 4, 'geometry groups for relief + window parts');
  assert.ok(triCount(body) > triBefore + 800);
  const pts = worldPositions(body);
  let onFace = 0;
  for (const p of pts) {
    if (Math.abs(p.x - 16) < 0.2 || Math.abs(p.x - 8) < 0.2 || Math.abs(p.z + 16) < 0.2 || Math.abs(p.z + 24) < 0.2) {
      if (p.y > 1 && p.y < 8.5) onFace++;
    }
  }
  assert.ok(onFace > 100, 'facade parts sit on outer faces');
  // idempotent: another pass does not rebuild
  const geomRef = body.geometry;
  const again = applyStageDetail(root, {});
  assert.equal(again.buildingsDetailed, 0);
  assert.equal(body.geometry, geomRef);
});

test('ground: leaf litter scatters real flat leaves and grass gets 3D tufts', () => {
  const root = makeRoot();
  const grass = boxMesh('左侧草地', [17.5, 0.1, 30], [-11.25, -0.05, -15], mat('#4c7a2a', 0.52, 0.12), root);
  const walkway = boxMesh('石板步道', [5, 0.1, 30], [0, -0.05, -15], mat('#cfc9bb', 0.28, 0.08), root);
  const leaf = boxMesh('左侧落叶_1', [0.14, 0.01, 0.08], [-3.44, 0.01, 3.85], mat('#e8b23a', 0.52, 0.12), root);
  leaf.rotation.y = 0.7; // fallen leaves carry arbitrary yaw in generated scenes
  const leafRef = leaf.geometry;
  const summary = applyStageDetail(root, {});
  assert.equal(summary.groundDetails, 2);
  assert.notEqual(leaf.geometry, leafRef);
  assert.ok(triCount(leaf) >= 18, 'cluster of fallen leaves');
  const leafMat = leaf.material as THREE.MeshStandardMaterial;
  assert.ok(leafMat.roughness >= 0.84);
  assert.equal(leafMat.metalness, 0);
  assert.equal(leafMat.vertexColors, true);
  const leafBox = new THREE.Box3().setFromObject(leaf);
  assert.ok(leafBox.max.y <= 0.04, 'fallen leaves hug ground');
  assert.ok(leafBox.max.x - leafBox.min.x > 0.8, 'scattered across ground');
  // grass keeps flat box + adds blade geometry and colour variation
  assert.ok(triCount(grass) > 6000);
  const grassMat = grass.material as THREE.MeshStandardMaterial;
  assert.equal(grassMat.vertexColors, true);
  assert.ok(grassMat.roughness >= 0.88);
  assert.ok(grass.geometry.getAttribute('color'));
  // non-foliage walkway untouched
  assert.equal(triCount(walkway), 12);
  const walkMat = walkway.material as THREE.MeshStandardMaterial;
  assert.equal(walkMat.vertexColors, false);
});

test('outdoor bright_day: warm beige sky/fog and hot rim light corrected idempotently', () => {
  const root = makeRoot();
  makeTree(root, '树', 0, 0);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#f6d9a8');
  scene.fog = new THREE.FogExp2('#f6d9a8', 0.012);
  const direction: StageDetailDirection = {
    lighting: {
      mood: 'bright_day',
      bgColor: '#f6d9a8',
      fogDensity: 0.018,
      ambientIntensity: 0.85,
      keyColor: '#ffd9a0',
      keyIntensity: 3.4,
      rimColor: '#ffb347',
      rimIntensity: 14,
    },
  };
  const summary = applyStageDetail(root, { scene, mood: 'bright_day', direction });
  assert.equal(summary.skyGraded, true);
  assert.equal(summary.lightingGraded, true);
  assert.ok(scene.background instanceof THREE.DataTexture, 'gradient sky texture replaces flat beige');
  const fog = scene.fog as THREE.FogExp2;
  assert.ok(fog.color.b > fog.color.r, 'fog is sky-tinted, not beige');
  assert.ok(fog.density < 0.012);
  const l = direction.lighting!;
  const keyS = new THREE.Color(l.keyColor!).convertLinearToSRGB();
  assert.ok(keyS.r - keyS.b < 0.12, 'key light no longer heavy orange');
  assert.ok(l.rimIntensity! <= 2.6, 'rim glare clamped');
  assert.ok(l.keyIntensity! <= 2.9);
  assert.ok(l.ambientIntensity! >= 0.74 && l.ambientIntensity! <= 0.98);
  assert.equal(l.bgColor, '#cfe3f4');

  // second pass keeps exact same values and sky texture (no drift / leak)
  const skyRef = scene.background;
  const snap = JSON.stringify(l);
  const again = applyStageDetail(root, { scene, mood: 'bright_day', direction });
  assert.equal(JSON.stringify(direction.lighting), snap);
  assert.equal(scene.background, skyRef);
  assert.equal(again.canopiesUpgraded, 0);
});

test('indoor mood is not sky-graded and non-AI mesh set invariant holds', () => {
  const root = makeRoot();
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#1c1612');
  const direction: StageDetailDirection = { lighting: { mood: 'warm_indoor', bgColor: '#1c1612', keyColor: '#ffd7ad', keyIntensity: 2.3, rimIntensity: 5 } };
  applyStageDetail(root, { scene, mood: 'warm_indoor', direction });
  assert.ok(scene.background instanceof THREE.Color);
  assert.equal(direction.lighting!.rimIntensity, 5);
});
