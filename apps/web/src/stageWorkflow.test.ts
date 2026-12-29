import assert from 'node:assert/strict';
import test from 'node:test';
import { makeProject, ProjectSchema, type LibraryAsset, type Project } from '@vmaker/shared';
import { runAutoWorkflowPrep } from './autoPrep';
import { planAutomatic } from './automatic';
import { alignProjectDuration, applyUnifiedStageShots, isMusicVideoWorkflow, parseStageBrief, type StageWorkflowOptions } from './stageBrief';

function digest(ch: string): string {
  return ch.repeat(64);
}

test('isMusicVideoWorkflow：仅 mv-3d-auto 按歌剪辑，短剧/广告附带纯配乐不误判为音乐 MV', () => {
  assert.equal(isMusicVideoWorkflow({ modeId: 'mv-3d-auto' }), true);
  assert.equal(isMusicVideoWorkflow({ modeId: 'story-3d-stage' }), false);
  assert.equal(isMusicVideoWorkflow({ modeId: 'product-3d-cad' }), false);
  assert.equal(isMusicVideoWorkflow(undefined), false);
});

test('parseStageBrief：支持全半角冒号、道具高度，并校验场景数量与演员道具上限', () => {
  const items = parseStageBrief([
    '场景 雨夜车站：霓虹灯牌与湿润站台，无人物',
    '人物 小满：二十岁女生，红色雨衣',
    '道具 雨伞 0.9：透明长柄雨伞',
    '道具 行李箱：银色登机箱',
  ].join('\n'));
  assert.deepEqual(items.map((i) => [i.role, i.name]), [['scene', '雨夜车站'], ['person', '小满'], ['prop', '雨伞'], ['prop', '行李箱']]);
  assert.equal(items[2]!.heightM, 0.9);
  assert.equal(items[3]!.heightM, undefined);
  assert.deepEqual(parseStageBrief('场景 客厅:暖色木质客厅').map((i) => i.name), ['客厅']);
  assert.throws(() => parseStageBrief('人物 小满：女生'), /1 个场景/);
  assert.throws(() => parseStageBrief('场景 A：x\n场景 B：y'), /只支持 1 个场景/);
  assert.throws(() => parseStageBrief(['场景 舞台：x', ...Array.from({ length: 7 }, (_, i) => `人物 演员${i}：描述`)].join('\n')), /至多 6 个/);
  assert.throws(() => parseStageBrief('场景 舞台：x\n道具 雨伞 9：描述'), /0\.05-5 米/);
  assert.throws(() => parseStageBrief('场景 舞台：x\n人物 小满：'), /描述不能为空/);
  assert.throws(() => parseStageBrief('场景 舞台：x\n场景 舞台：重复'), /重复/);
});

type CallResult = Record<string, unknown>;
function stageMock(seed: LibraryAsset[] = []) {
  const state = {
    assets: [...seed], revision: 0, log: [] as string[], calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
    failModelFor: '', failDesign: '' as '' | 'error' | 'abort' | 'bad_request', failAtlasBuild: false, failSingleBuild: false,
    models: [] as Array<{ revision: number; asset: Record<string, unknown> }>, modelRevision: 0,
    writeActive: 0, maxWriteActive: 0,
  };
  let imageSeq = 0;
  const write = async <T>(task: () => T | Promise<T>): Promise<T> => {
    state.writeActive += 1;
    state.maxWriteActive = Math.max(state.maxWriteActive, state.writeActive);
    try {
      return await task();
    } finally {
      state.writeActive -= 1;
    }
  };
  const call = (async (method: string, params: Record<string, unknown>) => {
    state.log.push(method);
    state.calls.push({ method, params });
    if (method === 'library.list.all') return { revision: state.revision, assets: state.assets };
    if (method === 'library.save.one') {
      return write(() => {
        if (params.revision !== state.revision) throw new Error('CONFLICT: 素材库已在其他窗口更新。');
        const asset = params.asset as LibraryAsset;
        const idx = state.assets.findIndex((a) => a.id === asset.id);
        if (state.assets.some((a) => a.id !== asset.id && a.kind === asset.kind && a.name === asset.name && (a.series ?? '') === (asset.series ?? ''))) {
          throw new Error('DUPLICATE: 该系列分类已有同名素材，请换个名称。');
        }
        if (idx >= 0) state.assets[idx] = asset;
        else state.assets.push(asset);
        state.revision += 1;
        return { revision: state.revision, assets: state.assets };
      });
    }
    if (method === 'media.image.generate') {
      imageSeq += 1;
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { id: digest(String(imageSeq % 10)), prompt: '概念图', model: 'img-model' };
    }
    if (method === 'model.generate.one') {
      if (state.failModelFor && String(params.prompt).includes(state.failModelFor)) throw new Error('建模服务暂时不可用');
      return { parts: [], base: { src: digest('c') } };
    }
    if (method === 'scene.build.one') return { src: digest('d') };
    if (method === 'character.design.one') {
      if (state.failDesign === 'error') throw new Error('多视角生图服务暂时不可用');
      if (state.failDesign === 'abort') {
        const err = new Error('请求已取消');
        err.name = 'AbortError';
        throw err;
      }
      if (state.failDesign === 'bad_request') {
        throw Object.assign(new Error('参考图无效'), { code: 'BAD_REQUEST' });
      }
      return { sheet: digest('7') };
    }
    if (method === 'character.build.one') {
      if (params.singlePortrait) {
        if (state.failSingleBuild) throw new Error('本地单张定妆图拟合失败');
      } else if (state.failAtlasBuild) {
        throw new Error('人物模型拟合失败');
      }
      return { src: digest('8') };
    }
    if (method === 'model.list.all') return { revision: state.modelRevision, assets: state.models.map((m) => m.asset) };
    if (method === 'model.save.one') {
      return write(() => {
        if (params.revision !== state.modelRevision) throw new Error('CONFLICT: 模型库已更新。');
        const asset = params.asset as Record<string, unknown>;
        if (state.models.some((m) => m.asset.name === asset.name && (m.asset.series ?? '') === (asset.series ?? ''))) {
          throw new Error('DUPLICATE: 该系列已有同名模型。');
        }
        state.models.push({ revision: state.modelRevision + 1, asset });
        state.modelRevision += 1;
        return { revision: state.modelRevision, assets: state.models.map((m) => m.asset) };
      });
    }
    throw new Error('意外调用：' + method);
  }) as unknown as Parameters<typeof runAutoWorkflowPrep>[5];
  return { state, call };
}

