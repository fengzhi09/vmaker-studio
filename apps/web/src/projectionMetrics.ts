import {
  MAX_AUDIT_GLB_BYTES,
  auditModelUrl,
  formatBytes,
  formatInteger,
  formatNumberSmart,
  parseGlbAudit,
  readAuditGlbResponse,
} from './masterAudit';

export const PROJECTION_MAX_GLB_BYTES = MAX_AUDIT_GLB_BYTES;
export const PROJECTION_MAX_VERTICES = 2_000_000;
export const PROJECTION_MAX_TRIANGLES = 2_000_000;
export const PROJECTION_DEFAULT_DIMENSION = 512;
export const PROJECTION_MAX_DIMENSION = 1024;
export const PROJECTION_FIT_PADDING = 0.05;
export const PROJECTION_MIN_DIMENSION = 32;

export const PROJECTION_LIMITS: readonly string[] = [
  '固定三个视角：正面 +Z、斜前（右前 35°、俯 20°）、侧面 +X；按模型世界包围盒正交适配（两侧各留 5% 边距），不做自动相机配准，也不与参考图对齐特征。',
  '屏幕投影密度 = 至少覆盖 1 个有效像素的不同有效三角面数 ÷ 实际覆盖可见像素数 × 10000（每万屏幕可见像素的可见面数）。只统计该视角深度光栅化后真正可见的面，受遮挡、共享边与测量分辨率影响；跨分辨率不可直接对比。',
  '参考图面素比与屏幕投影密度不同：参考图面素比 = 对应部件的整件有效三角面数（validTriangles，含背面）÷ 参考图上选定区域的原图像素（F ÷ P），每面原图像素（P ÷ F）与每万原图像素有效面为其换算；两者分母与测量对象不同，不能互相替代。',
  '几何覆盖不含透明、材质、颜色、贴图、光照与抗锯齿；按绑定姿态基础网格测量，不含蒙皮非绑定姿态、形变目标、动画、粒子或非三角图元。',
  '只读本地同源嵌入式 GLB：不加载外部缓冲与纹理，不调用 AI、不上传、不发起付费请求；本诊断不改变母版验收结论，也不能评定轮廓、比例或与原图的相似度。',
];

type JsonObject = Record<string, unknown>;
const asObject = (value: unknown): JsonObject | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const asArray = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const nonNegativeInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

function vec3(value: unknown): [number, number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 3) return undefined;
  const out = value.map(finiteNumber);
  return out.every(n => n !== undefined) ? out as [number, number, number] : undefined;
}

type Mat4 = [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number];
const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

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

function nodeMatrix(node: JsonObject): Mat4 {
  if (Array.isArray(node.matrix) && node.matrix.length === 16 && node.matrix.every(v => finiteNumber(v) !== undefined)) {
    return node.matrix as Mat4;
  }
  const t = vec3(node.translation) ?? [0, 0, 0];
  const qRaw = Array.isArray(node.rotation) && node.rotation.length === 4 && node.rotation.every(v => finiteNumber(v) !== undefined)
    ? node.rotation as [number, number, number, number] : [0, 0, 0, 1] as [number, number, number, number];
  const qLen = Math.hypot(qRaw[0], qRaw[1], qRaw[2], qRaw[3]) || 1;
  const x = qRaw[0] / qLen, y = qRaw[1] / qLen, z = qRaw[2] / qLen, w = qRaw[3] / qLen;
  const s = vec3(node.scale) ?? [1, 1, 1];
  const r00 = 1 - 2 * (y * y + z * z), r01 = 2 * (x * y - z * w), r02 = 2 * (x * z + y * w);
  const r10 = 2 * (x * y + z * w), r11 = 1 - 2 * (x * x + z * z), r12 = 2 * (y * z - x * w);
  const r20 = 2 * (x * z - y * w), r21 = 2 * (y * z + x * w), r22 = 1 - 2 * (x * x + y * y);
  // 列主序 T * R * S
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

function readGlbChunks(bytes: Uint8Array): { json: JsonObject; bin: Uint8Array | undefined } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let json: JsonObject | undefined;
  let bin: Uint8Array | undefined;
  while (offset + 8 <= bytes.byteLength) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + chunkLength;
    if (end > bytes.byteLength) break;
    if (!json && chunkType === 0x4e4f534a) {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(start, end)).replace(/\0+$/g, '').trim());
      const object = asObject(parsed);
      if (object) json = object;
    } else if (chunkType === 0x004e4942 && !bin) {
      bin = bytes.subarray(start, end);
    }
    offset = end;
  }
  if (!json) throw new Error('GLB 的 JSON 块无法解析。');
  return { json, bin };
}

function componentSize(componentType: number): number {
  if (componentType === 5121) return 1;
  if (componentType === 5123) return 2;
  if (componentType === 5125 || componentType === 5126) return 4;
  return 0;
}

type AccessorLayout = { start: number; stride: number; count: number; componentType: number };

