// 未绑定的静态人形或长袍 GLB → 带骨骼、权重和六段动作的 GLB。纯本地计算，不依赖 Blender 或外部服务。
import { readBiped, type Piece } from './biped-mesh.js';
import { animateBiped } from './biped-motion.js';
import { repairComponents } from './components.js';
import { encode, encodeBiped } from './export.js';
import { loadSurface, type Surface } from './figure.js';
import { fitBiped } from './fit.js';
import { parseGlb, reject, RigError } from './glb.js';
import { nonHumanReason } from './human-shape.js';
import { animate } from './motion.js';
import { reduce, skeleton, type Bone, type Decimate } from './rig.js';
import { skin } from './skin.js';
import { weightBiped } from './weights.js';

export type Profile = 'biped' | 'robe';
export type RigResult = { glb: Buffer; profile: Profile; bones: number; triangles: number; clips: string[] };
export type RigOptions = { decimate?: Decimate; budget?: number; signal?: AbortSignal };

/** 横切高度从小腿到膝盖上方，这个范围里分开的两腿之间是空的。 */
const HEM_LEVELS = [.15, .25, .35, .45, .55];

/** 连体下摆：每一层横切面上，中线 x=0 的前后都有表面。左右分开的两腿至少在一层留出缝隙。 */
export function joinedHem(position: Float32Array, index: Uint32Array): boolean {
  const front = new Uint8Array(HEM_LEVELS.length), back = new Uint8Array(HEM_LEVELS.length);
  const at = (v: number, a: number) => position[3 * v + a];
  for (let t = 0; t + 2 < index.length; t += 3) {
    const low = Math.min(at(index[t], 1), at(index[t + 1], 1), at(index[t + 2], 1));
    const high = Math.max(at(index[t], 1), at(index[t + 1], 1), at(index[t + 2], 1));
    if (low > HEM_LEVELS[HEM_LEVELS.length - 1] || high < HEM_LEVELS[0]) continue;
    for (let l = 0; l < HEM_LEVELS.length; l++) {
      const level = HEM_LEVELS[l];
      if (level < low || level > high) continue;
      const x: number[] = [], z: number[] = [];
      // 三角形与水平面的交线：跨过平面的边取交点，落在平面上的顶点直接计入。
      for (let e = 0; e < 3; e++) {
        const p = index[t + e], q = index[t + (e + 1) % 3];
        if (at(p, 1) === level) { x.push(at(p, 0)); z.push(at(p, 2)); }
        if ((at(p, 1) < level) !== (at(q, 1) < level)) {
          const k = (level - at(p, 1)) / (at(q, 1) - at(p, 1));
          x.push(at(p, 0) + k * (at(q, 0) - at(p, 0)));
          z.push(at(p, 2) + k * (at(q, 2) - at(p, 2)));
        }
      }
      if (x.length < 2 || Math.min(...x) > 0 || Math.max(...x) < 0) continue;
      const depth = z.reduce((sum, v) => sum + v, 0) / z.length;
      if (depth > 0) front[l] = 1;
      if (depth < 0) back[l] = 1;
    }
  }
  return front.every(Boolean) && back.every(Boolean);
}

/** 连体下摆还要通过旧版轮廓检查才算长袍；不通过的交给通用人形分支。 */
function robeSurface(data: Buffer): Surface | undefined {
  try { return loadSurface(data); }
  catch (err) { if (err instanceof RigError) return undefined; throw err; }
}

/** 旧版宽袖长袍：减面后按固定分区蒙皮。进入后出错直接报错，不再回退到通用人形。 */
async function robe(surface: Surface, options: RigOptions): Promise<RigResult> {
  const { signal } = options;
  const mesh = await reduce(surface, options.decimate, options.budget ?? 252_000, signal);
  signal?.throwIfAborted();
  const bones = skeleton();
  const body = skin(mesh, bones);
  signal?.throwIfAborted();
  const clips = animate(bones);
  return {
    glb: encode(surface.glb, surface.material, body, bones, clips), profile: 'robe',
    bones: bones.length, triangles: body.index.length / 3, clips: clips.map(c => c.name),
  };
}

type Box = { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number };
type ArmChain = { upper: Box; fore: Box; hand: Box };

