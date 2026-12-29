import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeProject, parseScriptProject, type ImageAsset, type Project } from '@vmaker/shared';
import { existingMusicTrackFrames, looksLikeMvProductionDraft, planScriptPaste, planScriptPasteFromShots, scriptSeriesLabel, storyboardKindFor, storyboardRequestFor } from './scriptPaste';
import { looksLikeMvProductionDraft as sharedLooksLikeMv } from '@vmaker/shared';

const image: ImageAsset = { id: 'a'.repeat(64), prompt: '船', model: 'local' };
const voice = { id: 'c'.repeat(64), text: '第二镜。', voice: 'narrator', speed: 1, frames: 60, model: 'local' };
const sound = {
  id: '00000000-0000-4000-8000-000000000001', kind: 'music' as const, name: '海浪', src: 'b'.repeat(64),
  sourceFrames: 300, model: 'local' as const, start: 0, offset: 0, frames: 120, gain: 0.5,
  fadeIn: 0, fadeOut: 0, loop: false, muted: false,
};

function baseProject(): Project {
  const base = parseScriptProject('沿海系列 S01E01', '第一镜。\n第二镜。', {
    name: '沿海系列', kind: 'drama', season: 1, episode: 1,
  });
  const old = base.shots[1]!;
  return {
    ...base,
    sounds: [sound],
    shots: base.shots.map((shot, i) => i === 1
      ? { ...shot, voice, choices: [{ ...shot.choices[0]!, image }, ...shot.choices.slice(1)], selected: 0, placed: { ...shot.choices[0]!, image } }
      : shot),
  };
}

test('追加预览和提交保留工程身份、原镜头与媒体，返回新增镜数、标题与定位', () => {
  const project = baseProject();
  const before = JSON.stringify(project);
  const plan = planScriptPaste(project, '新一镜。新二镜。', 'append');
  assert.equal(JSON.stringify(project), before, '预览不改动原工程');
  assert.equal(plan.project.id, project.id);
  assert.equal(plan.project.name, project.name);
  assert.deepEqual(plan.project.series, project.series);
  assert.equal(plan.project.shots.length, 4);
  assert.deepEqual(plan.project.shots.slice(0, 2).map((s) => s.id), project.shots.map((s) => s.id));
  assert.equal(plan.project.shots[1]!.placed.image?.id, image.id, '原媒体保留');
  assert.deepEqual(plan.titles.map((t) => t.title), ['第一幕', '第二幕']);
  assert.equal(plan.addedCount, 2);
  assert.equal(plan.firstIndex, 2);
  assert.equal(plan.addedIds.length, 2);
  assert.deepEqual(plan.project.sounds, project.sounds);
  assert.equal(new Set(plan.project.shots.map((s) => s.id)).size, 4);
});

test('替换全稿保留同题同文镜头的媒体，替换其他镜头，并保留工程 id/系列/名称/音频', () => {
  const project = baseProject();
  const plan = planScriptPaste(project, '第一镜。\n第三镜。', 'replace');
  assert.equal(plan.project.id, project.id);
  assert.equal(plan.project.series?.name, '沿海系列');
  assert.equal(plan.project.shots.length, 2);
  assert.equal(plan.project.shots[0]!.id, project.shots[0]!.id, '同题同文镜头复用');
  assert.equal(plan.project.shots[1]!.draft.caption, '第三镜。');
  assert.equal(plan.keptCount, 1);
  assert.equal(plan.removedCount, 1);
  assert.equal(plan.addedCount, 1);
  assert.deepEqual(plan.project.sounds, project.sounds);
});

test('替换全稿保留完全相同镜头绑定的图片与配音', () => {
  const project = baseProject();
  const plan = planScriptPaste(project, '第一镜。\n第二镜。\n第三镜。', 'replace');
  const kept = plan.project.shots[1]!;
  assert.equal(kept.id, project.shots[1]!.id);
  assert.equal(kept.placed.image?.id, image.id);
  assert.equal(kept.voice?.id, voice.id);
  assert.equal(plan.keptCount, 2);
  assert.equal(plan.removedCount, 0);
  assert.equal(plan.addedCount, 1);
});

