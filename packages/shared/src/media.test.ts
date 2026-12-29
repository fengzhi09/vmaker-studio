import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AnimationAssetSchema,
  ImageAssetSchema,
  VoiceAssetSchema,
  SceneSchema,
  ShotSchema,
  ProjectSchema,
  makeProject,
  makeDemo,
  makeShot,
  totalFrames,
  layout,
  locate,
  voiceState,
} from './index.js';
import type { ImageAsset, Project, Shot, VoiceAsset } from './index.js';

const IMAGE_ID = 'a'.repeat(64);
const VOICE_ID = 'b'.repeat(64);
const IMAGE: ImageAsset = { id: IMAGE_ID, prompt: '纸张整齐堆叠的插画', model: 'image-01' };
const makeVoice = (over: Partial<VoiceAsset> = {}): VoiceAsset => ({
  id: VOICE_ID,
  text: '每天印 45 张，五天需要 225 张。',
  voice: 'male-qn-qingse',
  speed: 1,
  frames: 120,
  model: 'speech-02-hd',
  ...over,
});

test('旧稿完全兼容：无 media 字段可通过校验并回读', () => {
  const project = makeProject('旧稿', '第一幕讲纸张。第二幕讲数量！');
  for (const shot of project.shots) {
    assert.equal('voice' in shot, false);
    assert.equal(shot.placed.image, undefined);
    for (const c of shot.choices) assert.equal(c.image, undefined);
    assert.equal(voiceState(shot), 'none');
  }
  const back = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
  assert.deepEqual(back, project);
  const demo = ProjectSchema.parse(JSON.parse(JSON.stringify(makeDemo())));
  assert.equal(demo.shots.length, 3);
  assert.ok(demo.shots.every((s) => voiceState(s) === 'none'));

  const legacyShot = {
    id: makeShot('旧镜头', 0).id,
    frames: 90,
    art: 'type',
    draft: { title: '第一幕', caption: '旧镜头' },
    choices: [{ title: '第一幕', caption: '旧镜头', style: 'mint', accent: '' }],
    selected: 0,
    placed: { title: '第一幕', caption: '旧镜头', style: 'mint', accent: '' },
  };
  assert.equal(ShotSchema.safeParse(legacyShot).success, true);
});

test('ImageAssetSchema 合法与非法输入', () => {
  assert.deepEqual(ImageAssetSchema.parse(IMAGE), IMAGE);
  const prompt1500 = { ...IMAGE, prompt: '画'.repeat(1500) };
  assert.equal(ImageAssetSchema.safeParse(prompt1500).success, true);

  const badIds = ['', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), '../' + 'a'.repeat(61)];
  for (const id of badIds) assert.equal(ImageAssetSchema.safeParse({ ...IMAGE, id }).success, false, id);
  const badPrompts = ['', '   ', '画'.repeat(1501), '坏\ud800字符'];
  for (const prompt of badPrompts) assert.equal(ImageAssetSchema.safeParse({ ...IMAGE, prompt }).success, false);
  const badModels = ['', ' ', 'a'.repeat(101), '模型 01', 'image/01;rm', '-bad', 'bad name'];
  for (const model of badModels) assert.equal(ImageAssetSchema.safeParse({ ...IMAGE, model }).success, false, model);
  assert.equal(ImageAssetSchema.safeParse({ ...IMAGE, model: 'MiniMax-Image/v1.0_alpha:1' }).success, true);
});

test('片段的生成方式、分镜说明、候选和已上片的视频分别保存', () => {
  const project = makeProject('动画', '一叶扁舟。');
  const shot = project.shots[0];
  const asset = { id: 'c'.repeat(64), frames: 1, model: 'MiniMax-M4', prompt: '船离开码头' } as const;
  shot.form = 'animation';
  shot.direction = '🌊'.repeat(1000);
  shot.choices[0].animation = asset;
  shot.choices[1].image = { ...IMAGE, model: 'local' };
  shot.placed.animation = { ...asset, frames: 1800, model: 'local', prompt: '本地视频' };
  assert.deepEqual(ProjectSchema.parse(JSON.parse(JSON.stringify(project))), project);
  for (const invalid of [
    { form: 'film' }, { direction: shot.direction + 'a' }, { direction: '\ud800' },
    { placed: { ...shot.placed, image: IMAGE } },
    { choices: [{ ...shot.choices[0], image: IMAGE }] },
  ]) assert.equal(ShotSchema.safeParse({ ...shot, ...invalid }).success, false);
  for (const invalid of [
    { id: 'A'.repeat(64) }, { id: 'c'.repeat(63) }, { model: 'image-01' },
    { frames: 0 }, { frames: 1801 }, { frames: 1.5 }, { prompt: ' ' },
    { prompt: '画'.repeat(1501) }, { prompt: '\ud800' },
  ]) assert.equal(AnimationAssetSchema.safeParse({ ...asset, ...invalid }).success, false);
});

