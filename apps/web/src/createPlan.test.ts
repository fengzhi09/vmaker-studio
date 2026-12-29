import assert from 'node:assert/strict';
import test from 'node:test';
import { makeShot, modeForRoute, PRODUCTION_MODES, type MusicProvider } from '@vmaker/shared';
import {
  autoAuthorizeBlocker,
  createCallLines,
  createPlanTotal,
  DRAFT_PAGE_SIZE,
  describePlanModels,
  draftPageSlice,
  parseModelStatus,
  parseTripoStatus,
  withEditedShot,
  type PlanChecklistInput,
} from './createPlan';

const baseStatus = { image: 'img-model', tts: 'voice-model', reason: '', video: 'video-model' };

function input(over: Partial<PlanChecklistInput> = {}): PlanChecklistInput {
  const mode = modeForRoute('mv');
  return {
    route: 'mv',
    modeTitle: mode.title,
    steps: mode.steps,
    sceneEngine: 'code',
    characterEngine: mode.characterEngine,
    plan: { images: 0, animations: 1, voices: 1, music: 1, prepImages: 1, prep3d: 1 },
    mvAudioMode: 'generate',
    mvMusicProvider: 'ace-step',
    status: baseStatus,
    ...over,
  };
}

test('describePlanModels 绑定加载或失败时阻止授权且不虚构缺失项', () => {
  const loading = describePlanModels(input({ status: undefined }));
  assert.equal(loading.loading, true);
  assert.equal(loading.failed, false);
  assert.equal(loading.missing.length, 0);
  assert.match(loading.note, /正在检查模型绑定/);
  assert.equal(autoAuthorizeBlocker({ authorized: true, checklist: loading }), '正在检查模型与配置，请稍候');

  const failed = describePlanModels(input({ status: null }));
  assert.equal(failed.loading, false);
  assert.equal(failed.failed, true);
  assert.equal(failed.missing.length, 0);
  assert.match(failed.note, /重试/);
  assert.equal(autoAuthorizeBlocker({ authorized: true, checklist: failed }), '配置检查失败，请重试检查');
});

test('describePlanModels 音乐配置检查与未配置状态区分', () => {
  const checking = describePlanModels(input({ musicChecking: true, musicUnconfigured: false }));
  assert.equal(checking.loading, true);
  assert.equal(checking.missing.length, 0);

  const failed = describePlanModels(input({ musicCheckFailed: true }));
  assert.equal(failed.failed, true);
  assert.match(failed.note, /未能读取音乐服务设置/);

  const missing = describePlanModels(input({ musicUnconfigured: true }));
  assert.equal(missing.failed, false);
  assert.ok(missing.missing.some((item) => item.includes('本机音乐服务尚未保存地址')));
  assert.equal(autoAuthorizeBlocker({ authorized: true, checklist: missing }), '请先补齐缺少的配置');

  const existing = describePlanModels(input({
    plan: { images: 0, animations: 1, voices: 0 },
    mvAudioMode: 'existing',
    mvTrackName: '环境测试.wav',
  }));
  assert.ok(existing.models.some((item) => item.includes('已有曲目《环境测试.wav》')));
  assert.ok(!existing.models.some((item) => item.includes('音乐模型')));
});

test('describePlanModels Tripo 使用真实 configured，角色未配置时按回退规则不判缺失', () => {
  const productMode = modeForRoute('product');
  const base = input({
    route: 'product',
    modeTitle: productMode.title,
    steps: productMode.steps,
    sceneEngine: 'tripo',
    characterEngine: productMode.characterEngine,
    plan: { images: 0, animations: 1, voices: 1, prepImages: 1, prep3d: 1 },
    mvMusicProvider: undefined,
  });
  const configured = describePlanModels({ ...base, tripoStatus: { configured: true } });
  assert.ok(configured.models.some((item) => item.includes('Tripo 图生 3D')));
  assert.equal(configured.missing.some((item) => item.includes('Tripo Key')), false);
  assert.equal(autoAuthorizeBlocker({ authorized: true, checklist: configured }), null);

  const unconfigured = describePlanModels({ ...base, tripoStatus: { configured: false } });
  assert.ok(unconfigured.missing.some((item) => item.includes('Tripo Key')));
  assert.equal(autoAuthorizeBlocker({ authorized: true, checklist: unconfigured }), '请先补齐缺少的配置');

  const tripoLoading = describePlanModels({ ...base, tripoStatus: undefined });
  assert.equal(tripoLoading.loading, true);
  assert.equal(tripoLoading.missing.length, 0);

  const tripoFailed = describePlanModels({ ...base, tripoStatus: null });
  assert.equal(tripoFailed.failed, true);
  assert.match(tripoFailed.note, /未能读取 Tripo 配置状态/);

  const characterFallback = describePlanModels({
    ...base,
    sceneEngine: 'code',
    characterEngine: 'tripo',
    tripoStatus: { configured: false },
  });
  assert.ok(characterFallback.models.some((item) => item.includes('3D 骨骼人物')));
  assert.equal(characterFallback.missing.some((item) => item.includes('Tripo Key')), false);
  assert.match(characterFallback.note, /回退规则/);

  const characterConfigured = describePlanModels({
    ...base,
    sceneEngine: 'code',
    characterEngine: 'tripo',
    tripoStatus: { configured: true },
  });
  assert.ok(characterConfigured.models.some((item) => item.includes('Tripo 角色模型')));
});

