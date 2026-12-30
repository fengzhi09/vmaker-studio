import test from 'node:test';
import assert from 'node:assert/strict';
import { workflows } from './workflows.mjs';

const BASE = 'http://127.0.0.1:5288';
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const DEMO_ID = '22222222-2222-4222-8222-222222222222';
const SHOT1 = '33333333-3333-4333-8333-333333333331';
const SHOT2 = '33333333-3333-4333-8333-333333333332';
const SHOT3 = '33333333-3333-4333-8333-333333333333';
const SOUND1 = '44444444-4444-4444-8444-444444444441';
const SOUND2 = '44444444-4444-4444-8444-444444444442';
const IMAGE_ID = 'a'.repeat(64);
const VOICE_ID = 'b'.repeat(64);
const AUDIO_SRC = 'c'.repeat(64);
const AUDIO_SRC2 = 'd'.repeat(64);

const byName = new Map(workflows.map((item) => [item.name, item]));
const tool = (name) => {
  const item = byName.get(name);
  assert.ok(item, `missing workflow ${name}`);
  return item;
};

function fakeCtx(handlers, options = {}) {
  const calls = [];
  const rpc = async (method, params = {}) => {
    calls.push({ method, params: JSON.parse(JSON.stringify(params)) });
    const handler = handlers[method];
    if (handler === undefined) throw new Error(`unexpected rpc ${method}`);
    const value = typeof handler === 'function' ? await handler(params) : handler;
    return JSON.parse(JSON.stringify(value));
  };
  const context = {
    rpc,
    base: options.base ?? BASE,
    signal: options.signal ?? new AbortController().signal,
  };
  return { ctx: context, calls };
}

function makeShot(id, title, caption, extras = {}) {
  const image = {
    id: IMAGE_ID,
    prompt: '测试画面',
    model: 'MiniMax-H3-Image',
  };
  const style = extras.style ?? 'mint';
  const choice0 = {
    title,
    caption,
    style,
    accent: '',
    image,
  };
  const choice1 = { title, caption, style: 'paper', accent: '' };
  return {
    id,
    frames: extras.frames ?? 120,
    art: 'paper0',
    draft: { title, caption },
    choices: [choice0, choice1],
    selected: 0,
    placed: { ...choice0 },
    voice: {
      id: VOICE_ID,
      text: caption,
      voice: 'narrator',
      speed: 1,
      frames: 90,
      model: 'local',
    },
    text: { layers: [] },
    ...extras.extraFields,
  };
}

function makeProject(overrides = {}) {
  return {
    id: PROJECT_ID,
    name: '测试工程',
    revision: 3,
    shots: [
      makeShot(SHOT1, '第一场', '第一句字幕'),
      makeShot(SHOT2, '第二场', '第二句字幕', { style: 'paper' }),
      makeShot(SHOT3, '第三场', '第三句字幕', { style: 'night' }),
    ],
    sounds: [
      {
        id: SOUND1,
        kind: 'music',
        name: '背景配乐',
        src: AUDIO_SRC,
        sourceFrames: 300,
        model: 'local',
        start: 0,
        offset: 0,
        frames: 240,
        gain: 0.5,
        fadeIn: 10,
        fadeOut: 10,
        loop: false,
        muted: false,
      },
      {
        id: SOUND2,
        kind: 'effect',
        name: '环境音效',
        src: AUDIO_SRC2,
        sourceFrames: 120,
        model: 'local',
        start: 60,
        offset: 0,
        frames: 60,
        gain: 0.8,
        fadeIn: 0,
        fadeOut: 5,
        loop: false,
        muted: false,
      },
    ],
    ...overrides,
  };
}

function saveHandler() {
  let calls = 0;
  return (params) => {
    calls += 1;
    return { ...params.project, revision: params.project.revision + 1 };
  };
}