test('原生场景快照独立于原片，隐藏编号限唯一非零字节', () => {
  const shot = makeShot('海边', 0);
  const animation = { id: IMAGE_ID, model: 'local', prompt: '日落', frames: 90 } as const;
  const asset = { id: shot.id, name: '场景', spec: { parts: [], base: { src: VOICE_ID } } };
  shot.choices[0].animation = animation;
  shot.placed.animation = { ...animation, live: { asset, omit: [1, 255] } };
  assert.deepEqual(ShotSchema.parse(JSON.parse(JSON.stringify(shot))), shot);
  for (const live of [null, {}, { asset, path: 'x' }, { asset: { ...asset, file: 'x' } },
    ...[[0], [256], [1.5], ['1'], [1, 1]].map(omit => ({ asset, omit }))]) {
    assert.equal(AnimationAssetSchema.safeParse({ ...animation, live }).success, false);
  }
});

test('VoiceAssetSchema 合法与非法输入', () => {
  const voice = makeVoice();
  assert.deepEqual(VoiceAssetSchema.parse(voice), voice);
  for (const speed of [0.5, 1, 2, 1.25]) {
    assert.equal(VoiceAssetSchema.safeParse(makeVoice({ speed })).success, true, String(speed));
  }
  for (const frames of [1, 120, 1800]) {
    assert.equal(VoiceAssetSchema.safeParse(makeVoice({ frames })).success, true, String(frames));
  }
  assert.equal(VoiceAssetSchema.safeParse(makeVoice({ voice: 'Chinese (Mandarin)_Warm_Girl' })).success, true);

  const badIds = ['', 'B'.repeat(64), 'b'.repeat(63), 'z'.repeat(64)];
  for (const id of badIds) assert.equal(VoiceAssetSchema.safeParse(makeVoice({ id })).success, false, id);
  const badTexts = ['', '   ', '字'.repeat(65), '坏\udc00字符'];
  for (const text of badTexts) assert.equal(VoiceAssetSchema.safeParse(makeVoice({ text })).success, false);
  const badVoices = ['', ' ', ' male-qn-qingse', 'male-qn-qingse ', 'a'.repeat(101), 'voice/id', 'voice\nid'];
  for (const v of badVoices) assert.equal(VoiceAssetSchema.safeParse(makeVoice({ voice: v })).success, false, v);
  const badSpeeds = [0.49, 2.01, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const speed of badSpeeds) assert.equal(VoiceAssetSchema.safeParse(makeVoice({ speed })).success, false, String(speed));
  const badFrames = [0, -1, 1801, 1.5, Number.NaN, Number.POSITIVE_INFINITY];
  for (const frames of badFrames) assert.equal(VoiceAssetSchema.safeParse(makeVoice({ frames })).success, false, String(frames));
  const badModels = ['', ' ', 'm'.repeat(101), 'model name', '模型'];
  for (const model of badModels) assert.equal(VoiceAssetSchema.safeParse(makeVoice({ model })).success, false, model);
});

test('Scene.image 与 Shot.voice 的合法及非法引用', () => {
  const scene = { title: '第一幕', caption: '正文', style: 'paper' as const, accent: '' };
  assert.equal(SceneSchema.safeParse(scene).success, true);
  assert.equal(SceneSchema.safeParse({ ...scene, image: IMAGE }).success, true);
  assert.equal(SceneSchema.safeParse({ ...scene, image: { ...IMAGE, id: 'bad' } }).success, false);
  assert.equal(SceneSchema.safeParse({ ...scene, image: { ...IMAGE, prompt: '' } }).success, false);
  assert.equal(SceneSchema.safeParse({ ...scene, image: null }).success, false);

  const shot = makeShot('镜头正文', 0);
  assert.equal(ShotSchema.safeParse(shot).success, true);
  assert.equal(ShotSchema.safeParse({ ...shot, voice: makeVoice({ text: '镜头正文' }) }).success, true);
  assert.equal(ShotSchema.safeParse({ ...shot, voice: { ...makeVoice(), id: 'short' } }).success, false);
  assert.equal(ShotSchema.safeParse({ ...shot, voice: makeVoice({ frames: 0 }) }).success, false);
  assert.equal(ShotSchema.safeParse({ ...shot, voice: null }).success, false);
  assert.equal(ShotSchema.safeParse({ ...shot, placed: { ...shot.placed, image: { ...IMAGE, model: '' } } }).success, false);
});

