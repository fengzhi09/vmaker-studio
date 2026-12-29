import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CharacterDesign } from '@vmaker/shared';
import {
  collectReviewPoses, contentRevision, handCloseupLabel, handCloseupPlan, handCropBox, handCropSize,
  pickHandMoments, pickReviewFrames, reviewPlacements, reviewReferenceSections,
} from './reviewBoard';

const sheet = 'a'.repeat(64);
const atlas = (outfit = 0): CharacterDesign => ({ sheet, look: 1, style: 'casual', layout: 'atlas126', outfit });
const legacy = (outfit = 0): CharacterDesign => ({ sheet, look: 1, style: 'casual', layout: 'legacy108', outfit });
const basic = (look: 1 | 2 | 3 | 4 = 1): CharacterDesign => ({ sheet, look, style: 'robe' });

function near(actual: { x: number; y: number; w: number; h: number }, expected: { x: number; y: number; w: number; h: number }) {
  for (const key of ['x', 'y', 'w', 'h'] as const) {
    assert.ok(Math.abs(actual[key] - expected[key]) < 1e-9, key + ' 应为 ' + expected[key] + '，实际 ' + actual[key]);
  }
}

test('短于 12 帧全部取，长动作取 12 个含首尾、升序不重复且至少有一对相邻帧', () => {
  assert.deepEqual(pickReviewFrames(1), [1]);
  assert.deepEqual(pickReviewFrames(5, '跑步'), [1, 2, 3, 4, 5]);
  assert.deepEqual(pickReviewFrames(12, '下蹲'), Array.from({ length: 12 }, (_, i) => i + 1));
  for (const [count, label] of [[13, '下蹲'], [24, '说话'], [72, '跑步'], [144, '走路'], [181, '跑步']] as const) {
    const frames = pickReviewFrames(count, label);
    assert.equal(frames.length, 12, count + ' 帧应取 12 个样本');
    assert.equal(frames[0], 1);
    assert.equal(frames.at(-1), count);
    assert.equal(new Set(frames).size, 12);
    for (let i = 0; i < frames.length; i++) {
      assert.ok(Number.isInteger(frames[i]) && frames[i] >= 1 && frames[i] <= count);
      if (i) assert.ok(frames[i] > frames[i - 1], '帧号必须严格升序');
    }
    assert.ok(frames.some((frame, i) => i > 0 && frame - frames[i - 1] === 1), '至少包含连续的相邻时刻');
  }
  assert.throws(() => pickReviewFrames(0), /正整数/);
  assert.throws(() => pickReviewFrames(3.5), /正整数/);
});

test('明确异常帧纳入对照板：优先保留异常帧及前后帧，不突破 12 帧上限', () => {
  const frames = pickReviewFrames(72, '下蹲', [30]);
  assert.equal(frames.length, 12);
  assert.equal(frames[0], 1);
  assert.equal(frames.at(-1), 72);
  assert.ok(frames.includes(29) && frames.includes(30) && frames.includes(31), '异常帧及前后帧应纳入');
  assert.deepEqual(frames, [...frames].sort((a, b) => a - b));
  assert.equal(new Set(frames).size, 12);
  const short = pickReviewFrames(8, '下蹲', [5, 99, 0]);
  assert.deepEqual(short, [1, 2, 3, 4, 5, 6, 7, 8], '不超过 12 帧时全取');
  assert.deepEqual(pickReviewFrames(72, '下蹲'), pickReviewFrames(72, '下蹲', []), '无异常时行为不变');
});

test('骨骼姿态仅在正面抽帧全部返回 9 个有限数字时附带', () => {
  const a = [-1, 0, -2, 1, -2, -1, 1, -1, 9];
  const b = [-5, 0, -2, 2, -2, -1, 2, 1, 7];
  const collected = collectReviewPoses([a, b]);
  assert.deepEqual(collected, [a, b]);
  assert.notEqual(collected?.[0], a, '结果应为副本');
  assert.equal(collectReviewPoses([]), undefined);
  assert.equal(collectReviewPoses([a, undefined]), undefined, '缺一帧数组时整体省略');
  assert.equal(collectReviewPoses([a, [0, 0, 0, 0, 0, 0, 0, 0]]), undefined, '列数不是 9 时省略');
  assert.equal(collectReviewPoses([a, [0, 0, 0, 0, 0, 0, 0, 0, NaN]]), undefined, '非有限数字时省略');
  assert.equal(collectReviewPoses([a, ['0', 0, 0, 0, 0, 0, 0, 0, 0]]), undefined, '非数字时省略');
});

