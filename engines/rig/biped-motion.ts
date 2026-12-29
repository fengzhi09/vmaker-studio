// 通用双足人形的六段原地动作：走、说、抬、跑、递、蹲。上身按关键角度做 FK，双腿用两段 IK 踩住地面。
// 每根骨的旋转都从它实际的静止方向转到目标方向，T 姿、A 姿和不同身材因此共用同一套动作，骨长不变。
import { reject } from './glb.js';
import { CLIPS, FPS, FRAMES, type Clip } from './motion.js';
import type { Bone } from './rig.js';

type V = [number, number, number];
type Q = [number, number, number, number];
type Pose = { q: Q; p: V };
type Side = 'L' | 'R';
/** 手臂关键角度，单位度。lift 是向外抬起（0 贴身下垂，90 平举），swing 是向前摆，bend 是屈肘，twist 是上臂自转，hand 是手腕绕世界轴的转动。 */
type Arm = { lift: number; swing: number; bend: number; twist: number; hand?: Q };
/** 脚踝轨迹。dz 与 lift 是相对静止位置的前后、高度（米），pitch 正值脚尖向下，yaw 是脚尖外展，planted 表示这一帧踩地。 */
type Footing = { dz: number; lift: number; pitch: number; yaw: number; planted: boolean };
/** 肩 S、肘 E、腕 W 与髋 T、膝 K、踝 A 的静止位置。 */
type Limb = { S: V; E: V; W: V; T: V; K: V; A: V };
/** 每侧鞋底按 2 毫米 z 格取最低 y 后的代表点。 */
type Sole = { y: number; z: number }[];
type Rig = { bones: Bone[]; index: Map<string, number>; at(name: string): V; limb: Record<Side, Limb>; legLen: Record<Side, number>; soles: Record<Side, Sole> };

const SIDES: Side[] = ['L', 'R'];
const SIGN = { L: 1, R: -1 };
const HANG: Arm = { lift: 10, swing: 4, bend: 12, twist: 0 };
const rad = Math.PI / 180, tau = Math.PI * 2;
const X: V = [1, 0, 0], Y: V = [0, 1, 0], Z: V = [0, 0, 1];
const STILL: V = [0, 0, 0], NONE: Q = [0, 0, 0, 1];

const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a: V, k: number): V => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: V): V => mul(a, 1 / (len(a) || 1));