function locateAccessor(
  json: JsonObject,
  binLength: number,
  accessorIndex: unknown,
  type: 'VEC3' | 'SCALAR',
  componentTypes: number[],
): AccessorLayout | { reason: string } {
  const accessors = asArray(json.accessors);
  const index = nonNegativeInt(accessorIndex);
  const accessor = index !== undefined ? asObject(accessors[index]) : undefined;
  if (!accessor) return { reason: '缺少访问器' };
  if (accessor.sparse) return { reason: '稀疏访问器不支持' };
  if (accessor.type !== type) return { reason: '访问器类型不是 ' + type };
  const componentType = nonNegativeInt(accessor.componentType);
  if (componentType === undefined || !componentTypes.includes(componentType)) return { reason: '访问器分量类型不支持' };
  const count = nonNegativeInt(accessor.count);
  if (count === undefined || count === 0) return { reason: '访问器为空' };
  const viewIndex = nonNegativeInt(accessor.bufferView);
  const bufferViews = asArray(json.bufferViews);
  const bufferView = viewIndex !== undefined ? asObject(bufferViews[viewIndex]) : undefined;
  if (!bufferView) return { reason: '缺少缓冲视图' };
  const bufferIndex = nonNegativeInt(bufferView.buffer);
  const buffer = bufferIndex !== undefined ? asObject(asArray(json.buffers)[bufferIndex]) : undefined;
  if (!buffer || typeof buffer.uri === 'string') return { reason: '数据不在内嵌缓冲中' };
  const viewOffset = nonNegativeInt(bufferView.byteOffset) ?? 0;
  const viewLength = nonNegativeInt(bufferView.byteLength);
  if (viewLength === undefined) return { reason: '缓冲视图长度无效' };
  const accessorOffset = nonNegativeInt(accessor.byteOffset) ?? 0;
  const comps = type === 'VEC3' ? 3 : 1;
  const elementBytes = componentSize(componentType) * comps;
  if (elementBytes === 0) return { reason: '分量类型不支持' };
  const strideRaw = nonNegativeInt(bufferView.byteStride);
  if (strideRaw !== undefined && strideRaw < elementBytes) return { reason: '缓冲视图步长无效' };
  const stride = strideRaw ?? elementBytes;
  const start = viewOffset + accessorOffset;
  const end = start + stride * (count - 1) + elementBytes;
  if (start < 0 || end > viewOffset + viewLength || end > binLength) return { reason: '数据越界' };
  return { start, stride, count, componentType };
}

export type ProjectionPart = {
  name: string;
  /** 该部件解析到的原始三角面数（含退化面）。 */
  triangles: number;
  /** 有效（非退化、索引与位置合法）三角面数。 */
  validTriangles: number;
};

export type ProjectionBounds = {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
};

export type ProjectionSceneSummary = {
  bytes: number;
  parts: number;
  vertices: number;
  rawTriangles: number;
  validTriangles: number;
  degenerateTriangles: number;
  invalidTriangles: number;
  skippedNonTrianglePrimitives: number;
  skippedUnsupportedPrimitives: number;
  meshInstances: number;
  materialCount: number;
  textureCount: number;
  animationCount: number;
  skinCount: number;
  notes: string[];
};

export type ProjectionScene = {
  positions: Float32Array;
  indices: Uint32Array;
  facePart: Uint32Array;
  referenced: Uint8Array;
  parts: ProjectionPart[];
  bounds: ProjectionBounds | null;
  summary: ProjectionSceneSummary;
};

export type ProjectionParseOptions = {
  maxBytes?: number;
  maxVertices?: number;
  maxTriangles?: number;
};

function cleanName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const flat = raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  return chars.length > 48 ? chars.slice(0, 48).join('') + '…' : flat;
}

/**
 * 解析本地嵌入式 GLB 的三角几何用于投影统计。
 * 先复用 masterAudit.parseGlbAudit 校验 GLB 结构、长度与大小上限；本函数只接受未压缩的
 * FLOAT VEC3 POSITION 三角图元，拒绝外部缓冲 uri 与压缩/量化/GPU 实例化扩展，
 * 按绑定姿态基础网格返回世界坐标几何（单位沿用 glTF 约定，未验证实物尺寸）。
 */
