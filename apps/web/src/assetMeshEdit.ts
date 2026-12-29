// @ts-ignore three addon wasm wrapper has no bundled type declaration
import { MeshoptSimplifier } from 'three/addons/libs/meshopt_simplifier.module.js';
import { parseProjectionGlb } from './projectionMetrics';

export type AssetMeshPatch = {
  indices: number[];
  targetFaces?: number;
  roughness: number;
  metalness: number;
  clearcoat: number;
  color?: string;
  style: string;
  material: string;
  form: string;
  pixels?: number;
  ratio?: number;
};

export type AssetMeshAddition = {
  name: string;
  size: [number, number, number];
  position: [number, number, number];
  color: string;
};

export type AssetMeshRequest = { bytes: Uint8Array; patch?: AssetMeshPatch; add?: AssetMeshAddition };
export type AssetMeshResult = { bytes: Uint8Array; before: number; after: number; note: string };

export const ASSET_MESH_LIMITS = {
  maxInputBytes: 64 * 1024 * 1024,
  maxOutputBytes: 128 * 1024 * 1024,
  maxSceneFaces: 2_000_000,
  maxEditDelta: 600_000,
  maxLocalRatio: 10,
} as const;

type Json = Record<string, any>;
type Mat4 = [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number];
const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): any[] => Array.isArray(v) ? v : [];
const asInt = (v: unknown): number | undefined => typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
const asNum = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined;

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function cleanName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const flat = raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  return chars.length > 48 ? chars.slice(0, 48).join('') + '…' : flat;
}

function vec3(v: unknown): [number, number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 3) return undefined;
  const out = v.map(asNum);
  return out.every(n => n !== undefined) ? out as [number, number, number] : undefined;
}

function multiplyMat4(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row]! * b[col * 4 + k]!;
      out[col * 4 + row] = sum;
    }
  }
  return out as Mat4;
}

