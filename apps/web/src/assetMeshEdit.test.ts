import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editAssetMesh, type AssetMeshRequest } from './assetMeshEdit';
import { parseProjectionGlb } from './projectionMetrics';

type PrimSpec = {
  positions: number[][];
  normals?: number[][];
  uvs?: number[][];
  indices?: number[];
  material?: number;
  indexed?: boolean;
};

function pad4(n: number): number { return (4 - (n % 4)) % 4; }

function buildGlb(json: Record<string, any>, bin: Uint8Array): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jp = pad4(jsonBytes.length);
  const bp = pad4(bin.length);
  const total = 12 + 8 + jsonBytes.length + jp + 8 + bin.length + bp;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  let off = 12;
  view.setUint32(off, jsonBytes.length + jp, true);
  view.setUint32(off + 4, 0x4e4f534a, true);
  off += 8;
  out.set(jsonBytes, off);
  out.fill(0x20, off + jsonBytes.length, off + jsonBytes.length + jp);
  off += jsonBytes.length + jp;
  view.setUint32(off, bin.length + bp, true);
  view.setUint32(off + 4, 0x004e4942, true);
  off += 8;
  out.set(bin, off);
  return out;
}

function makeFixture(prims: PrimSpec[][], nodes: Record<string, any>[], options: { materialCount?: number; extraJson?: Record<string, any> } = {}): Uint8Array {
  const chunks: Uint8Array[] = [];
  let cur = 0;
  const bufferViews: Record<string, any>[] = [];
  const accessors: Record<string, any>[] = [];
  const addView = (bytes: Uint8Array, target?: number): number => {
    const p = pad4(cur);
    if (p) { chunks.push(new Uint8Array(p)); cur += p; }
    const byteOffset = cur;
    chunks.push(bytes);
    cur += bytes.byteLength;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength, ...(target ? { target } : {}) });
    return bufferViews.length - 1;
  };
  const addAccessor = (bytes: Uint8Array, config: Record<string, any>, target?: number): number => {
    const view = addView(bytes, target);
    accessors.push({ bufferView: view, ...config });
    return accessors.length - 1;
  };
  const meshes = prims.map((list, mi) => ({
    name: 'Mesh' + mi,
    primitives: list.map((p) => {
      const n = p.positions.length;
      const pos = new Float32Array(n * 3);
      p.positions.forEach((v, i) => pos.set(v, i * 3));
      const attributes: Record<string, number> = {};
      const posAccessor = addAccessor(new Uint8Array(pos.buffer), {
        componentType: 5126, count: n, type: 'VEC3',
        min: [0, 1, 2].map(c => Math.min(...p.positions.map(v => v[c]))),
        max: [0, 1, 2].map(c => Math.max(...p.positions.map(v => v[c]))),
      }, 34962);
      attributes.POSITION = posAccessor;
      if (p.normals) {
        const nrm = new Float32Array(p.normals.flat());
        attributes.NORMAL = addAccessor(new Uint8Array(nrm.buffer), { componentType: 5126, count: n, type: 'VEC3' }, 34962);
      }
      if (p.uvs) {
        const uv = new Float32Array(p.uvs.flat());
        attributes.TEXCOORD_0 = addAccessor(new Uint8Array(uv.buffer), { componentType: 5126, count: n, type: 'VEC2' }, 34962);
      }
      const prim: Record<string, any> = { attributes, mode: 4 };
      if (p.material !== undefined) prim.material = p.material;
      if (p.indexed !== false && p.indices) {
        const idx = new Uint16Array(p.indices);
        prim.indices = addAccessor(new Uint8Array(idx.buffer), { componentType: 5123, count: idx.length, type: 'SCALAR' }, 34963);
      }
      return prim;
    }),
  }));
  const totalBin = new Uint8Array(cur + pad4(cur));
  let cursor = 0;
  for (const c of chunks) { totalBin.set(c, cursor); cursor += c.byteLength; }
  const json: Record<string, any> = {
    asset: { version: '2.0', generator: 'fixture' },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    materials: Array.from({ length: options.materialCount ?? 1 }, (_, i) => ({
      name: 'Mat' + i,
      pbrMetallicRoughness: { roughnessFactor: 0.9, metallicFactor: 0.1 },
    })),
    accessors,
    bufferViews,
    buffers: [{ byteLength: totalBin.byteLength }],
    masterAudit: { stale: true },
    faceDensity: { stale: true },
    densityGuide: { stale: true },
    ...(options.extraJson ?? {}),
  };
  return buildGlb(json, totalBin);
}

