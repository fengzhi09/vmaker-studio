import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { LibrarySchema, makeProject, ProjectSchema, type LibraryAsset, type Project } from '@vmaker/shared';
import { runAutoWorkflowPrep } from './autoPrep';
import { planAutomatic } from './automatic';
import {
  assertPropEngineAvailable,
  fetchPropReconstructionStatus,
  isThreeViewReconstructedProp,
  PROP_STRUCTURE_SHEET_PURPOSE,
  propSheetQualified,
  propStructureSheetPrompt,
  reconstructPropMesh,
} from './propReconstruction';
import type { StageWorkflowOptions } from './stageBrief';

function digest(ch: string): string {
  return ch.repeat(64);
}
const SHEET = digest('1');
const SCENE_SRC = digest('2');
const NEW_SRC = digest('9');

function baseProject(): Project {
  return makeProject('道具重建测试', '第一句。第二句。');
}

function stageOptions(extra: Partial<StageWorkflowOptions> = {}): StageWorkflowOptions {
  return {
    modeId: 'story-3d-stage',
    scriptText: '',
    skipVoiceover: true,
    stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n道具 滚刷拖把 0.45：长柄与可转动滚刷头',
    sceneDetail: 'high',
    modelDetail: 'high',
    targetSeconds: 10,
    ...extra,
  };
}

type Call = { method: string; params: Record<string, unknown> };

function propMock(seed: LibraryAsset[] = [], opts: {
  available?: boolean;
  reason?: string;
  statusFails?: boolean;
  rejectReconstruct?: boolean;
  badResult?: boolean;
} = {}) {
  const state = {
    assets: [...seed], revision: seed.length, calls: [] as Call[],
    rejectReconstruct: opts.rejectReconstruct ?? false,
    badResult: opts.badResult ?? false,
    reconstructCount: 0,
  };
  const call = (async (method: string, params: Record<string, unknown>) => {
    state.calls.push({ method, params });
    if (method === 'library.list.all') return { revision: state.revision, assets: state.assets };
    if (method === 'library.save.one') {
      if (params.revision !== state.revision) throw new Error('CONFLICT: 素材库已更新');
      const asset = params.asset as LibraryAsset;
      const parsed = LibrarySchema.parse({ revision: state.revision + 1, assets: [...state.assets.filter((a) => a.id !== asset.id), asset] });
      state.assets = parsed.assets;
      state.revision += 1;
      return { revision: state.revision, assets: state.assets };
    }
    if (method === 'media.image.generate') {
      const prompt = String(params.prompt ?? '');
      assert.equal(params.purpose, PROP_STRUCTURE_SHEET_PURPOSE);
      assert.equal(prompt, propStructureSheetPrompt('滚刷拖把：长柄与可转动滚刷头'));
      assert.match(prompt, /结构设计稿/);
      assert.equal('reference' in params, false, '不混入旧图或人物参考');
      return { id: SHEET, prompt, model: 'img-model' };
    }
    if (method === 'model.reconstruct.status') {
      if (opts.statusFails) throw new Error('状态进程异常');
      const ok = opts.available !== false;
      return {
        engines: {
          'pixal3d-mv': { available: ok, ...(ok ? {} : { reason: opts.reason ?? '缺少 Pixal3D 源码' }) },
          'hunyuan3d-2mv': { available: ok, ...(ok ? {} : { reason: opts.reason ?? '缺少权重' }) },
          'visual-hull': { available: ok, ...(ok ? {} : { reason: opts.reason ?? '缺少视觉外壳依赖' }) },
        },
      };
    }
    if (method === 'model.reconstruct.one') {
      state.reconstructCount += 1;
      if (state.rejectReconstruct) throw new Error('道具重建失败：网格生成异常');
      if (state.badResult) return { src: NEW_SRC, engine: params.engine, triangles: 0, iou: { front: 0.1, left: 0.1, back: 0.1 }, warnings: [] };
      const engine = params.engine as string;
      if (engine === 'pixal3d-mv') return { src: NEW_SRC, engine: 'visual-hull', triangles: 100, iou: { front: 0.5, left: 0.5, back: 0.5 }, warnings: [] };
      return {
        src: NEW_SRC,
        engine,
        triangles: 1234,
        iou: { front: 0.8, left: 0.7, back: 0.6 },
        warnings: ['静态网格不包含关节绑定'],
      };
    }
    if (method === 'character.build.one') {
      throw new Error('本机静态道具模式不应调用付费建模：' + method);
    }
    if (method === 'model.generate.one') return { parts: [], base: { src: digest('5') } };
    if (method === 'scene.build.one') return { src: digest('5') };
    if (method === 'model.list.all') return { revision: 0, assets: [] };
    if (method === 'model.save.one') return { revision: 1, assets: [params.asset] };
    throw new Error('意外调用：' + method);
  }) as unknown as Parameters<typeof runAutoWorkflowPrep>[5];
  return { state, call };
}

