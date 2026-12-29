import assert from 'node:assert/strict';
import test from 'node:test';
import { accessor, MAX_INPUT_BYTES, parseGlb, type Glb } from './glb.js';

const FLOAT = 5126;
const OUT_OF_RANGE = { name: 'RigError', code: 'UNSUPPORTED', message: 'GLB 几何数据越界或损坏。' };
const floats = (...values: number[]) => Buffer.from(Float32Array.from(values).buffer);

/** 三个 vec3 顶点从 BIN 的第 16 字节起放，前面当作已经排好的索引。 */
function place(data: Buffer, byteLength: number, binLength = 16 + data.length, view: object = {}, item: object = {}): Glb {
  const bin = Buffer.alloc(binLength);
  data.copy(bin, 16);
  return {
    bin,
    json: {
      bufferViews: [{ buffer: 0, byteOffset: 16, byteLength, ...view }],
      accessors: [{ bufferView: 0, componentType: FLOAT, count: 3, type: 'VEC3', ...item }],
    },
  };
}
const read = (glb: Glb) => [...accessor(glb, 0, 'VEC3', FLOAT).data];

test('顶点视图排在索引之后时不再误报越界，数值原样读出', () => {
  // 视图从 16 开始、长 36，恰好贴到 BIN 末尾。
  assert.deepEqual(read(place(floats(1, 2, 3, 4, 5, 6, 7, 8, 9), 36)), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // 访问器在视图内再偏移 12 字节，取后 9 个数。
  assert.deepEqual(
    read(place(floats(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11), 48, 64, {}, { byteOffset: 12 })),
    [3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
});

test('交错排列的顶点按 byteStride 取数，同样只与视图长度比较', () => {
  // 每个顶点 24 字节：前 12 字节是位置，后 12 字节留给别的属性。
  const data = floats(0, 0, 0, 9, 9, 9, 1, 0, 0, 9, 9, 9, 2, 0, 0, 9, 9, 9);
  assert.deepEqual(read(place(data, 72, 88, { byteStride: 24 })), [0, 0, 0, 1, 0, 0, 2, 0, 0]);
});

test('访问器超出视图、视图超出 BIN、偏移为负或非整数时仍然拒绝', () => {
  const points = floats(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11);
  // 访问器偏移 12 后还要读 36 字节，超出长 36 的视图。
  assert.throws(() => read(place(points, 36, 64, {}, { byteOffset: 12 })), OUT_OF_RANGE);
  // 视图从 40 字节的 BIN 里第 16 字节起，却声明长 36。
  assert.throws(() => read(place(points, 36, 40)), OUT_OF_RANGE);
  for (const byteOffset of [-4, 1.5, '16']) {
    assert.throws(() => read(place(points, 36, 52, { byteOffset })), OUT_OF_RANGE, String(byteOffset));
  }
});

/** 造指定总长的 GLB：JSON 块补空格到固定长度，BIN 只写块头，零页不触碰，测试不占 300 MB 物理内存。 */
function sized(total: number) {
  const span = 128, bin = total - 28 - span;
  const text = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, buffers: [{ byteLength: bin }] }));
  assert.ok(text.length <= span);
  const data = Buffer.allocUnsafe(total);
  data.write('glTF', 0, 'latin1');
  data.writeUInt32LE(2, 4);
  data.writeUInt32LE(total, 8);
  data.writeUInt32LE(span, 12);
  data.write('JSON', 16, 'latin1');
  text.copy(data, 20);
  data.fill(32, 20 + text.length, 20 + span);
  data.writeUInt32LE(bin, 20 + span);
  data.write('BIN\0', 24 + span, 'latin1');
  return data;
}

test('输入上限是 300 MiB：等值文件通过长度校验，多 4 字节即拒绝', () => {
  assert.equal(MAX_INPUT_BYTES, 300 * 1024 * 1024);
  assert.equal(parseGlb(sized(MAX_INPUT_BYTES)).bin.length, MAX_INPUT_BYTES - 28 - 128);
  assert.throws(() => parseGlb(sized(MAX_INPUT_BYTES + 4)), { name: 'RigError', code: 'UNSUPPORTED', message: 'GLB 文件长度无效。' });
});
