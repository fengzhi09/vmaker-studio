import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FACE_DENSITY_HARD_MAX_TRIANGLES,
  FACE_DENSITY_LOCAL_MAX,
  FACE_DENSITY_TARGET,
  buildFaceDensitySummary,
  faceDensityRatio,
  planFaceBudget,
  validateDensityHints,
  type FaceBudgetPartInput,
  type FaceDensityRegion,
} from './face-budget';

const hint = { subjectPixels: 250829, pixels: 2008, complexity: 0.35, region: 'upper' as const };

test('validateDensityHints 接受跨区域且总和守恒的提示', () => {
  const hints = [
    { ...hint, pixels: 1004 },
    { ...hint, pixels: 1004, region: 'base', complexity: 0.3 },
    { ...hint, pixels: 248821, region: 'other', complexity: 0.2 },
  ];
  const result = validateDensityHints(hints.map((densityHint) => ({ densityHint })));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.subjectPixels, 250829);
  assert.equal(result.hints.length, 3);
  assert.deepEqual(result.regionPixels, { upper: 1004, base: 1004, brush: 0, wheel: 0, other: 248821 });
});

test('validateDensityHints 拒绝缺失、越界、非严格与不守恒输入', () => {
  assert.equal(validateDensityHints([]).ok, false);
  assert.equal(validateDensityHints([{ densityHint: null }]).ok, false);
  assert.equal(validateDensityHints([{}]).ok, false);
  const badCases: Array<Record<string, unknown>> = [
    { subjectPixels: 0 }, { subjectPixels: 1.5 }, { subjectPixels: 18_000_001 },
    { pixels: -1 }, { pixels: 1.5 }, { pixels: 250830 },
    { complexity: -0.01 }, { complexity: 1.01 }, { complexity: NaN },
    { region: 'top' }, { region: '' },
    { extra: true },
  ];
  for (const patch of badCases) {
    const r = validateDensityHints([{ densityHint: { ...hint, ...patch } }]);
    assert.equal(r.ok, false, JSON.stringify(patch));
  }
  assert.equal(validateDensityHints([{ densityHint: { ...hint, subjectPixels: undefined } }]).ok, false);
  const mismatchSubject = validateDensityHints([
    { densityHint: { ...hint, pixels: 100 } },
    { densityHint: { ...hint, subjectPixels: 250830, pixels: 250729 } },
  ]);
  assert.equal(mismatchSubject.ok, false);
  assert.match(mismatchSubject.ok ? '' : mismatchSubject.reason, /subjectPixels/);
  const mismatchSum = validateDensityHints([{ densityHint: { ...hint, pixels: 2007 } }]);
  assert.equal(mismatchSum.ok, false);
  assert.match(mismatchSum.ok ? '' : mismatchSum.reason, /sum pixels/);
});

test('validateDensityHints 接受可选 colorDetail 且仍拒绝越界与多余键', () => {
  const fullHint = { ...hint, pixels: hint.subjectPixels, colorDetail: 0.6 };
  const withColor = validateDensityHints([{ densityHint: fullHint }]);
  assert.equal(withColor.ok, true);
  if (withColor.ok) assert.equal(withColor.hints[0]!.colorDetail, 0.6);
  for (const bad of [-0.01, 1.01, NaN, '0.5']) {
    assert.equal(validateDensityHints([{ densityHint: { ...fullHint, colorDetail: bad as never } }]).ok, false);
  }
  assert.equal(validateDensityHints([{ densityHint: { ...fullHint, extra: 1 } }]).ok, false);
});

test('planFaceBudget weight 改变分配且单壳实例上限钳位', () => {
  const base = {
    region: 'other' as const, pixels: 1000, complexity: 0.5, instances: 1, baselineTriangles: 10, kind: 'generic' as const, curvature: 2 as const,
  };
  const low = planFaceBudget({
    subjectPixels: 2000,
    parts: [
      { ...base, index: 0, weight: 1 },
      { ...base, index: 1, weight: 4 },
    ],
  });
  assert.ok(low.parts[1]!.targetTriangles > low.parts[0]!.targetTriangles, '高 reference 权重获得更多面');
  const clamped = planFaceBudget({
    subjectPixels: 5000,
    parts: [
      { index: 0, name: 'shell', region: 'upper', pixels: 1000, complexity: 0.5, instances: 1, baselineTriangles: 100, kind: 'shell', curvature: 2 },
      { index: 1, name: 'rest', region: 'other', pixels: 4000, complexity: 0.5, instances: 1, baselineTriangles: 100, kind: 'generic', curvature: 2 },
    ],
    options: { targetRatio: 8, maxShellInstanceTriangles: 500000, brushShare: 0.5, shellMinRatio: 0.6 },
  });
  assert.ok(clamped.parts[0]!.targetInstanceTriangles <= 500000);
});

