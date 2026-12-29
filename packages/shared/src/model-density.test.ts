import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ModelDensityHintSchema, ModelPartSchema, ModelSpecSchema, type ModelDensityHint,
} from './index';

const part = {
  name: '外壳', shape: 'box', size: [1, 1, 1], color: '#123456',
  rotation: [0, 0, 0], position: [0, 0, 0],
};
const hint = { subjectPixels: 250829, pixels: 2008, complexity: 0.35, region: 'upper' };

test('densityHint 接受合法契约并保持旧部件兼容', () => {
  const parsed: ModelDensityHint = ModelDensityHintSchema.parse(hint);
  assert.deepEqual(parsed, hint);
  for (const region of ['upper', 'base', 'brush', 'wheel', 'other']) {
    assert.ok(ModelDensityHintSchema.safeParse({ ...hint, region }).success);
  }
  for (const patch of [
    { subjectPixels: 1, pixels: 0, complexity: 0 },
    { subjectPixels: 18_000_000, pixels: 18_000_000, complexity: 1 },
  ]) {
    assert.ok(ModelDensityHintSchema.safeParse({ ...hint, ...patch }).success);
  }
  assert.ok(ModelPartSchema.safeParse(part).success);
  assert.deepEqual(ModelPartSchema.parse({ ...part, densityHint: hint }).densityHint, hint);
  const spec = { parts: [part, { ...part, name: '刷组', densityHint: hint }] };
  assert.ok(ModelSpecSchema.safeParse(spec).success);
  // 跨部件一致性与像素求和由装配阶段负责，ModelSpecSchema 不收紧既有编辑。
  assert.ok(ModelSpecSchema.safeParse({
    parts: [
      { ...part, densityHint: hint },
      { ...part, name: '底座', densityHint: { ...hint, subjectPixels: 999, pixels: 10, region: 'base' } },
    ],
  }).success);
});

test('densityHint 严格校验字段、整数范围与像素上限', () => {
  for (const bad of [
    { pixels: hint.subjectPixels + 1 },
    { pixels: -1 }, { pixels: 1.5 },
    { subjectPixels: 0 }, { subjectPixels: 1.5 }, { subjectPixels: 18_000_001 },
    { complexity: -0.01 }, { complexity: 1.01 }, { complexity: NaN },
    { subjectPixels: NaN }, { pixels: NaN }, { complexity: Infinity }, { pixels: Infinity },
    { subjectPixels: -Infinity }, { region: 'top' }, { region: 'UPPER' }, { region: '' },
    { extra: true }, { subjectPixels: undefined }, { pixels: undefined },
    { complexity: undefined }, { region: undefined },
    { subjectPixels: '250829' }, { pixels: '2008' }, { complexity: '0.5' },
  ]) {
    assert.ok(!ModelDensityHintSchema.safeParse({ ...hint, ...bad }).success);
    assert.ok(!ModelPartSchema.safeParse({ ...part, densityHint: { ...hint, ...bad } }).success);
  }
  for (const bad of [
    null, {}, { ...hint, region: 'none' }, { ...hint, unknown: 1 },
  ]) {
    assert.ok(!ModelDensityHintSchema.safeParse(bad).success);
  }
  assert.ok(!ModelPartSchema.safeParse({ ...part, densityHint: { ...hint, pixels: hint.subjectPixels + 1 } }).success);
  assert.ok(!ModelSpecSchema.safeParse({ parts: [{ ...part, densityHint: { ...hint, region: 'top' } }] }).success);
});
