import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FPS,
  SceneSchema,
  ShotSchema,
  ProjectSchema,
  makeProject,
  makeDemo,
  makeShot,
  layout,
  locate,
  totalFrames,
} from './index.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test('FPS 与 makeDemo 固定样例', () => {
  assert.equal(FPS, 30);
  const demo = makeDemo();
  assert.equal(demo.name, '五天要装多少纸？');
  assert.equal(demo.revision, 0);
  assert.equal(demo.shots.length, 3);
  assert.deepEqual(demo.shots.map((s) => s.frames), [129, 57, 78]);
  assert.deepEqual(demo.shots.map((s) => s.art), ['paper0', 'paper1', 'paper2']);
  assert.deepEqual(demo.shots.map((s) => s.placed.style), ['mint', 'paper', 'night']);
  assert.deepEqual(demo.shots.map((s) => s.placed.title), ['五天需要多少纸？', '200 张，够用吗？', '换成 250 张呢？']);
  assert.deepEqual(demo.shots.map((s) => s.placed.caption), ['每天印 45 张，五天需要 225 张。', '装满 200 张，还差 25 张。', '换成 250 张，还剩 25 张。']);
  for (const s of demo.shots) {
    assert.equal(s.choices.length, 2);
    assert.deepEqual(s.draft, { title: s.placed.title, caption: s.placed.caption });
    assert.equal(s.placed.accent, '');
    for (const c of s.choices) assert.equal(c.accent, '');
  }
  assert.equal(ProjectSchema.safeParse(demo).success, true);
});

test('单镜生成与默认双候选', () => {
  const project = makeProject('单镜测试', '你好，世界');
  assert.equal(project.shots.length, 1);
  const shot = project.shots[0];
  assert.equal(shot.draft.caption, '你好，世界');
  assert.equal(shot.choices.length, 2);
  assert.notEqual(shot.choices[0].style, shot.choices[1].style);
  assert.equal(shot.selected, 0);
  assert.deepEqual(shot.placed, shot.choices[0]);
  assert.equal(shot.art, 'type');
  assert.equal(shot.placed.title, '第一幕');
  assert.equal(shot.placed.accent, '');
  for (const c of shot.choices) assert.equal(c.accent, '');
  assert.ok(shot.frames >= 90 && shot.frames <= 240, '短稿应在 3-8 秒内');
  assert.equal(ProjectSchema.safeParse(project).success, true);
});

test('超过三个分段循环纸盒编号与样式', () => {
  const text = ['第一段', '第二段', '第三段', '第四段', '第五段'].join('\n');
  const project = makeProject('多镜', text);
  assert.equal(project.shots.length, 5);
  assert.deepEqual(project.shots.map((s) => s.art), ['type', 'type', 'type', 'type', 'type']);
  assert.deepEqual(project.shots.map((s) => s.placed.title), ['第一幕', '第二幕', '第三幕', '第四幕', '第五幕']);
  assert.deepEqual(project.shots.map((s) => s.placed.style), ['mint', 'paper', 'night', 'mint', 'paper']);
  assert.deepEqual(project.shots.map((s) => s.draft.caption), ['第一段', '第二段', '第三段', '第四段', '第五段']);
  assert.equal(ProjectSchema.safeParse(project).success, true);
});

test('长稿拆分不丢字符且每镜不超 64 字', () => {
  const longLine = '这是第一句很长的中文内容用于测试拆分。'.repeat(4) + '没有标点的一长串文字'.repeat(8) + '，最后还有逗号分隔的内容，继续写满它。' + 'a'.repeat(150);
  const text = '短行\n' + longLine + '\n\n结尾一行';
  const project = makeProject('长稿', text);
  const captions = project.shots.map((s) => s.draft.caption);
  for (const c of captions) {
    assert.ok(Array.from(c).length <= 64, `镜头过长: ${c.length}`);
    assert.ok(Array.from(c).length >= 1);
  }
  const joined = captions.join('');
  assert.equal(joined, ('短行' + longLine + '结尾一行').replace(/\s+/g, ''));
  const maxFrames = Math.max(...project.shots.map((s) => s.frames));
  assert.ok(maxFrames > 240, '长句应适当延长时长');
  assert.ok(project.shots.every((s) => s.frames >= 30 && s.frames <= 1800));
  assert.equal(ProjectSchema.safeParse(project).success, true);
});

test('ID 为 UUID 且镜头唯一', () => {
  const project = makeProject('编号', '一\n二\n三');
  assert.match(project.id, UUID_RE);
  const ids = project.shots.map((s) => s.id);
  for (const id of ids) assert.match(id, UUID_RE);
  assert.equal(new Set(ids).size, ids.length);
  assert.notEqual(makeProject('编号', '一').id, makeProject('编号', '一').id);
});