test('workflow 列表与 schema/annotations 符合公共契约', () => {
  assert.equal(workflows.length, 5);
  const names = workflows.map((item) => item.name);
  assert.deepEqual(names, [
    'vmaker_create_project',
    'vmaker_clone_demo',
    'vmaker_project_summary',
    'vmaker_edit_project',
    'vmaker_render',
  ]);
  for (const item of workflows) {
    assert.ok(item.name.startsWith('vmaker_'));
    assert.equal(typeof item.description, 'string');
    assert.ok(item.description.length > 0);
    assert.equal(typeof item.run, 'function');
    assert.equal(item.inputSchema.type, 'object');
    assert.equal(typeof item.inputSchema.properties, 'object');
    assert.ok(Array.isArray(item.inputSchema.required));
    assert.equal(item.inputSchema.additionalProperties, false);
    assert.equal(typeof item.annotations.readOnlyHint, 'boolean');
    assert.equal(typeof item.annotations.destructiveHint, 'boolean');
    assert.equal(typeof item.annotations.openWorldHint, 'boolean');
    assert.equal(item.annotations.openWorldHint, false);
  }
  assert.deepEqual(tool('vmaker_create_project').inputSchema.required, ['name', 'shots']);
  assert.deepEqual(tool('vmaker_clone_demo').inputSchema.required, ['id', 'name']);
  assert.deepEqual(tool('vmaker_project_summary').inputSchema.required, ['id']);
  assert.deepEqual(tool('vmaker_edit_project').inputSchema.required, ['id', 'revision']);
  assert.deepEqual(tool('vmaker_render').inputSchema.required, ['id', 'revision']);
  assert.equal(tool('vmaker_project_summary').annotations.readOnlyHint, true);
  assert.equal(tool('vmaker_edit_project').annotations.destructiveHint, true);
  assert.ok(!('url' in tool('vmaker_render').inputSchema.properties));
  assert.ok(!('agent' in tool('vmaker_render').inputSchema.properties));
  assert.ok(!('path' in tool('vmaker_edit_project').inputSchema.properties));
});

test('create_project 按模板生成可播放分镜并保存', async () => {
  const handler = saveHandler();
  const { ctx, calls } = fakeCtx({ 'project.save.one': handler });
  const longCaption = '12345678901234567890';
  const result = await tool('vmaker_create_project').run({
    name: '  新片  ',
    shots: [
      { title: '开场', caption: '第一句字幕', frames: 90 },
      { title: '中段', caption: longCaption },
      { title: '收尾', caption: '第三句', style: 'night', art: 'paper2' },
    ],
  }, ctx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'project.save.one');
  const project = calls[0].params.project;
  assert.equal(project.revision, 0);
  assert.equal(project.name, '新片');
  assert.match(project.id, /^[0-9a-f-]{36}$/);
  assert.equal(project.shots.length, 3);
  const [s0, s1, s2] = project.shots;
  assert.equal(s0.frames, 90);
  assert.deepEqual(s0.draft, { title: '开场', caption: '第一句字幕' });
  assert.deepEqual(s0.placed, { title: '开场', caption: '第一句字幕', style: 'mint', accent: '' });
  assert.deepEqual(s0.choices.map((c) => c.style), ['mint', 'paper']);
  assert.equal(s0.selected, 0);
  assert.equal(s0.art, 'type');
  assert.equal(s1.frames, 120);
  assert.equal(s1.draft.caption, longCaption);
  assert.deepEqual(s1.choices.map((c) => c.style), ['paper', 'night']);
  assert.equal(s2.placed.style, 'night');
  assert.equal(s2.art, 'paper2');
  assert.notEqual(s0.id, s1.id);
  assert.deepEqual(result, { id: project.id, name: '新片', revision: 1, shotCount: 3 });
  assert.doesNotThrow(() => JSON.stringify(result));
});