function stageProject(): Project {
  const base = makeProject('布景测试', '第一句歌词。第二句歌词。');
  return {
    ...base,
    shots: base.shots.map((shot, i) => ({
      ...shot,
      frames: i === 0 ? 90 : shot.frames,
      placed: { ...shot.placed, title: '大标题', caption: `字幕${i + 1}` },
      choices: shot.choices.map((c) => ({ ...c, title: '大标题' })),
    })),
  };
}

function stageOptions(): StageWorkflowOptions {
  return {
    modeId: 'story-3d-stage',
    scriptText: '',
    skipVoiceover: true,
    stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n人物 小满：二十岁女生，红色雨衣\n道具 雨伞 0.9：透明长柄雨伞',
    sceneDetail: 'high',
    modelDetail: 'low',
    targetSeconds: 20,
  };
}

test('统一布景：强制 studio 逐帧并隐藏大标题；参考图→图生3D→GLB 带精细度/主体，角色保留定妆图', async () => {
  const project = stageProject();
  // 预置已完成的女性人物资产，验证同项目复用、portrait 保留与女声识别（不发人物建模请求）
  const scope = `s:${project.id}`;
  const person: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '小满',
    description: '二十岁女生，红色雨衣', color: '#ffb84a', model: 'young',
    series: scope, detail: 'low', assetRole: 'person',
    portrait: { id: digest('e'), model: 'img-model', brief: '二十岁女生，红色雨衣' },
    modelSrc: digest('f'),
  };
  const { state, call } = stageMock([person]);
  const persisted: string[] = [];
  const result = await runAutoWorkflowPrep(
    project, stageOptions(), new AbortController().signal, () => {},
    async (next, label) => { persisted.push(label); return { ...next, revision: next.revision + 1 }; }, call,
  );
  ProjectSchema.parse(result);
  assert.ok(result.shots.every((s) => s.form === 'animation' && s.cinema?.renderQuality === 'studio'));
  assert.ok(result.shots.every((s) => s.placed.title === '大标题' && s.text?.title?.hidden === true && s.placed.caption.startsWith('字幕')));
  assert.ok(result.shots.every((s) => s.text?.caption?.size === 32));
  assert.ok(result.shots.every((s) => s.choices.every((c) => c.title === '大标题')));
  assert.ok(result.shots.every((s) => s.text?.caption?.hidden === true), '短剧无对白镜头隐藏动作字幕');
  assert.ok(result.shots.every((s) => s.cinema?.sceneAsset?.name === '雨夜车站' && s.cinema?.sceneAsset?.detail === 'high'));
  charLoop: {
    for (const shot of result.shots) {
      const cast = shot.cinema?.characterAssets ?? [];
      assert.equal(cast.length, 2);
      const p = cast.find((c) => c.name === '小满')!;
      const prop = cast.find((c) => c.name === '雨伞')!;
      assert.equal(p.assetRole, 'person');
      assert.equal(p.detail, 'low');
      assert.equal(p.voice, 'female-shaonv');
      assert.equal(p.portrait?.id, digest('e'));
      assert.equal(prop.assetRole, 'prop');
      assert.equal(prop.heightM, 0.9);
      assert.equal(prop.detail, 'low');
      assert.ok(prop.modelSrc);
      assert.equal(prop.portrait?.brief, '透明长柄雨伞');
      break charLoop;
    }
  }
  // 只生成了场景与道具两张参考图，人物复用未重复生图
  assert.equal(state.log.filter((m) => m === 'media.image.generate').length, 2);
  const modelCalls = state.calls.filter((c) => c.method === 'model.generate.one');
  assert.equal(modelCalls.length, 2);
  const sceneModel = modelCalls.find((c) => c.params.subject === 'scene')!;
  const propModel = modelCalls.find((c) => c.params.subject === 'prop')!;
  assert.equal(sceneModel.params.detail, 'high');
  assert.equal(sceneModel.params.review, false);
  assert.match(String(sceneModel.params.referenceImageId), /^[0-9a-f]{64}$/);
  assert.equal(propModel.params.detail, 'low');
  assert.equal(propModel.params.review, false);
  const buildCalls = state.calls.filter((c) => c.method === 'scene.build.one');
  assert.deepEqual(buildCalls.map((c) => c.params.detail).sort(), ['high', 'low']);
  const savedModels = state.calls.filter((c) => c.method === 'model.save.one');
  assert.equal(savedModels.length, 2);
  assert.ok(savedModels.every((c) => (c.params.asset as { series?: string }).series === scope));
  assert.ok(state.assets.every((a) => (a.series ?? '') === scope), '资产只写入当前项目范围，不污染其他项目');
  assert.ok(persisted.some((label) => label.includes('雨夜车站')));

  // 二次运行复用全部已完成资产，不重复生图/建模/搭场景
  const before = state.log.length;
  const again = await runAutoWorkflowPrep(result, stageOptions(), new AbortController().signal, () => {}, async (n) => n, call);
  assert.equal(again.shots.length, result.shots.length);
  const second = state.log.slice(before);
  assert.ok(!second.includes('media.image.generate'));
  assert.ok(!second.includes('model.generate.one'));
  assert.ok(!second.includes('scene.build.one'));
});

