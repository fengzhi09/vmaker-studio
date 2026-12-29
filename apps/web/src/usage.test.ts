import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { makeProject, type SoundClip } from '@vmaker/shared';
import { directedProject } from './shotCreation';
import { generationUsage, groupUsage, measure, modelLabel, parseUsage, usageContext, usedAudio, type UsageEntry } from './usage';

function request(patch: Partial<UsageEntry> = {}): UsageEntry {
  return {
    id: randomUUID(), at: '2026-12-18T10:30:00Z', stage: 'director', model: 'MiniMax-M4', status: 'ok',
    ...patch,
  };
}

test('总量优先用回执，其次取完整输入加输出，缓存只算一次，零值有效', () => {
  const entries = [
    request({ input: 100, cached: 60, output: 25, total: 130 }),
    request({ input: 90, cached: 0, output: 30 }),
    request({ input: 0, cached: 0, output: 0, status: 'error' }),
  ];
  assert.deepEqual(measure(entries, 'total'), { value: 250, samples: 3, complete: true });
  assert.deepEqual(measure(entries, 'cached'), { value: 60, samples: 3, complete: true });
  assert.deepEqual(measure(entries, 'speed'), { value: undefined, samples: 0, complete: false });
});

test('缺回执只展示已知小计，总量不能反推输入，速率只用输出与耗时成对的样本', () => {
  const entries = [
    request({ output: 20, elapsedMs: 1000, total: 100 }),
    request({ output: 60, elapsedMs: 3000, status: 'error' }),
    request({ output: 0, elapsedMs: 1000, status: 'cancelled' }),
    request({ output: 500 }), request({ elapsedMs: 5000 }), request({ status: 'unknown' }),
  ];
  assert.deepEqual(measure(entries, 'total'), { value: 100, samples: 1, complete: false });
  assert.deepEqual(measure(entries, 'input'), { value: undefined, samples: 0, complete: false });
  assert.deepEqual(measure(entries, 'speed'), { value: 16, samples: 3, complete: false });
  assert.deepEqual(measure(entries, 'output'), { value: 580, samples: 4, complete: false });
});

test('同一镜号的重试保留，按模型和阶段分组，按实际时间倒序显示', () => {
  const a = request({ status: 'error', stage: 'code', shot: 3 });
  const b = request({ stage: 'code', shot: 3, at: '2026-12-18T18:31:00+08:00' });
  const c = request({ stage: 'agent', model: 'MiniMax-M3.1-Flash' });
  const { entries } = parseUsage({ entries: [a, { ...b, prompt: '原文不能进入明细' }, c, request()] });
  assert.deepEqual(entries[0], b);
  assert.deepEqual(groupUsage(entries, false).map(g => g.entries.length), [3, 1]);
  assert.deepEqual(groupUsage(entries, true).map(g => g.entries.length), [2, 1, 1]);
  assert.deepEqual(parseUsage({ entries: [] }), { entries: [], images: [] });
  for (const bad of [{}, { entries: [a, a] }, { entries: [request({ output: -1 })] },
    { entries: [request({ elapsedMs: 0 })] }, { entries: [request({ model: 'sk-test' })] }]) {
    assert.throws(() => parseUsage(bad));
  }
});

test('现用声音按源文件去重，原文按字符统计，音乐按源时长统计，区分导入与生成', () => {
  const project = makeProject('配音', '一句。二句。三句。');
  assert.deepEqual(usedAudio(project), []);
  const voice = { id: '1'.repeat(64), text: '晴🌙。', speed: 1, voice: 'A', model: 'speech-01', frames: 50 };
  project.shots[0].voice = voice;
  project.shots[1].voice = { ...voice };
  project.shots[2].voice = { ...voice, text: '夏夜', id: '2'.repeat(64) };
  const music: SoundClip = {
    id: randomUUID(), src: 'a'.repeat(64), kind: 'music', name: '音乐', model: 'music-3.0',
    frames: 180, sourceFrames: 60, offset: 0, gain: .2, fadeIn: 0, fadeOut: 0, start: 0, muted: false, loop: true,
  };
  project.sounds = [music, { ...music, id: randomUUID(), frames: 30 },
    { ...music, id: randomUUID(), src: 'b'.repeat(64), model: 'local', muted: true },
    { ...music, id: randomUUID(), src: 'c'.repeat(64), kind: 'effect' }];
  assert.deepEqual(usedAudio(project, text => text.length).map(row => row.characters), [6, 0, 0, 0]);
  assert.deepEqual(usedAudio(project), [
    { kind: 'voice', model: 'speech-01', clips: 2, characters: 5, frames: 100 },
    { kind: 'music', model: 'music-3.0', clips: 1, characters: 0, frames: 60 },
    { kind: 'music', model: 'local', clips: 1, characters: 0, frames: 60 },
    { kind: 'effect', model: 'music-3.0', clips: 1, characters: 0, frames: 60 },
  ]);
});