test('create_project 支持默认样式与标题回退，拒绝非法输入与危险字段', async () => {
  const { ctx, calls } = fakeCtx({ 'project.save.one': saveHandler() });
  const created = await tool('vmaker_create_project').run({
    name: '默认样式',
    style: 'night',
    shots: [{ title: '标题' }, { title: '标题二', style: 'mint' }],
  }, ctx);
  assert.equal(created.shotCount, 2);
  const project = calls[0].params.project;
  assert.equal(project.shots[0].placed.style, 'night');
  assert.equal(project.shots[0].draft.caption, '标题');
  assert.equal(project.shots[1].placed.style, 'mint');

  const badInputs = [
    { name: '', shots: [{ title: 'a' }] },
    { name: 'x', shots: [] },
    { name: 'x', shots: [{ title: '' }] },
    { name: 'x', shots: [{ title: 'a'.repeat(33) }] },
    { name: 'x', shots: [{ title: 'a', caption: 'b'.repeat(65) }] },
    { name: 'x', shots: [{ title: 'a', frames: 10 }] },
    { name: 'x', shots: [{ title: 'a', frames: 1810 }] },
    { name: 'x', shots: [{ title: 'a', frames: 90.5 }] },
    { name: 'x', shots: [{ title: 'a', style: 'neon' }] },
    { name: 'x', shots: [{ title: 'a', path: '/tmp/x' }] },
    { name: 'x', shots: [{ title: 'a' }], url: 'http://evil.example' },
    JSON.parse('{"name":"x","shots":[{"title":"a"}],"__proto__":{"polluted":true}}'),
  ];
  let before = calls.length;
  for (const input of badInputs) {
    await assert.rejects(() => tool('vmaker_create_project').run(input, ctx));
  }
  assert.equal(calls.length, before);
});

test('clone_demo 生成新项目并完整保留媒体与时间轴', async () => {
  const demo = makeProject({ id: DEMO_ID, name: '原始示例', revision: 0 });
  const { ctx, calls } = fakeCtx({
    'demo.get.one': demo,
    'project.save.one': saveHandler(),
  });
  const result = await tool('vmaker_clone_demo').run({ id: DEMO_ID, name: '我的副本' }, ctx);
  assert.equal(calls[0].method, 'demo.get.one');
  assert.deepEqual(calls[0].params, { id: DEMO_ID });
  assert.equal(calls[1].method, 'project.save.one');
  const project = calls[1].params.project;
  assert.notEqual(project.id, DEMO_ID);
  assert.match(project.id, /^[0-9a-f-]{36}$/);
  assert.equal(project.name, '我的副本');
  assert.equal(project.revision, 0);
  assert.deepEqual(project.shots, demo.shots);
  assert.deepEqual(project.sounds, demo.sounds);
  assert.deepEqual(project.shots[0].placed.image, demo.shots[0].placed.image);
  assert.equal(project.shots[0].frames, demo.shots[0].frames);
  assert.deepEqual(result, { id: project.id, name: '我的副本', revision: 1, shotCount: 3 });
  assert.equal(demo.id, DEMO_ID);
});

test('clone_demo 拒绝非法示例数据与未知字段', async () => {
  const { ctx, calls } = fakeCtx({ 'demo.get.one': { id: DEMO_ID }, 'project.save.one': saveHandler() });
  await assert.rejects(() => tool('vmaker_clone_demo').run({ id: DEMO_ID, name: 'x' }, ctx), /示例项目数据无效/);
  await assert.rejects(() => tool('vmaker_clone_demo').run({ id: 'not-uuid', name: 'x' }, ctx));
  await assert.rejects(() => tool('vmaker_clone_demo').run({ id: DEMO_ID, name: 'x', path: '/tmp/a' }, ctx));
  await assert.rejects(() => tool('vmaker_clone_demo').run({ id: DEMO_ID, name: '' }, ctx));
  assert.equal(calls.filter((call) => call.method === 'project.save.one').length, 0);
});