test('时间边界与 locate 夹紧', () => {
  const shots = [
    makeShot('第一镜内容', 0),
    makeShot('第二镜内容', 1),
    makeShot('第三镜内容', 2),
  ];
  const a = layout(shots);
  assert.equal(a[0].start, 0);
  assert.equal(a[1].start, shots[0].frames);
  assert.equal(a[2].end, totalFrames(shots));
  assert.equal(a[1].start, a[0].end);

  assert.deepEqual(locate(shots, -10), { index: 0, local: 0 });
  assert.deepEqual(locate(shots, 0), { index: 0, local: 0 });
  assert.deepEqual(locate(shots, shots[0].frames - 1), { index: 0, local: shots[0].frames - 1 });
  assert.deepEqual(locate(shots, shots[0].frames), { index: 1, local: 0 });
  const total = totalFrames(shots);
  assert.deepEqual(locate(shots, total - 1), { index: 2, local: shots[2].frames - 1 });
  assert.deepEqual(locate(shots, total), { index: 2, local: shots[2].frames - 1 });
  assert.deepEqual(locate(shots, total + 999), { index: 2, local: shots[2].frames - 1 });
});

test('超限与非法数据中文报错', () => {
  assert.throws(() => makeProject('名', ''), /文稿不能为空/);
  assert.throws(() => makeProject('名', '  \n \n '), /文稿不能为空/);
  assert.throws(() => makeProject('', '正文'), /项目名/);
  assert.throws(() => makeProject('x'.repeat(61), '正文'), /项目名/);
  const tooMany = Array.from({ length: 301 }, (_, i) => `第${i}段`).join('\n');
  assert.throws(() => makeProject('超限', tooMany), /最多生成 300 个镜头/);
  assert.throws(() => makeShot('超'.repeat(65), 0), /超过 64 字/);
  assert.throws(() => makeShot('   ', 0), /不能为空/);
  assert.throws(() => makeShot('正文', -1), /序号/);
  assert.throws(() => locate([], 0), /镜头列表不能为空/);
});

test('Zod 契约校验', () => {
  const demo = makeDemo();
  const shot = demo.shots[0];

  assert.equal(SceneSchema.safeParse({ title: '', caption: '正文', style: 'mint', accent: '' }).success, false);
  assert.equal(SceneSchema.safeParse({ title: '标', caption: '正'.repeat(65), style: 'mint', accent: '' }).success, false);
  assert.equal(SceneSchema.safeParse({ title: '标', caption: '正文', style: 'other', accent: '' }).success, false);
  assert.equal(SceneSchema.safeParse({ title: '标', caption: '正文', style: 'mint', accent: '#12345' }).success, false);
  assert.equal(SceneSchema.safeParse({ title: '标', caption: '正文', style: 'mint', accent: '#aBc123' }).success, true);
  assert.equal(SceneSchema.safeParse({ title: '标', caption: '正文', style: 'mint', accent: '' }).success, true);

  assert.equal(ShotSchema.safeParse({ ...shot, frames: 29 }).success, false);
  assert.equal(ShotSchema.safeParse({ ...shot, frames: 1801 }).success, false);
  assert.equal(ShotSchema.safeParse({ ...shot, frames: 30 }).success, true);
  assert.equal(ShotSchema.safeParse({ ...shot, frames: 1800 }).success, true);
  assert.equal(ShotSchema.safeParse({ ...shot, frames: 100.5 }).success, false);
  assert.equal(ShotSchema.safeParse({ ...shot, art: 'paper3' }).success, false);
  assert.equal(ShotSchema.safeParse({ ...shot, art: 'type' }).success, true);
  assert.equal(ShotSchema.safeParse({ ...shot, selected: 2 }).success, false);
  assert.equal(ShotSchema.safeParse({ ...shot, selected: 1 }).success, true);
  assert.equal(ShotSchema.safeParse({ ...shot, choices: [], selected: 0 }).success, false);
  assert.equal(ShotSchema.safeParse({ ...shot, choices: [shot.choices[0], shot.choices[1], shot.choices[0], shot.choices[1]] }).success, false);
  assert.equal(ShotSchema.safeParse({ ...shot, draft: { title: '', caption: '' } }).success, true);
  assert.equal(ShotSchema.safeParse({ ...shot, placed: { ...shot.placed, caption: '' } }).success, false);
  assert.equal(ShotSchema.safeParse({ ...shot, id: 'not-uuid' }).success, false);

  assert.equal(ProjectSchema.safeParse({ ...demo, name: '' }).success, false);
  assert.equal(ProjectSchema.safeParse({ ...demo, name: 'x'.repeat(61) }).success, false);
  assert.equal(ProjectSchema.safeParse({ ...demo, revision: -1 }).success, false);
  assert.equal(ProjectSchema.safeParse({ ...demo, revision: 1.5 }).success, false);
  assert.equal(ProjectSchema.safeParse({ ...demo, shots: [] }).success, false);
  const dup = demo.shots.map((s) => ({ ...s, id: demo.shots[0].id }));
  assert.equal(ProjectSchema.safeParse({ ...demo, shots: dup }).success, false);
  const many = Array.from({ length: 301 }, () => ({ ...shot, id: crypto.randomUUID() }));
  assert.equal(ProjectSchema.safeParse({ ...demo, shots: many }).success, false);
  assert.equal(ProjectSchema.safeParse({ ...demo, id: 'bad' }).success, false);
});

