// 取出场景里唯一的静态网格，换算到“向上 +Y、朝前 +Z、左手 +X、身高 1.76”的规范坐标，再按轮廓判断是不是长袍人形。
import { accessor, parseGlb, reject, type Glb, type Json } from './glb.js';

export const HEIGHT = 1.76;
export type Surface = {
  position: Float32Array; normal: Float32Array; uv: Float32Array | null; index: Uint32Array;
  glb: Glb; material: number;
};

/** 节点只允许平移和正的缩放，返回对角缩放与平移；旋转、镜像、斜切一律拒绝。 */
function axisAligned(node: Json): { scale: number[]; move: number[] } {
  let m = node.matrix;
  if (!m) {
    const t = node.translation ?? [0, 0, 0], q = node.rotation ?? [0, 0, 0, 1], s = node.scale ?? [1, 1, 1];
    if ([...t, ...q, ...s].length !== 10 || ![...t, ...q, ...s].every(Number.isFinite)) reject('模型节点的变换无效。');
    const [x, y, z, w] = q, [sx, sy, sz] = s;
    m = [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
      2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
      2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0, t[0], t[1], t[2], 1];
  }
  if (m.length !== 16 || !m.every(Number.isFinite) || m[3] !== 0 || m[7] !== 0 || m[11] !== 0 || m[15] !== 1) {
    reject('模型节点的变换无效。');
  }
  const unit = Math.max(1, ...m.map(Math.abs));
  if ([1, 2, 4, 6, 8, 9].some(i => Math.abs(m[i]) > 1e-6 * unit) || m[0] <= 0 || m[5] <= 0 || m[10] <= 0) {
    reject('模型节点带有旋转或镜像，请先在导出工具里应用变换，保持 Y 向上、直立。');
  }
  return { scale: [m[0], m[5], m[10]], move: [m[12], m[13], m[14]] };
}

function singleMesh(json: Json) {
  if (json.skins?.length || json.animations?.length) reject('这个 GLB 已有骨骼或动作，不需要试绑。');
  if (json.meshes?.length !== 1 || json.meshes[0].primitives?.length !== 1) {
    reject('试绑只支持由一个网格组成的模型，请先合并或删除多余部件。');
  }
  const scene = json.scenes?.[json.scene ?? 0];
  const found: Json[] = [];
  const seen = new Set<number>();
  const visit = (i: number, depth: number) => {
    const node = json.nodes?.[i];
    if (!node || depth > 64 || seen.has(i)) reject('GLB 节点层级无效。');
    seen.add(i);
    if (node.mesh !== undefined) found.push(node);
    for (const child of node.children ?? []) visit(child, depth + 1);
  };
  for (const root of scene?.nodes ?? []) visit(root, 1);
  if (found.length !== 1 || found[0].mesh !== 0) reject('默认场景里必须恰好有一个可见网格。');
  const primitive = json.meshes[0].primitives[0];
  if ((primitive.mode ?? 4) !== 4) reject('只支持三角面网格，请把模型转换为三角形。');
  if (primitive.targets?.length) reject('暂不支持带形态键的模型。');
  if (primitive.indices === undefined) reject('网格缺少三角形索引，请重新导出。');
  const material = primitive.material;
  if (material === undefined || !Array.isArray(json.materials) || !json.materials[material]) {
    reject('网格没有可用的材质，请先给模型指定材质。');
  }
  return { node: found[0], primitive, material };
}

const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unitAxis = (i: number) => [0, 1, 2].map(j => (j === i ? 1 : 0));

/** 轮廓比例与左右对称性只认直立的宽袖长袍人形，其余给出中文原因并拒绝。 */
function humanoid(p: Float32Array, count: number) {
  const band = (low: number, high: number) => {
    let width = 0, depth = 0, left = 0, right = 0, n = 0;
    for (let i = 0; i < count; i++) {
      const x = p[3 * i], y = p[3 * i + 1];
      if (y < low || y >= high) continue;
      width = Math.max(width, Math.abs(x)); depth = Math.max(depth, Math.abs(p[3 * i + 2]));
      if (x > 0) left += x; else right -= x;
      n++;
    }
    return { width, depth, balance: (left + right) > 1e-6 ? Math.max(left, right) / (left + right) : .5, n };
  };
  if (band(1.54, HEIGHT).width > .19 || band(1.54, HEIGHT).depth > .2) {
    reject('顶部不是收窄的头部，不像站立的宽袖长袍人形。');
  }
  if (band(1.36, 1.4).width > .13 || band(1.36, 1.4).depth > .17) reject('颈部没有收窄，无法确定头和躯干的分界。');
  const cuff = band(.7, .96), hem = band(0, .1);
  if (cuff.width < .27) reject('双臂没有垂在身侧展开，目前只支持宽袖垂手的站姿长袍人形。');
  if (hem.width < .13) reject('下摆没有散开，目前只支持长及脚面的长袍人形。');
  for (const [low, high] of [[.1, .35], [.35, .6], [.6, .85], [.85, 1.1], [1.1, 1.3]]) {
    const { balance, n } = band(low, high);
    if (n < count * .004 || balance > .6) reject('左右轮廓不对称，不像正对前方直立的人形。');
  }
}