test('project_summary 返回紧凑分镜与音轨信息', async () => {
  const project = makeProject();
  project.shots[1].voice.text = '过时字幕';
  const { ctx, calls } = fakeCtx({ 'project.get.one': project });
  const summary = await tool('vmaker_project_summary').run({ id: PROJECT_ID }, ctx);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, { id: PROJECT_ID });
  assert.equal(summary.id, PROJECT_ID);
  assert.equal(summary.name, '测试工程');
  assert.equal(summary.revision, 3);
  assert.equal(summary.shotCount, 3);
  assert.equal(summary.totalFrames, 360);
  assert.equal(summary.durationSec, 12);
  assert.equal(summary.shots.length, 3);
  assert.deepEqual(summary.shots[0], {
    index: 0,
    id: SHOT1,
    start: 0,
    frames: 120,
    end: 120,
    title: '第一场',
    caption: '第一句字幕',
    style: 'mint',
    art: 'paper0',
    selected: 0,
    choiceCount: 2,
    voiceState: 'ready',
    media: { image: IMAGE_ID },
    hasText: true,
  });
  assert.equal(summary.shots[0].placed, undefined);
  assert.equal(summary.shots[0].choices, undefined);
  assert.equal(summary.shots[1].voiceState, 'stale');
  assert.equal(summary.sounds.length, 2);
  assert.deepEqual(summary.sounds[0], {
    index: 0,
    id: SOUND1,
    kind: 'music',
    name: '背景配乐',
    start: 0,
    end: 240,
    frames: 240,
    offset: 0,
    sourceFrames: 300,
    gain: 0.5,
    fadeIn: 10,
    fadeOut: 10,
    loop: false,
    muted: false,
  });
  assert.ok(!('src' in summary.sounds[0]));
});

test('edit_project 改名并同步分镜标题字幕，同时保留媒体和其他数据', async () => {
  const original = makeProject();
  const snapshot = JSON.parse(JSON.stringify(original));
  const { ctx, calls } = fakeCtx({
    'project.get.one': (params) => original,
    'project.save.one': saveHandler(),
  });
  const result = await tool('vmaker_edit_project').run({
    id: PROJECT_ID,
    revision: 3,
    name: '  改名后  ',
    shots: [{ index: 0, title: '新标题', caption: '新字幕' }],
  }, ctx);
  assert.equal(calls[0].method, 'project.get.one');
  assert.equal(calls[1].method, 'project.save.one');
  const savedProject = calls[1].params.project;
  assert.equal(savedProject.revision, 3);
  assert.equal(savedProject.name, '改名后');
  const shot = savedProject.shots[0];
  assert.deepEqual(shot.draft, { title: '新标题', caption: '新字幕' });
  assert.equal(shot.placed.title, '新标题');
  assert.equal(shot.placed.caption, '新字幕');
  assert.equal(shot.placed.style, 'mint');
  assert.deepEqual(shot.placed.image, snapshot.shots[0].placed.image);
  assert.deepEqual(shot.choices[0].image, snapshot.shots[0].choices[0].image);
  assert.equal(shot.choices[0].title, '新标题');
  assert.equal(shot.choices[0].caption, '新字幕');
  assert.equal(shot.choices[1].title, '新标题');
  assert.equal(shot.choices[1].caption, '新字幕');
  assert.deepEqual(shot.voice, snapshot.shots[0].voice);
  assert.deepEqual(shot.text, snapshot.shots[0].text);
  assert.deepEqual(savedProject.shots[1], snapshot.shots[1]);
  assert.deepEqual(savedProject.shots[2], snapshot.shots[2]);
  assert.deepEqual(savedProject.sounds, snapshot.sounds);
  assert.deepEqual(original, snapshot);
  assert.deepEqual(result, { id: PROJECT_ID, name: '改名后', revision: 4, shotCount: 3 });
});

test('edit_project 修改样式/时长/选中候选且不丢失媒体', async () => {
  const original = makeProject();
  const { ctx, calls } = fakeCtx({
    'project.get.one': original,
    'project.save.one': saveHandler(),
  });
  await tool('vmaker_edit_project').run({
    id: PROJECT_ID,
    revision: 3,
    shots: [{ id: SHOT2, style: 'night', frames: 150, selected: 1 }],
  }, ctx);
  const savedProject = calls[1].params.project;
  const shot = savedProject.shots[1];
  assert.equal(shot.frames, 150);
  assert.equal(shot.selected, 1);
  assert.equal(shot.placed.title, '第二场');
  assert.equal(shot.placed.style, 'night');
  assert.deepEqual(shot.choices[1], {
    title: '第二场',
    caption: '第二句字幕',
    style: 'night',
    accent: '',
  });
  assert.equal(shot.draft.title, '第二场');
  assert.deepEqual(shot.voice, original.shots[1].voice);
  assert.deepEqual(savedProject.shots[0], original.shots[0]);
});

