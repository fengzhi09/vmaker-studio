import assert from 'node:assert/strict';
import test from 'node:test';
import { makeProject, ModelSpecSchema, type LibraryAsset, type ModelAsset, type Project } from '@vmaker/shared';
import {
  findRepackCandidates,
  initialStageFormState,
  modeIdForSeriesKind,
  repackBuildPayload,
  replaceProjectAssetReferences,
  restoreStageFromProject,
  targetModelName,
  type RepackableAsset,
} from './autoRepack';

const digest = (ch: string) => ch.repeat(64);
const scope = '广告项目';
const imageId = digest('a');

const sceneAsset: Extract<LibraryAsset, { kind: 'scene' }> = {
  id: crypto.randomUUID(), kind: 'scene', name: '雨夜车站', description: '霓虹灯与湿润站台',
  color: '#65dbc2', model: 'city', series: scope, detail: 'ultra',
  image: { id: imageId, model: 'img-model', brief: '霓虹灯与湿润站台' }, modelSrc: digest('b'),
};
const propAsset: Extract<LibraryAsset, { kind: 'character' }> = {
  id: crypto.randomUUID(), kind: 'character', name: '雨伞', description: '透明长柄雨伞',
  color: '#9c8b76', model: 'young', series: scope, detail: 'low', assetRole: 'prop', heightM: 0.9,
  portrait: { id: digest('c'), model: 'img-model', brief: '透明长柄雨伞' }, modelSrc: digest('d'),
};
const personAsset: Extract<LibraryAsset, { kind: 'character' }> = {
  id: crypto.randomUUID(), kind: 'character', name: '小满', description: '二十岁女生，红色雨衣',
  color: '#ffb84a', model: 'young', series: scope, detail: 'high', assetRole: 'person',
  portrait: { id: digest('e'), model: 'img-model', brief: '二十岁女生，红色雨衣' }, modelSrc: digest('f'),
};

function boundProject(seriesKind?: 'product' | 'mv' | 'drama'): Project {
  const base = makeProject('统一 3D 复用', '第一句旁白。第二句旁白。');
  return {
    ...base,
    ...(seriesKind ? { series: { name: scope, kind: seriesKind, season: 1, episode: 1 } } : {}),
    shots: base.shots.map((shot, i) => ({
      ...shot,
      frames: i === 0 ? 300 : 300,
      cinema: {
        sceneAsset, sceneReference: imageId,
        characterAsset: personAsset,
        characterAssets: [personAsset, propAsset],
        reference: personAsset.portrait!.id,
      },
    })),
  };
}

test('恢复统一 3D 表单：带 detail 的已绑定场景/道具预填、精细度与 targetSeconds，旧工程保持默认', () => {
  assert.equal(modeIdForSeriesKind('product'), 'product-3d-cad');
  assert.equal(modeIdForSeriesKind('mv'), 'mv-3d-auto');
  assert.equal(modeIdForSeriesKind('drama'), 'story-3d-stage');

  const state = initialStageFormState(boundProject('product'));
  assert.equal(state.stageEnabled, true);
  assert.equal(state.modeId, 'product-3d-cad', '广告必须保留产品模式，避免旁白被 MV 规则跳过');
  assert.equal(state.sceneDetail, 'ultra');
  assert.equal(state.modelDetail, 'low');
  assert.equal(state.targetSeconds, '20');
  assert.equal(state.stageBrief, '场景 雨夜车站：霓虹灯与湿润站台\n人物 小满：二十岁女生，红色雨衣\n道具 雨伞 0.9：透明长柄雨伞');

  const mv = initialStageFormState(boundProject('mv'));
  assert.equal(mv.modeId, 'mv-3d-auto');
  const drama = initialStageFormState(boundProject('drama'));
  assert.equal(drama.modeId, 'story-3d-stage');

  const fresh = makeProject('新工程', '新旁白。');
  const off = initialStageFormState(fresh);
  assert.equal(off.stageEnabled, false);
  assert.equal(off.stageBrief, '');
  assert.equal(off.sceneDetail, 'high');
  assert.equal(off.modelDetail, 'high');
  assert.equal(restoreStageFromProject(fresh), null);

  const explicit = initialStageFormState(fresh, {
    modeId: 'story-3d-stage', scriptText: '', stageBrief: '场景 客厅：暖色木质客厅',
    sceneDetail: 'low', modelDetail: 'medium', targetSeconds: 12,
  });
  assert.equal(explicit.stageEnabled, true);
  assert.equal(explicit.modeId, 'story-3d-stage');
  assert.equal(explicit.sceneDetail, 'low');
  assert.equal(explicit.modelDetail, 'medium');
  assert.equal(explicit.targetSeconds, '12');
  assert.equal(explicit.singlePortrait, false, '默认关闭单张定妆图本机拟合');
  assert.equal(state.singlePortrait, false);
  const fitted = initialStageFormState(fresh, {
    modeId: 'story-3d-stage', scriptText: '', stageBrief: '场景 客厅：暖色木质客厅', singlePortrait: true,
  });
  assert.equal(fitted.singlePortrait, true, '显式传入时保留单张定妆图本机拟合开关');
  const explicitFalse = initialStageFormState(fresh, {
    modeId: 'story-3d-stage', scriptText: '', stageBrief: '场景 客厅：暖色木质客厅', singlePortrait: false,
  });
  assert.equal(explicitFalse.singlePortrait, false, '显式 false 保留 126 格多视角选择');
});