function sceneAsset(project: Project): LibraryAsset {
  return {
    id: crypto.randomUUID(), kind: 'scene', name: '雨夜车站',
    description: '霓虹灯与湿润站台', color: '#65dbc2', model: 'city',
    series: `s:${project.id}`, detail: 'high',
    image: { id: digest('3'), model: 'img-model', brief: '霓虹灯与湿润站台' },
    modelSrc: SCENE_SRC,
  };
}

async function run(project: Project, options: StageWorkflowOptions, call: Parameters<typeof runAutoWorkflowPrep>[5]) {
  const steps: string[] = [];
  const persisted: string[] = [];
  const result = await runAutoWorkflowPrep(
    project, options, new AbortController().signal, (label) => steps.push(label),
    async (next, label) => { persisted.push(label); return { ...next, revision: next.revision + 1 }; }, call,
  );
  return { result, steps, persisted };
}

test('本机静态道具：先只读查状态，再用 H3 结构设计稿生图与 views.sheet 重建，结果入库可复用', async () => {
  const project = baseProject();
  const { state, call } = propMock([sceneAsset(project)]);
  const { result, steps } = await run(project, stageOptions({ propEngine: 'hunyuan3d-2mv' }), call);
  ProjectSchema.parse(result);
  const statusIdx = state.calls.findIndex((c) => c.method === 'model.reconstruct.status');
  const imageIdx = state.calls.findIndex((c) => c.method === 'media.image.generate');
  const recIdx = state.calls.findIndex((c) => c.method === 'model.reconstruct.one');
  assert.ok(statusIdx >= 0 && statusIdx < imageIdx && imageIdx < recIdx, '先只读检查状态，再生图，再本机重建');
  assert.deepEqual(state.calls[statusIdx]!.params, {});
  assert.equal(state.calls.filter((c) => c.method === 'model.reconstruct.status').length, 1);
  assert.equal(state.calls.filter((c) => c.method === 'media.image.generate').length, 1, '道具只调用 1 次 H3 生成结构设计稿');
  const rec = state.calls[recIdx]!;
  assert.deepEqual(rec.params, {
    engine: 'hunyuan3d-2mv', detail: 'high', heightM: 0.45, views: { sheet: SHEET },
  });
  assert.equal(state.calls.some((c) => c.method === 'model.generate.one'), false);
  assert.equal(state.calls.some((c) => c.method === 'scene.build.one'), false);
  const saved = state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(saved.assetRole, 'prop');
  assert.equal(saved.heightM, 0.45);
  assert.equal(saved.portrait?.id, SHEET);
  assert.equal(saved.modelSrc, NEW_SRC);
  assert.equal(saved.design, undefined, '道具来源绝不写入人物 design 字段');
  assert.deepEqual(saved.propReconstruction?.views, { sheet: SHEET });
  assert.equal(saved.propReconstruction?.detail, 'high');
  assert.deepEqual(saved.propReconstruction?.result, {
    src: NEW_SRC, engine: 'hunyuan3d-2mv', triangles: 1234,
    iou: { front: 0.8, left: 0.7, back: 0.6 }, warnings: ['静态网格不包含关节绑定'],
  });
  assert.equal(isThreeViewReconstructedProp(saved), true);
  assert.ok(steps.some((s) => /静态网格已生成/.test(s) && /静态网格仅表示结构设计稿解算产物，不代表关节动作还原通过/.test(s)));
  assert.ok(steps.some((s) => /对道具「滚刷拖把」做结构稿建模/.test(s)));
  assert.ok(result.shots.every((s) => (s.cinema?.characterAssets ?? []).some((a) => a.name === '滚刷拖把' && a.modelSrc === NEW_SRC)));

  // 二次运行：已有模型按资产复用，不调状态、不生图、不重建
  const before = state.calls.length;
  const again = await run(result, stageOptions({ propEngine: 'hunyuan3d-2mv' }), call);
  const second = state.calls.slice(before).map((c) => c.method);
  assert.deepEqual(second, ['library.list.all'], '复用不发起任何重建/生图/状态调用');
  const reusedStep = again.steps.find((s) => /复用/.test(s));
  assert.ok(reusedStep && /不视为本次结构设计稿解算/.test(reusedStep));
  assert.ok(again.result.shots.every((s) => (s.cinema?.characterAssets ?? []).some((a) => a.name === '滚刷拖把' && a.modelSrc === NEW_SRC)));
});

