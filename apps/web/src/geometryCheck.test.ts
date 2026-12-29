import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CROUCH_ANKLE_LIMIT_CM,
  canInspectGeometry,
  clampGeometryFrame,
  contactCoverageText,
  contactTargetOf,
  formatMeasure,
  geometryAnomalyFrames,
  geometryCoverage,
  geometryFindings,
  isCrouchAction,
  parseGeometryReport,
} from './geometryCheck';

const fullReport = {
  supported: true as const,
  samples: 361,
  hz: 120 as const,
  sole: { minCm: -1.49, frame: 12, flightCm: 3.6 },
  ankle: { rangeCm: 31.77, frame: 60 },
  contact: { count: 12, frame: 2 },
  opposition: -0.999,
};

test('只有 24fps 的原始模型动作键支持本机几何检查', () => {
  for (const key of ['crouch', 'talk', 'raise', 'offer', 'walk', 'clip:0', 'clip:12']) {
    assert.equal(canInspectGeometry(24, key), true, key);
  }
  assert.equal(canInspectGeometry(undefined, 'crouch'), false);
  assert.equal(canInspectGeometry(30, 'crouch'), false);
  assert.equal(canInspectGeometry(30, 'clip:0'), false);
  for (const key of ['run', 'ride', 'studio:plan:abc', 'studio:crouch', 'clip:', 'clip:-1', 'clip:01', 'clip:x', '']) {
    assert.equal(canInspectGeometry(24, key), false, key);
  }
});

test('几何报告按契约校验拒绝缺失、越界与坏字段', () => {
  assert.deepEqual(parseGeometryReport({ supported: false, reason: '模型不含目标骨架' }), {
    supported: false, reason: '模型不含目标骨架',
  });
  assert.deepEqual(parseGeometryReport(fullReport), fullReport);
  assert.deepEqual(parseGeometryReport({ supported: true, samples: 1, hz: 120, contact: { count: 0 } }), {
    supported: true, samples: 1, hz: 120, contact: { count: 0 },
  });
  assert.deepEqual(parseGeometryReport({ supported: true, samples: 1, hz: 120, contact: { count: 3, frame: 2 } }), {
    supported: true, samples: 1, hz: 120, contact: { count: 3, frame: 2 },
  }, '兼容缺 contactTarget 的历史命中数据');
  assert.equal(parseGeometryReport({ supported: true, samples: 1, hz: 120, opposition: 0 }).supported, true);

  const bad: unknown[] = [
    {},
    { supported: false },
    { supported: false, reason: 1 },
    { supported: false, reason: 'x', extra: 1 },
    { supported: true, samples: 361, hz: 120 },
    { supported: true, samples: 0, hz: 120, ankle: { rangeCm: 1, frame: 1 } },
    { supported: true, samples: 1.5, hz: 120, ankle: { rangeCm: 1, frame: 1 } },
    { supported: true, samples: 361, hz: 60, ankle: { rangeCm: 1, frame: 1 } },
    { supported: true, samples: 361, hz: 120, ankle: { rangeCm: 1, frame: 0 } },
    { supported: true, samples: 361, hz: 120, ankle: { rangeCm: 1, frame: 1.5 } },
    { supported: true, samples: 361, hz: 120, ankle: { rangeCm: -1, frame: 1 } },
    { supported: true, samples: 361, hz: 120, sole: { minCm: 0, frame: 1, flightCm: -0.1 } },
    { supported: true, samples: 361, hz: 120, sole: { minCm: Infinity, frame: 1, flightCm: 0 } },
    { supported: true, samples: 361, hz: 120, ankle: { rangeCm: NaN, frame: 1 } },
    { supported: true, samples: 361, hz: 120, contact: { count: 0, frame: 1 } },
    { supported: true, samples: 361, hz: 120, contact: { count: 1 } },
    { supported: true, samples: 361, hz: 120, contactTarget: 'skirt', contact: { count: 2 } },
    { supported: true, samples: 361, hz: 120, contact: { count: -1 } },
    { supported: true, samples: 361, hz: 120, opposition: 1.01 },
    { supported: true, samples: 361, hz: 120, opposition: -1.01 },
    { supported: true, samples: 361, hz: 120, opposition: Infinity },
    { ...fullReport, extra: true },
  ];
  for (const value of bad) {
    assert.throws(() => parseGeometryReport(value), /格式无效/);
  }
});

test('帧号夹到 1 至总帧数，数字格式紧凑且不产生负零', () => {
  assert.equal(clampGeometryFrame(0, 72), 1);
  assert.equal(clampGeometryFrame(-5, 72), 1);
  assert.equal(clampGeometryFrame(80, 72), 72);
  assert.equal(clampGeometryFrame(2, 72), 2);
  assert.equal(clampGeometryFrame(2, 0), 1);
  assert.equal(formatMeasure(-0.001), '0');
  assert.equal(formatMeasure(-1.49), '-1.49');
  assert.equal(formatMeasure(-0.99, 3), '-0.99');
});

