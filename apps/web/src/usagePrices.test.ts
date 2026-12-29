import assert from 'node:assert/strict';
import test from 'node:test';
import { makeProject, type SoundClip } from '@vmaker/shared';
import type { UsageEntry } from './usage';
import { audioPrices, comparePrices, imagePrice, minimumSaving, pictureCosts, shortAmount, speechUnits, trialAmount, usageSummary } from './usagePrices';

function request(patch: Partial<UsageEntry> = {}): UsageEntry {
  return {
    id: crypto.randomUUID(), at: '2026-12-18T00:00:00Z', stage: 'code', model: 'MiniMax-M4', status: 'ok',
    ...patch,
  };
}

const close = (value: number, expected: number) => assert.ok(Math.abs(value - expected) < 1e-10, String(value));

test('按总帧数直接折算秒数，缓存不重复，失败重试纳入，编导单列，混音和助手不计', () => {
  const project = makeProject('影片', '第一段。第二段。');
  project.shots[0].frames = 31;
  project.shots[1].frames = 47;
  const result = comparePrices(project, [
    request({ input: 10000, cached: 6000, output: 3000 }),
    request({ status: 'error', input: 2000, cached: 0, output: 100 }),
    request({ stage: 'director', model: 'MiniMax-M3.1-Flash', input: 10000, cached: 5000, output: 1000 }),
    request({ stage: 'agent', total: 1e6 }), request({ stage: 'assistant' }),
  ]);
  assert.equal(result.frames, 78);
  close(result.alternatives[0].total, 2.6 * .9936);
  close(result.alternatives[1].total, 1.30);
  close(result.code.cost!.low, .0938);
  close(result.withDirector!.high, .1033);
  close(result.alternatives[1].saving!.low, 1.3 - .0938);
  close(result.alternatives[1].percent!, (1.3 - .0938) * 100 / 1.3);
  assert.equal(result.partial, false);
});

test('红灯笼旧账按 13 次总量保留区间，3 次失败没有可计用量，不给完整节省比例', () => {
  const project = makeProject('红灯笼', '一段。');
  project.shots[0].frames = 3600;
  const entries = Array.from({ length: 13 }, (_, i) => request({ total: i ? 16000 : 24576 }));
  for (let i = 0; i < 3; i++) entries.push(request({ status: 'error' }));
  const result = comparePrices(project, entries);
  assert.equal(result.code.priced, 13);
  assert.equal(result.code.missing, 3);
  close(result.video!.low, .0649728);
  close(result.video!.high, 4.33152);
  close(result.alternatives[1].saving!.low, 60 - 4.33152);
  close(result.alternatives[1].saving!.high, 60 - .0649728);
  assert.equal(result.alternatives[1].percent, undefined);
  assert.equal(result.withDirector, undefined);
  const manual = comparePrices(project, entries, '90');
  assert.equal(manual.alternatives[1].saving!.low, -30);
  assert.equal(manual.alternatives[1].percent, -50);
  assert.equal(manual.partial, false);
  assert.deepEqual(comparePrices(project, entries), result);
});

test('未知单价、空工程、异常缓存值和无记录不按免费计算，零回执仍有效', () => {
  const project = makeProject('无账单', '导入。');
  for (const entries of [[], [request({ model: 'unpriced', total: 100 })],
    [request({ input: 1, cached: 2, output: 1 })]]) {
    assert.equal(comparePrices(project, entries).alternatives[0].saving, undefined);
  }
  assert.equal(comparePrices({ ...project, shots: [] }, [], '10').alternatives[0].saving, undefined);
  assert.equal(comparePrices(project, [request({ total: 0 })]).video?.high, 0);
  const range = comparePrices(project, [request({ input: 1000, output: 100 })]).video!;
  close(range.low, .0023);
  close(range.high, .007);
  for (const bad of ['-0.1', '', ' ', '1e5', '2元', 'Infinity', '0x10']) assert.equal(trialAmount(bad), undefined);
  assert.equal(trialAmount('0'), 0);
  assert.equal(trialAmount('.35'), .35);
});