test('统一布景部分失败：参考图已落库绑定，重试复用图且不重复计费', async () => {
  const project = stageProject();
  const options: StageWorkflowOptions = {
    modeId: 'story-3d-stage', scriptText: '', skipVoiceover: true,
    stageBrief: '场景 客厅：暖色木质客厅\n道具 台灯 0.45：黄铜台灯', sceneDetail: 'medium', modelDetail: 'ultra',
  };
  const { state, call } = stageMock();
  state.failModelFor = '台灯';
  let savedProject = project;
  await assert.rejects(
    runAutoWorkflowPrep(project, options, new AbortController().signal, () => {}, async (next) => {
      savedProject = { ...next, revision: next.revision + 1 };
      return savedProject;
    }, call),
    /建模服务暂时不可用/,
  );
  // 场景完成，台灯仅落库参考图并已绑定到镜头
  const propAsset = state.assets.find((a) => a.kind === 'character' && a.name === '台灯') as Extract<LibraryAsset, { kind: 'character' }> | undefined;
  assert.ok(propAsset?.portrait?.id, '失败的 3D 步骤前已保存参考图');
  assert.equal(propAsset?.modelSrc, undefined);
  const sceneAsset = state.assets.find((a) => a.kind === 'scene' && a.name === '客厅') as Extract<LibraryAsset, { kind: 'scene' }> | undefined;
  assert.ok(sceneAsset?.modelSrc, '并发的另一资产已成功结果必须保留');
  assert.ok(savedProject.shots.every((s) => s.cinema?.characterAssets?.some((c) => c.name === '台灯')));
  const firstImages = state.log.filter((m) => m === 'media.image.generate').length;
  assert.equal(firstImages, 2);

  state.failModelFor = '';
  const before = state.log.length;
  const retried = await runAutoWorkflowPrep(savedProject, options, new AbortController().signal, () => {}, async (n) => ({ ...n, revision: n.revision + 1 }), call);
  const retryLog = state.log.slice(before);
  assert.ok(!retryLog.includes('media.image.generate'), '重试复用已保存的参考图');
  assert.equal(retryLog.filter((m) => m === 'model.generate.one').length, 1, '仅重试失败的台灯建模');
  const props = retried.shots[0]!.cinema!.characterAssets ?? [];
  const lamp = props.find((c) => c.name === '台灯')!;
  assert.ok(lamp.modelSrc, JSON.stringify({ lamp, assets: state.assets.map((a) => ({ n: a.name, m: 'modelSrc' in a ? a.modelSrc : undefined })) }));
  assert.equal(lamp.portrait?.id, propAsset?.portrait?.id);
  assert.equal(lamp.detail, 'ultra');
});

test('ace-step 透传 targetSeconds 为 durationSeconds 并精确对齐总帧数', async () => {
  const base = makeProject('对齐', '一。二。三。');
  const project: Project = { ...base, shots: base.shots.map((shot, i) => ({ ...shot, frames: [90, 180, 90][i]! })) };
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const call = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === 'media.music.generate') return { src: digest('a'), sourceFrames: 300, model: 'ace-step:default' };
    if (method === 'music.settings.get') return { revision: 1, provider: 'ace-step', profiles: { 'ace-step': { url: 'http://127.0.0.1:9999', model: 'ace-step:default', hasKey: false } } };
    if (method === 'audio.list.all') return { revision: 0, assets: [] };
    if (method === 'audio.save.one') return { revision: 1, assets: [] };
    throw new Error('意外调用：' + method);
  }) as unknown as Parameters<typeof runAutoWorkflowPrep>[5];
  const opts: StageWorkflowOptions = {
    modeId: 'story-3d-stage', scriptText: '场景1：舞台\n主唱：一\n主唱：二\n主唱：三', skipVoiceover: true,
    autoMusic: { provider: 'ace-step', prompt: '暖光民谣', lyrics: '' }, targetSeconds: 12.6,
  };
  const result = await runAutoWorkflowPrep(project, opts, new AbortController().signal, () => {}, async (n) => ({ ...n, revision: n.revision + 1 }), call);
  ProjectSchema.parse(result);
  const music = calls.find((c) => c.method === 'media.music.generate')!;
  assert.equal(music.params.durationSeconds, 13, '整秒透传 ACE-Step');
  assert.equal(result.shots.reduce((sum, s) => sum + s.frames, 0), 378);
  assert.equal(result.sounds?.[0]?.frames, 378);
  assert.equal(result.sounds?.[0]?.gain, 0.16, '非 MV 配乐降低音量不压台词');
  assert.equal(result.sounds?.[0]?.sourceFrames, 300);
  assert.equal(result.sounds?.[0]?.loop, true);
});