function nodeMatrix(node: Json): Mat4 {
  if (Array.isArray(node.matrix) && node.matrix.length === 16 && node.matrix.every((v: unknown) => asNum(v) !== undefined)) {
    return node.matrix as Mat4;
  }
  const t = vec3(node.translation) ?? [0, 0, 0];
  const qRaw = Array.isArray(node.rotation) && node.rotation.length === 4 && node.rotation.every((v: unknown) => asNum(v) !== undefined)
    ? node.rotation as [number, number, number, number] : [0, 0, 0, 1] as [number, number, number, number];
  const qLen = Math.hypot(qRaw[0], qRaw[1], qRaw[2], qRaw[3]) || 1;
  const x = qRaw[0] / qLen, y = qRaw[1] / qLen, z = qRaw[2] / qLen, w = qRaw[3] / qLen;
  const s = vec3(node.scale) ?? [1, 1, 1];
  const r00 = 1 - 2 * (y * y + z * z), r01 = 2 * (x * y - z * w), r02 = 2 * (x * z + y * w);
  const r10 = 2 * (x * y + z * w), r11 = 1 - 2 * (x * x + z * z), r12 = 2 * (y * z - x * w);
  const r20 = 2 * (x * z - y * w), r21 = 2 * (y * z + x * w), r22 = 1 - 2 * (x * x + y * y);
  return [
    r00 * s[0], r10 * s[0], r20 * s[0], 0,
    r01 * s[1], r11 * s[1], r21 * s[1], 0,
    r02 * s[2], r12 * s[2], r22 * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

function transformPoint(m: Mat4, x: number, y: number, z: number): [number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function parseHexColor(color: string): [number, number, number] | undefined {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(color);
  if (!m) return undefined;
  const lin = (byte: string) => {
    const c = parseInt(byte, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return [lin(m[1]), lin(m[2]), lin(m[3])];
}

type Chunks = { json: Json; bin: Uint8Array };

function readGlb(bytes: Uint8Array): Chunks {
  if (bytes.byteLength < 20) throw new Error('GLB 文件过短，无法编辑。');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error('不是有效的 GLB 文件头。');
  if (view.getUint32(4, true) !== 2) throw new Error('仅支持 glTF 2.0 二进制 GLB。');
  if (view.getUint32(8, true) !== bytes.byteLength) throw new Error('GLB 文件长度与文件头不一致。');
  let offset = 12;
  let json: Json | undefined;
  let bin: Uint8Array | undefined;
  while (offset + 8 <= bytes.byteLength) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + chunkLength;
    if (end > bytes.byteLength) throw new Error('GLB 数据块越界。');
    if (!json && chunkType === 0x4e4f534a) {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(start, end)).replace(/\0+$/g, '').trim());
      if (!isObj(parsed)) throw new Error('GLB 的 JSON 块无效。');
      json = parsed;
    } else if (chunkType === 0x004e4942 && !bin) {
      bin = bytes.subarray(start, end);
    }
    offset = end;
  }
  if (!json) throw new Error('GLB 缺少 JSON 块。');
  const buffers = arr(json.buffers);
  if (buffers.length !== 1 || !isObj(buffers[0])) throw new Error('仅支持单一内嵌缓冲的 GLB。');
  const buffer = buffers[0];
  if (typeof buffer.uri === 'string') throw new Error('GLB 含外部缓冲引用，仅支持自包含 GLB。');
  if ((asInt(buffer.byteOffset) ?? 0) !== 0) throw new Error('GLB 内嵌缓冲偏移非零，不支持编辑。');
  if (!bin || bin.byteLength === 0) throw new Error('GLB 缺少内嵌二进制缓冲。');
  if ((asInt(buffer.byteLength) ?? 0) <= 0 || (asInt(buffer.byteLength) ?? 0) > bin.byteLength) {
    throw new Error('GLB 缓冲长度无效。');
  }
  return { json, bin };
}

function validateStaticGlb(json: Json): void {
  const extensions = [...arr(json.extensionsUsed), ...arr(json.extensionsRequired)]
    .filter((v): v is string => typeof v === 'string');
  const blocked = [...new Set(extensions.filter(ext => /draco|meshopt|quantization|mesh_gpu_instancing/i.test(ext)))];
  if (blocked.length > 0) throw new Error('GLB 使用了压缩或实例化扩展（' + blocked.join('、') + '），不支持编辑。');
  if (arr(json.animations).length > 0) throw new Error('GLB 含动画，不支持静态网格编辑。');
  if (arr(json.skins).length > 0) throw new Error('GLB 含骨骼蒙皮，不支持静态网格编辑。');
  const nodes = arr(json.nodes);
  for (const raw of nodes) {
    const node = isObj(raw) ? raw : undefined;
    if (node && node.skin !== undefined) throw new Error('GLB 节点使用了蒙皮，不支持静态网格编辑。');
  }
  const allowedAttrs = new Set(['POSITION', 'NORMAL', 'TANGENT', 'TEXCOORD_0', 'TEXCOORD_1', 'COLOR_0']);
  for (const rawMesh of arr(json.meshes)) {
    const mesh = isObj(rawMesh) ? rawMesh : undefined;
    if (!mesh) continue;
    for (const rawPrim of arr(mesh.primitives)) {
      const prim = isObj(rawPrim) ? rawPrim : undefined;
      if (!prim) throw new Error('GLB 含无效图元。');
      if ((asInt(prim.mode) ?? 4) !== 4) throw new Error('仅支持独立三角面图元（mode 4），不支持条带、扇形或非三角图元。');
      if (arr(prim.targets).length > 0) throw new Error('GLB 含变形目标，不支持静态网格编辑。');
      const attributes = isObj(prim.attributes) ? prim.attributes : undefined;
      if (!attributes) throw new Error('GLB 图元缺少顶点属性。');
      for (const name of Object.keys(attributes)) {
        if (!allowedAttrs.has(name)) throw new Error('不支持的顶点属性：' + name + '。');
      }
      if (attributes.POSITION === undefined) throw new Error('GLB 图元缺少 POSITION。');
      for (const name of Object.keys(attributes)) {
        const layout = locateAccessor(json, attributes[name], 'attribute');
        if (name === 'POSITION' && (layout.comps !== 3 || layout.componentType !== 5126)) {
          throw new Error('POSITION 必须为 FLOAT VEC3。');
        }
      }
      if (prim.indices !== undefined) locateAccessor(json, prim.indices, 'index');
    }
  }
}

type AccessorLayout = {
  start: number;
  stride: number;
  count: number;
  componentType: number;
  comps: number;
};

function locateAccessor(json: Json, accessorIndex: unknown, mode: 'attribute' | 'index'): AccessorLayout {
  const index = asInt(accessorIndex);
  const accessors = arr(json.accessors);
  const accessor = index !== undefined ? accessors[index] : undefined;
  if (!isObj(accessor)) throw new Error('缺少访问器。');
  if (accessor.sparse) throw new Error('稀疏访问器不支持编辑。');
  const type = accessor.type;
  const comps = type === 'SCALAR' ? 1 : type === 'VEC2' ? 2 : type === 'VEC3' ? 3 : type === 'VEC4' ? 4 : 0;
  if (comps === 0) throw new Error('访问器类型不支持：' + String(type) + '。');
  if (mode === 'index' && type !== 'SCALAR') throw new Error('索引访问器必须为 SCALAR。');
  const componentType = asInt(accessor.componentType);
  if (componentType === undefined) throw new Error('访问器分量类型无效。');
  if (mode === 'attribute') {
    if (componentType !== 5126) throw new Error('仅支持 FLOAT 顶点属性。');
  } else if (![5121, 5123, 5125].includes(componentType)) {
    throw new Error('索引分量类型不支持。');
  }
  const count = asInt(accessor.count);
  if (count === undefined || count === 0) throw new Error('访问器为空或数量无效。');
  const viewIndex = asInt(accessor.bufferView);
  const views = arr(json.bufferViews);
  const bufferView = viewIndex !== undefined ? views[viewIndex] : undefined;
  if (!isObj(bufferView)) throw new Error('缺少缓冲视图。');
  if ((asInt(bufferView.buffer) ?? -1) !== 0) throw new Error('仅支持单内嵌缓冲。');
  const bufferLen = asInt(arr(json.buffers)[0]?.byteLength) ?? 0;
  const viewOffset = asInt(bufferView.byteOffset) ?? 0;
  const viewLength = asInt(bufferView.byteLength);
  if (viewLength === undefined) throw new Error('缓冲视图长度无效。');
  if (viewOffset + viewLength > bufferLen) throw new Error('缓冲视图越界。');
  const accessorOffset = asInt(accessor.byteOffset) ?? 0;
  const compBytes = componentType === 5126 || componentType === 5125 ? 4 : componentType === 5123 ? 2 : 1;
  const elementBytes = compBytes * comps;
  const strideRaw = asInt(bufferView.byteStride);
  if (strideRaw !== undefined && strideRaw < elementBytes) throw new Error('缓冲视图步长无效。');
  const stride = strideRaw ?? elementBytes;
  const start = viewOffset + accessorOffset;
  const end = start + stride * (count - 1) + elementBytes;
  if (start < 0 || end > viewOffset + viewLength || end > bufferLen) throw new Error('访问器数据越界。');
  return { start, stride, count, componentType, comps };
}

function readFloatAttribute(json: Json, binView: DataView, accessorIndex: unknown): Float32Array {
  const layout = locateAccessor(json, accessorIndex, 'attribute');
  const out = new Float32Array(layout.count * layout.comps);
  for (let i = 0; i < layout.count; i++) {
    const base = layout.start + i * layout.stride;
    for (let c = 0; c < layout.comps; c++) out[i * layout.comps + c] = binView.getFloat32(base + c * 4, true);
  }
  return out;
}

function readIndices(json: Json, binView: DataView, accessorIndex: unknown): Uint32Array {
  const layout = locateAccessor(json, accessorIndex, 'index');
  const out = new Uint32Array(layout.count);
  for (let i = 0; i < layout.count; i++) {
    const off = layout.start + i * layout.stride;
    out[i] = layout.componentType === 5121
      ? binView.getUint8(off)
      : layout.componentType === 5123
        ? binView.getUint16(off, true)
        : binView.getUint32(off, true);
  }
  return out;
}

type PartInfo = {
  nodeIndex: number;
  meshIndex: number;
  matrix: Mat4;
  name: string;
  rawTriangles: number;
};

function activeRoots(json: Json, nodes: any[]): number[] {
  const scenes = arr(json.scenes);
  const roots: number[] = [];
  if (scenes.length > 0) {
    const sceneIndex = asInt(json.scene) ?? 0;
    const scene = isObj(scenes[sceneIndex]) ? scenes[sceneIndex] : isObj(scenes[0]) ? scenes[0] : undefined;
    for (const entry of arr(scene?.nodes)) {
      const index = asInt(entry);
      if (index !== undefined && index < nodes.length) roots.push(index);
    }
  } else {
    const children = new Set<number>();
    for (const rawNode of nodes) {
      const node = isObj(rawNode) ? rawNode : undefined;
      for (const child of arr(node?.children)) {
        const index = asInt(child);
        if (index !== undefined && index < nodes.length) children.add(index);
      }
    }
    for (let i = 0; i < nodes.length; i++) if (!children.has(i)) roots.push(i);
  }
  return roots;
}

function scanParts(json: Json): PartInfo[] {
  const nodes = arr(json.nodes);
  const meshes = arr(json.meshes);
  const parts: PartInfo[] = [];
  const primitiveRawTriangles = (prim: Json): number => {
    const attributes = prim.attributes as Json;
    const pos = locateAccessor(json, attributes.POSITION, 'attribute');
    const indexCount = prim.indices !== undefined ? locateAccessor(json, prim.indices, 'index').count : pos.count;
    return Math.floor(indexCount / 3);
  };
  let meshInstances = 0;
  const addMesh = (node: Json | undefined, meshIndex: number, matrix: Mat4) => {
    const mesh = isObj(meshes[meshIndex]) ? meshes[meshIndex] : undefined;
    if (!mesh) return;
    meshInstances += 1;
    const nodeName = cleanName(node?.name);
    const meshName = cleanName(mesh.name);
    const name = nodeName || meshName || '部件 ' + meshInstances;
    let raw = 0;
    for (const rawPrim of arr(mesh.primitives)) {
      const prim = isObj(rawPrim) ? rawPrim : undefined;
      if (!prim) continue;
      raw += primitiveRawTriangles(prim);
    }
    parts.push({ nodeIndex: -1, meshIndex, matrix, name, rawTriangles: raw });
    if (node) parts[parts.length - 1]!.nodeIndex = nodes.indexOf(node);
  };
  if (nodes.length > 0) {
    const walk = (index: number, parent: Mat4, path: Set<number>, depth: number, nodeIndex: number) => {
      if (depth > 64 || path.has(index)) return;
      const node = isObj(nodes[index]) ? nodes[index] : undefined;
      if (!node) return;
      const matrix = multiplyMat4(parent, nodeMatrix(node));
      const meshIndex = asInt(node.mesh);
      if (meshIndex !== undefined && meshIndex < meshes.length) {
        const before = parts.length;
        addMesh(node, meshIndex, matrix);
        if (parts.length > before) parts[parts.length - 1]!.nodeIndex = nodeIndex;
      }
      const nextPath = new Set(path);
      nextPath.add(index);
      for (const child of arr(node.children)) {
        const childIndex = asInt(child);
        if (childIndex !== undefined && childIndex < nodes.length) walk(childIndex, matrix, nextPath, depth + 1, childIndex);
      }
    };
    for (const root of activeRoots(json, nodes)) walk(root, IDENTITY, new Set(), 0, root);
  } else {
    for (let i = 0; i < meshes.length; i++) addMesh(undefined, i, IDENTITY);
  }
  return parts;
}

type Attr = { name: string; comps: number; values: Float32Array };
type PrimGeom = {
  attrs: Attr[];
  posIndex: number;
  rawTriangles: number;
  validTriangles: Uint32Array;
  validCount: number;
};
type Geom = { attrs: Attr[]; posIndex: number; indices: Uint32Array; vertexCount: number };

function readPrimitiveGeometry(json: Json, binView: DataView, prim: Json, matrix: Mat4): PrimGeom {
  const attributes = prim.attributes as Json;
  const names = Object.keys(attributes);
  const attrs: Attr[] = [];
  let posIndex = -1;
  for (const name of names) {
    const accessor = attributes[name];
    const layout = locateAccessor(json, accessor, 'attribute');
    const comps = layout.comps;
    if (name === 'TEXCOORD_0' || name === 'TEXCOORD_1') {
      if (comps !== 2) throw new Error(name + ' 必须为 VEC2。');
    } else if (name === 'NORMAL' || name === 'POSITION') {
      if (comps !== 3) throw new Error(name + ' 必须为 VEC3。');
    } else if (name === 'TANGENT') {
      if (comps !== 4) throw new Error('TANGENT 必须为 VEC4。');
    } else if (name === 'COLOR_0') {
      if (comps !== 3 && comps !== 4) throw new Error('COLOR_0 必须为 VEC3 或 VEC4。');
    }
    const values = readFloatAttribute(json, binView, accessor);
    if (name === 'POSITION') posIndex = attrs.length;
    attrs.push({ name, comps, values });
  }
  if (posIndex < 0) throw new Error('图元缺少 POSITION。');
  const posVals = attrs[posIndex].values;
  const vertexCount = posVals.length / 3;
  let rawIndices: Uint32Array;
  if (prim.indices !== undefined) rawIndices = readIndices(json, binView, prim.indices);
  else {
    rawIndices = new Uint32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) rawIndices[i] = i;
  }
  const rawTriangles = Math.floor(rawIndices.length / 3);
  const worldPositions = new Float32Array(vertexCount * 3);
  const finite = new Uint8Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    const x = posVals[i * 3], y = posVals[i * 3 + 1], z = posVals[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    const p = transformPoint(matrix, x, y, z);
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) continue;
    worldPositions[i * 3] = p[0];
    worldPositions[i * 3 + 1] = p[1];
    worldPositions[i * 3 + 2] = p[2];
    finite[i] = 1;
  }
  const validTriangles = new Uint32Array(rawTriangles * 3);
  let validCount = 0;
  for (let t = 0; t < rawTriangles; t++) {
    const ia = rawIndices[t * 3], ib = rawIndices[t * 3 + 1], ic = rawIndices[t * 3 + 2];
    if (ia >= vertexCount || ib >= vertexCount || ic >= vertexCount) continue;
    if (ia === ib || ib === ic || ia === ic) continue;
    if (!finite[ia] || !finite[ib] || !finite[ic]) continue;
    const ax = worldPositions[ia * 3], ay = worldPositions[ia * 3 + 1], az = worldPositions[ia * 3 + 2];
    const bx = worldPositions[ib * 3], by = worldPositions[ib * 3 + 1], bz = worldPositions[ib * 3 + 2];
    const cx = worldPositions[ic * 3], cy = worldPositions[ic * 3 + 1], cz = worldPositions[ic * 3 + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    if (!(nx * nx + ny * ny + nz * nz > 0)) continue;
    validTriangles[validCount * 3] = ia;
    validTriangles[validCount * 3 + 1] = ib;
    validTriangles[validCount * 3 + 2] = ic;
    validCount += 1;
  }
  return { attrs, posIndex, rawTriangles, validTriangles: validTriangles.subarray(0, validCount * 3), validCount };
}

function compactFromTriangles(attrs: Attr[], posIndex: number, vertexCount: number, tri: Uint32Array): Geom {
  const remap = new Int32Array(vertexCount).fill(-1);
  let newCount = 0;
  for (let i = 0; i < tri.length; i++) {
    const v = tri[i];
    if (remap[v] < 0) remap[v] = newCount++;
  }
  const outAttrs = attrs.map(a => {
    const values = new Float32Array(newCount * a.comps);
    for (let oldV = 0; oldV < vertexCount; oldV++) {
      const nv = remap[oldV];
      if (nv < 0) continue;
      for (let c = 0; c < a.comps; c++) values[nv * a.comps + c] = a.values[oldV * a.comps + c];
    }
    return { name: a.name, comps: a.comps, values };
  });
  const indices = new Uint32Array(tri.length);
  for (let i = 0; i < tri.length; i++) indices[i] = remap[tri[i]];
  return { attrs: outAttrs, posIndex, indices, vertexCount: newCount };
}

function triangleArea2(p: Float32Array, a: number, b: number, c: number): number {
  const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
  const bx = p[b * 3], by = p[b * 3 + 1], bz = p[b * 3 + 2];
  const cx = p[c * 3], cy = p[c * 3 + 1], cz = p[c * 3 + 2];
  const ux = bx - ax, uy = by - ay, uz = bz - az;
  const vx = cx - ax, vy = cy - ay, vz = cz - az;
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  return nx * nx + ny * ny + nz * nz;
}

function splitGeometry(g: Geom, targetFaces: number): Geom {
  const oldFaces = g.indices.length / 3;
  if (targetFaces <= oldFaces) return g;
  const splits = Math.ceil((targetFaces - oldFaces) / 2);
  const maxV = g.vertexCount + splits;
  const attrs = g.attrs.map(a => {
    const values = new Float32Array(maxV * a.comps);
    values.set(a.values);
    return { name: a.name, comps: a.comps, values };
  });
  const pos = attrs[g.posIndex].values;
  const maxFaces = oldFaces + splits * 2;
  const idx = new Uint32Array(maxFaces * 3);
  idx.set(g.indices);
  let vertexCount = g.vertexCount;
  const heapA = new Float64Array(maxFaces + 1);
  const heapS = new Int32Array(maxFaces + 1);
  let heapSize = 0;
  const push = (area: number, slot: number) => {
    if (!(area > 0)) return;
    if (heapSize >= maxFaces) return;
    let posH = ++heapSize;
    while (posH > 1) {
      const parent = posH >> 1;
      if (heapA[parent] >= area) break;
      heapA[posH] = heapA[parent];
      heapS[posH] = heapS[parent];
      posH = parent;
    }
    heapA[posH] = area;
    heapS[posH] = slot;
  };
  const pop = (): { area: number; slot: number } | null => {
    if (heapSize === 0) return null;
    const topA = heapA[1], topS = heapS[1];
    const lastA = heapA[heapSize], lastS = heapS[heapSize];
    heapSize -= 1;
    if (heapSize > 0) {
      let posH = 1;
      while (true) {
        let child = posH * 2;
        if (child > heapSize) break;
        if (child + 1 <= heapSize && heapA[child + 1] > heapA[child]) child += 1;
        if (heapA[child] <= lastA) break;
        heapA[posH] = heapA[child];
        heapS[posH] = heapS[child];
        posH = child;
      }
      heapA[posH] = lastA;
      heapS[posH] = lastS;
    }
    return { area: topA, slot: topS };
  };
  let faceCount = oldFaces;
  for (let slot = 0; slot < oldFaces; slot++) {
    push(triangleArea2(pos, idx[slot * 3], idx[slot * 3 + 1], idx[slot * 3 + 2]), slot);
  }
  while (faceCount < targetFaces && heapSize > 0 && faceCount + 2 <= maxFaces) {
    const top = pop();
    if (!top) break;
    const slot = top.slot;
    const a = idx[slot * 3], b = idx[slot * 3 + 1], c = idx[slot * 3 + 2];
    const nv = vertexCount;
    for (const attr of attrs) {
      const comps = attr.comps;
      for (let k = 0; k < comps; k++) {
        attr.values[nv * comps + k] = (attr.values[a * comps + k] + attr.values[b * comps + k] + attr.values[c * comps + k]) / 3;
      }
    }
    vertexCount += 1;
    idx[slot * 3] = a; idx[slot * 3 + 1] = b; idx[slot * 3 + 2] = nv;
    const s1 = faceCount;
    idx[s1 * 3] = b; idx[s1 * 3 + 1] = c; idx[s1 * 3 + 2] = nv;
    const s2 = faceCount + 1;
    idx[s2 * 3] = c; idx[s2 * 3 + 1] = a; idx[s2 * 3 + 2] = nv;
    faceCount += 2;
    push(triangleArea2(pos, a, b, nv), slot);
    push(triangleArea2(pos, b, c, nv), s1);
    push(triangleArea2(pos, c, a, nv), s2);
  }
  const finalAttrs = attrs.map(attr => ({ name: attr.name, comps: attr.comps, values: attr.values.slice(0, vertexCount * attr.comps) }));
  const finalIdx = idx.slice(0, faceCount * 3);
  return { attrs: finalAttrs, posIndex: g.posIndex, indices: finalIdx, vertexCount };
}

interface MeshoptSimplifierApi {
  ready: Promise<unknown>;
  simplify(indices: Uint32Array, positions: Float32Array, stride: number, targetIndexCount: number, targetError: number, flags?: string[]): [Uint32Array, number];
}
const meshopt = MeshoptSimplifier as unknown as MeshoptSimplifierApi;

async function simplifyGeometry(g: Geom, targetFaces: number): Promise<Geom> {
  const targetIndexCount = Math.floor(Math.max(3, targetFaces * 3) / 3) * 3;
  if (targetIndexCount >= g.indices.length) return g;
  await meshopt.ready;
  const pos = g.attrs[g.posIndex].values;
  const run = (error: number): Uint32Array => {
    const [out] = meshopt.simplify(new Uint32Array(g.indices), new Float32Array(pos), 3, targetIndexCount, error, undefined);
    return out;
  };
  let out = run(0.05);
  if (out.length > targetIndexCount) {
    const retry = run(1.0);
    if (retry.length < out.length) out = retry;
  }
  const kept = new Uint32Array(out.length);
  let keptTris = 0;
  for (let i = 0; i + 2 < out.length; i += 3) {
    const a = out[i], b = out[i + 1], c = out[i + 2];
    if (a >= g.vertexCount || b >= g.vertexCount || c >= g.vertexCount) continue;
    if (a === b || b === c || a === c) continue;
    if (!(triangleArea2(pos, a, b, c) > 0)) continue;
    kept[keptTris * 3] = a;
    kept[keptTris * 3 + 1] = b;
    kept[keptTris * 3 + 2] = c;
    keptTris += 1;
  }
  if (keptTris === 0) throw new Error('减面后没有剩余有效三角面。');
  return compactFromTriangles(g.attrs, g.posIndex, g.vertexCount, kept.subarray(0, keptTris * 3));
}

function finalizeGeometry(geom: Geom, matrix: Mat4): { geom: Geom; faces: number } {
  const pos = geom.attrs[geom.posIndex].values;
  const vc = geom.vertexCount;
  const worldPositions = new Float32Array(vc * 3);
  const finite = new Uint8Array(vc);
  for (let i = 0; i < vc; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    const p = transformPoint(matrix, x, y, z);
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) continue;
    worldPositions[i * 3] = p[0];
    worldPositions[i * 3 + 1] = p[1];
    worldPositions[i * 3 + 2] = p[2];
    finite[i] = 1;
  }
  const rawFaces = geom.indices.length / 3;
  if (vc === 0 || rawFaces === 0) throw new Error('编辑后几何为空。');
  const kept = new Uint32Array(geom.indices.length);
  let keptFaces = 0;
  for (let t = 0; t < rawFaces; t++) {
    const a = geom.indices[t * 3], b = geom.indices[t * 3 + 1], c = geom.indices[t * 3 + 2];
    if (!finite[a] || !finite[b] || !finite[c] || a === b || b === c || a === c) continue;
    const ax = worldPositions[a * 3], ay = worldPositions[a * 3 + 1], az = worldPositions[a * 3 + 2];
    const bx = worldPositions[b * 3], by = worldPositions[b * 3 + 1], bz = worldPositions[b * 3 + 2];
    const cx = worldPositions[c * 3], cy = worldPositions[c * 3 + 1], cz = worldPositions[c * 3 + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    if (!(nx * nx + ny * ny + nz * nz > 0)) continue;
    kept[keptFaces * 3] = a;
    kept[keptFaces * 3 + 1] = b;
    kept[keptFaces * 3 + 2] = c;
    keptFaces += 1;
  }
  if (keptFaces === 0) throw new Error('编辑后没有有效三角面。');
  if (keptFaces === rawFaces) return { geom, faces: keptFaces };
  return { geom: compactFromTriangles(geom.attrs, geom.posIndex, vc, kept.subarray(0, keptFaces * 3)), faces: keptFaces };
}

function allocateProportional(weights: number[], total: number, mode: 'increase' | 'decrease'): number[] {
  const sum = weights.reduce((s, v) => s + v, 0);
  if (sum <= 0) throw new Error('选区没有有效面，无法分配目标面数。');
  if (mode === 'increase') {
    const add = total - sum;
    const raw = weights.map(w => add * w / sum);
    const base = raw.map(Math.floor);
    let rem = add - base.reduce((s, v) => s + v, 0);
    const order = weights.map((_, i) => i).sort((a, b) => (raw[b] - base[b]) - (raw[a] - base[a]) || weights[b] - weights[a]);
    for (let k = 0; k < order.length && rem > 0; k++) { base[order[k]] += 1; rem -= 1; }
    return weights.map((w, i) => w + base[i]);
  }
  const nonzero = weights.filter(w => w > 0).length;
  const minEach = total >= nonzero ? 1 : 0;
  const budget = total - minEach * nonzero;
  const raw = weights.map(w => w > 0 ? budget * w / sum : 0);
  const out = weights.map((w, i) => w > 0 ? Math.max(minEach, Math.min(w, Math.floor(raw[i]))) : 0);
  let cur = out.reduce((s, v) => s + v, 0);
  const order = weights.map((_, i) => i).sort((a, b) => (raw[b] - out[b]) - (raw[a] - out[a]) || weights[b] - weights[a]);
  while (cur < total) {
    let changed = false;
    for (const i of order) {
      if (cur >= total) break;
      if (weights[i] > 0 && out[i] < weights[i]) { out[i] += 1; cur += 1; changed = true; }
    }
    if (!changed) break;
  }
  while (cur > total) {
    let changed = false;
    for (const i of order) {
      if (cur <= total) break;
      if (out[i] > minEach) { out[i] -= 1; cur -= 1; changed = true; }
    }
    if (!changed) break;
  }
  return out;
}

// Even increments for centroid split; returns per-primitive split counts (each adds 2 faces).
function allocateSplits(weights: number[], totalSplits: number): number[] {
  const sum = weights.reduce((s, v) => s + v, 0);
  if (sum <= 0 || totalSplits <= 0) return weights.map(() => 0);
  const raw = weights.map(w => totalSplits * w / sum);
  const base = raw.map(Math.floor);
  let rem = totalSplits - base.reduce((s, v) => s + v, 0);
  const order = weights.map((_, i) => i).sort((a, b) => (raw[b] - base[b]) - (raw[a] - base[a]) || weights[b] - weights[a]);
  for (let k = 0; k < order.length && rem > 0; k++) { base[order[k]] += 1; rem -= 1; }
  return base;
}

type Builder = { chunks: Uint8Array[]; length: number; maxBytes: number };

function createBuilder(bin: Uint8Array, maxBytes: number): Builder {
  const pad = (4 - (bin.byteLength % 4)) % 4;
  const base = new Uint8Array(bin.byteLength + pad);
  base.set(bin);
  return { chunks: [base], length: base.length, maxBytes };
}

function appendBytes(builder: Builder, data: Uint8Array): number {
  const pad = (4 - (builder.length % 4)) % 4;
  if (pad) {
    builder.chunks.push(new Uint8Array(pad));
    builder.length += pad;
  }
  if (builder.length + data.byteLength > builder.maxBytes) throw new Error('编辑结果超过本机文件与内存上限。');
  const offset = builder.length;
  builder.chunks.push(data);
  builder.length += data.byteLength;
  return offset;
}

function concatBuilder(builder: Builder): Uint8Array {
  const out = new Uint8Array(builder.length);
  let cursor = 0;
  for (const chunk of builder.chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

function addBufferView(json: Json, builder: Builder, data: Uint8Array, target?: number): number {
  if (!Array.isArray(json.bufferViews)) json.bufferViews = [];
  const byteOffset = appendBytes(builder, data);
  const view: Json = { buffer: 0, byteOffset, byteLength: data.byteLength };
  if (target !== undefined) view.target = target;
  const index = json.bufferViews.length;
  json.bufferViews.push(view);
  return index;
}

function addAccessor(json: Json, builder: Builder, data: Uint8Array, spec: Json, target?: number): number {
  if (!Array.isArray(json.accessors)) json.accessors = [];
  const bufferView = addBufferView(json, builder, data, target);
  const accessor: Json = { bufferView, componentType: spec.componentType, count: spec.count, type: spec.type };
  if (spec.min) accessor.min = spec.min;
  if (spec.max) accessor.max = spec.max;
  const index = json.accessors.length;
  json.accessors.push(accessor);
  return index;
}

function floatBytes(values: Float32Array): Uint8Array {
  return new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
}

function writeGeometryAccessors(json: Json, builder: Builder, geom: Geom): { attributes: Record<string, number>; indices: number; vertexCount: number; faces: number } {
  const attributes: Record<string, number> = {};
  for (const attr of geom.attrs) {
    let values = attr.values;
    if (attr.name === 'NORMAL' || attr.name === 'TANGENT') {
      const copy = new Float32Array(values);
      const count = geom.vertexCount;
      for (let i = 0; i < count; i++) {
        const base = i * attr.comps;
        const len = Math.hypot(copy[base], copy[base + 1], copy[base + 2]);
        if (len > 0) {
          copy[base] /= len; copy[base + 1] /= len; copy[base + 2] /= len;
        }
      }
      values = copy;
    }
    const type = attr.comps === 2 ? 'VEC2' : attr.comps === 3 ? 'VEC3' : 'VEC4';
    const spec: Json = { componentType: 5126, count: geom.vertexCount, type };
    if (attr.name === 'POSITION') {
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < geom.vertexCount; i++) {
        for (let c = 0; c < 3; c++) {
          const v = values[i * 3 + c];
          if (v < min[c]) min[c] = v;
          if (v > max[c]) max[c] = v;
        }
      }
      spec.min = min;
      spec.max = max;
    }
    attributes[attr.name] = addAccessor(json, builder, floatBytes(values), spec, 34962);
  }
  const idxBytes = new Uint8Array(geom.indices.buffer, geom.indices.byteOffset, geom.indices.byteLength);
  const indices = addAccessor(json, builder, idxBytes, { componentType: 5125, count: geom.indices.length, type: 'SCALAR' }, 34963);
  return { attributes, indices, vertexCount: geom.vertexCount, faces: geom.indices.length / 3 };
}

function applyMaterialPatch(json: Json, mat: Json, patch: AssetMeshPatch): void {
  const pbr: Json = isObj(mat.pbrMetallicRoughness) ? mat.pbrMetallicRoughness : (mat.pbrMetallicRoughness = {});
  pbr.roughnessFactor = patch.roughness;
  pbr.metallicFactor = patch.metalness;
  if (patch.color !== undefined) {
    const rgb = parseHexColor(patch.color);
    if (!rgb) throw new Error('颜色必须为 #rrggbb 格式。');
    pbr.baseColorFactor = [rgb[0], rgb[1], rgb[2], 1];
  }
  const extensions: Json = isObj(mat.extensions) ? mat.extensions : (mat.extensions = {});
  const clearcoat: Json = isObj(extensions.KHR_materials_clearcoat) ? extensions.KHR_materials_clearcoat : (extensions.KHR_materials_clearcoat = {});
  clearcoat.clearcoatFactor = patch.clearcoat;
  if (!Array.isArray(json.extensionsUsed)) json.extensionsUsed = [];
  if (!json.extensionsUsed.includes('KHR_materials_clearcoat')) json.extensionsUsed.push('KHR_materials_clearcoat');
}

function cloneAndPatchMaterials(json: Json, mesh: Json, patch: AssetMeshPatch): void {
  if (!Array.isArray(json.materials)) json.materials = [];
  const map = new Map<number, number>();
  let defaultIndex: number | undefined;
  for (const rawPrim of arr(mesh.primitives)) {
    if (!isObj(rawPrim)) continue;
    const oldIndex = asInt(rawPrim.material);
    const key = oldIndex !== undefined && isObj(json.materials[oldIndex]) ? oldIndex : -1;
    const existing = map.get(key);
    if (existing !== undefined) {
      rawPrim.material = existing;
      continue;
    }
    const base = key >= 0 ? cloneJson(json.materials[key]) : {};
    applyMaterialPatch(json, base, patch);
    const newIndex = json.materials.length;
    json.materials.push(base);
    map.set(key, newIndex);
    if (key === -1) defaultIndex = newIndex;
    rawPrim.material = newIndex;
  }
}

type BoxFace = { n: [number, number, number]; corners: [number, number, number][] };

function buildBoxGeometry(add: AssetMeshAddition): { positions: Float32Array; normals: Float32Array; indices: Uint16Array } {
  const [sx, sy, sz] = add.size;
  const [cx, cy, cz] = add.position;
  const hx = sx / 2, hy = sy / 2, hz = sz / 2;
  const faces: BoxFace[] = [
    { n: [1, 0, 0], corners: [[hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz], [hx, -hy, hz]] },
    { n: [-1, 0, 0], corners: [[-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz], [-hx, -hy, -hz]] },
    { n: [0, 1, 0], corners: [[-hx, hy, -hz], [hx, hy, -hz], [hx, hy, hz], [-hx, hy, hz]] },
    { n: [0, -1, 0], corners: [[-hx, -hy, hz], [hx, -hy, hz], [hx, -hy, -hz], [-hx, -hy, -hz]] },
    { n: [0, 0, 1], corners: [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]] },
    { n: [0, 0, -1], corners: [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]] },
  ];
  const positions = new Float32Array(24 * 3);
  const normals = new Float32Array(24 * 3);
  const indices = new Uint16Array(36);
  let vi = 0, ii = 0;
  for (const face of faces) {
    const base = vi;
    for (const corner of face.corners) {
      positions[vi * 3] = corner[0] + cx;
      positions[vi * 3 + 1] = corner[1] + cy;
      positions[vi * 3 + 2] = corner[2] + cz;
      normals[vi * 3] = face.n[0];
      normals[vi * 3 + 1] = face.n[1];
      normals[vi * 3 + 2] = face.n[2];
      vi += 1;
    }
    const p0 = positions.subarray(base * 3, base * 3 + 3);
    const p1 = positions.subarray((base + 1) * 3, (base + 1) * 3 + 3);
    const p2 = positions.subarray((base + 2) * 3, (base + 2) * 3 + 3);
    const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const flip = nx * face.n[0] + ny * face.n[1] + nz * face.n[2] < 0;
    const quad = flip
      ? [base, base + 2, base + 1, base, base + 3, base + 2]
      : [base, base + 1, base + 2, base, base + 2, base + 3];
    for (const q of quad) indices[ii++] = q;
  }
  return { positions, normals, indices };
}

