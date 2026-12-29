// 把常见静态 GLB 的多个节点、网格和图元读成同一个人物的三角面，统一到“身高 1.76、脚底 y=0、朝前 +Z、左手 +X”的规范坐标。
import { accessor, parseGlb, reject, type Glb, type Json } from './glb.js';

export type Piece = {
  position: Float32Array; normal: Float32Array; index: Uint32Array; uv: Float32Array | null;
  material?: number; color?: Float32Array; name?: string;
};

const FLOAT = 5126, BYTE = 5121, USHORT = 5123, UINT = 5125;
/** 贴图坐标和顶点颜色也接受归一化的 u8、u16 整数，按此换算成浮点。 */
const SCALE: Record<number, number> = { [FLOAT]: 1, [BYTE]: 1 / 255, [USHORT]: 1 / 65535 };
const HEIGHT = 1.76, IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** 全部图元合计的上限。先按访问器声明的数量核对再读数据，小文件不能展开成超大内存。 */
const MAX_VERTICES = 1_500_000, MAX_TRIANGLES = 3_000_000, MAX_PIECES = 512, MAX_DEPTH = 128;

type Raw = Omit<Piece, 'normal'> & { normal: Float32Array | null };
type Shape = { cof: number[]; det: number };

/** 节点自身变换，按 glTF 的列主序给出 16 个数；matrix 与平移、旋转、缩放二选一。 */
function local(node: Json): number[] {
  const m = node.matrix;
  if (m !== undefined) {
    if (!Array.isArray(m) || m.length !== 16 || !m.every(Number.isFinite) || m[3] !== 0 || m[7] !== 0 || m[11] !== 0 || m[15] !== 1) {
      reject('模型节点的变换无效。');
    }
    return m;
  }
  const t = node.translation ?? [0, 0, 0], q = node.rotation ?? [0, 0, 0, 1], s = node.scale ?? [1, 1, 1];
  if (t.length !== 3 || q.length !== 4 || s.length !== 3 || ![...t, ...q, ...s].every(Number.isFinite)) reject('模型节点的变换无效。');
  const norm = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(norm > 1e-12)) reject('模型节点的变换无效。');
  const [x, y, z, w] = q.map((v: number) => v / norm), [sx, sy, sz] = s;
  // 列主序的 T·R·S，与 three.js 的 compose 一致。
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    t[0], t[1], t[2], 1,
  ];
}

/** 列主序矩阵相乘 a·b，先做 b 再做 a。 */
function times(a: number[], b: number[]): number[] {
  return Array.from({ length: 16 }, (_, i) => {
    const r = i % 4, c = i - r;
    return a[r] * b[c] + a[4 + r] * b[c + 1] + a[8 + r] * b[c + 2] + a[12 + r] * b[c + 3];
  });
}

/** 世界矩阵的线性部分：伴随矩阵（列主序，不除行列式）与行列式，用来换算法线并识别镜像和零缩放。 */
function shape(m: number[]): Shape {
  const a = m[0], b = m[1], c = m[2], d = m[4], e = m[5], f = m[6], g = m[8], h = m[9], i = m[10];
  const cof = [
    e * i - f * h, c * h - b * i, b * f - c * e,
    f * g - d * i, a * i - c * g, c * d - a * f,
    d * h - e * g, b * g - a * h, a * e - b * d,
  ];
  const det = a * cof[0] + b * cof[3] + c * cof[6], unit = Math.max(...[a, b, c, d, e, f, g, h, i].map(Math.abs));
  if (!(Math.abs(det) > 1e-12 * unit ** 3)) reject('模型节点的缩放为零，无法烘焙变换。');
  return { cof, det };
}

/** 读出逐顶点的浮点属性；三通道的颜色补上不透明的 alpha。 */
function attribute(glb: Glb, index: number, types: string[], count: number, width: number, label: string): Float32Array {
  const item = glb.json.accessors?.[index];
  if (!item || !types.includes(item.type) || !(item.componentType in SCALE)) reject(`${label}的数值类型不受支持。`);
  if (item.count !== count) reject(`${label}与顶点数量不一致。`);
  const size = item.type === 'VEC4' ? 4 : item.type === 'VEC3' ? 3 : 2;
  const data = accessor(glb, index, item.type, item.componentType).data;
  const out = new Float32Array(count * width), scale = SCALE[item.componentType];
  for (let i = 0; i < count; i++) for (let c = 0; c < size; c++) {
    const value = data[i * size + c] * scale;
    if (!Number.isFinite(value)) reject(`${label}含有无效数值。`);
    out[i * width + c] = value;
  }
  if (size === 3) for (let i = 3; i < out.length; i += width) out[i] = 1;
  return out;
}

