import { MASTER_PROFILES as SHARED_MASTER_PROFILES, type DetailLevel, type LibraryAsset, type MasterProfile } from '@vmaker/shared';
export type { MasterProfile };
export const MASTER_PROFILES: Record<DetailLevel, MasterProfile> = SHARED_MASTER_PROFILES;

const LEVELS: DetailLevel[] = ['low', 'medium', 'high', 'ultra'];

export const DETAIL_LABELS: Record<DetailLevel, string> = {
  low: '低', medium: '中', high: '高', ultra: '超高',
};

export function detailZh(level: DetailLevel): string {
  return DETAIL_LABELS[level];
}

export function formatInteger(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const rounded = Math.round(value);
  const grouped = String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (rounded < 0 ? '-' : '') + grouped;
}

export function formatNumberSmart(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (Number.isInteger(value)) return formatInteger(value);
  const v = Number(value.toPrecision(6));
  if (Object.is(v, -0)) return '0';
  const abs = Math.abs(v);
  if (abs !== 0 && (abs < 0.0001 || abs >= 1000000)) return v.toExponential(3).replace('e+', 'e');
  return String(v);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
}

export function formatMeters(sizeM: readonly [number, number, number]): string {
  return sizeM.map(value => formatNumberSmart(value)).join(' × ') + ' m';
}

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') + '…' : text;
}

function cleanText(raw: string, max = 160): string {
  const flat = raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cut(flat, max);
}

function characterBand(level: DetailLevel, profiles: Record<DetailLevel, MasterProfile>): string {
  if (level === 'low') return '少于 ' + formatInteger(profiles.medium.minVertices);
  if (level === 'medium') return formatInteger(profiles.medium.minVertices) + ' 至不足 ' + formatInteger(profiles.high.minVertices);
  if (level === 'high') return formatInteger(profiles.high.minVertices) + ' 至不足 ' + formatInteger(profiles.ultra.minVertices);
  return formatInteger(profiles.ultra.minVertices) + ' 及以上';
}

export function profileSummary(level: DetailLevel, profiles: Record<DetailLevel, MasterProfile> = MASTER_PROFILES): {
  surface: string; scene: string; character: string;
} {
  const p = profiles[level];
  return {
    surface: '弦高 ≤ D/' + formatNumberSmart(p.chordRatio) + '，转角 ≤ ' + formatNumberSmart(p.angleDeg) + '°',
    scene: '显式建模的凹凸结构边长 ≥ ' + formatNumberSmart(p.sceneFeatureMm) + ' mm',
    character: '头部/身体/服装各 ' + characterBand(level, profiles) + ' 顶点（源拓扑；毛发另检）',
  };
}

export function profileTableRows(profiles: Record<DetailLevel, MasterProfile> = MASTER_PROFILES): Array<{
  level: DetailLevel; label: string; surface: string; scene: string; character: string;
}> {
  return LEVELS.map(level => {
    const p = profiles[level];
    return {
      level,
      label: DETAIL_LABELS[level],
      surface: 'D/' + formatNumberSmart(p.chordRatio) + ' · ' + formatNumberSmart(p.angleDeg) + '°',
      scene: '≥ ' + formatNumberSmart(p.sceneFeatureMm) + ' mm',
      character: '各 ' + characterBand(level, profiles) + ' 顶点',
    };
  });
}

const MODEL_DIGEST_RE = /^[0-9a-f]{64}$/;

export function auditModelUrl(modelSrc: string | undefined): string | undefined {
  return modelSrc && MODEL_DIGEST_RE.test(modelSrc) ? '/models/' + modelSrc + '.glb' : undefined;
}

export function canAuditAsset(asset: LibraryAsset): boolean {
  return asset.kind !== 'action' && !!auditModelUrl(asset.modelSrc);
}

export function assetReferenceImage(asset: LibraryAsset): { src: string; label: string } | undefined {
  if (asset.kind === 'character') {
    const isProp = asset.assetRole === 'prop';
    if (asset.design && MODEL_DIGEST_RE.test(asset.design.sheet)) {
      return { src: '/media/' + asset.design.sheet + '.jpg', label: isProp ? '道具设计图' : '角色设计图' };
    }
    if (asset.portrait && MODEL_DIGEST_RE.test(asset.portrait.id)) {
      return { src: '/media/' + asset.portrait.id + '.jpg', label: isProp ? '道具参考图' : '角色定妆图' };
    }
  }
  if (asset.kind === 'scene' && asset.image && MODEL_DIGEST_RE.test(asset.image.id)) {
    return { src: '/media/' + asset.image.id + '.jpg', label: '场景参考图' };
  }
  return undefined;
}

export const MAX_AUDIT_GLB_BYTES = 128 * 1024 * 1024;
const MAX_DECODE_VERTICES = 2_000_000;

export type GlbPartAudit = {
  name: string;
  triangles: number;
  positionRecords: number;
  primitives: number;
  sizeM?: [number, number, number];
  dimensionNote?: string;
};

export type GlbAudit = {
  bytes: number;
  parts: GlbPartAudit[];
  triangles: number;
  positionRecords: number;
  meshCount: number;
  materialCount: number;
  textureCount: number;
  animationCount: number;
  skinCount: number;
  sizeM?: [number, number, number];
  dimensionsReliable: boolean;
  dimensionNote?: string;
  nonTrianglePrimitives: number;
  audits: unknown[];
  auditSources: string[];
  auditLabels: string[];
};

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

type Bounds = { min: [number, number, number]; max: [number, number, number] };

function emptyBounds(): Bounds {
  return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}

function growBounds(bounds: Bounds, point: readonly [number, number, number]) {
  for (let i = 0; i < 3; i++) {
    if (point[i]! < bounds.min[i]!) bounds.min[i] = point[i]!;
    if (point[i]! > bounds.max[i]!) bounds.max[i] = point[i]!;
  }
}

function validBounds(bounds: Bounds): boolean {
  return bounds.min.every(Number.isFinite) && bounds.max.every(Number.isFinite)
    && bounds.min.every((v, i) => v <= bounds.max[i]!);
}

function mergeBounds(target: Bounds, other: Bounds) {
  for (let i = 0; i < 3; i++) {
    if (other.min[i]! < target.min[i]!) target.min[i] = other.min[i]!;
    if (other.max[i]! > target.max[i]!) target.max[i] = other.max[i]!;
  }
}

function boundsSize(bounds: Bounds): [number, number, number] {
  return [bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]];
}

function accessorMinMax(accessor: JsonObject): Bounds | undefined {
  const min = vec3(accessor.min);
  const max = vec3(accessor.max);
  if (!min || !max || min.some((v, i) => v > max[i]!)) return undefined;
  return { min, max };
}

/** 仅当节点矩阵为轴对齐对角矩阵（平移/轴缩放，无旋转）时，min/max 可直接给出精确世界包围盒。 */
function axisAlignedWorldBounds(matrix: Mat4, local: Bounds): Bounds | undefined {
  const offDiagonal = [matrix[1], matrix[2], matrix[3], matrix[4], matrix[6], matrix[7], matrix[8], matrix[9], matrix[11], matrix[14]];
  if (offDiagonal.some(v => Math.abs(v) > 1e-6) || Math.abs(matrix[15] - 1) > 1e-6) return undefined;
  const out = emptyBounds();
  const axes = [
    [matrix[0], matrix[12]],
    [matrix[5], matrix[13]],
    [matrix[10], matrix[14]],
  ] as const;
  for (let i = 0; i < 3; i++) {
    const [scale, translate] = axes[i]!;
    const a = scale * local.min[i]! + translate;
    const b = scale * local.max[i]! + translate;
    out.min[i] = Math.min(a, b);
    out.max[i] = Math.max(a, b);
  }
  return out;
}

type DecodeContext = {
  json: JsonObject;
  bin: Uint8Array | undefined;
  binView: DataView | undefined;
  compressed: boolean;
  remainingVertices: number;
};

type PositionLayout = { start: number; stride: number; count: number };