function addBoxPart(json: Json, builder: Builder, add: AssetMeshAddition): number {
  const rgb = parseHexColor(add.color);
  if (!rgb) throw new Error('新增部件颜色必须为 #rrggbb 格式。');
  if (!Array.isArray(json.nodes)) json.nodes = [];
  if (!Array.isArray(json.meshes)) json.meshes = [];
  if (!Array.isArray(json.materials)) json.materials = [];
  if (!Array.isArray(json.accessors)) json.accessors = [];
  if (!Array.isArray(json.bufferViews)) json.bufferViews = [];
  if (json.nodes.length === 0 && json.meshes.length > 0) {
    json.nodes = json.meshes.map((mesh: Json, i: number) => ({ mesh: i, name: typeof mesh?.name === 'string' ? mesh.name : 'part-' + i }));
    json.scenes = [{ nodes: json.nodes.map((_: unknown, i: number) => i) }];
    json.scene = 0;
  }
  const box = buildBoxGeometry(add);
  const posAccessor = addAccessor(json, builder, floatBytes(box.positions), {
    componentType: 5126, count: 24, type: 'VEC3',
    min: [add.position[0] - add.size[0] / 2, add.position[1] - add.size[1] / 2, add.position[2] - add.size[2] / 2],
    max: [add.position[0] + add.size[0] / 2, add.position[1] + add.size[1] / 2, add.position[2] + add.size[2] / 2],
  }, 34962);
  const normAccessor = addAccessor(json, builder, floatBytes(box.normals), { componentType: 5126, count: 24, type: 'VEC3' }, 34962);
  const idxAccessor = addAccessor(json, builder, new Uint8Array(box.indices.buffer, box.indices.byteOffset, box.indices.byteLength), {
    componentType: 5123, count: 36, type: 'SCALAR',
  }, 34963);
  const materialIndex = json.materials.length;
  json.materials.push({
    name: add.name,
    doubleSided: true,
    pbrMetallicRoughness: { baseColorFactor: [rgb[0], rgb[1], rgb[2], 1], roughnessFactor: 0.6, metallicFactor: 0 },
  });
  const meshIndex = json.meshes.length;
  json.meshes.push({
    name: add.name,
    primitives: [{ attributes: { POSITION: posAccessor, NORMAL: normAccessor }, indices: idxAccessor, material: materialIndex, mode: 4 }],
  });
  const nodeIndex = json.nodes.length;
  json.nodes.push({ name: add.name, mesh: meshIndex });
  if (!Array.isArray(json.scenes) || json.scenes.length === 0) {
    json.scenes = [{ nodes: [] }];
    json.scene = 0;
  }
  const sceneIndex = asInt(json.scene) ?? 0;
  const scene = isObj(json.scenes[sceneIndex]) ? json.scenes[sceneIndex] : (json.scenes[0] = isObj(json.scenes[0]) ? json.scenes[0] : { nodes: [] });
  if (!Array.isArray(scene.nodes)) scene.nodes = [];
  scene.nodes.push(nodeIndex);
  return meshIndex;
}