test('describePlanModels 流程、步骤与所有音乐 provider 枚举一致', () => {
  for (const mode of Object.values(PRODUCTION_MODES)) {
    const checklist = describePlanModels(input({
      route: mode.route,
      modeTitle: mode.title,
      steps: mode.steps,
      sceneEngine: mode.sceneEngine,
      characterEngine: mode.characterEngine,
    }));
    assert.equal(checklist.modeTitle, mode.title);
    assert.deepEqual(checklist.steps, [...mode.steps]);
  }
  const providers: MusicProvider[] = ['ace-step', 'mcode', 'official', 'minimax-compatible'];
  for (const provider of providers) {
    const checklist = describePlanModels(input({ mvMusicProvider: provider }));
    const line = checklist.models.find((item) => item.startsWith('音乐模型：'));
    assert.ok(line && line !== '音乐模型：' && line !== '音乐模型：未指定', 'provider ' + provider + ' 应有明确名称');
  }
  const unknown = describePlanModels(input({ mvMusicProvider: '' }));
  assert.ok(unknown.models.includes('音乐模型：未指定'));
});

test('describePlanModels 缺少绑定模型时列出具体缺失项', () => {
  const checklist = describePlanModels(input({ status: { image: '', tts: '', reason: '', video: '' } }));
  assert.ok(checklist.missing.some((item) => item.includes('未绑定图片模型')));
  assert.ok(checklist.missing.some((item) => item.includes('未绑定语音模型')));
  assert.equal(checklist.loading, false);
  assert.equal(checklist.failed, false);
});

test('autoAuthorizeBlocker 必须本次已授权且检查成功无缺失', () => {
  const ready = describePlanModels(input());
  assert.equal(autoAuthorizeBlocker({ authorized: false, checklist: ready }), '请先勾选明确授权');
  assert.equal(autoAuthorizeBlocker({ authorized: true, checklist: ready }), null);
  assert.equal(autoAuthorizeBlocker({ authorized: true, checklist: null }), '尚未生成调用清单');
});

test('parseModelStatus 与 parseTripoStatus 校验真实返回结构', () => {
  assert.deepEqual(parseTripoStatus({ configured: true, region: 'ov' }), { configured: true });
  assert.deepEqual(parseTripoStatus({ configured: false }), { configured: false });
  assert.equal(parseTripoStatus({}), null);
  assert.equal(parseTripoStatus(null), null);
  assert.equal(parseModelStatus(null), null);
  assert.equal(parseModelStatus({ image: ' a ', tts: 'b', video: 'c' })?.image, 'a');
});

test('withEditedShot 同步 draft、placed 与全部 choices 字幕并保留画面说明', () => {
  const shot = makeShot('原始旁白。', 0);
  const edited = withEditedShot(shot, { caption: '修改后的旁白。', direction: '推近门廊' });
  assert.equal(edited.draft.caption, '修改后的旁白。');
  assert.equal(edited.placed.caption, '修改后的旁白。');
  assert.equal(edited.direction, '推近门廊');
  assert.equal(edited.choices.length, shot.choices.length);
  for (const choice of edited.choices) assert.equal(choice.caption, '修改后的旁白。');
  assert.equal(edited.selected, shot.selected);

  const directionOnly = withEditedShot(edited, { direction: '缓慢拉远' });
  assert.equal(directionOnly.draft.caption, '修改后的旁白。');
  assert.equal(directionOnly.placed.caption, '修改后的旁白。');
  assert.ok(directionOnly.choices.every((choice) => choice.caption === '修改后的旁白。'));
  assert.equal(directionOnly.direction, '缓慢拉远');
});

test('draftPageSlice 按页返回渲染前缀与剩余数量', () => {
  const items = Array.from({ length: 12 }, (_, index) => index + 1);
  const first = draftPageSlice(items, DRAFT_PAGE_SIZE);
  assert.deepEqual(first.visible, [1, 2, 3, 4, 5]);
  assert.equal(first.remaining, 7);
  const next = draftPageSlice(items, DRAFT_PAGE_SIZE * 2);
  assert.deepEqual(next.visible, items.slice(0, 10));
  assert.equal(next.remaining, 2);
  const all = draftPageSlice(items, 99);
  assert.equal(all.visible.length, 12);
  assert.equal(all.remaining, 0);
  const invalid = draftPageSlice(items, 0);
  assert.equal(invalid.visible.length, DRAFT_PAGE_SIZE);
  assert.equal(invalid.remaining, 7);
});

test('调用明细保持固定顺序与合计', () => {
  const plan = { images: 1, animations: 2, voices: 2, music: 1, prepImages: 1, prep3d: 1 };
  assert.deepEqual(createCallLines(plan).map((line) => line.label), ['生歌', '图', '建模', '动画', '生图', '配音']);
  assert.equal(createPlanTotal(plan), 8);
});