test('中文配音按计费字符去重，按源文件区分导入和生成的音轨', () => {
  const project = makeProject('配音', '第一句。第二句。第三句。');
  const voice = { id: 'x', voice: 'A', text: '山A。🌙', model: 'speech-2.8-hd', frames: 100, speed: 1 };
  project.shots[0].voice = voice;
  project.shots[1].voice = { ...voice };
  project.shots[2].voice = { ...voice, id: 'y', model: 'speech-2.8-turbo', text: '雨' };
  const sound: SoundClip = {
    id: crypto.randomUUID(), src: 'z', kind: 'music', name: '歌曲', model: 'local', frames: 180, sourceFrames: 60,
    offset: 0, gain: .2, start: 0, fadeIn: 0, fadeOut: 0, loop: true, muted: false,
  };
  project.sounds = [sound, { ...sound }, { ...sound, src: 'a', model: 'music-3.0' },
    { ...sound, src: 'b', kind: 'effect', model: 'music-2.6' },
    { ...sound, src: 'c', model: 'mcode-music' }, { ...sound, src: 'c', model: 'mcode-music', frames: 30 }];
  const [speech, music, effect] = audioPrices(project);
  assert.equal(speechUnits('山A。🌙'), 5);
  assert.equal(speech.units, 7);
  close(speech.amount, (5 * 3.5 + 2 * 2) / 1e4);
  assert.equal(music.imported, 1);
  assert.equal(music.amount, 1);
  assert.equal(music.priced, 1);
  assert.equal(music.unknown, 1);
  assert.equal(effect.amount, 1);
});

test('全工程推理费用含编导、助手和剪辑，画面按两种报价的低价保守比较', () => {
  const project = makeProject('工程', '手写字幕。');
  project.shots[0].frames = 600;
  const all = usageSummary(project, [
    request({ input: 1000, cached: 0, output: 200 }),
    request({ stage: 'assistant', input: 5000, cached: 0, output: 100 }),
    request({ stage: 'director', input: 200, cached: 200, output: 50 }),
    request({ stage: 'agent', model: 'MiniMax-M3.1-Flash', input: 1000, cached: 0, output: 2000 }),
  ]);
  close(all.inference.cost!.high, .009 + .027 + .00106 + .009);
  assert.equal(all.tokens.value, 9550);
  assert.equal(minimumSaving(all.diff), '至少节省 ¥9.9');
  assert.equal(shortAmount(.0001), '<0.1 元');
  assert.equal(shortAmount(0), '0.0 元');
  assert.equal(shortAmount(1234.56), '1,234.6 元');
  assert.equal(minimumSaving({ low: -1, high: -1 }), '贵了 1.0 元');
});

test('漏账只对本机 M4 的空回执按每次上限试算，混入图片或未知单价时保留待核', () => {
  const project = makeProject('红灯笼', '第一段。第二段。');
  project.shots.forEach(shot => shot.frames = 1102);
  const rows = [request({ total: 216576 }), ...Array.from({ length: 3 }, () => request({ status: 'error' }))];
  const summary = usageSummary(project, rows);
  close(summary.limit!.maximum, 22.02624);
  assert.equal(minimumSaving(summary.diff), '至少节省 ¥14.7');
  assert.equal(summary.tokens.complete, false);
  assert.equal(summary.tokens.value, 216576);
  assert.equal(usageSummary(project, rows.slice(1)).limit, undefined);
  assert.equal(usageSummary(project, [...rows, request({ model: 'unknown' })]).diff, undefined);
  project.shots[0].choices[0].image = { id: 'a', model: 'MiniMax-H3-Image', prompt: '夜景' };
  assert.equal(usageSummary(project, rows).limit, undefined);
  assert.equal(minimumSaving(usageSummary(project, rows).diff), '节省待核');
});