function validatePatch(patch: AssetMeshPatch): { target: number | undefined; note: string } {
  if (!Array.isArray(patch.indices)) throw new Error('选区索引必须为数组。');
  for (let i = 0; i < patch.indices.length; i++) {
    if (!Number.isInteger(patch.indices[i]) || patch.indices[i] < 0) throw new Error('选区索引必须为非负整数。');
  }
  for (const [label, value] of [['roughness', patch.roughness], ['metalness', patch.metalness], ['clearcoat', patch.clearcoat]] as const) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error(label + ' 必须在 0 到 1 之间。');
  }
  if (patch.color !== undefined && !parseHexColor(patch.color)) throw new Error('颜色必须为 #rrggbb 格式。');
  if (patch.targetFaces !== undefined) {
    if (!Number.isInteger(patch.targetFaces) || patch.targetFaces < 1) throw new Error('目标面数必须为正整数。');
  }
  const hasP = patch.pixels !== undefined;
  const hasRatio = patch.ratio !== undefined;
  if (patch.targetFaces === undefined && (hasP || hasRatio)) {
    if (!hasP || !hasRatio) throw new Error('使用面素比目标时必须同时提供原图像素 P 与面素比 F/P。');
    if (typeof patch.pixels !== 'number' || !Number.isFinite(patch.pixels) || patch.pixels <= 0) throw new Error('原图像素 P 必须为正数。');
    if (typeof patch.ratio !== 'number' || !Number.isFinite(patch.ratio) || patch.ratio <= 0) throw new Error('面素比 F/P 必须为正数。');
    if (patch.ratio > ASSET_MESH_LIMITS.maxLocalRatio) throw new Error('局部参考目标面素比上限为 ' + ASSET_MESH_LIMITS.maxLocalRatio + '。');
  }
  let target: number | undefined;
  if (patch.targetFaces !== undefined) target = patch.targetFaces;
  else if (hasP && hasRatio) target = Math.max(1, Math.round((patch.pixels as number) * (patch.ratio as number)));
  return { target, note: '' };
}