test('本机静态道具：引擎不可用时先阻止，不生成结构设计稿、不切换其他引擎、不额外请求', async () => {
  const project = baseProject();
  const { state, call } = propMock([], { available: false, reason: '缺少 Pixal3D 官方源码' });
  await assert.rejects(
    run(project, stageOptions({ propEngine: 'pixal3d-mv' }), call),
    /本机道具重建引擎.*不可用.*缺少 Pixal3D 官方源码.*已阻止道具生成，未切换其他引擎或发起额外请求/,
  );
  const methods = state.calls.map((c) => c.method);
  assert.deepEqual(methods, ['library.list.all', 'model.reconstruct.status']);
  assert.equal(state.assets.filter((a) => a.kind === 'character').length, 0);
});

test('本机静态道具：状态检查失败明确阻止；重建失败保留结构设计稿且重试不重复生图', async () => {
  const project = baseProject();
  const failing = propMock([sceneAsset(project)], { statusFails: true });
  await assert.rejects(run(project, stageOptions({ propEngine: 'visual-hull' }), failing.call), /无法读取本机道具重建引擎状态.*已阻止道具生成/);
  assert.deepEqual(failing.state.calls.map((c) => c.method), ['library.list.all', 'model.reconstruct.status']);

  const reject = propMock([sceneAsset(project)], { rejectReconstruct: true });
  await assert.rejects(run(project, stageOptions({ propEngine: 'visual-hull' }), reject.call), /道具重建失败/);
  const partial = reject.state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(partial.portrait?.id, SHEET);
  assert.equal(partial.design, undefined);
  assert.deepEqual(partial.propReconstruction, { views: { sheet: SHEET }, detail: 'high' });
  assert.equal(partial.modelSrc, undefined);
  assert.equal(reject.state.calls.filter((c) => c.method === 'media.image.generate').length, 1);

  // 重试：复用已落库的结构设计稿，不再调用生图，只重新请求本机重建
  reject.state.rejectReconstruct = false;
  const before = reject.state.calls.length;
  const retry = await run(project, stageOptions({ propEngine: 'visual-hull' }), reject.call);
  const second = reject.state.calls.slice(before);
  assert.equal(second.filter((c) => c.method === 'media.image.generate').length, 0, '失败重试不重复生图计费');
  assert.equal(second.filter((c) => c.method === 'model.reconstruct.one').length, 1);
  const rec = second.find((c) => c.method === 'model.reconstruct.one')!;
  assert.deepEqual(rec.params, { engine: 'visual-hull', detail: 'high', heightM: 0.45, views: { sheet: SHEET } });
  assert.ok(retry.result.shots.every((s) => (s.cinema?.characterAssets ?? []).some((a) => a.name === '滚刷拖把' && a.modelSrc === NEW_SRC)));
});

test('本机静态道具：返回结果不合格或引擎不一致时失败，不写入伪造模型', async () => {
  const project = baseProject();
  const bad = propMock([sceneAsset(project)], { badResult: true });
  await assert.rejects(run(project, stageOptions({ propEngine: 'visual-hull' }), bad.call));
  const partial = bad.state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(partial.modelSrc, undefined);

  const mismatch = propMock([sceneAsset(project)]);
  await assert.rejects(run(project, stageOptions({ propEngine: 'pixal3d-mv' }), mismatch.call), /引擎与所选/);
  const savedMismatch = mismatch.state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(savedMismatch.modelSrc, undefined);
});

test('本机静态道具：已有旧单张与旧 GLB 按资产复用，不冒充本次结构设计稿解算', async () => {
  const project = baseProject();
  const scope = `s:${project.id}`;
  const oldProp: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '滚刷拖把', description: '长柄与可转动滚刷头',
    color: '#9c8b76', model: 'young', series: scope, detail: 'high', assetRole: 'prop', heightM: 0.45,
    portrait: { id: digest('7'), model: 'img-model', brief: '长柄与可转动滚刷头' },
    modelSrc: digest('6'),
  };
  const { state, call } = propMock([sceneAsset(project), oldProp]);
  const { result, steps } = await run(project, stageOptions({ propEngine: 'visual-hull' }), call);
  assert.deepEqual(state.calls.map((c) => c.method), ['library.list.all']);
  assert.ok(steps.some((s) => /按既有资产复用/.test(s) && /不视为本次结构设计稿解算/.test(s)));
  const prop = state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(prop.modelSrc, digest('6'));
  assert.equal(prop.design, undefined);
  assert.equal(propSheetQualified(prop, digest('7')), false);
  assert.equal(isThreeViewReconstructedProp(prop), false);
  assert.ok(result.shots.every((s) => (s.cinema?.characterAssets ?? []).some((a) => a.name === '滚刷拖把' && a.modelSrc === digest('6'))));
});