test('faceDensityRatio 与 buildFaceDensitySummary 汇总实际值且 P=0 返回 null', () => {
  assert.equal(faceDensityRatio(100, 50), 2);
  assert.equal(faceDensityRatio(100, 0), null);
  assert.throws(() => faceDensityRatio(-1, 10), RangeError);
  assert.throws(() => faceDensityRatio(1, NaN), RangeError);
  const summary = buildFaceDensitySummary({
    subjectPixels: 250829,
    entries: [
      { region: 'upper', pixels: 1004, triangles: 3000 },
      { region: 'base', pixels: 1004, triangles: 3500 },
      { region: 'brush', pixels: 25408, triangles: 60000 },
      { region: 'wheel', pixels: 138704, triangles: 138704 },
      { region: 'other', pixels: 84709, triangles: 120000 },
      { region: 'upper', pixels: 0, triangles: 12 },
    ],
    limited: true,
  });
  assert.equal(summary.version, 1);
  assert.equal(summary.subjectPixels, 250829);
  assert.equal(summary.target, FACE_DENSITY_TARGET);
  assert.equal(summary.localMax, FACE_DENSITY_LOCAL_MAX);
  assert.equal(summary.triangles, 325216);
  assert.equal(summary.ratio, 325216 / 250829);
  assert.equal(summary.limited, true);
  assert.deepEqual(summary.regions.map((r) => r.region), ['upper', 'base', 'brush', 'wheel', 'other']);
  assert.deepEqual(summary.regions[0], {
    region: 'upper', pixels: 1004, triangles: 3012, ratio: 3012 / 1004,
  });
  assert.equal(summary.regions.reduce((sum, r) => sum + r.triangles, 0), summary.triangles);
  const zero = buildFaceDensitySummary({ subjectPixels: 0, entries: [{ region: 'other', pixels: 0, triangles: 5 }], limited: false });
  assert.equal(zero.ratio, null);
  assert.equal(zero.regions.find((r) => r.region === 'other')!.ratio, null);
  assert.throws(() => buildFaceDensitySummary({
    subjectPixels: 10, entries: [{ region: 'bad' as FaceDensityRegion, pixels: 1, triangles: 1 }], limited: false,
  }), TypeError);
  assert.throws(() => buildFaceDensitySummary({
    subjectPixels: 10, entries: [{ region: 'other', pixels: 1, triangles: -1 }], limited: false,
  }), RangeError);
  assert.throws(() => buildFaceDensitySummary({
    subjectPixels: 10, entries: [{ region: 'other', pixels: NaN, triangles: 1 }], limited: false,
  }), RangeError);
  assert.throws(() => buildFaceDensitySummary({
    subjectPixels: 10, entries: [{ region: 'other', pixels: 1, triangles: 1.5 }], limited: false,
  }), RangeError);
});

function sampleParts(): FaceBudgetPartInput[] {
  return [
    { index: 0, name: 'upper_shell', region: 'upper', pixels: 1004, complexity: 0.4, instances: 1, baselineTriangles: 980, kind: 'shell', curvature: 2 },
    { index: 1, name: 'base_shell', region: 'base', pixels: 1004, complexity: 0.35, instances: 1, baselineTriangles: 1028, kind: 'shell', curvature: 2 },
    { index: 2, name: 'brush_1', region: 'brush', pixels: 12704, complexity: 0.85, instances: 16, baselineTriangles: 728, kind: 'brush', curvature: 1 },
    { index: 3, name: 'brush_2', region: 'brush', pixels: 12704, complexity: 0.85, instances: 16, baselineTriangles: 728, kind: 'brush', curvature: 1 },
    { index: 4, name: 'wheel_1', region: 'wheel', pixels: 69352, complexity: 0.35, instances: 1, baselineTriangles: 69352, kind: 'generic', curvature: 2 },
    { index: 5, name: 'wheel_2', region: 'wheel', pixels: 69352, complexity: 0.35, instances: 1, baselineTriangles: 69352, kind: 'fixed', curvature: 0 },
    { index: 6, name: 'body_1', region: 'other', pixels: 42354, complexity: 0.45, instances: 1, baselineTriangles: 15000, kind: 'generic', curvature: 2 },
    { index: 7, name: 'body_2', region: 'other', pixels: 42355, complexity: 0.45, instances: 1, baselineTriangles: 16000, kind: 'generic', curvature: 1 },
  ];
}

