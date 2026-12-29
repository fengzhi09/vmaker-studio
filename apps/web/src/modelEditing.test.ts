import assert from 'node:assert/strict';
import { test } from 'node:test';
import { builtinAssets, makeProject, MAX_MODELS_PER_SHOT, ProjectSchema, type ModelAsset } from '@vmaker/shared';
import { modeledCharacters } from './characterDesign';
import { createInitialState, editorReducer, placeEditProject, sameProjectContent } from './editor';
import { newModelClip, nextModelName, patchModel, withModels } from './modelClips';
import { replaceSourceClip } from './modelSource';
import { modelHits } from './modelPicking';
import { attachVisual } from './generation';

const model: ModelAsset = {
  id: crypto.randomUUID(), name: '展台',
  spec: { parts: [{ shape: 'cylinder', name: '底座', color: '#88eecc', position: [0, 0, 0], size: [2, .3, 2], rotation: [0, 0, 0] }] },
};

test('人物卡直接入镜只取成模快照，同一个人物各自选动作，换源和恢复静止清除动作', () => {
  const project = makeProject('人物动作', '一道走过。');
  const [shot] = project.shots;
  const design = { sheet: 'a'.repeat(64), look: 1, style: 'robe' } as const;
  const src = 'b'.repeat(64);
  const src2 = 'd'.repeat(64);
  const modelOnlyChar = {
    id: crypto.randomUUID(), kind: 'character' as const, name: '图生3D角色',
    description: '独立 GLB 人物', model: 'girl' as const, color: '#65dbc2', modelSrc: src2,
  };
  const cast = modeledCharacters([...builtinAssets, { ...builtinAssets[0], design },
    { ...builtinAssets[1], design: { ...design, src } }, modelOnlyChar]);
  assert.deepEqual(cast, [
    { id: builtinAssets[1].id, name: builtinAssets[1].name, spec: { base: { src }, parts: [] } },
    { id: modelOnlyChar.id, name: modelOnlyChar.name, spec: { base: { src: src2 }, parts: [] } },
  ]);
  const [first, second] = [newModelClip(shot, cast[0]), newModelClip(shot, cast[0])];
  const added = withModels(project, shot, [first, second]);
  const action = { key: 'walk', speed: 1.25, loop: true };
  const animated = patchModel(added, added.shots[0], second.id, { action });
  const edit = (asset: ModelAsset) => patchModel(animated, animated.shots[0], second.id, { asset }).shots[0].models3d![1];
  const sameSource = { ...model, spec: { ...model.spec, base: { src, tint: '#88eecc' } } };
  assert.equal(animated.shots[0].models3d![0].action, undefined);
  assert.deepEqual(edit(sameSource).action, action);
  assert.equal(edit({ ...model, spec: { parts: [], base: { src: 'c'.repeat(64) } } }).action, undefined);
  assert.equal(edit(model).action, undefined);
  const cleared = patchModel(animated, animated.shots[0], second.id, { action: undefined });
  assert.deepEqual(cleared, added);
});

test('镜头建模可重复使用同一素材，替换只维护当前实例，模型编辑可撤销、重做、缩短和重开', () => {
  const project = makeProject('灯光', '通电。熄灯。');
  const shot = project.shots[0];
  const a = newModelClip(shot, model);
  const b = newModelClip(shot, model);
  assert.notEqual(a.id, b.id);
  const added = withModels(project, shot, [a, b]);
  const another = { ...model, id: crypto.randomUUID(), name: '展台 · v2' };
  const rotated = patchModel(added, added.shots[0], a.id, { x: 22, spin: 45 });
  const changed = patchModel(rotated, rotated.shots[0], a.id, { asset: another });
  assert.equal(changed.shots[0].models3d![0].x, 22);
  assert.equal(changed.shots[0].models3d![0].spin, 45);
  assert.deepEqual(changed.shots[0].models3d![1], b);
  assert.equal(sameProjectContent(added, changed), false);
  const start = editorReducer(createInitialState(), { type: 'replace', project: added, view: 'cut' });
  const after = editorReducer(start, { type: 'commit', project: changed });
  assert.ok(after.dirty);
  const undo = editorReducer(after, { type: 'undo' });
  assert.equal(undo.dirty, false);
  assert.ok(sameProjectContent(undo.project, added));
  assert.ok(sameProjectContent(editorReducer(undo, { type: 'redo' }).project, changed));
  const resized = placeEditProject(changed, shot.id, {}, 30);
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(resized)));
  assert.equal(saved.shots[0].models3d![0].end, 30);
  assert.ok(sameProjectContent(saved, resized));
  assert.throws(() => newModelClip({ ...shot, models3d: Array(MAX_MODELS_PER_SHOT).fill(a) }, model));
  assert.equal(nextModelName(another, [model, another]), '展台 · v3');
});

test('源建模替换保留原镜头、配音、音频、主轨裁切与动画候选，拒绝帧数不符的结果', () => {
  const project = makeProject('样机', '原片');
  const id = 'a'.repeat(64), nextId = 'b'.repeat(64);
  const base = attachVisual(project, project.shots[0].id, { animation: { id, frames: 90, model: 'local', prompt: '原片' } }, 'automatic');
  const shot = base.shots[0];
  shot.voice = { id: 'e'.repeat(64), text: shot.placed.caption, voice: 'reader', model: 'speech-2.8-hd', frames: 74, speed: 1 };
  base.sounds = [{ id: crypto.randomUUID(), src: 'd'.repeat(64), sourceFrames: 82, model: 'local', name: '氛围',
    kind: 'music', start: 0, offset: 0, frames: 82, gain: .8, fadeIn: 1, fadeOut: 7, loop: false, muted: false }];
  shot.motion = { trim: { src: id, start: 18, end: 79 } };
  const next = replaceSourceClip(base, shot, { id: nextId, frames: 90 }, '新版本');
  assert.equal(next.shots[0].placed.animation?.id, nextId);
  assert.equal(shot.placed.animation?.id, id);
  assert.ok(next.shots[0].choices.some(c => c.animation?.id === id));
  assert.equal(next.shots[0].choices[next.shots[0].selected].animation?.id, nextId);
  assert.deepEqual(next.shots[0].motion?.trim, { src: nextId, start: 18, end: 79 });
  assert.equal(shot.motion.trim?.src, id);
  assert.deepEqual(next.shots[0].voice, shot.voice);
  assert.deepEqual(next.sounds, base.sounds);
  assert.throws(() => replaceSourceClip(base, shot, { id: nextId, frames: 79 }, '异常'), /帧数/);
});

test('框选按可见像素选择第一项，部分命中保留备选，过滤过期或隐藏的镜头模型', () => {
  const shot = makeProject('选中物体', '一。').shots[0];
  const a = newModelClip(shot, model);
  const b = newModelClip(shot, model);
  shot.models3d = [a, { ...b, hidden: true }];
  const parts = [{ id: 1, label: '机身' }, { id: 2, label: '悬架' }];
  const hits = [
    { id: b.id, count: 1000 }, { id: 1, count: 550 }, { id: a.id, count: 350 },
    { id: 9, count: 100 }, { id: 2, count: 1 },
  ];
  assert.deepEqual(modelHits(hits, shot, 0, parts).map(hit => hit.id), [1, a.id, 2]);
  assert.deepEqual(modelHits(hits, shot, a.end, parts).map(hit => hit.id), [1, 2]);
  assert.equal(modelHits([], shot, 0, parts).length, 0);
});