test('空文稿、超限追加与超限文稿给出明确中文报错', () => {
  const project = baseProject();
  assert.throws(() => planScriptPaste(project, '   \n  '), /请先粘贴文稿/);
  const many = Array.from({ length: 301 }, (_, i) => '第' + (i + 1) + '句。').join('\n');
  assert.throws(() => planScriptPaste(project, many), /最多生成 300 个镜头/);
  const wide = Array.from({ length: 300 }, (_, i) => '镜头' + i + '。').join('\n');
  const full = makeProject('满稿', wide);
  assert.throws(() => planScriptPaste(full, '再加一镜。', 'append'), /超过上限 300 个/);
});

test('短剧格式解析保留角色并连同系列信息写入新镜头', () => {
  const project = baseProject();
  const plan = planScriptPaste(project, '场景1：码头\n阿海：船影靠岸了。', 'append');
  assert.equal(plan.addedCount, 1);
  assert.equal(plan.project.shots[2]!.speaker, '阿海');
  assert.equal(plan.titles[0]!.caption, '船影靠岸了。');
  assert.equal(scriptSeriesLabel(project.series), '沿海系列 · S01E01');
  assert.equal(scriptSeriesLabel(undefined), '单条视频');
});

test('系列标签按类型格式化并保留归属名，MV 与广告不显示为 S01E01', () => {
  assert.equal(scriptSeriesLabel({ name: '海岸试片', kind: 'mv', season: 1, episode: 1 }), '海岸试片 · MV 01');
  assert.equal(scriptSeriesLabel({ name: '台灯短片', kind: 'product', season: 2, episode: 3 }), '台灯短片 · 广告 03');
  assert.equal(scriptSeriesLabel({ name: '沿海系列', kind: 'drama', season: 1, episode: 2 }), '沿海系列 · S01E02');
  assert.equal(scriptSeriesLabel({ name: '旧工程', season: 1, episode: 1 }), '旧工程 · S01E01');
});


test('AI/MV 分镜结果可直接应用，不二次拆句，追加与替换复用现有计划', () => {
  const project = baseProject();
  const planned = parseScriptProject('临时', '新一镜。', project.series).shots[0]!;
  const custom = {
    ...planned,
    id: crypto.randomUUID(),
    frames: 75,
    direction: '镜头缓推，海面起雾。',
    draft: { title: '码头清晨', caption: '一句很长很长、带逗号和句号的歌词，但绝不再拆开。' },
  };
  const appended = planScriptPasteFromShots(project, [custom], 'append');
  assert.equal(appended.addedCount, 1);
  assert.equal(appended.project.shots.length, 3);
  assert.equal(appended.project.shots[2]!.draft.caption, custom.draft.caption);
  assert.equal(appended.project.shots[2]!.frames, 75);
  assert.equal(appended.project.shots[2]!.direction, custom.direction);
  assert.deepEqual(appended.project.sounds, project.sounds);

  const replaced = planScriptPasteFromShots(project, [custom], 'replace');
  assert.equal(replaced.project.shots.length, 1);
  assert.equal(replaced.addedCount, 1);
  assert.equal(replaced.keptCount, 0);
  assert.equal(replaced.project.shots[0]!.id, custom.id, '内容不同的新镜头不复用旧媒体');
  assert.equal(replaced.project.series?.name, '沿海系列');
});