test('创意分镜重试与保存复用预建项目编号，镜号从 1 起算', () => {
  const id = randomUUID();
  const raw = { title: '测试', shots: [{ narration: '船来了。', direction: '左侧' }] };
  for (let i = 0; i < 2; i++) {
    assert.equal(directedProject(raw, id).id, id);
    assert.deepEqual(usageContext(id), { usageContext: { projectId: id } });
  }
  assert.deepEqual(usageContext(id, 2), { usageContext: { projectId: id, shot: 3 } });
});

test('图片回执单列，图片输入已包含在总输入中，历史记录可省略图片数组', () => {
  const text = request({ input: 10, output: 5 });
  const image = { ...request({ input: 500, output: 800 }), stage: 'image', imageInput: 400 };
  const parsed = parseUsage({ entries: [text], images: [image] });
  assert.deepEqual(parsed.images, [image]);
  assert.deepEqual(parseUsage({ entries: [text] }).images, []);
  assert.equal(measure(parsed.entries, 'total').value, 15);
  assert.throws(() => parseUsage({ entries: [image] }));
  assert.throws(() => parseUsage({ entries: [text], images: [{ ...image, imageInput: -1 }] }));
});

test('本次生成从首个分镜请求起算，复用旧素材不重复计费，原工程及全片时长不变', () => {
  const before = makeProject('测试', '一。二。');
  const voice = { id: 'a'.repeat(64), text: '一。', voice: 'one', frames: 55, speed: 1, model: 'speech-2.8-hd' };
  const music: SoundClip = {
    id: randomUUID(), src: 'b'.repeat(64), kind: 'music', name: '音乐', model: 'music-3.0',
    frames: 180, sourceFrames: 60, offset: 0, gain: .2, fadeIn: 0, fadeOut: 0, start: 0, muted: false, loop: true,
  };
  before.shots[0].voice = voice;
  before.shots[0].placed.image = { id: 'd'.repeat(64), model: 'image-01', prompt: '旧图' };
  before.sounds = [music];
  const current = structuredClone(before);
  current.shots[1].voice = { ...voice, id: 'c'.repeat(64), text: '二。' };
  current.shots[1].choices.push(current.shots[0].placed);
  current.sounds?.push({ ...music, id: randomUUID(), src: 'e'.repeat(64) });
  const old = request({ at: '2026-12-18T10:29:59Z' });
  const director = request();
  const picture = { ...request(), stage: 'image' as const };
  const data = { entries: [old, director], images: [picture] };
  const run = generationUsage(current, data, { before, startedAt: Date.parse(director.at) });
  assert.deepEqual(run.entries, [director]);
  assert.deepEqual(run.images, [picture]);
  assert.deepEqual(usedAudio(run.project).map(row => row.clips), [1, 1]);
  assert.deepEqual(usedAudio(current).map(row => row.clips), [2, 2]);
  assert.ok(!run.project.shots[1].choices.at(-1)?.image && current.shots[1].choices.at(-1)?.image);
  assert.deepEqual(run.project.shots.map(s => s.frames), current.shots.map(s => s.frames));
});

test('动画重试保留同一镜头编号与每次请求的实际帧数，老回执兼容', () => {
  const id = randomUUID(), shotId = randomUUID();
  assert.deepEqual(usageContext(id, 2, shotId), { usageContext: { projectId: id, shot: 3, shotId } });
  const attempts = [request({ stage: 'code', shotId, frames: 180 }), request({ stage: 'code', shotId, frames: 120 })];
  assert.deepEqual(parseUsage({ entries: attempts }).entries, attempts);
  assert.throws(() => parseUsage({ entries: [request({ frames: 0 })] }));
  assert.throws(() => parseUsage({ entries: [request({ shotId: '非法编号' })] }));
});

test('模型标签区分 MCODE、本地与平台选择，兼容带斜线的模型名', () => {
  assert.equal(modelLabel('mcode-music'), 'MCODE 连接器');
  assert.equal(modelLabel('mcode-speech'), 'MCODE 语音 · 版本由平台选择');
  assert.equal(modelLabel('mcode-image'), 'MCODE 生图 · 版本由平台选择');
  assert.equal(modelLabel('mcode:minimax/MiniMax-M4'), 'MCODE 连接器 · minimax/MiniMax-M4');
  assert.equal(modelLabel('mcode:'), 'MCODE 连接器 · 版本由平台选择');
  assert.equal(modelLabel('local:qwen2.5'), '本地服务 · qwen2.5');
  assert.equal(modelLabel('local:'), '本地服务 · 未指定模型');
  assert.ok(!modelLabel('local:qwen2.5').includes('免费'));
  const { entries } = parseUsage({ entries: [
    request({ model: 'mcode:minimax/MiniMax-M4' }),
    request({ model: 'local:qwen2.5' }),
  ] });
  assert.deepEqual(entries.map(e => e.model).sort(), ['local:qwen2.5', 'mcode:minimax/MiniMax-M4']);
});