function validateAddition(add: AssetMeshAddition): void {
  if (typeof add.name !== 'string' || !add.name.trim()) throw new Error('新增部件名称不能为空。');
  if (add.name.length > 96) throw new Error('新增部件名称过长。');
  if (!Array.isArray(add.size) || add.size.length !== 3 || add.size.some(v => typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) {
    throw new Error('新增部件尺寸必须为三个正数（米）。');
  }
  if (!Array.isArray(add.position) || add.position.length !== 3 || add.position.some(v => typeof v !== 'number' || !Number.isFinite(v))) {
    throw new Error('新增部件位置必须为三个有限数（米）。');
  }
  if (!parseHexColor(add.color)) throw new Error('新增部件颜色必须为 #rrggbb 格式。');
}

function writeGlb(json: Json, bin: Uint8Array): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const total = 12 + 8 + jsonBytes.length + jsonPad + 8 + bin.byteLength + binPad;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  let offset = 12;
  view.setUint32(offset, jsonBytes.length + jsonPad, true);
  view.setUint32(offset + 4, 0x4e4f534a, true);
  offset += 8;
  out.set(jsonBytes, offset);
  out.fill(0x20, offset + jsonBytes.length, offset + jsonBytes.length + jsonPad);
  offset += jsonBytes.length + jsonPad;
  view.setUint32(offset, bin.byteLength + binPad, true);
  view.setUint32(offset + 4, 0x004e4942, true);
  offset += 8;
  out.set(bin, offset);
  out.fill(0, offset + bin.byteLength, offset + bin.byteLength + binPad);
  return out;
}

