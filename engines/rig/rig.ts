// 长袍人形的骨骼与分区常数。全部数值都在“身高 1.76、脚底 y=0、朝前 +Z、左手 +X”的规范坐标里。
import { reject } from './glb.js';

export type Body = {
  position: Float32Array; normal: Float32Array; uv: Float32Array | null; index: Uint32Array;
};
export type Bone = { name: string; parent: number; rest: Float64Array };
export type Decimate = (mesh: Body, lock: Uint8Array, budget: number) => Uint32Array | Promise<Uint32Array>;

export const SECTORS = 8;
export const ROWS = [0, .07, .108, .15, .19, .236, .272, .309, .355, .393, .445, .49, .55, .634, .721, .812, .9, .97];
export const TRIANGLE_BUDGET = 252_000;

export const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));
export const smooth = (v: number) => { const t = clamp(v, 0, 1); return t * t * (3 - 2 * t); };
export const blend = (a: number, b: number, t: number) => (1 - t) * a + t * b;
/** 与 numpy.interp 一致的分段线性插值。 */
export function interp(x: number, xs: number[], ys: number[]) {
  if (x <= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; i++) {
    if (x <= xs[i]) return ys[i - 1] + (ys[i] - ys[i - 1]) * (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
  }
  return ys[ys.length - 1];
}

const SIDES = [[-1, 'R'], [1, 'L']] as const;
const blendPoint = (a: number[], b: number[], t: number) => a.map((v, i) => blend(v, b[i], t));

/** 髋、脊、胸、颈、头、下颌、眼睑，两侧的上臂、前臂、手、五节垂袖、大腿、小腿、脚，以及八扇十七行的袍摆。 */
export function skeleton(): Bone[] {
  const bones: Bone[] = [];
  const add = (name: string, parent: string | null, rest: number[]) => {
    bones.push({ name, parent: parent === null ? -1 : bones.findIndex(b => b.name === parent), rest: Float64Array.from(rest) });
  };
  add('Hips', null, [0, .862, 0]); add('Spine', 'Hips', [0, 1.042, 0]); add('Chest', 'Spine', [0, 1.185, .001]);
  add('Neck', 'Chest', [0, 1.325, 0]); add('Head', 'Neck', [0, 1.403, .008]);
  add('Jaw', 'Head', [0, 1.47, .046]); add('Lid', 'Head', [0, 1.517, .108]);
  for (const [s, b] of SIDES) {
    const S = [s * .162, 1.254, 0], E = [s * .278, 1.016, .005], W = [s * .421, .8, .089];
    add('UpperArm.' + b, 'Chest', S); add('ForeArm.' + b, 'UpperArm.' + b, E); add('Hand.' + b, 'ForeArm.' + b, W);
    for (let j = 0; j < 5; j++) add(`Sleeve${j}.` + b, 'ForeArm.' + b, blendPoint(E, W, j / 4));
    add('Thigh.' + b, 'Hips', [s * .074, .851, 0]); add('Shin.' + b, 'Thigh.' + b, [s * .066, .45, .01]);
    add('Foot.'+b, 'Shin.' + b, [s * .055, .053, -.019]);
  }
  for (let a = 0; a < SECTORS; a++) {
    const th = a * 2 * Math.PI / SECTORS;
    ROWS.forEach((y, j) => add(`Silk_${a}_${j}`, 'Hips', [.199 * Math.sin(th), y, .158 * Math.cos(th)]));
  }
  return bones;
}

export class Union {
  parent: Int32Array;
  constructor(count: number) { this.parent = Int32Array.from({ length: count }, (_, i) => i); }
  find(i: number): number { while (this.parent[i] !== i) i = this.parent[i]; return i; }
  join(a: number, b: number) { a = this.find(a); b = this.find(b); if (a !== b) this.parent[b] = a; }
}

/** 位置相差小于 1e-6 的顶点视为同一点，切口与连通性都按焊接后的编号判断。 */
export function weldOf(position: Float32Array) {
  const seen = new Map<string, number>();
  const weld = new Int32Array(position.length / 3);
  for (let i = 0; i < weld.length; i++) {
    const key = `${Math.round(position[3 * i] * 1e6)},${Math.round(position[3 * i + 1] * 1e6)},${Math.round(position[3 * i + 2] * 1e6)}`;
    const known = seen.get(key);
    if (known === undefined) { seen.set(key, i); weld[i] = i; } else weld[i] = known;
  }
  return weld;
}

/** 按面重心分出袖子(1)与鞋(2)，其余为袍身(0)；每一类只保留最大的两块连通面。 */
export function labelsOf(position: Float32Array, index: Uint32Array) {
  const weld = weldOf(position);
  const count = index.length / 3;
  const label = new Uint8Array(count);
  const centroid = (f: number, axis: number) =>
    (position[3 * index[3 * f] + axis] + position[3 * index[3 * f + 1] + axis] + position[3 * index[3 * f + 2] + axis]) / 3;
  for (let f = 0; f < count; f++) {
    const y = centroid(f, 1);
    const limit = interp(y, [.45, .53, .6, .68, .75, .83, .91, .97, 1.11], [.256, .219, .209, .197, .186, .176, .17, .166, .17]);
    label[f] = Math.abs(centroid(f, 0)) > limit && y > .45 && y < .978 ? 1 : y < .059 ? 2 : 0;
  }
  for (const kind of [1, 2]) {
    const union = new Union(position.length / 3);
    const faces: number[] = [];
    for (let f = 0; f < count; f++) {
      if (label[f] !== kind) continue;
      faces.push(f);
      union.join(weld[index[3 * f]], weld[index[3 * f + 1]]); union.join(weld[index[3 * f]], weld[index[3 * f + 2]]);
    }
    const size = new Map<number, number>();
    for (const f of faces) { const r = union.find(weld[index[3 * f]]); size.set(r, (size.get(r) ?? 0) + 1); }
    const kept = new Set([...size].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([r]) => r));
    for (const f of faces) if (!kept.has(union.find(weld[index[3 * f]]))) label[f] = 0;
  }
  return { label, weld };
}

