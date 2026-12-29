// 六段原地动作：走、说、抬、跑、递、蹲。每段 72 帧、24 fps，根节点不位移，可直接循环。
import { interp, smooth, type Bone } from './rig.js';

export const FRAMES = 72;
export const FPS = 24;
export const CLIPS = ['走路', '说话', '抬手', '跑步', '递物', '下蹲'] as const;
export type Pose = { rotation: Float32Array; translation: Float32Array };
export type Clip = { name: string; frames: number; bones: Pose[] };

type V = [number, number, number];
type M = number[];
const I: M = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const rad = Math.PI / 180;
const V = (...x: number[]): V => [x[0], x[1], x[2]];
const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a: V, k: number): V => [a[0] * k, a[1] * k, a[2] * k];
const mix = (a: V, b: V, t: number): V => add(mul(a, 1 - t), mul(b, t));
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const length = (a: V) => Math.sqrt(dot(a, a));
const unit = (a: V): V => mul(a, 1 / (length(a) || 1));
const mm = (a: M, b: M): M => [0, 1, 2].flatMap(r => [0, 1, 2].map(c => a[3 * r] * b[c] + a[3 * r + 1] * b[3 + c] + a[3 * r + 2] * b[6 + c]));
const mt = (a: M): M => [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]];
const mv = (a: M, v: V): V => [dot([a[0], a[1], a[2]], v), dot([a[3], a[4], a[5]], v), dot([a[6], a[7], a[8]], v)];
const X = (d: number): M => { const c = Math.cos(d * rad), s = Math.sin(d * rad); return [1, 0, 0, 0, c, -s, 0, s, c]; };
const Y = (d: number): M => { const c = Math.cos(d * rad), s = Math.sin(d * rad); return [c, 0, s, 0, 1, 0, -s, 0, c]; };
const Z = (d: number): M => { const c = Math.cos(d * rad), s = Math.sin(d * rad); return [c, -s, 0, s, c, 0, 0, 0, 1]; };
const fromAxis = (v: V): M => {
  const angle = length(v);
  if (angle < 1e-12) return I;
  const [x, y, z] = mul(v, 1 / angle), c = Math.cos(angle), s = Math.sin(angle), k = 1 - c;
  return [c + k * x * x, k * x * y - s * z, k * x * z + s * y, k * y * x + s * z, c + k * y * y, k * y * z - s * x,
    k * z * x - s * y, k * z * y + s * x, c + k * z * z];
};
/** 行主序旋转矩阵的旋转向量，走最短弧。 */
const toAxis = (m: M): V => {
  const q = quat(m);
  q.forEach((_, i) => { if (q[3] < 0) q[i] = -q[i]; });
  const angle = 2 * Math.acos(Math.min(1, q[3]));
  if (angle < 1e-9) return [0, 0, 0];
  return mul([q[0], q[1], q[2]], angle / Math.sin(angle / 2));
};
export function quat(m: M): [number, number, number, number] {
  const trace = m[0] + m[4] + m[8];
  if (trace > 0) {
    const s = 2 * Math.sqrt(trace + 1);
    return [(m[7] - m[5]) / s, (m[2] - m[6]) / s, (m[3] - m[1]) / s, .25 * s];
  }
  if (m[0] > m[4] && m[0] > m[8]) {
    const s = 2 * Math.sqrt(1 + m[0] - m[4] - m[8]);
    return [.25 * s, (m[1] + m[3]) / s, (m[2] + m[6]) / s, (m[7] - m[5]) / s];
  }
  if (m[4] > m[8]) {
    const s = 2 * Math.sqrt(1 + m[4] - m[0] - m[8]);
    return [(m[1] + m[3]) / s, .25 * s, (m[5] + m[7]) / s, (m[2] - m[6]) / s];
  }
  const s = 2 * Math.sqrt(1 + m[8] - m[0] - m[4]);
  return [(m[2] + m[6]) / s, (m[5] + m[7]) / s, .25 * s, (m[3] - m[1]) / s];
}
const interpR = (a: M, b: M, t: number) => mm(fromAxis(mul(toAxis(mm(b, mt(a))), t)), a);
const axis = (s: number, a: number, b: number) => mm(X(-b), Z(s * a));
const segment = (a: V, b: V): M => {
  const d = sub(b, a);
  return axis(1, Math.asin(d[0] / (length(d) || 1)) / rad, Math.atan2(d[2], -d[1]) / rad);
};
const ease = (t: number) => smooth(t);
const baseArm = (s: number) => [V(s * .162, 1.254, 0), V(s * .278, 1.016, .005), V(s * .421, .8, .089)] as const;
const ROWS = [0, .07, .108, .15, .19, .236, .272, .309, .355, .393, .445, .49, .55, .634, .721, .812, .9, .97];
const SIDES = [-1, 1];
const NAME = { '-1': 'R', '1': 'L' } as Record<string, string>;