test('精确调时优先保配音不截断：空间不足保留最短台词时长并提示', () => {
  const base = makeProject('配音', '一。二。');
  const voice = (frames: number) => ({ id: digest('b'), text: '一', voice: 'male-qn-qingse', speed: 1, frames, model: 'voice-model' });
  const project: Project = {
    ...base,
    shots: base.shots.slice(0, 2).map((shot, i) => ({
      ...shot, frames: 60,
      voice: { ...voice(120), text: shot.placed.caption },
    })),
  };
  const short = alignProjectDuration(project, 150);
  assert.ok(short.warning?.includes('不截断'));
  assert.ok(short.project.shots.every((s) => s.frames >= 120));
  const ok = alignProjectDuration(project, 360);
  assert.equal(ok.warning, undefined);
  assert.equal(ok.project.shots.reduce((sum, s) => sum + s.frames, 0), 360);
  assert.ok(ok.project.shots.every((s) => s.frames >= 120));
});

test('统一布景预估与配音规则：剧集无 speaker 不读动作，MV 不另配音，复用绑定资产不重复计费', () => {
  const base = stageProject();
  const project: Project = {
    ...base,
    shots: base.shots.map((shot, i) => ({ ...shot, ...(i === 0 ? { speaker: '小满' } : {}) })),
  };
  const options: StageWorkflowOptions = { ...stageOptions(), skipVoiceover: false };
  const plan = planAutomatic(project, options);
  assert.equal(plan.images, 0);
  assert.equal(plan.videos, undefined);
  assert.equal(plan.animations, project.shots.length);
  assert.equal(plan.prepImages, 4, '126 格默认路径：场景/人物/道具各 1 张参考图 + 未建模人物多视角贴图 1 次');
  assert.equal(plan.prep3d, 3, '场景/人物/道具各 1 次 3D');
  assert.equal(plan.voices, 1, '仅带 speaker 的小满镜头配音，无 speaker 镜头不读动作');
  const singlePlan = planAutomatic(project, { ...options, singlePortrait: true });
  assert.equal(singlePlan.prepImages, 3, '单张定妆图路径：场景/人物/道具各 1 张参考图，多视角生图 0 次');
  assert.equal(singlePlan.prep3d, 3, '单张路径 3D 次数不变');
  const mvPlan = planAutomatic(project, { ...options, modeId: 'mv-3d-auto', autoMusic: { provider: 'ace-step', prompt: 'x', lyrics: '' } });
  assert.equal(mvPlan.voices, 0, 'MV 不另配音');
});

test('同剧集跨模式复用；换精细度沿用同一资产 id 与参考图，不报 DUPLICATE', async () => {
  const base = stageProject();
  const project: Project = { ...base, series: { name: '银杏剧场', kind: 'drama', season: 1, episode: 1 } };
  const scope = '银杏剧场';
  const existing: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'scene', name: '雨夜车站',
    description: '霓虹灯与湿润站台', color: '#65dbc2', model: 'city',
    series: scope, detail: 'high',
    image: { id: digest('e'), model: 'img-model', brief: '霓虹灯与湿润站台' },
    modelSrc: digest('f'),
  };
  const { state, call } = stageMock([existing]);
  const opts: StageWorkflowOptions = {
    ...stageOptions(), modeId: 'product-3d-cad', seriesName: '银杏剧场', sceneDetail: 'high', modelDetail: 'high',
    stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n道具 雨伞 0.9：透明长柄雨伞',
  };
  const result = await runAutoWorkflowPrep(project, opts, new AbortController().signal, () => {}, async (n) => ({ ...n, revision: n.revision + 1 }), call);
  ProjectSchema.parse(result);
  assert.equal(state.log.filter((m) => m === 'media.image.generate').length, 1, '场景复用已有参考图，只为新道具生图');
  const sceneAsset = result.shots[0]!.cinema!.sceneAsset!;
  assert.equal(sceneAsset.id, existing.id, '同「名称+类别+精细度」复用同 id');
  assert.ok(state.assets.every((a) => a.series === scope), '资产写入剧集范围而非项目 id');

  // 切换到超高精细度重建场景：同一资产 id、保留参考图、重新建模，不报 DUPLICATE
  const before = state.log.length;
  const upgraded = await runAutoWorkflowPrep(result, { ...opts, sceneDetail: 'ultra' }, new AbortController().signal, () => {}, async (n) => ({ ...n, revision: n.revision + 1 }), call);
  const log = state.log.slice(before);
  assert.ok(!log.includes('media.image.generate'), '换档保留已生成参考图');
  assert.equal(log.filter((m) => m === 'model.generate.one').length, 1, '仅重建场景 3D');
  const nextScene = upgraded.shots[0]!.cinema!.sceneAsset!;
  assert.equal(nextScene.id, existing.id, '换档沿用同一资产 id');
  assert.equal(nextScene.detail, 'ultra');
  assert.equal(nextScene.image?.id, digest('e'));
  assert.equal(state.assets.filter((a) => a.name === '雨夜车站').length, 1);
});

test('精确调时：长配音镜头保留配音下限并借用其他镜头可用帧，MV 空镜制作说明字幕隐藏', () => {
  const base = makeProject('借用帧', '一。二。三。');
  const voice = { id: digest('b'), text: '一', voice: 'male-qn-qingse', speed: 1, frames: 150, model: 'voice-model' };
  const project: Project = {
    ...base,
    shots: base.shots.slice(0, 3).map((shot, i) => ({
      ...shot,
      frames: [60, 60, 180][i]!,
      ...(i === 0 ? { voice: { ...voice, text: shot.placed.caption } } : {}),
    })),
  };
  const aligned = alignProjectDuration(project, 360);
  assert.equal(aligned.warning, undefined);
  assert.equal(aligned.project.shots.reduce((sum, s) => sum + s.frames, 0), 360);
  assert.equal(aligned.project.shots[0]!.frames, 150, '长配音镜头保底配音帧数，从其他镜头可用帧借用');
  assert.ok(aligned.project.shots.every((s) => s.frames >= 30));

  const mvShot = {
    ...project.shots[0]!, placed: { ...project.shots[0]!.placed, caption: '（空镜：雨夜站台灯光）' }, voice: undefined,
  };
  const staged = applyUnifiedStageShots({ ...project, shots: [mvShot, ...project.shots.slice(1)] }, {
    modeId: 'mv-3d-auto', scriptText: '', stageBrief: '场景 雨夜车站：霓虹灯与站台',
  });
  assert.equal(staged.shots[0]!.placed.caption, '（空镜：雨夜站台灯光）');
  assert.equal(staged.shots[0]!.text?.caption?.hidden, true, 'MV 空镜制作说明不显示在画面');
  assert.equal(staged.shots[1]!.text?.caption?.hidden, undefined, 'MV 有台词镜头字幕保持可见');
  assert.equal(staged.shots[1]!.text?.title?.hidden, true);
});