test('只单列手裤相交、鞋底低于地面与下蹲脚前移，不把走跑摆动判成异常', () => {
  const hits = geometryFindings(parseGeometryReport(fullReport), 'clip:2', '疾跑', 72);
  assert.deepEqual(hits.map(item => [item.key, item.label, item.frame, item.angle]), [
    ['contact', '手部穿裤腿', 2, 90],
    ['sole', '鞋底低于地面', 12, 90],
  ], '疾跑的大幅踝摆动不列为滑步异常');
  assert.match(hits[0].detail, /12 次采样.*首个命中 F2/);

  const crouch = geometryFindings(parseGeometryReport({
    supported: true, samples: 361, hz: 120,
    ankle: { rangeCm: CROUCH_ANKLE_LIMIT_CM + 0.01, frame: 40 },
  }), 'clip:3', '下蹲（参考）', 72);
  assert.deepEqual(crouch.map(item => item.key), ['crouch-foot']);
  assert.equal(crouch[0].frame, 40);
  assert.equal(crouch[0].angle, 90);

  const slight = geometryFindings(parseGeometryReport({
    supported: true, samples: 361, hz: 120,
    sole: { minCm: 0, frame: 1, flightCm: 0 },
    ankle: { rangeCm: CROUCH_ANKLE_LIMIT_CM, frame: 1 },
    contact: { count: 0 },
  }), 'crouch', '下蹲', 72);
  assert.deepEqual(slight, []);

  const underground = geometryFindings(parseGeometryReport({
    supported: true, samples: 361, hz: 120, sole: { minCm: -0.01, frame: 1, flightCm: 0 },
  }), 'crouch', '下蹲', 72);
  assert.deepEqual(underground.map(item => item.key), ['sole'], '鞋底低于地面即单列异常');

  const walking = geometryFindings(parseGeometryReport({
    supported: true, samples: 361, hz: 120, ankle: { rangeCm: 99, frame: 60 },
  }), 'walk', '走路', 72);
  assert.deepEqual(walking, [], '走路/原地跑的踝摆动不单列异常');

  assert.equal(isCrouchAction('crouch', '下蹲'), true);
  assert.equal(isCrouchAction('clip:3', '下蹲（参考）'), true);
  assert.equal(isCrouchAction('clip:2', '疾跑'), false);
  assert.equal(isCrouchAction('offer', '递物'), false);
});

test('接触目标区分裤腿与裙摆，缺省按历史裤腿，未覆盖显示未检测', () => {
  const legacy = parseGeometryReport(fullReport);
  assert.equal(legacy.supported && legacy.contactTarget, undefined, '旧报告保持原字段不臆造 contactTarget');
  assert.equal(contactTargetOf(legacy), 'trousers', '旧报告 contact 有值时默认历史裤腿');
  const legacyHits = geometryFindings(legacy, 'crouch', '下蹲', 72);
  assert.equal(legacyHits[0].label, '手部穿裤腿');
  assert.match(legacyHits[0].detail, /裤腿三角面/);

  const skirt = parseGeometryReport({ ...fullReport, contactTarget: 'skirt' });
  assert.equal(contactTargetOf(skirt), 'skirt');
  const skirtHits = geometryFindings(skirt, 'crouch', '下蹲', 72);
  assert.equal(skirtHits[0].label, '手部穿裙摆');
  assert.match(skirtHits[0].detail, /手部皮肤与裙摆三角面相交 12 次采样/);
  assert.deepEqual(geometryAnomalyFrames(skirt, 'crouch', '下蹲', 72), [2, 12, 60]);

  assert.throws(() => parseGeometryReport({
    supported: true, samples: 1, hz: 120, contactTarget: 'skirt',
  }), /contactTarget 需与 contact 同时提供/);
  assert.throws(() => parseGeometryReport({
    supported: true, samples: 1, hz: 120, contactTarget: 'dress', contact: { count: 0 },
  }), /格式无效/);

  const uncovered = parseGeometryReport({
    supported: true, samples: 361, hz: 120, sole: { minCm: 0, frame: 1, flightCm: 0 },
  });
  assert.equal(contactTargetOf(uncovered), undefined);
  assert.match(contactCoverageText(uncovered), /未检测/);
  assert.deepEqual(geometryCoverage(uncovered, 'crouch', '下蹲').uncovered, [
    '手部穿衣物（裤腿/裙摆）', '下蹲踝前后范围',
  ]);
  assert.match(contactCoverageText(skirt), /手部穿裙摆：相交 12 次采样/);
  assert.match(contactCoverageText(parseGeometryReport({
    supported: true, samples: 1, hz: 120, contactTarget: 'skirt', contact: { count: 0 },
  })), /手部穿裙摆：0 次采样相交.*裙摆三角面/);
});