test('本机静态道具：换精细度时旧单张参考图不冒充结构设计稿，重新生成结构设计稿再重建', async () => {
  const project = baseProject();
  const scope = `s:${project.id}`;
  const oldProp: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '滚刷拖把', description: '长柄与可转动滚刷头',
    color: '#9c8b76', model: 'young', series: scope, detail: 'low', assetRole: 'prop', heightM: 0.45,
    portrait: { id: digest('7'), model: 'img-model', brief: '长柄与可转动滚刷头' },
    modelSrc: digest('6'),
  };
  const { state, call } = propMock([sceneAsset(project), oldProp]);
  await run(project, stageOptions({ propEngine: 'visual-hull' }), call);
  assert.equal(state.calls.filter((c) => c.method === 'media.image.generate').length, 1, '旧单张需重出结构设计稿');
  const rec = state.calls.find((c) => c.method === 'model.reconstruct.one');
  assert.ok(rec);
  assert.deepEqual(rec.params, { engine: 'visual-hull', detail: 'high', heightM: 0.45, views: { sheet: SHEET } });
  const prop = state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(prop.id, oldProp.id, '沿用同一资产 id');
  assert.equal(prop.portrait?.id, SHEET);
  assert.equal(prop.modelSrc, NEW_SRC);
  assert.equal(prop.design, undefined);
  assert.deepEqual(prop.propReconstruction?.views, { sheet: SHEET });
  assert.equal(isThreeViewReconstructedProp(prop), true);
});

test('道具估算：旧单张需计结构设计稿生图，已标记结构设计稿只计本机重建，已建模按资产复用', () => {
  const project = baseProject();
  const brief = '场景 雨夜车站：霓虹灯与湿润站台\n道具 滚刷拖把 0.45：长柄与可转动滚刷头';
  const wf: StageWorkflowOptions = { modeId: 'story-3d-stage', scriptText: '', stageBrief: brief, sceneDetail: 'high', modelDetail: 'high', propEngine: 'visual-hull' };
  const fresh = planAutomatic(project, wf);
  assert.equal(fresh.prepImages, 2, '场景与道具各 1 张结构设计稿');
  assert.equal(fresh.prep3d, 2);
  const scope = `s:${project.id}`;
  const scene: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'scene', name: '雨夜车站', description: '霓虹灯与湿润站台', color: '#65dbc2', model: 'city',
    series: scope, detail: 'high', image: { id: digest('3'), model: 'img', brief: '霓虹灯与湿润站台' }, modelSrc: SCENE_SRC,
  };
  const propBase = {
    id: crypto.randomUUID(), kind: 'character' as const, name: '滚刷拖把', description: '长柄与可转动滚刷头',
    color: '#9c8b76', model: 'young' as const, series: scope, detail: 'high' as const, assetRole: 'prop' as const, heightM: 0.45,
  };
  const bound = (assets: LibraryAsset[], chars: LibraryAsset[]): Project => ({
    ...project,
    shots: project.shots.map((shot) => ({
      ...shot,
      cinema: {
        ...(shot.cinema ?? {}),
        sceneAsset: assets[0] as Extract<LibraryAsset, { kind: 'scene' }>,
        characterAssets: chars as unknown as Extract<LibraryAsset, { kind: 'character' }>[],
      },
    })),
  });
  const oldSingle = bound([scene], [{ ...propBase, portrait: { id: digest('7'), model: 'img', brief: '长柄与可转动滚刷头' } }]);
  const oldPlan = planAutomatic(oldSingle, wf);
  assert.equal(oldPlan.prepImages, 1, '旧单张需重新生成道具结构设计稿');
  assert.equal(oldPlan.prep3d, 1);
  const REC = {
    src: NEW_SRC, engine: 'visual-hull' as const, triangles: 1234,
    iou: { front: 0.8, left: 0.7, back: 0.6 }, warnings: [],
  };
  const sheetOnly = bound([scene], [{ ...propBase, portrait: { id: SHEET, model: 'img', brief: '长柄与可转动滚刷头' }, propReconstruction: { views: { sheet: SHEET }, detail: 'high' } }]);
  const sheetPlan = planAutomatic(sheetOnly, wf);
  assert.equal(sheetPlan.prepImages ?? 0, 0, '已记录结构设计稿来源复用图片');
  assert.equal(sheetPlan.prep3d, 1);
  const modeled = bound([scene], [{ ...propBase, portrait: { id: SHEET, model: 'img', brief: '长柄与可转动滚刷头' }, propReconstruction: { views: { sheet: SHEET }, detail: 'high', result: REC }, modelSrc: NEW_SRC }]);
  const modeledPlan = planAutomatic(modeled, wf);
  assert.equal(modeledPlan.prepImages ?? 0, 0);
  assert.equal(modeledPlan.prep3d ?? 0, 0, '已建模道具按资产复用');
  const separate = bound([scene], [{ ...propBase, portrait: { id: digest('7'), model: 'img', brief: '长柄与可转动滚刷头' }, propReconstruction: { views: { front: digest('7'), left: digest('8'), back: digest('a') }, detail: 'high' } }]);
  const separatePlan = planAutomatic(separate, wf);
  assert.equal(separatePlan.prepImages, 1, '旧三文件不算合格结构设计稿，需重新生成');
  assert.equal(separatePlan.prep3d, 1);
});

