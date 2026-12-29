import assert from 'node:assert/strict';
import test from 'node:test';
import { makeProject, type Project, type Shot } from '@vmaker/shared';
import {
  applyUnifiedStageShots,
  shouldHideUnsyncedMvCaptions,
  type StageWorkflowOptions,
} from './stageBrief';

const STAGE_BRIEF = '场景 雨夜车站：霓虹灯与湿润站台';

function projectWithCaptions(captions: Array<{ caption: string; hidden?: boolean }>): Project {
  const base = makeProject('MV 字幕验收', '第一句歌词。第二句歌词。');
  const template = base.shots[0]!;
  const shots: Shot[] = captions.map((item, i) => ({
    ...template,
    id: crypto.randomUUID(),
    placed: { ...template.placed, title: '大标题', caption: item.caption },
    draft: { ...template.draft, title: '大标题', caption: item.caption },
    choices: [{ ...template.placed, title: '大标题', caption: item.caption }],
    selected: 0,
    ...(item.hidden === undefined ? {} : { text: { caption: { hidden: item.hidden } } }),
    frames: 60 + i,
  }));
  return { ...base, shots };
}

function mvWorkflow(overrides: Partial<StageWorkflowOptions> = {}): StageWorkflowOptions {
  return {
    modeId: 'mv-3d-auto',
    scriptText: '',
    stageBrief: STAGE_BRIEF,
    autoExport: true,
    autoMusic: { provider: 'ace-step', prompt: '暖光民谣', lyrics: '第一句歌词\n第二句歌词' },
    ...overrides,
  };
}

test('shouldHideUnsyncedMvCaptions：仅快捷统一3D自动导出+按歌词生歌的 MV 生效', () => {
  assert.equal(shouldHideUnsyncedMvCaptions(mvWorkflow()), true);
  assert.equal(shouldHideUnsyncedMvCaptions(mvWorkflow({ autoExport: false })), false, '非自动导出模式不变');
  assert.equal(shouldHideUnsyncedMvCaptions(mvWorkflow({ autoExport: undefined })), false, '未开启自动导出不变');
  assert.equal(shouldHideUnsyncedMvCaptions(mvWorkflow({
    autoMusic: { provider: 'ace-step', prompt: '纯音乐', lyrics: '' },
  })), false, '纯音乐未按歌词生歌不触发');
  assert.equal(shouldHideUnsyncedMvCaptions(mvWorkflow({ modeId: 'story-3d-stage' })), false, '短剧不触发');
  assert.equal(shouldHideUnsyncedMvCaptions(mvWorkflow({ modeId: 'product-3d-cad' })), false, '产品广告不触发');
  assert.equal(shouldHideUnsyncedMvCaptions(undefined), false);
});

test('按歌词生歌 MV 自动导出：章节名、歌词与间奏说明默认隐藏，原文保留可编辑可恢复', () => {
  const project = projectWithCaptions([
    { caption: '第一段' },
    { caption: '雨夜霓虹照亮街角' },
    { caption: '（间奏：灯光渐暗）' },
  ]);
  const staged = applyUnifiedStageShots(project, mvWorkflow());
  for (let i = 0; i < staged.shots.length; i += 1) {
    const shot = staged.shots[i]!;
    assert.equal(shot.text?.caption?.hidden, true, '未明确设置的字幕默认隐藏：' + shot.placed.caption);
    assert.equal(shot.text?.caption?.size, 32);
    assert.equal(shot.placed.caption, project.shots[i]!.placed.caption, '原文保留在 placed 供编辑恢复');
    assert.equal(shot.draft.caption, project.shots[i]!.draft.caption, '草稿原文保留');
    assert.equal(shot.text?.title?.hidden, true);
  }
});

test('用户已明确可见/隐藏设定不被默认隐藏覆盖', () => {
  const project = projectWithCaptions([
    { caption: '第一句歌词', hidden: false },
    { caption: '第二句歌词', hidden: true },
    { caption: '第三句歌词' },
  ]);
  const staged = applyUnifiedStageShots(project, mvWorkflow());
  assert.equal(staged.shots[0]!.text?.caption?.hidden, false, '明确可见必须保留');
  assert.equal(staged.shots[1]!.text?.caption?.hidden, true, '明确隐藏必须保留');
  assert.equal(staged.shots[2]!.text?.caption?.hidden, true, '未设置仍默认隐藏');
});

test('非自动导出 MV、短剧/广告与历史工程保持原有字幕可见性', () => {
  const mvProject = projectWithCaptions([
    { caption: '第一段' },
    { caption: '雨夜霓虹照亮街角' },
    { caption: '（空镜：雨夜站台灯光）' },
  ]);
  const nonAuto = applyUnifiedStageShots(mvProject, mvWorkflow({ autoExport: false }));
  assert.equal(nonAuto.shots[0]!.text?.caption?.hidden, undefined, '非自动导出 MV 章节名不隐藏');
  assert.equal(nonAuto.shots[1]!.text?.caption?.hidden, undefined, '非自动导出 MV 歌词不隐藏');
  assert.equal(nonAuto.shots[2]!.text?.caption?.hidden, true, '既有空镜说明规则保持');

  const adProject = projectWithCaptions([
    { caption: '第一段' },
    { caption: '台灯六十分钟续航' },
  ]);
  const ad = applyUnifiedStageShots(adProject, mvWorkflow({ modeId: 'product-3d-cad' }));
  assert.equal(ad.shots[0]!.text?.caption?.hidden, undefined, '产品广告不套用 MV 隐藏');
  assert.equal(ad.shots[1]!.text?.caption?.hidden, undefined);

  const story = applyUnifiedStageShots(adProject, {
    modeId: 'story-3d-stage', scriptText: '', stageBrief: STAGE_BRIEF, autoExport: true,
  });
  assert.equal(story.shots[0]!.text?.caption?.hidden, true, '短剧无对白镜头维持既有隐藏规则');
  assert.equal(story.shots[1]!.text?.caption?.hidden, true);
});