test('单张定妆图本机拟合：复用已保存定妆图直调 character.build.one 无 layout，不调多视角，不写 design，保留 portrait/modelSrc 并入模型库', async () => {
  const base = stageProject();
  const project: Project = {
    ...base,
    shots: base.shots.map((shot, i) => ({
      ...shot,
      ...(i === 0 ? {
        speaker: '小满',
        placed: { ...shot.placed, animation: { id: digest('b'), frames: shot.frames, model: 'local' as const, prompt: '已有 3D 镜头' } },
      } : {}),
    })),
  };
  const scope = `s:${project.id}`;
  const portraitId = digest('e');
  const person: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '小满',
    description: '二十岁女生，红色雨衣', color: '#ffb84a', model: 'young',
    series: scope, detail: 'low', assetRole: 'person',
    portrait: { id: portraitId, model: 'img-model', brief: '二十岁女生，红色雨衣' },
  };
  const { state, call } = stageMock([person]);
  const options: StageWorkflowOptions = { ...stageOptions(), singlePortrait: true };
  const persisted: string[] = [];
  const result = await runAutoWorkflowPrep(
    project, options, new AbortController().signal, () => {},
    async (next, label) => { persisted.push(label); return { ...next, revision: next.revision + 1 }; }, call,
  );
  ProjectSchema.parse(result);

  // 已完成 3D 镜头保留不覆盖
  assert.equal(result.shots[0]!.placed.animation?.id, digest('b'));
  // 人物：不调多视角衍生、不调声明式人物建模，只调用单张本机拟合
  assert.ok(!state.log.includes('character.design.one'), '单张模式不得调用多视角衍生');
  const personModels = state.calls.filter((c) => c.method === 'model.generate.one' && c.params.subject === 'person');
  assert.equal(personModels.length, 0, '人物不走模型生成接口');
  const build = state.calls.filter((c) => c.method === 'character.build.one');
  assert.equal(build.length, 1);
  assert.deepEqual(build[0]!.params, { sheet: portraitId, style: 'casual', look: 1, detail: 'low', singlePortrait: true });
  assert.equal('layout' in build[0]!.params, false);
  // 人物入库：保留 portrait、modelSrc、assetRole=person，不写 design；模型库正常保存 GLB
  const savedPerson = state.assets.find((a) => a.kind === 'character' && a.name === '小满') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.ok(savedPerson.modelSrc);
  assert.equal(savedPerson.modelSrc, digest('8'));
  assert.equal(savedPerson.assetRole, 'person');
  assert.equal(savedPerson.portrait?.id, portraitId);
  assert.equal(savedPerson.detail, 'low');
  assert.equal(Object.prototype.hasOwnProperty.call(savedPerson, 'design'), false, '单张模式不得写虚假 design 字段');
  const savedModel = state.calls.find((c) => c.method === 'model.save.one' && (c.params.asset as { name?: string }).name?.includes('小满'));
  assert.ok(savedModel, '单张拟合结果正常入模型库');
  assert.equal(((savedModel!.params.asset as { spec: { base?: { src?: string } } }).spec.base?.src), digest('8'));
  assert.ok(result.shots.every((s) => (s.cinema?.characterAssets ?? []).some((c) => c.name === '小满' && c.modelSrc === digest('8'))));
  // 场景与道具仍按原流程，只生成了它们的参考图
  assert.equal(state.log.filter((m) => m === 'media.image.generate').length, 2);
  // 配音规则：MV 不另配音，短剧有 speaker 正常配音
  const mvPlan = planAutomatic(result, { ...options, modeId: 'mv-3d-auto' });
  assert.equal(mvPlan.voices, 0, 'MV 不另配音');
  const dramaPlan = planAutomatic(result, { ...options, skipVoiceover: false });
  assert.equal(dramaPlan.voices, 1, '短剧有 speaker 正常配音');
  // 二次运行复用已准备好参考图与 GLB，不重复调用
  const before = state.log.length;
  const again = await runAutoWorkflowPrep(result, options, new AbortController().signal, () => {}, async (n) => n, call);
  const second = state.log.slice(before);
  assert.ok(!second.includes('media.image.generate'));
  assert.ok(!second.includes('model.generate.one'));
  assert.ok(!second.includes('scene.build.one'));
  assert.ok(!second.includes('character.build.one'));
  assert.equal((again.shots[0]!.cinema?.characterAssets ?? []).find((c) => c.name === '小满')?.modelSrc, digest('8'));
});