test('edit_project 拒绝截断 3D/动态画面关键帧的时长修改', async () => {
  const with3d = makeProject();
  with3d.shots[0].models3d = [{ id: 'obj-1', end: 150 }];
  let saved = false;
  const { ctx } = fakeCtx({
    'project.get.one': with3d,
    'project.save.one': () => { saved = true; return with3d; },
  });
  await assert.rejects(
    () => tool('vmaker_edit_project').run({
      id: PROJECT_ID,
      revision: 3,
      shots: [{ index: 0, frames: 120 }],
    }, ctx),
    /3D/,
  );
  assert.equal(saved, false);

  const withMotion = makeProject();
  withMotion.shots[0].motion = {
    main: { keys: [{ frame: 100 }] },
    layers: [{ end: 119 }],
  };
  const fake2 = fakeCtx({
    'project.get.one': withMotion,
    'project.save.one': () => { saved = true; return withMotion; },
  });
  await assert.rejects(
    () => tool('vmaker_edit_project').run({
      id: PROJECT_ID,
      revision: 3,
      shots: [{ index: 0, frames: 90 }],
    }, fake2.ctx),
    /关键帧/,
  );
  await assert.rejects(
    () => tool('vmaker_edit_project').run({
      id: PROJECT_ID,
      revision: 3,
      shots: [{ index: 0, frames: 1810 }],
    }, ctx),
  );
  assert.equal(saved, false);
});

test('edit_project 支持调序、move、插入与删除并保留其他分镜媒体', async () => {
  const original = makeProject();
  {
    const { ctx, calls } = fakeCtx({
      'project.get.one': original,
      'project.save.one': saveHandler(),
    });
    await tool('vmaker_edit_project').run({
      id: PROJECT_ID,
      revision: 3,
      order: [2, 0, 1],
    }, ctx);
    const savedProject = calls[1].params.project;
    assert.deepEqual(savedProject.shots.map((s) => s.id), [SHOT3, SHOT1, SHOT2]);
    assert.deepEqual(savedProject.shots[1], original.shots[0]);
    assert.deepEqual(savedProject.shots[2], original.shots[1]);
  }
  {
    const { ctx, calls } = fakeCtx({
      'project.get.one': original,
      'project.save.one': saveHandler(),
    });
    await tool('vmaker_edit_project').run({
      id: PROJECT_ID,
      revision: 3,
      shots: [{ op: 'move', from: 0, to: 2 }],
    }, ctx);
    assert.deepEqual(calls[1].params.project.shots.map((s) => s.id), [SHOT2, SHOT3, SHOT1]);
  }
  {
    const { ctx, calls } = fakeCtx({
      'project.get.one': original,
      'project.save.one': saveHandler(),
    });
    await tool('vmaker_edit_project').run({
      id: PROJECT_ID,
      revision: 3,
      shots: [
        { op: 'insert', at: 1, title: '插入场', caption: '插入字幕', frames: 135, style: 'night' },
        { op: 'delete', id: SHOT3 },
      ],
    }, ctx);
    const savedProject = calls[1].params.project;
    assert.equal(savedProject.shots.length, 3);
    assert.equal(savedProject.shots[0].id, SHOT1);
    assert.equal(savedProject.shots[1].draft.title, '插入场');
    assert.equal(savedProject.shots[1].frames, 135);
    assert.equal(savedProject.shots[1].placed.style, 'night');
    assert.equal(savedProject.shots[2].id, SHOT2);
    assert.deepEqual(savedProject.shots[2].placed.image, original.shots[1].placed.image);
    assert.deepEqual(savedProject.sounds, original.sounds);
  }
  {
    const { ctx, calls } = fakeCtx({
      'project.get.one': original,
      'project.save.one': saveHandler(),
    });
    await tool('vmaker_edit_project').run({
      id: PROJECT_ID,
      revision: 3,
      shots: [{ title: '追加分镜', caption: '追加字幕' }],
    }, ctx);
    const savedProject = calls[1].params.project;
    assert.equal(savedProject.shots.length, 4);
    assert.equal(savedProject.shots[3].draft.title, '追加分镜');
    assert.equal(savedProject.shots[3].frames, 90);
  }
  {
    const single = makeProject({ shots: [makeShot(SHOT1, '唯一', '唯一字幕')] });
    const { ctx } = fakeCtx({ 'project.get.one': single, 'project.save.one': saveHandler() });
    await assert.rejects(
      () => tool('vmaker_edit_project').run({
        id: PROJECT_ID,
        revision: 3,
        shots: [{ op: 'delete', index: 0 }],
      }, ctx),
      /至少保留 1 个分镜/,
    );
  }
});