function quadPart(material = 0): PrimSpec {
  return {
    positions: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
    normals: [[0, 0, 1], [0, 0, 1], [0, 0, 1], [0, 0, 1]],
    uvs: [[0, 0], [1, 0], [1, 1], [0, 1]],
    indices: [0, 1, 2, 0, 2, 3],
    material,
  };
}

function gridPart(size: number, material = 0): PrimSpec {
  const positions: number[][] = [];
  const normals: number[][] = [];
  const uvs: number[][] = [];
  for (let y = 0; y <= size; y++) {
    for (let x = 0; x <= size; x++) {
      positions.push([x, Math.sin(x * 0.7) * 0.2 + Math.cos(y * 0.5) * 0.1, y]);
      normals.push([0, 1, 0]);
      uvs.push([x / size, y / size]);
    }
  }
  const indices: number[] = [];
  const stride = size + 1;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const a = y * stride + x, b = a + 1, c = a + stride, d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  return { positions, normals, uvs, indices, material };
}

function readJson(bytes: Uint8Array): Record<string, any> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + len)).replace(/\0+$/g, '').trim());
}

function readAccessorFloats(bytes: Uint8Array, accessorIndex: number): number[] {
  const json = readJson(bytes);
  const acc = json.accessors[accessorIndex];
  const bv = json.bufferViews[acc.bufferView];
  const binStart = 20 + viewJsonLen(bytes) + 8;
  const view = new DataView(bytes.buffer, bytes.byteOffset + binStart + (bv.byteOffset ?? 0), bv.byteLength);
  const comps = acc.type === 'VEC3' ? 3 : acc.type === 'VEC2' ? 2 : 1;
  const out: number[] = [];
  for (let i = 0; i < acc.count * comps; i++) {
    out.push(acc.componentType === 5126 ? view.getFloat32(i * 4, true)
      : acc.componentType === 5123 ? view.getUint16(i * 2, true) : view.getUint8(i));
  }
  return out;
}

function viewJsonLen(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(12, true);
}

function sharedFixture(): Uint8Array {
  return makeFixture(
    [[quadPart(0)], [gridPart(4, 0)]],
    [
      { name: 'Arm', mesh: 0, translation: [1, 0, 0] },
      { name: 'Copy', mesh: 0 },
      { name: 'Grid', mesh: 1 },
    ],
    { materialCount: 2 },
  );
}