// 四元数 xyzw。qmul(a, b) 表示先转 b 再转 a，qrot 用四元数转动向量。
const qmul = (a: Q, b: Q): Q => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const qinv = (q: Q): Q => [-q[0], -q[1], -q[2], q[3]];
const qrot = (q: Q, v: V): V => {
  const axis: V = [q[0], q[1], q[2]], t = mul(cross(axis, v), 2);
  return add(v, add(mul(t, q[3]), cross(axis, t)));
};
const qaxis = (axis: V, angle: number): Q => {
  const s = Math.sin(angle / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
};
/** 把单位方向 u 转到 v 的最短旋转。两者相反时，绕任意一条垂直于 u 的轴转半圈。 */
const qfrom = (u: V, v: V): Q => {
  const w = 1 + dot(u, v);
  if (w < 1e-9) return qaxis(unit(cross(Math.abs(u[0]) < .9 ? X : Y, u)), Math.PI);
  const c = cross(u, v), k = 1 / (Math.hypot(c[0], c[1], c[2], w) || 1);
  return [c[0] * k, c[1] * k, c[2] * k, w * k];
};
/** 依次绕世界 Z、X、Y 轴滚转、俯仰、偏航，角度单位度。 */
const euler = (yaw: number, pitch: number, roll: number): Q => qmul(qaxis(Y, yaw * rad), qmul(qaxis(X, pitch * rad), qaxis(Z, roll * rad)));
const ease = (x: number) => { const t = Math.min(1, Math.max(0, x)); return t * t * (3 - 2 * t); };
/** t 在 a 到 b 之间升到 1，保持到 c，再在 d 之前落回 0。 */
const pulse = (t: number, a: number, b: number, c: number, d: number) => ease((t - a) / (b - a)) - ease((t - c) / (d - c));

/** 一次跨步里的脚踝轨迹，p 为周期相位，0 是这只脚落地。支撑期匀速后移；摆动期前摆并抬起，两端的速度与支撑期衔接。 */
function stepping(p: number, run: boolean, legLen: number): Footing {
  const duty = run ? .36 : .6, reach = (run ? .28 : .36) * legLen, land = run ? 6 : -10, push = run ? 42 : 24;
  if (p < duty) {
    const u = p / duty;
    return { dz: reach * (1 - 2 * u), lift: 0, pitch: land * (1 - ease(u / .18)) + push * ease((u - .62) / .38), yaw: 0, planted: true };
  }
  const w = (p - duty) / (1 - duty), travel = w - Math.sin(tau * w) / (tau * duty);
  return {
    dz: reach * (2 * travel - 1), lift: (run ? .2 : .09) * legLen * Math.sin(Math.PI * w) ** 2, yaw: 0, planted: false,
    pitch: push * (1 - ease((w - .05) / .8)) + (run ? 14 : 8) * Math.sin(Math.PI * w) + land * ease((w - .1) / .9),
  };
}

/** 从规范化顶点取每侧 y<=.12 的脚底点云，按 z 每 2mm 一格保留最低点；没有点时为空表。 */
function solesOf(position: Float32Array | undefined): Record<Side, Sole> {
  const bins: Record<Side, Map<number, { y: number; z: number }>> = { L: new Map(), R: new Map() };
  if (position) {
    for (let i = 0; i + 2 < position.length; i += 3) {
      const x = position[i], y = position[i + 1];
      if (y > .12 || x === 0) continue;
      const z = position[i + 2], side: Side = x > 0 ? 'L' : 'R';
      const key = Math.floor(z / .002), known = bins[side].get(key);
      if (!known || y < known.y) bins[side].set(key, { y, z });
    }
  }
  return { L: [...bins.L.values()], R: [...bins.R.values()] };
}

function prepare(bones: Bone[], position?: Float32Array): Rig {
  const index = new Map(bones.map((bone, i) => [bone.name, i]));
  const at = (name: string): V => {
    const i = index.get(name);
    if (i === undefined) reject(`骨骼缺少 ${name}，无法生成通用动作。`);
    const rest = bones[i].rest;
    return [rest[0], rest[1], rest[2]];
  };
  const limb = (side: Side): Limb => ({
    S: at(`UpperArm.${side}`), E: at(`ForeArm.${side}`), W: at(`Hand.${side}`),
    T: at(`Thigh.${side}`), K: at(`Shin.${side}`), A: at(`Foot.${side}`),
  });
  const L = limb('L'), R = limb('R');
  for (const name of ['Hips', 'Spine', 'Chest', 'Neck', 'Head', 'Jaw']) at(name);
  const size = (l: Limb) => len(sub(l.K, l.T)) + len(sub(l.A, l.K));
  return { bones, index, at, limb: { L, R }, legLen: { L: size(L), R: size(R) }, soles: solesOf(position) };
}

/** 第 cut 段第 t 秒时每根骨的世界旋转与关节位置。没有直接摆动的骨留空，输出时随父骨刚性跟随。 */
function perform(rig: Rig, cut: number, t: number): (Pose | undefined)[] {
  const { at, limb, legLen } = rig;
  const out: (Pose | undefined)[] = rig.bones.map(() => undefined);
  /** 把骨 name 挂到父骨的当前姿态上，并记下世界姿态。关节位置都由静止偏移经父骨旋转得到，骨长因此不变。 */
  const place = (name: string, q: Q, root: V = STILL): Pose => {
    const i = rig.index.get(name)!, bone = rig.bones[i], parent = bone.parent >= 0 ? out[bone.parent] : undefined;
    const pose: Pose = { q, p: parent ? add(parent.p, qrot(parent.q, sub(at(name), at(rig.bones[bone.parent].name)))) : add(at(name), root) };
    return (out[i] = pose);
  };

  const run = cut === 3, walking = cut === 0 || run, duty = run ? .36 : .6;
  // 一个周期是一步，0 为左脚落地。跑步取每秒 5/3 步，三秒恰好五步。正弦频率都是 beat 的整数倍，片段首尾接得上。
  const phase = (t * (run ? 5 / 3 : 1)) % 1, beat = tau / 3;
  const lead = Math.cos(tau * phase), shift = Math.cos(tau * (phase - duty / 2));
  const raise = cut === 2 ? pulse(t, .25, .95, 2.15, 2.9) : 0;
  const offer = cut === 4 ? ease((t - .3) / 1) - ease((t - 2.1) / .85) : 0;
  const squat = cut === 5 ? pulse(t, .3, 1.25, 1.95, 2.9) : 0;
  // 示范口型不依赖语音，按音节节奏开合，开头和结尾收拢。
  const speech = cut === 1 ? Math.max(0, Math.sin(tau * 4.3 * t + .8 * Math.sin(tau * 1.7 * t))) ** 1.6
    * (.45 + .55 * Math.abs(Math.sin(tau * 2.9 * t))) * ease((t - .15) / .2) * (1 - ease((t - 2.5) / .3)) : 0;

  const feet = { L: stepping(phase, run, legLen.L), R: stepping((phase + .5) % 1, run, legLen.R) };
  if (!walking) for (const side of SIDES) feet[side] = { dz: 0, lift: 0, pitch: 0, yaw: 7 * squat, planted: true };
  // 脚跟着地或脚尖蹬离时，踝点绕接触点升降。pivot 是接触点到踝的前后距离，脚底最低点始终停在离地 lift 的高度。
  const ankle = (side: Side): V => {
    const { A } = limb[side], f = feet[side], sp = Math.sin(f.pitch * rad), cp = Math.cos(f.pitch * rad);
    const pivot = sp > 0 ? .18 * legLen[side] : -.6 * A[1];
    const z = A[2] + f.dz + A[1] * sp + pivot * (1 - cp);
    const sole = rig.soles[side];
    if (walking && sole.length) {
      // 用真实鞋底点云求俯仰后最低点，踝高恰好把最低点抬到离地 lift 加 1.5mm 鞋底裕量。
      let low = Infinity;
      for (const p of sole) low = Math.min(low, (p.y - A[1]) * cp - (p.z - A[2]) * sp);
      return [A[0], f.lift + .0015 - low, z];
    }
    return [A[0], A[1] + f.lift + A[1] * (cp - 1) + pivot * sp, z];
  };
  const ankles = { L: ankle('L'), R: ankle('R') };

  // ceiling 是腿几乎伸直时髋关节够得到踝的最大高度。跨步两端压到它以下，脚就不必伸长去够地面。
  const ceiling = (side: Side, dz: number) => {
    const { T, A } = limb[side], cap = .994 * legLen[side];
    return A[1] + Math.sqrt(Math.max(0, cap * cap - dz * dz - (T[0] - A[0]) ** 2 - (T[2] - A[2]) ** 2));
  };
  const reach = (run ? .28 : .36) * legLen.L;
  const top = Math.min(limb.L.T[1], ceiling('L', 0), ceiling('R', 0)), bottom = Math.min(ceiling('L', reach), ceiling('R', reach));
  // 站立时膝微屈，下蹲按腿长比例下沉。走路的髋在双支撑期最低、支撑中期最高；跑步在支撑中期最低，腾空时最高。
  const stand = limb.L.T[1] - (.003 + .55 * squat) * legLen.L;
  const bounce = (1 - Math.cos(tau * 2 * (phase - duty / 2))) / 2;
  const height = !walking ? stand : run ? top - (.064 - .05 * bounce) * legLen.L
    : top - (top - bottom) / .9 * (1 + Math.cos(tau * 2 * (phase - .05))) / 2;
  const drop = height - limb.L.T[1];
  // lead 为 1 时左脚在前，手臂与同侧的腿反相；shift 为 1 时重心偏向左腿。
  let root: V = [0, drop, 0], hip: V = STILL, chest: V = STILL, face: V = STILL;
  if (walking) {
    root = [(run ? .015 : .025) * legLen.L * shift, drop, 0];
    hip = [(run ? -4 : -2.5) * lead, run ? 3 : 0, (run ? 1.5 : 2.5) * shift];
    chest = [(run ? 7 : 3.5) * lead, run ? 11 : 2, -(run ? .5 : .8) * shift];
    face = [-chest[0] * .5 + 2 * Math.sin(tau * 2 * phase), 1.2 * Math.sin(tau * 4 * phase), 0];
  } else if (cut === 1) {
    root = [.006 * Math.sin(2 * beat * t), drop, .003 * Math.sin(3 * beat * t + 1)];
    chest = [5 * Math.sin(2 * beat * t), .8, 0];
    face = [13 * Math.sin(2 * beat * t + .4), 2 + 4 * speech + 1.5 * Math.sin(5 * beat * t), 3 * Math.sin(beat * t + 1)];
  } else if (cut === 2) {
    root = [.012 * raise, drop, 0];
    chest = [4 * raise, 0, -4 * raise];
    face = [14 * raise, 3 * raise, -6 * raise];
  } else if (cut === 4) {
    root = [0, drop, .02 * offer];
    chest = [0, 4 * offer, 0];
    face = [0, 3 * offer + 1.5 * offer * Math.sin(5 * beat * t), 0];
  } else {
    root = [0, drop, -.24 * legLen.L * squat];
    hip = [0, -8 * squat, 0];
    chest = [0, 30 * squat, 0];
    face = [0, 4 * squat, 0];
  }
  // 再按每条踩地的腿封顶，髋不会高到腿要伸直才够得着。
  for (const side of SIDES) {
    if (!feet[side].planted) continue;
    const { T } = limb[side], cap = .994 * legLen[side];
    const dx = root[0] + T[0] - ankles[side][0], dz = root[2] + T[2] - ankles[side][2];
    root[1] = Math.min(root[1], ankles[side][1] + Math.sqrt(Math.max(0, cap * cap - dx * dx - dz * dz)) - T[1]);
  }

  const hips = place('Hips', euler(hip[0], hip[1], hip[2]), root);
  place('Spine', euler(hip[0] + .4 * (chest[0] - hip[0]), hip[1] + .4 * (chest[1] - hip[1]), hip[2] + .4 * (chest[2] - hip[2])));
  const torso = place('Chest', euler(chest[0], chest[1], chest[2]));
  face[1] += chest[1] * .3;   // 头抵消一部分躯干前倾，视线保持向前
  const half = (k: number) => chest[k] + .5 * (face[k] - chest[k]);
  place('Neck', euler(half(0), half(1), half(2)));
  const head = place('Head', euler(face[0], face[1], face[2]));
  place('Jaw', qmul(qaxis(X, 7 * speech * rad), head.q));

  const gesture = pulse(t, .2, .75, 2.5, 2.95), wag = Math.sin(8 * beat * t);
  const armPose = (side: Side): Arm => {
    const s = SIGN[side];
    if (walking) return { lift: run ? 14 : 10, swing: -s * (run ? 45 : 20) * lead, bend: (run ? 95 : 22) - s * (run ? 10 : 12) * lead, twist: 0 };
    if (cut === 4) return { lift: 10, swing: 4 + 46 * offer, bend: 12 + 63 * offer, twist: 0, hand: qaxis(Y, -s * 25 * offer * rad) };
    if (cut === 5) return { lift: 14, swing: 4 + 50 * squat, bend: 12 + 58 * squat, twist: 0 };
    if (cut === 2) return side === 'L'
      ? { lift: 10 + 140 * raise, swing: 4 + 8 * raise, bend: 12 + 46 * raise + 6 * raise * wag, twist: -80 * raise, hand: qaxis(Z, 24 * raise * Math.sin(8 * beat * t + 1.2) * rad) }
      : HANG;
    if (side === 'L') return { lift: 10 + 5 * gesture, swing: 4 + 32 * gesture + 6 * gesture * Math.sin(3 * beat * t), bend: 12 + 70 * gesture - 16 * gesture * speech, twist: -15 * gesture };
    return { lift: 10, swing: 4 + 3 * Math.sin(2 * beat * t + 2), bend: 12, twist: 0 };
  };
  for (const side of SIDES) {
    const { S, E, W } = limb[side], a = armPose(side), s = SIGN[side];
    const lifted = a.lift * rad, swung = a.swing * rad;
    // 目标方向先写在胸廓的坐标里再转到世界，躯干前倾或转身时手臂跟着走。上臂按静止臂向转到目标方向后再自转。
    const aim = qrot(torso.q, [s * Math.sin(lifted) * Math.cos(swung), -Math.cos(lifted) * Math.cos(swung), Math.sin(swung)]);
    const upperArm = qmul(qaxis(aim, s * a.twist * rad), qfrom(unit(sub(E, S)), aim));
    // 前臂在随上臂转过来的方向上，朝上臂带过来的前方屈肘，相当于合页，不带多余扭转。
    const carried = qrot(upperArm, unit(sub(W, E))), toward = qrot(upperArm, Z);
    const fold = unit(sub(toward, mul(carried, dot(toward, carried))));
    const foreArm = qmul(qfrom(carried, unit(add(mul(carried, Math.cos(a.bend * rad)), mul(fold, Math.sin(a.bend * rad))))), upperArm);
    place(`UpperArm.${side}`, upperArm);
    place(`ForeArm.${side}`, foreArm);
    place(`Hand.${side}`, a.hand ? qmul(a.hand, foreArm) : foreArm);
  }

  for (const side of SIDES) {
    const { T, K, A } = limb[side], f = feet[side], thigh = len(sub(K, T)), shin = len(sub(A, K));
    const joint = add(hips.p, qrot(hips.q, sub(T, at('Hips'))));
    const span = sub(ankles[side], joint), along = unit(span), d = Math.max(1e-6, Math.min(len(span), .999 * legLen[side]));
    // 膝盖落在髋踝连线的前方。踝够不到时把踝拉回腿长以内，骨长不变。
    const ahead = (thigh * thigh - shin * shin + d * d) / (2 * d);
    const guide: V = [SIGN[side] * .1, 0, 1];
    let pole = sub(guide, mul(along, dot(guide, along)));
    if (dot(pole, pole) < 1e-6) pole = sub(Y, mul(along, along[1]));
    const knee = add(add(joint, mul(along, ahead)), mul(unit(pole), Math.sqrt(Math.max(0, thigh * thigh - ahead * ahead))));
    const end = add(joint, mul(along, d));
    place(`Thigh.${side}`, qfrom(unit(sub(K, T)), unit(sub(knee, joint))));
    place(`Shin.${side}`, qfrom(unit(sub(A, K)), unit(sub(end, knee))));
    // 脚掌保持与地面平行，只带步态的俯仰和站姿的外展。
    place(`Foot.${side}`, qmul(qaxis(X, f.pitch * rad), qaxis(Y, f.yaw * SIGN[side] * rad)));
  }
  return out;
}

/** 六段原地动作，输出布局与 animate 相同：每根骨一条按帧排列的旋转四元数与位移。 */
export function animateBiped(bones: Bone[], position?: Float32Array): Clip[] {
  const rig = prepare(bones, position);
  const rest = (bone: Bone): V => [bone.rest[0], bone.rest[1], bone.rest[2]];
  return CLIPS.map((name, cut) => {
    const tracks = bones.map(bone => {
      const track = { rotation: new Float32Array(FRAMES * 4), translation: new Float32Array(FRAMES * 3) };
      const parent = bone.parent >= 0 ? bones[bone.parent] : undefined;
      // 非根骨的局部位移恒为静止偏移，只需写一次。
      if (parent) for (let n = 0; n < FRAMES; n++) track.translation.set(sub(rest(bone), rest(parent)), 3 * n);
      return track;
    });
    for (let n = 0; n < FRAMES; n++) {
      const world = perform(rig, cut, n / FPS);
      bones.forEach((bone, j) => {
        const parent = bone.parent >= 0 ? world[bone.parent] : undefined;
        // 没有直接摆动的骨随父骨刚性跟随。
        const mine = world[j] ?? (world[j] = parent
          ? { q: parent.q, p: add(parent.p, qrot(parent.q, sub(rest(bone), rest(bones[bone.parent])))) }
          : { q: NONE, p: rest(bone) });
        const q: Q = parent ? qmul(qinv(parent.q), mine.q) : mine.q;
        const r = tracks[j].rotation, k = 4 * (n - 1);
        // 四元数逐帧同号，导出后才能线性插值。
        if (n && q[0] * r[k] + q[1] * r[k + 1] + q[2] * r[k + 2] + q[3] * r[k + 3] < 0) {
          for (let c = 0; c < 4; c++) q[c] = -q[c];
        }
        r.set(q, 4 * n);
        // 根骨的位移是世界坐标里的绝对位置。
        if (!parent) tracks[j].translation.set(mine.p, 3 * n);
      });
    }
    return { name, frames: FRAMES, bones: tracks };
  });
}