test('生图按回执拆分文本与图片输入，标准版和极速版分别计费，候选和上片相同素材不重复', () => {
  const project = makeProject('生图', '一张。');
  const image = { id: 'a', model: 'MiniMax-H3-Image', prompt: '夜景' };
  project.shots[0].choices[0].image = image;
  project.shots[0].placed.image = image;
  assert.equal(imagePrice(project).unknown, 1);
  const standard = { ...request(), stage: 'image' as const, model: image.model, input: 1200, imageInput: 200, output: 1500 };
  const fast = { ...standard, model: 'MiniMax-H3-Image-Highspeed' };
  const { amount, unknown } = imagePrice(project, [standard, fast]);
  close(amount, (15000 + 2000 + 37500 + 15000 + 4000 + 75000) / 1e6);
  assert.equal(unknown, 0);
  assert.equal(imagePrice(project, [{ ...standard, imageInput: undefined }]).unknown, 1);
  assert.equal(imagePrice(project, [{ ...standard, imageInput: 2000 }]).unknown, 1);
});

test('本次生成按单次费用显示，全片回导仍用工程账单比价，缺编程记录不能假定免费', () => {
  const project = makeProject('回导影片', '第一段。');
  const shot = project.shots[0];
  shot.frames = 600;
  shot.placed.animation = { id: 'v', prompt: '桥', frames: shot.frames, model: 'local' };
  assert.equal(usageSummary(project, []).diff, undefined);
  const entries = [request({ input: 1e6, cached: 0, output: 0 })];
  const run = { project, entries: [request({ stage: 'director', total: 1000 })], images: [] };
  const summary = usageSummary(project, entries, [], run);
  assert.equal(summary.tokens.value, 1000);
  assert.equal(summary.inference.cost!.high, .02);
  assert.equal(summary.diff!.low, 5);
});

test('按镜头稳定编号和时间取末次以前的请求，重试加时不重复计算编程费用', () => {
  const project = makeProject('红灯笼', '上。下。');
  project.shots.forEach(s => s.frames = 1102);
  const [a, b] = project.shots;
  const first = request({ shotId: a.id, shot: 1, at: '2026-12-18T10:00:01Z', frames: 150, status: 'error' });
  const rows = [
    request({ shotId: a.id, shot: 2, at: '2026-12-18T10:00:03Z', frames: 250, total: 216576 }),
    request({ shotId: b.id, shot: 1, at: '2026-12-18T10:00:04Z', frames: 221, total: 0 }),
    request({ shotId: b.id, shot: 1, at: '2026-12-18T10:00:03Z', frames: 146, status: 'error' }),
    first,
    request({ shotId: a.id, shot: 1, at: '2026-12-18T10:00:02Z', frames: 160, status: 'error' }),
    request({ stage: 'agent', shotId: a.id, frames: 600, total: 1e5 }),
  ];
  const base = comparePrices(project, rows);
  const withRetries = comparePrices(project, [...rows, first], '', true);
  assert.deepEqual(base.retries, { count: 3, frames: 456, missing: 0 });
  assert.equal(base.comparisonSeconds, 2204 / 30);
  assert.equal(withRetries.comparisonSeconds, 2660 / 30);
  assert.deepEqual(withRetries.code, base.code);
  close(withRetries.alternatives[0].total, 2660 / 30 * .9936);
  close(withRetries.alternatives[1].total, 2660 / 60);
  assert.equal(minimumSaving(usageSummary(project, rows).diff), '至少节省 ¥14.7');
  assert.equal(minimumSaving(pictureCosts(project, rows, [], withRetries).diff), '至少节省 ¥22.3');
});

test('成功后手动重做按原长计，缺帧和只有镜号的旧请求不套用当前镜头时长', () => {
  const project = makeProject('重做', '手工片。');
  const shotId = project.shots[0].id;
  const rows = [
    request({ shot: 1, shotId, frames: 37, at: '2026-12-18T18:00:00+08:00' }),
    request({ shot: 1, shotId, at: '2026-12-18T10:00:01Z' }),
    request({ shot: 1, shotId, frames: 300, at: '2026-12-18T10:00:02Z' }),
    request({ shot: 1, frames: 200 }),
    request({ shot: 1, shotId: crypto.randomUUID(), frames: 310 }),
  ];
  const result = comparePrices(project, rows, '5', true);
  assert.deepEqual(result.retries, { count: 2, frames: 37, missing: 2 });
  assert.equal(result.comparisonSeconds, (project.shots[0].frames + 37) / 30);
  assert.equal(result.video?.low, 5);
  assert.equal(comparePrices(project, [rows[0]]).retries.frames, 0);
});