test('voiceState：none / stale / short / ready 与优先级', () => {
  const shot = makeShot('每天印 45 张，五天需要 225 张。', 0);
  assert.equal(voiceState(shot), 'none');
  const caption = shot.placed.caption;

  const ready: Shot = { ...shot, voice: makeVoice({ text: caption, frames: shot.frames }) };
  assert.equal(voiceState(ready), 'ready');
  assert.equal(voiceState({ ...shot, voice: makeVoice({ text: caption, frames: shot.frames - 1 }) }), 'ready');

  const short: Shot = { ...shot, voice: makeVoice({ text: caption, frames: shot.frames + 1 }) };
  assert.equal(voiceState(short), 'short');
  assert.equal(ShotSchema.safeParse(short).success, true);

  const stale: Shot = { ...shot, voice: makeVoice({ text: '旧的正文。', frames: shot.frames + 1 }) };
  assert.equal(voiceState(stale), 'stale');
  assert.equal(voiceState({ ...shot, placed: { ...shot.placed, caption: '改过的正文' }, voice: makeVoice({ text: caption }) }), 'stale');

  const extended: Shot = { ...ready, frames: Math.max(ready.frames, ready.voice!.frames) };
  assert.equal(voiceState(extended), 'ready');
});

test('部分配音与旧稿保存：过期仍可保存但不能播放', () => {
  const base = makeProject('混合配音', '第一幕正文。第二幕正文。');
  const shots: Shot[] = base.shots.map((s, i) => {
    if (i === 0) return { ...s, voice: makeVoice({ text: s.placed.caption, frames: Math.min(60, s.frames) }) };
    return s;
  });
  const project: Project = { ...base, shots };
  assert.equal(ProjectSchema.safeParse(project).success, true);
  assert.equal(voiceState(project.shots[0]), 'ready');
  assert.equal(voiceState(project.shots[1]), 'none');

  const staleProject: Project = {
    ...base,
    shots: base.shots.map((s, i) => (i === 0 ? { ...s, placed: { ...s.placed, caption: '改动后的正文' }, voice: makeVoice({ text: s.placed.caption }) } : s)),
  };
  const parsed = ProjectSchema.safeParse(staleProject);
  assert.equal(parsed.success, true);
  assert.equal(voiceState(staleProject.shots[0]), 'stale');
  const reread = ProjectSchema.parse(JSON.parse(JSON.stringify(staleProject)));
  assert.equal(voiceState(reread.shots[0]), 'stale');
});

test('生成资产后写入镜头并 JSON 持久化回读', () => {
  const project = makeProject('持久化', '第一幕讲纸张。第二幕讲数量。');
  const shot = project.shots[0];

  const imageAsset = ImageAssetSchema.parse({ id: IMAGE_ID, prompt: '纸张整齐堆叠的插画', model: 'image-01' });
  const voiceSeed = makeVoice({ text: shot.placed.caption, frames: 210 });
  const voiceAsset = VoiceAssetSchema.parse(voiceSeed);
  const withImageScene = { ...shot.placed, image: imageAsset };
  const generatedShot: Shot = {
    ...shot,
    placed: withImageScene,
    choices: shot.choices.map((c, i) => (i === shot.selected ? withImageScene : c)),
    frames: Math.max(shot.frames, voiceAsset.frames),
    voice: voiceAsset,
  };
  const generated: Project = { ...project, shots: [generatedShot, ...project.shots.slice(1)] };

  assert.equal(generatedShot.placed.image!.id, IMAGE_ID);
  assert.equal(generatedShot.voice!.id, VOICE_ID);
  assert.ok(generatedShot.frames >= voiceAsset.frames);
  assert.equal(voiceState(generatedShot), 'ready');
  assert.equal(voiceState(generated.shots[1]), 'none');

  const saved = JSON.stringify(generated);
  const raw = JSON.parse(saved) as Project;
  assert.equal(raw.shots[0].placed.image!.id, IMAGE_ID);
  assert.equal(raw.shots[0].voice!.text, shot.placed.caption);
  const reread = ProjectSchema.parse(raw);
  assert.deepEqual(reread, generated);
  assert.equal(reread.shots[0].placed.image!.model, 'image-01');
  assert.equal(reread.shots[0].voice!.voice, 'male-qn-qingse');
  assert.equal(reread.shots[0].voice!.speed, 1);
  assert.equal(voiceState(reread.shots[0]), 'ready');

  assert.equal(totalFrames(reread.shots), reread.shots.reduce((n, s) => n + s.frames, 0));
  assert.deepEqual(layout(reread.shots).at(-1)?.end, totalFrames(reread.shots));
  assert.equal(locate(reread.shots, 0).index, 0);
});
