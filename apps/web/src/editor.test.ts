import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { locate, makeDemo, type Project, type Shot } from '@vmaker/shared';
import {
  createInitialState,
  editorReducer,
  placeEditProject,
  sameProjectContent,
  type EditorState,
} from './editor';

function withShot(project: Project, index: number, update: (shot: Shot) => Shot): Project {
  return {
    ...project,
    shots: project.shots.map((shot, i) => (i === index ? update(shot) : shot)),
  };
}

describe('editor initial state', () => {
  it('starts on cut at 5.4s (second shot)', () => {
    const state = createInitialState();
    assert.strictEqual(state.project.name, '五天要装多少纸？');
    assert.strictEqual(state.view, 'cut');
    assert.strictEqual(state.frame, 162);
    const loc = locate(state.project.shots, state.frame);
    assert.deepStrictEqual(loc, { index: 1, local: 33 });
    assert.strictEqual(state.dirty, false);
    assert.strictEqual(state.playing, false);
    assert.strictEqual(state.past.length, 0);
  });
});

describe('placeEditProject', () => {
  it('syncs matching draft and choice fields without overwriting hand edits', () => {
    const base = makeDemo();
    const id = base.shots[0].id;
    const project = withShot(base, 0, (shot) => ({
      ...shot,
      draft: { title: '手改草稿', caption: shot.draft.caption },
      choices: [
        { ...shot.choices[0] },
        { ...shot.choices[1], title: '手改候选', style: 'night', accent: '#123456' },
      ],
    }));
    const next = placeEditProject(
      project,
      id,
      { title: '新标题', caption: '新正文', style: 'paper', accent: '#000000' },
      90,
    );
    const shot = next.shots[0];
    assert.strictEqual(shot.frames, 90);
    assert.deepStrictEqual(shot.placed, {
      title: '新标题',
      caption: '新正文',
      style: 'paper',
      accent: '#000000',
    });
    assert.deepStrictEqual(shot.draft, { title: '手改草稿', caption: '新正文' });
    assert.deepStrictEqual(shot.choices[0], shot.placed);
    assert.deepStrictEqual(shot.choices[1], {
      title: '手改候选',
      caption: '新正文',
      style: 'night',
      accent: '#123456',
    });
  });

  it('ignores unknown id and no-op edits', () => {
    const base = makeDemo();
    assert.strictEqual(placeEditProject(base, 'missing-id', { title: 'x' }), base);
    const same = placeEditProject(base, base.shots[0].id, { title: base.shots[0].placed.title });
    assert.strictEqual(same, base);
  });
});