test('单张定妆图本机拟合默认关闭：恢复 126 格多视角衍生路径', async () => {
  const project = stageProject();
  const scope = `s:${project.id}`;
  const person: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '小满',
    description: '二十岁女生，红色雨衣', color: '#ffb84a', model: 'young',
    series: scope, detail: 'low', assetRole: 'person',
    portrait: { id: digest('e'), model: 'img-model', brief: '二十岁女生，红色雨衣' },
  };
  const { state, call } = stageMock([person]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })) as unknown as typeof fetch;
  try {
    // 不传 singlePortrait（默认 false）走原 126 格路径
    const result = await runAutoWorkflowPrep(
      project, { ...stageOptions(), stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n人物 小满：二十岁女生，红色雨衣' },
      new AbortController().signal, () => {}, async (n) => ({ ...n, revision: n.revision + 1 }), call,
    );
    ProjectSchema.parse(result);
    const design = state.calls.filter((c) => c.method === 'character.design.one');
    assert.equal(design.length, 1, '默认保留 126 格多视角衍生');
    assert.equal(design[0]!.params.layout, 'atlas126');
    const build = state.calls.filter((c) => c.method === 'character.build.one');
    assert.equal(build.length, 1);
    assert.equal(build[0]!.params.layout, 'atlas126');
    assert.equal(build[0]!.params.outfit, 0);
    assert.equal(build[0]!.params.sheet, digest('7'));
    assert.equal('singlePortrait' in build[0]!.params, false);
    const savedPerson = state.assets.find((a) => a.kind === 'character' && a.name === '小满') as Extract<LibraryAsset, { kind: 'character' }>;
    assert.equal(savedPerson.design?.src, digest('8'));
    assert.equal(savedPerson.portrait?.id, digest('e'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function withFetchOk<T>(run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })) as unknown as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test('显式付费多视角生图失败：自动用已保存定妆图单张本机拟合，不再计费并如实提示', async () => {
  const project = stageProject();
  const scope = `s:${project.id}`;
  const scene: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'scene', name: '雨夜车站',
    description: '霓虹灯与湿润站台', color: '#65dbc2', model: 'city', series: scope, detail: 'high',
    image: { id: digest('a'), model: 'img-model', brief: '霓虹灯与湿润站台' }, modelSrc: digest('b'),
  };
  const person: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '小满',
    description: '二十岁女生，红色雨衣', color: '#ffb84a', model: 'young',
    series: scope, detail: 'low', assetRole: 'person',
    portrait: { id: digest('e'), model: 'img-model', brief: '二十岁女生，红色雨衣' },
  };
  const { state, call } = stageMock([scene, person]);
  state.failDesign = 'error';
  const steps: string[] = [];
  const result = await withFetchOk(() => runAutoWorkflowPrep(
    project,
    { ...stageOptions(), stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n人物 小满：二十岁女生，红色雨衣' },
    new AbortController().signal, (label) => steps.push(label), async (n) => ({ ...n, revision: n.revision + 1 }), call,
  ));
  ProjectSchema.parse(result);
  assert.equal(state.calls.filter((c) => c.method === 'character.design.one').length, 1);
  const build = state.calls.filter((c) => c.method === 'character.build.one');
  assert.equal(build.length, 1, '多视角失败后仅做一次单张本机拟合');
  assert.deepEqual(build[0]!.params, { sheet: digest('e'), style: 'casual', look: 1, detail: 'low', singlePortrait: true });
  assert.equal(state.calls.filter((c) => c.method === 'media.image.generate').length, 0, '复用已保存定妆图，不重新生图计费');
  assert.ok(steps.some((s) => /多视角/.test(s) && /已保存定妆图/.test(s) && /单张/.test(s) && /不再计费/.test(s)), JSON.stringify(steps));
  const saved = state.assets.find((a) => a.kind === 'character' && a.name === '小满') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(saved.modelSrc, digest('8'));
  assert.equal(saved.portrait?.id, digest('e'));
  assert.equal('design' in saved, false, '回退单张拟合不得写多视角 design 字段');
  assert.ok(result.shots.every((s) => (s.cinema?.characterAssets ?? []).some((c) => c.name === '小满' && c.modelSrc === digest('8'))));
});

test('显式付费多视角 126 格模型拟合失败：回退已保存定妆图单张本机拟合，取消和无关错误不吞', async () => {
  const project = stageProject();
  const scope = `s:${project.id}`;
  const scene: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'scene', name: '雨夜车站',
    description: '霓虹灯与湿润站台', color: '#65dbc2', model: 'city', series: scope, detail: 'high',
    image: { id: digest('a'), model: 'img-model', brief: '霓虹灯与湿润站台' }, modelSrc: digest('b'),
  };
  const person: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '小满',
    description: '二十岁女生，红色雨衣', color: '#ffb84a', model: 'young',
    series: scope, detail: 'low', assetRole: 'person',
    portrait: { id: digest('e'), model: 'img-model', brief: '二十岁女生，红色雨衣' },
  };
  const opts = { ...stageOptions(), stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n人物 小满：二十岁女生，红色雨衣' };
  const persist = async (n: Project) => ({ ...n, revision: n.revision + 1 });

  // 126 格模型拟合失败 -> 自动回退单张（仍用原定妆图 id，不写 design）
  const { state, call } = stageMock([{ ...scene }, { ...person }]);
  state.failAtlasBuild = true;
  const steps: string[] = [];
  const result = await withFetchOk(() => runAutoWorkflowPrep(
    project, opts, new AbortController().signal, (label) => steps.push(label), persist, call,
  ));
  ProjectSchema.parse(result);
  const builds = state.calls.filter((c) => c.method === 'character.build.one');
  assert.equal(builds.length, 2);
  assert.equal(builds[0]!.params.layout, 'atlas126');
  assert.equal(builds[1]!.params.singlePortrait, true);
  assert.equal(builds[1]!.params.sheet, digest('e'));
  assert.equal('layout' in builds[1]!.params, false);
  assert.ok(steps.some((s) => /模型拟合/.test(s) && /单张/.test(s) && /不再计费/.test(s)));
  const saved = state.assets.find((a) => a.kind === 'character' && a.name === '小满') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(saved.modelSrc, digest('8'));
  assert.equal('design' in saved, false);

  // 取消错误不能吞成分镜回退
  const cancelled = stageMock([{ ...scene }, { ...person }]);
  cancelled.state.failDesign = 'abort';
  await assert.rejects(
    withFetchOk(() => runAutoWorkflowPrep(project, opts, new AbortController().signal, () => {}, persist, cancelled.call)),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
  assert.equal(cancelled.state.calls.filter((c) => c.method === 'character.build.one').length, 0, '取消后不得发起单张拟合');

  // 读取保存定妆图失败属于无关错误，不得吞掉也不得改走单张拟合
  const readFail = stageMock([{ ...scene }, { ...person }]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) })) as unknown as typeof fetch;
  try {
    await assert.rejects(
      runAutoWorkflowPrep(project, opts, new AbortController().signal, () => {}, persist, readFail.call),
      /无法读取已保存的图片文件/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(readFail.state.calls.filter((c) => c.method === 'character.design.one').length, 0);
  assert.equal(readFail.state.calls.filter((c) => c.method === 'character.build.one').length, 0);

  // 请求参数类无关错误（BAD_REQUEST）不得被当作多视角失败吞掉
  const badRequest = stageMock([{ ...scene }, { ...person }]);
  badRequest.state.failDesign = 'bad_request';
  await assert.rejects(
    withFetchOk(() => runAutoWorkflowPrep(project, opts, new AbortController().signal, () => {}, persist, badRequest.call)),
    /参考图无效/,
  );
  assert.equal(badRequest.state.calls.filter((c) => c.method === 'character.build.one').length, 0, '无关错误不得触发单张回退');

  // 回退单张也失败时如实抛出，不静默成功
  const doubleFail = stageMock([{ ...scene }, { ...person }]);
  doubleFail.state.failDesign = 'error';
  doubleFail.state.failSingleBuild = true;
  await assert.rejects(
    withFetchOk(() => runAutoWorkflowPrep(project, opts, new AbortController().signal, () => {}, persist, doubleFail.call)),
    /本地单张定妆图拟合失败/,
  );
  assert.equal(doubleFail.state.calls.filter((c) => c.method === 'character.build.one').length, 1);
});