test('版本指纹覆盖动作计划步骤和服装造型，且不把大纹理原文放进键', () => {
  const action = {
    key: 'plan', speed: 1, loop: false,
    plan: { id: 'plan-1', name: '下蹲练习', steps: [{ key: 'crouch', from: 0, to: 100, seconds: 2, ease: 'linear' }] },
  };
  const outfit = { texture: 'b'.repeat(20000), color: '#112233', trim: '#445566', repeat: 1, hem: 1, sleeve: 1, fold: 1 };
  const base = contentRevision(action, outfit);
  assert.equal(base.length, 16);
  assert.equal(base.includes('bbbb'), false);
  assert.equal(base, contentRevision(action, { fold: 1, sleeve: 1, hem: 1, repeat: 1, trim: '#445566', color: '#112233', texture: outfit.texture }), '字段顺序不影响版本');
  const slower = { ...action, plan: { ...action.plan, steps: [{ ...action.plan.steps[0], seconds: 2.1 }] } };
  assert.notEqual(base, contentRevision(slower, outfit), '动作计划步骤变化应改变版本');
  assert.notEqual(base, contentRevision(action, { ...outfit, color: '#223344' }), '服装造型变化应改变版本');
  assert.notEqual(base, contentRevision(action, { ...outfit, texture: 'c'.repeat(20000) }), '纹理变化应改变版本');
});

test('跑步采样错开周期，避免等距落到同一相位', () => {
  const frames = pickReviewFrames(181, '跑步');
  const phases = new Set(frames.map(frame => (frame - 1) % 18));
  assert.ok(phases.size >= 8, '18 帧周期的相位应尽量分散，实际 ' + [...phases].join(','));
});

test('4 列网格先全部正面再同样序列侧面，帧号和角度随后半顺延，尾部空格留白', () => {
  const frames = [1, 5, 9, 13, 17];
  const layout = reviewPlacements(frames);
  assert.equal(layout.columns, 4);
  assert.equal(layout.rows, 3);
  assert.deepEqual(layout.cells.map(cell => [cell.frame, cell.angle, cell.row, cell.col]), [
    [1, 0, 0, 0], [5, 0, 0, 1], [9, 0, 0, 2], [13, 0, 0, 3], [17, 0, 1, 0],
    [1, 90, 1, 1], [5, 90, 1, 2], [9, 90, 1, 3], [13, 90, 2, 0], [17, 90, 2, 1],
  ]);
  assert.equal(layout.cells.some(cell => cell.row === 2 && cell.col >= 2), false, '末尾两格留白');
  const twelve = reviewPlacements(Array.from({ length: 12 }, (_, i) => i + 1));
  assert.equal(twelve.rows, 6);
  assert.equal(twelve.cells.filter(cell => cell.angle === 0).length, 12);
  assert.equal(twelve.cells.filter(cell => cell.angle === 90).length, 12);
});

test('手腕近景从已采样帧取开头、中间两个和后段四个不同时刻，2 行 4 列且 0° 左右交替', () => {
  for (const count of [72, 144, 181]) {
    const frames = pickReviewFrames(count, '跑步');
    const moments = pickHandMoments(frames);
    assert.equal(moments.length, 4);
    assert.equal(new Set(moments).size, 4, '代表时刻必须互不相同');
    assert.deepEqual(moments, [...moments].sort((a, b) => a - b));
    assert.equal(moments[0], frames[0], '包含开头帧');
    assert.equal(moments.at(-1), frames.at(-1), '包含后段末帧');
    const plan = handCloseupPlan(frames);
    assert.equal(plan.length, 8, '2 行 x 4 格');
    assert.deepEqual(plan.filter(cell => cell.row === 0).map(cell => [cell.col, cell.angle, cell.side]), [
      [0, 0, 'L'], [1, 0, 'R'], [2, 0, 'L'], [3, 0, 'R'],
    ]);
    assert.deepEqual(plan.filter(cell => cell.row === 1).map(cell => [cell.col, cell.angle, cell.side]), [
      [0, 90, 'near'], [1, 90, 'near'], [2, 90, 'near'], [3, 90, 'near'],
    ]);
    assert.equal(new Set(plan.map(cell => cell.frame)).size, 4);
  }
  assert.deepEqual(pickHandMoments([1, 2, 3, 4]), [1, 2, 3, 4]);
  assert.deepEqual(pickHandMoments([7]), [7], '不足四个时刻时仍保留可用帧');
  assert.match(handCloseupLabel(12, 0, 'L'), /手部 L.*0°.*F12/);
  assert.match(handCloseupLabel(8, 90, 'R'), /手部 R.*靠镜头.*90°.*F8/);
});