function step(phase: number, running: boolean): [number, number, number] {
  const duty = running ? .355 : .594, period = running ? .625 : 1, speed = running ? 2.18 : 1.03;
  const reach = speed * period * duty * .5;
  let dz: number, h = 0, ang: number;
  if (phase <= duty) {
    const p = phase / duty;
    dz = reach * (1 - 2 * p);
    ang = -10 * (1 - ease(p / .21)) + (running ? 31 : 23) * ease((p - .68) / .32);
  } else {
    const p = (phase - duty) / (1 - duty);
    dz = reach * (2 * ease(p) - 1) - speed * period * (1 - duty) * p * (1 - p) * (1 - 2 * p);
    ang = (running ? 31 : 23) + (running ? 19 : 9) * Math.sin(Math.PI * p) - (running ? 41 : 33) * ease((p - .12) / .7);
    h = running ? .2 * Math.sin(Math.PI * p) ** 1.54 * (1 + .48 * Math.cos(Math.PI * p)) : .085 * Math.sin(Math.PI * p) ** 1.4;
  }
  const th = ang * rad;
  return [dz, h + Math.max(.145 * Math.sin(th), -.049 * Math.sin(th)) + .049 * (Math.cos(th) - 1), ang];
}

/** 单帧里每根骨骼的世界旋转与关节位置。 */
function evaluate(bones: Bone[], ids: Map<string, number>, i: number) {
  const cut = Math.floor(i / FRAMES), n = i % FRAMES;
  const t = n / FPS, u = n / (FRAMES - 1);
  const k = cut === 5 ? ease((t - .22) / 1.05) - ease((t - 1.72) / 1.17) : 0;
  const l = cut === 2 ? ease((t - .18) / 1.1) - ease((t - 2.01) / .98) : 0;
  const o = cut === 4 ? ease((t - .3) / 1.65) : 0;
  const walking = cut === 0 || cut === 3, running = cut === 3;
  const a = 2 * Math.PI * t * (running ? 1.6 : 1);
  const gait = Math.cos(a + (running ? .36 : -.1));
  const bob = walking ? (running ? -.036 : -.017) * Math.cos(2 * a - (running ? 2.21 : .74)) : .004 * Math.sin(t * 3);
  const lateral = walking ? (running ? -.041 * Math.sin(a - .27) : -.041 * Math.sin(a - .27)) : -.009 * Math.sin(t * 1.6);
  const trans = V(lateral, bob - .441 * k + (running ? -.021 : walking ? -.007 : 0), -.193 * k + .016 * o);
  const turn = walking ? (running ? 7 : 4) * gait : -3 * l + 2 * Math.sin(2 * t);
  const lean = (running ? 11 : walking ? 2 : .7) + 21 * k + 6 * o;
  const chest = mm(mm(Y(turn), X(lean)), Z(walking ? (running ? 4 : 1.35) * Math.sin(a - .36) : -.9 * Math.sin(t * 2) - 3 * l));
  const hipTurn = mm(Y(-turn * .68), Z(walking ? 1.7 * Math.sin(a) : .4 * Math.sin(t)));
  const G = bones.map(() => ({ r: I.slice() as M, p: [0, 0, 0] as V }));
  const put = (name: string, r: M, p: V) => { const j = ids.get(name)!; G[j].r = r; G[j].p = p; };
  const world = (name: string, point: V): V => {
    const j = ids.get(name)!;
    return add(mv(G[j].r, sub(point, [...bones[j].rest] as V)), G[j].p);
  };
  const child = (name: string, r: M) => {
    const parent = bones[ids.get(name)!].parent;
    put(name, r, world(bones[parent].name, [...bones[ids.get(name)!].rest] as V));
  };
  put('Hips', hipTurn, add([...bones[ids.get('Hips')!].rest] as V, trans));
  child('Spine', interpR(hipTurn, chest, .66));
  child('Chest', chest);
  let yaw: number, nod: number;
  if (cut === 1) { yaw = 12 - 16 * ease((t - .15) / 1.4) + 7 * ease((t - 1.85) / .92); nod = 1.3 + 3.1 * Math.sin(t * 4.9) + .8 * Math.sin(t * 10); }
  else if (cut === 2) { yaw = -18 * l + 6 * Math.sin(t * 2); nod = 4 * l; }
  else if (cut === 4) { yaw = 9 - 8 * o; nod = 3 + 8 * o + 3 * Math.sin(t * 2.1); }
  else if (cut === 5) { yaw = 16 * Math.sin(t * 1.25); nod = 25 * k + 6 * Math.sin(t * 1.45); }
  else { yaw = turn * .28 + 6 * Math.sin(t * 1.7); nod = lean * .42 + 1.65 * Math.sin(a * 2 + .3); }
  const head = mm(mm(Y(yaw), X(nod)), Z(1.6 * Math.sin(3 * t)));
  child('Neck', interpR(chest, head, .46));
  child('Head', head);
  // 示范口型不依赖语音：按音节节奏开合下颌，开头和结尾收拢。
  const speech = cut === 1
    ? Math.max(0, Math.sin(2 * Math.PI * 4.3 * t + .8 * Math.sin(2 * Math.PI * 1.7 * t))) ** 1.6
      * (.45 + .55 * Math.abs(Math.sin(2 * Math.PI * 2.9 * t))) * smooth((t - .15) / .2) * (1 - smooth((t - 2.5) / .3)) : 0;
  child('Jaw', mm(head, X(8.1 * speech)));
  const blink = (cut === 1 ? [.43, 2.42] : [1.975]).reduce((sum, at) => sum + Math.exp(-(((t - at) / .069) ** 2)), 0);
  child('Lid', head);
  const lid = ids.get('Lid')!;
  G[lid].p = add(G[lid].p, mv(head, V(0, -.0081 * blink, .0012 * blink)));
  const box = V(0, 1.053 + .102 * o + .026 * Math.sin(Math.PI * o) + bob, .324 + .219 * o);
  for (const s of SIDES) {
    const b = NAME[String(s)];
    const [S, E, W] = baseArm(s);
    const sp = world('Chest', [...S]);
    const upperLength = length(sub([...E], [...S])), foreLength = length(sub([...W], [...E]));
    const bend = s * (running ? Math.cos(a + .21) : Math.cos(a - .15));
    let upper: M, fore: M, hand: M;
    if (walking) {
      const elbow = (running ? 43 : 17.7) * bend + (running ? -11 : -4);
      const flex = running ? 76 + 8 * bend : 22 + 5 * bend;
      upper = axis(s, running ? 13 : 11, elbow); fore = axis(s, running ? -10 : 4, elbow + flex); hand = axis(s, running ? -13 : 4, elbow + flex - 12);
    } else if (cut === 4) {
      const dest = add(box, V(s * .151, .012, -.061));
      const delta = sub(dest, sp), d = length(delta), along = unit(delta);
      const bendNormal = unit(sub(V(s * .72, -1, -.26), mul(along, dot(along, V(s * .72, -1, -.26)))));
      const m = (upperLength ** 2 - foreLength ** 2 + d ** 2) / (2 * d);
      const elbow = add(add(sp, mul(along, m)), mul(bendNormal, Math.sqrt(Math.max(0, upperLength ** 2 - m * m))));
      upper = segment(sp, elbow); fore = segment(elbow, dest); hand = axis(s, -25, 93);
    } else {
      const h = s < 0 ? l : 0;
      upper = axis(s, 11 + 13 * h + 9 * k, 3 + 1.8 * s * Math.sin(2 * t) + 63 * h + 12 * k);
      fore = axis(s, 3 - 21 * h - 11 * k, 24 + 3 * Math.cos(2.3 * t) + 137 * h + 47 * k);
      hand = axis(s, 4 - 17 * h + 7 * h * Math.sin(6 * t), 6 + 165 * h + 13 * h * Math.sin(4 * t) + 30 * k);
    }
    const uR = mm(upper, mt(segment([...S], [...E]))), fR = mm(fore, mt(segment([...E], [...W]))), wR = mm(hand, mt(axis(s, 13, 6)));
    const ep = add(sp, mv(uR, sub([...E], [...S]))), wp = add(ep, mv(fR, sub([...W], [...E])));
    put('UpperArm.' + b, uR, sp); put('ForeArm.' + b, fR, ep); put('Hand.' + b, wR, wp);
    // 垂袖跟在前臂下方，并拖后一点。
    for (let j = 0; j < 5; j++) {
      const zc = j / 4;
      const off = walking ? V(s * (.024 + .012 * Math.sin(a)), .006, -.035 * s * Math.sin(a + .25 * j))
        : V(s * (.014 + .004 * Math.cos(3 * t)), .01, .008 * Math.sin(6 * t - .37 * j));
      let cloth = interpR(I, fR, .225 * zc);
      if (cut === 4) cloth = mm(Y(-s * (46 + 12 * o)), X(-7));
      else if (cut === 2 && s < 0) cloth = mm(Y(-s * 26 * l), X(-l * 14));
      else if (running) cloth = mm(Y(-s * (31 + 18 * bend)), X(-14 * zc));
      else if (k > 0) cloth = mm(Y(-s * 26 * k), X(-k * 10));
      const sway = Math.sin(Math.PI * zc);
      put(`Sleeve${j}.` + b, cloth, add(add(mix(ep, wp, zc), mul(off, sway)),
        add(mul(V(s * .014, -.019, .01), sway), V(0, s < 0 ? -.13 * zc * l : 0, 0))));
    }
    // 脚与膝在世界坐标里求解。
    const [dz, h, ang] = walking ? step((t * (running ? 1.6 : 1) + (s > 0 ? .5 : 0)) % 1, running) : [0, 0, 0];
    const ankle = V(s * (.062 + .014 * k), .053 + h, -.019 + dz);
    const hip = world('Hips', [...bones[ids.get('Thigh.' + b)!].rest] as V);
    const axisK = unit(sub(ankle, hip));
    const dirK = V(.14 * s + .15 * k * s, 0, 1);
    const dK = unit(sub(dirK, mul(axisK, dot(dirK, axisK))));
    const span = sub(ankle, hip);
    const knee = add(mul(add(hip, ankle), .5), mul(dK, Math.sqrt(Math.max(.0001, .404 ** 2 - dot(span, span) * .25))));
    put('Thigh.' + b, segment(hip, knee), hip); put('Shin.' + b, segment(knee, ankle), knee);
    put('Foot.' + b, mm(Y(s * (1.8 + 6 * k)), X(ang)), ankle);
  }
  // 袍摆每根骨骼管一小片下摆，低处跟脚走，高处固定在髋部。
  for (let a0 = 0; a0 < 8; a0++) {
    const th = 2 * Math.PI * a0 / 8, sx = Math.sin(th), cz = Math.cos(th);
    const s = sx > .001 ? 1 : -1;
    const foot = G[ids.get('Foot.' + NAME[String(s)])!].p;
    const other = sub(G[ids.get('Foot.' + NAME[String(-s)])!].p, V(0, .053, -.019));
    const front = (cz + 1) * .5;
    const leading = Math.max(other[2], foot[2] + .019), trailing = Math.min(other[2], foot[2] + .019);
    ROWS.forEach((row, j) => {
      const bone = bones[ids.get(`Silk_${a0}_${j}`)!];
      const point = [...bone.rest] as V, low = 1 - smooth((row - .055) / .804);
      const fixed = world('Hips', point);
      const target: V = [point[0] + lateral * (1 - low), point[1] + trans[1] * (1 - low), point[2]];
      if (walking) {
        const drift = (running ? .019 : .01) * Math.sin(2 * a - row * 9 - th);
        target[2] += low * (.86 * front * leading + .98 * (1 - front) * trailing + .39 * Math.abs(sx) * (foot[2] + .019) + drift - (running ? .067 : .01))
          + .053 * Math.sin(Math.PI * (1 - low)) * (1 + s * Math.sin(a));
        target[1] += low * (.018 + Math.max(0, foot[1] - .053) * (running ? .29 : .075) * Math.abs(sx) + .028 * front * (running ? 1 : .2) + drift * .73);
        target[0] += low * (sx * (running ? .029 : .009) + .017 * Math.sin(a - row * 6));
      } else {
        target[2] += .009 * Math.sin(3 * t - 6 * row) * low;
        target[0] += sx * .009 * low * Math.sin(2 * t - row * 6);
      }
      if (k > 0) {
        const height = [.014, .029, .057, .069, .083, .123, .142, .156, .173, .2, .229, .253, .295, .344, .369, .403, .46, .529][j];
        const fold = [-.009, .008, .04, .003, .006, .047, .036, .004, .016, .05, .035, -.003, .003, .024, 0, .004, 0, 0][j];
        const rim = fold + .007 * Math.sin(th * 3 + u * 5 + 8 * row) * low;
        const shift = (1 - front) * interp(row, [0, .18, .41, .6, .79, .97], [-.17, -.2, -.247, -.267, -.238, -.172])
          + front * interp(row, [0, .29, .56, .69, .79, .9, .97], [.081, .097, .118, .098, -.001, -.15, -.175]) + rim * cz;
        const spread = sx * (.089 * low + .032 + .76 * rim);
        const crouch: V = [point[0] + spread, height + .005 * Math.sin(3 * th + row * 9) * low, point[2] + shift];
        target.forEach((_, c) => { target[c] = (1 - k) * target[c] + k * crouch[c]; });
      }
      target.forEach((_, c) => { target[c] = (1 - smooth((row - .77) / .177)) * target[c] + smooth((row - .77) / .177) * fixed[c]; });
      put(bone.name, interpR(I, hipTurn, 1 - low), target);
    });
  }
  return G;
}

