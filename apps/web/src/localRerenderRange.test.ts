import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseShotRange, resolveRerenderRange } from './localRerenderRange';
import type { LocalRerenderTarget } from './localRerender';

const targets: LocalRerenderTarget[] = [
  { shotId: 's1', shotNo: 1, sourceId: 'a'.repeat(64), frames: 60 },
  { shotId: 's3', shotNo: 3, sourceId: 'c'.repeat(64), frames: 60 },
  { shotId: 's5', shotNo: 5, sourceId: 'e'.repeat(64), frames: 60 },
];

test('解析单镜与范围、排序去重并容忍中文标点与全角数字', () => {
  assert.deepEqual(parseShotRange('1,3-5', 6), { ok: true, shots: [1, 3, 4, 5] });
  assert.deepEqual(parseShotRange('1，3－5；2、3-3', 6), { ok: true, shots: [1, 2, 3, 4, 5] });
  assert.deepEqual(parseShotRange(' 2 ～ 3 , 3 至 4 ', 6), { ok: true, shots: [2, 3, 4] });
  assert.deepEqual(parseShotRange('４－５', 6), { ok: true, shots: [4, 5] });
  assert.deepEqual(parseShotRange(' 3 , 1 , 3 ', 6), { ok: true, shots: [1, 3] });
});

test('空值和纯空白保持全部', () => {
  assert.deepEqual(parseShotRange('', 6), { ok: true, shots: null });
  assert.deepEqual(parseShotRange('   ', 6), { ok: true, shots: null });
  const resolved = resolveRerenderRange(targets, 6, '');
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.specified, false);
    assert.deepEqual(resolved.targets, targets);
    assert.deepEqual(resolved.shots, [1, 3, 5]);
  }
});

test('越界、逆序、非法文本和超大范围给出明确错误', () => {
  const out = parseShotRange('4', 3);
  assert.equal(out.ok, false);
  if (!out.ok) assert.match(out.message, /第 4 镜超出范围（共 3 镜）/);
  const rangeOut = parseShotRange('2-5', 3);
  assert.equal(rangeOut.ok, false);
  if (!rangeOut.ok) assert.match(rangeOut.message, /范围 2-5 超出范围（共 3 镜）/);
  const zero = parseShotRange('0', 3);
  assert.equal(zero.ok, false);
  if (!zero.ok) assert.match(zero.message, /需从 1 开始/);
  const reversed = parseShotRange('3-1', 3);
  assert.equal(reversed.ok, false);
  if (!reversed.ok) assert.match(reversed.message, /起始镜号不能大于结束镜号/);
  const bad = parseShotRange('abc', 3);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.message, /无法识别“abc”/);
  const huge = parseShotRange('1-9999999999', 3);
  assert.equal(huge.ok, false);
  if (!huge.ok) assert.match(huge.message, /超出范围/);
});

test('只选已上片的本机 3D 镜头，非本机编号明确提示可选镜头', () => {
  const selected = resolveRerenderRange(targets, 6, '3,1-1');
  assert.equal(selected.ok, true);
  if (selected.ok) {
    assert.equal(selected.specified, true);
    assert.deepEqual(selected.shots, [1, 3]);
    assert.deepEqual(selected.targets.map((item) => item.shotNo), [1, 3]);
  }
  const nonLocal = resolveRerenderRange(targets, 6, '1,2,4');
  assert.equal(nonLocal.ok, false);
  if (!nonLocal.ok) {
    assert.match(nonLocal.message, /第 2、4 镜不是已上片的本机 3D 镜头/);
    assert.match(nonLocal.message, /可指定的本机 3D 镜头：第 1、3、5 镜/);
  }
});