test('手腕近景以腕为中心裁切，腕部超出视野或非有限坐标时不生成', () => {
  const size = handCropSize(1600, 1280);
  assert.equal(size, Math.round(1280 * .36));
  assert.deepEqual(handCropBox({ x: 800, y: 640 }, 1600, 1280, size), {
    x: Math.round(800 - size / 2), y: Math.round(640 - size / 2), size,
  });
  assert.deepEqual(handCropBox({ x: 10, y: 640 }, 1600, 1280, size), {
    x: Math.round(10 - size / 2), y: Math.round(640 - size / 2), size,
  }, '靠近边缘仍以腕为中心，绘制时裁掉越界部分');
  assert.equal(handCropBox({ x: -1, y: 640 }, 1600, 1280, size), undefined, '腕部在画面外');
  assert.equal(handCropBox({ x: 800, y: 1281 }, 1600, 1280, size), undefined, '腕部在画面外');
  assert.equal(handCropBox({ x: NaN, y: 640 }, 1600, 1280, size), undefined, '非有限坐标不生成');
});

test('atlas126 参考区复用 AtlasPreview 组坐标，按服装找换装组，按动作名匹配动作组', () => {
  const sections = reviewReferenceSections(atlas(2), '下蹲');
  assert.deepEqual(sections.map(section => section.title), ['正侧背', '人脸', '当前服装', '动作组 · 下蹲']);
  near(sections[0].rect, { x: 0, y: 0, w: 3 / 18, h: 1 / 7 });
  near(sections[1].rect, { x: 3 / 18, y: 0, w: 6 / 18, h: 1 / 7 });
  near(sections[2].rect, { x: 3 / 18, y: 5 / 7, w: 3 / 18, h: 1 / 7 });
  near(sections[3].rect, { x: 0, y: 1 / 7, w: 3 / 18, h: 1 / 7 });

  const running = reviewReferenceSections(atlas(0), '跑步');
  assert.deepEqual(running.map(section => section.title), ['正侧背', '人脸', '动作组 · 疾跑']);
  near(running[2].rect, { x: 12 / 18, y: 0, w: 6 / 18, h: 1 / 7 });
  assert.ok(reviewReferenceSections(atlas(0), '慢跑').some(section => section.title === '动作组 · 抱书慢跑'));

  const unknown = reviewReferenceSections(atlas(0), '说话');
  assert.deepEqual(unknown.map(section => section.title), ['正侧背', '人脸'], '无匹配动作组时不臆造');
  assert.equal(reviewReferenceSections(atlas(0), '走路').length, 2);
});

test('legacy108 参考区按旧版行范围和服装格取图', () => {
  const cell = (1133 - 48) / 12;
  const legacyRect = (row: number, from: number, to: number) => {
    const ranges = [[74, 177], [192, 261], [277, 346], [361, 432], [446, 513], [528, 598], [610, 681], [695, 759], [773, 844]];
    const [top, bottom] = ranges[row - 1];
    return { x: (48 + (from - 1) * cell) / 1152, y: top / 864, w: (to - from + 1) * cell / 1152, h: (bottom - top) / 864 };
  };
  const sections = reviewReferenceSections(legacy(4), '递物');
  assert.deepEqual(sections.map(section => section.title), ['正侧背', '人脸', '当前服装', '动作组 · 递物']);
  near(sections[2].rect, legacyRect(9, 10, 12));
  near(sections[3].rect, legacyRect(2, 10, 12));
  assert.equal(reviewReferenceSections(legacy(0), '下蹲')[2].title, '动作组 · 下蹲');
});

test('基本款按建模源码分区取正侧背、正脸、当前服装和动作格，无匹配不臆造', () => {
  const panel = (column: number) => ({ x: column / 7, y: 132 / 3328, w: 1 / 7, h: 1060 / 3328 });
  const run = reviewReferenceSections(basic(2), '跑步');
  assert.deepEqual(run.map(section => section.title), ['正侧背', '人脸', '当前服装', '动作组 · 跑步']);
  near(run[0].rect, { x: 0, y: 132 / 3328, w: 3 / 7, h: 1060 / 3328 });
  near(run[1].rect, { x: 4400 / 5120, y: 1392 / 3328, w: 704 / 5120, h: 812 / 3328 });
  near(run[2].rect, panel(4));
  near(run[3].rect, panel(5));

  const sameCell = reviewReferenceSections(basic(3), '跑步');
  assert.equal(sameCell.length, 3, '当前服装与跑步动作在同一格时只保留一处');
  assert.equal(sameCell.filter(section => Math.abs(section.rect.x - 5 / 7) < 1e-9).length, 1);
  assert.match(sameCell[2].title, /当前服装.*动作组/);

  assert.deepEqual(reviewReferenceSections(basic(1), '说话').map(section => section.title), ['正侧背', '人脸']);
  const raise = reviewReferenceSections(basic(1), '抬手');
  assert.deepEqual(raise.map(section => section.title), ['正侧背', '人脸', '动作组 · 抬手']);
  near(raise[2].rect, panel(3));
});