test('参考图提示词：道具与人物强调干净背景、无尺寸线、无杂乱面板、同机型与设计比例', async () => {
  const project = stageProject();
  const { state, call } = stageMock();
  const options: StageWorkflowOptions = {
    ...stageOptions(),
    singlePortrait: true,
    stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n人物 小满：二十岁女生，红色雨衣\n道具 雨伞 0.9：透明长柄雨伞',
  };
  await runAutoWorkflowPrep(project, options, new AbortController().signal, () => {}, async (n) => ({ ...n, revision: n.revision + 1 }), call);
  const imageCalls = state.calls.filter((c) => c.method === 'media.image.generate');
  const prompts = imageCalls.map((c) => String(c.params.prompt));
  const propCall = imageCalls.find((c) => String(c.params.prompt).includes('雨伞'))!;
  const prop = String(propCall?.params.prompt ?? '');
  const person = prompts.find((p) => p.includes('小满'))!;
  const scene = prompts.find((p) => p.includes('雨夜车站'))!;
  assert.ok(prop);
  assert.equal(propCall.params.purpose, 'prop-structure');
  assert.match(prop, /唯一一张5120×3328 横版白底 6 列×5 行 30 格结构设计稿/);
  assert.match(prop, /严格 6 列×5 行共 30 格/);
  assert.match(prop, /严格每格一图/);
  assert.match(prop, /纯白间隙/);
  assert.match(prop, /无文字、无数字、无标注、无尺寸线、无箭头、无标尺、无背景/);
  assert.match(prop, /同一设备/);
  assert.match(prop, /各格同比例/);
  assert.match(prop, /方位、分色与零部件严格一致/);
  for (const legacy of ['3 格', '3格', '9 格', '9格', '24 格', '24格', '4 列×6 行', '4列×6行', '14 个方位', '竖版', '魔方', '旧三视图', '九格', '旧投影']) {
    assert.equal(prop.includes(legacy), false, '道具提示词不应含旧版式：' + legacy);
  }
  assert.ok(person);
  assert.match(person, /单张正面全身标准定妆照/);
  assert.match(person, /单人正视站立/);
  assert.match(person, /无多视角或多视图参考面板拼贴/);
  assert.match(person, /无文字水印/);
  assert.ok(scene);
  assert.match(scene, /纯场景空镜无人物/);
  assert.match(scene, /无尺寸标注线/);
});

