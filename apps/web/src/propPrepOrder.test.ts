import assert from 'node:assert/strict';
import test from 'node:test';
import { LibrarySchema, makeProject, ProjectSchema, type LibraryAsset, type Project } from '@vmaker/shared';
import { runAutoWorkflowPrep } from './autoPrep';
import type { StageWorkflowOptions } from './stageBrief';

function digest(ch: string): string {
  return ch.repeat(64);
}
const SHEET = digest('1');

type Call = { method: string; params: Record<string, unknown> };

function baseProject(): Project {
  return makeProject('道具预检与排队测试', '第一句。第二句。');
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

const autoMusic = { provider: 'official' as const, prompt: '暖光民谣', lyrics: '第一句歌词\n第二句歌词' };

function sceneAsset(project: Project): LibraryAsset {
  return {
    id: crypto.randomUUID(), kind: 'scene', name: '雨夜车站',
    description: '霓虹灯与湿润站台', color: '#65dbc2', model: 'city',
    series: `s:${project.id}`, detail: 'high',
    image: { id: digest('3'), model: 'img-model', brief: '霓虹灯与湿润站台' },
    modelSrc: digest('5'),
  };
}

function propAsset(project: Project, name: string, sheet: string): LibraryAsset {
  return {
    id: crypto.randomUUID(), kind: 'character', name, description: '长柄与可转动滚刷头',
    color: '#9c8b76', model: 'young', series: `s:${project.id}`, detail: 'high',
    assetRole: 'prop', heightM: 0.45,
    portrait: { id: sheet, model: 'img-model', brief: '长柄与可转动滚刷头' },
    propReconstruction: { views: { sheet }, detail: 'high' },
  };
}

function modeledProp(project: Project, name: string, modelSrc: string): LibraryAsset {
  return {
    id: crypto.randomUUID(), kind: 'character', name, description: '长柄与可转动滚刷头',
    color: '#9c8b76', model: 'young', series: `s:${project.id}`, detail: 'high',
    assetRole: 'prop', heightM: 0.45,
    portrait: { id: digest('7'), model: 'img-model', brief: '长柄与可转动滚刷头' },
    modelSrc,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await delay(2);
  }
  throw new Error('等待超时：' + label);
}

function makeCall(seed: LibraryAsset[], opts: {
  available?: boolean;
  reconstruct?: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  imageId?: string;
} = {}) {
  const state = { assets: [...seed], revision: seed.length, calls: [] as Call[] };
  const call = (async (method: string, params: Record<string, unknown>) => {
    state.calls.push({ method, params });
    if (method === 'library.list.all') return { revision: state.revision, assets: state.assets };
    if (method === 'library.save.one') {
      if (params.revision !== state.revision) throw new Error('CONFLICT: 素材库已更新');
      const asset = params.asset as LibraryAsset;
      const parsed = LibrarySchema.parse({
        revision: state.revision + 1,
        assets: [...state.assets.filter((a) => a.id !== asset.id), asset],
      });
      state.assets = parsed.assets;
      state.revision = parsed.revision;
      return { revision: state.revision, assets: state.assets };
    }
    if (method === 'model.reconstruct.status') {
      const ok = opts.available !== false;
      return {
        engines: {
          'pixal3d-mv': { available: ok, ...(ok ? {} : { reason: '缺少 Pixal3D 源码' }) },
          'hunyuan3d-2mv': { available: ok, ...(ok ? {} : { reason: '缺少权重' }) },
          'visual-hull': { available: ok, ...(ok ? {} : { reason: '缺少视觉外壳依赖' }) },
        },
      };
    }
    if (method === 'model.reconstruct.one') {
      if (opts.reconstruct) return opts.reconstruct(params);
      return {
        src: digest('9'), engine: params.engine, triangles: 1234,
        iou: { front: 0.8, left: 0.7, back: 0.6 }, warnings: [],
      };
    }
    if (method === 'media.music.generate') return { src: digest('a'), sourceFrames: 300, model: 'local' };
    if (method === 'audio.list.all') return { revision: 0, assets: [] };
    if (method === 'audio.save.one') return { revision: 1, assets: [] };
    if (method === 'media.image.generate') return { id: opts.imageId ?? SHEET, prompt: String(params.prompt ?? ''), model: 'img-model' };
    if (method === 'model.generate.one') return { parts: [], base: { src: digest('5') } };
    if (method === 'scene.build.one') return { src: digest('5') };
    if (method === 'model.list.all') return { revision: 0, assets: [] };
    if (method === 'model.save.one') return { revision: 1, assets: [params.asset] };
    throw new Error('意外调用：' + method);
  }) as unknown as Parameters<typeof runAutoWorkflowPrep>[5];
  return { state, call };
}

async function run(project: Project, options: StageWorkflowOptions, call: Parameters<typeof runAutoWorkflowPrep>[5], signal = new AbortController().signal) {
  const persisted: string[] = [];
  const result = await runAutoWorkflowPrep(
    project, options, signal, () => {},
    async (next, label) => { persisted.push(label); return { ...next, revision: next.revision + 1 }; },
    call,
  );
  return { result, persisted };
}

test('自动生歌前预检静态道具引擎：引擎不可用时先阻止，不调用音乐或生图', async () => {
  const project = baseProject();
  const { state, call } = makeCall([sceneAsset(project)], { available: false });
  await assert.rejects(
    run(project, stageOptions({ propEngine: 'hunyuan3d-2mv', autoMusic }), call),
    /本机道具重建引擎.*不可用.*已阻止道具生成/,
  );
  assert.deepEqual(state.calls.map((c) => c.method), ['library.list.all', 'model.reconstruct.status']);
  assert.deepEqual(state.calls[1]!.params, {});
  assert.equal(state.calls.some((c) => c.method === 'media.music.generate'), false, '未调用付费生歌');
  assert.equal(state.calls.some((c) => c.method === 'media.image.generate'), false, '未调用付费生图');
  assert.equal(state.calls.some((c) => c.method === 'model.reconstruct.one'), false);
  assert.equal(state.calls.some((c) => c.method === 'library.save.one'), false, '只读预检不写库');
});

test('自动生歌前预检：已建模道具按资产复用，不要求本机引擎可用，音乐照常生成', async () => {
  const project = baseProject();
  const prior = modeledProp(project, '滚刷拖把', digest('6'));
  const { state, call } = makeCall([sceneAsset(project), prior], { available: false });
  const { result } = await run(project, stageOptions({ propEngine: 'visual-hull', autoMusic }), call);
  ProjectSchema.parse(result);
  assert.equal(state.calls.filter((c) => c.method === 'library.list.all').length, 1, '只读库只读一次');
  assert.equal(state.calls.some((c) => c.method === 'model.reconstruct.status'), false, '已有模型不要求安装引擎');
  assert.equal(state.calls.some((c) => c.method === 'media.image.generate'), false);
  assert.equal(state.calls.some((c) => c.method === 'model.reconstruct.one'), false);
  assert.equal(state.calls.filter((c) => c.method === 'media.music.generate').length, 1);
  assert.equal(result.sounds?.length, 1);
  const prop = state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(prop.modelSrc, digest('6'));
  assert.ok(result.shots.every((s) => (s.cinema?.characterAssets ?? []).some((a) => a.name === '滚刷拖把' && a.modelSrc === digest('6'))));
});

test('静态道具自动生歌：引擎预检只做一次且先于音乐，素材库只读一次、revision 正常递增', async () => {
  const project = baseProject();
  const { state, call } = makeCall([sceneAsset(project)], { available: true });
  const { result } = await run(project, stageOptions({ propEngine: 'hunyuan3d-2mv', autoMusic }), call);
  ProjectSchema.parse(result);
  const methods = state.calls.map((c) => c.method);
  const statusIdx = methods.indexOf('model.reconstruct.status');
  const musicIdx = methods.indexOf('media.music.generate');
  const imageIdx = methods.indexOf('media.image.generate');
  const recIdx = methods.indexOf('model.reconstruct.one');
  assert.equal(methods.filter((m) => m === 'library.list.all').length, 1, '只读库不重复请求');
  assert.equal(methods.filter((m) => m === 'model.reconstruct.status').length, 1, '不重复预检');
  assert.ok(statusIdx >= 0 && statusIdx < musicIdx && musicIdx < imageIdx && imageIdx < recIdx, '状态→音乐→生图→本机重建');
  const saves = state.calls.filter((c) => c.method === 'library.save.one');
  assert.deepEqual(saves.map((c) => c.params.revision), [1, 2], '复用预检读到的 revision 连续写入');
  const prop = state.assets.find((a) => a.kind === 'character' && a.name === '滚刷拖把') as Extract<LibraryAsset, { kind: 'character' }>;
  assert.equal(prop.modelSrc, digest('9'));
  assert.equal(result.sounds?.length, 1);
});

test('可动参数道具与非静态引擎路径不增加预检调用也不改变生歌顺序', async () => {
  const project = baseProject();
  const { state, call } = makeCall([]);
  const { result } = await run(project, stageOptions({ propEngine: 'code', autoMusic }), call);
  ProjectSchema.parse(result);
  const methods = state.calls.map((c) => c.method);
  assert.equal(methods[0], 'media.music.generate', '音乐仍先于布景筹备');
  assert.ok(methods.indexOf('library.list.all') > 0);
  assert.equal(methods.some((m) => m === 'model.reconstruct.status'), false);
  assert.equal(methods.some((m) => m === 'model.reconstruct.one'), false);
});

test('同批次两项道具重建串行执行：同时在途不超过 1，其它画面流程仍并发收尾', async () => {
  const project = baseProject();
  const brief = '场景 雨夜车站：霓虹灯与湿润站台\n道具 滚刷拖把 0.45：长柄与可转动滚刷头\n道具 平板拖把 0.45：方头可转动拖把';
  const seed = [sceneAsset(project), propAsset(project, '滚刷拖把', digest('7')), propAsset(project, '平板拖把', digest('8'))];
  const gates: Array<{ params: Record<string, unknown>; gate: ReturnType<typeof deferred<Record<string, unknown>>> }> = [];
  let active = 0;
  let maxActive = 0;
  const { state, call } = makeCall(seed, {
    reconstruct: (params) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const gate = deferred<Record<string, unknown>>();
      gates.push({ params, gate });
      return gate.promise.then(
        (value) => { active -= 1; return value; },
        (err) => { active -= 1; throw err; },
      );
    },
  });
  const persisted: string[] = [];
  const runPromise = runAutoWorkflowPrep(
    project, stageOptions({ propEngine: 'visual-hull', stageBrief: brief }), new AbortController().signal, () => {},
    async (next, label) => { persisted.push(label); return { ...next, revision: next.revision + 1 }; },
    call,
  );
  await waitFor(() => gates.length === 1
    && persisted.filter((label) => /^设计参考图/.test(label)).length >= 2, '首个重建启动且第二项进入排队');
  await delay(30);
  assert.equal(gates.length, 1, '第二个道具在队列等待，不并发发起重建');
  assert.equal(maxActive, 1);
  gates[0]!.gate.resolve({
    src: digest('9'), engine: gates[0]!.params.engine, triangles: 100,
    iou: { front: 0.8, left: 0.8, back: 0.8 }, warnings: [],
  });
  await waitFor(() => gates.length === 2, '第二个重建接续启动');
  assert.equal(maxActive, 1, '同一任务内 model.reconstruct.one 同时在途始终为 1');
  gates[1]!.gate.resolve({
    src: digest('c'), engine: gates[1]!.params.engine, triangles: 120,
    iou: { front: 0.8, left: 0.8, back: 0.8 }, warnings: [],
  });
  const result = await runPromise;
  ProjectSchema.parse(result);
  const models = state.assets
    .filter((a): a is Extract<LibraryAsset, { kind: 'character' }> => a.kind === 'character' && a.assetRole === 'prop')
    .map((a) => a.modelSrc);
  assert.deepEqual(new Set(models), new Set([digest('9'), digest('c')]));
});