/** 按三角面累加出单位法线，朝外由逆时针绕序决定。 */
function faceNormals(position: Float32Array, index: Uint32Array): Float32Array {
  const normal = new Float32Array(position.length);
  for (let t = 0; t < index.length; t += 3) {
    const a = 3 * index[t], b = 3 * index[t + 1], c = 3 * index[t + 2];
    const u = [position[b] - position[a], position[b + 1] - position[a + 1], position[b + 2] - position[a + 2]];
    const v = [position[c] - position[a], position[c + 1] - position[a + 1], position[c + 2] - position[a + 2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    for (const i of [a, b, c]) { normal[i] += n[0]; normal[i + 1] += n[1]; normal[i + 2] += n[2]; }
  }
  for (let i = 0; i < normal.length; i += 3) {
    const length = Math.hypot(normal[i], normal[i + 1], normal[i + 2]);
    if (length > 0) { normal[i] /= length; normal[i + 1] /= length; normal[i + 2] /= length; }
  }
  return normal;
}

/** 读出一个三角面图元并烘焙节点变换：镜像的节点翻转绕序，法线按逆转置矩阵换算后归一。 */
function read(glb: Glb, primitive: Json, world: number[], linear: Shape, budget: { vertices: number; triangles: number }): Raw {
  const { attributes } = primitive;
  if ((primitive.mode ?? 4) !== 4) reject('只支持三角面网格，请把模型转换为三角形。');
  if (primitive.targets?.length) reject('暂不支持带形态键的模型。');
  const declared = (index: number): Json => {
    const item = glb.json.accessors?.[index];
    if (!item) reject('网格的顶点属性缺少数据。');
    return item;
  };
  const count = declared(attributes?.POSITION).count;
  const size = primitive.indices === undefined ? count : declared(primitive.indices).count;
  if (!Number.isInteger(count) || !Number.isInteger(size) || !(count > 0) || size % 3 !== 0) reject('三角面网格的顶点或索引数量无效，或不是 3 的倍数。');
  if (budget.vertices + count > MAX_VERTICES || budget.triangles + size / 3 > MAX_TRIANGLES) {
    reject('模型顶点或三角面过多，请先简化模型再试绑。', 'TOO_COMPLEX');
  }
  budget.vertices += count; budget.triangles += size / 3;
  const source = accessor(glb, attributes.POSITION, 'VEC3', FLOAT).data as Float32Array;
  const position = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const x = source[3 * i], y = source[3 * i + 1], z = source[3 * i + 2];
    if (!Number.isFinite(x + y + z)) reject('顶点坐标含有无效数值。');
    position[3 * i] = world[0] * x + world[4] * y + world[8] * z + world[12];
    position[3 * i + 1] = world[1] * x + world[5] * y + world[9] * z + world[13];
    position[3 * i + 2] = world[2] * x + world[6] * y + world[10] * z + world[14];
  }
  const index = new Uint32Array(size);
  if (primitive.indices === undefined) for (let i = 0; i < size; i++) index[i] = i;
  else {
    const type = declared(primitive.indices).componentType;
    if (![UINT, USHORT, BYTE].includes(type)) reject('三角形索引的数值类型不受支持。');
    const data = accessor(glb, primitive.indices, 'SCALAR', type).data;
    for (let i = 0; i < size; i++) {
      if (!(data[i] < count)) reject('三角形索引引用了不存在的顶点。');
      index[i] = data[i];
    }
  }
  if (linear.det < 0) for (let t = 0; t < size; t += 3) { const swap = index[t + 1]; index[t + 1] = index[t + 2]; index[t + 2] = swap; }
  let normal: Float32Array | null = null;
  if (attributes.NORMAL !== undefined) {
    if (declared(attributes.NORMAL).count !== count) reject('法线与顶点数量不一致。');
    const data = accessor(glb, attributes.NORMAL, 'VEC3', FLOAT).data as Float32Array;
    const out = new Float32Array(3 * count), { cof, det } = linear, bad: number[] = [];
    for (let i = 0; i < count; i++) {
      const x = data[3 * i], y = data[3 * i + 1], z = data[3 * i + 2];
      if (!Number.isFinite(x + y + z)) reject('顶点法线含有无效数值。');
      const a = (cof[0] * x + cof[1] * y + cof[2] * z) / det, b = (cof[3] * x + cof[4] * y + cof[5] * z) / det, c = (cof[6] * x + cof[7] * y + cof[8] * z) / det;
      const length = Math.hypot(a, b, c);
      if (length > 1e-12) out.set([a / length, b / length, c / length], 3 * i); else bad.push(i);
    }
    // 文件里的零法线按所在的三角面重算。
    if (bad.length) {
      const flat = faceNormals(position, index);
      for (const i of bad) out.set(flat.subarray(3 * i, 3 * i + 3), 3 * i);
    }
    normal = out;
  }
  const uv = attributes.TEXCOORD_0 === undefined ? null : attribute(glb, attributes.TEXCOORD_0, ['VEC2'], count, 2, '贴图坐标');
  const color = attributes.COLOR_0 === undefined ? undefined : attribute(glb, attributes.COLOR_0, ['VEC3', 'VEC4'], count, 4, '顶点颜色');
  const material = primitive.material;
  if (material !== undefined && !glb.json.materials?.[material]) reject('网格引用了不存在的材质。');
  return { position, normal, index, uv, ...(color ? { color } : {}), ...(material !== undefined ? { material } : {}) };
}

/** 推断原件是否朝 +X（需换轴）：比较 .53~.80H 胸肩手臂层的 X/Z 最大宽度与逐层投票，脚缝作补充。证据不足返回 null。 */
function facingHint(raw: Raw[], low: number[], high: number[]): boolean | null {
  const scale = 1 / (high[1] - low[1]), cx = (low[0] + high[0]) / 2, cz = (low[2] + high[2]) / 2;
  const BAND = 8, FOOT = 10;
  const bands = Array.from({ length: BAND }, () => ({ x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity, n: 0 }));
  const feet = Array.from({ length: FOOT }, () => ({ xn: -Infinity, xp: Infinity, zn: -Infinity, zp: Infinity }));
  for (const piece of raw) {
    const p = piece.position;
    for (let t = 0; t < piece.index.length; t++) {
      const v = 3 * piece.index[t], fy = (p[v + 1] - low[1]) * scale, x = p[v], z = p[v + 2];
      if (fy >= .53 && fy <= .80) {
        const b = bands[Math.min(BAND - 1, Math.floor((fy - .53) / .27 * BAND))];
        b.n++;
        if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x;
        if (z < b.z0) b.z0 = z; if (z > b.z1) b.z1 = z;
      }
      if (fy >= 0 && fy < .4) {
        const f = feet[Math.min(FOOT - 1, Math.floor(fy / .4 * FOOT))];
        const rx = x - cx, rz = z - cz;
        if (rx < 0) { if (rx > f.xn) f.xn = rx; } else if (rx < f.xp) f.xp = rx;
        if (rz < 0) { if (rz > f.zn) f.zn = rz; } else if (rz < f.zp) f.zp = rz;
      }
    }
  }
  let xWide = 0, zWide = 0, xVotes = 0, zVotes = 0;
  for (const b of bands) {
    if (!b.n) continue;
    const w = (b.x1 - b.x0) * scale, d = (b.z1 - b.z0) * scale;
    if (Math.max(w, d) < .03) continue;
    if (w > xWide) xWide = w;
    if (d > zWide) zWide = d;
    if (w > d * 1.02) xVotes++; else if (d > w * 1.02) zVotes++;
  }
  let gapX = 0, gapZ = 0, splitX = 0, splitZ = 0;
  for (const f of feet) {
    const gx = Number.isFinite(f.xn) && Number.isFinite(f.xp) ? Math.max(0, f.xp - f.xn) * scale : 0;
    const gz = Number.isFinite(f.zn) && Number.isFinite(f.zp) ? Math.max(0, f.zp - f.zn) * scale : 0;
    gapX += gx; gapZ += gz;
    if (gx > .012) splitX++;
    if (gz > .012) splitZ++;
  }
  const footTurn = gapZ >= .05 && gapZ > gapX * 1.5 && splitZ >= 2 && splitZ > splitX;
  const footStay = gapX >= .05 && gapX > gapZ * 1.5 && splitX >= 2 && splitX > splitZ;
  const spread = 1.15, faceX = xWide > 0 && zWide >= xWide * spread && zVotes > xVotes && zVotes >= 2;
  const faceZ = zWide > 0 && xWide >= zWide * spread && xVotes > zVotes && xVotes >= 2;
  const asym = Math.abs(xWide - zWide) > Math.max(xWide, zWide) * .04;
  let hint: boolean | null = faceX ? true : faceZ ? false : asym && footTurn ? true : asym && footStay ? false : null;
  if (hint === true && footStay) hint = null;
  if (hint === false && footTurn) hint = null;
  return hint;
}

export function readBiped(data: Buffer): { glb: Glb; position: Float32Array; parts: Piece[]; triangles: number } {
  const glb = parseGlb(data), { json } = glb;
  if (json.skins?.length || json.animations?.length) reject('这个 GLB 已有骨骼或动作，不需要试绑。');
  // 按场景顺序先序遍历，每个节点只允许出现一次，循环引用和多个父节点都拒绝。
  const scene = json.scenes?.[json.scene ?? 0];
  const roots: number[] = Array.isArray(scene?.nodes) ? scene.nodes : [];
  const stack: [number, number[], number][] = [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push([roots[i], IDENTITY, 1]);
  const seen = new Set<number>(), found: [Json, number[]][] = [];
  while (stack.length) {
    const [i, parent, depth] = stack.pop()!;
    const node = json.nodes?.[i], children = node?.children ?? [];
    if (!node || depth > MAX_DEPTH || seen.has(i) || !Array.isArray(children)) {
      reject('GLB 节点层级无效：节点缺失、循环引用、层级过深或被多次引用。');
    }
    seen.add(i);
    const world = times(parent, local(node));
    if (!world.every(Number.isFinite)) reject('模型节点的变换无效。');
    if (node.mesh !== undefined) found.push([node, world]);
    for (let c = children.length - 1; c >= 0; c--) stack.push([children[c], world, depth + 1]);
  }
  const budget = { vertices: 0, triangles: 0 }, raw: Raw[] = [];
  for (const [node, world] of found) {
    const mesh = json.meshes?.[node.mesh];
    if (!mesh || !Array.isArray(mesh.primitives) || !mesh.primitives.length) reject('网格数据无效。');
    if (raw.length + mesh.primitives.length > MAX_PIECES) reject('模型的部件过多，请先合并材质或网格。', 'TOO_COMPLEX');
    const linear = shape(world);
    const name = typeof mesh.name === 'string' ? mesh.name : typeof node.name === 'string' ? node.name : '';
    for (const primitive of mesh.primitives) raw.push({ ...read(glb, primitive, world, linear, budget), ...(name ? { name } : {}) });
  }
  if (!raw.length) reject('默认场景里没有可见网格。');
  // 包围盒只统计被三角形用到的顶点，游离的顶点不参与缩放和落地。
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (const piece of raw) {
    const p = piece.position;
    for (let t = 0; t < piece.index.length; t++) {
      const v = 3 * piece.index[t];
      for (let a = 0; a < 3; a++) {
        if (p[v + a] < low[a]) low[a] = p[v + a];
        if (p[v + a] > high[a]) high[a] = p[v + a];
      }
    }
  }
  const span = [high[0] - low[0], high[1] - low[1], high[2] - low[2]];
  if (!(span[1] > 0) || span[1] < Math.max(span[0], span[2]) * .5) reject('模型不是 Y 向上直立的，请在导出工具里改成 Y 向上后再试绑。');
  // 全身包围盒只作基线；上身和双脚强烈指向相反且整体 X/Z 差距小时才改判。
  const globalTurned = span[2] > span[0], hint = facingHint(raw, low, high);
  const close = Math.min(span[0], span[2]) >= Math.max(span[0], span[2]) * .75;
  const turned = hint !== null && hint !== globalTurned && close ? hint : globalTurned, k = HEIGHT / span[1];
  if (!Number.isFinite(k)) reject('模型尺寸无效。');
  const middle = [(low[0] + high[0]) / 2, low[1], (low[2] + high[2]) / 2];
  const parts = raw.map(piece => {
    const { position, index } = piece;
    for (let i = 0; i < position.length; i += 3) {
      const x = (position[i] - middle[0]) * k, y = (position[i + 1] - middle[1]) * k, z = (position[i + 2] - middle[2]) * k;
      position[i] = turned ? -z : x; position[i + 1] = y; position[i + 2] = turned ? x : z;
    }
    let normal = piece.normal;
    if (normal) {
      if (turned) for (let i = 0; i < normal.length; i += 3) { const x = normal[i]; normal[i] = -normal[i + 2]; normal[i + 2] = x; }
    } else normal = faceNormals(position, index);
    return { ...piece, normal };
  });
  const position = new Float32Array(budget.vertices * 3);
  let offset = 0;
  for (const piece of parts) { position.set(piece.position, offset); offset += piece.position.length; }
  return { glb, position, parts, triangles: budget.triangles };
}
