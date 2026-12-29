import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assemblyFitModeLabel,
  assemblyFitModeTag,
  assemblyFitRequestFields,
  safeFileStem,
  viewsKeyOf,
} from './AssemblyFitModel';

test('safeFileStem 保留中文、字母数字、下划线、点和连字符', () => {
  assert.equal(safeFileStem('小青 · 结构稿建模'), '小青-结构稿建模');
  assert.equal(safeFileStem('prop_01-final.v2'), 'prop_01-final.v2');
});

test('safeFileStem 过滤路径分隔符与控制符', () => {
  for (const raw of ['..\\../etc/passwd', 'a/b\\c\u0000d\n', '///', '...', '\u0001\u0002']) {
    const stem = safeFileStem(raw);
    assert.ok(stem.length > 0);
    assert.doesNotMatch(stem, /[\\/\u0000-\u001f]/);
    assert.ok(!stem.startsWith('.') && !stem.endsWith('.'));
  }
  assert.equal(safeFileStem('   '), 'prop');
  assert.equal(safeFileStem('a/b', 'fallback'), 'a-b');
});

test('装配来源：标签为从设计稿新建/校正已有模型，请求只用单张结构设计稿 {sheet}', () => {
  assert.equal(assemblyFitModeLabel('views'), '从设计稿新建');
  assert.equal(assemblyFitModeLabel('prior'), '校正已有模型');
  assert.notEqual(assemblyFitModeTag('views', 'none'), assemblyFitModeTag('prior', 'none'));
  const sheet = '4'.repeat(64);
  assert.equal(viewsKeyOf({ sheet }), 'sheet:' + sheet);
  assert.equal(viewsKeyOf(undefined), 'none');

  const viewsFields = assemblyFitRequestFields({
    mode: 'views', name: '合成道具', sheet, heightM: 0.8, detail: 'medium',
  });
  assert.deepEqual(Object.keys(viewsFields).sort(), ['detail', 'heightM', 'name', 'source', 'views']);
  assert.ok('source' in viewsFields);
  assert.equal(viewsFields.source, 'views');
  assert.deepEqual(viewsFields.views, { sheet }, '只发送单张结构设计稿编号，不带旧三张分图');
  assert.equal('spec' in viewsFields, false, '无模板请求不得携带 spec');
  assert.equal(Object.keys(viewsFields.views).length, 1);

  const spec = { parts: [{ name: '合成轮', shape: 'cylinder' as const, color: '#b06a2c', position: [0, 0.1, 0] as [number, number, number], size: [0.08, 0.08, 0.08] as [number, number, number], rotation: [0, 0, 0] as [number, number, number], role: 'rotor' as const }] };
  const priorFields = assemblyFitRequestFields({
    mode: 'prior', name: '合成道具', sheet, heightM: 0.8, detail: 'medium', spec,
  });
  assert.deepEqual(Object.keys(priorFields).sort(), ['detail', 'heightM', 'name', 'spec', 'views']);
  assert.equal('source' in priorFields, false, '旧模板请求不得携带 source');
  assert.ok('spec' in priorFields);
  assert.deepEqual(priorFields.spec, spec);
  assert.deepEqual(priorFields.views, { sheet }, '校正已有模型也基于同一张结构设计稿');
});