test('替换全稿只在标题、字幕、时长、方向与说话人均一致时复用旧镜头', () => {
  const project = baseProject();
  const old = project.shots[0]!;
  const base = { ...old, id: crypto.randomUUID() };
  const same = planScriptPasteFromShots(project, [base], 'replace');
  assert.equal(same.keptCount, 1);
  assert.equal(same.project.shots[0]!.id, old.id);

  const longer = planScriptPasteFromShots(project, [{ ...base, frames: old.frames + 30 }], 'replace');
  assert.equal(longer.keptCount, 0);
  assert.equal(longer.project.shots[0]!.id, base.id, '同标题但时长变化不得复用旧 shot');

  const redirected = planScriptPasteFromShots(project, [{ ...base, direction: '改为远景拉远。' }], 'replace');
  assert.equal(redirected.keptCount, 0);
  assert.equal(redirected.project.shots[0]!.id, base.id, '同标题但分镜方向变化不得复用旧 shot');

  const otherSpeaker = planScriptPasteFromShots(project, [{ ...base, speaker: '阿海' }], 'replace');
  assert.equal(otherSpeaker.keptCount, 0);
});

test('直接应用分镜结果同样执行空结果与 300 镜上限检查', () => {
  const project = baseProject();
  assert.throws(() => planScriptPasteFromShots(project, [], 'append'), /还没有可应用的分镜结果/);
  const wide = Array.from({ length: 300 }, (_, i) => '镜头' + i + '。').join('\n');
  const full = makeProject('满稿', wide);
  const one = full.shots[0]!;
  assert.throws(() => planScriptPasteFromShots(full, [{ ...one, id: crypto.randomUUID() }], 'append'), /超过上限 300 个/);
  const over = Array.from({ length: 301 }, () => ({ ...one, id: crypto.randomUUID() }));
  assert.throws(() => planScriptPasteFromShots(project, over, 'replace'), /最多生成 300 个镜头/);
});

test('粘贴请求按系列类型选择场景，未分类走 general，且仅替换全稿带入已有音乐轨时长', () => {
  assert.equal(storyboardKindFor({ name: 'MV', kind: 'mv', season: 1, episode: 1 }), 'mv');
  assert.equal(storyboardKindFor({ name: '广告', kind: 'product', season: 1, episode: 1 }), 'product');
  assert.equal(storyboardKindFor({ name: '短剧', kind: 'drama', season: 1, episode: 1 }), 'drama');
  assert.equal(storyboardKindFor({ name: '旧工程', season: 1, episode: 1 }), 'general');
  assert.equal(storyboardKindFor(undefined), 'general');

  const project = baseProject();
  const replace = storyboardRequestFor(project, '原稿', 'replace');
  assert.equal(replace.kind, 'drama');
  assert.equal(replace.raw, '原稿');
  assert.equal(replace.trackFrames, 120, '音乐轨从 0 起可播放 120 帧');
  const append = storyboardRequestFor(project, '原稿', 'append');
  assert.equal(append.kind, 'drama');
  assert.equal('trackFrames' in append, false, '追加不改时间线，不带轨长');
});


test('scriptPaste 兼容导出共享的 MV 制作稿识别函数', () => {
  assert.equal(looksLikeMvProductionDraft, sharedLooksLikeMv);
  assert.equal(looksLikeMvProductionDraft('**歌词**\n一句歌词\n**场景**：海边'), true);
});