export function parseProjectionGlb(input: ArrayBuffer | Uint8Array, options: ProjectionParseOptions = {}): ProjectionScene {
  const maxBytes = options.maxBytes ?? PROJECTION_MAX_GLB_BYTES;
  const maxVertices = options.maxVertices ?? PROJECTION_MAX_VERTICES;
  const maxTriangles = options.maxTriangles ?? PROJECTION_MAX_TRIANGLES;
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const audit = parseGlbAudit(bytes, { maxBytes, maxDecodeVertices: maxVertices });
  const { json, bin } = readGlbChunks(bytes);

  const extensions = [...asArray(json.extensionsUsed), ...asArray(json.extensionsRequired)]
    .filter((value): value is string => typeof value === 'string');
  const blockedExtensions = [...new Set(extensions.filter(ext => /draco|meshopt|quantization|mesh_gpu_instancing/i.test(ext)))];
  if (blockedExtensions.length > 0) {
    throw new Error('GLB 使用了不支持的几何扩展（' + blockedExtensions.join('、') + '）；仅支持未压缩的本地嵌入式三角网格，未测量。');
  }
  for (const raw of asArray(json.buffers)) {
    const buffer = asObject(raw);
    if (buffer && typeof buffer.uri === 'string') {
      throw new Error('GLB 含外部缓冲引用（uri），已拒绝；仅支持本地嵌入式 GLB。');
    }
    if (buffer && (nonNegativeInt(buffer.byteOffset) ?? 0) !== 0) {
      throw new Error('GLB 内嵌缓冲偏移非零，不支持测量。');
    }
  }

  const nodes = asArray(json.nodes);
  const meshes = asArray(json.meshes);
  const scenes = asArray(json.scenes);
  const binLength = bin ? bin.byteLength : 0;
  const binView = bin ? new DataView(bin.buffer, bin.byteOffset, bin.byteLength) : undefined;

  const posChunks: Float32Array[] = [];
  const refChunks: Uint8Array[] = [];
  const indexChunks: Uint32Array[] = [];
  const partOfChunks: Uint32Array[] = [];
  const parts: ProjectionPart[] = [];
  let totalVertices = 0;
  let totalRawTris = 0;
  let totalValidTris = 0;
  let degenerateTriangles = 0;
  let invalidTriangles = 0;
  let skippedNonTrianglePrimitives = 0;
  let skippedUnsupportedPrimitives = 0;
  let meshInstances = 0;
  let hasMorph = false;
  let skinnedNode = false;
  const unsupportedReasons = new Set<string>();
  const unsupported = (reason: string) => {
    skippedUnsupportedPrimitives += 1;
    unsupportedReasons.add(reason);
  };

  const addMesh = (node: JsonObject | undefined, meshIndex: number, matrix: Mat4) => {
    const mesh = asObject(meshes[meshIndex]);
    if (!mesh) return;
    meshInstances += 1;
    if (node && node.skin !== undefined) skinnedNode = true;
    const nodeName = cleanName(node?.name);
    const meshName = cleanName(mesh.name);
    const name = nodeName || meshName || '部件 ' + meshInstances;
    let partIndex = -1;
    const ensurePart = (): number => {
      if (partIndex < 0) {
        partIndex = parts.length;
        parts.push({ name, triangles: 0, validTriangles: 0 });
      }
      return partIndex;
    };

    for (const rawPrimitive of asArray(mesh.primitives)) {
      const primitive = asObject(rawPrimitive);
      if (!primitive) continue;
      const mode = nonNegativeInt(primitive.mode) ?? 4;
      if (mode !== 4 && mode !== 5 && mode !== 6) {
        skippedNonTrianglePrimitives += 1;
        continue;
      }
      if (Array.isArray(primitive.targets) && primitive.targets.length > 0) hasMorph = true;
      if (!bin || !binView) {
        unsupported('缺少内嵌二进制缓冲');
        continue;
      }
      const attributes = asObject(primitive.attributes);
      const pos = locateAccessor(json, binLength, attributes?.POSITION, 'VEC3', [5126]);
      if ('reason' in pos) {
        unsupported('位置访问器：' + pos.reason);
        continue;
      }
      if (totalVertices + pos.count > maxVertices) {
        throw new Error('顶点数超过本机测量上限 ' + formatInteger(maxVertices) + '；未降采样，未测量。');
      }
      let idxLayout: AccessorLayout | undefined;
      if (primitive.indices !== undefined) {
        const idx = locateAccessor(json, binLength, primitive.indices, 'SCALAR', [5121, 5123, 5125]);
        if ('reason' in idx) {
          unsupported('索引访问器：' + idx.reason);
          continue;
        }
        idxLayout = idx;
      }
      const vertexCount = pos.count;
      const indexCount = idxLayout ? idxLayout.count : vertexCount;
      const rawTriCount = mode === 4 ? Math.floor(indexCount / 3) : Math.max(0, indexCount - 2);
      if (rawTriCount === 0) {
        unsupported('图元不含完整三角形');
        continue;
      }
      if (totalRawTris + rawTriCount > maxTriangles) {
        throw new Error('三角面数超过本机测量上限 ' + formatInteger(maxTriangles) + '；未降采样，未测量。');
      }

      let indexData: Uint32Array | undefined;
      if (idxLayout) {
        indexData = new Uint32Array(indexCount);
        const { start, stride, componentType } = idxLayout;
        for (let i = 0; i < indexCount; i++) {
          const off = start + i * stride;
          indexData[i] = componentType === 5121
            ? binView.getUint8(off)
            : componentType === 5123
              ? binView.getUint16(off, true)
              : binView.getUint32(off, true);
        }
      }

      const worldPositions = new Float32Array(vertexCount * 3);
      const finite = new Uint8Array(vertexCount);
      const pStart = pos.start;
      const pStride = pos.stride;
      for (let i = 0; i < vertexCount; i++) {
        const off = pStart + i * pStride;
        const x = binView.getFloat32(off, true);
        const y = binView.getFloat32(off + 4, true);
        const z = binView.getFloat32(off + 8, true);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        const point = transformPoint(matrix, x, y, z);
        if (!Number.isFinite(point[0]) || !Number.isFinite(point[1]) || !Number.isFinite(point[2])) continue;
        worldPositions[i * 3] = point[0];
        worldPositions[i * 3 + 1] = point[1];
        worldPositions[i * 3 + 2] = point[2];
        finite[i] = 1;
      }

      const vertexBase = totalVertices;
      const triIndices = new Uint32Array(rawTriCount * 3);
      const localRef = new Uint8Array(vertexCount);
      let validTri = 0;
      let degTri = 0;
      let invTri = 0;
      const getIdx = (i: number): number => indexData ? indexData[i]! : i;
      const emit = (ia: number, ib: number, ic: number) => {
        if (ia >= vertexCount || ib >= vertexCount || ic >= vertexCount) {
          invTri += 1;
          return;
        }
        if (ia === ib || ib === ic || ia === ic) {
          degTri += 1;
          return;
        }
        if (!finite[ia] || !finite[ib] || !finite[ic]) {
          invTri += 1;
          return;
        }
        const ax = worldPositions[ia * 3]!, ay = worldPositions[ia * 3 + 1]!, az = worldPositions[ia * 3 + 2]!;
        const bx = worldPositions[ib * 3]!, by = worldPositions[ib * 3 + 1]!, bz = worldPositions[ib * 3 + 2]!;
        const cx = worldPositions[ic * 3]!, cy = worldPositions[ic * 3 + 1]!, cz = worldPositions[ic * 3 + 2]!;
        const ux = bx - ax, uy = by - ay, uz = bz - az;
        const vx = cx - ax, vy = cy - ay, vz = cz - az;
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        if (!(nx * nx + ny * ny + nz * nz > 0)) {
          degTri += 1;
          return;
        }
        const base = validTri * 3;
        triIndices[base] = vertexBase + ia;
        triIndices[base + 1] = vertexBase + ib;
        triIndices[base + 2] = vertexBase + ic;
        localRef[ia] = 1;
        localRef[ib] = 1;
        localRef[ic] = 1;
        validTri += 1;
      };

      if (mode === 4) {
        for (let t = 0; t < rawTriCount; t++) emit(getIdx(t * 3), getIdx(t * 3 + 1), getIdx(t * 3 + 2));
      } else if (mode === 5) {
        for (let i = 0; i + 2 < indexCount; i++) emit(getIdx(i), getIdx(i + 1), getIdx(i + 2));
      } else {
        for (let i = 1; i + 1 < indexCount; i++) emit(getIdx(0), getIdx(i), getIdx(i + 1));
      }

      const pIdx = ensurePart();
      parts[pIdx]!.triangles += rawTriCount;
      parts[pIdx]!.validTriangles += validTri;
      totalVertices += vertexCount;
      totalRawTris += rawTriCount;
      totalValidTris += validTri;
      degenerateTriangles += degTri;
      invalidTriangles += invTri;
      posChunks.push(worldPositions);
      refChunks.push(localRef);
      if (validTri > 0) {
        indexChunks.push(triIndices.slice(0, validTri * 3));
        const partArr = new Uint32Array(validTri);
        partArr.fill(pIdx);
        partOfChunks.push(partArr);
      }
    }
  };

  if (nodes.length > 0) {
    const roots: number[] = [];
    if (scenes.length > 0) {
      const sceneIndex = nonNegativeInt(json.scene) ?? 0;
      const scene = asObject(scenes[sceneIndex]) ?? asObject(scenes[0]);
      for (const entry of asArray(scene?.nodes)) {
        const index = nonNegativeInt(entry);
        if (index !== undefined && index < nodes.length) roots.push(index);
      }
    } else {
      const children = new Set<number>();
      for (const rawNode of nodes) {
        const node = asObject(rawNode);
        for (const child of asArray(node?.children)) {
          const index = nonNegativeInt(child);
          if (index !== undefined && index < nodes.length) children.add(index);
        }
      }
      for (let i = 0; i < nodes.length; i++) if (!children.has(i)) roots.push(i);
    }
    const walk = (index: number, parent: Mat4, path: Set<number>, depth: number) => {
      if (depth > 64 || path.has(index)) return;
      const node = asObject(nodes[index]);
      if (!node) return;
      const matrix = multiplyMat4(parent, nodeMatrix(node));
      const meshIndex = nonNegativeInt(node.mesh);
      if (meshIndex !== undefined && meshIndex < meshes.length) addMesh(node, meshIndex, matrix);
      const nextPath = new Set(path);
      nextPath.add(index);
      for (const child of asArray(node.children)) {
        const childIndex = nonNegativeInt(child);
        if (childIndex !== undefined && childIndex < nodes.length) walk(childIndex, matrix, nextPath, depth + 1);
      }
    };
    for (const root of roots) walk(root, IDENTITY, new Set(), 0);
  } else {
    for (let i = 0; i < meshes.length; i++) addMesh(undefined, i, IDENTITY);
  }

  if (parts.length === 0) {
    const detail = unsupportedReasons.size > 0 ? '：' + [...unsupportedReasons].slice(0, 3).join('；') : '';
    if (skippedUnsupportedPrimitives > 0 || skippedNonTrianglePrimitives > 0) {
      throw new Error('未找到可测量的三角网格' + detail + '。');
    }
    throw new Error('GLB 未包含可测量的网格节点，未测量。');
  }

  const positions = new Float32Array(totalVertices * 3);
  const referenced = new Uint8Array(totalVertices);
  let vertexCursor = 0;
  for (let c = 0; c < posChunks.length; c++) {
    positions.set(posChunks[c]!, vertexCursor * 3);
    referenced.set(refChunks[c]!, vertexCursor);
    vertexCursor += refChunks[c]!.length;
  }
  const indices = new Uint32Array(totalValidTris * 3);
  const facePart = new Uint32Array(totalValidTris);
  let indexCursor = 0;
  let faceCursor = 0;
  for (let c = 0; c < indexChunks.length; c++) {
    indices.set(indexChunks[c]!, indexCursor);
    indexCursor += indexChunks[c]!.length;
    facePart.set(partOfChunks[c]!, faceCursor);
    faceCursor += partOfChunks[c]!.length;
  }

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let any = false;
  for (let i = 0; i < totalVertices; i++) {
    if (!referenced[i]) continue;
    const x = positions[i * 3]!, y = positions[i * 3 + 1]!, z = positions[i * 3 + 2]!;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    any = true;
  }
  const bounds: ProjectionBounds | null = any
    ? { min: [minX, minY, minZ], max: [maxX, maxY, maxZ], size: [maxX - minX, maxY - minY, maxZ - minZ] }
    : null;

  const notes: string[] = [];
  if (skippedNonTrianglePrimitives > 0) notes.push('跳过 ' + skippedNonTrianglePrimitives + ' 个非三角图元（点/线等）。');
  if (skippedUnsupportedPrimitives > 0) {
    notes.push('跳过 ' + skippedUnsupportedPrimitives + ' 个不支持的图元：' + [...unsupportedReasons].slice(0, 3).join('；') + '。');
  }
  if (invalidTriangles > 0) notes.push('跳过 ' + formatInteger(invalidTriangles) + ' 个索引越界或位置非有限的三角形。');
  if (degenerateTriangles > 0) notes.push('忽略 ' + formatInteger(degenerateTriangles) + ' 个退化（零面积）三角形，不计入有效面。');
  if (audit.skinCount > 0 || skinnedNode) notes.push('含蒙皮/骨骼绑定：按绑定姿态基础网格测量，未计算非绑定姿态。');
  if (hasMorph) notes.push('含形变目标（morph target）：仅按基础网格测量。');
  if (audit.animationCount > 0) notes.push('含 ' + audit.animationCount + ' 个动画：只测当前基础几何，不采样关键帧。');
  if (audit.materialCount > 0 || audit.textureCount > 0) {
    notes.push('不加载材质与纹理（材质 ' + audit.materialCount + '，纹理 ' + audit.textureCount + '）：透明、颜色与贴图不参与几何覆盖。');
  }

  return {
    positions,
    indices,
    facePart,
    referenced,
    parts,
    bounds,
    summary: {
      bytes: audit.bytes,
      parts: parts.length,
      vertices: totalVertices,
      rawTriangles: totalRawTris,
      validTriangles: totalValidTris,
      degenerateTriangles,
      invalidTriangles,
      skippedNonTrianglePrimitives,
      skippedUnsupportedPrimitives,
      meshInstances,
      materialCount: audit.materialCount,
      textureCount: audit.textureCount,
      animationCount: audit.animationCount,
      skinCount: audit.skinCount,
      notes,
    },
  };
}

