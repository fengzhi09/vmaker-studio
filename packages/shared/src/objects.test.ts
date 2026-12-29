import assert from 'node:assert/strict';
import test from 'node:test';
import {
  actionGroups, actionPresets, addedObjectLabels, ObjectChangeSchema, ObjectEditsSchema, sceneKinds,
} from './objects';

const custom = { name: 'custom', direction: 'back', distance: 8, speed: .25 };

test('每类仅有两三个预设和自定义位移，所有对象均能接收所属类别的预设', () => {
  for (const kind of sceneKinds) {
    const item = { id: kind + ':1', ...(Object.hasOwn(addedObjectLabels, kind) && { added: true }) };
    const presets = actionPresets[actionGroups[kind]];
    assert.ok(presets.length === 2 || presets.length === 3);
    assert.equal(new Set(presets.map(p => p.name)).size, presets.length);
    for (const { label, ...action } of presets) {
      assert.ok(label);
      assert.deepEqual(ObjectChangeSchema.parse({ ...item, action }).action, action);
    }
    assert.deepEqual(ObjectChangeSchema.parse({ ...item, action: custom }).action, custom);
  }
});

test('新增节点限每类四个，动作限定所属物体，拒绝脚本和无效参数', () => {
  const pet = { id: 'pet:4', added: true };
  const fixed = { id: 'lantern:1' };
  assert.deepEqual(ObjectEditsSchema.parse([pet, fixed]), [pet, fixed]);
  for (const edit of [
    { id: 'pet:1' }, { id: 'car:5', added: true }, { id: 'reptile:0', added: true }, { ...fixed, added: true },
    { ...pet, action: { ...custom, name: 'drive' } }, { ...fixed, action: { ...custom, name: 'wag' } },
    { ...fixed, action: { ...custom, speed: 3.01 } }, { ...fixed, action: { ...custom, distance: -1 } },
    { ...fixed, action: { ...custom, direction: 'north' } }, { ...pet, action: { ...custom, script: 'go' } },
    { ...fixed, action: { name: 'pulse' } }, { ...pet, action: { ...custom, name: 'unknown' } },
  ]) assert.equal(ObjectChangeSchema.safeParse(edit).success, false, JSON.stringify(edit));
  assert.equal(ObjectEditsSchema.safeParse([pet, pet]).success, false);
});

test('骑车、推车可叠加挥手，独立行进须先解除绑定', () => {
  for (const bind of ['ride', 'push']) {
    const rider = { id: 'actor:1', bind, target: 'bike:1' };
    const wave = { ...rider, action: { ...custom, name: 'wave', distance: 0 } };
    assert.deepEqual(ObjectChangeSchema.parse(wave), wave);
    for (const name of ['run', 'walk', 'custom']) {
      assert.equal(ObjectChangeSchema.safeParse({ ...rider, action: { ...custom, name } }).success, false);
    }
  }
});
