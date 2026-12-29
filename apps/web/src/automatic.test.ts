import test from 'node:test';
import assert from 'node:assert/strict';
import { FPS, ProjectSchema, totalFrames, voiceState, makeProject, type ImageAsset, type Project, type Scene, type VoiceAsset } from '@vmaker/shared';
import { autoExportEnabled, exportNativeMp4, imagePrompt, planAutomatic, planExtensions, runAutomatic, UNIFIED_STAGE_CONCURRENCY, validateSavedProject } from './automatic';
import { defaultPrompt } from './generation';
import type { StageWorkflowOptions } from './stageBrief';

type Request = NonNullable<Parameters<typeof runAutomatic>[4]>;
type Call = { method: string; params: Record<string, unknown>; signal?: AbortSignal };
type Events = Array<{ project: Project; saved: boolean }>;
type Handlers = {
  status?: (p: Record<string, unknown>) => unknown;
  library?: (p: Record<string, unknown>) => unknown;
  image?: (p: Record<string, unknown>, n: number) => unknown;
  animation?: (p: Record<string, unknown>, opts?: { signal?: AbortSignal }) => unknown;
  voice?: (p: Record<string, unknown>, n: number, opts?: { signal?: AbortSignal }) => unknown;
  save?: (project: Project, n: number) => unknown;
};

function imageAsset(n: number, prompt: string): ImageAsset {
  return { id: '1' + n.toString(16).padStart(63, '0'), prompt, model: 'image-model' };
}

function voiceAsset(n: number, text: string, frames = 90): VoiceAsset {
  return { id: '2' + n.toString(16).padStart(63, '0'), text, voice: 'male-qn-qingse', speed: 1, frames, model: 'voice-model' };
}