test('RPC 契约：状态与重建请求字段、校验失败与缺失返回明确报错', async () => {
  const calls: Call[] = [];
  const okCall = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === 'model.reconstruct.status') {
      return { engines: { 'pixal3d-mv': { available: true }, 'hunyuan3d-2mv': { available: false, reason: '缺少权重' }, 'visual-hull': { available: true } } };
    }
    if (method === 'model.reconstruct.one') {
      return { src: NEW_SRC, engine: 'visual-hull', triangles: 321, iou: { front: 0.8, left: 0.7, back: 0.6 }, warnings: [] };
    }
    throw new Error('unexpected ' + method);
  }) as unknown as Parameters<typeof reconstructPropMesh>[0]['call'];

  const status = await fetchPropReconstructionStatus(okCall);
  assert.equal(status.engines['hunyuan3d-2mv'].available, false);
  await assertPropEngineAvailable('visual-hull', okCall);
  await assert.rejects(assertPropEngineAvailable('hunyuan3d-2mv', okCall), /不可用：缺少权重/);
  const rec = await reconstructPropMesh({ engine: 'visual-hull', detail: 'medium', heightM: 0.8, views: { sheet: SHEET }, call: okCall, signal: new AbortController().signal });
  assert.equal(rec.src, NEW_SRC);
  assert.deepEqual(calls[0], { method: 'model.reconstruct.status', params: {} });
  assert.deepEqual(calls[3], {
    method: 'model.reconstruct.one',
    params: { engine: 'visual-hull', detail: 'medium', heightM: 0.8, views: { sheet: SHEET } },
  });
  const files = { front: digest('3'), left: digest('4'), back: digest('5') };
  await reconstructPropMesh({ engine: 'visual-hull', detail: 'low', views: files, call: okCall, signal: new AbortController().signal });
  const filesCall = calls[4]!;
  assert.deepEqual(filesCall.params, { engine: 'visual-hull', detail: 'low', views: files });
  assert.equal('look' in filesCall.params || 'style' in filesCall.params, false);

  const badStatus = (async () => ({ engines: { 'visual-hull': { available: 'yes' } } })) as unknown as typeof okCall;
  await assert.rejects(fetchPropReconstructionStatus(badStatus));
  const missing = (async () => ({ src: 'not-a-digest', engine: 'visual-hull', triangles: 1, iou: { front: 1, left: 1, back: 1 }, warnings: [] })) as unknown as typeof okCall;
  await assert.rejects(reconstructPropMesh({ engine: 'visual-hull', detail: 'low', views: { sheet: SHEET }, call: missing, signal: new AbortController().signal }));
  const wrongEngine = (async () => ({ src: NEW_SRC, engine: 'pixal3d-mv', triangles: 1, iou: { front: 1, left: 1, back: 1 }, warnings: [] })) as unknown as typeof okCall;
  await assert.rejects(reconstructPropMesh({ engine: 'visual-hull', detail: 'low', views: { sheet: SHEET }, call: wrongEngine, signal: new AbortController().signal }), /引擎与所选不一致/);
  let invalidCalls = 0;
  const invalidCall = (async () => { invalidCalls += 1; return {}; }) as unknown as typeof okCall;
  await assert.rejects(reconstructPropMesh({ engine: 'visual-hull', detail: 'low', heightM: 99, views: { sheet: SHEET }, call: invalidCall, signal: new AbortController().signal }));
  assert.equal(invalidCalls, 0, '请求先由共享 schema 校验，非法参数不发起 RPC');
});