/** 每段输出相对父骨骼的旋转四元数与位移，四元数逐帧保持同号以便线性插值。 */
export function animate(bones: Bone[]): Clip[] {
  const ids = new Map(bones.map((bone, i) => [bone.name, i]));
  return CLIPS.map((name, cut) => {
    const frames = Array.from({ length: FRAMES }, (_, n) => {
      const G = evaluate(bones, ids, cut * FRAMES + n);
      const rotation = new Float32Array(bones.length * 4), translation = new Float32Array(bones.length * 3);
      bones.forEach((bone, j) => {
        const parent = bones[bone.parent];
        const r = parent ? mm(mt(G[bone.parent].r), G[j].r) : G[j].r;
        const p = parent ? mv(mt(G[bone.parent].r), sub(G[j].p, G[bone.parent].p)) : G[j].p;
        const q = quat(r);
        if (n && q[0] * rotation[4 * j - 4] + q[1] * rotation[4 * j - 3] + q[2] * rotation[4 * j - 2] + q[3] * rotation[4 * j - 1] < 0) {
          q.forEach((_, c) => { q[c] = -q[c]; });
        }
        q.forEach((v, c) => { rotation[4 * j + c] = v; });
        p.forEach((v, c) => { translation[3 * j + c] = v; });
      });
      return { rotation, translation };
    });
    return {
      name, frames: FRAMES,
      bones: bones.map((_, j) => ({
        rotation: Float32Array.from(frames.flatMap(f => [...f.rotation.subarray(4 * j, 4 * j + 4)])),
        translation: Float32Array.from(frames.flatMap(f => [...f.translation.subarray(3 * j, 3 * j + 3)])),
      })),
    };
  });
}
