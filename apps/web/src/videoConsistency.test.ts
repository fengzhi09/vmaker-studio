import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeProject,
  ProjectSchema,
  type AnimationAsset,
  type ImageAsset,
  type LibraryAsset,
  type Project,
  type VoiceAsset,
} from '@vmaker/shared';
import { planAutomatic, runAutomatic } from './automatic';
import { defaultPrompt, videoPrompt } from './generation';
import { generateCandidate } from './shotCreation';
import { planVideoConsistency } from './videoConsistency';

type CharAsset = Extract<LibraryAsset, { kind: 'character' }>;
type CallRecord = { method: string; params: Record<string, unknown> };

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const HEX_S = '9'.repeat(64);

function makeChar(idSuffix: string, name: string, portraitId?: string): CharAsset {
  return {
    id: `5a11cc00-0000-4000-8000-${idSuffix.padStart(12, '0')}`,
    kind: 'character',
    name,
    model: 'man',
    color: '#28454f',
    description: `${name}，深青灰防风夹克，浓密胡茬`,
    ...(portraitId ? { portrait: { id: portraitId, brief: `${name}定妆照`, model: 'MiniMax-H3-Image' } } : {}),
  };
}

function makeFakeRpc(initial: Project) {
  let stored = initial;
  let imgSeq = 0;
  let vidSeq = 0;
  let voiceSeq = 0;
  const calls: CallRecord[] = [];
  const call = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === 'media.ai.status') {
      return { image: 'MiniMax-H3-Image', tts: 'speech-2.8-hd', reason: 'MiniMax-M3.1-Flash' };
    }
    if (method === 'media.image.generate') {
      imgSeq += 1;
      const asset: ImageAsset = {
        id: '1' + imgSeq.toString(16).padStart(63, '0'),
        prompt: String(params.prompt ?? ''),
        model: 'MiniMax-H3-Image',
      };
      return asset;
    }
    if (method === 'media.video.generate') {
      vidSeq += 1;
      const asset: AnimationAsset = {
        id: '3' + vidSeq.toString(16).padStart(63, '0'),
        frames: Number(params.frames ?? 180),
        model: 'MiniMax-Hailuo-2.3',
        prompt: String(params.prompt ?? ''),
      };
      return asset;
    }
    if (method === 'media.voice.generate') {
      voiceSeq += 1;
      const asset: VoiceAsset = {
        id: '2' + voiceSeq.toString(16).padStart(63, '0'),
        text: String(params.text ?? ''),
        voice: String(params.voice ?? 'male-qn-qingse'),
        speed: Number(params.speed ?? 1),
        frames: 90,
        model: 'speech-2.8-hd',
      };
      return asset;
    }
    if (method === 'project.save.one') {
      const next = params.project as Project;
      assert.equal(next.revision, stored.revision);
      ProjectSchema.parse(next);
      stored = { ...next, revision: stored.revision + 1 };
      return stored;
    }
    throw new Error('unexpected rpc: ' + method);
  }) as unknown as NonNullable<Parameters<typeof runAutomatic>[4]>;
  return { call, calls, getStored: () => stored };
}

test('视频镜头缺少人物参考图时：先生成人物参考图并同步到后续镜头，再出首帧图，最后调用视频模型', async () => {
  const base = makeProject('夏雨夜宿', '推开木门避雨。\n走到前台问价。');
  const chen = makeChar('1', '陈川');
  const project: Project = {
    ...base,
    shots: base.shots.map((s) => ({
      ...s,
      form: 'video',
      cinema: { characterAsset: chen, sceneReference: HEX_S },
    })),
  };

  // 两镜共用同一位无参考图的角色：预计先生成 1 次人物参考图 + 2 次首帧图 + 2 次视频
  const plan = planVideoConsistency(project.shots);
  assert.deepEqual(plan, {
    videoCalls: 2,
    charRefCalls: 1,
    charRefNames: ['陈川'],
    keyframeCalls: 2,
    reusedKeyframes: 0,
    totalImageCalls: 3,
  });

  const mock = makeFakeRpc(project);
  const steps: string[] = [];
  const afterShot1 = await generateCandidate(project, 0, new AbortController().signal, undefined, {
    call: mock.call,
    onStep: (label) => steps.push(label),
    syncLibrary: false,
  });

  // 第 1 镜调用顺序：人物参考图 -> 首帧图(带人物参考图+场景参考图) -> 视频模型(带首帧图)
  assert.deepEqual(mock.calls.map((c) => c.method), [
    'media.image.generate',
    'media.image.generate',
    'media.video.generate',
  ]);
  const charRefId = '1' + '1'.padStart(63, '0');
  const keyframe1Id = '1' + '2'.padStart(63, '0');
  assert.match(String(mock.calls[0].params.prompt), /定妆参考图.*陈川/);
  assert.equal(mock.calls[0].params.reference, undefined);
  assert.equal(mock.calls[1].params.reference, charRefId);
  assert.equal(mock.calls[1].params.sceneReference, HEX_S);
  assert.equal(mock.calls[2].params.firstFrame, keyframe1Id);
  assert.doesNotMatch(String(mock.calls[2].params.prompt), /图1|单幅定格/);

  // 生成的人物参考图已同步写回第 1 镜和第 2 镜，且首帧图保留在候选里
  assert.equal(afterShot1.shots[0].cinema?.reference, charRefId);
  assert.equal(afterShot1.shots[0].cinema?.characterAsset?.portrait?.id, charRefId);
  assert.equal(afterShot1.shots[1].cinema?.reference, charRefId);
  assert.equal(afterShot1.shots[1].cinema?.characterAsset?.portrait?.id, charRefId);
  assert.ok(afterShot1.shots[0].choices.some((c) => c.image?.id === keyframe1Id));
  assert.equal(afterShot1.shots[0].choices[afterShot1.shots[0].selected].animation?.model, 'MiniMax-Hailuo-2.3');
  assert.match(steps[0], /人物参考图/);
  assert.match(steps[1], /首帧图/);
  assert.match(steps[2], /视频模型/);

  // 第 2 镜复用第 1 镜的人物参考图，不再重复生人物定妆图
  const afterShot2 = await generateCandidate(afterShot1, 1, new AbortController().signal, undefined, {
    call: mock.call,
    syncLibrary: false,
  });
  assert.deepEqual(mock.calls.slice(3).map((c) => c.method), [
    'media.image.generate',
    'media.video.generate',
  ]);
  const keyframe2Id = '1' + '3'.padStart(63, '0');
  assert.equal(mock.calls[3].params.reference, charRefId);
  assert.equal(mock.calls[3].params.sceneReference, HEX_S);
  assert.equal(mock.calls[4].params.firstFrame, keyframe2Id);
  assert.equal(afterShot2.shots[1].choices[afterShot2.shots[1].selected].animation?.model, 'MiniMax-Hailuo-2.3');
});