export type ProjectionViewId = 'front' | 'oblique' | 'side';

type CameraPose = { id: ProjectionViewId; label: string; description: string; eye: [number, number, number] };

const OBLIQUE_YAW_RAD = (35 * Math.PI) / 180;
const OBLIQUE_PITCH_RAD = (20 * Math.PI) / 180;

export const PROJECTION_POSES: readonly CameraPose[] = [
  { id: 'front', label: '正面 +Z', description: '正交：从 +Z 朝原点看（屏幕右 +X，上 +Y）', eye: [0, 0, 1] },
  {
    id: 'oblique',
    label: '斜前',
    description: '正交：右前 35°、俯 20°（从 +X/+Z/+Y 侧看）',
    eye: [
      Math.cos(OBLIQUE_PITCH_RAD) * Math.sin(OBLIQUE_YAW_RAD),
      Math.sin(OBLIQUE_PITCH_RAD),
      Math.cos(OBLIQUE_PITCH_RAD) * Math.cos(OBLIQUE_YAW_RAD),
    ],
  },
  { id: 'side', label: '侧面 +X', description: '正交：从 +X 朝原点看（屏幕右 -Z，上 +Y）', eye: [1, 0, 0] },
];

export type ProjectionPartResult = {
  index: number;
  name: string;
  triangles: number;
  validTriangles: number;
  visibleFaces: number;
  visiblePixels: number;
  visible: boolean;
  /** 可见面 ÷ 该部件自身可见像素 × 10000；不可见时为 null。 */
  facesPer10kPixels: number | null;
  /** 该部件可见像素占本视角全部覆盖像素的比例。 */
  pixelShare: number;
};