test('排队中的静态重建在前序失败后不再启动，避免重复请求与 BUSY', async () => {
  const project = baseProject();
  const brief = '场景 雨夜车站：霓虹灯与湿润站台\n道具 滚刷拖把 0.45：长柄与可转动滚刷头\n道具 平板拖把 0.45：方头可转动拖把';
  const seed = [sceneAsset(project), propAsset(project, '滚刷拖把', digest('7')), propAsset(project, '平板拖把', digest('8'))];
  let reconstructCalls = 0;
  const firstGate = deferred<Record<string, unknown>>();
  const { state, call } = makeCall(seed, {
    reconstruct: () => {
      reconstructCalls += 1;
      return firstGate.promise;
    },
  });
  const persisted: string[] = [];
  const runPromise = runAutoWorkflowPrep(
    project, stageOptions({ propEngine: 'visual-hull', stageBrief: brief }), new AbortController().signal, () => {},
    async (next, label) => { persisted.push(label); return { ...next, revision: next.revision + 1 }; },
    call,
  );
  await waitFor(() => state.calls.some((c) => c.method === 'model.reconstruct.one')
    && persisted.filter((label) => /^设计参考图/.test(label)).length >= 2, '两项道具都进入排队');
  firstGate.reject(new Error('道具重建失败：网格生成异常'));
  await assert.rejects(runPromise, /道具重建失败/);
  assert.equal(reconstructCalls, 1, '失败后不启动队列内待处理模型');
});

