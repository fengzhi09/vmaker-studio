// 按分区复制切口两侧的顶点、补封口，再按位置解析地算出每个顶点的骨骼权重。
import { ROWS, SECTORS, Union, clamp, interp, labelsOf, smooth, type Body, type Bone } from './rig.js';

export type Skinned = Body & { joints: Uint16Array; weights: Float32Array };

class Builder {
  verts: number[][] = [];
  normals: number[][] = [];
  uvs: number[][] = [];
  labels: number[] = [];
  origin: number[] = [];
  faces: number[] = [];
}

const copy = (v: number[]) => [v[0], v[1], v[2]];
function mean(edges: [number, number][], verts: number[][]) {
  const c = [0, 0, 0];
  for (const [a] of edges) for (let k = 0; k < 3; k++) c[k] += verts[a][k] / edges.length;
  return c;
};

/** 沿切口补一圈朝内的衬里或扇形封口，翻转时不会看到空心。 */
function cap(kind: number, rim: [number, number][], b: Builder) {
  const highest = (edges: [number, number][]) => Math.max(...edges.map(([a]) => b.verts[a][1]));
  let edges = rim;
  let center: number[];
  let normal: number[];
  if (kind !== 2 && highest(edges) > .17) {
    edges = edges.filter(([a]) => b.verts[a][1] < .95);
    if (edges.length < 8) return;
    center = mean(edges, b.verts);
    center[0] = Math.sign(center[0]) * (kind ? .207 : .168);
    normal = [Math.sign(center[0]) * (1 - 2 * kind), 0, 0];
  } else {
    center = mean(edges, b.verts);
    normal = [0, kind ? 1 : -1, 0];
    if (kind === 2) center[1] = .078;
  }
  const push = (v: number[]) => {
    b.verts.push(v); b.normals.push(normal.slice()); b.uvs.push([.2, .5]); b.labels.push(kind); b.origin.push(-1);
  };
  const m = edges.length;
  const first = b.verts.length;
  if (highest(edges) > .24) {
    for (const [a, c] of edges) {
      const lift = interp(b.verts[a][1], [.45, .53, .6, .68, .75, .83, .91, .97], [.25, .22, .21, .197, .186, .176, .17, .166]);
      const z = interp(b.verts[a][1], [.52, .67, .74, .85, .94], [.019, .019, .03, -.004, .014]);
      const row = b.verts.length;
      push(copy(b.verts[a])); push(copy(b.verts[c]));
      push([Math.sign(center[0]) * (lift + (kind ? .012 : -.007)), b.verts[a][1], z]);
      push([Math.sign(center[0]) * (lift + (kind ? .012 : -.007)), b.verts[c][1], z]);
      b.faces.push(row + 1, row, row + 2, row + 2, row + 3, row + 1);
    }
  } else {
    for (const [a, c] of edges) { push(copy(b.verts[a])); push(copy(b.verts[c])); }
    push(center);
    for (let i = 0; i < m; i++) b.faces.push(first + m + i, first + i, first + 2 * m);
  }
}