test('界面接入：快速/高级/自动弹窗均提供 propEngine 选择、结构设计稿提示与未核验标注，旧提示已移除', () => {
  const projectDialogs = readFileSync(fileURLToPath(new URL('./ProjectDialogs.tsx', import.meta.url)), 'utf8');
  const autoDialog = readFileSync(fileURLToPath(new URL('./AutoDialog.tsx', import.meta.url)), 'utf8');
  const autoPrep = readFileSync(fileURLToPath(new URL('./autoPrep.ts', import.meta.url)), 'utf8');
  const automatic = readFileSync(fileURLToPath(new URL('./automatic.ts', import.meta.url)), 'utf8');
  const css = readFileSync(fileURLToPath(new URL('./AutoDialog.css', import.meta.url)), 'utf8');
  assert.match(projectDialogs, /id="quickPropEngine"[\s\S]*?PROP_MODEL_ENGINE_CHOICES/);
  assert.match(projectDialogs, /id="stagePropEngine"[\s\S]*?PROP_MODEL_ENGINE_CHOICES/);
  assert.match(autoDialog, /id="autoStagePropEngine"[\s\S]*?PROP_MODEL_ENGINE_CHOICES/);
  assert.match(autoDialog, /propEngine: stagePropEngine/);
  assert.match(autoDialog, /propStructureSheetPrompt/);
  assert.match(autoDialog, /PROP_STRUCTURE_SHEET_PURPOSE/);
  assert.equal((autoDialog.match(/purpose: PROP_STRUCTURE_SHEET_PURPOSE/g) ?? []).length, 2, '产品重抽与道具重抽均带 H3 结构稿用途');
  assert.match(autoPrep, /purpose: PROP_STRUCTURE_SHEET_PURPOSE/);
  assert.match(autoPrep, /propStructureSheetPrompt/);
  assert.doesNotMatch(autoPrep + autoDialog, /propThreeViewPrompt|三视图参考图|仍可能调用 1 次三视图/);
  assert.match(autoDialog, /设计参考图（不是成片）/);
  assert.match(autoDialog, /autoCpBadge">设计参考图/);
  assert.match(css, /\.autoCpBadge\b/);
  assert.doesNotMatch(projectDialogs + autoDialog, /如为多视角|如包含多视角/);
  assert.match(projectDialogs, /H3 Image 生成，仅 1 次调用/);
  assert.match(projectDialogs, /不暗中额外扣费/);
  assert.match(projectDialogs, /需重新生成或导入一张 30 格结构设计稿/);
  assert.match(projectDialogs, /<details className="cm-more cm-inlineScope">[\s\S]*?本机结构稿建模：不调用付费建模模型[\s\S]*?<\/details>/, '冗长引擎引导收合在费用与调用范围详情内');
  assert.doesNotMatch(projectDialogs + autoDialog + autoPrep + automatic, /24 格结构设计稿|4 列×6 行|4列×6行/, '自动筹备与弹窗不残留旧 24 格硬编码');
  assert.doesNotMatch(projectDialogs + autoDialog, /propThreeViewPrompt/);
  const prompt = propStructureSheetPrompt('拖把');
  assert.match(prompt, /结构设计稿/);
  assert.doesNotMatch(prompt, /如为多视角/);
});

test('旧工程与默认 propEngine：未指定时保留可动参数（code 引擎），道具新图仍为结构设计稿且不走本机重建', async () => {
  const project = baseProject();
  const calls: Call[] = [];
  let seq = 0;
  const sceneSrc = SCENE_SRC;
  const codeCall = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === 'library.list.all') return { revision: 0, assets: [] };
    if (method === 'library.save.one') return { revision: 1, assets: [params.asset] };
    if (method === 'media.image.generate') {
      seq += 1;
      const prompt = String(params.prompt ?? '');
      if (/滚刷拖把/.test(prompt)) {
        assert.equal(params.purpose, PROP_STRUCTURE_SHEET_PURPOSE);
        assert.equal(prompt, propStructureSheetPrompt('滚刷拖把：长柄与可转动滚刷头'));
        assert.match(prompt, /结构设计稿/);
        assert.equal('reference' in params, false, '不混入旧图或人物参考');
      } else {
        assert.equal('purpose' in params, false, '非道具生图不携带结构设计稿用途');
        assert.doesNotMatch(prompt, /结构设计稿/, '场景提示不被道具结构稿污染');
      }
      return { id: digest(String(seq)), prompt, model: 'img-model' };
    }
    if (method === 'model.generate.one') return { parts: [], base: { src: sceneSrc } };
    if (method === 'scene.build.one') return { src: digest('5') };
    if (method === 'model.list.all') return { revision: 0, assets: [] };
    if (method === 'model.save.one') return { revision: 1, assets: [params.asset] };
    throw new Error('意外调用：' + method);
  }) as unknown as Parameters<typeof runAutoWorkflowPrep>[5];
  const legacy = stageOptions();
  delete (legacy as { propEngine?: unknown }).propEngine;
  const { result } = await run(project, legacy, codeCall);
  ProjectSchema.parse(result);
  assert.equal(calls.some((c) => c.method === 'model.reconstruct.status'), false);
  assert.equal(calls.some((c) => c.method === 'model.reconstruct.one'), false);
  const propModelCall = calls.find((c) => c.method === 'model.generate.one' && /滚刷拖把/.test(String(c.params.prompt)));
  assert.ok(propModelCall, '默认保留可动参数走 AI 场景图 3D');
  assert.equal(propModelCall!.params.subject, 'prop');
});

