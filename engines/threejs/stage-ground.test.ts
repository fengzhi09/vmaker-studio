import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  analyzeOutdoorGround,
  buildOutdoorGround,
  collectOccluderBoxes,
  extendOutdoorGround,
} from './stage-ground.js';

function meshBox(name: string, size: [number, number, number], pos: [number, number, number], mat: THREE.Material): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(size[0], size[1], size[2]), mat);
  m.name = name;
  m.position.set(pos[0], pos[1], pos[2]);
  return m;
}

function makeScene(): { root: THREE.Group; road: THREE.Mesh; grassL: THREE.Mesh; grassR: THREE.Mesh; building: THREE.Mesh; windowMesh: THREE.Mesh; bench: THREE.Mesh } {
  const root = new THREE.Group();
  root.name = 'SceneRoot';
  const roadMat = new THREE.MeshStandardMaterial({ name: 'road', color: '#8c8c8c', roughness: 0.6, metalness: 0.05 });
  const grassMat = new THREE.MeshStandardMaterial({ name: 'grass', color: new THREE.Color().setRGB(0.159, 0.275, 0.042), roughness: 0.9, metalness: 0 });
  const wallMat = new THREE.MeshStandardMaterial({ color: '#d8cfb8', roughness: 0.7 });
  const woodMat = new THREE.MeshStandardMaterial({ color: '#5a3c24', roughness: 0.8 });
  // slabs top at y=0, all ending at z=0
  const road = meshBox('石板步道', [5, 0.1, 30], [0, -0.05, -15], roadMat);
  const grassL = meshBox('左侧草地', [17.5, 0.1, 30], [-11.25, -0.05, -15], grassMat);
  const grassR = meshBox('右侧草地', [17.5, 0.1, 30], [11.25, -0.05, -15], grassMat);
  const building = meshBox('住宅楼体', [10, 12, 8], [-9, 6, -30], wallMat);
  const windowMesh = meshBox('左楼窗框', [6.4, 8.4, 0.12], [-9, 6.6, -30], wallMat);
  const bench = meshBox('长椅', [0.5, 0.9, 1.6], [-3.45, 0.45, 1.5], woodMat);
  root.add(road, grassL, grassR, building, windowMesh, bench);
  return { root, road, grassL, grassR, building, windowMesh, bench };
}

test('outdoor ground analysis finds authored walkable slabs and footprint', () => {
  const { root, road, grassL, grassR, building, bench } = makeScene();
  const analysis = analyzeOutdoorGround(root, 0);
  assert.ok(analysis);
  assert.equal(analysis.surfaces.length, 3);
  assert.deepEqual(analysis.footprint, { minX: -20, maxX: 20, minZ: -30, maxZ: 0 });
  assert.ok(Math.abs(analysis.baseY) < 1e-4);
  assert.equal(analysis.roads.length, 1);
  assert.equal(analysis.roads[0]!.mesh, road);
  assert.equal(analysis.roads[0]!.axis, 'z');
  assert.equal(analysis.terrainSource?.mesh, grassL);
  assert.ok(analysis.groundLikeSet.has(road) && analysis.groundLikeSet.has(grassL) && analysis.groundLikeSet.has(grassR));
  assert.ok(!analysis.groundLikeSet.has(building) && !analysis.groundLikeSet.has(bench));
});

test('extension adds layered terrain + road continuation beyond authored footprint without touching original meshes', () => {
  const { root, road } = makeScene();
  const parent = new THREE.Scene();
  parent.add(root);
  const hide: THREE.Object3D[] = [];
  const ground = buildOutdoorGround(root, parent, { groundY: 0, hideDuringPick: hide });
  assert.ok(ground);
  const roadGeoBefore = road.geometry;
  const roadMatBefore = road.material;

  assert.equal(hide.length, 1);
  assert.equal(hide[0], ground.group);
  assert.ok(ground.group.userData.groundExtension === true);

  // original meshes untouched and still pickable
  assert.equal(road.geometry, roadGeoBefore);
  assert.equal(road.material, roadMatBefore);
  assert.ok(!ground.addedMeshes.includes(road as never));

  const terrain = ground.addedMeshes.find((m) => m.name === 'GroundExtension_Terrain');
  assert.ok(terrain);
  assert.equal(terrain!.receiveShadow, true);
  const pos = terrain!.geometry.getAttribute('position');
  let maxZ = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let insideFootprint = 0;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    maxZ = Math.max(maxZ, z);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    if (x > -19.99 && x < 19.99 && z > -29.99 && z < -0.01) insideFootprint++;
  }
  assert.ok(maxZ > 50, 'terrain must extend well beyond z=0');
  assert.equal(insideFootprint, 0, 'terrain must not overlap authored footprint');
  assert.ok(minY > -1.5 && maxY < 3, 'terrain relief stays gentle and never buries camera/stage');
  assert.ok(Math.abs(ground.terrainHeightAt(0, 1.5)) < 0.05, 'near-band terrain flat and walkable');

  const roadStrips = ground.addedMeshes.filter((m) => m.name === 'GroundExtension_Road');
  assert.ok(roadStrips.length >= 2, 'both road ends continue out of frame');
  let northStrip: THREE.Box3 | null = null;
  for (const strip of roadStrips) {
    strip.geometry.computeBoundingBox();
    const rb = strip.geometry.boundingBox!;
    assert.ok(Math.abs(rb.max.y) < 1e-4 && Math.abs(rb.min.y) < 1e-4, 'road continuation flush with authored road top');
    assert.ok(Math.abs(rb.min.x + 2.5) < 1e-3 && Math.abs(rb.max.x - 2.5) < 1e-3, 'road continuation keeps authored width');
    assert.ok(strip.geometry.getAttribute('uv'));
    if (rb.min.z >= -1e-3) northStrip = rb;
  }
  assert.ok(northStrip && northStrip.max.z > 50 && Math.abs(northStrip.min.z) < 1e-3, 'road continuation starts at road end and reaches horizon');
  assert.ok(ground.addedMeshes.some((m) => m.name === 'GroundExtension_Tufts'));
  assert.ok(ground.addedMeshes.some((m) => m.name === 'GroundExtension_Patches'));
  assert.ok(ground.corridors.length >= 1);
});