function split(mesh: Body) {
  const { label, weld } = labelsOf(mesh.position, mesh.index);
  const count = mesh.position.length / 3;
  const lookup = new Map<number, number>();
  const b = new Builder();
  const vertex = (v: number, kind: number) => {
    const key = kind * count + v;
    const known = lookup.get(key);
    if (known !== undefined) return known;
    const id = b.verts.length;
    lookup.set(key, id);
    b.verts.push([mesh.position[3 * v], mesh.position[3 * v + 1], mesh.position[3 * v + 2]]);
    b.normals.push([mesh.normal[3 * v], mesh.normal[3 * v + 1], mesh.normal[3 * v + 2]]);
    b.uvs.push(mesh.uv ? [mesh.uv[2 * v], mesh.uv[2 * v + 1]] : [0, 0]);
    b.labels.push(kind); b.origin.push(v);
    return id;
  };
  for (let f = 0; f < label.length; f++) {
    b.faces.push(vertex(mesh.index[3 * f], label[f]), vertex(mesh.index[3 * f + 1], label[f]), vertex(mesh.index[3 * f + 2], label[f]));
  }
  const fresh = Int32Array.from(b.origin.map(o => weld[o]));
  for (const kind of [0, 1, 2]) {
    const edges = new Map<string, [number, number]>();
    for (let f = 0; f < label.length; f++) {
      if (label[f] !== kind) continue;
      for (let e = 0; e < 3; e++) {
        const a = b.faces[3 * f + e], c = b.faces[3 * f + (e + 1) % 3];
        const key = fresh[a] < fresh[c] ? `${fresh[a]},${fresh[c]}` : `${fresh[c]},${fresh[a]}`;
        const known = edges.get(key);
        if (known) known[0] = -1; else edges.set(key, [a, c]);
      }
    }
    const rim = [...edges.values()].filter(([a]) => a >= 0);
    const union = new Union(b.verts.length);
    for (const [a, c] of rim) union.join(fresh[a], fresh[c]);
    const loops = new Map<number, [number, number][]>();
    for (const edge of rim) {
      const root = union.find(fresh[edge[0]]);
      const loop = loops.get(root);
      if (loop) loop.push(edge); else loops.set(root, [edge]);
    }
    for (const loop of loops.values()) if (loop.length > 2) cap(kind, loop, b);
  }
  return b;
}