export type ProjectionViewResult = {
  id: ProjectionViewId;
  label: string;
  description: string;
  width: number;
  height: number;
  visible: boolean;
  visibleFaces: number;
  coveredPixels: number;
  totalPixels: number;
  facesPer10kPixels: number | null;
  coverage: number;
  zeroAreaInView: number;
  parts: ProjectionPartResult[];
  camera: {
    eye: [number, number, number];
    forward: [number, number, number];
    right: [number, number, number];
    up: [number, number, number];
    pixelsPerUnit: number;
  };
  depthRange: [number, number] | null;
  preview: { idRgba: Uint8ClampedArray; depthRgba: Uint8ClampedArray; partIds: Uint32Array };
};

export type ProjectionMeasurement = {
  width: number;
  height: number;
  maxDimension: number;
  padding: number;
  referenceAspect: number;
  aspect: number;
  bounds: ProjectionBounds | null;
  summary: ProjectionSceneSummary;
  parts: ProjectionPart[];
  views: ProjectionViewResult[];
  limits: readonly string[];
};

export type ProjectionMeasureOptions = {
  aspect?: number;
  maxDimension?: number;
  maxBytes?: number;
  maxVertices?: number;
  maxTriangles?: number;
};

export type ProjectionWorkerRequest = {
  type: 'measure';
  bytes: ArrayBuffer;
  options?: { aspect?: number; maxDimension?: number; maxBytes?: number; maxVertices?: number; maxTriangles?: number };
};

