import assert from 'node:assert/strict';
import test from 'node:test';
import { joinedHem, rigHumanoid } from '../../../engines/rig/index.js';

type Piece = { position: number[]; index: number[] };
type Mesh = { position: Float32Array; index: Uint32Array };

/** 把几组三角面拼成一个网格。 */
function merge(...pieces: Piece[]): Mesh {
  const position: number[] = [], index: number[] = [];
  for (const piece of pieces) {
    const base = position.length / 3;
    position.push(...piece.position);
    index.push(...piece.index.map(i => i + base));
  }
  return { position: Float32Array.from(position), index: Uint32Array.from(index) };
}

/** 以 x=cx、z=0 为轴的圆筒侧面，从 from 立到 to。segments 为偶数时前后中线恰好落在顶点上，奇数时后侧中线穿过三角面。 */
function tube(cx: number, radius: number, from: number, to: number, segments: number): Piece {
  const position: number[] = [], index: number[] = [];
  for (const y of [from, to]) for (let i = 0; i < segments; i++) {
    const a = i * 2 * Math.PI / segments;
    position.push(cx + radius * Math.sin(a), y, radius * Math.cos(a));
  }
  for (let i = 0; i < segments; i++) {
    const a = i, b = (i + 1) % segments, c = segments + i, d = segments + (i + 1) % segments;
    index.push(a, c, d, a, d, b);
  }
  return { position, index };
}

const hem = (...pieces: Piece[]) => { const { position, index } = merge(...pieces); return joinedHem(position, index); };

test('连体下摆：中线前后在每一层都有表面，中线压在顶点上或穿过三角面都算', () => {
  assert.equal(hem(tube(0, .2, 0, .9, 12)), true);
  assert.equal(hem(tube(0, .2, 0, .9, 13)), true);
});

test('左右分开的两腿、只在背后垂下的一片、小腿处分开的下摆都不算连体下摆', () => {
  assert.equal(hem(tube(-.11, .07, 0, .9, 12), tube(.11, .07, 0, .9, 12)), false);
  assert.equal(hem({ position: [-.2, 0, -.2, .2, 0, -.2, -.2, .9, -.2, .2, .9, -.2], index: [0, 2, 3, 0, 3, 1] }), false);
  assert.equal(hem(tube(0, .2, .4, .9, 12), tube(-.11, .07, 0, .4, 12), tube(.11, .07, 0, .4, 12)), false);
  // 只到膝下的裙摆，最上面一层已经没有表面。
  assert.equal(hem(tube(0, .2, 0, .5, 12)), false);
});

/** 只含 JSON 块和 4 字节 BIN 块的最小 GLB，extra 并入 JSON。 */
function glb(extra: Record<string, unknown>): Buffer {
  const text = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, buffers: [{ byteLength: 4 }], ...extra }));
  const pad = (4 - text.length % 4) % 4;
  const data = Buffer.alloc(28 + text.length + pad + 4);
  data.write('glTF'); data.writeUInt32LE(2, 4); data.writeUInt32LE(data.length, 8);
  data.writeUInt32LE(text.length + pad, 12); data.write('JSON', 16);
  text.copy(data, 20); data.fill(32, 20 + text.length, 20 + text.length + pad);
  data.writeUInt32LE(4, 20 + text.length + pad); data.write('BIN\0', 24 + text.length + pad);
  return data;
}

test('已有骨骼或动作的 GLB 在分流之前就拒绝，不会进入任何一条绑骨分支', async () => {
  const reason = { name: 'RigError', code: 'UNSUPPORTED', message: '这个 GLB 已有骨骼或动作，不需要自动绑骨。' };
  for (const extra of [{ skins: [{}] }, { animations: [{}] }]) await assert.rejects(rigHumanoid(glb(extra)), reason);
});

test('已中止的请求不读模型，直接退出', async () => {
  await assert.rejects(rigHumanoid(Buffer.alloc(0), { signal: AbortSignal.abort() }), { name: 'AbortError' });
});