test('取消后排队中的静态重建不再启动', async () => {
  const project = baseProject();
  const brief = '场景 雨夜车站：霓虹灯与湿润站台\n道具 滚刷拖把 0.45：长柄与可转动滚刷头\n道具 平板拖把 0.45：方头可转动拖把';
  const seed = [sceneAsset(project), propAsset(project, '滚刷拖把', digest('7')), propAsset(project, '平板拖把', digest('8'))];
  let reconstructCalls = 0;
  const firstGate = deferred<Record<string, unknown>>();
  const { state, call } = makeCall(seed, {
    reconstruct: () => {
      reconstructCalls += 1;
      return firstGate.promise;
    },
  });
  const controller = new AbortController();
  const persisted: string[] = [];
  const runPromise = runAutoWorkflowPrep(
    project, stageOptions({ propEngine: 'visual-hull', stageBrief: brief }), controller.signal, () => {},
    async (next, label) => { persisted.push(label); return { ...next, revision: next.revision + 1 }; },
    call,
  );
  await waitFor(() => state.calls.some((c) => c.method === 'model.reconstruct.one')
    && persisted.filter((label) => /^设计参考图/.test(label)).length >= 2, '两项道具都进入排队');
  controller.abort();
  firstGate.reject(new DOMException('已取消', 'AbortError'));
  await assert.rejects(runPromise, (err: unknown) => err instanceof Error
    && (err.name === 'AbortError' || /取消/.test(err.message)));
  assert.equal(reconstructCalls, 1, '取消后不启动队列内待处理模型');
});