export function loadSurface(data: Buffer): Surface {
  const glb = parseGlb(data);
  const { node, primitive, material } = singleMesh(glb.json);
  const attrs = primitive.attributes;
  const indexType = glb.json.accessors[primitive.indices]?.componentType;
  if (![5125, 5123, 5121].includes(indexType)) reject('三角形索引的数值类型不受支持。');
  const index = accessor(glb, primitive.indices, 'SCALAR', indexType);
  const position = accessor(glb, attrs.POSITION, 'VEC3', 5126);
  const normal = attrs.NORMAL === undefined ? undefined : accessor(glb, attrs.NORMAL, 'VEC3', 5126);
  const uv = attrs.TEXCOORD_0 === undefined ? undefined : accessor(glb, attrs.TEXCOORD_0, 'VEC2', 5126);
  const count = position.count;
  const indices = new Uint32Array(index.count);
  for (let i = 0; i < index.count; i++) {
    const v = index.data[i];
    if (!(v < count)) reject('三角形索引引用了不存在的顶点。');
    indices[i] = v;
  }
  if (index.count % 3 !== 0) reject('三角形索引数量不是 3 的倍数。');
  if ((normal && normal.count !== count) || (uv && uv.count !== count)) reject('法线或贴图坐标与顶点数量不一致。');
  const p = position.data as Float32Array;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count * 3; i++) {
    if (!Number.isFinite(p[i])) reject('顶点坐标含有无效数值。');
    const a = i % 3;
    min[a] = Math.min(min[a], p[i]); max[a] = Math.max(max[a], p[i]);
  }
  const { scale, move } = axisAligned(node);
  const extent = max.map((v, a) => (v - min[a]) * scale[a]);
  const order = [0, 1, 2].sort((a, b) => extent[b] - extent[a]);
  const [up, side, front] = order;
  const handed = cross(unitAxis(side), unitAxis(up)).reduce((sum, v, a) => sum + v * unitAxis(front)[a], 0);
  const flip = handed >= 0 ? 1 : -1;
  const k = HEIGHT / extent[up];
  const origin = [0, 1, 2].map(a => (min[a] + max[a]) / 2 * scale[a] + move[a]);
  origin[up] = min[up] * scale[up] + move[up];
  const width = extent[side] / extent[up], depth = extent[front] / extent[up];
  if (width < .28 || width > .95 || depth < .08 || depth > .5) {
    reject('长宽高比例不像直立的宽袖长袍人形，请使用正面直立、双臂垂放的全身模型。');
  }
  const canon = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    for (const a of [0, 1, 2]) {
      const raw = a === 0 ? side : a === 1 ? up : front;
      canon[3 * i + a] = (p[3 * i + raw] * scale[raw] + move[raw] - origin[raw]) * k * (raw === side ? flip : 1);
    }
    if (normal) {
      const n = normal.data as Float32Array;
      normals[3 * i] = n[3 * i + side] * flip; normals[3 * i + 1] = n[3 * i + up]; normals[3 * i + 2] = n[3 * i + front];
    }
  }
  if (!normal) {
    for (let t = 0; t < indices.length; t += 3) {
      const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]];
      const u = [canon[3 * b] - canon[3 * a], canon[3 * b + 1] - canon[3 * a + 1], canon[3 * b + 2] - canon[3 * a + 2]];
      const v = [canon[3 * c] - canon[3 * a], canon[3 * c + 1] - canon[3 * a + 1], canon[3 * c + 2] - canon[3 * a + 2]];
      const n = cross(u, v);
      for (const i of [a, b, c]) { normals[3 * i] += n[0]; normals[3 * i + 1] += n[1]; normals[3 * i + 2] += n[2]; }
    }
    for (let i = 0; i < count; i++) {
      const length = Math.hypot(normals[3 * i], normals[3 * i + 1], normals[3 * i + 2]) || 1;
      for (let a = 0; a < 3; a++) normals[3 * i + a] /= length;
    }
  }
  humanoid(canon, count);
  return {
    position: canon, normal: normals, uv: uv ? Float32Array.from(uv.data as Float32Array) : null, index: indices, glb, material,
  };
}