/** 垂手静态人偶的臂、前臂、手掌常各是一块独立网格。仅当两侧都能从同侧独立块中找到对称的垂手链时，按块的实际边界重算肩肘腕。 */
function fitHangingArms(parts: Piece[], bones: Bone[]) {
  const boxes = parts.map(piece => {
    const b = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
    const p = piece.position;
    for (let i = 0; i < p.length; i += 3) {
      const v = [p[i], p[i + 1], p[i + 2]];
      for (let a = 0; a < 3; a++) { if (v[a] < b[2 * a]) b[2 * a] = v[a]; if (v[a] > b[2 * a + 1]) b[2 * a + 1] = v[a]; }
    }
    return { x0: b[0], x1: b[1], y0: b[2], y1: b[3], z0: b[4], z1: b[5] };
  }).filter(b => b.x1 > b.x0 && b.y1 > b.y0);
  const H = Math.max(0, ...boxes.map(b => b.y1));
  if (!(H > 0.4)) return;
  const metre = (v: number) => v * H / 1.76;
  const chains: Record<'L' | 'R', ArmChain | null> = { L: null, R: null };
  for (const [s, name] of [[1, 'L'], [-1, 'R']] as const) {
    const blocks = boxes.filter(b => {
      const inner = s > 0 ? b.x0 : -b.x1, outer = s > 0 ? b.x1 : -b.x0;
      const mid = (inner + outer) / 2;
      return inner > metre(.08) && mid > metre(.16) && mid < metre(.31)
        && outer - inner <= metre(.24) && b.y0 >= .22 * H && b.y1 < .79 * H;
    });
    const midY = (b: Box) => (b.y0 + b.y1) / 2;
    let span = 0;
    for (const upper of blocks) for (const fore of blocks) for (const hand of blocks) {
      if (upper === fore || fore === hand || upper === hand) continue;
      if (!(midY(hand) < midY(fore) && midY(fore) < midY(upper))) continue;
      if (hand.y1 < fore.y0 - metre(.08) || fore.y1 < upper.y0 - metre(.08)) continue;
      const x0 = Math.min(upper.x0, fore.x0, hand.x0), x1 = Math.max(upper.x1, fore.x1, hand.x1);
      const y0 = Math.min(upper.y0, fore.y0, hand.y0), y1 = Math.max(upper.y1, fore.y1, hand.y1);
      if (x1 - x0 >= metre(.26) || y0 > .33 * H || y1 < .60 * H || y1 - y0 <= span) continue;
      span = y1 - y0;
      chains[name] = { upper, fore, hand };
    }
  }
  const L = chains.L, R = chains.R;
  if (!L || !R) return;
  for (const key of ['upper', 'fore', 'hand'] as const) {
    const a = L[key], b = R[key];
    const dx = (a.x0 + a.x1) / 2 + (b.x0 + b.x1) / 2;
    if (Math.abs(dx) > metre(.05) || Math.abs(a.y0 - b.y0) > metre(.08) || Math.abs(a.y1 - b.y1) > metre(.08)
      || Math.abs((a.x1 - a.x0) - (b.x1 - b.x0)) > metre(.05)) return;
  }
  const pair = (key: keyof ArmChain) => {
    const a = L[key], b = R[key];
    return {
      cx: (Math.abs((a.x0 + a.x1) / 2) + Math.abs((b.x0 + b.x1) / 2)) / 2,
      cz: ((a.z0 + a.z1) / 2 + (b.z0 + b.z1) / 2) / 2,
      y0: (a.y0 + b.y0) / 2, y1: (a.y1 + b.y1) / 2,
    };
  };
  const U = pair('upper'), F = pair('fore'), Hd = pair('hand');
  const S = [U.cx, U.y1 - metre(.07), U.cz];
  const E = [F.cx, .65 * U.y0 + .35 * F.y1, F.cz];
  const W = [Hd.cx, Math.min(Hd.y1, F.y0) + metre(.02), Hd.cz];
  if (!(S[1] > E[1] && E[1] > W[1])) return;
  const writes: [string, number[]][] = [
    ['UpperArm.L', S], ['ForeArm.L', E], ['Hand.L', W],
    ['UpperArm.R', [-S[0], S[1], S[2]]], ['ForeArm.R', [-E[0], E[1], E[2]]], ['Hand.R', [-W[0], W[1], W[2]]],
  ];
  if (writes.some(([name]) => !bones.some(b => b.name === name))) return;
  for (const [name, p] of writes) {
    const bone = bones.find(b => b.name === name);
    if (bone) bone.rest.set(p);
  }
}

export async function rigHumanoid(data: Buffer, options: RigOptions = {}): Promise<RigResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  // 已有骨骼或动作的模型在分流之前拒绝，两条分支都不会接收。
  const { json } = parseGlb(data);
  if (json.skins?.length || json.animations?.length) reject('这个 GLB 已有骨骼或动作，不需要自动绑骨。');
  const { glb, position, parts, triangles } = readBiped(data);
  signal?.throwIfAborted();
  if (parts.length === 1 && joinedHem(position, parts[0].index)) {
    const surface = robeSurface(data);
    signal?.throwIfAborted();
    if (surface) return robe(surface, options);
  }
  signal?.throwIfAborted();
  const shapeIssue = nonHumanReason(position);
  if (shapeIssue) reject(shapeIssue);
  const bones = fitBiped(position);
  fitHangingArms(parts, bones);
  signal?.throwIfAborted();
  const { joints, weights } = weightBiped(position, bones);
  repairComponents(parts, bones, joints, weights);
  signal?.throwIfAborted();
  const clips = animateBiped(bones, position);
  return {
    glb: encodeBiped(glb, parts, joints, weights, bones, clips), profile: 'biped',
    bones: bones.length, triangles, clips: clips.map(c => c.name),
  };
}

export { RigError } from './glb.js';
export { CLIPS } from './motion.js';