test('planFaceBudget 预算守恒、壳体最低保证与刷毛不挤占大头', () => {
  const parts = sampleParts();
  const plan = planFaceBudget({ subjectPixels: 250829, parts });
  assert.equal(plan.goalTriangles, 501658);
  assert.equal(plan.limited, false, plan.reasons.join(','));
  assert.ok(plan.targetTriangles >= plan.toleratedMin && plan.targetTriangles <= plan.toleratedMax);
  assert.ok(Math.abs(plan.targetTriangles - plan.goalTriangles) <= 2 * 16, '目标应接近 2P（仅实例粒度舍入）');
  assert.equal(plan.parts.reduce((sum, p) => sum + p.targetTriangles, 0), plan.targetTriangles);
  assert.equal(plan.regions.reduce((sum, r) => sum + r.targetTriangles, 0), plan.targetTriangles);
  assert.equal(plan.regions.reduce((sum, r) => sum + r.pixels, 0), 250829);
  for (const p of plan.parts) {
    assert.ok(p.targetTriangles >= p.baselineTriangles);
    assert.equal(p.targetTriangles % p.instances, 0);
    assert.ok(p.targetTriangles <= Math.floor(FACE_DENSITY_LOCAL_MAX * p.pixels) + p.instances);
  }
  for (const r of plan.regions) {
    assert.ok(r.targetTriangles <= FACE_DENSITY_LOCAL_MAX * r.pixels + 1e-6);
  }
  const shellPixels = 1004 + 1004;
  const shellFaces = plan.parts.filter((p) => p.kind === 'shell').reduce((sum, p) => sum + p.targetTriangles, 0);
  assert.ok(shellFaces >= 1.2 * shellPixels, '壳体合计应达到至少 1.2 面/像素');
  const brushRegion = plan.regions.find((r) => r.region === 'brush')!;
  assert.ok(brushRegion.targetTriangles <= Math.floor(plan.goalTriangles * 0.25), '刷毛不超过全局目标 25%');
  assert.ok(brushRegion.targetTriangles < plan.targetTriangles * 0.3, '刷毛不挤占大头');
  const fixed = plan.parts.find((p) => p.name === 'wheel_2')!;
  assert.equal(fixed.targetTriangles, fixed.baselineTriangles, '固定/不可细化件不增加');
  assert.equal(fixed.locked, true);
  const again = planFaceBudget({ subjectPixels: 250829, parts });
  assert.deepEqual(plan, again, '规划应确定性可复现');
});

test('planFaceBudget 基准高于目标的区域/部件不增加', () => {
  const parts: FaceBudgetPartInput[] = [
    { index: 0, name: 'dense_tire', region: 'wheel', pixels: 1000, complexity: 1, instances: 1, baselineTriangles: 5000, kind: 'generic', curvature: 2 },
    { index: 1, name: 'other', region: 'other', pixels: 9000, complexity: 0.5, instances: 1, baselineTriangles: 1000, kind: 'generic', curvature: 2 },
  ];
  const plan = planFaceBudget({ subjectPixels: 10000, parts });
  const tire = plan.parts[0]!;
  assert.equal(tire.locked, true);
  assert.equal(tire.targetTriangles, 5000);
  assert.equal(tire.capped, false);
  const wheel = plan.regions.find((r) => r.region === 'wheel')!;
  assert.equal(wheel.targetTriangles, 5000);
  assert.equal(wheel.pixels, 1000);
  assert.ok(plan.parts[1]!.targetTriangles > 1000);
  assert.ok(plan.targetTriangles <= Math.floor(20000 * 1.02));
  assert.ok(plan.parts[1]!.targetTriangles <= FACE_DENSITY_LOCAL_MAX * 9000);
  assert.equal(plan.limited, false, plan.reasons.join(','));
});