test('本机静态道具：旧三文件不算新设计稿来源，重新生成结构设计稿后按 sheet 建模', async () => {
  const project = baseProject();
  const scope = `s:${project.id}`;
  const FRONT = digest('7');
  const LEFT = digest('8');
  const BACK = digest('a');
  const seeded: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '滚刷拖把', description: '长柄与可转动滚刷头',
    color: '#9c8b76', model: 'young', series: scope, detail: 'high', assetRole: 'prop', heightM: 0.45,
    portrait: { id: FRONT, model: 'img-model', brief: '长柄与可转动滚刷头' },
    propReconstruction: { views: { front: FRONT, left: LEFT, back: BACK }, detail: 'high' },
  };
  const { state, call } = propMock([sceneAsset(project), seeded]);
  const { result } = await run(project, stageOptions({ propEngine: 'visual-hull' }), call);
  ProjectSchema.parse(result);
  assert.equal(state.calls.filter((c) => c.method === 'media.image.generate').length, 1, '旧正/左/背三文件不算合格来源，需重新生成 1 张结构设计稿');
  const rec = state.calls.find((c) => c.method === 'model.reconstruct.one')!;
  assert.deepEqual(rec.params, {
    engine: 'visual-hull', detail: 'high', heightM: 0.45,
    views: { sheet: SHEET },
  });
  const prop = state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.deepEqual(prop.propReconstruction, {
    views: { sheet: SHEET }, detail: 'high',
    result: { src: NEW_SRC, engine: 'visual-hull', triangles: 1234, iou: { front: 0.8, left: 0.7, back: 0.6 }, warnings: ['静态网格不包含关节绑定'] },
  });
  assert.equal(prop.portrait?.id, SHEET, '新结构设计稿作为展示图');
  assert.equal(prop.design, undefined);
  assert.equal(isThreeViewReconstructedProp(prop), true);
  assert.equal(propSheetQualified(prop, FRONT), false, '旧三文件来源不再算合格结构稿');
  assert.equal(propSheetQualified(prop, SHEET), true);
});

test('本机静态道具：同项目已有其它引擎模型时按资产复用，不当作本次重建、不删资产、不额外生图', async () => {
  const project = baseProject();
  const scope = `s:${project.id}`;
  const PRIOR = digest('8');
  const prior: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '滚刷拖把', description: '长柄与可转动滚刷头',
    color: '#9c8b76', model: 'young', series: scope, detail: 'high', assetRole: 'prop', heightM: 0.45,
    portrait: { id: SHEET, model: 'img-model', brief: '长柄与可转动滚刷头' },
    modelSrc: PRIOR,
    propReconstruction: {
      views: { sheet: SHEET }, detail: 'high',
      result: { src: PRIOR, engine: 'hunyuan3d-2mv', triangles: 900, iou: { front: 0.7, left: 0.7, back: 0.7 }, warnings: [] },
    },
  };
  const { state, call } = propMock([sceneAsset(project), prior]);
  const { result, steps } = await run(project, stageOptions({ propEngine: 'pixal3d-mv' }), call);
  ProjectSchema.parse(result);
  assert.deepEqual(state.calls.map((c) => c.method), ['library.list.all'], '切换引擎不自动删除、重建或额外生图');
  const prop = state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(prop.id, prior.id);
  assert.equal(prop.modelSrc, PRIOR);
  assert.equal(prop.propReconstruction?.result?.engine, 'hunyuan3d-2mv');
  assert.equal(prop.design, undefined);
  assert.ok(steps.some((s) => /按既有资产复用道具/.test(s) && /已有模型来自/.test(s) && /不视为本次结构设计稿解算结果/.test(s)));
});

