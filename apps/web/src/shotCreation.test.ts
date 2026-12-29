import test from 'node:test';
import assert from 'node:assert/strict';
import { ProjectSchema, makeProject, voiceState, type AnimationAsset, type Shot } from '@vmaker/shared';
import { placeEditProject, sameProjectContent } from './editor';
import { animationParams, attachImage, attachVisual, attachVoice, hasPendingChoice, placeSelected, sceneLabel, shotForm } from './generation';
import { checkDraft, directedProject, generateCandidate, importVisual, templateShot } from './shotCreation';
import { currentImagePrompt, needsImage } from './MediaDialog.helpers';

const animation: AnimationAsset = {
  id: 'a'.repeat(64), frames: 120, prompt: '镜头向前推进', model: 'MiniMax-M4',
};
const image = { id: 'b'.repeat(64), prompt: '本地文件', model: 'local' };

test('导演分镜保留带标点的完整段落、说明与默认方式，拒绝缺少说明的结果', () => {
  const shot = { narration: '风来了。船动了。', direction: '镜头跟随小船' };
  const result = directedProject({ title: ' 渡船 ', shots: [shot, { narration: '再见。', direction: '淡出' }] });
  assert.equal(result.name, '渡船');
  assert.equal(result.shots.length, 2);
  assert.equal(result.shots[0].draft.caption, shot.narration);
  assert.equal(result.shots[0].form, 'animation');
  assert.equal(result.shots[0].direction, shot.direction);
  assert.equal(animationParams(result.shots[0], result.shots[0].draft).prompt, shot.direction);
  assert.throws(() => directedProject({ title: '渡船', shots: [{ narration: '无说明' }] }), /第 1 镜/);
  assert.throws(() => directedProject({ title: '渡船', shots: [] }), /格式无效/);
});

test('旧工程按候选推断方式，更改方式和提示词参与保存时的内容比较', () => {
  const base = makeProject('兼容', '我来了。');
  const [shot] = base.shots;
  const visual = attachVisual(base, shot.id, { animation });
  assert.equal(shotForm(shot), 'template');
  assert.equal(shotForm(visual.shots[0]), 'animation');
  assert.equal(shotForm({ ...visual.shots[0], form: 'image' }), 'image');
  assert.equal(animationParams(shot, shot.draft).prompt, '我来了。');
  for (const patch of [{ form: 'image' as const }, { direction: '远景' }]) {
    assert.ok(!sameProjectContent(base, { ...base, shots: [{ ...shot, ...patch }] }));
  }
  const placed = placeSelected(visual, shot.id);
  const copy = structuredClone(placed);
  copy.shots[0].placed.animation!.frames++;
  assert.ok(!sameProjectContent(placed, copy));
  assert.ok(hasPendingChoice(copy.shots[0]));
});

test('视频追加只改候选，上片、改字、配音、再加图片、保存重开都保留视频与声音', () => {
  const base = makeProject('片段', '过江。');
  const [shot] = base.shots;
  const voice = { id: '1'.repeat(64), text: shot.placed.caption, speed: 1, frames: 210, model: 'voice', voice: 'voice' };
  const voiced = attachVoice(base, shot.id, voice);
  const next = attachVisual(voiced, shot.id, { animation });
  assert.ok(hasPendingChoice(next.shots[0]));
  assert.deepEqual(next.shots[0].placed, shot.placed);
  assert.deepEqual(next.shots[0].voice, voice);
  assert.equal(next.shots[0].frames, 210);
  const placed = placeSelected(next, shot.id);
  assert.ok(!hasPendingChoice(placed.shots[0]));
  const edited = placeEditProject(placed, shot.id, { title: '渡船', caption: '船靠岸。' }, 300);
  assert.equal(voiceState(edited.shots[0]), 'stale');
  const revoiced = attachVoice(edited, shot.id, { ...voice, text: '船靠岸。' });
  const newImage = attachImage(revoiced, shot.id, image);
  const [loaded] = ProjectSchema.parse(JSON.parse(JSON.stringify(newImage))).shots;
  assert.equal(voiceState(loaded), 'ready');
  assert.equal(loaded.frames, 300);
  assert.deepEqual(loaded.placed.animation, animation);
  assert.equal(loaded.placed.title, '渡船');
  assert.equal(loaded.choices.length, 3);
  assert.equal(loaded.choices.filter((item) => item.animation).length, 1);
  assert.deepEqual(loaded.choices[loaded.selected].image, image);
  assert.equal(loaded.choices[loaded.selected].animation, undefined);
  assert.equal(sceneLabel(loaded.choices[loaded.selected]), '本地图片');
  assert.doesNotMatch(currentImagePrompt(loaded), /本地文件/);
  assert.equal(needsImage(loaded), false);
  const templates = templateShot({ ...loaded, form: 'template' }, false);
  assert.equal(shotForm(templates), 'template');
  assert.ok(templates.choices.some((choice) => choice.animation?.id === animation.id));
  assert.ok(templates.choices.some((choice) => choice.image?.id === image.id));
  assert.deepEqual(templates.placed, loaded.placed);
});

test('新增本地模板、重复导入和候选满额都不会默默覆盖已上片视频', async () => {
  const base = makeProject('本地', '过江。');
  const [shot] = base.shots;
  const local = { ...animation, model: 'local' as const };
  const once = attachVisual(base, shot.id, { animation: local });
  const twice = attachVisual(once, shot.id, { animation: local });
  assert.deepEqual(once, twice);
  const placed = placeSelected(twice, shot.id);
  assert.equal(sceneLabel(placed.shots[0].placed), '本地视频');
  const target: Shot = { ...placed.shots[0], form: 'template' };
  const generated = await generateCandidate({ ...base, shots: [target] }, 0, new AbortController().signal);
  const [result] = generated.shots;
  assert.equal(result.choices[result.selected].animation, undefined);
  assert.deepEqual(result.placed.animation, local);
  const full = { ...target, choices: Array.from({ length: 3 }, () => target.placed) };
  assert.throws(() => checkDraft(full, 1), /三个素材候选/);
  assert.throws(() => checkDraft({ ...target, draft: { title: '', caption: '' } }, 3), /第 3 镜/);
  await assert.rejects(importVisual(new File([], 'test.mp4'), new AbortController().signal), /非空文件/);
});