test('planFaceBudget 在硬上限与区域上限处停止并标记 limited', () => {
  const parts: FaceBudgetPartInput[] = [
    { index: 0, name: 'big', region: 'other', pixels: 1_000_000, complexity: 0.5, instances: 1, baselineTriangles: 100, kind: 'generic', curvature: 2 },
  ];
  const hard = planFaceBudget({ subjectPixels: 1_000_000, parts });
  assert.equal(hard.hardMaxTriangles, FACE_DENSITY_HARD_MAX_TRIANGLES);
  assert.ok(hard.targetTriangles <= FACE_DENSITY_HARD_MAX_TRIANGLES);
  assert.ok(hard.targetTriangles >= FACE_DENSITY_HARD_MAX_TRIANGLES - 1);
  assert.equal(hard.limited, true);
  assert.ok(hard.reasons.includes('below-target-band'));

  const capped = planFaceBudget({
    subjectPixels: 100,
    parts: [{ index: 0, name: 'only', region: 'other', pixels: 100, complexity: 0.5, instances: 1, baselineTriangles: 10, kind: 'generic', curvature: 2 }],
    options: { localMax: 1.5, hardMaxTriangles: 1000 },
  });
  assert.equal(capped.targetTriangles, 150);
  assert.equal(capped.regions.find((r) => r.region === 'other')!.ratio, 1.5);
  assert.equal(capped.limited, true);
  assert.ok(capped.reasons.includes('below-target-band'));

  const lowBudget = planFaceBudget({
    subjectPixels: 250829,
    parts: sampleParts(),
    options: { hardMaxTriangles: 300000 },
  });
  assert.ok(lowBudget.targetTriangles <= 300000);
  assert.equal(lowBudget.limited, true);
});

test('planFaceBudget 刷毛份额上限与零像素部件', () => {
  const parts: FaceBudgetPartInput[] = [
    { index: 0, name: 'brush', region: 'brush', pixels: 70000, complexity: 1, instances: 1, baselineTriangles: 1000, kind: 'brush' },
    { index: 1, name: 'body', region: 'other', pixels: 30000, complexity: 0.5, instances: 1, baselineTriangles: 1000, kind: 'generic', curvature: 2 },
    { index: 2, name: 'invisible', region: 'upper', pixels: 0, complexity: 1, instances: 1, baselineTriangles: 500, kind: 'shell' },
  ];
  assert.equal(parts.reduce((sum, p) => sum + p.pixels, 0), 100000);
  const plan = planFaceBudget({ subjectPixels: 100000, parts });
  const brush = plan.regions.find((r) => r.region === 'brush')!;
  assert.ok(brush.targetTriangles <= Math.floor(plan.goalTriangles * 0.25));
  assert.equal(plan.parts[2]!.targetTriangles, 500, '零像素件保持基准');
  assert.equal(plan.parts[2]!.locked, true);
  assert.equal(plan.regions.find((r) => r.region === 'upper')!.ratio, null);
  assert.equal(plan.limited, false, plan.reasons.join(','));
});

test('planFaceBudget 异常输入抛出明确错误', () => {
  const base: FaceBudgetPartInput = {
    index: 0, region: 'other', pixels: 100, complexity: 0.5, instances: 1, baselineTriangles: 10, kind: 'generic',
  };
  assert.throws(() => planFaceBudget({ subjectPixels: 99, parts: [base] }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [] }), TypeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [{ ...base, baselineTriangles: NaN }] }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [{ ...base, baselineTriangles: -1 }] }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [{ ...base, baselineTriangles: 1.5 }] }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [{ ...base, instances: 0 }] }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [{ ...base, complexity: 2 }] }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [{ ...base, pixels: 101 }] }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [{ ...base, region: 'top' as FaceDensityRegion }] }), TypeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [{ ...base, kind: 'magic' as never }] }), TypeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [base], options: { localMax: 0 } }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [{ ...base, weight: 0 }] }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [{ ...base, weight: NaN }] }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [base], options: { maxShellInstanceTriangles: 0.5 } }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [base], options: { brushShare: 2 } }), RangeError);
  assert.throws(() => planFaceBudget({ subjectPixels: 100, parts: [base], options: { tolerance: 1 } }), RangeError);
});