test('多角色同框视频镜头：补齐缺失角色的参考图，并将全部角色参考图与场景图一并用于首帧生图', async () => {
  const base = makeProject('双人同框', '男女主并肩进店。');
  const chen = makeChar('1', '陈川', HEX_A);
  const lin = makeChar('2', '林夏'); // 缺少人物参考图
  const project: Project = {
    ...base,
    shots: [{
      ...base.shots[0],
      form: 'video',
      cinema: {
        characterAsset: chen,
        characterAssets: [chen, lin],
        reference: HEX_A,
        sceneReference: HEX_S,
      },
    }],
  };

  const mock = makeFakeRpc(project);
  const result = await generateCandidate(project, 0, new AbortController().signal, undefined, {
    call: mock.call,
    syncLibrary: false,
  });

  assert.deepEqual(mock.calls.map((c) => c.method), [
    'media.image.generate', // 补齐林夏人物参考图
    'media.image.generate', // 双角色参考图 + 场景图合成首帧图
    'media.video.generate', // 以首帧图调用视频模型
  ]);
  const linRefId = '1' + '1'.padStart(63, '0');
  const kfId = '1' + '2'.padStart(63, '0');
  assert.match(String(mock.calls[0].params.prompt), /林夏/);
  assert.equal(mock.calls[1].params.reference, HEX_A);
  assert.deepEqual(mock.calls[1].params.characterReferences, [HEX_A, linRefId]);
  assert.equal(mock.calls[1].params.sceneReference, HEX_S);
  assert.match(String(mock.calls[1].params.prompt), /图1至图2依次参考各角色.*图3参考场景/);
  assert.equal(mock.calls[2].params.firstFrame, kfId);
  assert.equal(result.shots[0].cinema?.characterAssets?.[1].portrait?.id, linRefId);
});

test('视频镜头若已有本镜定格画面，直接复用为首帧调用视频模型，不重复生图', async () => {
  const base = makeProject('复用首帧', '推门走进温暖大厅。');
  const existingImg: ImageAsset = { id: HEX_B, prompt: '已有首帧图', model: 'MiniMax-H3-Image' };
  const project: Project = {
    ...base,
    shots: [{
      ...base.shots[0],
      form: 'video',
      cinema: { characterAsset: makeChar('1', '陈川'), sceneReference: HEX_S },
      choices: [{ ...base.shots[0].placed, image: existingImg }],
      selected: 0,
      placed: { ...base.shots[0].placed, image: existingImg },
    }],
  };

  const plan = planVideoConsistency(project.shots);
  assert.equal(plan.charRefCalls, 0);
  assert.equal(plan.keyframeCalls, 0);
  assert.equal(plan.reusedKeyframes, 1);

  const mock = makeFakeRpc(project);
  await generateCandidate(project, 0, new AbortController().signal, undefined, {
    call: mock.call,
    syncLibrary: false,
  });
  assert.deepEqual(mock.calls.map((c) => c.method), ['media.video.generate']);
  assert.equal(mock.calls[0].params.firstFrame, HEX_B);
});