test('重打包候选：仅当前范围、同名（含编号候选）且含 parts；载荷复用原图片/spec/精细度', () => {
  const spec = ModelSpecSchema.parse({
    parts: [
      { name: '站台地面', shape: 'box', color: '#334455', position: [0, -0.1, 0], size: [8, 0.2, 6], rotation: [0, 0, 0] },
      { name: '霓虹灯牌', shape: 'box', color: '#65dbc2', position: [0, 2, -2], size: [3, 0.6, 0.2], rotation: [0, 0, 0] },
    ],
  });
  const baseOnly = ModelSpecSchema.parse({ parts: [], base: { src: digest('1') } });
  const makeModel = (name: string, series: string, modelSpec = spec): ModelAsset => ({
    id: crypto.randomUUID(), name, series, spec: modelSpec,
  });
  const exact = makeModel(targetModelName(sceneAsset as RepackableAsset), scope);
  const numbered = makeModel(`${targetModelName(sceneAsset as RepackableAsset)} (2)`, scope);
  const models = [
    exact,
    numbered,
    makeModel(targetModelName(sceneAsset as RepackableAsset), '别的项目'),
    makeModel(`${targetModelName(sceneAsset as RepackableAsset)} (3)`, scope, baseOnly),
    makeModel('另一个场景 · 3D场景', scope),
  ];
  const candidates = findRepackCandidates(models, sceneAsset, scope);
  assert.deepEqual(candidates.map((m) => m.id), [exact.id, numbered.id]);

  const propCandidates = findRepackCandidates(
    [makeModel(targetModelName(propAsset as RepackableAsset), scope)],
    propAsset as RepackableAsset, scope,
  );
  assert.equal(propCandidates.length, 1);
  assert.equal(targetModelName(propAsset as RepackableAsset), '雨伞 · 3D道具');

  const payload = repackBuildPayload(sceneAsset, exact);
  assert.deepEqual(payload, {
    name: '雨夜车站', spec, sheetId: imageId, color: '#65dbc2', detail: 'ultra',
  });
  assert.equal(payload.spec.parts.length, 2, '完整保留已有 spec 的 parts');
});

test('重打包只更新当前工程快照引用，保留参考图与元数据', () => {
  const project = boundProject('product');
  const other: Project = {
    ...project,
    id: crypto.randomUUID(),
    shots: project.shots.map((shot) => ({ ...shot, cinema: { ...shot.cinema, sceneAsset, characterAsset: propAsset } })),
  };
  const updatedProp = { ...propAsset, modelSrc: digest('9') };
  const patched = replaceProjectAssetReferences(project, propAsset.id, updatedProp);
  assert.equal(patched.changed, true);
  assert.ok(patched.project.shots.every((shot) => shot.cinema?.characterAssets?.[1]?.modelSrc === digest('9')));
  assert.ok(patched.project.shots.every((shot) => shot.cinema?.characterAsset?.id === personAsset.id));
  assert.ok(patched.project.shots.every((shot) => shot.cinema?.reference === personAsset.portrait!.id));
  const savedProp = patched.project.shots[0]!.cinema!.characterAssets![1]!;
  assert.equal(savedProp.detail, 'low');
  assert.equal(savedProp.assetRole, 'prop');
  assert.equal(savedProp.heightM, 0.9);
  assert.deepEqual(savedProp.portrait, propAsset.portrait);
  assert.deepEqual(other.shots[0]!.cinema!.characterAsset, propAsset, '其他工程/老片不受影响');

  const updatedScene = { ...sceneAsset, modelSrc: digest('8') };
  const patchedScene = replaceProjectAssetReferences(project, sceneAsset.id, updatedScene);
  assert.ok(patchedScene.project.shots.every((shot) =>
    shot.cinema?.sceneAsset?.modelSrc === digest('8')
    && shot.cinema.sceneReference === imageId
    && shot.cinema.sceneAsset.image?.id === imageId
    && shot.cinema.sceneAsset.detail === 'ultra'));
});