test('统一布景 2 并发流水线：场景与道具 M4 请求重叠、参考图先落库、写串行、cast 顺序稳定', async () => {
  const project = stageProject();
  const base = stageMock();
  const { state } = base;
  const baseCall = base.call as NonNullable<Parameters<typeof runAutoWorkflowPrep>[5]>;
  const events: string[] = [];
  let active = 0;
  let maxActive = 0;
  const gates: Array<() => void> = [];
  const wrapped = (async (method: string, params: Record<string, unknown>) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push(`start:${method}`);
    try {
      if (method === 'media.image.generate') {
        await new Promise((resolve) => setTimeout(resolve, 4));
        return await baseCall(method, params);
      }
      if (method === 'library.save.one') {
        const res = await baseCall(method, params);
        const asset = params.asset as { kind?: string; image?: { id?: string }; portrait?: { id?: string } };
        const refId = asset.kind === 'scene' ? asset.image?.id : asset.portrait?.id;
        if (refId) events.push(`asset-saved:${refId}`);
        return res;
      }
      if (method === 'model.generate.one') {
        events.push(`model-start:${String(params.subject)}:${String(params.referenceImageId)}`);
        await new Promise<void>((resolve) => gates.push(resolve));
        events.push(`model-go:${String(params.subject)}`);
        return await baseCall(method, params);
      }
      return await baseCall(method, params);
    } finally {
      active -= 1;
    }
  }) as unknown as Parameters<typeof runAutoWorkflowPrep>[5];
  let projectWrites = 0;
  let maxProjectWrites = 0;
  const options: StageWorkflowOptions = {
    ...stageOptions(),
    singlePortrait: true,
    stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n人物 小满：二十岁女生，红色雨衣\n道具 雨伞 0.9：透明长柄雨伞',
  };
  const run = runAutoWorkflowPrep(project, options, new AbortController().signal, () => {}, async (next) => {
    projectWrites += 1;
    maxProjectWrites = Math.max(maxProjectWrites, projectWrites);
    await new Promise((resolve) => setTimeout(resolve, 1));
    projectWrites -= 1;
    return { ...next, revision: next.revision + 1 };
  }, wrapped);
  for (let i = 0; i < 400 && gates.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(gates.length, 2, '场景与道具的 M4 建模长请求必须同时在途');
  assert.equal(maxActive, 2, '并发上限为 2');
  gates.splice(0).forEach((resolve) => resolve());
  const result = await run;
  ProjectSchema.parse(result);
  assert.ok(maxActive <= 2, '全过程最多 2 个在途请求');
  assert.equal(state.maxWriteActive, 1, '素材库与模型库写入不得重叠');
  assert.equal(maxProjectWrites, 1, '工程写入不得重叠');
  const modelCalls = state.calls.filter((c) => c.method === 'model.generate.one');
  assert.equal(modelCalls.length, 2);
  const sceneCall = modelCalls.find((c) => c.params.subject === 'scene')!;
  const propCall = modelCalls.find((c) => c.params.subject === 'prop')!;
  for (const c of [sceneCall, propCall]) {
    const ref = String(c.params.referenceImageId);
    const savedAt = events.indexOf(`asset-saved:${ref}`);
    const modelAt = events.indexOf(`model-start:${String(c.params.subject)}:${ref}`);
    assert.ok(savedAt >= 0 && modelAt > savedAt, `${String(c.params.subject)} 必须先持久化参考图再发 3D 请求`);
  }
  // 道具先于人物完成/启动，cast 仍按简报顺序稳定为「人物在前、道具在后」
  const cast = result.shots[0]!.cinema!.characterAssets ?? [];
  assert.deepEqual(cast.map((c) => c.name), ['小满', '雨伞']);
});

test('统一布景取消：信号中止后不再写库/写工程，保留已落库参考图且抛出取消', async () => {
  const project = stageProject();
  const base = stageMock();
  const { state } = base;
  const baseCall = base.call as NonNullable<Parameters<typeof runAutoWorkflowPrep>[5]>;
  const controller = new AbortController();
  let modelStarts = 0;
  let writesAfterAbort = 0;
  const call = (async (method: string, params: Record<string, unknown>) => {
    if (controller.signal.aborted && (method === 'library.save.one' || method === 'model.save.one')) writesAfterAbort += 1;
    if (method === 'model.generate.one') {
      modelStarts += 1;
      await new Promise<never>((_, reject) => {
        const abort = () => reject(Object.assign(new Error('请求已取消'), { name: 'AbortError' }));
        if (controller.signal.aborted) abort();
        else controller.signal.addEventListener('abort', abort, { once: true });
      });
    }
    return await baseCall(method, params);
  }) as unknown as Parameters<typeof runAutoWorkflowPrep>[5];
  let projectWritesAfterAbort = 0;
  const options: StageWorkflowOptions = {
    ...stageOptions(),
    stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n道具 雨伞 0.9：透明长柄雨伞',
  };
  const run = runAutoWorkflowPrep(project, options, controller.signal, () => {}, async (next) => {
    if (controller.signal.aborted) projectWritesAfterAbort += 1;
    return { ...next, revision: next.revision + 1 };
  }, call);
  for (let i = 0; i < 400 && modelStarts < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(modelStarts, 2);
  controller.abort();
  await assert.rejects(run, (err: unknown) => err instanceof Error && err.name === 'AbortError');
  assert.equal(writesAfterAbort, 0, '取消后不得再写素材库或模型库');
  assert.equal(projectWritesAfterAbort, 0, '取消后不得再持久化工程');
  assert.equal(state.models.length, 0, '取消不得保存模型库条目');
  const sceneAsset = state.assets.find((a) => a.kind === 'scene' && a.name === '雨夜车站') as Extract<LibraryAsset, { kind: 'scene' }> | undefined;
  const propAsset = state.assets.find((a) => a.kind === 'character' && a.name === '雨伞') as Extract<LibraryAsset, { kind: 'character' }> | undefined;
  assert.ok(sceneAsset?.image?.id, '取消前生成的参考图已落库可重开复用');
  assert.ok(propAsset?.portrait?.id);
  assert.equal(sceneAsset?.modelSrc, undefined);
  assert.equal(propAsset?.modelSrc, undefined);
});