describe('editorReducer history and save', () => {
  it('播放可以跨帧推进，手动定位立即暂停，迟到的播放回调不能覆盖定位', () => {
    let state = editorReducer(createInitialState(), { type: 'setPlaying', value: true });
    for (const frame of [19, 23, 78, 82]) {
      state = editorReducer(state, { type: 'setFrame', frame, source: 'playback' });
      assert.equal(state.frame, frame);
      assert.equal(state.playing, true);
    }
    state = editorReducer(state, { type: 'setFrame', frame: 12 });
    assert.equal(state.playing, false);
    assert.equal(state.frame, 12);
    assert.equal(editorReducer(state, { type: 'setFrame', frame: 85, source: 'playback' }), state);
  });

  it('clamps frames and stops playback when switching view', () => {
    let state = createInitialState();
    state = editorReducer(state, { type: 'setFrame', frame: 99999 });
    assert.strictEqual(state.frame, 263);
    state = editorReducer(state, { type: 'setFrame', frame: -5 });
    assert.strictEqual(state.frame, 0);
    state = editorReducer(state, { type: 'setPlaying', value: true });
    state = editorReducer(state, { type: 'setView', view: 'script' });
    assert.strictEqual(state.playing, false);
    assert.strictEqual(state.view, 'script');
  });

  it('preserves unsaved edits and undo history across the library, storyboard and usage pages', () => {
    const start = createInitialState();
    const project = { ...start.project, name: '尚未保存' };
    let state = editorReducer(start, { type: 'commit', project });
    state = editorReducer(state, { type: 'setPlaying', value: true });
    for (const view of ['usage', 'library', 'script', 'board', 'cut'] as const) {
      state = editorReducer(state, { type: 'setView', view });
      assert.equal(state.playing, false);
      assert.equal(state.frame, start.frame);
      assert.equal(state.project.name, project.name);
      assert.equal(state.dirty, true);
    }
    assert.equal(editorReducer(state, { type: 'undo' }).project.name, start.project.name);
  });

  it('preserves current shot local frame by id across duration changes', () => {
    let state = createInitialState();
    const shots = state.project.shots;
    state = editorReducer(state, { type: 'placeEdit', id: shots[0].id, patch: {}, frames: 60 });
    let loc = locate(state.project.shots, state.frame);
    assert.strictEqual(state.project.shots[loc.index].id, shots[1].id);
    assert.strictEqual(loc.local, 33);
    assert.strictEqual(state.frame, 93);

    state = editorReducer(state, { type: 'placeEdit', id: shots[1].id, patch: {}, frames: 30 });
    loc = locate(state.project.shots, state.frame);
    assert.strictEqual(state.project.shots[loc.index].id, shots[1].id);
    assert.strictEqual(loc.local, 29);
    assert.strictEqual(state.frame, 89);
  });

  it('undo and redo cannot roll back saved revision', () => {
    let state = createInitialState();
    const original = state.project;
    const saved: Project = { ...original, revision: 1 };
    state = editorReducer(state, { type: 'commit', project: { ...original, name: '已改' } });
    state = editorReducer(state, { type: 'markSaved', saved });
    assert.strictEqual(state.dirty, true);
    assert.strictEqual(state.project.revision, 1);
    assert.strictEqual(state.project.name, '已改');

    state = editorReducer(state, { type: 'undo' });
    assert.strictEqual(state.project.revision, 1);
    assert.strictEqual(state.project.name, original.name);
    assert.strictEqual(state.dirty, false);
    assert.strictEqual(sameProjectContent(state.project, saved), true);

    state = editorReducer(state, { type: 'undo' });
    assert.strictEqual(state.project.revision, 1);

    state = editorReducer(state, { type: 'redo' });
    assert.strictEqual(state.project.revision, 1);
    assert.strictEqual(state.project.name, '已改');
    assert.strictEqual(state.dirty, true);
  });

  it('marks saved only when content is unchanged, then clears history', () => {
    let state: EditorState = createInitialState();
    const base = state.project;
    const edited = { ...base, name: '新名字' };
    state = editorReducer(state, { type: 'commit', project: edited });
    assert.strictEqual(state.dirty, true);
    state = editorReducer(state, { type: 'markSaved', saved: { ...edited, revision: 1 } });
    assert.strictEqual(state.dirty, false);
    assert.strictEqual(state.project.revision, 1);
    assert.strictEqual(state.past.length, 0);
    const afterUndo = editorReducer(state, { type: 'undo' });
    assert.strictEqual(afterUndo.project.revision, 1);
    assert.strictEqual(afterUndo.project.name, '新名字');
  });

  it('ignores save result of another project', () => {
    let state = createInitialState();
    state = editorReducer(state, { type: 'commit', project: { ...state.project, name: '改' } });
    const stale = { ...makeDemo(), revision: 1 };
    const next = editorReducer(state, { type: 'markSaved', saved: stale });
    assert.strictEqual(next, state);
    assert.strictEqual(next.dirty, true);
    assert.strictEqual(next.project.revision, 0);
  });

  it('renames saved project without losing unsaved edits or history', () => {
    let state = createInitialState();
    const original = state.project;
    const edited = { ...original, shots: original.shots.map((shot, i) => (i === 0 ? { ...shot, frames: shot.frames + 30 } : shot)) };
    state = editorReducer(state, { type: 'commit', project: edited });
    assert.equal(state.dirty, true);
    assert.equal(state.past.length, 1);
    state = editorReducer(state, { type: 'applySavedName', name: '航迹', revision: 1 });
    assert.equal(state.project.name, '航迹');
    assert.equal(state.project.revision, 1);
    assert.equal(state.project.shots[0].frames, edited.shots[0].frames);
    assert.equal(state.saved.name, '航迹');
    assert.equal(state.saved.shots[0].frames, original.shots[0].frames);
    assert.equal(state.dirty, true);
    assert.equal(state.past.length, 1);
    assert.equal(state.past[0].name, '航迹');
    assert.equal(state.past[0].revision, 1);

    const undone = editorReducer(state, { type: 'undo' });
    assert.equal(undone.project.name, '航迹');
    assert.equal(undone.project.shots[0].frames, original.shots[0].frames);
    assert.equal(undone.dirty, false);
    const redone = editorReducer(undone, { type: 'redo' });
    assert.equal(redone.project.name, '航迹');
    assert.equal(redone.dirty, true);
  });

  it('marks a clean project renamed from the saved version as clean', () => {
    let state = createInitialState();
    state = editorReducer(state, { type: 'applySavedName', name: '航迹', revision: 1 });
    assert.equal(state.project.name, '航迹');
    assert.equal(state.saved.name, '航迹');
    assert.equal(state.project.revision, 1);
    assert.equal(state.dirty, false);
    assert.equal(state.past.length, 0);
  });

  it('replace resets project, frame, playback and history', () => {
    let state = createInitialState();
    state = editorReducer(state, { type: 'setPlaying', value: true });
    state = editorReducer(state, { type: 'commit', project: { ...state.project, name: '改' } });
    const other = makeDemo();
    state = editorReducer(state, { type: 'replace', project: other, view: 'board' });
    assert.strictEqual(state.project, other);
    assert.strictEqual(state.view, 'board');
    assert.strictEqual(state.frame, 0);
    assert.strictEqual(state.playing, false);
    assert.strictEqual(state.dirty, false);
    assert.strictEqual(state.past.length, 0);
    assert.strictEqual(state.future.length, 0);
  });
});
