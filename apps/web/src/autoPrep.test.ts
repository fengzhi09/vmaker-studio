import assert from 'node:assert/strict';
import test from 'node:test';
import { makeProject, ProjectSchema, type AutoWorkflowOptions, type Project } from '@vmaker/shared';
import { runAutoWorkflowPrep } from './autoPrep';

function baseProject(): Project {
  const base = makeProject('对齐测试', '第一句。第二句。第三句。');
  return {
    ...base,
    shots: base.shots.map((shot, i) => ({ ...shot, frames: [90, 180, 90][i]! })),
  };
}

function mockCall(sourceFrames: number, log: string[]) {
  return (async (method: string, params: Record<string, unknown>) => {
    log.push(method);
    if (method === 'media.music.generate') {
      return { src: 'a'.repeat(64), sourceFrames, model: 'local' };
    }
    if (method === 'audio.list.all') return { revision: 0, assets: [] };
    if (method === 'audio.save.one') return { revision: 1, assets: [] };
    throw new Error('意外调用：' + method);
  }) as unknown as Parameters<typeof runAutoWorkflowPrep>[5];
}

function options(): AutoWorkflowOptions {
  return {
    modeId: 'mv-3d-auto',
    scriptText: '场景1：舞台\n主唱：第一句',
    skipVoiceover: true,
    autoMusic: { provider: 'official', prompt: '暖光民谣', lyrics: '第一句\n第二句\n第三句' },
  };
}

test('自动生歌后按歌曲时长加权精确对齐镜头，保留相对时长且只生歌一次', async () => {
  const project = baseProject();
  const log: string[] = [];
  const steps: string[] = [];
  const persisted: Array<{ label: string; frames: number[] }> = [];
  const result = await runAutoWorkflowPrep(
    project,
    options(),
    new AbortController().signal,
    (label) => steps.push(label),
    async (next, label) => {
      persisted.push({ label, frames: next.shots.map((s) => s.frames) });
      return { ...next, revision: next.revision + 1 };
    },
    mockCall(600, log),
  );
  ProjectSchema.parse(result);
  assert.deepEqual(result.shots.map((s) => s.frames), [150, 300, 150]);
  assert.equal(result.shots.reduce((sum, s) => sum + s.frames, 0), 600);
  assert.equal(result.sounds?.length, 1);
  const music = result.sounds![0]!;
  assert.equal(music.kind, 'music');
  assert.equal(music.sourceFrames, 600);
  assert.equal(music.frames, 600);
  assert.equal(music.loop, false);
  assert.equal(log.filter((m) => m === 'media.music.generate').length, 1);
  assert.equal(log.filter((m) => m === 'project.save.one').length, 0);
  assert.equal(persisted.length, 1);
  assert.deepEqual(persisted[0]!.frames, [150, 300, 150]);
  assert.ok(steps.some((s) => /生成歌曲/.test(s)));
  assert.ok(!steps.some((s) => /无法.*对齐/.test(s)));
});

test('歌曲物理上无法对齐时不丢音乐、不抛错重试，给出提示并保持分镜可手动修', async () => {
  const project = baseProject();
  const log: string[] = [];
  const steps: string[] = [];
  const persisted: string[] = [];
  const result = await runAutoWorkflowPrep(
    project,
    options(),
    new AbortController().signal,
    (label) => steps.push(label),
    async (next, label) => {
      persisted.push(label);
      return { ...next, revision: next.revision + 1 };
    },
    mockCall(60, log),
  );
  ProjectSchema.parse(result);
  assert.deepEqual(result.shots.map((s) => s.frames), [90, 180, 90], '物理无法对齐时保留原分镜，可手动调整');
  assert.equal(result.sounds?.length, 1, '已成功的歌曲必须保留');
  const music = result.sounds![0]!;
  assert.equal(music.sourceFrames, 60);
  assert.equal(music.loop, true);
  assert.equal(log.filter((m) => m === 'media.music.generate').length, 1, '不能触发第二次生歌扣费');
  assert.equal(persisted.length, 1);
  const warning = steps.find((s) => /无法.*对齐/.test(s));
  assert.ok(warning, '需要给出无法对齐提示');
  assert.match(warning!, /保留歌曲/);
  assert.match(warning!, /手动/);
});

function captureCall(sourceFrames: number, log: string[]) {
  const seen = {
    generate: null as Record<string, unknown> | null,
    saved: null as Record<string, unknown> | null,
  };
  const call = (async (method: string, params: Record<string, unknown>) => {
    log.push(method);
    if (method === 'media.music.generate') {
      seen.generate = params;
      return { src: 'a'.repeat(64), sourceFrames, model: 'local' };
    }
    if (method === 'audio.list.all') return { revision: 0, assets: [] };
    if (method === 'audio.save.one') {
      seen.saved = params.asset as Record<string, unknown>;
      return { revision: 1, assets: [] };
    }
    throw new Error('意外调用：' + method);
  }) as unknown as Parameters<typeof runAutoWorkflowPrep>[5];
  return { call, seen };
}