function positionLayout(ctx: DecodeContext, accessor: JsonObject): PositionLayout | { reason: string } {
  if (ctx.compressed) return { reason: '含压缩或量化几何扩展，未解算尺寸' };
  if (accessor.sparse) return { reason: '稀疏访问器，未解算尺寸' };
  if (accessor.componentType !== 5126 || accessor.type !== 'VEC3') return { reason: '非 FLOAT VEC3 位置数据，未解算尺寸' };
  const count = nonNegativeInt(accessor.count);
  if (count === undefined || count === 0) return { reason: '位置访问器为空' };
  const viewIndex = nonNegativeInt(accessor.bufferView);
  const bufferViews = asArray(ctx.json.bufferViews);
  const bufferView = viewIndex !== undefined ? asObject(bufferViews[viewIndex]) : undefined;
  if (!bufferView) return { reason: '缺少位置缓冲视图' };
  const buffers = asArray(ctx.json.buffers);
  const buffer = asObject(buffers[nonNegativeInt(bufferView.buffer) ?? -1]);
  if (!buffer || typeof buffer.uri === 'string' || !ctx.bin || !ctx.binView) return { reason: '位置数据不在 GLB 内嵌缓冲中' };
  if ((nonNegativeInt(buffer.byteOffset) ?? 0) !== 0) return { reason: '内嵌缓冲偏移非零，未解算尺寸' };
  const viewOffset = nonNegativeInt(bufferView.byteOffset) ?? 0;
  const viewLength = nonNegativeLength(bufferView.byteLength);
  if (viewLength === undefined) return { reason: '位置缓冲视图长度无效' };
  const accessorOffset = nonNegativeInt(accessor.byteOffset) ?? 0;
  const strideRaw = nonNegativeInt(bufferView.byteStride);
  const stride = strideRaw && strideRaw >= 12 ? strideRaw : 12;
  const start = viewOffset + accessorOffset;
  const end = start + stride * (count - 1) + 12;
  if (start < 0 || end > viewOffset + viewLength || end > ctx.bin.byteLength) return { reason: '位置数据越界' };
  return { start, stride, count };
}

function decodePositionBounds(ctx: DecodeContext, layout: PositionLayout, matrix: Mat4): { bounds?: Bounds; reason?: string } {
  if (layout.count > ctx.remainingVertices) return { reason: '顶点数超过本机换算上限' };
  ctx.remainingVertices -= layout.count;
  const binView = ctx.binView!;
  const bounds = emptyBounds();
  for (let i = 0; i < layout.count; i++) {
    const offset = layout.start + i * layout.stride;
    const x = binView.getFloat32(offset, true);
    const y = binView.getFloat32(offset + 4, true);
    const z = binView.getFloat32(offset + 8, true);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return { reason: '位置含非有限值' };
    growBounds(bounds, transformPoint(matrix, x, y, z));
  }
  return validBounds(bounds) ? { bounds } : { reason: '位置包围盒无效' };
}

function nonNegativeLength(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function collectMasterAuditValues(source: unknown, label: string, audits: unknown[], sources: string[], labels: string[]) {
  const object = asObject(source);
  if (!object) return;
  const extras = asObject(object.extras);
  if (!extras || !('masterAudit' in extras)) return;
  audits.push(extras.masterAudit);
  labels.push(label);
  if (!sources.includes(label)) sources.push(label);
}

export function parseGlbAudit(input: ArrayBuffer | Uint8Array, options: { maxBytes?: number; maxDecodeVertices?: number } = {}): GlbAudit {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const maxBytes = options.maxBytes ?? MAX_AUDIT_GLB_BYTES;
  if (bytes.byteLength > maxBytes) {
    throw new Error('模型文件 ' + formatBytes(bytes.byteLength) + '，超过本机验收解析上限 ' + formatBytes(maxBytes) + '；未读取内容。');
  }
  if (bytes.byteLength < 20) throw new Error('文件过小，不是有效 GLB。');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== 0x46546c67) throw new Error('文件头不是 GLB（glTF 二进制）。');
  const version = view.getUint32(4, true);
  if (version !== 2) throw new Error('仅支持 glTF 2.0 GLB，当前版本 ' + version + '。');
  const declaredLength = view.getUint32(8, true);
  if (declaredLength !== bytes.byteLength) throw new Error('GLB 声明长度与实际文件大小不一致（可能被截断）。');
  let offset = 12;
  let json: JsonObject | undefined;
  let bin: Uint8Array | undefined;
  let chunks = 0;
  while (offset < bytes.byteLength) {
    if (++chunks > 1024) throw new Error('GLB 分块数量异常。');
    if (offset + 8 > bytes.byteLength) throw new Error('GLB 分块头被截断。');
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + chunkLength;
    if (end > bytes.byteLength) throw new Error('GLB 分块内容越界（可能被截断）。');
    if (!json) {
      if (chunkType !== 0x4e4f534a) throw new Error('GLB 第一块必须是 JSON。');
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(start, end)).replace(/\0+$/g, '').trim());
      } catch {
        throw new Error('GLB 的 JSON 块无法解析。');
      }
      const object = asObject(parsed);
      if (!object) throw new Error('GLB 的 JSON 块不是对象。');
      json = object;
    } else if (chunkType === 0x004e4942 && !bin) {
      bin = bytes.subarray(start, end);
    }
    offset = end;
  }
  if (!json) throw new Error('GLB 缺少 JSON 块。');

  const extensionsUsed = [
    ...asArray(json.extensionsUsed).filter((v): v is string => typeof v === 'string'),
    ...asArray(json.extensionsRequired).filter((v): v is string => typeof v === 'string'),
  ];
  const compressed = extensionsUsed.some(ext => /draco|meshopt|quantization/i.test(ext));

  const nodes = asArray(json.nodes);
  const meshes = asArray(json.meshes);
  const accessors = asArray(json.accessors);
  const audits: unknown[] = [];
  const auditSources: string[] = [];
  const auditLabels: string[] = [];
  collectMasterAuditValues(json, 'GLB 根扩展记录', audits, auditSources, auditLabels);
  collectMasterAuditValues(json.asset, 'GLB 资产信息扩展记录', audits, auditSources, auditLabels);
  const scenes = asArray(json.scenes);
  for (let i = 0; i < scenes.length; i++) {
    const scene = asObject(scenes[i]);
    const name = typeof scene?.name === 'string' && scene.name.trim() ? cleanText(scene.name, 24) : String(i + 1);
    collectMasterAuditValues(scene, 'GLB 场景扩展记录' + (scenes.length > 1 ? '（' + name + '）' : ''), audits, auditSources, auditLabels);
  }

  const ctx: DecodeContext = {
    json, bin, binView: bin ? new DataView(bin.buffer, bin.byteOffset, bin.byteLength) : undefined, compressed,
    remainingVertices: options.maxDecodeVertices ?? MAX_DECODE_VERTICES,
  };
  const parts: GlbPartAudit[] = [];
  const globalBounds = emptyBounds();
  let allPartsReliable = true;
  let nonTrianglePrimitives = 0;
  let meshInstances = 0;

  function addMeshPart(node: JsonObject | undefined, meshIndex: number, matrix: Mat4, order: number) {
    const mesh = asObject(meshes[meshIndex]);
    if (!mesh) return;
    meshInstances += 1;
    const nodeName = typeof node?.name === 'string' ? cleanText(node.name, 32) : '';
    const meshName = typeof mesh.name === 'string' ? cleanText(mesh.name, 32) : '';
    const name = nodeName || meshName || '部件 ' + (order + 1);
    collectMasterAuditValues(mesh, 'GLB 网格扩展记录 · ' + (meshName || name), audits, auditSources, auditLabels);
    let triangles = 0;
    let positionRecords = 0;
    let primitives = 0;
    const partBounds = emptyBounds();
    let partReliable = true;
    let partReason: string | undefined;
    for (const rawPrimitive of asArray(mesh.primitives)) {
      const primitive = asObject(rawPrimitive);
      if (!primitive) continue;
      primitives += 1;
      collectMasterAuditValues(primitive, 'GLB 图元扩展记录', audits, auditSources, auditLabels);
      const attributes = asObject(primitive.attributes);
      const posIndex = nonNegativeInt(attributes?.POSITION);
      const posAccessor = posIndex !== undefined ? asObject(accessors[posIndex]) : undefined;
      const posCount = nonNegativeInt(posAccessor?.count) ?? 0;
      if (!posAccessor) {
        partReliable = false;
        partReason ??= '缺少 POSITION 访问器';
      }
      const mode = nonNegativeInt(primitive.mode) ?? 4;
      const indicesIndex = nonNegativeInt(primitive.indices);
      const indexAccessor = indicesIndex !== undefined ? asObject(accessors[indicesIndex]) : undefined;
      const indexCount = indexAccessor ? (nonNegativeInt(indexAccessor.count) ?? posCount) : posCount;
      if (mode === 4) triangles += Math.floor(indexCount / 3);
      else if (mode === 5 || mode === 6) triangles += Math.max(0, indexCount - 2);
      else nonTrianglePrimitives += 1;
      positionRecords += posCount;

      if (posAccessor && partReliable) {
        const layout = positionLayout(ctx, posAccessor);
        if ('reason' in layout) {
          partReliable = false;
          partReason ??= layout.reason;
        } else {
          // 轴对齐矩阵优先使用规范要求的 POSITION min/max，避免百万顶点遍历；仍先校验缓冲范围。
          const local = accessorMinMax(posAccessor);
          const fast = local ? axisAlignedWorldBounds(matrix, local) : undefined;
          if (fast) {
            mergeBounds(partBounds, fast);
          } else {
            const decoded = decodePositionBounds(ctx, layout, matrix);
            if (decoded.bounds) mergeBounds(partBounds, decoded.bounds);
            else {
              partReliable = false;
              partReason ??= decoded.reason ?? '位置数据无法可靠解码';
            }
          }
        }
      }
    }
    if (!primitives) partReliable = false;
    const sizeM = partReliable && validBounds(partBounds) ? boundsSize(partBounds) : undefined;
    if (sizeM) mergeBounds(globalBounds, partBounds);
    else {
      allPartsReliable = false;
    }
    parts.push({
      name,
      triangles,
      positionRecords,
      primitives,
      ...(sizeM ? { sizeM } : {}),
      ...(!sizeM ? { dimensionNote: partReason ?? '部件无可解码位置' } : {}),
    });
  }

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
      const nodeName = typeof node.name === 'string' && node.name.trim() ? cleanText(node.name, 32) : '节点 ' + (index + 1);
      collectMasterAuditValues(node, 'GLB 节点扩展记录 · ' + nodeName, audits, auditSources, auditLabels);
      const matrix = multiplyMat4(parent, nodeMatrix(node));
      const meshIndex = nonNegativeInt(node.mesh);
      if (meshIndex !== undefined && meshIndex < meshes.length) addMeshPart(node, meshIndex, matrix, parts.length);
      const nextPath = new Set(path);
      nextPath.add(index);
      for (const child of asArray(node.children)) {
        const childIndex = nonNegativeInt(child);
        if (childIndex !== undefined && childIndex < nodes.length) walk(childIndex, matrix, nextPath, depth + 1);
      }
    };
    for (const root of roots) walk(root, IDENTITY, new Set(), 0);
  } else {
    for (let i = 0; i < meshes.length; i++) addMeshPart(undefined, i, IDENTITY, parts.length);
  }

  const totalTriangles = parts.reduce((sum, part) => sum + part.triangles, 0);
  const totalPositions = parts.reduce((sum, part) => sum + part.positionRecords, 0);
  const anySize = parts.some(part => part.sizeM);
  const dimensionsReliable = parts.length > 0 && allPartsReliable && validBounds(globalBounds);
  const dimensionNote = !parts.length
    ? 'GLB 不含网格部件'
    : dimensionsReliable
      ? undefined
      : compressed
        ? '含压缩或量化几何扩展，未在本机解算尺寸'
        : anySize
          ? '部分部件位置数据无法可靠解码'
          : '缺少可解码的 FLOAT POSITION 数据或顶点数超过本机换算上限';
  return {
    bytes: bytes.byteLength,
    parts,
    triangles: totalTriangles,
    positionRecords: totalPositions,
    meshCount: meshInstances,
    materialCount: asArray(json.materials).length,
    textureCount: asArray(json.textures).length,
    animationCount: asArray(json.animations).length,
    skinCount: asArray(json.skins).length,
    ...(dimensionsReliable ? { sizeM: boundsSize(globalBounds) } : {}),
    dimensionsReliable,
    ...(dimensionNote ? { dimensionNote } : {}),
    nonTrianglePrimitives,
    audits,
    auditSources,
    auditLabels,
  };
}

