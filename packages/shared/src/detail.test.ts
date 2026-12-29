import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_DETAIL_LEVEL,
  MASTER_PROFILES,
  MASTER_VERTEX_RANGES,
  detailLevels,
  detailRank,
  masterProfileFor,
} from './detail';

test('ADR-006 共享母版档位：HOOPS 弦高比/转角、CIM 特征门槛与人物顶点分档', () => {
  assert.deepEqual(Object.keys(MASTER_PROFILES), [...detailLevels]);
  assert.deepEqual(MASTER_PROFILES.low, { chordRatio: 600, angleDeg: 40, sceneFeatureMm: 200, minVertices: 0 });
  assert.deepEqual(MASTER_PROFILES.medium, { chordRatio: 2000, angleDeg: 40, sceneFeatureMm: 50, minVertices: 10000 });
  assert.deepEqual(MASTER_PROFILES.high, { chordRatio: 5000, angleDeg: 30, sceneFeatureMm: 20, minVertices: 20000 });
  assert.deepEqual(MASTER_PROFILES.ultra, { chordRatio: 10000, angleDeg: 20, sceneFeatureMm: 10, minVertices: 40000 });
  assert.equal(DEFAULT_DETAIL_LEVEL, 'medium');
  assert.deepEqual(detailLevels.map(detailRank), [0, 1, 2, 3]);
  for (const level of detailLevels) {
    assert.deepEqual(masterProfileFor(level), MASTER_PROFILES[level]);
    assert.ok(MASTER_PROFILES[level].chordRatio > 0);
    assert.ok(MASTER_PROFILES[level].angleDeg > 0 && MASTER_PROFILES[level].angleDeg <= 45);
    assert.ok(MASTER_PROFILES[level].sceneFeatureMm > 0);
  }
  assert.ok(MASTER_PROFILES.low.minVertices < 10000);
  assert.deepEqual(MASTER_VERTEX_RANGES, {
    low: { min: 0, max: 9999 },
    medium: { min: 10000, max: 19999 },
    high: { min: 20000, max: 39999 },
    ultra: { min: 40000, max: null },
  });
  for (const level of detailLevels) {
    assert.ok(MASTER_PROFILES[level].minVertices >= MASTER_VERTEX_RANGES[level].min);
  }
  assert.equal(MASTER_VERTEX_RANGES.low.max, 9999);
  assert.equal(MASTER_VERTEX_RANGES.medium.max, 19999);
  assert.equal(MASTER_VERTEX_RANGES.high.max, 39999);
  assert.equal(MASTER_VERTEX_RANGES.ultra.max, null);
});