/** 每个顶点最多四个关节，权重归一；没有任何权重的顶点归到髋部。 */
export function skin(mesh: Body, bones: Bone[]): Skinned {
  const b = split(mesh);
  const P = Float32Array.from(b.verts.flat());
  const n = b.verts.length;
  const label = b.labels;
  const names = new Map(bones.map((bone, i) => [bone.name, i]));
  const columns = new Map<number, Float32Array>();
  const add = (name: string, value: (i: number) => number) => {
    const k = names.get(name);
    if (k === undefined) return;
    const w = columns.get(k) ?? new Float32Array(n);
    for (let i = 0; i < n; i++) w[i] += value(i);
    columns.set(k, w);
  };
  const y = (i: number) => P[3 * i + 1], x = (i: number) => P[3 * i], z = (i: number) => P[3 * i + 2];
  const ab = (i: number) => Math.abs(x(i));
  const border = (i: number) => interp(y(i), [.91, .99, 1.06, 1.16, 1.26, 1.36], [.17, .167, .166, .16, .155, .155]);
  const gate = (i: number) => {
    const open = smooth((ab(i) - border(i) + .035) / .07) * smooth((1.37 - y(i)) / .13);
    return (1 - smooth((y(i) - .926) / .026)) * (label[i] === 1 ? 1 : 0) + smooth((y(i) - .926) / .026) * open;
  };
  for (const s of [-1, 1]) {
    const side = s < 0 ? 'R' : 'L';
    const mine = (i: number) => (x(i) > 0 ? 1 : -1) === s ? 1 : 0;
    add('Foot.' + side, i => label[i] === 2 ? mine(i) : 0);
    const upper = (i: number) => smooth((y(i) - .937 - (.27 - ab(i)) * .17) / .156);
    const wrist = (i: number) => smooth((.822 - y(i)) / .038) * smooth((ab(i) - .389) / .041);
    const drape = (i: number) => smooth((.976 - y(i)) / .11) * smooth((.438 - ab(i)) / .048);
    const arm = (i: number) => label[i] === 2 ? 0 : gate(i) * mine(i);
    add('UpperArm.' + side, i => arm(i) * upper(i));
    add('Hand.' + side, i => arm(i) * wrist(i));
    add('ForeArm.' + side, i => arm(i) * (1 - upper(i)) * (1 - wrist(i)) * (1 - drape(i)));
    const ratio = (i: number) => clamp((ab(i) - .214 + .086 * (.988 - y(i))) / .194, 0, 1) * 4;
    for (let j = 0; j < 5; j++) {
      add(`Sleeve${j}.` + side, i => arm(i) * (1 - upper(i)) * (1 - wrist(i)) * drape(i) * Math.max(0, 1 - Math.abs(ratio(i) - j)));
    }
  }
  const body = (i: number) => label[i] === 2 ? 0 : 1 - gate(i);
  const skirt = (i: number) => body(i) * (1 - smooth((y(i) - .853) / .1));
  const row = (i: number) => interp(y(i), [...ROWS], ROWS.map((_, k) => k));
  const angle = (i: number) => (Math.atan2(x(i) / .21, (z(i) - .003) / .164) * SECTORS / (2 * Math.PI)) % SECTORS;
  for (let a = 0; a < SECTORS; a++) {
    const alpha = (i: number) => Math.max(0, 1 - Math.abs(((angle(i) - a + SECTORS / 2) % SECTORS + SECTORS) % SECTORS - SECTORS / 2));
    for (let j = 0; j < ROWS.length; j++) {
      add(`Silk_${a}_${j}`, i => skirt(i) * alpha(i) * Math.max(0, 1 - Math.abs(row(i) - j)));
    }
  }
  const torso = (i: number) => body(i) - skirt(i);
  const mid = (i: number) => smooth((y(i) - .905) / .18);
  const high = (i: number) => smooth((y(i) - 1.005) / .19);
  const neck = (i: number) => smooth((y(i) - 1.272) / .088);
  const head = (i: number) => smooth((y(i) - 1.33) / .071);
  add('Hips', i => torso(i) * (1 - mid(i)));
  add('Spine', i => torso(i) * mid(i) * (1 - high(i)));
  add('Chest', i => torso(i) * high(i) * (1 - neck(i)));
  add('Neck', i => torso(i) * neck(i) * (1 - head(i)));
  const jaw = (i: number) => smooth((1.446 - y(i)) / .006) * smooth((z(i) - .03) / .08) * (.38 + .62 * smooth((.046 - ab(i)) / .032));
  const lid = (i: number) => smooth((y(i) - 1.51) / .011) * (1 - smooth((y(i) - 1.52) / .009))
    * smooth((z(i) - .071) / .031) * smooth((.066 - ab(i)) / .02) * smooth((ab(i) - .01) / .013);
  add('Head', i => torso(i) * head(i) * (1 - jaw(i) - lid(i)));
  add('Jaw', i => torso(i) * head(i) * jaw(i));
  add('Lid', i => torso(i) * head(i) * lid(i));
  const joints = new Uint16Array(4 * n), weights = new Float32Array(4 * n);
  for (const [k, w] of columns) {
    for (let i = 0; i < n; i++) {
      const value = w[i];
      if (!(value > 1e-6)) continue;
      let slot = 3;
      while (slot >= 0 && weights[4 * i + slot] < value) slot--;
      if (++slot === 4) continue;
      for (let s = 3; s > slot; s--) { joints[4 * i + s] = joints[4 * i + s - 1]; weights[4 * i + s] = weights[4 * i + s - 1]; }
      joints[4 * i + slot] = k; weights[4 * i + slot] = value;
    }
  }
  for (let i = 0; i < n; i++) {
    const total = weights[4 * i] + weights[4 * i + 1] + weights[4 * i + 2] + weights[4 * i + 3];
    if (!(total > 1e-6)) { joints[4 * i] = names.get('Hips')!; weights[4 * i] = 1; continue; }
    for (let s = 0; s < 4; s++) weights[4 * i + s] /= total;
  }
  return {
    position: P, normal: Float32Array.from(b.normals.flat()), uv: Float32Array.from(b.uvs.flat()),
    index: Uint32Array.from(b.faces), joints, weights,
  };
}
