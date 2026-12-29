import test from 'node:test';
import assert from 'node:assert/strict';
import type { ImageAsset, Project, Scene, Shot, VoiceAsset } from '@vmaker/shared';
import { attachImage, attachVoice, defaultPrompt, dropVoice, placeSelected } from './generation';

const SHOT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';

function img(tag: string): ImageAsset {
  return { id: tag.repeat(64).slice(0, 64), prompt: '宽屏背景', model: 'image-01' };
}

function voice(over: Partial<VoiceAsset> = {}): VoiceAsset {
  return {
    id: 'a'.repeat(64),
    text: '每天印 45 张，五天需要 225 张。',
    voice: 'male-qn-qingse',
    speed: 1,
    frames: 90,
    model: 'speech-02',
    ...over,
  };
}

function scene(over: Partial<Scene> = {}): Scene {
  return {
    title: '第一幕',
    caption: '每天印 45 张，五天需要 225 张。',
    style: 'mint',
    accent: '',
    ...over,
  };
}

function makeShot(over: Partial<Shot> = {}): Shot {
  const choices = over.choices ?? [scene({ style: 'mint' }), scene({ style: 'paper' })];
  return {
    id: SHOT_ID,
    frames: 129,
    art: 'type',
    draft: { title: '第一幕', caption: '每天印 45 张，五天需要 225 张。' },
    choices,
    selected: 0,
    placed: over.placed ?? { ...choices[0] },
    ...over,
  };
}

function makeProject(shot: Shot, extra?: Shot): Project {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    name: '测试项目',
    revision: 3,
    shots: extra ? [shot, extra] : [shot],
  };
}

function imageTags(shot: Shot): string[] {
  return shot.choices.map((choice) => choice.image?.id ?? 'none');
}

test('attachImage 追加 draft 候选并自动选中，不改上片与 draft', () => {
  const shot = makeShot();
  const project = makeProject(shot);
  const snapshot = structuredClone(project);
  const asset = img('a');
  const next = attachImage(project, SHOT_ID, asset);

  assert.deepEqual(project, snapshot);
  assert.notEqual(next, project);
  const after = next.shots[0];
  assert.equal(after.choices.length, 3);
  assert.equal(after.selected, 2);
  assert.equal(after.choices[2].title, shot.draft.title);
  assert.equal(after.choices[2].caption, shot.draft.caption);
  assert.deepEqual(after.choices[2].image, asset);
  assert.deepEqual(after.placed, shot.placed);
  assert.deepEqual(after.draft, shot.draft);
  assert.equal(after.frames, shot.frames);
  assert.equal(after.voice, undefined);
  assert.equal(next.revision, project.revision);

  after.choices[2].image!.prompt = '改本地副本';
  assert.equal(asset.prompt, '宽屏背景');
});

test('attachImage 重复追加同一图片会去重并选中已有候选', () => {
  const once = attachImage(makeProject(makeShot()), SHOT_ID, img('a'));
  const twice = attachImage(once, SHOT_ID, img('a'));
  const after = twice.shots[0];
  assert.equal(after.choices.length, 3);
  assert.equal(after.selected, 2);
  assert.deepEqual(imageTags(after), ['none', 'none', img('a').id]);
  assert.deepEqual(after.placed, once.shots[0].placed);
});

test('attachImage 最多保留 3 个：保留上片对应、一份无图和最新候选', () => {
  let project = makeProject(makeShot());
  project = attachImage(project, SHOT_ID, img('a'));
  assert.deepEqual(imageTags(project.shots[0]), ['none', 'none', img('a').id]);

  project = attachImage(project, SHOT_ID, img('b'));
  let shot = project.shots[0];
  assert.equal(shot.choices.length, 3);
  assert.equal(shot.selected, 2);
  assert.deepEqual(imageTags(shot), ['none', img('a').id, img('b').id]);
  assert.deepEqual(shot.placed, makeShot().placed);

  project = attachImage(project, SHOT_ID, img('c'));
  shot = project.shots[0];
  assert.equal(shot.choices.length, 3);
  assert.equal(shot.selected, 2);
  assert.deepEqual(imageTags(shot), ['none', img('b').id, img('c').id]);
  assert.deepEqual(shot.placed, makeShot().placed);
  assert.deepEqual(shot.draft, makeShot().draft);
});

test('attachImage 上片为图片候选时仍保留它和一份无图候选', () => {
  let project = makeProject(makeShot());
  project = attachImage(project, SHOT_ID, img('a'));
  project = placeSelected(project, SHOT_ID);
  assert.deepEqual(project.shots[0].placed.image, img('a'));
  const draftBefore = structuredClone(project.shots[0].draft);

  project = attachImage(project, SHOT_ID, img('b'));
  const shot = project.shots[0];
  assert.equal(shot.choices.length, 3);
  assert.deepEqual(imageTags(shot), ['none', img('a').id, img('b').id]);
  assert.equal(shot.selected, 2);
  assert.deepEqual(shot.placed.image, img('a'));
  assert.deepEqual(shot.draft, draftBefore);
});

test('attachImage 在 draft 标题或正文为空时回退到上片文案', () => {
  const shot = makeShot({ draft: { title: '  ', caption: '' } });
  const next = attachImage(makeProject(shot), SHOT_ID, img('a'));
  const candidate = next.shots[0].choices[2];
  assert.equal(candidate.title, shot.placed.title);
  assert.equal(candidate.caption, shot.placed.caption);
});