function makeMock(initial: Project, hooks: Handlers = {}) {
  let stored = initial;
  let img = 0;
  let voice = 0;
  let saves = 0;
  const calls: Call[] = [];
  const request = (async (method: string, params: Record<string, unknown>, opts: { signal?: AbortSignal } = {}) => {
    calls.push({ method, params, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (method === 'media.ai.status') {
      return hooks.status ? await hooks.status(params) : { image: 'image-model', tts: 'voice-model', reason: 'reason-model' };
    }
    if (method === 'library.list.all') return hooks.library ? await hooks.library(params) : { revision: 1, assets: [] };
    if (method === 'media.animation.generate') return await hooks.animation?.(params, opts);
    if (method === 'media.image.generate') {
      img += 1;
      return hooks.image ? await hooks.image(params, img) : imageAsset(img, String(params.prompt ?? ''));
    }
    if (method === 'media.voice.generate') {
      voice += 1;
      return hooks.voice ? await hooks.voice(params, voice, opts) : voiceAsset(voice, String(params.text ?? ''));
    }
    if (method === 'project.save.one') {
      saves += 1;
      const next = (params as { project: Project }).project;
      if (hooks.save) return await hooks.save(next, saves);
      if (next.revision !== stored.revision) throw new Error('版本冲突：' + next.revision + ' 与 ' + stored.revision);
      ProjectSchema.parse(next);
      stored = { ...next, revision: stored.revision + 1 };
      return stored;
    }
    throw new Error('未知方法：' + method);
  }) as unknown as Request;
  return { request, calls, getStored: () => stored };
}

function sameScene(a: Scene, b: Scene): boolean {
  return (
    a.title === b.title && a.caption === b.caption && a.style === b.style && a.accent === b.accent &&
    (a.image?.id ?? '') === (b.image?.id ?? '') &&
    (a.image?.prompt ?? '') === (b.image?.prompt ?? '') &&
    (a.image?.model ?? '') === (b.image?.model ?? '')
  );
}

function readyShot(base: Project, index: number) {
  const shot = base.shots[index];
  return {
    ...shot,
    placed: { ...shot.placed, image: { id: 'a'.repeat(64), prompt: '旧图', model: 'image-model' } },
    voice: { id: 'f' + index.toString(16).padStart(63, '0'), text: shot.placed.caption, voice: 'male-qn-qingse', speed: 1, frames: shot.frames, model: 'voice-model' },
  };
}

test('正常两镜：按镜顺序生图、上片、配音，每次成功即保存', async () => {
  const base = makeProject('自动测试', '第一段正文。第二段正文。');
  assert.equal(base.shots.length, 2);
  const old0: Scene = { ...base.shots[0].placed, title: '上片标题一', caption: '上片正文一', style: 'night', accent: '#112233' };
  const old1: Scene = { ...base.shots[1].placed, title: '上片标题二', caption: '上片正文二', accent: '#445566' };
  const project: Project = {
    ...base,
    revision: 0,
    shots: [
      { ...base.shots[0], draft: { title: '草稿标题一', caption: '草稿正文一' }, placed: old0 },
      { ...base.shots[1], draft: { title: '草稿标题二', caption: '草稿正文二' }, placed: old1 },
    ],
  };
  assert.deepEqual(planAutomatic(project), { animations: 0, images: 2, voices: 2 });
  const mock = makeMock(project);
  const steps: string[] = [];
  const events: Events = [];
  const controller = new AbortController();
  const result = await runAutomatic(project, controller.signal, (l) => steps.push(l), (p, saved) => events.push({ project: p, saved }), mock.request);

  assert.deepEqual(mock.calls.map((c) => c.method), [
    'media.ai.status', 'media.image.generate', 'project.save.one', 'media.voice.generate', 'project.save.one',
    'media.image.generate', 'project.save.one', 'media.voice.generate', 'project.save.one',
  ]);
  assert.equal(steps.length, 5);
  assert.match(steps[1], /第 1 镜/);
  assert.match(steps[2], /第 1 镜/);
  assert.match(steps[3], /第 2 镜/);
  const imageCalls = mock.calls.filter((c) => c.method === 'media.image.generate');
  assert.deepEqual(imageCalls.map(c => c.params.usageContext), [
    { projectId: project.id, shot: 1 }, { projectId: project.id, shot: 2 },
  ]);
  assert.match(String(imageCalls[0].params.prompt), /上片标题一/);
  assert.match(String(imageCalls[0].params.prompt), /上片正文一/);
  assert.doesNotMatch(String(imageCalls[0].params.prompt), /草稿/);
  assert.match(String(imageCalls[1].params.prompt), /上片标题二/);
  assert.doesNotMatch(String(imageCalls[1].params.prompt), /草稿/);
  const voiceCalls = mock.calls.filter((c) => c.method === 'media.voice.generate');
  assert.deepEqual(voiceCalls.map((c) => c.params), [
    { text: '上片正文一', voice: 'male-qn-qingse', speed: 1, usageContext: { projectId: project.id, shot: 1 } },
    { text: '上片正文二', voice: 'male-qn-qingse', speed: 1, usageContext: { projectId: project.id, shot: 2 } },
  ]);
  assert.ok(voiceCalls.every((c) => c.signal === controller.signal));
  const saveCalls = mock.calls.filter((c) => c.method === 'project.save.one');
  assert.deepEqual(saveCalls.map((c) => (c.params as { project: Project }).project.revision), [0, 1, 2, 3]);
  assert.ok(saveCalls.every((c) => c.signal === undefined));

  assert.equal(result.revision, 4);
  assert.deepEqual(events.map((e) => [e.saved, e.project.revision]), [
    [false, 0], [true, 1], [false, 1], [true, 2], [false, 2], [true, 3], [false, 3], [true, 4],
  ]);
  const result0 = result.shots[0];
  assert.deepEqual(result0.draft, { title: '草稿标题一', caption: '草稿正文一' });
  assert.deepEqual(
    { title: result0.placed.title, caption: result0.placed.caption, style: result0.placed.style, accent: result0.placed.accent },
    { title: '上片标题一', caption: '上片正文一', style: 'night', accent: '#112233' },
  );
  assert.equal(result0.placed.image?.model, 'image-model');
  assert.equal(result0.choices.filter((s) => sameScene(s, old0)).length, 1);
  assert.ok(result0.choices.some((s) => sameScene(s, result0.placed)));
  assert.equal(voiceState(result0), 'ready');
  assert.equal(result0.voice?.text, '上片正文一');
  assert.equal(voiceState(result.shots[1]), 'ready');
  assert.equal(result.shots[1].draft.caption, '草稿正文二');
  assert.equal(project.shots[0].placed.image, undefined);
  assert.equal(project.shots[0].voice, undefined);
});

test('已有素材、错稿与过短配音：跳过可用项，错稿重配，过短只延长且未改动不保存', async () => {
  const base = makeProject('已有素材', '第一句。第二句。第三句。');
  const shortFrames = base.shots[1].frames + 45;
  const staleVoice: VoiceAsset = { id: 'b'.repeat(64), text: '旧错稿文本', voice: 'male-qn-qingse', speed: 1, frames: 60, model: 'voice-model' };
  const shortImage = { id: 'e'.repeat(64), prompt: '旧图二', model: 'image-model' };
  const readyImage = { id: 'f'.repeat(64), prompt: '旧图三', model: 'image-model' };
  const project: Project = {
    ...base,
    revision: 3,
    shots: [
      {
        ...base.shots[0],
        draft: { title: '草稿待定', caption: '草稿正文不应配音' },
        placed: { ...base.shots[0].placed, caption: '上片正文甲', image: { id: 'a'.repeat(64), prompt: '旧图一', model: 'image-model' } },
        voice: staleVoice,
      },
      {
        ...base.shots[1],
        placed: { ...base.shots[1].placed, image: shortImage },
        voice: { id: 'c'.repeat(64), text: base.shots[1].placed.caption, voice: 'male-qn-qingse', speed: 1, frames: shortFrames, model: 'voice-model' },
      },
      { ...base.shots[2], placed: { ...base.shots[2].placed, image: readyImage }, voice: readyShot(base, 2).voice },
    ],
  };
  assert.equal(voiceState(project.shots[0]), 'stale');
  assert.equal(voiceState(project.shots[1]), 'short');
  assert.equal(voiceState(project.shots[2]), 'ready');
  assert.deepEqual(planAutomatic(project), { animations: 0, images: 0, voices: 1 });

  const mock = makeMock(project);
  const events: Events = [];
  const steps: string[] = [];
  const result = await runAutomatic(project, new AbortController().signal, (l) => steps.push(l), (p, saved) => events.push({ project: p, saved }), mock.request);
  assert.deepEqual(mock.calls.map((c) => c.method), ['media.ai.status', 'media.voice.generate', 'project.save.one', 'project.save.one']);
  const voiceCalls = mock.calls.filter((c) => c.method === 'media.voice.generate');
  assert.equal(voiceCalls.length, 1);
  assert.equal(voiceCalls[0].params.text, '上片正文甲');
  assert.equal(steps.length, 3);
  assert.equal(result.revision, 5);
  assert.equal(result.shots[0].voice?.text, '上片正文甲');
  assert.equal(result.shots[0].draft.caption, '草稿正文不应配音');
  assert.equal(result.shots[0].placed.image?.prompt, '旧图一');
  assert.equal(result.shots[1].frames, shortFrames);
  assert.equal(result.shots[1].voice?.id, 'c'.repeat(64));
  assert.equal(result.shots[1].placed.image?.id, shortImage.id);
  assert.equal(result.shots[2].frames, base.shots[2].frames);
  assert.equal(voiceState(result.shots[0]), 'ready');
  assert.equal(voiceState(result.shots[1]), 'ready');
  assert.equal(voiceState(result.shots[2]), 'ready');
  assert.deepEqual(events.map((e) => [e.saved, e.project.revision]), [[false, 3], [true, 4], [false, 4], [true, 5]]);

  assert.deepEqual(planAutomatic(result), { animations: 0, images: 0, voices: 0 });
  const untouchedMock = makeMock(result);
  let untouchedEvents = 0;
  let untouchedSteps = 0;
  const same = await runAutomatic(result, new AbortController().signal, () => { untouchedSteps += 1; }, () => { untouchedEvents += 1; }, untouchedMock.request);
  assert.equal(untouchedMock.calls.length, 0);
  assert.equal(untouchedEvents, 0);
  assert.equal(untouchedSteps, 0);
  assert.equal(same, result);
});

test('中断后续作：中止后不再发起新调用，下一次只补剩余镜头并接着新 revision 保存', async () => {
  const base = makeProject('中断续作', '甲段。乙段。');
  const project: Project = {
    ...base,
    revision: 0,
    shots: [
      { ...base.shots[0], draft: { title: '草稿甲', caption: '草稿甲文' }, placed: { ...base.shots[0].placed, caption: '上片甲文' } },
      { ...base.shots[1], placed: { ...base.shots[1].placed, caption: '上片乙文' } },
    ],
  };
  const first = new AbortController();
  const firstEvents: Events = [];
  let aborted = false;
  const mock1 = makeMock(project);
  const partial = await runAutomatic(project, first.signal, () => {}, (p, saved) => {
    firstEvents.push({ project: p, saved });
    if (saved && !aborted && p.shots[0].placed.image) {
      aborted = true;
      first.abort();
    }
  }, mock1.request);
  assert.deepEqual(mock1.calls.map((c) => c.method), ['media.ai.status', 'media.image.generate', 'project.save.one']);
  assert.equal(partial.revision, 1);
  assert.ok(partial.shots[0].placed.image);
  assert.equal(partial.shots[0].voice, undefined);
  assert.equal(partial.shots[1].placed.image, undefined);
  assert.deepEqual(firstEvents.map((e) => [e.saved, e.project.revision]), [[false, 0], [true, 1]]);
  assert.deepEqual(planAutomatic(partial), { animations: 0, images: 1, voices: 2 });

  const mock2 = makeMock(partial);
  const events2: Events = [];
  const final = await runAutomatic(partial, new AbortController().signal, () => {}, (p, saved) => events2.push({ project: p, saved }), mock2.request);
  assert.deepEqual(mock2.calls.map((c) => c.method), [
    'media.ai.status', 'media.voice.generate', 'project.save.one', 'media.image.generate',
    'project.save.one', 'media.voice.generate', 'project.save.one',
  ]);
  const imageCalls = mock2.calls.filter((c) => c.method === 'media.image.generate');
  assert.equal(imageCalls.length, 1);
  assert.match(String(imageCalls[0].params.prompt), /上片乙文/);
  const saveCalls = mock2.calls.filter((c) => c.method === 'project.save.one');
  assert.deepEqual(saveCalls.map((c) => (c.params as { project: Project }).project.revision), [1, 2, 3]);
  assert.equal(final.revision, 4);
  assert.equal(final.shots[0].placed.image?.id, partial.shots[0].placed.image?.id);
  assert.ok(final.shots[1].placed.image);
  assert.equal(final.shots[0].voice?.text, '上片甲文');
  assert.equal(final.shots[1].voice?.text, '上片乙文');
  assert.ok(final.shots.every((shot) => voiceState(shot) === 'ready'));
  assert.equal(events2[0].saved, false);
  assert.equal(events2[0].project.revision, 1);
});

test('生成失败：中文报错带镜号，停止后续调用并保留已完成结果', async () => {
  const base = makeProject('失败测试', '一一一。二二二。');
  const mock = makeMock(base, { image: (p, n) => { if (n === 2) throw new Error('额度已用尽'); return imageAsset(n, String(p.prompt ?? '')); } });
  const events: Events = [];
  await assert.rejects(
    runAutomatic(base, new AbortController().signal, () => {}, (p, saved) => events.push({ project: p, saved }), mock.request),
    (err: Error) => {
      assert.match(err.message, /第 2 镜/);
      assert.match(err.message, /生成图片失败/);
      assert.match(err.message, /额度已用尽/);
      return true;
    },
  );
  assert.deepEqual(mock.calls.map((c) => c.method), [
    'media.ai.status', 'media.image.generate', 'project.save.one', 'media.voice.generate', 'project.save.one', 'media.image.generate',
  ]);
  const last = events[events.length - 1];
  assert.equal(last.saved, true);
  assert.equal(last.project.revision, 2);
  assert.ok(last.project.shots[0].voice);
  assert.equal(last.project.shots[1].placed.image, undefined);
});

test('保存失败：立即停止并保留未保存的内存结果', async () => {
  const base = makeProject('保存失败', '一段。二段。');
  const mock = makeMock(base, { save: (p, n) => { if (n === 2) throw new Error('磁盘空间不足'); return { ...p, revision: p.revision + 1 }; } });
  const events: Events = [];
  await assert.rejects(
    runAutomatic(base, new AbortController().signal, () => {}, (p, saved) => events.push({ project: p, saved }), mock.request),
    (err: Error) => {
      assert.match(err.message, /第 1 镜/);
      assert.match(err.message, /保存失败/);
      assert.match(err.message, /磁盘空间不足/);
      return true;
    },
  );
  assert.equal(mock.calls.length, 5);
  assert.deepEqual(mock.calls.map((c) => c.method), [
    'media.ai.status', 'media.image.generate', 'project.save.one', 'media.voice.generate', 'project.save.one',
  ]);
  const last = events[events.length - 1];
  assert.equal(last.saved, false);
  assert.ok(last.project.shots[0].placed.image);
  assert.ok(last.project.shots[0].voice);
  assert.equal(last.project.revision, 1);
});

test('rpc 返回校验与模型未绑定：异常返回不发后续调用', async () => {
  const base = makeProject('校验测试', '校验正文。');
  const badImage = makeMock(base, { image: () => ({ id: '不是合法编号', prompt: '', model: '' }) });
  await assert.rejects(runAutomatic(base, new AbortController().signal, () => {}, () => {}, badImage.request), (err: Error) => {
    assert.match(err.message, /第 1 镜/);
    assert.match(err.message, /图片结果无效/);
    return true;
  });
  assert.deepEqual(badImage.calls.map((c) => c.method), ['media.ai.status', 'media.image.generate']);

  const unbound = makeMock(base, { status: () => ({ image: '', tts: 'voice-model', reason: 'reason-model' }) });
  await assert.rejects(runAutomatic(base, new AbortController().signal, () => {}, () => {}, unbound.request), (err: Error) => {
    assert.match(err.message, /未绑定图片模型/);
    assert.doesNotMatch(err.message, /reason-model/);
    return true;
  });
  assert.deepEqual(unbound.calls.map((c) => c.method), ['media.ai.status']);

  const unboundVoice = makeMock(base, { status: () => ({ image: 'image-model', tts: '', reason: 'reason-model' }) });
  await assert.rejects(runAutomatic(base, new AbortController().signal, () => {}, () => {}, unboundVoice.request), (err: Error) => {
    assert.match(err.message, /未绑定语音模型/);
    assert.doesNotMatch(err.message, /reason-model/);
    return true;
  });
  assert.deepEqual(unboundVoice.calls.map((c) => c.method), ['media.ai.status']);

  const badStatus = makeMock(base, { status: () => ({ image: 'image-model' }) });
  await assert.rejects(runAutomatic(base, new AbortController().signal, () => {}, () => {}, badStatus.request), (err: Error) => {
    assert.match(err.message, /AI 服务状态/);
    return true;
  });
  assert.equal(badStatus.calls.length, 1);
});

test('imagePrompt 只读上片且与实际请求共用，手动 defaultPrompt 保持读草稿', async () => {
  const base = makeProject('提示词', '正文一。');
  const shot = {
    ...base.shots[0],
    draft: { title: '草稿标题', caption: '草稿正文' },
    placed: { ...base.shots[0].placed, title: '上片标题', caption: '上片正文' },
  };
  const prompt = imagePrompt(shot);
  assert.match(prompt, /上片标题/);
  assert.match(prompt, /上片正文/);
  assert.doesNotMatch(prompt, /草稿/);
  assert.match(defaultPrompt(shot), /草稿标题/);
  assert.equal(Array.from(prompt).length <= 1500, true);

  const project: Project = { ...base, shots: [shot] };
  const mock = makeMock(project);
  await runAutomatic(project, new AbortController().signal, () => {}, () => {}, mock.request);
  const imageCall = mock.calls.find((c) => c.method === 'media.image.generate');
  assert.equal(imageCall?.params.prompt, prompt);
});

test('零模型调用但配音过短：可免费本地延长并持久化，已完成后不再调用', async () => {
  const base = makeProject('免费延长', '唯一正文。');
  const source = base.shots[0];
  const extendedFrames = source.frames + 30;
  const project: Project = {
    ...base,
    revision: 2,
    shots: [
      {
        ...source,
        placed: { ...source.placed, image: imageAsset(1, '旧图') },
        voice: voiceAsset(1, source.placed.caption, extendedFrames),
      },
    ],
  };
  assert.equal(voiceState(project.shots[0]), 'short');
  assert.deepEqual(planAutomatic(project), { animations: 0, images: 0, voices: 0 });
  assert.equal(planExtensions(project), 1);
  const mock = makeMock(project);
  const events: Events = [];
  const result = await runAutomatic(project, new AbortController().signal, () => {}, (p, saved) => events.push({ project: p, saved }), mock.request);
  assert.deepEqual(mock.calls.map((c) => c.method), ['project.save.one']);
  assert.equal(result.revision, 3);
  assert.equal(result.shots[0].frames, extendedFrames);
  assert.equal(voiceState(result.shots[0]), 'ready');
  assert.equal(planExtensions(result), 0);
  assert.deepEqual(events.map((e) => [e.saved, e.project.revision]), [[false, 2], [true, 3]]);

  const mock2 = makeMock(result);
  const same = await runAutomatic(result, new AbortController().signal, () => {}, () => {}, mock2.request);
  assert.equal(mock2.calls.length, 0);
  assert.equal(same, result);
});

test('保存返回校验：同 id 且版本号严格递增，否则立即停止并保留未保存结果', async () => {
  const base = makeProject('保存校验', '正文。');
  const sameRev = makeMock(base, { save: (p) => ({ ...p, revision: p.revision }) });
  const events: Events = [];
  await assert.rejects(runAutomatic(base, new AbortController().signal, () => {}, (p, saved) => events.push({ project: p, saved }), sameRev.request), (err: Error) => {
    assert.match(err.message, /保存失败/);
    assert.match(err.message, /版本号无效/);
    return true;
  });
  assert.deepEqual(sameRev.calls.map((c) => c.method), ['media.ai.status', 'media.image.generate', 'project.save.one']);
  assert.equal(events[events.length - 1].saved, false);
  assert.ok(events[events.length - 1].project.shots[0].placed.image);

  const revBase = { ...base, revision: 3 };
  const lowerRev = makeMock(revBase, { save: (p) => ({ ...p, revision: p.revision - 1 }) });
  await assert.rejects(runAutomatic(revBase, new AbortController().signal, () => {}, () => {}, lowerRev.request), /版本号无效/);
  assert.equal(lowerRev.calls.length, 3);

  const wrongId = makeMock(base, { save: (p) => ({ ...p, id: crypto.randomUUID(), revision: p.revision + 1 }) });
  await assert.rejects(runAutomatic(base, new AbortController().signal, () => {}, () => {}, wrongId.request), (err: Error) => {
    assert.match(err.message, /不一致/);
    return true;
  });
  assert.deepEqual(wrongId.calls.map((c) => c.method), ['media.ai.status', 'media.image.generate', 'project.save.one']);

  assert.throws(() => validateSavedProject({ ...base, revision: 0 }, base), /版本号无效/);
  assert.equal(validateSavedProject({ project: { ...base, revision: 5 } }, base).revision, 5);
});

test('并发取消：生成中触发中止立即返回，不再发起保存或下一次调用', async () => {
  const base = makeProject('并发取消', '取消正文。');
  const controller = new AbortController();
  const mock = makeMock(base, {
    image: () => {
      controller.abort();
      const err = new Error('请求已取消');
      err.name = 'AbortError';
      throw err;
    },
  });
  const events: Events = [];
  const steps: string[] = [];
  const result = await runAutomatic(base, controller.signal, (l) => steps.push(l), (p, saved) => events.push({ project: p, saved }), mock.request);
  assert.equal(result, base);
  assert.deepEqual(mock.calls.map((c) => c.method), ['media.ai.status', 'media.image.generate']);
  assert.equal(events.length, 0);
  assert.equal(steps.length, 2);

  const already = new AbortController();
  already.abort();
  const mock2 = makeMock(base);
  const result2 = await runAutomatic(base, already.signal, () => {}, () => {}, mock2.request);
  assert.equal(result2, base);
  assert.equal(mock2.calls.length, 0);
});

test('自动补齐尊重逐镜方式，只为缺素材的镜头付费，已导入及待上片视频保留', async () => {
  const project = makeProject('混合', '动画。图片。模板。已上片。待上片。');
  const [first, second, third, fourth, fifth] = project.shots;
  const animation = { id: 'e'.repeat(64), prompt: '推镜头', frames: first.frames, model: 'MiniMax-M4' as const };
  const local = { ...animation, model: 'local' as const };
  first.form = 'animation';
  first.direction = '推镜头';
  first.draft.caption = '草稿不能进入请求';
  second.form = 'image';
  third.form = 'template';
  fourth.placed.animation = local;
  fifth.choices.push({ ...fifth.placed, animation: local });
  fifth.selected = 2;
  assert.deepEqual(planAutomatic(project), { images: 1, animations: 1, voices: 5 });
  const mock = makeMock(project, { animation: () => animation });
  const result = await runAutomatic(project, new AbortController().signal, () => {}, () => {}, mock.request);
  assert.deepEqual(mock.calls.filter((c) => c.method === 'media.animation.generate').map((c) => c.params), [
    { title: first.placed.title, caption: '动画。', prompt: '推镜头', frames: first.frames,
      usageContext: { projectId: project.id, shot: 1, shotId: first.id } },
  ]);
  assert.equal(mock.calls.filter((c) => c.method === 'media.image.generate').length, 1);
  assert.deepEqual(result.shots[0].placed.animation, animation);
  assert.ok(result.shots[1].placed.image);
  assert.deepEqual(result.shots[2].placed, third.placed);
  assert.deepEqual(result.shots[3].placed.animation, local);
  assert.deepEqual(result.shots[4].choices[2].animation, local);
  assert.deepEqual(result.shots[4].placed, fifth.placed);
  assert.equal(result.shots[4].selected, 2);
  assert.ok(result.shots.every((shot) => voiceState(shot) === 'ready'));
  assert.deepEqual(planAutomatic(result), { images: 0, animations: 0, voices: 0 });
  assert.deepEqual(result, mock.getStored());
});

test('自动补齐的动画返回无效时中止，不保存、不改用图片、不重试', async () => {
  const project = makeProject('失败', '第一镜。');
  project.shots[0].form = 'animation';
  const mock = makeMock(project, { animation: () => ({ id: 'invalid' }) });
  await assert.rejects(runAutomatic(project, new AbortController().signal, () => {}, () => {}, mock.request), /第 1 镜动画结果无效/);
  assert.deepEqual(mock.calls.map((call) => call.method), ['media.ai.status', 'media.animation.generate']);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(predicate: () => boolean, label: string, timeout = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('等待超时：' + label);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function unifiedFixture(shotCount = 4) {
  const text = Array.from({ length: shotCount }, (_, i) => `第${i + 1}句台词。`).join('');
  const base = makeProject('统一并发', text);
  const scope = `s:${base.id}`;
  const scene = {
    id: '5a110000-0000-4000-8000-000000000201', kind: 'scene' as const, name: '舞台',
    description: '干净舞台', color: '#65dbc2', model: 'city' as const, series: scope, detail: 'high' as const,
    image: { id: 'a'.repeat(64), model: 'img-model', brief: '干净舞台' },
    modelSrc: 'b'.repeat(64),
  };
  const person = {
    id: '5a110000-0000-4000-8000-000000000202', kind: 'character' as const, name: '小满',
    description: '主角', color: '#ffb84a', model: 'young' as const, series: scope, detail: 'high' as const,
    assetRole: 'person' as const, voice: 'female-shaonv',
    portrait: { id: 'c'.repeat(64), model: 'img-model', brief: '主角' },
    modelSrc: 'd'.repeat(64),
  };
  const project: Project = {
    ...base,
    revision: 0,
    shots: base.shots.map((shot, i) => ({
      ...shot,
      draft: { ...shot.draft },
      placed: { ...shot.placed },
      choices: shot.choices.map((choice) => ({ ...choice })),
      cinema: {
        ...(shot.cinema ?? {}),
        sceneAsset: scene,
        sceneReference: scene.image.id,
        characterAsset: person,
        characterAssets: [person],
        reference: person.portrait.id,
        ...(i < shotCount - 1 ? { end: `第${i + 1}镜落点` } : {}),
      },
    })),
  };
  const workflow = {
    modeId: 'product-3d-cad' as const,
    scriptText: '',
    stageBrief: '场景 舞台：干净舞台\n人物 小满：主角',
    sceneDetail: 'high' as const,
    modelDetail: 'high' as const,
    checkpointSeconds: 0,
    skipVoiceover: false,
    targetSeconds: 20,
    autoExport: true,
  };
  return { project, workflow, library: { revision: 1, assets: [scene, person] } };
}

function animationFor(entry: { shot: number; prompt: string; frames: number }) {
  return {
    id: 'e' + String(entry.shot).padStart(63, '0'),
    prompt: entry.prompt,
    frames: entry.frames,
    model: 'local' as const,
  };
}

function voiceFor(entry: { shot: number; text: string; voice: string; speed: number }, frames = 90): VoiceAsset {
  return {
    id: 'f' + String(entry.shot).padStart(63, '0'),
    text: entry.text,
    voice: entry.voice,
    speed: entry.speed,
    frames,
    model: 'voice-model',
  };
}

test('统一 3D 并发：连续两镜一组并行拍摄与配音，保留顺序/前一镜依赖，单队列保存并精确对齐时长', async () => {
  const { project, workflow, library } = unifiedFixture(4);
  type AnimEntry = { shot: number; prompt: string; frames: number; gate: ReturnType<typeof deferred<unknown>> };
  type VoiceEntry = { shot: number; text: string; voice: string; speed: number; gate: ReturnType<typeof deferred<unknown>> };
  const animPending: AnimEntry[] = [];
  const voicePending: VoiceEntry[] = [];
  let activeAnim = 0, maxAnim = 0;
  let activeVoice = 0, maxVoice = 0;
  let activeSave = 0, maxSave = 0;
  const saveRevisions: number[] = [];
  let stored = project;
  const mock = makeMock(project, {
    library: () => library,
    animation: (p) => {
      activeAnim += 1;
      maxAnim = Math.max(maxAnim, activeAnim);
      const gate = deferred<unknown>();
      const entry: AnimEntry = {
        shot: Number((p.usageContext as { shot: number }).shot),
        prompt: String(p.prompt),
        frames: Number(p.frames),
        gate,
      };
      animPending.push(entry);
      return gate.promise.finally(() => { activeAnim -= 1; });
    },
    voice: (p) => {
      activeVoice += 1;
      maxVoice = Math.max(maxVoice, activeVoice);
      const gate = deferred<unknown>();
      const entry: VoiceEntry = {
        shot: Number((p.usageContext as { shot: number }).shot),
        text: String(p.text),
        voice: String(p.voice),
        speed: Number(p.speed),
        gate,
      };
      voicePending.push(entry);
      return gate.promise.finally(() => { activeVoice -= 1; });
    },
    save: async (next) => {
      activeSave += 1;
      maxSave = Math.max(maxSave, activeSave);
      try {
        saveRevisions.push(next.revision);
        await new Promise((resolve) => setTimeout(resolve, 3));
        ProjectSchema.parse(next);
        if (next.revision !== stored.revision) throw new Error('版本冲突：' + next.revision + ' 与 ' + stored.revision);
        stored = { ...next, revision: stored.revision + 1 };
        return stored;
      } finally {
        activeSave -= 1;
      }
    },
  });
  let running: Promise<Project> | undefined;
  try {
    const steps: string[] = [];
    running = runAutomatic(project, new AbortController().signal, (label) => steps.push(label), () => {}, mock.request, workflow);
    await waitUntil(() => animPending.length === 2 && voicePending.length === 0, '首组两镜并发拍摄');
    assert.equal(UNIFIED_STAGE_CONCURRENCY, 2);
    assert.equal(maxAnim, 2);
    assert.deepEqual(animPending.map((entry) => entry.shot), [1, 2]);
    assert.match(animPending[1]!.prompt, /承上镜落点起势：第1镜落点/);
    assert.ok(steps.some((step) => /第 1、2 镜/.test(step) && /并行拍摄/.test(step)), '进度应显示并行拍摄');
    // 后一镜先返回：仍按分镜保存到各自镜头，且不丢前一镜结果。
    animPending[1]!.gate.resolve(animationFor(animPending[1]!));
    await waitUntil(() => Boolean(stored.shots[1]!.placed.animation), '第 2 镜拍摄先保存');
    animPending[0]!.gate.resolve(animationFor(animPending[0]!));
    await waitUntil(() => Boolean(stored.shots[0]!.placed.animation), '第 1 镜拍摄保存');
    await waitUntil(() => voicePending.length === 2, '组内两镜配音并发');
    assert.equal(maxVoice, 2);
    assert.deepEqual(voicePending.map((entry) => entry.shot), [1, 2]);
    voicePending[1]!.gate.resolve(voiceFor(voicePending[1]!));
    voicePending[0]!.gate.resolve(voiceFor(voicePending[0]!));
    await waitUntil(() => animPending.length === 4, '第二组两镜并发拍摄');
    assert.deepEqual(animPending.slice(2).map((entry) => entry.shot), [3, 4]);
    assert.match(animPending[3]!.prompt, /承上镜落点起势：第3镜落点/);
    animPending[2]!.gate.resolve(animationFor(animPending[2]!));
    animPending[3]!.gate.resolve(animationFor(animPending[3]!));
    await waitUntil(() => voicePending.length === 4, '第二组两镜配音并发');
    voicePending[2]!.gate.resolve(voiceFor(voicePending[2]!));
    voicePending[3]!.gate.resolve(voiceFor(voicePending[3]!));
    const result = await running;
    assert.equal(maxAnim, 2);
    assert.equal(maxVoice, 2);
    assert.equal(maxSave, 1, '任意时刻只能有一个 project.save');
    assert.deepEqual(saveRevisions, saveRevisions.map((_, i) => i));
    assert.equal(mock.calls.filter((call) => call.method === 'media.animation.generate').length, 4);
    assert.equal(mock.calls.filter((call) => call.method === 'media.voice.generate').length, 4);
    assert.equal(mock.calls.filter((call) => call.method === 'project.save.one').length, saveRevisions.length);
    assert.equal(totalFrames(result.shots), Math.round(20 * FPS));
    assert.ok(result.shots.every((shot) => Boolean(shot.placed.animation)));
    assert.ok(result.shots.every((shot) => voiceState(shot) === 'ready'));
    // 已取消/失败后的同构重试不重复付费：全部就绪后再次运行只做精确时长检查，不再调用模型。
    const paidBefore = mock.calls.filter((call) => call.method === 'media.animation.generate' || call.method === 'media.voice.generate' || call.method === 'media.image.generate').length;
    const savesBefore = mock.calls.filter((call) => call.method === 'project.save.one').length;
    const again = await runAutomatic(result, new AbortController().signal, () => {}, () => {}, mock.request, workflow);
    assert.equal(mock.calls.filter((call) => call.method === 'media.animation.generate' || call.method === 'media.voice.generate' || call.method === 'media.image.generate').length, paidBefore);
    assert.equal(mock.calls.filter((call) => call.method === 'project.save.one').length, savesBefore);
    assert.equal(totalFrames(again.shots), Math.round(20 * FPS));
  } finally {
    await running?.catch(() => {});
  }
});

test('统一 3D 并发：单镜异常停止新调度，保留同组已成功镜头且不自动重试', async () => {
  const { project, workflow, library } = unifiedFixture(4);
  type Entry = { shot: number; prompt: string; frames: number; gate: ReturnType<typeof deferred<unknown>> };
  const pending: Entry[] = [];
  const mock = makeMock(project, {
    library: () => library,
    animation: (p) => {
      const gate = deferred<unknown>();
      pending.push({
        shot: Number((p.usageContext as { shot: number }).shot),
        prompt: String(p.prompt),
        frames: Number(p.frames),
        gate,
      });
      return gate.promise;
    },
  });
  const running = runAutomatic(project, new AbortController().signal, () => {}, () => {}, mock.request, workflow);
  await waitUntil(() => pending.length === 2, '首组两镜已调度');
  pending[0]!.gate.reject(new Error('渲染失败'));
  pending[1]!.gate.resolve(animationFor(pending[1]!));
  await assert.rejects(running, /第 1 镜生成动画失败：渲染失败/);
  const saved = mock.getStored();
  assert.ok(saved.shots[1]!.placed.animation, '同组已成功镜头应保留');
  assert.equal(saved.shots[0]!.placed.animation, undefined);
  assert.equal(pending.length, 2, '异常后不得继续调度后续镜头');
  assert.equal(mock.calls.filter((call) => call.method === 'media.animation.generate').length, 2);
  assert.equal(mock.calls.filter((call) => call.method === 'media.voice.generate').length, 0);
});

test('统一 3D 并发：取消中止在飞请求，不保存未完成项、不调度后续镜头', async () => {
  const { project, workflow, library } = unifiedFixture(4);
  const controller = new AbortController();
  const pending: Array<{ shot: number; reject: (err: unknown) => void }> = [];
  const mock = makeMock(project, {
    library: () => library,
    animation: (p, opts) => new Promise((_resolve, reject) => {
      pending.push({ shot: Number((p.usageContext as { shot: number }).shot), reject });
      const onAbort = () => {
        const err = new Error('请求已取消');
        err.name = 'AbortError';
        reject(err);
      };
      if (opts?.signal?.aborted) onAbort();
      else opts?.signal?.addEventListener('abort', onAbort, { once: true });
    }),
  });
  const running = runAutomatic(project, controller.signal, () => {}, () => {}, mock.request, workflow);
  await waitUntil(() => pending.length === 2, '首组两镜已调度');
  controller.abort();
  const result = await running;
  assert.deepEqual(pending.map((item) => item.shot), [1, 2]);
  assert.equal(mock.calls.filter((call) => call.method === 'media.animation.generate').length, 2);
  assert.equal(mock.calls.filter((call) => call.method === 'project.save.one').length, 0);
  assert.ok(result.shots.every((shot) => !shot.placed.animation));
});

test('autoExport 只在统一 3D 且显式 true 时启用；原生导出仅调用 media.render.mp4 且不触发付费混音', async () => {
  const { project, workflow } = unifiedFixture(1);
  assert.equal(autoExportEnabled(undefined), false);
  assert.equal(autoExportEnabled({ ...workflow, autoExport: false }), false);
  assert.equal(autoExportEnabled({ ...workflow, stageBrief: undefined }), false);
  assert.equal(autoExportEnabled(workflow), true);

  const calls: Call[] = [];
  const request = (async (method: string, params: Record<string, unknown>, opts: {
    onProgress?: (d: number, t: number) => void;
    onQueue?: (position: number | null) => void;
  } = {}) => {
    calls.push({ method, params });
    assert.equal(method, 'media.render.mp4');
    assert.equal(params.mute, undefined);
    assert.equal(params.agent, undefined);
    assert.equal(params.preset, undefined);
    assert.equal(params.queue, true, '自动本机导出必须显式选择排队');
    assert.notEqual(params.project, project, '必须使用工程快照而非原对象');
    assert.deepEqual(params.project, JSON.parse(JSON.stringify(project)));
    opts.onQueue?.(2);
    opts.onQueue?.(null);
    opts.onProgress?.(5, 10);
    return { url: '/exports/abc-123.mp4', frames: 90 };
  }) as unknown as typeof import('./rpc').rpc;
  const progress: Array<[number, number]> = [];
  const queue: Array<number | null> = [];
  const result = await exportNativeMp4(project, new AbortController().signal, (done, total) => progress.push([done, total]), request, (position) => queue.push(position));
  assert.deepEqual(result, { url: '/exports/abc-123.mp4', frames: 90 });
  assert.deepEqual(progress, [[5, 10]]);
  assert.deepEqual(queue, [2, null]);
  assert.deepEqual(project, JSON.parse(JSON.stringify(project)), '导出不得改动时间线');

  const badUrl = (async () => ({ url: 'https://example.com/x.mp4', frames: 90 })) as unknown as typeof import('./rpc').rpc;
  await assert.rejects(exportNativeMp4(project, new AbortController().signal, () => {}, badUrl), /有效的本机 MP4 下载地址/);
  const badFrames = (async () => ({ url: '/exports/x.mp4', frames: 0 })) as unknown as typeof import('./rpc').rpc;
  await assert.rejects(exportNativeMp4(project, new AbortController().signal, () => {}, badFrames), /成片帧数/);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(exportNativeMp4(project, aborted.signal, () => {}, request), /请求已取消/);
});

test('统一 3D 估算：126 格只计未建模人物多视角生图，单张/道具/已建模不多计', () => {
  const base = makeProject('估算', '第一句。第二句。');
  const project: Project = { ...base, revision: 0 };
  const brief = '场景 雨夜车站：霓虹与湿润站台\n人物 小满：二十岁女生，红色雨衣\n道具 雨伞 0.9：透明长柄雨伞';
  const workflow = (singlePortrait: boolean): StageWorkflowOptions => ({
    modeId: 'product-3d-cad',
    scriptText: '',
    stageBrief: brief,
    sceneDetail: 'high',
    modelDetail: 'high',
    singlePortrait,
    targetSeconds: 20,
  });

  // 3 张参考图（场景/人物/道具）+ 1 张未建模人物 126 格多视角贴图；道具不多计。
  const atlas = planAutomatic(project, workflow(false));
  assert.equal(atlas.prepImages, 4);
  assert.equal(atlas.prep3d, 3);
  // 单张定妆图本机拟合不调用 character.design.one。
  const single = planAutomatic(project, workflow(true));
  assert.equal(single.prepImages, 3);
  assert.equal(single.prep3d, 3);
  // 场景 + 道具没有人物时，126 格不对道具多计多视角生图。
  const propOnly = planAutomatic(project, {
    ...workflow(false),
    stageBrief: '场景 雨夜车站：霓虹与湿润站台\n道具 雨伞 0.9：透明长柄雨伞',
  });
  assert.equal(propOnly.prepImages, 2);
  assert.equal(propOnly.prep3d, 2);

  const scope = `s:${project.id}`;
  const person = {
    id: '5a110000-0000-4000-8000-000000000301', kind: 'character' as const, name: '小满',
    description: '二十岁女生，红色雨衣', color: '#ffb84a', model: 'young' as const,
    series: scope, detail: 'high' as const, assetRole: 'person' as const, voice: 'female-shaonv',
    portrait: { id: 'c'.repeat(64), model: 'img-model', brief: '二十岁女生，红色雨衣' },
    modelSrc: 'd'.repeat(64),
  };
  const bound = (asset: typeof person): Project => ({
    ...project,
    shots: project.shots.map((shot) => ({
      ...shot,
      cinema: { ...(shot.cinema ?? {}), characterAsset: asset, characterAssets: [asset] },
    })),
  });

  // 已建模绑定人物：126 格也不重复计参考图/多视角/建模。
  const modeled = planAutomatic(bound(person), workflow(false));
  assert.equal(modeled.prepImages, 2, '仅场景与道具参考图');
  assert.equal(modeled.prep3d, 2);
  // 仅有定妆图但尚未建模：不再计参考图，但 126 格仍需 1 次多视角生图，单张模式不计。
  const { modelSrc: _modeled, ...portraitOnly } = person;
  const partial126 = planAutomatic(bound(portraitOnly as typeof person), workflow(false));
  assert.equal(partial126.prepImages, 3, '场景/道具参考图 + 未建模人物多视角贴图');
  assert.equal(partial126.prep3d, 3);
  const partialSingle = planAutomatic(bound(portraitOnly as typeof person), workflow(true));
  assert.equal(partialSingle.prepImages, 2, '已有定妆图且单张拟合不调多视角');
  assert.equal(partialSingle.prep3d, 3);
});