/** 丢掉没有再被引用的顶点，让后面的权重计算不必遍历减面前的全部顶点。 */
export function compact(mesh: Body, index: Uint32Array): Body {
  const used = new Int32Array(mesh.position.length / 3).fill(-1);
  const order: number[] = [];
  for (let i = 0; i < index.length; i++) {
    const v = index[i];
    if (used[v] < 0) { used[v] = order.length; order.push(v); }
  }
  const count = order.length;
  const pick = (a: Float32Array | null, width: number) => {
    if (!a) return null;
    const out = new Float32Array(count * width);
    for (let i = 0; i < count; i++) for (let c = 0; c < width; c++) out[i * width + c] = a[order[i] * width + c];
    return out;
  };
  const next = new Uint32Array(index.length);
  for (let i = 0; i < index.length; i++) next[i] = used[index[i]];
  return { position: pick(mesh.position, 3)!, normal: pick(mesh.normal, 3)!, uv: pick(mesh.uv, 2), index: next };
}

/** 超出面数预算时减面。脸部（y 1.394 到 1.584、鼻尖一侧）锁定不动。 */
export async function reduce(mesh: Body, decimate: Decimate | undefined, budget: number, signal?: AbortSignal): Promise<Body> {
  const count = mesh.position.length / 3;
  if (mesh.index.some(v => v >= count) || mesh.index.length % 3 !== 0) reject('三角形索引无效。');
  if (mesh.index.length / 3 <= budget) return mesh;
  if (!decimate) reject('模型三角面过多，需要 meshoptimizer 减面后才能试绑。', 'TOO_COMPLEX');
  const lock = new Uint8Array(count);
  for (let i = 0; i < count; i++) lock[i] = mesh.position[3 * i + 1] > 1.394 && mesh.position[3 * i + 1] < 1.584 && mesh.position[3 * i + 2] > .067 ? 1 : 0;
  const index = await decimate(mesh, lock, budget);
  signal?.throwIfAborted();
  if (index.length % 3 !== 0 || index.length / 3 > budget * 1.05 || index.some(v => v >= count)) {
    reject('减面结果无效，请先简化模型再试绑。', 'TOO_COMPLEX');
  }
  return compact(mesh, index);
}