export async function editAssetMesh(request: AssetMeshRequest): Promise<AssetMeshResult> {
  if (!request || !(request.bytes instanceof Uint8Array)) throw new Error('缺少 GLB 二进制数据。');
  const bytes = request.bytes;
  if (bytes.byteLength > ASSET_MESH_LIMITS.maxInputBytes) throw new Error('GLB 文件超过本机编辑上限 64 MiB。');
  const patch = request.patch;
  const add = request.add;
  if (!patch && !add) throw new Error('缺少面数、材质或新增部件编辑操作。');

  let targetRequested: number | undefined;
  if (patch) targetRequested = validatePatch(patch).target;
  if (add) validateAddition(add);

  const { json, bin } = readGlb(bytes);
  validateStaticGlb(json);
  const parts = scanParts(json);
  if (parts.length === 0) throw new Error('GLB 没有可编辑的三角网格部件。');
  const projection = parseProjectionGlb(bytes, { maxBytes: ASSET_MESH_LIMITS.maxInputBytes });
  if (projection.parts.length !== parts.length) throw new Error('活动场景部件数量与投影解析不一致，已拒绝编辑。');
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i], b = projection.parts[i];
    if (!b || a.rawTriangles !== b.triangles || a.name !== b.name) {
      throw new Error('活动场景部件顺序与投影解析不一致，已拒绝编辑。');
    }
  }
  const binView = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const builder = createBuilder(bin, ASSET_MESH_LIMITS.maxOutputBytes);
  const notes: string[] = [];
  let before = 0;
  let after = 0;
  let selected: number[] = [];
  let sceneRawBefore = parts.reduce((s, p) => s + p.rawTriangles, 0);
  let sceneRawAfter = sceneRawBefore;
  let selectedRawBefore = 0;
  const boxFaces = add ? 12 : 0;

  if (patch) {
    selected = [...new Set(patch.indices)].sort((a, b) => a - b);
    if (selected.length === 0) throw new Error('请至少选择一个部件。');
    for (const idx of selected) {
      if (idx >= parts.length) throw new Error('选区超出范围：部件索引 ' + idx + '（共 ' + parts.length + ' 个部件）。');
    }
    selectedRawBefore = selected.reduce((s, i) => s + parts[i].rawTriangles, 0);
    before = selected.reduce((s, i) => s + (projection.parts[i]?.validTriangles ?? 0), 0);
    after = before;
    let target = targetRequested;
    let geometryHandled = false;
    if (target !== undefined) {
      const requested = target;
      if (target > before + ASSET_MESH_LIMITS.maxEditDelta) {
        target = before + ASSET_MESH_LIMITS.maxEditDelta;
        notes.push('受单次增量上限 ' + ASSET_MESH_LIMITS.maxEditDelta + ' 面限制，目标由 ' + requested + ' 调整为 ' + target);
      } else if (target < before - ASSET_MESH_LIMITS.maxEditDelta) {
        target = before - ASSET_MESH_LIMITS.maxEditDelta;
        notes.push('受单次编辑变化上限 ' + ASSET_MESH_LIMITS.maxEditDelta + ' 面限制，目标由 ' + requested + ' 调整为 ' + target);
      }
      const unselectedRaw = sceneRawBefore - selectedRawBefore;
      const maxSelectedForScene = ASSET_MESH_LIMITS.maxSceneFaces - unselectedRaw - boxFaces;
      if (target > maxSelectedForScene) {
        target = maxSelectedForScene;
        notes.push('受全场景 ' + ASSET_MESH_LIMITS.maxSceneFaces + ' 面上限限制，选区目标调整为 ' + Math.max(0, target));
      }
      if (target > 0 && target < 1) target = 1;
      if (target > 0 && target !== before) {
        const activeSelected = selected.filter(i => (projection.parts[i]?.validTriangles ?? 0) > 0);
        if (activeSelected.length === 0) throw new Error('选区没有有效面，无法调整面数。');
        const partWeights = activeSelected.map(i => projection.parts[i].validTriangles);
        let partTargets: number[];
        if (target > before) {
          const addFaces = target - before;
          const totalSplits = Math.floor(addFaces / 2);
          if (totalSplits === 0) {
            notes.push('重心分裂每次增加 2 个面，当前目标仅增加 1 面，无法满足，保持 ' + before + ' 面');
            partTargets = partWeights.slice();
          } else {
            const splitAlloc = allocateSplits(partWeights, totalSplits);
            partTargets = partWeights.map((w, i) => w + splitAlloc[i] * 2);
            const plannedAfter = partTargets.reduce((s, v) => s + v, 0);
            if (plannedAfter !== target) notes.push('重心分裂按 2 面递增，选区目标由 ' + target + ' 调整为 ' + plannedAfter);
          }
        } else {
          partTargets = allocateProportional(partWeights, target, 'decrease');
        }
        let actualAfter = 0;
        for (let pi = 0; pi < activeSelected.length; pi++) {
          const partIndex = activeSelected[pi];
          const part = parts[partIndex];
          const partTargetValue = partTargets[pi];
          const mesh = isObj(arr(json.meshes)[part.meshIndex]) ? arr(json.meshes)[part.meshIndex] : undefined;
          if (!mesh) throw new Error('部件网格缺失。');
          const prims = arr(mesh.primitives);
          const primsGeom: PrimGeom[] = [];
          let partValidSum = 0;
          for (const rawPrim of prims) {
            const prim = isObj(rawPrim) ? rawPrim : undefined;
            if (!prim) throw new Error('图元无效。');
            const geom = readPrimitiveGeometry(json, binView, prim, part.matrix);
            primsGeom.push(geom);
            partValidSum += geom.validCount;
          }
          if (partValidSum !== projection.parts[partIndex].validTriangles) {
            throw new Error('选区部件有效面数与投影解析不一致，已拒绝编辑。');
          }
          const editedMesh = cloneJson(mesh);
          const editedPrims = arr(editedMesh.primitives);
          const activePrimIndexes = primsGeom.map((g, i) => g.validCount > 0 ? i : -1).filter(i => i >= 0);
          const primWeights = activePrimIndexes.map(i => primsGeom[i].validCount);
          let primTargets: number[];
          if (partTargetValue > partValidSum) {
            const splits = Math.floor((partTargetValue - partValidSum) / 2);
            const alloc = allocateSplits(primWeights, splits);
            primTargets = primWeights.map((w, i) => w + alloc[i] * 2);
          } else if (partTargetValue < partValidSum) {
            primTargets = allocateProportional(primWeights, partTargetValue, 'decrease');
          } else {
            primTargets = primWeights.slice();
          }
          let partActual = 0;
          for (const g of primsGeom) if (g.validCount === 0) partActual += 0;
          for (let k = 0; k < activePrimIndexes.length; k++) {
            const primIdx = activePrimIndexes[k];
            const src = primsGeom[primIdx];
            const primTargetValue = primTargets[k];
            if (primTargetValue === src.validCount) {
              partActual += src.validCount;
              continue;
            }
            let geom = compactFromTriangles(src.attrs, src.posIndex, src.attrs[src.posIndex].values.length / 3, src.validTriangles);
            if (primTargetValue > src.validCount) {
              geom = splitGeometry(geom, primTargetValue);
            } else {
              if (primTargetValue < 1) throw new Error('目标面数过低，无法保证每个图元保留有效三角面。');
              geom = await simplifyGeometry(geom, primTargetValue);
            }
            const finalized = finalizeGeometry(geom, part.matrix);
            const written = writeGeometryAccessors(json, builder, finalized.geom);
            const editedPrim = editedPrims[primIdx];
            if (!isObj(editedPrim)) throw new Error('图元无效。');
            editedPrim.attributes = written.attributes;
            editedPrim.indices = written.indices;
            editedPrim.mode = 4;
            partActual += finalized.faces;
          }
          actualAfter += partActual;
          cloneAndPatchMaterials(json, editedMesh, patch);
          const newMeshIndex = arr(json.meshes).length;
          arr(json.meshes).push(editedMesh);
          if (part.nodeIndex >= 0) {
            const node = arr(json.nodes)[part.nodeIndex];
            if (!isObj(node)) throw new Error('部件节点缺失。');
            node.mesh = newMeshIndex;
          } else {
            arr(json.meshes)[part.meshIndex] = editedMesh;
            arr(json.meshes).pop();
          }
        }
        geometryHandled = true;
        after = actualAfter;
        sceneRawAfter = sceneRawBefore - selectedRawBefore + after;
        if (after !== target) notes.push('目标 ' + target + ' 面，实际有效面 ' + after);
      }
    }
    if (!geometryHandled) {
      for (const partIndex of selected) {
        const part = parts[partIndex];
        const mesh = arr(json.meshes)[part.meshIndex];
        if (!isObj(mesh)) throw new Error('部件网格缺失。');
        const editedMesh = cloneJson(mesh);
        cloneAndPatchMaterials(json, editedMesh, patch);
        const newMeshIndex = arr(json.meshes).length;
        arr(json.meshes).push(editedMesh);
        if (part.nodeIndex >= 0) {
          const node = arr(json.nodes)[part.nodeIndex];
          if (!isObj(node)) throw new Error('部件节点缺失。');
          node.mesh = newMeshIndex;
        } else {
          arr(json.meshes)[part.meshIndex] = editedMesh;
          arr(json.meshes).pop();
        }
      }
    }
  }

  if (add) {
    sceneRawAfter += boxFaces;
    if (sceneRawAfter > ASSET_MESH_LIMITS.maxSceneFaces) {
      throw new Error('全场景面数将超过上限 ' + ASSET_MESH_LIMITS.maxSceneFaces + '，已拒绝。');
    }
    addBoxPart(json, builder, add);
    notes.push('新增长方体部件 ' + add.name + '（12 面）。');
  } else if (sceneRawAfter > ASSET_MESH_LIMITS.maxSceneFaces) {
    throw new Error('全场景面数超过上限 ' + ASSET_MESH_LIMITS.maxSceneFaces + '，已拒绝。');
  }

  delete json.masterAudit;
  delete json.faceDensity;
  delete json.densityGuide;
  const prevExtras = isObj(json.extras) ? json.extras : {};
  delete prevExtras.masterAudit;
  delete prevExtras.faceDensity;
  delete prevExtras.densityGuide;
  const prevMeta = isObj(prevExtras.assetMeshEdit) ? prevExtras.assetMeshEdit : undefined;
  prevExtras.assetMeshEdit = {
    tool: 'vmaker-asset-mesh-edit',
    version: 1,
    editCount: (asInt(prevMeta?.editCount) ?? 0) + 1,
    source: 'local-static-glb-edit',
    selected: selected,
    before,
    after,
    targetFaces: targetRequested ?? null,
    style: patch?.style ?? null,
    material: patch?.material ?? null,
    form: patch?.form ?? null,
    color: patch?.color ?? null,
    pixels: patch?.pixels ?? null,
    ratio: patch?.ratio ?? null,
    added: add ? { name: add.name.trim(), size: add.size, position: add.position, color: add.color, faces: 12 } : null,
    notes,
  };
  json.extras = prevExtras;
  if (!Array.isArray(json.buffers) || !isObj(json.buffers[0])) throw new Error('GLB 缓冲无效。');
  json.buffers[0].byteLength = builder.length;
  const outBin = concatBuilder(builder);
  const outBytes = writeGlb(json, outBin);
  if (outBytes.byteLength > ASSET_MESH_LIMITS.maxOutputBytes) throw new Error('编辑结果超过本机文件与内存上限。');
  const note = notes.join('；') || '已更新所选部件。';
  return { bytes: outBytes, before, after, note };
}