export type ProjectionWorkerResponse =
  | { type: 'result'; result: ProjectionMeasurement }
  | { type: 'error'; message: string };

export function formatFacesPer10kPixels(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '该视角不可见';
  const digits = value >= 100 ? 1 : 2;
  const rounded = Number(value.toFixed(digits));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

export function formatAspectRatio(aspect: number): string {
  if (!Number.isFinite(aspect) || aspect <= 0) return '1:1';
  const candidates: Array<[number, string]> = [[1, '1:1'], [16 / 9, '16:9'], [4 / 3, '4:3'], [3 / 2, '3:2'], [9 / 16, '9:16'], [2, '2:1'], [21 / 9, '21:9']];
  for (const [ratio, text] of candidates) {
    if (Math.abs(aspect - ratio) / ratio < 0.02) return text;
  }
  return formatNumberSmart(Number(aspect.toFixed(3))) + ':1';
}

type Vec3 = [number, number, number];

function normalize3(x: number, y: number, z: number): Vec3 {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function makeBasis(pose: CameraPose) {
  const eye = normalize3(pose.eye[0], pose.eye[1], pose.eye[2]);
  const forward: Vec3 = [-eye[0], -eye[1], -eye[2]];
  let right = cross3(forward, [0, 1, 0]);
  if (Math.hypot(right[0], right[1], right[2]) < 1e-6) right = [1, 0, 0];
  right = normalize3(right[0], right[1], right[2]);
  const up = normalize3(...cross3(right, forward));
  return { eye, forward, right, up };
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = ((((h % 360) + 360) % 360) / 60);
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0, g = 0, b = 0;
  if (hp < 1) { r = c; g = x; } else if (hp < 2) { r = x; g = c; } else if (hp < 3) { g = c; b = x; }
  else if (hp < 4) { g = x; b = c; } else if (hp < 5) { r = x; b = c; } else { r = c; b = x; }
  const m = l - c / 2;
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function clampDimension(value: number): number {
  return Math.min(PROJECTION_MAX_DIMENSION, Math.max(PROJECTION_MIN_DIMENSION, Math.round(value)));
}

function emptyView(
  pose: CameraPose,
  basis: ReturnType<typeof makeBasis>,
  width: number,
  height: number,
  scene: ProjectionScene,
): ProjectionViewResult {
  const totalPixels = width * height;
  return {
    id: pose.id,
    label: pose.label,
    description: pose.description,
    width,
    height,
    visible: false,
    visibleFaces: 0,
    coveredPixels: 0,
    totalPixels,
    facesPer10kPixels: null,
    coverage: 0,
    zeroAreaInView: 0,
    parts: scene.parts.map((part, index) => ({
      index,
      name: part.name,
      triangles: part.triangles,
      validTriangles: part.validTriangles,
      visibleFaces: 0,
      visiblePixels: 0,
      visible: false,
      facesPer10kPixels: null,
      pixelShare: 0,
    })),
    camera: {
      eye: basis.eye,
      forward: basis.forward,
      right: basis.right,
      up: basis.up,
      pixelsPerUnit: 0,
    },
    depthRange: null,
    preview: {
      idRgba: new Uint8ClampedArray(totalPixels * 4),
      depthRgba: new Uint8ClampedArray(totalPixels * 4),
      partIds: new Uint32Array(totalPixels),
    },
  };
}

/**
 * 对已解析场景按固定三视角做正交深度光栅化并统计屏幕投影密度。
 * 有效三角面：非退化（三维面积>0、索引/位置合法）；每个像素取深度最近的三角面（等深按面序号稳定决胜）。
 */
export function measureProjection(scene: ProjectionScene, options: ProjectionMeasureOptions = {}): ProjectionMeasurement {
  const requestedAspect = typeof options.aspect === 'number' && Number.isFinite(options.aspect) && options.aspect > 0
    ? options.aspect : 1;
  const aspectClamped = Math.min(4, Math.max(0.25, requestedAspect));
  const maxDimension = clampDimension(options.maxDimension ?? PROJECTION_DEFAULT_DIMENSION);
  let width: number;
  let height: number;
  if (aspectClamped >= 1) {
    width = maxDimension;
    height = Math.max(PROJECTION_MIN_DIMENSION, Math.min(maxDimension, Math.round(maxDimension / aspectClamped)));
  } else {
    height = maxDimension;
    width = Math.max(PROJECTION_MIN_DIMENSION, Math.min(maxDimension, Math.round(maxDimension * aspectClamped)));
  }
  const totalPixels = width * height;
  const palette = scene.parts.map((_, index) => hslToRgb((index * 137.508 + 12) % 360, 0.62, 0.56));
  const positions = scene.positions;
  const vertexCount = positions.length / 3;
  const sx = new Float32Array(vertexCount);
  const sy = new Float32Array(vertexCount);
  const depthAt = new Float32Array(vertexCount);
  const zbuf = new Float64Array(totalPixels);
  const faceBuf = new Int32Array(totalPixels);
  const partBuf = new Int32Array(totalPixels);
  const indices = scene.indices;
  const faceCount = Math.floor(indices.length / 3);
  const facePart = scene.facePart;
  const referenced = scene.referenced;

  const views: ProjectionViewResult[] = PROJECTION_POSES.map(pose => {
    const basis = makeBasis(pose);
    if (!scene.bounds || faceCount === 0 || vertexCount === 0) return emptyView(pose, basis, width, height, scene);
    const [r0, r1, r2] = basis.right;
    const [u0, u1, u2] = basis.up;
    const [f0, f1, f2] = basis.forward;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    let any = false;
    for (let i = 0; i < vertexCount; i++) {
      if (!referenced[i]) continue;
      const x = positions[i * 3]!, y = positions[i * 3 + 1]!, z = positions[i * 3 + 2]!;
      const u = x * r0 + y * r1 + z * r2;
      const v = x * u0 + y * u1 + z * u2;
      const d = x * f0 + y * f1 + z * f2;
      sx[i] = u;
      sy[i] = v;
      depthAt[i] = d;
      if (u < minU) minU = u; if (u > maxU) maxU = u;
      if (v < minV) minV = v; if (v > maxV) maxV = v;
      any = true;
    }
    if (!any) return emptyView(pose, basis, width, height, scene);
    const availW = width * (1 - 2 * PROJECTION_FIT_PADDING);
    const availH = height * (1 - 2 * PROJECTION_FIT_PADDING);
    const spanU = maxU - minU;
    const spanV = maxV - minV;
    let scale = Infinity;
    if (spanU > 1e-12) scale = Math.min(scale, availW / spanU);
    if (spanV > 1e-12) scale = Math.min(scale, availH / spanV);
    if (!Number.isFinite(scale) || scale <= 0) scale = 1;
    const uMid = (minU + maxU) / 2;
    const vMid = (minV + maxV) / 2;
    for (let i = 0; i < vertexCount; i++) {
      if (!referenced[i]) continue;
      sx[i] = width / 2 + (sx[i]! - uMid) * scale;
      sy[i] = height / 2 - (sy[i]! - vMid) * scale;
    }

    zbuf.fill(Infinity);
    faceBuf.fill(-1);
    partBuf.fill(-1);
    let zeroAreaInView = 0;
    const EPS = 1e-7;
    for (let face = 0; face < faceCount; face++) {
      const i0 = indices[face * 3]!, i1 = indices[face * 3 + 1]!, i2 = indices[face * 3 + 2]!;
      const x0 = sx[i0]!, y0 = sy[i0]!;
      const x1 = sx[i1]!, y1 = sy[i1]!;
      const x2 = sx[i2]!, y2 = sy[i2]!;
      const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
      if (!(Math.abs(area) > 1e-12)) {
        zeroAreaInView += 1;
        continue;
      }
      const inv = 1 / area;
      const minX = Math.min(x0, x1, x2), maxX = Math.max(x0, x1, x2);
      const minY = Math.min(y0, y1, y2), maxY = Math.max(y0, y1, y2);
      const startX = Math.max(0, Math.ceil(minX - 0.5));
      const endX = Math.min(width - 1, Math.floor(maxX - 0.5));
      const startY = Math.max(0, Math.ceil(minY - 0.5));
      const endY = Math.min(height - 1, Math.floor(maxY - 0.5));
      if (startX > endX || startY > endY) continue;
      const d0 = depthAt[i0]!, d1 = depthAt[i1]!, d2 = depthAt[i2]!;
      const part = facePart[face]!;
      const dy0 = y2 - y1, dx0 = x2 - x1;
      const dy1 = y0 - y2, dx1 = x0 - x2;
      const dy2 = y1 - y0, dx2 = x1 - x0;
      for (let py = startY; py <= endY; py++) {
        const cy = py + 0.5;
        const cx0 = startX + 0.5;
        let e0 = dx0 * (cy - y1) - dy0 * (cx0 - x1);
        let e1 = dx1 * (cy - y2) - dy1 * (cx0 - x2);
        let e2 = dx2 * (cy - y0) - dy2 * (cx0 - x0);
        const rowBase = py * width;
        for (let px = startX; px <= endX; px++) {
          const b0 = e0 * inv, b1 = e1 * inv, b2 = e2 * inv;
          if (b0 >= -EPS && b1 >= -EPS && b2 >= -EPS) {
            const depth = b0 * d0 + b1 * d1 + b2 * d2;
            const idx = rowBase + px;
            const old = zbuf[idx]!;
            if (depth < old - 1e-12 || (Math.abs(depth - old) <= 1e-12 && face < faceBuf[idx]!)) {
              zbuf[idx] = depth;
              faceBuf[idx] = face;
              partBuf[idx] = part;
            }
          }
          e0 -= dy0; e1 -= dy1; e2 -= dy2;
        }
      }
    }

    const seen = new Uint8Array(faceCount);
    const partFaces = new Uint32Array(scene.parts.length);
    const partPixels = new Uint32Array(scene.parts.length);
    let covered = 0;
    let visibleFaces = 0;
    let minD = Infinity;
    let maxD = -Infinity;
    for (let i = 0; i < totalPixels; i++) {
      const face = faceBuf[i]!;
      if (face < 0) continue;
      covered += 1;
      const part = partBuf[i]!;
      partPixels[part] = partPixels[part]! + 1;
      if (!seen[face]) {
        seen[face] = 1;
        visibleFaces += 1;
        partFaces[part] = partFaces[part]! + 1;
      }
      const d = zbuf[i]!;
      if (d < minD) minD = d;
      if (d > maxD) maxD = d;
    }

    const idRgba = new Uint8ClampedArray(totalPixels * 4);
    const depthRgba = new Uint8ClampedArray(totalPixels * 4);
    const partIds = new Uint32Array(totalPixels);
    const depthSpan = maxD > minD ? maxD - minD : 0;
    for (let i = 0; i < totalPixels; i++) {
      const face = faceBuf[i]!;
      if (face < 0) continue;
      const part = partBuf[i]!;
      partIds[i] = part + 1;
      const color = palette[part]!;
      const hash = ((((face + 1) * 2654435761) >>> 0) / 4294967295);
      const shade = 0.78 + 0.22 * hash;
      const o = i * 4;
      idRgba[o] = Math.round(color[0] * shade);
      idRgba[o + 1] = Math.round(color[1] * shade);
      idRgba[o + 2] = Math.round(color[2] * shade);
      idRgba[o + 3] = 255;
      const t = depthSpan > 0 ? (zbuf[i]! - minD) / depthSpan : 0.5;
      const gray = Math.round(255 * (1 - t));
      depthRgba[o] = gray;
      depthRgba[o + 1] = gray;
      depthRgba[o + 2] = gray;
      depthRgba[o + 3] = 255;
    }

    const partResults: ProjectionPartResult[] = scene.parts.map((part, index) => {
      const visiblePixels = partPixels[index]!;
      const faces = partFaces[index]!;
      const visible = faces > 0 && visiblePixels > 0;
      return {
        index,
        name: part.name,
        triangles: part.triangles,
        validTriangles: part.validTriangles,
        visibleFaces: faces,
        visiblePixels,
        visible,
        facesPer10kPixels: visible ? (faces / visiblePixels) * 10000 : null,
        pixelShare: covered > 0 ? visiblePixels / covered : 0,
      };
    });
    const modelVisible = visibleFaces > 0 && covered > 0;
    return {
      id: pose.id,
      label: pose.label,
      description: pose.description,
      width,
      height,
      visible: modelVisible,
      visibleFaces,
      coveredPixels: covered,
      totalPixels,
      facesPer10kPixels: modelVisible ? (visibleFaces / covered) * 10000 : null,
      coverage: totalPixels > 0 ? covered / totalPixels : 0,
      zeroAreaInView,
      parts: partResults,
      camera: {
        eye: basis.eye,
        forward: basis.forward,
        right: basis.right,
        up: basis.up,
        pixelsPerUnit: scale,
      },
      depthRange: covered > 0 ? [minD, maxD] : null,
      preview: { idRgba, depthRgba, partIds },
    };
  });

  return {
    width,
    height,
    maxDimension,
    padding: PROJECTION_FIT_PADDING,
    referenceAspect: requestedAspect,
    aspect: width / height,
    bounds: scene.bounds,
    summary: scene.summary,
    parts: scene.parts,
    views,
    limits: PROJECTION_LIMITS,
  };
}

export function measureGlbProjection(
  input: ArrayBuffer | Uint8Array,
  options: ProjectionMeasureOptions = {},
): ProjectionMeasurement {
  const scene = parseProjectionGlb(input, options);
  return measureProjection(scene, options);
}

/**
 * 只读取本地同源 /models/<sha256>.glb（摘要必须为 64 位小写十六进制），复用 masterAudit 的
 * 大小上限、流式读取与同源校验；cache:'force-cache' 复用母版验收已读取的本地响应。
 */
export async function loadProjectionGlb(
  modelSrc: string,
  signal?: AbortSignal,
  options: { fetchImpl?: typeof fetch; maxBytes?: number } = {},
): Promise<Uint8Array> {
  const url = auditModelUrl(modelSrc);
  if (!url) throw new Error('模型摘要格式无效，无法读取本地模型。');
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'force-cache',
    signal,
  });
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* 忽略取消流错误 */ }
    throw new Error('读取本地模型失败（HTTP ' + response.status + '）。');
  }
  const base = typeof location !== 'undefined' ? location.origin : undefined;
  if (base && response.url) {
    let origin = '';
    try { origin = new URL(response.url, base).origin; } catch { origin = ''; }
    if (!origin || origin !== base) throw new Error('模型地址不是本地同源，已拒绝读取。');
  }
  return readAuditGlbResponse(response, { maxBytes: options.maxBytes ?? PROJECTION_MAX_GLB_BYTES, signal });
}

export function projectionBytesText(bytes: number): string {
  return formatBytes(bytes);
}