test('道具改回可动参数重建时清除结构设计稿解算来源，不误标为结构稿建模', async () => {
  const project = baseProject();
  const scope = `s:${project.id}`;
  const prior: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '滚刷拖把', description: '长柄与可转动滚刷头',
    color: '#9c8b76', model: 'young', series: scope, detail: 'low', assetRole: 'prop', heightM: 0.45,
    portrait: { id: SHEET, model: 'img-model', brief: '长柄与可转动滚刷头' },
    modelSrc: digest('6'),
    propReconstruction: {
      views: { sheet: SHEET }, detail: 'low',
      result: { src: digest('6'), engine: 'visual-hull', triangles: 500, iou: { front: 0.6, left: 0.6, back: 0.6 }, warnings: [] },
    },
  };
  const { state, call } = propMock([sceneAsset(project), prior]);
  const { result } = await run(project, stageOptions({ propEngine: 'code' }), call);
  ProjectSchema.parse(result);
  assert.equal(state.calls.filter((c) => c.method === 'media.image.generate').length, 0, '复用已有结构设计稿图片，不重复付费生图');
  assert.ok(state.calls.some((c) => c.method === 'model.generate.one'));
  const prop = state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(prop.id, prior.id);
  assert.equal(prop.assetRole, 'prop');
  assert.equal(prop.design, undefined);
  assert.equal(prop.propReconstruction, undefined);
  assert.equal(prop.modelSrc, digest('5'));
  assert.equal(isThreeViewReconstructedProp(prop), false);
  assert.equal(propSheetQualified(prop), false);
});

test('道具不复用人物 design 字段：旧设计图与模型不能冒充结构设计稿解算来源', async () => {
  const project = baseProject();
  const scope = `s:${project.id}`;
  const legacy: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '滚刷拖把', description: '长柄与可转动滚刷头',
    color: '#9c8b76', model: 'young', series: scope, detail: 'high', assetRole: 'prop', heightM: 0.45,
    portrait: { id: digest('7'), model: 'img-model', brief: '长柄与可转动滚刷头' },
    design: { sheet: digest('7'), look: 1, style: 'casual', detail: 'high', src: digest('6') },
    modelSrc: digest('6'),
  };
  const { state, call } = propMock([sceneAsset(project), legacy]);
  await run(project, stageOptions({ propEngine: 'visual-hull' }), call);
  const prop = state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(propSheetQualified(prop, digest('7')), false);
  assert.equal(isThreeViewReconstructedProp(prop), false);
  assert.deepEqual(state.calls.map((c) => c.method), ['library.list.all'], '已有模型按资产复用，不重算也不生图');
});

test('本机静态道具：换精细度沿用同一资产 id 与已有结构设计稿来源，不重复生图，按新档重建', async () => {
  const project = baseProject();
  const scope = `s:${project.id}`;
  const prior: LibraryAsset = {
    id: crypto.randomUUID(), kind: 'character', name: '滚刷拖把', description: '长柄与可转动滚刷头',
    color: '#9c8b76', model: 'young', series: scope, detail: 'low', assetRole: 'prop', heightM: 0.45,
    portrait: { id: SHEET, model: 'img-model', brief: '长柄与可转动滚刷头' },
    propReconstruction: { views: { sheet: SHEET }, detail: 'low' },
  };
  const { state, call } = propMock([sceneAsset(project), prior]);
  const { result } = await run(project, stageOptions({ propEngine: 'hunyuan3d-2mv' }), call);
  ProjectSchema.parse(result);
  assert.equal(state.calls.filter((c) => c.method === 'media.image.generate').length, 0, '已有结构设计稿来源不重复付费生图');
  assert.equal(state.calls.filter((c) => c.method === 'model.reconstruct.one').length, 1);
  const rec = state.calls.find((c) => c.method === 'model.reconstruct.one')!;
  assert.deepEqual(rec.params, { engine: 'hunyuan3d-2mv', detail: 'high', heightM: 0.45, views: { sheet: SHEET } });
  const prop = state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(prop.id, prior.id);
  assert.equal(prop.assetRole, 'prop');
  assert.equal(prop.design, undefined);
  assert.deepEqual(prop.propReconstruction, {
    views: { sheet: SHEET }, detail: 'high',
    result: { src: NEW_SRC, engine: 'hunyuan3d-2mv', triangles: 1234, iou: { front: 0.8, left: 0.7, back: 0.6 }, warnings: ['静态网格不包含关节绑定'] },
  });
  assert.equal(prop.modelSrc, NEW_SRC);
  assert.equal(isThreeViewReconstructedProp(prop), true);
});