test('selection split preserves shared instance and unselected material', async () => {
  const input = sharedFixture();
  const beforeProj = parseProjectionGlb(input);
  assert.deepEqual(beforeProj.parts.map(p => p.validTriangles), [2, 2, 32]);
  const result = await editAssetMesh({
    bytes: input,
    patch: {
      indices: [0], targetFaces: 6,
      roughness: 0.25, metalness: 0.8, clearcoat: 0.4,
      color: '#ff0000', style: '工业', material: '拉丝铝', form: '外壳',
    },
  });
  assert.equal(result.before, 2);
  assert.equal(result.after, 6);
  assert.ok(result.note.length > 0);
  const proj = parseProjectionGlb(result.bytes);
  assert.equal(proj.parts.length, 3);
  assert.deepEqual(proj.parts.map(p => p.validTriangles), [6, 2, 32]);
  assert.deepEqual(proj.parts.map(p => p.name), ['Arm', 'Copy', 'Grid']);
  const json = readJson(result.bytes);
  assert.equal(json.nodes[0].mesh === json.nodes[1].mesh, false);
  assert.equal(json.masterAudit, undefined);
  assert.equal(json.faceDensity, undefined);
  assert.equal(json.densityGuide, undefined);
  assert.equal(json.extras.assetMeshEdit.source, 'local-static-glb-edit');
  assert.equal(json.extras.assetMeshEdit.selected[0], 0);
  assert.equal(json.extras.assetMeshEdit.editCount, 1);
  assert.ok(json.extensionsUsed.includes('KHR_materials_clearcoat'));
  const editedMesh = json.meshes[json.nodes[0].mesh];
  const mat = json.materials[editedMesh.primitives[0].material];
  assert.equal(mat.pbrMetallicRoughness.roughnessFactor, 0.25);
  assert.equal(mat.pbrMetallicRoughness.metallicFactor, 0.8);
  assert.equal(mat.extensions.KHR_materials_clearcoat.clearcoatFactor, 0.4);
  assert.deepEqual(mat.pbrMetallicRoughness.baseColorFactor, [1, 0, 0, 1]);
  // 原材质与未选共享实例未改
  const originalMat = json.materials[0];
  assert.equal(originalMat.pbrMetallicRoughness.roughnessFactor, 0.9);
  const editedPrim = editedMesh.primitives[0];
  assert.deepEqual(editedPrim.attributes.POSITION !== undefined, true);
  const pos = readAccessorFloats(result.bytes, editedPrim.attributes.POSITION);
  assert.equal(pos.length, 6 * 3);
  const nrm = readAccessorFloats(result.bytes, editedPrim.attributes.NORMAL);
  for (let i = 0; i < 6; i++) {
    assert.ok(Math.abs(Math.hypot(nrm[i * 3], nrm[i * 3 + 1], nrm[i * 3 + 2]) - 1) < 1e-5);
  }
  const uv = readAccessorFloats(result.bytes, editedPrim.attributes.TEXCOORD_0);
  assert.equal(uv.length, 6 * 2);
  // 再次编辑记录累加并移除新增元数据
  const again = await editAssetMesh({
    bytes: result.bytes,
    patch: { indices: [1], roughness: 0.5, metalness: 0.5, clearcoat: 0, style: 's', material: 'm', form: 'f' },
  });
  assert.equal(again.before, 2);
  assert.equal(again.after, 2);
  const json2 = readJson(again.bytes);
  assert.equal(json2.extras.assetMeshEdit.editCount, 2);
  const proj2 = parseProjectionGlb(again.bytes);
  assert.deepEqual(proj2.parts.map(p => p.validTriangles), [6, 2, 32]);
});

test('simplify reduces faces with meshopt and keeps parts consistent', async () => {
  const input = sharedFixture();
  const result = await editAssetMesh({
    bytes: input,
    patch: { indices: [2], targetFaces: 10, roughness: 0.6, metalness: 0.2, clearcoat: 0, style: 's', material: 'm', form: 'f' },
  });
  assert.equal(result.before, 32);
  assert.ok(result.after > 0 && result.after <= 10, 'after=' + result.after);
  const proj = parseProjectionGlb(result.bytes);
  assert.equal(proj.parts[2].validTriangles, result.after);
  assert.equal(proj.parts[0].validTriangles, 2);
  assert.equal(proj.parts[1].validTriangles, 2);
  const json = readJson(result.bytes);
  // 其他部件未重建
  assert.equal(json.meshes[json.nodes[0].mesh], json.meshes[0]);
});

test('ratio target derived from image pixels and manual target overrides', async () => {
  const input = sharedFixture();
  const result = await editAssetMesh({
    bytes: input,
    patch: { indices: [0], pixels: 4, ratio: 1.5, roughness: 0.5, metalness: 0.5, clearcoat: 0, style: 's', material: 'm', form: 'f' },
  });
  assert.equal(result.before, 2);
  assert.equal(result.after, 6);
  const proj = parseProjectionGlb(result.bytes);
  assert.equal(proj.parts[0].validTriangles, 6);
});

test('add box appends independent part with material and faces', async () => {
  const input = sharedFixture();
  const result = await editAssetMesh({
    bytes: input,
    add: { name: 'Knob', size: [1, 2, 3], position: [4, 5, 6], color: '#0000ff' },
  });
  assert.equal(result.before, 0);
  assert.equal(result.after, 0);
  const proj = parseProjectionGlb(result.bytes);
  assert.equal(proj.parts.length, 4);
  assert.equal(proj.parts[3].name, 'Knob');
  assert.equal(proj.parts[3].validTriangles, 12);
  assert.ok(proj.bounds);
  assert.equal(Math.round((proj.bounds!.max[0]) * 100) / 100, 4.5);
  assert.equal(Math.round((proj.bounds!.max[1]) * 100) / 100, 6);
  assert.equal(Math.round((proj.bounds!.max[2]) * 100) / 100, 7.5);
  const json = readJson(result.bytes);
  const boxMat = json.materials[json.meshes[json.nodes[3].mesh].primitives[0].material];
  assert.deepEqual(boxMat.pbrMetallicRoughness.baseColorFactor, [0, 0, 1, 1]);
  assert.equal(json.extras.assetMeshEdit.added.faces, 12);
});

