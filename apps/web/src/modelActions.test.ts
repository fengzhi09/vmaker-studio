import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActionStep } from '@vmaker/shared';
import { actionSegments, boardPhases, boardYaw, sampleAction } from '../model-actions';

const move = { times: [0, 1], values: [0, 0, 0, 0, 1, 0] };
const character = { name: 'Character', duration: 18, tracks: [move] };

test('24 列总图每 15 度一个角度，每行取不同姿态，下蹲包含最低点，跑骑覆盖一个周期', () => {
  assert.equal(boardYaw.length, 24);
  assert.deepEqual(boardYaw, Array.from({ length: 24 }, (_, i) => i * 15));
  for (const rows of [3, 4, 5] as const) {
    const squat = boardPhases('crouch', rows);
    assert.equal(squat.length, rows);
    assert.equal(squat[0], 0);
    assert.ok(squat.includes(.56));
    assert.equal(squat.at(-1), 1);
    for (const key of ['ride', 'run']) {
      const segments = actionSegments([character], true);
      const at = (frame: number, loop = false) => sampleAction(segments, { key, speed: 1, loop }, frame)?.cycle;
      const phases = boardPhases(key, rows).map(p => at(p * 90));
      assert.equal(new Set(phases).size, rows);
      assert.equal(at(0), 0);
      assert.equal(at(90, true), 0);
      assert.equal(at(91), 0);
      assert.equal(at(key === 'ride' ? 30 : 22.5), 0);
    }
  }
});

test('动作过程保留停顿、倒放和混合，倍速循环或回拖只取对应帧', () => {
  const segments = actionSegments([character], true);
  const first: ActionStep = { key: 'crouch', from: 0, to: 55, seconds: 1, ease: 'smooth' };
  const plan = { id: crypto.randomUUID(), name: '屈膝后抬手', steps: [
    first, { ...first, from: 55 }, { ...first, from: 55, to: 0 }, { ...first, key: 'raise' as const, to: 100 },
  ] };
  const at = (frame: number, speed = 1, loop = false) => sampleAction(segments, { key: 'plan', plan, speed, loop }, frame);
  assert.deepEqual(at(29), at(30));
  assert.deepEqual(at(59), at(60));
  assert.deepEqual(at(0), at(89));
  assert.deepEqual(at(30), at(55));
  assert.equal(at(90)?.prior?.weight, 1);
  assert.equal(at(95)?.prior, undefined);
  assert.deepEqual(at(119), at(300));
  assert.deepEqual(at(60, 2, true), at(0));
  assert.deepEqual(at(105), at(52.5, 2));
  assert.throws(() => sampleAction([], { key: 'plan', plan, speed: 1, loop: false }, 0));
  assert.throws(() => sampleAction([], { key: 'ride', speed: 1, loop: false }, 0));
});

test('旧版人物长轨拆成六段，各段只取到第 72 帧，循环回到本段首帧', () => {
  const segments = actionSegments([character], true);
  assert.deepEqual(segments.map(s => s.option.label), ['下蹲', '说话', '抬手', '跑步', '递物', '走路']);
  for (const [i, key] of ['crouch', 'talk', 'raise', 'run', 'offer', 'walk'].entries()) {
    const sample = (frame: number, loop = false, speed = 1) =>
      sampleAction(segments, { key, speed, loop }, frame)?.seconds;
    assert.equal(sample(0), i * 3);
    assert.equal(sample(15, false, 2), i * 3 + 1);
    assert.equal(sample(89, true), i * 3 + 71 / 24);
    assert.equal(sample(150), i * 3 + 71 / 24);
    assert.equal(sample(90, true), i * 3);
    assert.equal(sample(95, true, 2), i * 3 + 1 / 3);
    assert.equal(sample(15, false, 0.5), i * 3 + 0.25);
  }
});

test('没有动作、恒定关键帧、无效时长均不显示，普通模型保留原始轨序号', () => {
  const empty = { name: '', duration: 1, tracks: [] };
  const frozen = { ...empty, tracks: [{ times: [0, 1], values: [1, 2, 3, 1, 2, 3] }] };
  const invalid = { ...character, duration: 0 };
  assert.deepEqual(actionSegments([], false), []);
  assert.deepEqual(actionSegments([empty, frozen, invalid], true), []);
  const segments = actionSegments([empty, character, { ...character, name: '', duration: 1.5 }], false);
  assert.deepEqual(segments.map(s => s.option), [
    { key: 'clip:1', label: 'Character', duration: 18 },
    { key: 'clip:2', label: '动作 3', duration: 1.5 },
  ]);
  const action = { key: 'clip:2', speed: 1, loop: false };
  assert.deepEqual(sampleAction(segments, action, 60), { index: 2, seconds: 1.5 });
  assert.deepEqual(sampleAction(segments, { ...action, loop: true }, 60), { index: 2, seconds: 0.5 });
  assert.equal(sampleAction(segments, undefined, 60), undefined);
  assert.equal(sampleAction(segments, { ...action, key: 'run' }, 60), undefined);
});