test('edit_project 批量更新、新增、删除音轨并校验音轨约束', async () => {
  const original = makeProject();
  const { ctx, calls } = fakeCtx({
    'project.get.one': original,
    'project.save.one': saveHandler(),
  });
  await tool('vmaker_edit_project').run({
    id: PROJECT_ID,
    revision: 3,
    shots: [{ index: 0, frames: 130 }],
    sounds: [
      { op: 'update', index: 0, muted: true, gain: 0.25, start: 30 },
      { op: 'remove', soundId: SOUND2 },
      {
        op: 'add',
        kind: 'effect',
        name: '新音效',
        src: AUDIO_SRC2,
        sourceFrames: 100,
        model: 'local',
        start: 10,
        frames: 50,
        gain: 0.8,
      },
    ],
  }, ctx);
  const savedProject = calls[1].params.project;
  assert.equal(savedProject.shots[0].frames, 130);
  assert.equal(savedProject.shots[0].placed.title, '第一场');
  assert.equal(savedProject.sounds.length, 2);
  assert.equal(savedProject.sounds[0].id, SOUND1);
  assert.equal(savedProject.sounds[0].muted, true);
  assert.equal(savedProject.sounds[0].gain, 0.25);
  assert.equal(savedProject.sounds[0].start, 30);
  assert.equal(savedProject.sounds[0].src, AUDIO_SRC);
  assert.equal(savedProject.sounds[1].name, '新音效');
  assert.match(savedProject.sounds[1].id, /^[0-9a-f-]{36}$/);
  assert.equal(savedProject.sounds[1].offset, 0);
  assert.equal(savedProject.sounds[1].fadeIn, 0);
  assert.equal(savedProject.sounds[1].fadeOut, 0);
  assert.equal(savedProject.sounds[1].loop, false);
  assert.equal(savedProject.sounds[1].muted, false);

  const rejects = [
    { sounds: [{ op: 'update', index: 0, gain: 2 }] },
    { sounds: [{ op: 'update', index: 0, fadeIn: 300, fadeOut: 100 }] },
    { sounds: [{ op: 'update', index: 0, offset: 299, frames: 2 }] },
    { sounds: [{ op: 'update', index: 0, src: AUDIO_SRC2 }] },
    { sounds: [{ op: 'remove', index: 99 }] },
    { sounds: [{ op: 'add', kind: 'music', name: 'x', src: '/etc/passwd', sourceFrames: 10, model: 'local', start: 0, frames: 10 }] },
    { sounds: [{ op: 'add', kind: 'music', name: 'x', src: AUDIO_SRC, sourceFrames: 10, model: 'local', start: 0, frames: 10, path: '/tmp/x' }] },
  ];
  for (const patch of rejects) {
    const { ctx: badCtx, calls: badCalls } = fakeCtx({
      'project.get.one': original,
      'project.save.one': saveHandler(),
    });
    await assert.rejects(() => tool('vmaker_edit_project').run({
      id: PROJECT_ID,
      revision: 3,
      ...patch,
    }, badCtx));
    assert.equal(badCalls.filter((call) => call.method === 'project.save.one').length, 0);
  }
});

