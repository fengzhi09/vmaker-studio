import assert from 'node:assert/strict';
import test from 'node:test';
import {
  makeDemo, ProjectSchema, ShotSchema, voiceState, type ShotText, type TextLayer,
} from '@vmaker/shared';
import { createInitialState, editorReducer, placeEditProject, sameProjectContent, withShotText } from './editor';
import { attachVisual, attachVoice, placeSelected } from './generation';

const layer: TextLayer = { id: crypto.randomUUID(), text: '叠加\n文字🎥', x: 0, y: 100, style: { font: 'kai' } };
const text: ShotText = {
  title: { font: 'serif', size: 144 },
  caption: { font: 'hei', size: 12, color: '#FFaa00' },
  layers: [layer, { ...layer, id: crypto.randomUUID(), x: 42.5, style: { font: 'sans' } }],
};

test('旧工程不写入默认样式，多层文字随镜头导入且独立于其他镜头', () => {
  const base = makeDemo();
  const id = base.shots[1].id;
  const changed = withShotText(base, id, text);
  assert.ok(base.shots.every((shot) => !('text' in shot)));
  const loaded = ProjectSchema.parse(JSON.parse(JSON.stringify(changed)));
  assert.deepEqual(loaded.shots[1], { ...base.shots[1], text });
  assert.deepEqual(loaded.shots[0], base.shots[0]);
  assert.ok(sameProjectContent(loaded, changed));
  assert.equal(withShotText(loaded, id, text), loaded);
  assert.equal(withShotText(loaded, 'missing', {}), loaded);
});

test('导入校验文字内容、样式、中心坐标及同镜层数和唯一性', () => {
  const shot = makeDemo().shots[0];
  const layers = Array.from({ length: 12 }, () => ({ ...layer, id: crypto.randomUUID(), text: '🎥'.repeat(100) }));
  assert.ok(ShotSchema.safeParse({ ...shot, text: { layers } }).success);
  const invalid = [
    { title: { size: 145 } }, { caption: { size: 11 } }, { caption: { size: 22.5 } },
    { caption: { font: 'unknown' } }, { title: { color: '#fff' } }, { title: { fontSize: 48 } },
    { layers: [layer, layer] }, { layers: [...layers, layer] },
    ...[
      { id: 'x' }, { text: '' }, { text: ' \n ' }, { text: '🎥'.repeat(101) }, { text: '\ud800' },
      { x: -1 }, { y: 100.01 }, { y: NaN }, { style: { color: '' } },
    ].map((patch) => ({ layers: [{ ...layer, ...patch }] })),
  ];
  for (const item of invalid) {
    assert.equal(ShotSchema.safeParse({ ...shot, text: item }).success, false, JSON.stringify(item));
  }
});

test('清空文字层和样式后恢复已保存状态，撤销和重做只记录实际修改', () => {
  let state = createInitialState();
  const id = state.project.shots[1].id;
  const edit = (value: ShotText) => editorReducer(state, {
    type: 'commit', project: withShotText(state.project, id, value),
  });
  state = edit(text);
  assert.equal(state.dirty, true);
  state = edit({ title: {}, caption: { size: undefined }, layers: [] });
  assert.equal(state.dirty, false);
  assert.ok(!('text' in state.project.shots[1]));
  state = editorReducer(state, { type: 'undo' });
  assert.deepEqual(state.project.shots[1].text, text);
  assert.equal(state.dirty, true);
  assert.equal(edit(structuredClone(text)), state);
  state = editorReducer(state, { type: 'redo' });
  assert.equal(state.dirty, false);
  state = edit({ caption: { size: undefined, font: 'kai' }, layers: [{ ...layer, style: {} }] });
  assert.deepEqual(state.project, ProjectSchema.parse(JSON.parse(JSON.stringify(state.project))));
  assert.ok(!('style' in state.project.shots[1].text!.layers![0]));
});

test('拖动后旧版保存回包不会覆盖新位置，层序和样式也参与比较', () => {
  let state = createInitialState();
  const id = state.project.shots[1].id;
  const saved = withShotText(state.project, id, text);
  state = editorReducer(state, { type: 'replace', view: 'cut', project: saved });
  const [first, second] = text.layers!;
  const changed = withShotText(saved, id, { ...text, layers: [{ ...first, x: 5 }, second] });
  state = editorReducer(state, { type: 'commit', project: changed });
  state = editorReducer(state, { type: 'markSaved', saved: { ...saved, revision: 1 } });
  assert.equal(state.dirty, true);
  assert.equal(state.project.shots[1].text!.layers![0].x, 5);
  assert.equal(editorReducer(state, { type: 'undo' }).dirty, false);
  for (const patch of [
    { title: { size: 88 } }, { caption: { ...text.caption, color: '#000000' } },
    { layers: [second, first] }, { layers: [{ ...first, style: {} }, second] },
  ]) assert.ok(!sameProjectContent(saved, withShotText(saved, id, { ...text, ...patch })));
});

test('文字样式不影响配音，改字、改时长、换候选和自动补画面均保留文字', () => {
  const base = makeDemo();
  const { id, placed } = base.shots[0];
  const voice = { id: 'b'.repeat(64), text: placed.caption, voice: 'test', speed: 1, frames: 90, model: 'test' };
  let project = withShotText(attachVoice(base, id, voice), id, text);
  assert.equal(voiceState(project.shots[0]), 'ready');
  project = placeEditProject(project, id, { caption: '新字幕' }, 120);
  assert.equal(voiceState(project.shots[0]), 'stale');
  project = attachVoice(project, id, { ...voice, text: '新字幕' });
  const image = { id: 'a'.repeat(64), prompt: '海面', model: 'local' };
  project = placeSelected(attachVisual(project, id, { image }), id);
  assert.deepEqual(project.shots[0].placed.image, image);
  const animation = { ...image, model: 'local' as const, frames: 120 };
  project = attachVisual(project, id, { animation }, 'automatic');
  const shot = ProjectSchema.parse(project).shots[0];
  assert.deepEqual(shot.placed.animation, animation);
  assert.equal(voiceState(shot), 'ready');
  assert.equal(shot.frames, 120);
  assert.deepEqual(shot.text, text);
});