function sizeLimitError(actualBytes: number, maxBytes: number): Error {
  return new Error('模型文件 ' + formatBytes(actualBytes) + '，超过本机验收解析上限 ' + formatBytes(maxBytes) + '。');
}

export async function readAuditGlbResponse(response: Response, options: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? MAX_AUDIT_GLB_BYTES;
  const header = response.headers.get('content-length');
  if (header !== null) {
    const declared = Number(header);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await response.body?.cancel(); } catch { /* 忽略取消流错误 */ }
      throw sizeLimitError(declared, maxBytes);
    }
  }
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) throw sizeLimitError(buffer.byteLength, maxBytes);
    return new Uint8Array(buffer);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (options.signal?.aborted) {
        const error = new Error('已取消读取模型');
        error.name = 'AbortError';
        throw error;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* 忽略取消流错误 */ }
        throw sizeLimitError(total, maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function loadGlbAudit(
  modelSrc: string,
  signal?: AbortSignal,
  options: { fetchImpl?: typeof fetch; maxBytes?: number } = {},
): Promise<GlbAudit> {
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
    if (origin && origin !== base) throw new Error('模型地址不是本地同源，已拒绝读取。');
  }
  const bytes = await readAuditGlbResponse(response, { maxBytes: options.maxBytes, signal });
  return parseGlbAudit(bytes, { maxBytes: options.maxBytes });
}

export type AuditStatus = 'pass' | 'fail' | 'missing-basis' | 'unverified' | 'limited' | 'unrated';

export const AUDIT_STATUS_LABELS: Record<AuditStatus, string> = {
  pass: '通过',
  fail: '未达标',
  'missing-basis': '缺少基准',
  unverified: '缺证未核验',
  limited: '受限',
  unrated: '未评定',
};

export type NormalizedCheck = {
  label: string;
  target?: string;
  actual?: string;
  status: AuditStatus;
  note?: string;
};

export type GeometryPartAudit = {
  name: string;
  status: AuditStatus;
  chordRatio?: number;
  diagonalM?: number;
  chordLimitM?: number;
  maxSurfaceErrorM?: number;
  maxTurnAngleDeg?: number;
  angleLimitDeg?: number;
  failures: string[];
};

export type AuditGeometrySummary = {
  total: number;
  passed: number;
  notMet: number;
  maxSurfaceErrorM?: number;
  maxTurnAngleDeg?: number;
  worstChordUtilization?: number;
  parts: GeometryPartAudit[];
};

export type CharacterRegionAudit = {
  region: 'head' | 'body' | 'clothing';
  label: string;
  vertices: number;
  verticesRecorded: boolean;
  min?: number;
  max?: number | null;
  measuredBand?: string;
  exportedPositions?: number;
  triangles?: number;
  nonDegenerateTriangles?: number;
  areaM2?: number;
  densityPerM2?: number | null;
  status: AuditStatus;
  reasons: string[];
};

export type NormalizedPartRecord = { name: string; lines: string[] };

export type NormalizedMasterAudit = {
  present: boolean;
  kind: 'scene' | 'character' | 'part' | 'generic';
  schema?: string;
  targetLevel?: DetailLevel;
  targetText?: string;
  actualLevel?: DetailLevel;
  actualText?: string;
  geometry?: AuditGeometrySummary;
  regions: CharacterRegionAudit[];
  checks: NormalizedCheck[];
  evidence: string[];
  missing: string[];
  partRecords: NormalizedPartRecord[];
  designVerdict: AuditStatus;
  designDetail?: string;
  status: AuditStatus;
  statusDetail?: string;
  sources: string[];
  hasSourceTopology: boolean;
};

const REGION_LABELS: Record<'head' | 'body' | 'clothing', string> = {
  head: '头部',
  body: '身体',
  clothing: '服装',
};

const UNVERIFIED_ITEM_LABELS: Record<string, string> = {
  'design-silhouette-proportions-materials': '设计轮廓、比例、部件与材质分区',
  'cim-scene-relief-features': '场景显式凹凸特征',
  'assembly-motion-interior': '装配间隙、运动干涉与内部结构',
  'assembly-motion-visual-promises': '装配间隙、运动干涉与画面承诺',
  'character-source-topology-vertices': '人物源拓扑顶点分档',
};

function scalarText(value: unknown, unit?: unknown): string | undefined {
  const unitText = typeof unit === 'string' && unit.trim() ? cleanText(unit, 12) : '';
  if (typeof value === 'number' && Number.isFinite(value)) return formatNumberSmart(value) + (unitText ? ' ' + unitText : '');
  if (typeof value === 'string') {
    const text = cleanText(value, 200);
    return text || undefined;
  }
  if (typeof value === 'boolean') return value ? '是' : '否';
  return undefined;
}