test('超长歌词在调用音乐模型前明确拒绝并给出替代操作，不静默截断也不扣费', async () => {
  const project = baseProject();
  const log: string[] = [];
  const steps: string[] = [];
  const opts = options();
  opts.autoMusic = { provider: 'official', prompt: '暖光民谣', lyrics: '长'.repeat(3501) };
  await assert.rejects(
    runAutoWorkflowPrep(
      project,
      opts,
      new AbortController().signal,
      (label) => steps.push(label),
      async () => { throw new Error('校验失败时不应持久化或保存项目'); },
      mockCall(600, log),
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /3500/);
      assert.match(err.message, /当前 3501 字/);
      assert.match(err.message, /切换音乐模型/);
      assert.match(err.message, /已有曲目/);
      assert.match(err.message, /先建分镜/);
      return true;
    },
  );
  assert.deepEqual(log, [], '校验失败不得调用 media.music.generate');
  assert.deepEqual(steps, []);
});

test('MCODE 歌词低于 10 字或超过 600 字时调用前拒绝', async () => {
  for (const lyrics of ['短歌词', '长'.repeat(601)]) {
    const log: string[] = [];
    const opts = options();
    opts.autoMusic = { provider: 'mcode', prompt: '暖光民谣吉他编曲', lyrics };
    await assert.rejects(
      runAutoWorkflowPrep(
        baseProject(),
        opts,
        new AbortController().signal,
        () => {},
        async () => { throw new Error('不应持久化'); },
        mockCall(600, log),
      ),
      /MCODE 音乐.*10 至 600 字/,
    );
    assert.deepEqual(log, []);
  }
});

test('有效长歌词原样发送并保存，不被 3500 字上限静默截断', async () => {
  const project = baseProject();
  const log: string[] = [];
  const lyrics = '长'.repeat(2800);
  const { call, seen } = captureCall(600, log);
  const opts = options();
  opts.autoMusic = { provider: 'official', prompt: '暖光民谣', lyrics };
  const result = await runAutoWorkflowPrep(
    project,
    opts,
    new AbortController().signal,
    () => {},
    async (next) => ({ ...next, revision: next.revision + 1 }),
    call,
  );
  ProjectSchema.parse(result);
  assert.equal(seen.generate?.lyrics, lyrics, '发送给模型的唱词与清洗结果完全一致');
  assert.equal(seen.saved?.lyrics, lyrics, '保存到音频库的唱词不截断');
});

test('无歌词时允许纯音乐，不发送空歌词字段', async () => {
  const log: string[] = [];
  const { call, seen } = captureCall(600, log);
  const opts = options();
  opts.autoMusic = { provider: 'official', prompt: '暖光纯音乐', lyrics: '' };
  const result = await runAutoWorkflowPrep(
    baseProject(),
    opts,
    new AbortController().signal,
    () => {},
    async (next) => ({ ...next, revision: next.revision + 1 }),
    call,
  );
  ProjectSchema.parse(result);
  assert.equal(seen.generate?.lyrics, undefined);
  assert.ok(log.includes('media.music.generate'));
});

test('已有音轨复用：不校验唱词也不重新生歌，保持原分镜与音轨', async () => {
  const existingClip = {
    id: crypto.randomUUID(),
    src: 'b'.repeat(64),
    sourceFrames: 600,
    model: 'local',
    name: '已有曲目',
    kind: 'music' as const,
    start: 0,
    offset: 0,
    frames: 360,
    loop: false,
    muted: false,
    gain: 0.85,
    fadeIn: 10,
    fadeOut: 10,
  };
  const project = { ...baseProject(), sounds: [existingClip] };
  const log: string[] = [];
  const opts = options();
  opts.autoMusic = { provider: 'mcode', prompt: '暖光民谣', lyrics: '长'.repeat(601) };
  const persisted: string[] = [];
  const result = await runAutoWorkflowPrep(
    project,
    opts,
    new AbortController().signal,
    () => {},
    async (next, label) => { persisted.push(label); return next; },
    mockCall(600, log),
  );
  ProjectSchema.parse(result);
  assert.deepEqual(log, [], '已有音轨时不得调用任何音乐接口');
  assert.deepEqual(persisted, []);
  assert.equal(result.sounds?.length, 1);
  assert.equal(result.sounds?.[0]?.src, existingClip.src);
  assert.equal(result.sounds?.[0]?.frames, 360);
  assert.deepEqual(result.shots.map((s) => s.frames), [90, 180, 90]);
});