test('自动制作视频分镜：按说话角色先生成并持久化人物参考图，再逐镜出首帧图与视频，旁白不误生成人物图', async () => {
  const base = makeProject('自动视频一致性', '老板娘有空房吗？\n雨越下越大了。\n我们上楼看看吧。');
  const project: Project = {
    ...base,
    revision: 0,
    shots: [
      { ...base.shots[0], form: 'video', speaker: '陈川' },
      { ...base.shots[1], form: 'video', speaker: '旁白' },
      { ...base.shots[2], form: 'video', speaker: '陈川' },
    ],
  };

  const plan = planAutomatic(project);
  assert.equal(plan.videos, 3);
  assert.equal(plan.videoCharRefs, 1);
  assert.equal(plan.videoKeyframes, 2);
  assert.equal(plan.videoPrepImages, 3);

  const mock = makeFakeRpc(project);
  const final = await runAutomatic(
    project,
    new AbortController().signal,
    () => {},
    () => {},
    mock.call,
  );

  // Shot 1: 人物参考图(陈川) -> save -> 首帧图1 -> 视频1 -> save -> 配音1 -> save
  // Shot 2 (旁白): 直接视频2 -> save -> 配音2 -> save
  // Shot 3 (陈川): 复用陈川人物参考图 -> 首帧图3 -> 视频3 -> save -> 配音3 -> save
  const imgCalls = mock.calls.filter((c) => c.method === 'media.image.generate');
  const vidCalls = mock.calls.filter((c) => c.method === 'media.video.generate');
  assert.equal(imgCalls.length, 3);
  assert.equal(vidCalls.length, 3);

  const charRefId = '1' + '1'.padStart(63, '0');
  const kf1Id = '1' + '2'.padStart(63, '0');
  const kf3Id = '1' + '3'.padStart(63, '0');
  assert.match(String(imgCalls[0].params.prompt), /定妆参考图.*陈川/);
  assert.equal(imgCalls[1].params.reference, charRefId);
  assert.equal(imgCalls[2].params.reference, charRefId);

  assert.equal(vidCalls[0].params.firstFrame, kf1Id);
  assert.equal(vidCalls[1].params.firstFrame, undefined);
  assert.equal(vidCalls[2].params.firstFrame, kf3Id);

  assert.equal(final.shots[0].cinema?.reference, charRefId);
  assert.equal(final.shots[1].cinema?.reference, undefined);
  assert.equal(final.shots[2].cinema?.reference, charRefId);
});

test('视频模型未授权时先拦下不空耗生图；提示词自动去重；自动配音复用角色默认音色', async () => {
  const base = makeProject('预检与去重', '老板娘你好，雨太大没法骑车了，还有双人房吗？');
  const zhou: CharAsset = {
    ...makeChar('9', '周姐', HEX_A),
    voice: 'female-yujie',
    speed: 1.1,
  };
  const shot = {
    ...base.shots[0],
    form: 'video' as const,
    speaker: '周姐',
    draft: { title: '周姐 · 栖湖旅店木质前台', caption: '老板娘你好，雨太大没法骑车了，还有双人房吗？' },
    placed: { ...base.shots[0].placed, title: '周姐 · 栖湖旅店木质前台', caption: '老板娘你好，雨太大没法骑车了，还有双人房吗？' },
    direction: '场景：栖湖旅店木质前台。周姐对白。老板娘你好，雨太大没法骑车了，还有双人房吗？',
    cinema: { characterAsset: zhou },
  };
  // 提示词不重复拼接已被 direction 包含的台词与场景
  const vp = videoPrompt(shot, undefined, false);
  const dp = defaultPrompt(shot, undefined);
  assert.equal(vp.split('还有双人房吗？').length - 1, 1);
  assert.equal(dp.split('还有双人房吗？').length - 1, 1);

  // 未配置视频模型时（status.video === ''），runAutomatic 必须先拦下且不发起任何生图请求
  const blockedCalls: string[] = [];
  const blockedRpc = (async (method: string) => {
    blockedCalls.push(method);
    if (method === 'media.ai.status') return { image: 'Qwen/Qwen-Image', tts: 'omnivoice', reason: '', video: '' };
    throw new Error('不应发起后续请求：' + method);
  }) as unknown as NonNullable<Parameters<typeof runAutomatic>[4]>;
  await assert.rejects(
    runAutomatic({ ...base, shots: [shot] }, new AbortController().signal, () => {}, () => {}, blockedRpc),
    /未配置 H3 \/ Hailuo 视频模型/,
  );
  assert.deepEqual(blockedCalls, ['media.ai.status']);

  // 已配置视频模型时，自动配音应复用角色周姐的默认音色和语速
  const project: Project = { ...base, shots: [shot] };
  const mock = makeFakeRpc(project);
  await runAutomatic(project, new AbortController().signal, () => {}, () => {}, mock.call);
  const voiceCall = mock.calls.find((c) => c.method === 'media.voice.generate');
  assert.ok(voiceCall);
  assert.equal(voiceCall.params.voice, 'female-yujie');
  assert.equal(voiceCall.params.speed, 1.1);
});