test('unindexed primitive and combined patch + add', async () => {
  const input = makeFixture(
    [[{ positions: [[0, 0, 0], [2, 0, 0], [0, 2, 0]], normals: [[0, 0, 1], [0, 0, 1], [0, 0, 1]], indexed: false, material: 0 }]],
    [{ name: 'Tri', mesh: 0 }],
  );
  const result = await editAssetMesh({
    bytes: input,
    patch: { indices: [0], targetFaces: 4, roughness: 0.3, metalness: 0.3, clearcoat: 0.1, style: 's', material: 'm', form: 'f' },
    add: { name: 'Bolt', size: [0.1, 0.1, 0.2], position: [0, 0, 0], color: '#808080' },
  });
  assert.equal(result.before, 1);
  assert.equal(result.after, 3);
  const proj = parseProjectionGlb(result.bytes);
  assert.deepEqual(proj.parts.map(p => p.validTriangles), [3, 12]);
});

test('rejections: range, ratio limit, unsafe containers, invalid geometry requests', async () => {
  const input = sharedFixture();
  const base = { roughness: 0.5, metalness: 0.5, clearcoat: 0, style: 's', material: 'm', form: 'f' };
  await assert.rejects(() => editAssetMesh({ bytes: input, patch: { ...base, indices: [9] } }), /超出范围/);
  await assert.rejects(() => editAssetMesh({ bytes: input, patch: { ...base, indices: [] } }), /至少选择一个部件/);
  await assert.rejects(() => editAssetMesh({ bytes: input, patch: { ...base, indices: [0], ratio: 2 } }), /同时提供/);
  await assert.rejects(() => editAssetMesh({ bytes: input, patch: { ...base, indices: [0], pixels: 10, ratio: 11 } }), /上限为 10/);
  await assert.rejects(() => editAssetMesh({ bytes: input, patch: { ...base, indices: [0], color: 'red' } }), /#rrggbb/);
  await assert.rejects(() => editAssetMesh({ bytes: input, patch: { ...base, indices: [0], roughness: 2 } }), /0 到 1/);
  await assert.rejects(() => editAssetMesh({ bytes: input, add: { name: ' ', size: [1, 1, 1], position: [0, 0, 0], color: '#ffffff' } }), /名称/);
  await assert.rejects(() => editAssetMesh({ bytes: input, add: { name: 'x', size: [0, 1, 1], position: [0, 0, 0], color: '#ffffff' } }), /尺寸/);
  await assert.rejects(() => editAssetMesh({ bytes: input }), /缺少/);
  const skinned = makeFixture([[quadPart(0)]], [{ name: 'A', mesh: 0, skin: 0 }], { extraJson: { skins: [{ joints: [0] }] } });
  await assert.rejects(() => editAssetMesh({ bytes: skinned, patch: { ...base, indices: [0] } }), /蒙皮/);
  const animated = makeFixture([[quadPart(0)]], [{ name: 'A', mesh: 0 }], { extraJson: { animations: [{ channels: [], samplers: [] }] } });
  await assert.rejects(() => editAssetMesh({ bytes: animated, patch: { ...base, indices: [0] } }), /动画/);
  const draco = makeFixture([[quadPart(0)]], [{ name: 'A', mesh: 0 }], { extraJson: { extensionsUsed: ['KHR_draco_mesh_compression'] } });
  await assert.rejects(() => editAssetMesh({ bytes: draco, patch: { ...base, indices: [0] } }), /压缩/);
  const morph = makeFixture([[{ ...quadPart(0), targets: [] } as PrimSpec]], [{ name: 'A', mesh: 0 }]);
  const morphJson = readJson(morph);
  morphJson.meshes[0].primitives[0].targets = [{ POSITION: 0 }];
  const morphBytes = buildGlb(morphJson, new Uint8Array(0));
  await assert.rejects(() => editAssetMesh({ bytes: morphBytes, patch: { ...base, indices: [0] } }), /变形目标|缺少内嵌/);
});