test('heightAt follows authored surfaces, continuation road and terrain beyond footprint', () => {
  const { root } = makeScene();
  const porch = meshBox('门廊台阶', [2, 0.3, 3], [8, 0.15, -5], new THREE.MeshStandardMaterial({ color: '#9a978d' }));
  root.add(porch);
  const ground = buildOutdoorGround(root, new THREE.Scene(), { groundY: 0 })!;
  assert.ok(ground);
  assert.ok(Math.abs(ground.heightAt(0, -15, 0) - 0) < 0.01, 'authored road top');
  assert.ok(Math.abs(ground.heightAt(8, -5, 0) - 0.3) < 0.01, 'raised porch step sampled');
  assert.ok(Math.abs(ground.heightAt(0, 1.4, 0) - 0) < 0.01, 'continuation road at z>0');
  assert.ok(Math.abs(ground.heightAt(0.1, 2.9, 0) - 0) < 0.01, 'actor path beyond old road end grounded');
  assert.ok(Math.abs(ground.heightAt(0, 5, 0) - 0) < 0.1, 'near terrain grounded');
  assert.ok(ground.heightAt(500, 500, -9) === -9, 'far outside falls back');
});

test('no ground-like surfaces means no extension (studio/indoor scenes untouched)', () => {
  const root = new THREE.Group();
  root.add(meshBox('产品外壳', [1, 1, 1], [0, 0.5, 0], new THREE.MeshStandardMaterial()));
  assert.equal(analyzeOutdoorGround(root, 0), null);
  assert.equal(buildOutdoorGround(root, new THREE.Scene(), { groundY: 0 }), null);
});

test('occluder boxes exclude walkable ground/porch slabs, dedupe contained parts, and keep whole building under cap', () => {
  const { root, road, grassL, grassR, building, windowMesh, bench } = makeScene();
  // many small contained window bars in traversal before building
  const smallMat = new THREE.MeshStandardMaterial({ color: '#cfc6b4' });
  for (let i = 0; i < 240; i++) {
    const bar = meshBox('窗棂_' + i, [0.14, 0.3, 0.1], [-13 + (i % 20) * 0.4, 2 + Math.floor(i / 20) * 0.5, -29.95], smallMat);
    root.add(bar);
  }
  const porch = meshBox('门廊台阶', [2.4, 0.25, 3], [7, 0.125, -5], new THREE.MeshStandardMaterial({ color: '#9a978d' }));
  root.add(porch);
  const ground = buildOutdoorGround(root, new THREE.Scene(), { groundY: 0 })!;
  assert.ok(ground);
  const occluders = collectOccluderBoxes(root, { groundLikeSet: ground.groundLikeSet, groundY: 0, limit: 60 });
  const hasBox = (mesh: THREE.Mesh, tol = 0.02) => {
    const bb = new THREE.Box3().setFromObject(mesh);
    return occluders.some(
      (b) =>
        Math.abs(b.min[0] - bb.min.x) < tol &&
        Math.abs(b.min[1] - bb.min.y) < tol &&
        Math.abs(b.min[2] - bb.min.z) < tol &&
        Math.abs(b.max[0] - bb.max.x) < tol &&
        Math.abs(b.max[1] - bb.max.y) < tol &&
        Math.abs(b.max[2] - bb.max.z) < tol,
    );
  };
  assert.ok(hasBox(building), 'whole building occluder kept despite 240 prior small boxes');
  assert.ok(hasBox(bench), 'bench occluder kept');
  assert.ok(!hasBox(windowMesh, 0.05), 'contained window box deduped into building');
  assert.ok(!hasBox(road), 'road slab excluded');
  assert.ok(!hasBox(grassL), 'grass slab excluded');
  assert.ok(!hasBox(grassR), 'grass slab excluded');
  assert.ok(!hasBox(porch, 0.05), 'walkable porch slab excluded from camera occluders');
  assert.ok(occluders.length <= 60);
  // no occluder spans the original ground thickness band across full footprint as a stray duplicate
  assert.ok(occluders.every((b) => !(b.max[1] - b.min[1] < 0.12 && b.max[0] - b.min[0] > 4)));
});

test('road continuation only extends along the long axis and abuts footprint boundary', () => {
  const root = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ color: '#808080' });
  const road = meshBox('横向道路', [30, 0.1, 4], [0, -0.05, -15], mat);
  const grass = meshBox('草地', [30, 0.1, 20], [0, -0.05, -5], new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(0.159, 0.275, 0.042) }));
  root.add(road, grass);
  const analysis = analyzeOutdoorGround(root, 0)!;
  assert.equal(analysis.roads.length, 1);
  assert.equal(analysis.roads[0]!.axis, 'x');
  const ground = extendOutdoorGround(analysis, new THREE.Scene(), { groundY: 0 });
  const strips = ground.addedMeshes.filter((m) => m.name === 'GroundExtension_Road');
  assert.ok(strips.length >= 1);
  for (const s of strips) {
    s.geometry.computeBoundingBox();
    const bb = s.geometry.boundingBox!;
    assert.ok(Math.abs(bb.max.z - bb.min.z - 4) < 1e-3, 'keeps road width across z');
    assert.ok(bb.max.x > 50 || bb.min.x < -50, 'extends along x beyond footprint');
  }
});