test('attachImage 只修改指定镜头，其他镜头保持原值', () => {
  const other = makeShot({ id: OTHER_ID });
  const project = makeProject(makeShot(), other);
  const next = attachImage(project, OTHER_ID, img('a'));
  assert.equal(next.shots[0].choices.length, 2);
  assert.equal(next.shots[1].choices.length, 3);
  assert.equal(next.shots[1].selected, 2);
});

test('placeSelected 把选中候选送上片，不修改候选、选中项和 draft', () => {
  const shot = makeShot({ selected: 1 });
  const project = makeProject(shot);
  const snapshot = structuredClone(project);
  const next = placeSelected(project, SHOT_ID);
  const after = next.shots[0];

  assert.deepEqual(project, snapshot);
  assert.deepEqual(after.placed, shot.choices[1]);
  assert.notEqual(after.placed, after.choices[1]);
  assert.equal(after.selected, 1);
  assert.deepEqual(after.choices, shot.choices);
  assert.deepEqual(after.draft, shot.draft);
  after.placed.title = '本地修改';
  assert.notEqual(after.choices[1].title, '本地修改');
});

test('placeSelected 保留上片候选携带的图片信息', () => {
  let project = attachImage(makeProject(makeShot()), SHOT_ID, img('a'));
  project = placeSelected(project, SHOT_ID);
  const after = project.shots[0];
  assert.equal(after.selected, 2);
  assert.deepEqual(after.placed, after.choices[2]);
  assert.deepEqual(after.placed.image, img('a'));
});

test('attachVoice 设置配音并把时长补到不短于配音帧数', () => {
  const shot = makeShot({ frames: 129 });
  const project = makeProject(shot);
  const snapshot = structuredClone(project);
  const long = voice({ frames: 240 });
  const next = attachVoice(project, SHOT_ID, long);
  const after = next.shots[0];

  assert.deepEqual(project, snapshot);
  assert.deepEqual(after.voice, long);
  assert.equal(after.frames, 240);
  assert.deepEqual(after.placed, shot.placed);
  assert.deepEqual(after.draft, shot.draft);
  assert.deepEqual(after.choices, shot.choices);
  assert.equal(after.selected, shot.selected);

  after.voice!.text = '改副本';
  assert.equal(long.text, '每天印 45 张，五天需要 225 张。');

  const shorter = attachVoice(next, SHOT_ID, voice({ frames: 60, speed: 1.5 }));
  assert.equal(shorter.shots[0].frames, 240);
  assert.equal(shorter.shots[0].voice!.frames, 60);
});

test('dropVoice 移除配音但保留镜头时长、上片和 draft', () => {
  let project = attachVoice(makeProject(makeShot({ frames: 129 })), SHOT_ID, voice({ frames: 240 }));
  const withVoice = project.shots[0];
  project = dropVoice(project, SHOT_ID);
  const after = project.shots[0];

  assert.equal('voice' in after, false);
  assert.equal(after.frames, 240);
  assert.deepEqual(after.placed, withVoice.placed);
  assert.deepEqual(after.draft, withVoice.draft);
  assert.deepEqual(after.choices, withVoice.choices);

  const again = dropVoice(project, SHOT_ID);
  assert.deepEqual(again.shots[0], after);
});

test('无效镜头或选中项给出中文具体错误', () => {
  const project = makeProject(makeShot());
  assert.throws(() => attachImage(project, OTHER_ID, img('a')), /未找到指定镜头/);
  assert.throws(() => attachVoice(project, OTHER_ID, voice()), /未找到指定镜头/);
  assert.throws(() => dropVoice(project, OTHER_ID), /未找到指定镜头/);
  assert.throws(() => placeSelected(project, OTHER_ID), /未找到指定镜头/);

  const bad = makeProject(makeShot({ selected: 5 }));
  assert.throws(() => placeSelected(bad, SHOT_ID), /候选无效/);
});

test('defaultPrompt 满足宽屏背景与留白要求并包含 draft 内容', () => {
  const shot = makeShot();
  const prompt = defaultPrompt(shot);
  for (const word of ['宽屏', '16:9', '主体居中', '标题', '字幕', '水印', '视频背景']) {
    assert.ok(prompt.includes(word), '缺少要求词：' + word);
  }
  assert.ok(prompt.includes(shot.draft.title));
  assert.ok(prompt.includes(shot.draft.caption));
  assert.ok(Array.from(prompt).length <= 1500);
});

test('defaultPrompt 在 draft 为空时回退到上片文案，不产生空提示', () => {
  const shot = makeShot({ draft: { title: '', caption: '  ' } });
  const prompt = defaultPrompt(shot);
  assert.ok(prompt.includes(shot.placed.title));
  assert.ok(prompt.includes(shot.placed.caption));
  assert.ok(prompt.length > 30);

  const empty = makeShot({
    draft: { title: '', caption: '' },
    choices: [scene({ title: '占位', caption: '占位' })],
    placed: scene({ title: '占位', caption: '占位' }),
  });
  empty.placed = { ...empty.placed, title: '', caption: '' };
  const fallback = defaultPrompt(empty);
  assert.ok(fallback.includes('主体居中'));
  assert.ok(fallback.includes('宽屏'));
});
