import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeDemo, ModelClipSchema, ModelSpecSchema, ProjectSchema, ShotSchema } from './index';

const clip = ModelClipSchema.parse({
  id: crypto.randomUUID(), asset: { id: crypto.randomUUID(), name: '汽车', spec: { parts: [], base: { src: 'a'.repeat(64) } } },
  x: 50, y: 50, scale: 100, rotation: [0, 0, 0], spin: 40, start: 20, end: 129, category: 'prop',
});

test('同一模型按镜头保存独立动作，旧镜头不补动作', () => {
  const project = makeDemo();
  const shot = { ...project.shots[0], models3d: [clip] };
  const keys = ['crouch', 'talk', 'raise', 'run', 'offer', 'walk', 'clip:0', 'clip:12'];
  project.shots = [shot, ...keys.map((key, i) => ({
    ...shot, id: crypto.randomUUID(),
    models3d: [{ ...clip, action: { key, speed: i ? 0.25 : 3, loop: !!i } }],
  }))];
  assert.deepEqual(ProjectSchema.parse(JSON.parse(JSON.stringify(project))), project);
});

test('动作要求导入基模、合法动作编号、速度和循环选项', () => {
  const action = { key: 'walk', speed: 1, loop: true };
  const part = { name: '头', shape: 'box', size: [1, 1, 1], color: '#123456', rotation: [0, 0, 0], position: [0, 0, 0] };
  const plain = { ...clip, asset: { ...clip.asset, spec: { parts: [part] } } };
  assert.ok(ModelClipSchema.safeParse(plain).success);
  assert.ok(!ModelClipSchema.safeParse({ ...plain, action }).success);
  for (const patch of [
    { key: 'jump' }, { key: 'clip:' }, { key: 'clip:01' }, { key: 'clip:-1' }, { key: 'clip:1.5' },
    { speed: 0.24 }, { speed: 3.01 }, { loop: undefined }, { loop: 1 }, { extra: true },
  ]) {
    assert.ok(!ModelClipSchema.safeParse({ ...clip, action: { ...action, ...patch } }).success);
  }
});

test('镜头保存模型快照，保护编号、时间和部件结构', () => {
  const shot = { ...makeDemo().shots[0], models3d: [clip] };
  assert.deepEqual(ShotSchema.parse(shot), shot);
  assert.ok(!ShotSchema.safeParse({ ...shot, models3d: [clip, clip] }).success);
  assert.ok(!ShotSchema.safeParse({ ...shot, frames: 128 }).success);
  assert.ok(!ModelClipSchema.safeParse({ ...clip, end: 540001 }).success);
  assert.ok(!ModelClipSchema.safeParse({ ...clip, end: clip.start }).success);
  assert.ok(!ModelSpecSchema.safeParse({ ...clip.asset.spec, script: 'bad' }).success);
  assert.ok(!ModelSpecSchema.safeParse({ parts: [], base: { ...clip.asset.spec.base, nodes: [{ node: 1 }, { node: 1 }] } }).success);
});

test('同一骨模的衣服、动作过程各有快照，允许停顿和倒放，骑车单独取样', () => {
  const outfit = {
    id: crypto.randomUUID(), name: '金莲', style: 'robe', color: '#004833', trim: '#ebcc85', texture: 'b'.repeat(64),
    sheet: 'c'.repeat(64), reference: 'd'.repeat(64), rows: 5, repeat: 1, hem: 1.06, sleeve: .9, fold: .95,
  };
  const step = { key: 'crouch', from: 0, to: 50, seconds: 1, ease: 'smooth' };
  const plan = { id: crypto.randomUUID(), name: '轻蹲', steps: [step, { ...step, from: 50 }, { ...step, from: 50, to: 0 }] };
  const action = { key: 'plan', plan, speed: 1.1, loop: false };
  for (const snapshot of [{}, { outfit }, { action }, { action, outfit }, { outfit, action: { ...action, key: 'ride', plan: undefined } }]) {
    const model = JSON.parse(JSON.stringify({ ...clip, ...snapshot }));
    assert.deepEqual(ModelClipSchema.parse(model), model);
  }
  for (const patch of [
    { rows: 7 }, { rows: undefined }, { sheet: undefined }, { color: '蓝' }, { texture: '../shirt' },
    { fold: .69 }, { sleeve: .84 }, { hem: 1.31 }, { repeat: 3.1 }, { description: ' ' },
  ]) {
    assert.ok(!ModelClipSchema.safeParse({ ...clip, outfit: { ...outfit, ...patch } }).success);
  }
  for (const patch of [
    { key: 'ride' }, { plan: undefined }, { plan: { ...plan, steps: [{ ...step, key: 'ride' }] } },
    { plan: { ...plan, steps: [] } }, { plan: { ...plan, steps: Array(13).fill(step) } },
    { plan: { ...plan, steps: Array(7).fill({ ...step, seconds: 10 }) } },
    ...[{ from: -1 }, { to: 101 }, { ease: 'script' }, { seconds: 0 }, { seconds: 11 }, { src: 'url' }]
      .map(p => ({ plan: { ...plan, steps: [{ ...step, ...p }] } })),
  ]) {
    assert.ok(!ModelClipSchema.safeParse({ ...clip, action: { ...action, ...patch } }).success);
  }
});