test('edit_project 对版本冲突、非法参数与危险字段不保存', async () => {
  const original = makeProject({ revision: 5 });
  const { ctx, calls } = fakeCtx({
    'project.get.one': original,
    'project.save.one': saveHandler(),
  });
  await assert.rejects(
    () => tool('vmaker_edit_project').run({ id: PROJECT_ID, revision: 4, name: 'x' }, ctx),
    (error) => error.code === 'CONFLICT',
  );
  const badInputs = [
    JSON.parse('{"id":"' + PROJECT_ID + '","revision":5,"__proto__":{"x":1}}'),
    JSON.parse('{"id":"' + PROJECT_ID + '","revision":5,"path":"/tmp/a"}'),
    { id: PROJECT_ID, revision: 5, url: 'http://evil.example' },
    { id: PROJECT_ID, revision: 5, project: { id: PROJECT_ID } },
    { id: PROJECT_ID, revision: 5, shots: [{ index: 0, title: 'x', path: '/tmp/a' }] },
    { id: PROJECT_ID, revision: 5, shots: [{ op: 'delete', index: 9 }] },
    { id: PROJECT_ID, revision: 5, shots: [{ op: 'bad', index: 0 }] },
    { id: PROJECT_ID, revision: 5, shots: [{ index: 0, title: 'a'.repeat(33) }] },
    { id: PROJECT_ID, revision: 5, shots: [{ index: 0, caption: 'a'.repeat(65) }] },
    { id: PROJECT_ID, revision: 5, shots: [{ index: 0, style: 'neon' }] },
    { id: PROJECT_ID, revision: 5, order: [0, 0, 1] },
    { id: PROJECT_ID, revision: 5, order: [0, 1] },
    { id: PROJECT_ID, revision: 5, order: [0, 1, 9] },
    { id: PROJECT_ID, revision: 5, shots: [{ op: 'move', from: 0 }] },
    { id: PROJECT_ID, revision: 5, shots: [{ op: 'move', from: 0, to: 9 }] },
    { id: 'not-uuid', revision: 5, name: 'x' },
  ];
  for (const input of badInputs) {
    await assert.rejects(() => tool('vmaker_edit_project').run(input, ctx));
  }
  assert.equal(calls.filter((call) => call.method === 'project.save.one').length, 0);
  assert.deepEqual(original, makeProject({ revision: 5 }));
});

test('render 读取精确版本并强制 agent:false，返回完整本机 URL', async () => {
  const project = makeProject();
  const renderHandler = {
    url: '/exports/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.mp4',
    frames: 360,
    mix: { audio: true },
  };
  const { ctx, calls } = fakeCtx({
    'project.get.one': project,
    'media.render.mp4': renderHandler,
  });
  const result = await tool('vmaker_render').run({
    id: PROJECT_ID,
    revision: 3,
    preset: '1080p',
    mute: true,
    queue: true,
  }, ctx);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, 'project.get.one');
  assert.deepEqual(calls[0].params, { id: PROJECT_ID });
  assert.equal(calls[1].method, 'media.render.mp4');
  assert.equal(calls[1].params.agent, false);
  assert.equal(calls[1].params.preset, '1080p');
  assert.equal(calls[1].params.mute, true);
  assert.equal(calls[1].params.queue, true);
  assert.deepEqual(calls[1].params.project, project);
  assert.deepEqual(result, {
    id: PROJECT_ID,
    name: '测试工程',
    revision: 3,
    shotCount: 3,
    url: `${BASE}/exports/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.mp4`,
    preset: '1080p',
    mute: true,
    frames: 360,
    mix: { audio: true },
  });
});