test('五句无换行各自分镜且默认文字画面', () => {
  const sentences = ['第一句。', '第二句！', '第三句？', '第四句；', '第五句。'];
  const project = makeProject('五句', sentences.join(''));
  assert.equal(project.shots.length, 5);
  assert.deepEqual(project.shots.map((s) => s.draft.caption), sentences);
  assert.deepEqual(project.shots.map((s) => s.placed.caption), sentences);
  assert.deepEqual(project.shots.map((s) => s.placed.title), ['第一幕', '第二幕', '第三幕', '第四幕', '第五幕']);
  assert.ok(project.shots.every((s) => s.art === 'type'));
  for (const s of project.shots) {
    assert.equal(s.placed.accent, '');
    assert.ok(s.choices.every((c) => c.accent === ''));
  }
  assert.equal(ProjectSchema.safeParse(project).success, true);
});

test('第十一幕标题与超长句按逗号或安全拆分', () => {
  const lines = Array.from({ length: 11 }, (_, i) => `第${i + 1}句。`).join('');
  const project = makeProject('十一镜', lines);
  assert.equal(project.shots.length, 11);
  assert.equal(project.shots[9].placed.title, '第十幕');
  assert.equal(project.shots[10].placed.title, '第11幕');
  assert.equal(project.shots[10].placed.caption, '第11句。');

  const clauses = '甲'.repeat(30) + '，' + '乙'.repeat(30) + '，' + '丙'.repeat(30) + '。';
  const split = makeProject('长句', clauses);
  const caps = split.shots.map((s) => s.placed.caption);
  assert.ok(caps.length >= 2);
  assert.ok(caps.every((c) => Array.from(c).length <= 64));
  assert.equal(caps.join(''), clauses);
  assert.ok(split.shots.every((s) => s.art === 'type'));

  const noPunct = '丙'.repeat(130);
  const hard = makeProject('无标点', noPunct);
  const hardCaps = hard.shots.map((s) => s.placed.caption);
  assert.ok(hardCaps.every((c) => Array.from(c).length <= 64));
  assert.equal(hardCaps.join(''), noPunct);
});

test('孤立代理对与 emoji 边界', () => {
  const loneHigh = 'a\uD83D';
  const loneLow = 'a\uDE00';
  assert.throws(() => makeProject('名' + loneHigh, '正文'), /非法字符/);
  assert.throws(() => makeProject('名', '正文' + loneLow), /非法字符/);
  assert.throws(() => makeShot('正文' + loneHigh, 0), /非法字符/);

  const emojiShot = makeShot('😀'.repeat(64), 0);
  assert.equal(Array.from(emojiShot.draft.caption).length, 64);
  assert.throws(() => makeShot('😀'.repeat(65), 0), /超过 64 字/);
  const emojiProject = makeProject('😀'.repeat(60), '😀'.repeat(64));
  assert.equal(emojiProject.shots.length, 1);
  assert.throws(() => makeProject('😀'.repeat(61), '正文'), /项目名/);

  const scene = { title: '标', caption: '正文', style: 'mint', accent: '' };
  assert.equal(SceneSchema.safeParse({ ...scene, title: loneHigh }).success, false);
  assert.equal(SceneSchema.safeParse({ ...scene, caption: loneLow }).success, false);
  assert.equal(SceneSchema.safeParse({ ...scene, title: '😀'.repeat(32) }).success, true);
  assert.equal(SceneSchema.safeParse({ ...scene, title: '😀'.repeat(33) }).success, false);
  assert.equal(SceneSchema.safeParse({ ...scene, caption: '😀'.repeat(65) }).success, false);
  assert.equal(ProjectSchema.safeParse({ ...makeDemo(), name: '名' + loneHigh }).success, false);
  const demo = makeDemo();
  assert.equal(ShotSchema.safeParse({ ...demo.shots[0], draft: { title: loneHigh, caption: '' } }).success, false);
});