test('旧工程明确 MV 制作稿按 MV 处理，普通标题/场景头与短剧广告不混用 MV', () => {
  const mvRaw = '## 第一段\n**景**：海边旧码头\n**词**：海浪拍打旧码头\n**曲**：舒缓民谣';
  const plainHeading = '## 码头清晨\n阿海：船影靠岸了。\n海风吹过。';
  const old = makeProject('旧工程', '旧镜头。');
  assert.equal(storyboardKindFor(undefined, mvRaw), 'mv');
  assert.equal(storyboardKindFor({ name: '旧工程', season: 1, episode: 1 }, mvRaw), 'mv');
  assert.equal(storyboardKindFor(undefined, plainHeading), 'general', '仅 ## 标题不判定为 MV');
  assert.equal(storyboardKindFor(undefined, '场景1：码头\n阿海：船影靠岸了。'), 'general', '场景头短剧稿不判定为 MV');
  assert.equal(storyboardKindFor({ name: '短剧', kind: 'drama', season: 1, episode: 1 }, mvRaw), 'drama', '短剧不混用 MV');
  assert.equal(storyboardKindFor({ name: '广告', kind: 'product', season: 1, episode: 1 }, mvRaw), 'product', '广告不混用 MV');
  assert.equal(storyboardRequestFor(old, mvRaw, 'append').kind, 'mv', '未分类老工程明确制作稿可按 MV 处理');
  assert.equal(storyboardRequestFor(old, plainHeading, 'append').kind, 'general', '普通标题稿仍走通用手动');

  const drama = baseProject();
  const manual = planScriptPaste(drama, plainHeading, 'append');
  assert.ok(manual.addedCount >= 2, '普通带标题短剧稿可手动粘贴');
  assert.ok(manual.project.shots.some((s) => s.speaker === '阿海'), '普通短剧角色保留');
});

test('普通手动替换同标题正文复用已编辑镜头媒体，显式规划仍严格比对时长方向角色', () => {
  const project = baseProject();
  const old = project.shots[0]!;
  const edited = {
    ...old,
    frames: old.frames + 90,
    direction: '手工改过的运镜。',
    placed: { ...old.placed, image },
    choices: [{ ...old.choices[0]!, image }, ...old.choices.slice(1)],
  };
  const editedProject = { ...project, shots: [edited, ...project.shots.slice(1)] };
  const raw = '第一镜。\n第三镜。';
  const manual = planScriptPaste(editedProject, raw, 'replace');
  assert.equal(manual.keptCount, 1, '手动替换按标题正文复用');
  assert.equal(manual.project.shots[0]!.id, edited.id);
  assert.equal(manual.project.shots[0]!.frames, edited.frames, '保留已编辑镜头时长');
  assert.equal(manual.project.shots[0]!.direction, edited.direction);
  assert.equal(manual.project.shots[0]!.placed.image?.id, image.id, '保留已编辑媒体');

  const plannedShot = parseScriptProject('临时', raw, project.series).shots[0]!;
  const planned = planScriptPasteFromShots(editedProject, [plannedShot], 'replace');
  assert.equal(planned.keptCount, 0, '显式规划时长不同不得复用旧镜头');
  assert.notEqual(planned.project.shots[0]!.id, edited.id);
  assert.equal(planned.project.shots[0]!.frames, plannedShot.frames);
});

test('已有音乐轨时长检查静音、音量、起始位置、offset 与循环', () => {
  const project = baseProject();
  const clip = project.sounds![0]!;
  assert.equal(existingMusicTrackFrames({ ...project, sounds: [{ ...clip, muted: true }] }), undefined);
  assert.equal(existingMusicTrackFrames({ ...project, sounds: [{ ...clip, gain: 0 }] }), undefined);
  assert.equal(existingMusicTrackFrames({ ...project, sounds: [{ ...clip, kind: 'effect' }] }), undefined);
  assert.equal(existingMusicTrackFrames({ ...project, sounds: undefined }), undefined);

  const shifted = existingMusicTrackFrames({ ...project, sounds: [{ ...clip, start: 90, frames: 120, offset: 100, loop: false }] });
  assert.equal(shifted, 90 + 120, '起始偏移计入时间线终点，非循环可用帧不超过源剩余');
  const clamped = existingMusicTrackFrames({ ...project, sounds: [{ ...clip, sourceFrames: 100, offset: 60, frames: 120, loop: true }] });
  assert.equal(clamped, 120, '循环片段按时间线布置帧数计算');
  const nonLoopTight = existingMusicTrackFrames({ ...project, sounds: [{ ...clip, sourceFrames: 100, offset: 60, frames: 40, loop: false }] });
  assert.equal(nonLoopTight, 40);
});