test('render 使用默认 720p/非静音/不排队，并拒绝版本冲突与任意 URL', async () => {
  const project = makeProject();
  const handler = (params) => ({
    url: '/exports/test.mp4',
    frames: 10,
    mix: null,
    seen: params,
  });
  {
    const { ctx, calls } = fakeCtx({
      'project.get.one': project,
      'media.render.mp4': handler,
    });
    const result = await tool('vmaker_render').run({ id: PROJECT_ID, revision: 3 }, ctx);
    assert.equal(calls[1].params.preset, '720p');
    assert.equal(calls[1].params.mute, false);
    assert.equal(calls[1].params.queue, false);
    assert.equal(calls[1].params.agent, false);
    assert.equal(result.url, `${BASE}/exports/test.mp4`);
  }
  {
    const { ctx, calls } = fakeCtx({
      'project.get.one': project,
      'media.render.mp4': handler,
    });
    await assert.rejects(
      () => tool('vmaker_render').run({ id: PROJECT_ID, revision: 2 }, ctx),
      (error) => error.code === 'CONFLICT',
    );
    assert.equal(calls.length, 1);
  }
  const badUrls = [
    'https://evil.example/x.mp4',
    'http://127.0.0.1:5288/exports/x.mp4',
    '//evil.example/x.mp4',
    '/etc/passwd',
    '/exports/../secret.mp4',
    '/exports/a..b.mp4',
    '/exports/a/b.mp4',
    '/exports/abc.txt',
    '/exports/abc.mp4?x=1',
    '/exports/abc.mp4#hash',
    '/exports/abc\\def.mp4',
    'javascript:alert(1)',
    'file:///etc/passwd',
  ];
  for (const url of badUrls) {
    const { ctx } = fakeCtx({
      'project.get.one': project,
      'media.render.mp4': { url },
    });
    await assert.rejects(
      () => tool('vmaker_render').run({ id: PROJECT_ID, revision: 3 }, ctx),
      (error) => error.code === 'RENDER_FAILED',
      `should reject ${url}`,
    );
  }
  for (const base of ['http://evil.example:5288', 'https://127.0.0.1:5288', 'not-a-url']) {
    const { ctx } = fakeCtx({
      'project.get.one': project,
      'media.render.mp4': { url: '/exports/test.mp4' },
    }, { base });
    await assert.rejects(() => tool('vmaker_render').run({ id: PROJECT_ID, revision: 3 }, ctx));
  }
  const { ctx, calls } = fakeCtx({
    'project.get.one': project,
    'media.render.mp4': { url: '/exports/test.mp4' },
  });
  for (const extra of [{ agent: true }, { url: 'http://127.0.0.1:5288/exports/x.mp4' }, { path: '/tmp/x' }]) {
    await assert.rejects(() => tool('vmaker_render').run({ id: PROJECT_ID, revision: 3, ...extra }, ctx));
  }
  assert.equal(calls.length, 0);
});

test('render 处理中止信号与 RPC 错误码', async () => {
  const project = makeProject();
  const aborted = new AbortController();
  aborted.abort();
  {
    const { ctx, calls } = fakeCtx({
      'project.get.one': project,
      'media.render.mp4': { url: '/exports/test.mp4' },
    }, { signal: aborted.signal });
    await assert.rejects(
      () => tool('vmaker_render').run({ id: PROJECT_ID, revision: 3 }, ctx),
      (error) => error.code === 'CANCELLED',
    );
    assert.equal(calls.length, 0);
  }
  {
    const failure = new Error('项目不存在');
    failure.code = 'NOT_FOUND';
    const { ctx } = fakeCtx({
      'project.get.one': () => { throw failure; },
    });
    await assert.rejects(
      () => tool('vmaker_project_summary').run({ id: PROJECT_ID }, ctx),
      (error) => error.code === 'NOT_FOUND' && /项目不存在/.test(error.message),
    );
  }
  {
    const { ctx } = fakeCtx({});
    await assert.rejects(() => tool('vmaker_project_summary').run({ id: PROJECT_ID }, {}));
  }
});