function itemText(value: unknown, max = 220): string | undefined {
  const scalar = scalarText(value);
  if (scalar !== undefined) return cut(scalar, max);
  if (Array.isArray(value)) {
    const parts = value.slice(0, 6).map(item => itemText(item, max)).filter((text): text is string => !!text);
    return parts.length ? cut(parts.join('；'), max) : undefined;
  }
  const object = asObject(value);
  if (!object) return undefined;
  for (const key of ['reason', 'message', 'label', 'name', 'title', 'summary', 'note', 'text']) {
    if (!(key in object)) continue;
    const text = itemText(object[key], max);
    if (text) return text;
  }
  return undefined;
}

function listTexts(raw: unknown, max = 24): string[] {
  const input = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  const out: string[] = [];
  for (const item of input) {
    const text = itemText(item, 260);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function unverifiedTexts(raw: unknown, max = 24): string[] {
  const input = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  const out: string[] = [];
  for (const item of input) {
    let text: string | undefined;
    const object = asObject(item);
    if (object) {
      text = itemText(object.reason ?? object.message ?? object.note ?? object.text ?? object.summary, 260);
      if (!text) {
        const code = typeof object.item === 'string' ? object.item : typeof object.key === 'string' ? object.key : '';
        const mapped = Object.entries(UNVERIFIED_ITEM_LABELS).find(([prefix]) => code.startsWith(prefix))?.[1];
        text = mapped ?? (code ? cleanText(code, 120) : undefined);
      }
    } else {
      text = itemText(item, 260);
    }
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

export function normalizeLevel(value: unknown): DetailLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const s = value.trim().toLowerCase();
  if (/^(ultra|extra[\s_-]*high|extrahigh|超高|特高)$/.test(s) || /超高/.test(s)) return 'ultra';
  if (/^(high|高)$/.test(s) || /^high\b/.test(s) || /^高(?!超)/.test(s)) return 'high';
  if (/^(medium|mid|中)$/.test(s) || /^medium\b/.test(s) || /^中(?!高)/.test(s)) return 'medium';
  if (/^(low|低)$/.test(s) || /^low\b/.test(s) || /^低/.test(s)) return 'low';
  return undefined;
}

function normalizeStatus(value: unknown): AuditStatus | undefined {
  if (typeof value === 'boolean') return value ? 'pass' : 'fail';
  if (typeof value !== 'string') return undefined;
  const s = value.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  if (/(未达标|不通过|不合格|未通过|失败)/.test(s) || /^(fail|failed|error|not ?met)$/.test(s)) return 'fail';
  if (/(通过|合格)/.test(s) || /^(pass|passed|ok)$/.test(s)) return 'pass';
  if (/(缺少基准|无基准|无法核验|不可验证|缺少对比基准)/.test(s) || /missing basis|no basis|unsupported|untestable/.test(s)) return 'missing-basis';
  if (/(未核验|缺证|未验证|证据不足)/.test(s) || /unverified|not verified|inconclusive/.test(s)) return 'unverified';
  if (/^limited$|受限/.test(s)) return 'limited';
  if (/(未评定|未验收|未评级)/.test(s) || /unrated|not rated|unknown|pending/.test(s)) return 'unrated';
  return undefined;
}

export function formatLength(value: unknown): string {
  const meters = finiteNumber(value);
  if (meters === undefined) return '—';
  const mm = meters * 1000;
  if (Math.abs(mm) >= 0.001 && Math.abs(mm) < 1000) {
    return formatNumberSmart(Number(mm.toPrecision(4))) + ' mm';
  }
  return formatNumberSmart(Number(meters.toPrecision(6))) + ' m';
}

export function formatPercentRatio(ratio: unknown): string {
  const value = finiteNumber(ratio);
  if (value === undefined) return '—';
  return formatNumberSmart(Number((value * 100).toPrecision(4))) + '%';
}

export function vertexBandText(min?: number, max?: number | null): string {
  if (min !== undefined && (max === undefined || max === null)) return formatInteger(min) + ' 及以上';
  if (min !== undefined && max !== undefined && max !== null) {
    if (min <= 0) return '少于 ' + formatInteger(max + 1);
    return formatInteger(min) + ' 至不足 ' + formatInteger(max + 1);
  }
  return '—';
}

function profileFor(level?: DetailLevel): MasterProfile | undefined {
  return level ? MASTER_PROFILES[level] : undefined;
}

function fallbackBand(level?: DetailLevel): { min?: number; max?: number | null } {
  if (!level) return {};
  if (level === 'low') return { min: 0, max: MASTER_PROFILES.medium.minVertices - 1 };
  if (level === 'medium') return { min: MASTER_PROFILES.medium.minVertices, max: MASTER_PROFILES.high.minVertices - 1 };
  if (level === 'high') return { min: MASTER_PROFILES.high.minVertices, max: MASTER_PROFILES.ultra.minVertices - 1 };
  return { min: MASTER_PROFILES.ultra.minVertices, max: null };
}

function partLabelName(label: string, fallback?: string): string {
  const cleaned = cleanText(label, 80);
  const sep = cleaned.lastIndexOf('·');
  if (sep >= 0) {
    const name = cleanText(cleaned.slice(sep + 1), 40);
    if (name) return name;
  }
  if (cleaned && !/^GLB/.test(cleaned)) return cut(cleaned, 40);
  return fallback ? cleanText(fallback, 40) : '';
}

function scenePartFromRecord(raw: unknown, index: number, chordRatio?: number, angleLimitDeg?: number): GeometryPartAudit | undefined {
  const p = asObject(raw);
  if (!p) return undefined;
  const rawName = typeof p.name === 'string' ? p.name : typeof p.part === 'string' ? p.part : '';
  const name = cleanText(rawName, 40) || '部件 ' + (index + 1);
  const status = normalizeStatus(p.verdict ?? p.status) ?? 'unrated';
  const diagonalM = finiteNumber(p.diagonalM);
  const chordLimitM = finiteNumber(p.chordLimitM);
  const maxSurfaceErrorM = finiteNumber(p.maxSurfaceErrorM);
  const maxTurnAngleDeg = finiteNumber(p.maxTurnAngleDeg);
  return {
    name,
    status,
    ...(chordRatio !== undefined ? { chordRatio } : {}),
    ...(diagonalM !== undefined ? { diagonalM } : {}),
    ...(chordLimitM !== undefined ? { chordLimitM } : {}),
    ...(maxSurfaceErrorM !== undefined ? { maxSurfaceErrorM } : {}),
    ...(maxTurnAngleDeg !== undefined ? { maxTurnAngleDeg } : {}),
    ...(angleLimitDeg !== undefined ? { angleLimitDeg } : {}),
    failures: listTexts(p.failures, 8),
  };
}

function partAuditFromNode(audit: JsonObject, label: string, index: number, profile?: MasterProfile): GeometryPartAudit | undefined {
  if (audit.schema !== 'vmaker.masterAudit.part.v1') return undefined;
  const target = asObject(audit.target);
  const design = asObject(audit.design);
  const actual = asObject(audit.actual);
  const shape = typeof audit.shape === 'string' ? audit.shape : undefined;
  const name = partLabelName(label, shape) || '部件 ' + (index + 1);
  const status = normalizeStatus(audit.verdict ?? actual?.pass) ?? 'unrated';
  const diagonalM = finiteNumber(design?.diagonalM);
  const chordRatio = finiteNumber(target?.chordRatio) ?? profile?.chordRatio;
  const rawLimit = finiteNumber(target?.chordLimitM);
  const chordLimitM = rawLimit ?? (diagonalM !== undefined && chordRatio ? diagonalM / chordRatio : undefined);
  const maxSurfaceErrorM = finiteNumber(actual?.maxSurfaceErrorM);
  const maxTurnAngleDeg = finiteNumber(actual?.maxTurnAngleDeg);
  const angleLimitDeg = finiteNumber(target?.angleDeg) ?? profile?.angleDeg;
  return {
    name,
    status,
    ...(chordRatio !== undefined ? { chordRatio } : {}),
    ...(diagonalM !== undefined ? { diagonalM } : {}),
    ...(chordLimitM !== undefined ? { chordLimitM } : {}),
    ...(maxSurfaceErrorM !== undefined ? { maxSurfaceErrorM } : {}),
    ...(maxTurnAngleDeg !== undefined ? { maxTurnAngleDeg } : {}),
    ...(angleLimitDeg !== undefined ? { angleLimitDeg } : {}),
    failures: listTexts(audit.failures, 8),
  };
}

function summarizeGeometry(
  parts: GeometryPartAudit[],
  hints: { total?: number; passed?: number; notMet?: number; maxSurfaceErrorM?: number; maxTurnAngleDeg?: number; worstChordUtilization?: number } = {},
): AuditGeometrySummary {
  const passedFromParts = parts.filter(part => part.status === 'pass').length;
  const notMetFromParts = parts.filter(part => part.status === 'fail').length;
  const total = parts.length > 0 ? parts.length : hints.total ?? 0;
  const passed = parts.length > 0 ? passedFromParts : hints.passed ?? 0;
  const notMet = parts.length > 0 ? notMetFromParts : hints.notMet ?? 0;
  const partSurface = parts.map(part => part.maxSurfaceErrorM).filter((v): v is number => v !== undefined);
  const partTurn = parts.map(part => part.maxTurnAngleDeg).filter((v): v is number => v !== undefined);
  const partUtil = parts.map(part => {
    if (part.maxSurfaceErrorM === undefined || !part.chordLimitM || part.chordLimitM <= 0) return undefined;
    return part.maxSurfaceErrorM / part.chordLimitM;
  }).filter((v): v is number => v !== undefined);
  const maxSurfaceErrorM = hints.maxSurfaceErrorM ?? (partSurface.length ? Math.max(...partSurface) : undefined);
  const maxTurnAngleDeg = hints.maxTurnAngleDeg ?? (partTurn.length ? Math.max(...partTurn) : undefined);
  const worstChordUtilization = hints.worstChordUtilization ?? (partUtil.length ? Math.max(...partUtil) : undefined);
  return {
    total,
    passed,
    notMet,
    ...(maxSurfaceErrorM !== undefined ? { maxSurfaceErrorM } : {}),
    ...(maxTurnAngleDeg !== undefined ? { maxTurnAngleDeg } : {}),
    ...(worstChordUtilization !== undefined ? { worstChordUtilization } : {}),
    parts,
  };
}

function normalizeSceneAudit(
  sceneEntries: Array<{ audit: JsonObject; label: string }>,
  partEntries: Array<{ audit: JsonObject; label: string }>,
  sources: string[],
): NormalizedMasterAudit {
  const a = sceneEntries[0]!.audit;
  const targetLevel = normalizeLevel(a.targetLevel ?? asObject(a.target)?.level ?? asObject(a.profile)?.level);
  const profile = profileFor(targetLevel);
  const target = asObject(a.target);
  const chordRatio = profile?.chordRatio ?? finiteNumber(target?.chordRatio);
  const angleLimitDeg = profile?.angleDeg ?? finiteNumber(target?.angleDeg);
  const summary = asObject(a.summary) ?? {};
  const parts: GeometryPartAudit[] = [];
  asArray(a.parts).forEach((raw, index) => {
    const part = scenePartFromRecord(raw, index, chordRatio, angleLimitDeg);
    if (part) parts.push(part);
  });
  if (parts.length === 0 && partEntries.length > 0) {
    for (const entry of partEntries) {
      const part = partAuditFromNode(entry.audit, entry.label, parts.length, profile);
      if (part) parts.push(part);
    }
  }
  const geometry = summarizeGeometry(parts, {
    total: nonNegativeInt(summary.parts),
    passed: nonNegativeInt(summary.geometryPassed),
    notMet: nonNegativeInt(summary.geometryNotMet),
    maxSurfaceErrorM: finiteNumber(summary.maxSurfaceErrorM),
    maxTurnAngleDeg: finiteNumber(summary.maxTurnAngleDeg),
    worstChordUtilization: finiteNumber(summary.worstChordUtilization),
  });
  const unverified = unverifiedTexts(a.unverified, 30);
  const designVerdict = normalizeStatus(a.designVerdict) ?? 'unverified';
  const designReason = unverified.find(line => /设计|轮廓|比例|材质|参考图|基准/.test(line))
    ?? (designVerdict === 'unverified' ? '记录未提供设计基准核验结论；几何通过不等于轮廓、比例、部件与材质分区达标。' : undefined);
  const checks: NormalizedCheck[] = [{
    label: '设计基准与参考图比对',
    status: designVerdict,
    ...(designReason ? { note: designReason } : {}),
  }];
  const geometryVerdict = normalizeStatus(a.geometryVerdict);
  const anyPartFail = parts.some(part => part.status === 'fail');
  const geometryPass = geometryVerdict === 'pass'
    || (geometry.total > 0 && geometry.notMet === 0 && geometry.passed === geometry.total && geometryVerdict !== 'fail');
  let status: AuditStatus;
  if (geometryVerdict === 'fail' || anyPartFail || geometry.notMet > 0) status = 'fail';
  else if (geometryVerdict === 'missing-basis' || designVerdict === 'missing-basis') status = 'missing-basis';
  else if (geometryPass && designVerdict === 'pass' && unverified.length === 0) status = 'pass';
  else if (geometryPass) status = 'unverified';
  else status = 'unrated';
  const failures = listTexts(a.failures, 6);
  const statusDetail = status === 'unverified' && geometryPass
    ? '几何验收通过，但设计基准与参考图比对未核验，不签发整体通过。'
    : failures[0];
  const missing = [...unverified];
  if (designVerdict !== 'pass' && designReason && !missing.includes(designReason)) missing.unshift(designReason);
  return {
    present: true,
    kind: 'scene',
    schema: 'vmaker.masterAudit.scene.v1',
    ...(targetLevel ? { targetLevel } : {}),
    geometry,
    regions: [],
    checks,
    evidence: listTexts(a.evidence, 16),
    missing,
    partRecords: [],
    designVerdict,
    ...(designReason ? { designDetail: designReason } : {}),
    status,
    ...(statusDetail ? { statusDetail } : {}),
    sources,
    hasSourceTopology: false,
  };
}

function normalizePartAudits(
  entries: Array<{ audit: JsonObject; label: string }>,
  sources: string[],
): NormalizedMasterAudit {
  const parts: GeometryPartAudit[] = [];
  const missing: string[] = [];
  const evidence: string[] = [];
  let targetLevel: DetailLevel | undefined;
  for (const entry of entries) {
    const a = entry.audit;
    targetLevel ??= normalizeLevel(a.targetLevel ?? asObject(a.target)?.level);
    const part = partAuditFromNode(a, entry.label, parts.length, profileFor(targetLevel));
    if (part) parts.push(part);
    for (const line of unverifiedTexts(a.unverified, 24)) if (!missing.includes(line)) missing.push(line);
    for (const line of listTexts(a.evidence, 12)) if (!evidence.includes(line)) evidence.push(line);
  }
  const profile = profileFor(targetLevel);
  if (profile) {
    for (const part of parts) {
      if (part.angleLimitDeg === undefined) part.angleLimitDeg = profile.angleDeg;
      if (part.chordRatio === undefined) part.chordRatio = profile.chordRatio;
    }
  }
  const geometry = summarizeGeometry(parts);
  const designVerdict: AuditStatus = 'unverified';
  const designDetail = missing.find(line => /设计|轮廓|比例|参考图|基准/.test(line))
    ?? '部件几何记录只核验参数曲面离散误差；设计轮廓、比例、部件与材质分区需按参考图核验，当前未签发。';
  if (!missing.includes(designDetail)) missing.unshift(designDetail);
  const anyFail = parts.some(part => part.status === 'fail');
  const anyPass = parts.some(part => part.status === 'pass');
  const status: AuditStatus = anyFail ? 'fail' : anyPass ? 'unverified' : 'unrated';
  const failNote = parts.find(part => part.failures.length > 0)?.failures[0];
  const statusDetail = status === 'fail' ? failNote : status === 'unverified' ? '几何通过，但设计基准未核验，不签发整体通过。' : undefined;
  const checks: NormalizedCheck[] = [{
    label: '设计基准与参考图比对',
    status: designVerdict,
    note: designDetail,
  }];
  return {
    present: true,
    kind: 'part',
    schema: 'vmaker.masterAudit.part.v1',
    ...(targetLevel ? { targetLevel } : {}),
    geometry,
    regions: [],
    checks,
    evidence,
    missing,
    partRecords: [],
    designVerdict,
    designDetail,
    status,
    ...(statusDetail ? { statusDetail } : {}),
    sources,
    hasSourceTopology: false,
  };
}

function normalizeCharacterAudit(
  entries: Array<{ audit: JsonObject; label: string }>,
  sources: string[],
): NormalizedMasterAudit {
  const a = entries[0]!.audit;
  const targetLevel = normalizeLevel(a.target ?? a.targetLevel ?? asObject(a.target)?.level);
  const measuredRaw = a.measuredTier ?? a.measured ?? a.actualTier;
  const measuredLevel = normalizeLevel(measuredRaw);
  const measuredText = measuredLevel
    ? DETAIL_LABELS[measuredLevel] + '档（分区最低实测）'
    : (typeof measuredRaw === 'string' && measuredRaw.trim() ? cleanText(measuredRaw, 20) : undefined);
  const partsObj = asObject(a.parts) ?? {};
  const actualObj = asObject(a.actual) ?? {};
  const fallback = fallbackBand(targetLevel);
  const regions: CharacterRegionAudit[] = (['head', 'body', 'clothing'] as const).map(region => {
    const part = asObject(partsObj[region]);
    const actual = asObject(part?.actual) ?? asObject(actualObj[region]) ?? {};
    const vertices = finiteNumber(actual.sourceVertices);
    const band = asObject(part?.targetBand);
    const bandMin = finiteNumber(band?.min) ?? fallback.min;
    const bandMax = band ? (band.max === null ? null : finiteNumber(band.max)) : fallback.max;
    const recordedBand = typeof part?.measuredBand === 'string' ? cleanText(part.measuredBand, 20) : undefined;
    const reasons = listTexts(part?.reasons, 6);
    let status = normalizeStatus(part?.verdict);
    if (!status && vertices !== undefined && bandMin !== undefined) {
      const inBand = vertices >= bandMin && (bandMax === undefined || bandMax === null || vertices <= bandMax);
      status = inBand ? 'pass' : 'fail';
    }
    const exportedPositions = finiteNumber(actual.exportedPositions);
    const triangles = finiteNumber(actual.triangles);
    const nonDegenerateTriangles = finiteNumber(actual.nonDegenerateTriangles);
    const areaM2 = finiteNumber(actual.areaM2);
    const densityPerM2 = actual.densityPerM2 === null ? null : finiteNumber(actual.densityPerM2);
    return {
      region,
      label: REGION_LABELS[region],
      vertices: vertices ?? 0,
      verticesRecorded: vertices !== undefined,
      ...(bandMin !== undefined ? { min: bandMin } : {}),
      ...(bandMax !== undefined ? { max: bandMax } : {}),
      ...(recordedBand ? { measuredBand: recordedBand } : {}),
      ...(exportedPositions !== undefined ? { exportedPositions } : {}),
      ...(triangles !== undefined ? { triangles } : {}),
      ...(nonDegenerateTriangles !== undefined ? { nonDegenerateTriangles } : {}),
      ...(areaM2 !== undefined ? { areaM2 } : {}),
      ...(densityPerM2 !== undefined ? { densityPerM2 } : {}),
      status: status ?? 'unrated',
      reasons,
    };
  });

  const checks: NormalizedCheck[] = [];
  const missing: string[] = [];
  let surfaceStatus: AuditStatus = 'unrated';
  const surface = asObject(a.surface);
  if (surface) {
    surfaceStatus = normalizeStatus(surface.accuracyVerdict) ?? 'missing-basis';
    const reason = typeof surface.accuracyReason === 'string' ? cleanText(surface.accuracyReason, 240) : undefined;
    const bits: string[] = [];
    const refinedComponents = finiteNumber(surface.refinedComponents);
    const addedVertices = finiteNumber(surface.addedVertices);
    const nonPlanar = finiteNumber(surface.nonPlanarNewVertices);
    const maxOffset = finiteNumber(surface.maxCurvatureOffsetM);
    if (refinedComponents !== undefined) bits.push('细分部件 ' + formatInteger(refinedComponents));
    if (addedVertices !== undefined) bits.push('新增顶点 ' + formatInteger(addedVertices));
    if (nonPlanar !== undefined) bits.push('非平面新顶点 ' + formatInteger(nonPlanar));
    if (maxOffset !== undefined) bits.push('最大曲率偏移 ' + formatLength(maxOffset));
    checks.push({
      label: '曲面精度（相对设计曲面）',
      status: surfaceStatus,
      ...(bits.length ? { actual: bits.join(' · ') } : {}),
      ...(reason ? { note: reason } : {}),
    });
  }

  const structure = asObject(a.structure);
  let structureStatus: AuditStatus | undefined;
  if (structure) {
    structureStatus = normalizeStatus(structure.verdict) ?? 'unrated';
    const flagDefs: Array<[string, string]> = [
      ['separateEyeballs', '独立眼球'],
      ['upperTeeth', '上牙'],
      ['lowerTeeth', '下牙'],
      ['oralCavity', '口腔'],
      ['independentTongue', '独立舌头'],
      ['eyelidRimAndLacrimal', '睑缘/泪腺'],
      ['skinMicroNormalMap', '皮肤微细节法线'],
      ['separateHairMesh', '独立发型网格'],
    ];
    const present: string[] = [];
    const absent: string[] = [];
    for (const [key, label] of flagDefs) {
      if (typeof structure[key] !== 'boolean') continue;
      if (structure[key]) present.push(label);
      else absent.push(label);
    }
    const bits: string[] = [];
    if (present.length) bits.push('已具备：' + present.join('、'));
    if (absent.length) bits.push('缺少：' + absent.join('、'));
    const reasons = listTexts(structure.reasons, 4);
    checks.push({
      label: '写实人物结构与表现',
      status: structureStatus,
      ...(bits.length ? { actual: bits.join('；') } : {}),
      ...(reasons.length ? { note: reasons.join('；') } : {}),
    });
  }

  const texture = asObject(a.texture);
  let textureStatus: AuditStatus | undefined;
  if (texture) {
    textureStatus = normalizeStatus(texture.verdict) ?? 'unrated';
    const face = asObject(texture.face);
    const cloth = asObject(texture.cloth);
    const bits: string[] = [];
    const fw = finiteNumber(face?.width);
    const fh = finiteNumber(face?.height);
    const cw = finiteNumber(cloth?.width);
    const ch = finiteNumber(cloth?.height);
    if (fw !== undefined && fh !== undefined) bits.push('面部 ' + fw + '×' + fh);
    if (cw !== undefined && ch !== undefined) bits.push('服装 ' + cw + '×' + ch);
    const targetRef = typeof texture.targetReference === 'string' ? cleanText(texture.targetReference, 40) : undefined;
    const reasons = listTexts(texture.reasons, 4);
    checks.push({
      label: '有效纹理',
      status: textureStatus,
      ...(targetRef ? { target: '参考 ' + targetRef } : {}),
      ...(bits.length ? { actual: bits.join(' · ') } : {}),
      ...(reasons.length ? { note: reasons.join('；') } : {}),
    });
  }

  let hairStatus: AuditStatus | undefined;
  const hair = asObject(a.hair);
  if (hair) {
    hairStatus = normalizeStatus(hair.verdict) ?? 'unrated';
    const bits: string[] = [];
    const kept = finiteNumber(hair.keptComponents);
    const removed = finiteNumber(hair.removedComponents);
    const removedV = finiteNumber(hair.removedVertices);
    if (kept !== undefined) bits.push('保留主发束 ' + formatInteger(kept));
    if (removed !== undefined) bits.push('去除小发束 ' + formatInteger(removed));
    if (removedV !== undefined) bits.push('去除顶点 ' + formatInteger(removedV));
    const reasons = listTexts(hair.reasons, 3);
    checks.push({
      label: '毛发',
      status: hairStatus,
      ...(bits.length ? { actual: bits.join(' · ') } : {}),
      ...(reasons.length ? { note: reasons.join('；') } : {}),
    });
  }

  let skinFail = false;
  const skinning = asObject(a.skinning);
  if (skinning) {
    const joints = finiteNumber(skinning.joints);
    const weightsNormalized = skinning.weightsNormalized === true;
    const badRows = finiteNumber(skinning.badWeightRows);
    const deviation = finiteNumber(skinning.maxWeightSumDeviation);
    const sixSegment = skinning.sixSegmentPreserved === true;
    const animationNames = asArray(skinning.animations).map(item => {
      const anim = asObject(item);
      if (!anim) return undefined;
      const name = typeof anim.name === 'string' ? cleanText(anim.name, 36) : '';
      const duration = finiteNumber(anim.duration);
      return name + (duration !== undefined ? ' ' + formatNumberSmart(duration) + 's' : '');
    }).filter((text): text is string => !!text);
    const morphs = asArray(skinning.morphTargetNames).length;
    const weightsBad = skinning.weightsNormalized === false
      || (badRows !== undefined && badRows > 0)
      || (deviation !== undefined && deviation > 1e-4);
    let status: AuditStatus = 'unverified';
    if (weightsBad || skinning.sixSegmentPreserved === false) {
      status = 'fail';
      skinFail = true;
    } else if (weightsNormalized && (joints ?? 0) > 0 && sixSegment) {
      status = 'pass';
    }
    const bits: string[] = [];
    if (joints !== undefined) bits.push('关节 ' + formatInteger(joints));
    bits.push('蒙皮权重' + (weightsBad ? '异常' : weightsNormalized ? '已归一化' : '未核验'));
    bits.push('18 秒六段动作' + (sixSegment ? '保留' : '未确认'));
    if (animationNames.length) bits.push('动画：' + animationNames.slice(0, 3).join('、'));
    if (morphs > 0) bits.push('表情形变 ' + morphs + ' 项');
    checks.push({ label: '蒙皮与动作', status, actual: bits.join(' · ') });
  }

  const designBasis = asObject(a.designBasis);
  const designVerdict = normalizeStatus(a.designVerdict ?? asObject(a.design)?.verdict) ?? 'unverified';
  const designBits: string[] = [];
  if (designBasis) {
    if (typeof designBasis.source === 'string') {
      designBits.push('来源：' + (designBasis.source === 'single_portrait' ? '单张正面定妆图' : cleanText(designBasis.source, 30)));
    }
    if (designBasis.singlePortrait === true) designBits.push('仅单视角，侧面、背面与遮挡区为设计推断');
    if (typeof designBasis.shape === 'string') designBits.push('形态：' + cleanText(designBasis.shape, 30));
  }
  const designDetail = designVerdict === 'pass'
    ? undefined
    : '记录未包含按参考图可见角度比对的轮廓、比例与部件位置结论；设计未核验，不签发整体通过。';
  checks.push({
    label: '设计依据与参考图比对',
    status: designVerdict,
    ...(designBits.length ? { actual: designBits.join(' · ') } : {}),
    ...(designDetail ? { note: designDetail } : {}),
  });

  const unverified = unverifiedTexts(a.unverified, 24);
  for (const line of unverified) if (!missing.includes(line)) missing.push(line);
  for (const line of listTexts(a.sourceLimits, 8)) {
    const text = '来源限制：' + line;
    if (!missing.includes(text)) missing.push(text);
  }
  if (designVerdict !== 'pass' && designDetail && !missing.includes(designDetail)) missing.push(designDetail);

  const recordStatus = normalizeStatus(a.verdict ?? a.status);
  const regionFail = regions.some(region => region.status === 'fail');
  const structureFail = structureStatus === 'fail';
  const textureFail = textureStatus === 'fail';
  const designOrHairUnresolved = designVerdict !== 'pass'
    || hairStatus === 'limited' || hairStatus === 'unverified' || hairStatus === 'missing-basis';
  let status: AuditStatus;
  if (recordStatus === 'fail' || regionFail || structureFail || textureFail || skinFail) status = 'fail';
  else if (recordStatus === 'missing-basis' || surfaceStatus === 'missing-basis') status = 'missing-basis';
  else if (designOrHairUnresolved || recordStatus === 'unverified' || unverified.length > 0
    || surfaceStatus === 'unverified' || structureStatus === 'unverified' || textureStatus === 'unverified') status = 'unverified';
  else if (recordStatus === 'pass') status = 'pass';
  else status = 'unrated';

  const reasons = listTexts(a.reasons, 8);
  let statusDetail: string | undefined;
  if (status === 'fail') statusDetail = reasons[0] ?? '存在未达标项，需修正后重新验收。';
  else if (status === 'missing-basis') {
    statusDetail = (surface && typeof surface.accuracyReason === 'string' ? cleanText(surface.accuracyReason, 240) : undefined)
      ?? '缺少设计基准，未签发通过结论。';
  } else if (status === 'unverified') statusDetail = designDetail;

  return {
    present: true,
    kind: 'character',
    schema: 'ADR-006 character',
    ...(targetLevel ? { targetLevel } : {}),
    ...(measuredLevel ? { actualLevel: measuredLevel } : {}),
    ...(measuredText ? { actualText: measuredText } : {}),
    regions,
    checks,
    evidence: [],
    missing,
    partRecords: [],
    designVerdict,
    ...(designDetail ? { designDetail } : {}),
    status,
    ...(statusDetail ? { statusDetail } : {}),
    sources,
    hasSourceTopology: regions.some(region => region.verticesRecorded),
  };
}

const GENERIC_CHECK_LABELS: Record<string, string> = {
  chord: '曲面弦高',
  angle: '曲面转角',
  vertices: '源顶点',
  sourcevertices: '源顶点',
};

const GENERIC_FIELD_LABELS: Record<string, string> = {
  triangles: '三角面',
  sourceVertices: '源顶点',
  exportedPositions: 'GLB 位置记录',
  nonDegenerateTriangles: '非退化三角面',
  areaM2: '网格面积',
  densityPerM2: '面密度',
  chordError: '弦高误差',
  maxSurfaceErrorM: '最大表面误差',
  chordLimitM: '弦高上限',
  maxTurnAngleDeg: '最大转角',
  vertices: '顶点',
  instances: '实例数',
  primitives: '图元数',
};

function normalizeGenericAudits(
  entries: Array<{ audit: JsonObject; label: string }>,
  sources: string[],
): NormalizedMasterAudit {
  const targetLevels: DetailLevel[] = [];
  const explicit: AuditStatus[] = [];
  const designStatuses: AuditStatus[] = [];
  const checks: NormalizedCheck[] = [];
  const evidence: string[] = [];
  const missing: string[] = [];
  const partRecords: NormalizedPartRecord[] = [];
  let targetText: string | undefined;
  let actualText: string | undefined;
  const details: string[] = [];
  let hasSourceVertices = false;

  for (const entry of entries) {
    const a = entry.audit;
    const targetRaw = a.target ?? a.tier ?? a.level ?? a.targetLevel ?? a.profile ?? a.requested;
    if (targetRaw !== undefined) {
      if (typeof targetRaw === 'string' || typeof targetRaw === 'number') {
        const level = normalizeLevel(targetRaw);
        if (level) targetLevels.push(level);
        else if (!targetText) targetText = cleanText(String(targetRaw), 80);
      } else {
        const obj = asObject(targetRaw);
        const level = normalizeLevel(obj?.level ?? obj?.tier ?? obj?.profile ?? obj?.name);
        if (level) targetLevels.push(level);
        else if (!targetText) targetText = itemText(obj?.label ?? obj?.name ?? obj?.summary, 80);
      }
    }
    const actualRaw = a.actualLevel ?? a.actualTier ?? a.measuredTier ?? a.actual ?? a.achieved ?? a.measured;
    if (typeof actualRaw === 'string') {
      const level = normalizeLevel(actualRaw);
      if (level) actualText ??= DETAIL_LABELS[level] + '档';
      else if (!actualText) actualText = cleanText(actualRaw, 160);
    }
    const explicitStatus = normalizeStatus(a.verdict ?? a.status ?? a.conclusion ?? a.result ?? a.pass);
    if (explicitStatus) explicit.push(explicitStatus);
    const designStatus = normalizeStatus(a.designVerdict ?? asObject(a.design)?.verdict);
    if (designStatus) designStatuses.push(designStatus);
    const summary = itemText(a.summary ?? a.reason ?? a.note ?? a.description, 200);
    if (summary) details.push(summary);
    if (finiteNumber(a.sourceVertices) !== undefined || finiteNumber(a.sourceVertexCount) !== undefined) hasSourceVertices = true;
    if (Array.isArray(a.checks)) {
      a.checks.forEach((raw, index) => {
        if (checks.length >= 30) return;
        const c = asObject(raw);
        if (!c) return;
        const rawLabel = itemText(c.label ?? c.name ?? c.title ?? c.key, 60);
        const label = rawLabel
          ? (GENERIC_CHECK_LABELS[rawLabel.toLowerCase().replace(/[\s_-]+/g, '')] ?? rawLabel)
          : '检查项 ' + (index + 1);
        const target = scalarText(c.target ?? c.limit ?? c.threshold ?? c.requirement, c.unit);
        const actual = scalarText(c.actual ?? c.measured ?? c.value, c.unit);
        const status = normalizeStatus(c.status ?? c.verdict ?? c.result ?? c.passed ?? c.pass ?? c.ok) ?? 'unverified';
        const note = itemText(c.note ?? c.reason ?? c.evidence ?? c.message, 200);
        checks.push({
          label,
          ...(target ? { target } : {}),
          ...(actual ? { actual } : {}),
          status,
          ...(note ? { note } : {}),
        });
      });
    }
    for (const key of ['missing', 'missingItems', 'unverified', 'gaps', 'limitations']) {
      for (const line of key === 'unverified' ? unverifiedTexts(a[key]) : listTexts(a[key])) {
        if (!missing.includes(line)) missing.push(line);
      }
    }
    for (const key of ['evidence', 'evidences', 'notes', 'basis', 'designBasis']) {
      for (const line of listTexts(a[key], 12)) if (!evidence.includes(line)) evidence.push(line);
    }
    if (Array.isArray(a.parts)) {
      a.parts.forEach((raw, index) => {
        if (partRecords.length >= 24) return;
        const p = asObject(raw);
        if (!p) return;
        const name = itemText(p.name ?? p.part ?? p.partName ?? p.id, 40) ?? '部件 ' + (index + 1);
        const lines: string[] = [];
        for (const [key, value] of Object.entries(p)) {
          if (key === 'name' || key === 'part' || key === 'partName' || key === 'id') continue;
          const label = GENERIC_FIELD_LABELS[key];
          if (!label) continue;
          const text = scalarText(value);
          if (text) lines.push(label + '：' + text);
          if (lines.length >= 8) break;
        }
        if (lines.some(line => /^源顶点：/.test(line))) hasSourceVertices = true;
        partRecords.push({ name, lines });
      });
    }
  }

  const designVerdict: AuditStatus = designStatuses.includes('fail')
    ? 'fail'
    : designStatuses.length > 0 && designStatuses.every(status => status === 'pass')
      ? 'pass'
      : designStatuses.includes('missing-basis') ? 'missing-basis' : 'unverified';
  const anyFail = explicit.includes('fail') || checks.some(check => check.status === 'fail') || designVerdict === 'fail';
  const anyMissingBasis = explicit.includes('missing-basis') || checks.some(check => check.status === 'missing-basis');
  const anyUnverified = explicit.includes('unverified')
    || checks.some(check => check.status === 'unverified' || check.status === 'limited');
  const anyPass = explicit.includes('pass');
  const designDetail = designVerdict === 'pass'
    ? undefined
    : '记录未包含设计基准核验结论；设计未核验，不签发整体通过。';
  if (designVerdict !== 'pass') {
    checks.push({
      label: '设计基准与参考图比对',
      status: designVerdict,
      ...(designDetail ? { note: designDetail } : {}),
    });
  }
  let status: AuditStatus;
  if (anyFail) status = 'fail';
  else if (anyMissingBasis || designVerdict === 'missing-basis') status = 'missing-basis';
  else if (anyUnverified || missing.length > 0 || designVerdict !== 'pass') status = 'unverified';
  else if (anyPass && checks.length > 0 && checks.every(check => check.status === 'pass')) status = 'pass';
  else if (anyPass) status = 'unverified';
  else status = 'unrated';

  return {
    present: true,
    kind: 'generic',
    ...(targetLevels[0] ? { targetLevel: targetLevels[0] } : {}),
    ...(targetText ? { targetText } : {}),
    ...(actualText ? { actualText } : {}),
    regions: [],
    checks,
    evidence,
    missing,
    partRecords,
    designVerdict,
    ...(designDetail ? { designDetail } : {}),
    status,
    ...(details[0] ? { statusDetail: details[0] } : {}),
    sources,
    hasSourceTopology: hasSourceVertices,
  };
}

function isCharacterAudit(object: JsonObject): boolean {
  if (object.standard === 'ADR-006') return true;
  const parts = asObject(object.parts);
  return !!parts && ('head' in parts || 'body' in parts || 'clothing' in parts)
    && ('structure' in object || 'texture' in object || 'skinning' in object);
}

function emptyAudit(sources: string[]): NormalizedMasterAudit {
  return {
    present: false,
    kind: 'generic',
    regions: [],
    checks: [],
    evidence: [],
    missing: [],
    partRecords: [],
    designVerdict: 'unrated',
    status: 'unrated',
    sources,
    hasSourceTopology: false,
  };
}

export function normalizeMasterAudit(
  rawInputs: unknown[],
  sources: string[] = [],
  labels: string[] = [],
): NormalizedMasterAudit {
  const entries: Array<{ audit: JsonObject; label: string }> = [];
  rawInputs.forEach((raw, index) => {
    let value = raw;
    const wrapper = asObject(value);
    if (wrapper && 'masterAudit' in wrapper && !('schema' in wrapper) && !('standard' in wrapper)) value = wrapper.masterAudit;
    const audit = asObject(value);
    if (!audit) return;
    const label = cleanText(labels[index] ?? sources[index] ?? '', 80);
    entries.push({ audit, label });
  });
  const uniqueSources = [...new Set(sources.map(source => cleanText(source, 80)).filter(Boolean))];
  if (entries.length === 0) return emptyAudit(uniqueSources);

  const sceneEntries = entries.filter(entry => entry.audit.schema === 'vmaker.masterAudit.scene.v1');
  const partEntries = entries.filter(entry => entry.audit.schema === 'vmaker.masterAudit.part.v1');
  const characterEntries = entries.filter(entry => isCharacterAudit(entry.audit));
  if (sceneEntries.length > 0) return normalizeSceneAudit(sceneEntries, partEntries, uniqueSources);
  if (characterEntries.length > 0) return normalizeCharacterAudit(characterEntries, uniqueSources);
  if (partEntries.length > 0) return normalizePartAudits(partEntries, uniqueSources);
  return normalizeGenericAudits(entries, uniqueSources);
}

export type AuditGapInput = {
  asset: LibraryAsset;
  audit: NormalizedMasterAudit;
  glb: GlbAudit;
  hasReference: boolean;
};

export function masterAuditGaps({ asset, audit, glb, hasReference }: AuditGapInput): string[] {
  const gaps: string[] = [];
  const add = (line: string) => { if (!gaps.includes(line) && gaps.length < 10) gaps.push(line); };
  const isProp = asset.kind === 'character' && asset.assetRole === 'prop';
  const isPerson = asset.kind === 'character' && !isProp;
  const targetKnown = !!(audit.targetLevel || (asset.kind !== 'action' && asset.detail));
  if (!audit.present) add('未找到母版验收记录；当前只有本地 GLB 导出统计，整体未评定。');
  if (isPerson) {
    if (audit.kind === 'character' && !audit.hasSourceTopology) {
      add('人物分区源顶点未记录：无法核对头部/身体/服装顶点分档。');
    } else if (!audit.hasSourceTopology) {
      add('源拓扑未知：GLB 位置记录只作导出统计，不能当作源顶点数；人物顶点分档未评定。');
    }
  }
  if (!glb.dimensionsReliable) add('尺寸未核实：' + (glb.dimensionNote ?? '节点变换或几何编码无法可靠换算') + '；不显示估算值。');
  if (glb.parts.length === 0) add('GLB 未读到网格部件。');
  if (!hasReference) add('缺少参考图：无法按参考角度核对轮廓、部件位置与比例。');
  if (!targetKnown) add('未设置目标精细度（生成参数）；目标档位未评定。');
  if (audit.present) {
    if (audit.kind === 'scene' || audit.kind === 'part' || audit.kind === 'character') {
      if (audit.designVerdict !== 'pass') {
        const designText = audit.designDetail ?? '缺少设计基准核验结论，不签发整体通过。';
        if (!audit.missing.includes(designText)) add('设计未核验：' + designText);
      }
    }
  }
  return gaps;
}

export type AssetAuditExtraction = { values: unknown[]; sources: string[]; labels: string[] };

export function extractAssetMasterAudits(asset: unknown): AssetAuditExtraction {
  const values: unknown[] = [];
  const sources: string[] = [];
  const labels: string[] = [];
  const object = asObject(asset);
  if (!object) return { values, sources, labels };
  const push = (container: unknown, label: string) => {
    const extras = asObject(container);
    if (!extras || !('masterAudit' in extras)) return;
    values.push(extras.masterAudit);
    labels.push(label);
    if (!sources.includes(label)) sources.push(label);
  };
  push(object.extras, '资产扩展记录');
  push(object.design, '设计图扩展记录');
  if ('masterAudit' in object) {
    values.push(object.masterAudit);
    labels.push('资产级验收记录');
    if (!sources.includes('资产级验收记录')) sources.push('资产级验收记录');
  }
  return { values, sources, labels };
}
