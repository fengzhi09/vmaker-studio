import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AnimationAssetSchema } from '@vmaker/shared';
import { filmChat, generateVoice, getClipTarget, getFilmTargets } from './ai-provider.js';
import { dispatchAI } from './assets.js';
import { listUsage } from './usage.js';
import { sha256Hex } from './media-files.js';
import { createFilms, Production, type Script } from './film.js';
import { editFilm, timeline } from './film-edit.js';
import { programFilm, queueFrameRepair } from './film-program.js';
import { checkProgram, drawFrame, parseProgram } from './animation/program.js';

const models = { director: 'MiniMax-M4', code: 'MiniMax-M4', agent: 'MiniMax-M3.1-Flash', tts: 'speech-2.8-hd' };
const secret = 'sk-synthetic-offline-secret';
const settings = { revision: 1, provider: 'mcode', profiles: {}, minimaxKey: secret };
const script: Script = {
  title: '试片', story: '镜头向右移动',
  shots: Array.from({ length: 14 }, (_, i) => ({ narration: `旁白 ${i + 1}`, direction: `镜头 ${i + 1}` })),
};

function program(count: number) {
  return Array.from({ length: count }, (_, i) =>
    `shot ${i + 1}\ndock\nboy -1+t 0.54 2 0\ncam 1+t 2 5 0 1 2`).join('\n');
}

type Request = {
  payload: { model: string; reasoning_effort: string; messages: { role: string; content: string }[]; tools?: { function: { name: string } }[] };
  data: Script & { brief?: string; repair?: { previous: string; problem: string }; resources?: unknown[] };
  signal: AbortSignal;
  respond: (message: object, extra?: object) => void;
};

// 只替换网络边界。保留模型选择、响应解析、程序校验和实际清单读写。
async function fixture(t: test.TestContext) {
  const parent = path.join(tmpdir(), 'studio', 'batch');
  await mkdir(parent, { recursive: true });
  const home = await mkdtemp(path.join(parent, 'film-'));
  await writeFile(path.join(home, 'music-settings.json'), JSON.stringify(settings));
  const fetch = globalThis.fetch;
  const request = https.request;
  const chats: Request[] = [];
  const voices: { model: string; text: string }[] = [];
  globalThis.fetch = async (_, init) => {
    const { model, text } = JSON.parse(String(init?.body));
    voices.push({ model, text });
    if (voices.length > 1) return new Response('', { status: 429 });
    const audio = ffmpeg(home, '-f', 'lavfi', '-i', 'sine=duration=0.8', '-f', 'mp3', 'pipe:1');
    return Response.json({ trace_id: 'speech-1', data: { audio: audio.toString('hex') } });
  };
  https.request = ((_url: string, { signal }: { signal: AbortSignal }, done: (response: object) => void) => ({
    on(_: string, reject: (err: Error) => void) {
      signal.addEventListener('abort', () => reject(new Error('取消')), { once: true });
    },
    end(body: string) {
      const payload = JSON.parse(body);
      const id = `trace-${chats.length + 1}`;
      chats.push({
        payload, signal, data: JSON.parse(payload.messages[1].content),
        respond(message, extra) {
          const json = { model: payload.model, usage: { total_tokens: 123 }, trace_id: id,
            choices: [{ finish_reason: 'stop', message: { reasoning_content: '不应记录的推理', ...message } }], ...extra };
          done({ statusCode: 200, headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(json)); } });
        },
      });
    },
  })) as unknown as typeof https.request;
  const films = createFilms(home);
  t.after(async () => {
    films.dispose();
    https.request = request;
    globalThis.fetch = fetch;
    await rm(home, { recursive: true, force: true });
  });
  const manifest = async (id: string): Promise<Production['job']> =>
    JSON.parse(await readFile(path.join(home, 'films', id, 'manifest.json'), 'utf8'));
  return { home, films, chats, voices, manifest, settings };
}

async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > end) assert.fail('等待制片步骤超时');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

const start = { brief: '一部试片', confirmed: true };
const clip = { title: '渡口', caption: '江面一叶扁舟', prompt: '镜头向右移动', frames: 2 };

test('创意分镜与单片动画各调用一次 M4，生成视频和本机回执，无额外配音或合成', async t => {
  const { home, chats, voices } = await fixture(t);
  const signal = new AbortController().signal;
  const projectId = randomUUID();
  const result = dispatchAI('media.script.generate', { brief: start.brief }, home, signal, { projectId });
  await until(() => chats.length === 1);
  assert.deepEqual(chats[0].data, { brief: start.brief });
  chats[0].respond({ content: JSON.stringify(script) });
  assert.deepEqual(await result, { title: script.title, shots: script.shots });

  const shotId = randomUUID();
  const video = dispatchAI('media.animation.generate', clip, home, signal, { projectId, shot: 1, shotId });
  await until(() => chats.length === 2);
  assert.deepEqual(chats[1].data, clip);
  chats[1].respond({ content: program(1) + '\n// 不应记录的注释' });
  const asset = AnimationAssetSchema.parse(await video);
  const stem = path.join(home, 'media', asset.id);
  const id = sha256Hex(await readFile(stem + '.mp4'));
  assert.deepEqual(asset, { id, model: models.code, frames: clip.frames, prompt: clip.prompt });
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_name,width,height,r_frame_rate,nb_frames,start_time,has_b_frames', '-of', 'json', stem + '.mp4'], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout).streams, [{
    codec_name: 'h264', width: 1280, height: 720, r_frame_rate: '30/1', nb_frames: '2', start_time: '0.000000', has_b_frames: 0,
  }]);
  const frames = ffmpeg(home, '-i', stem + '.mp4', '-vf', 'scale=160:90', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1');
  assert.equal(frames.length, 2 * 160 * 90 * 3);
  assert.ok(!frames.subarray(0, frames.length / 2).equals(frames.subarray(frames.length / 2)));
  const record = JSON.parse(await readFile(stem + '.program.json', 'utf8'));
  assert.deepEqual(record, {
    id, model: models.code, frames: clip.frames, program: program(1),
    receipt: { requestId: 'trace-2', returnedModel: models.code, tokens: 123 },
    ...(process.env.VMAKER_VIDEO_ENGINE?.trim() === 'godot' ? { engine: 'godot' } : {}),
  });
  if (record.engine === 'godot') {
    const stage = JSON.parse(await readFile(stem + '.stage.json', 'utf8'));
    assert.equal(stage.id, id);
    assert.equal(stage.frames, clip.frames);
    assert.deepEqual(stage.edits, []);
    assert.match(stage.motion, /^0 2\n/);
    assert.deepEqual(Object.keys(stage).sort(), ['edits', 'frames', 'id', 'motion']);
  }
  assert.deepEqual(chats.map(c => c.payload.model), [models.director, models.code]);
  const { entries } = await listUsage(home, { projectId });
  assert.deepEqual(entries.map(({ stage, shot, total, input }) => [stage, shot, total, input]), [
    ['director', undefined, 123, undefined], ['code', 1, 123, undefined],
  ]);
  const code = entries.find(e => e.stage === 'code');
  assert.equal(code?.shotId, shotId);
  assert.equal(code?.frames, clip.frames);
  assert.ok(!('frames' in entries[0]) && !('shotId' in entries[0]));
  assert.equal(voices.length, 0);
});

test('动画失败和重试按每次校验后的帧数分别记账，镜头编号不进入模型请求', async t => {
  const { home, chats } = await fixture(t);
  const signal = new AbortController().signal;
  const projectId = randomUUID();
  const shotId = randomUUID();
  const animate = (frames: number, shotId?: string) =>
    dispatchAI('media.animation.generate', { ...clip, frames }, home, signal, { projectId, shotId });
  await assert.rejects(animate(1801), /frames/);
  assert.equal(chats.length, 0);
  for (const [index, frames] of [30, 90, 120].entries()) {
    const result = animate(frames, index === 2 ? undefined : shotId);
    await until(() => chats.length === index + 1);
    assert.deepEqual(chats[index].data, { ...clip, frames });
    chats[index].respond({}, { choices: [{ finish_reason: 'length', message: { content: null } }] });
    await assert.rejects(result, /长度限制/);
  }
  const { entries } = await listUsage(home, { projectId });
  const attempts = entries.filter(e => e.stage === 'code');
  assert.equal(attempts.length, 3);
  assert.ok(attempts.every(e => e.status === 'error'));
  assert.deepEqual(attempts.map(e => [e.shotId, e.frames]), [[shotId, 30], [shotId, 90], [undefined, 120]]);
});

test('选择 Godot 却缺少引擎时，单镜与自动制片在计费前停止，不降级或调用模型', async t => {
  const { home, chats, voices, films } = await fixture(t);
  const previous = { ...process.env };
  t.after(() => {
    for (const name of ['VMAKER_VIDEO_ENGINE', 'VMAKER_GODOT_BIN']) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });
  const signal = new AbortController().signal;
  const status = () => dispatchAI('media.ai.status', {}, home, signal) as Promise<{ videoEngine: string }>;
  delete process.env.VMAKER_VIDEO_ENGINE;
  assert.equal((await status()).videoEngine, 'EGL');
  process.env.VMAKER_VIDEO_ENGINE = 'godot';
  process.env.VMAKER_GODOT_BIN = path.join(home, 'missing-godot');
  assert.equal((await status()).videoEngine, 'Godot + Blender');
  await assert.rejects(dispatchAI('media.animation.generate', clip, home, signal), /VMAKER_GODOT_BIN/);
  await assert.rejects(films.dispatch('film.start', start), /VMAKER_GODOT_BIN/);
  assert.equal(chats.length + voices.length, 0);
});

test('单次操作只依赖所选角色，且不允许使用同一次授权再发请求', async t => {
  const { home, chats, settings } = await fixture(t);
  for (const name of ['director', 'code', 'agent'] as const) {
    const target = await getClipTarget(home, name);
    assert.equal(target.modelId, models[name]);
    const send = () => filmChat(target, new AbortController().signal, () => {}, '测试', {});
    const first = send();
    chats.at(-1)!.respond({ content: '完成' });
    assert.equal(await first, '完成');
    await assert.rejects(send(), /1 次模型调用上限/);
  }
  await writeFile(path.join(home, 'music-settings.json'), JSON.stringify({
    ...settings, revision: 2, choices: { agent: 'MiniMax-M4' },
  }));
  assert.equal((await getClipTarget(home, 'agent')).modelId, 'MiniMax-M4');
  assert.equal(chats.length, 3);
});

test('分镜与动画拒绝错误参数，模型结果不合规时不重试', async t => {
  const { home, chats, voices } = await fixture(t);
  const signal = new AbortController().signal;
  const direct = (brief: string) => dispatchAI('media.script.generate', { brief }, home, signal);
  const animate = (frames: number) => dispatchAI('media.animation.generate', { ...clip, frames }, home, signal);
  await assert.rejects(direct('   '), /创作要求|请填写/);
  await assert.rejects(direct('正常要求\u0000非法字符'), /非法字符/);
  await assert.rejects(direct('正常要求</think>非法字符'), /非法字符/);
  await assert.rejects(animate(1801), /frames/);
  assert.equal(chats.length, 0);
  const badScript = direct('一个故事');
  await until(() => chats.length === 1);
  chats[0].respond({ content: JSON.stringify({ ...script, shots: [] }) });
  await assert.rejects(badScript, /剧本/);
  const badClip = animate(1800);
  await until(() => chats.length === 2);
  chats[1].respond({ content: program(1) + '\n禁止的指令' });
  await assert.rejects(badClip, /不支持的动画命令/);
  assert.equal(chats.length, 2);
  assert.equal(voices.length, 0);
});

test('创意草稿取消人为字数上限：30001 字长稿不截断，1 到 300 镜均可用，取消严格 MV 镜数与固定同台', async t => {
  const { home, chats } = await fixture(t);
  const signal = new AbortController().signal;
  const longBrief = '字'.repeat(29991) + '😀'.repeat(10);
  assert.equal(Array.from(longBrief).length, 30001);
  assert.ok(longBrief.length > 30001);
  const one = dispatchAI('media.script.generate', { brief: longBrief }, home, signal);
  await until(() => chats.length === 1);
  assert.deepEqual(chats[0].data, { brief: longBrief });
  assert.equal(Array.from(chats[0].data.brief!).length, 30001);
  const prompt = chats[0].payload.messages[0].content;
  assert.match(prompt, /总计 1 到 300 镜/);
  assert.match(prompt, /2000 字只是创作要求的建议长度/);
  assert.match(prompt, /短 MV 可参考 4 到 8 镜（仅建议，不强制）/);
  assert.match(prompt, /不要为了凑数合并镜头/);
  assert.match(prompt, /按章节结构、唱词时长、动作与场景复杂性灵活决定/);
  assert.doesNotMatch(prompt, /全片锁定同一固定 scene/);
  assert.doesNotMatch(prompt, /总计 3 到 16 镜/);
  assert.doesNotMatch(prompt, /最多 30000 字/);
  const single = { title: '单镜', story: '一个镜头完成', shots: [{ narration: '短句', direction: '固定镜头' }] };
  chats[0].respond({ content: JSON.stringify(single) });
  assert.deepEqual(await one, { title: single.title, shots: single.shots });

  const two = dispatchAI('media.script.generate', { brief: '两镜' }, home, signal);
  await until(() => chats.length === 2);
  const twoShots = [{ narration: '第一句', direction: '镜头一' }, { narration: '第二句', direction: '镜头二' }];
  chats[1].respond({ content: JSON.stringify({ title: '两镜', story: '短篇', shots: twoShots }) });
  assert.deepEqual(await two, { title: '两镜', shots: twoShots });

  const shots = Array.from({ length: 300 }, (_, i) => ({ narration: `旁白 ${i + 1}`, direction: `镜头 ${i + 1}` }));
  const many = dispatchAI('media.script.generate', { brief: '三百镜长片' }, home, signal);
  await until(() => chats.length === 3);
  chats[2].respond({ content: JSON.stringify({ title: '长片', story: '完整故事', shots }) });
  const produced = await many as { title: string; shots: typeof shots };
  assert.equal(produced.shots.length, 300);
  assert.deepEqual(produced, { title: '长片', shots });

  const plainLong = dispatchAI('media.script.generate', { brief: '字'.repeat(30001) }, home, signal);
  await until(() => chats.length === 4);
  assert.equal(chats[3].data.brief, '字'.repeat(30001));
  chats[3].respond({ content: JSON.stringify(single) });
  assert.equal(((await plainLong) as { shots: unknown[] }).shots.length, 1);
  await assert.rejects(dispatchAI('media.script.generate', { brief: '   ' }, home, signal), /创作要求|请填写/);
  await assert.rejects(dispatchAI('media.script.generate', { brief: '长稿\u0000非法' }, home, signal), /非法字符/);
  assert.equal(chats.length, 4);
});

test('旧 film.start 自动制片仍保持 3 到 16 镜容量和对应提示，越界剧本拒绝且不重试', async t => {
  const { home, films, chats, manifest } = await fixture(t);
  await assert.rejects(films.dispatch('film.start', { brief: '   ', confirmed: true }), /创作要求/);
  await assert.rejects(films.dispatch('film.start', { brief: '非法\u0000字符', confirmed: true }), /创作要求/);
  assert.equal(chats.length, 0);
  const job = await films.dispatch('film.start', start);
  assert.ok('id' in job);
  await until(() => chats.length === 1);
  const prompt = chats[0].payload.messages[0].content;
  assert.match(prompt, /总计 3 到 16 镜/);
  assert.match(prompt, /短 MV 可参考 4 到 8 镜/);
  assert.doesNotMatch(prompt, /全片锁定同一固定 scene/);
  assert.doesNotMatch(prompt, /总计 1 到 300 镜/);
  chats[0].respond({ content: JSON.stringify({ ...script, shots: script.shots.slice(0, 2) }) });
  await until(async () => (await manifest(job.id)).state === 'failed');
  const failed = await films.dispatch('film.get', { id: job.id });
  assert.match(failed.error!, /3 到 16/);
  assert.equal(chats.length, 1);

  await new Promise(resolve => setTimeout(resolve, 0));
  const longBrief = '字'.repeat(30001);
  const over = await films.dispatch('film.start', { brief: longBrief, confirmed: true });
  assert.ok('id' in over);
  await until(() => chats.length === 2);
  assert.equal(chats[1].data.brief, longBrief);
  assert.equal(chats[1].payload.messages[1].content.includes(longBrief), true);
  const shots = Array.from({ length: 17 }, (_, i) => ({ narration: `旁白 ${i + 1}`, direction: `镜头 ${i + 1}` }));
  chats[1].respond({ content: JSON.stringify({ title: '超限', story: '超长', shots }) });
  await until(async () => (await manifest(over.id)).state === 'failed');
  const rejected = await films.dispatch('film.get', { id: over.id });
  assert.match(rejected.error!, /3 到 16/);
  assert.equal(chats.length, 2);
});

test('分别提示缺少模型设置、配置损坏、任务不存在和清单损坏', async t => {
  const { home, films, chats, voices } = await fixture(t);
  const id = randomUUID();
  await assert.rejects(films.dispatch('film.get', { id }), /任务不存在/);
  await mkdir(path.join(home, 'films', id), { recursive: true });
  await assert.rejects(films.dispatch('film.get', { id }), /任务清单/);
  const missing = path.join(home, 'missing');
  await assert.rejects(getFilmTargets(missing), /模型设置|MiniMax API Key/);
  const broken = path.join(home, 'broken');
  await mkdir(broken);
  await writeFile(path.join(broken, 'music-settings.json'), '{');
  await assert.rejects(getFilmTargets(broken), /损坏/);
  assert.equal(chats.length + voices.length, 0);
});

test('四个角色共用每次制作 22 次硬上限，并发也不会发出第 23 次请求', async t => {
  const { home, chats, voices } = await fixture(t);
  const targets = await getFilmTargets(home);
  const { signal } = new AbortController();
  const report = () => {};
  const speak = () => generateVoice('预算测试', 'test', 1, signal, { target: targets.tts, report });
  await speak();
  const roles = [targets.director, targets.code, targets.agent];
  const results = Promise.allSettled(Array.from({ length: 22 }, (_, i) =>
    filmChat(roles[i % roles.length], signal, report, '测试', {})));
  for (const chat of chats) chat.respond({ content: '片段' });
  const outcomes = await results;
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 21);
  const blocked = outcomes[21];
  assert.ok(blocked.status === 'rejected' && /22 次/.test(blocked.reason.message));
  await assert.rejects(speak(), /22 次/);
  assert.equal(chats.length + voices.length, 22);
  const fresh = await getFilmTargets(home);
  const next = filmChat(fresh.code, signal, report, '测试', {});
  chats.at(-1)!.respond({ content: '续做' });
  assert.equal(await next, '续做');
});

test('制片只读 v5 模型设置和默认角色模型，拒绝缺少确认、无效模型选择与回执错配', async t => {
  const { home, films, chats, manifest, settings } = await fixture(t);
  const status = await films.dispatch('film.status', {});
  assert.deepEqual(status.models, models);
  await assert.rejects(films.dispatch('film.start', { brief: start.brief }), /确认/);
  const config = path.join(home, 'music-settings.json');
  for (const [key, bad] of [
    ['director', 'MiniMax-H3-Image'], ['code', 'speech-2.8-hd'], ['agent', 'MiniMax-H3-Image'],
  ] as const) {
    await writeFile(config, JSON.stringify({ ...settings, choices: { [key]: bad } }));
    await assert.rejects(films.dispatch('film.start', start), /损坏/);
  }
  assert.equal(chats.length, 0);
  await writeFile(config, JSON.stringify(settings));
  const job = await films.dispatch('film.start', start);
  assert.ok('id' in job);
  await until(() => chats.length === 1);
  chats[0].respond({ content: JSON.stringify(script) }, { model: models.agent, trace_id: secret });
  await until(async () => (await manifest(job.id)).state === 'failed');
  const failed = await films.dispatch('film.get', { id: job.id });
  assert.ok('steps' in failed);
  assert.equal(failed.steps[0].model, models.director);
  assert.equal(failed.steps[0].returnedModel, models.agent);
  assert.equal(failed.steps[0].status, 'failed');
  assert.equal(failed.steps[0].requestId, undefined);
  assert.ok(!JSON.stringify(failed).includes(secret));
  assert.ok(!JSON.stringify(failed).includes(home));
  assert.equal(chats.length, 1);
});

test('14 段分成四批，最多并发三批。乱序回执逐批落盘，续做只发失败段组，保留错误反馈', async t => {
  const { home, films, chats, voices, manifest } = await fixture(t);
  const job = await films.dispatch('film.start', start);
  assert.ok('id' in job);
  const { id } = job;
  await until(() => chats.length === 1);
  assert.equal(chats[0].data.brief, start.brief);
  chats[0].respond({ content: JSON.stringify(script) });
  await until(() => chats.length >= 4);
  assert.equal(chats.length, 4);
  chats[3].respond({ content: program(4) });
  await until(() => chats.length === 5);
  const partial = await manifest(id);
  assert.deepEqual(Object.keys(partial.batches!), ['9']);
  assert.equal(partial.steps[3].requestId, 'trace-4');
  for (const [index, request] of chats.slice(1).entries()) {
    assert.equal(request.payload.model, models.code);
    assert.equal(request.payload.reasoning_effort, 'low');
    assert.deepEqual(request.data.shots, script.shots.slice(index * 4, index * 4 + 4));
    assert.equal(request.data.story, script.story);
  }
  chats[4].respond({ content: program(2) });
  chats[1].respond({ content: program(4) });
  await until(async () => (await manifest(id)).steps.filter(step => step.status === 'complete').length === 4);
  const running = await films.dispatch('film.get', { id });
  assert.ok('stage' in running);
  assert.match(running.stage, /10\/14.*第 5 至 8 段$/);
  chats[2].respond({ content: 'shot 1\ndock\n无效指令' });
  await until(async () => (await manifest(id)).state === 'failed');
  const status = await films.dispatch('film.status', {});
  assert.ok('jobs' in status);
  assert.match(status.jobs[0].stage, /第 5 至 8 段未完成/);
  const failed = await manifest(id);
  assert.deepEqual(failed.steps.map(x => x.status), ['complete', 'complete', 'failed', 'complete', 'complete']);
  assert.deepEqual(failed.steps.map(x => x.requestId), ['trace-1', 'trace-2', 'trace-3', 'trace-4', 'trace-5']);
  assert.ok(failed.steps.every(x => x.tokens === 123 && x.sha256 && x.finished));
  assert.ok(!JSON.stringify(failed).includes('不应记录的推理'));
  assert.equal(voices.length, 0);
  const restored = createFilms(home);
  await restored.dispatch('film.status', {});
  await assert.rejects(restored.dispatch('film.resume', { id }), /确认/);
  assert.equal(chats.length, 5);
  await restored.dispatch('film.resume', { id, confirmed: true });
  await until(() => chats.length === 6);
  assert.equal(chats[5].data.shots[0].direction, '镜头 5');
  assert.match(chats[5].data.repair!.previous, /无效指令/);
  assert.match(chats[5].data.repair!.problem, /第 3 行/);
  chats[5].respond({ content: program(4) });
  await until(async () => (await manifest(id)).state === 'failed');
  assert.equal((await manifest(id)).program, program(14));
  assert.deepEqual(voices.map(v => v.text), ['旁白 1', '旁白 2']);
  assert.ok(voices.every(v => v.model === models.tts));
  const voice = (await manifest(id)).steps.find(step => step.requestId === 'speech-1');
  assert.ok(voice?.sha256 && voice.status === 'complete');
  await restored.dispatch('film.resume', { id, confirmed: true });
  await until(async () => (await manifest(id)).state === 'failed');
  assert.deepEqual(voices.map(v => v.text), ['旁白 1', '旁白 2', '旁白 2']);
  assert.equal(chats.length, 6);
  restored.dispose();
});

test('取消会终止全部在途请求，不继续发出排队批次，刷新与断线恢复均不触发调用', async t => {
  const { films, chats, voices, manifest, home } = await fixture(t);
  const starting = films.dispatch('film.start', start);
  await assert.rejects(films.dispatch('film.start', start), /已有/);
  const job = await starting;
  assert.ok('id' in job);
  const { id } = job;
  await until(() => chats.length === 1);
  chats[0].respond({ content: JSON.stringify(script) });
  await until(() => chats.length >= 4);
  await assert.rejects(films.dispatch('film.resume', { id, confirmed: true }), /已有/);
  const interrupted = createFilms(home);
  const status = await interrupted.dispatch('film.get', { id });
  assert.ok('steps' in status);
  assert.deepEqual(status.steps.slice(1).map(s => s.status), ['interrupted', 'interrupted', 'interrupted']);
  await films.dispatch('film.cancel', { id });
  const cancelled = await manifest(id);
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual(cancelled.steps.slice(1).map(s => s.status), ['cancelled', 'cancelled', 'cancelled']);
  assert.ok(chats.slice(1).every(x => x.signal.aborted));
  await interrupted.dispatch('film.status', {});
  assert.equal(chats.length, 4);
  assert.equal(voices.length, 0);
});

async function production(home: string) {
  const id = randomUUID();
  const dir = path.join(home, 'films', id);
  await mkdir(dir, { recursive: true });
  return new Production({
    id, script, brief: start.brief, updated: '', state: 'running', models, voices: [], stage: '', steps: [],
  }, dir, await getFilmTargets(home), new AbortController().signal);
}

test('已超时的旧批次只在确认续做后折半，再被截断只拆对应两段，无隐式重发', async t => {
  const { home, films, chats, manifest, voices } = await fixture(t);
  const p = await production(home);
  const { id } = p.job;
  p.job.state = 'failed';
  p.job.steps.push({
    label: '编写三维动画程序 · 第 5 至 8 段', started: '', status: 'failed', model: models.code,
    detail: 'MiniMax 请求超时（超过 600 秒），未自动重试',
  });
  p.job.batches = { 1: { program: program(4) }, 9: { program: program(4) }, 13: { program: program(2) } };
  await p.save();
  await films.dispatch('film.resume', { id, confirmed: true });
  await until(() => chats.length === 2);
  assert.deepEqual(chats.map(r => r.data.shots), [script.shots.slice(4, 6), script.shots.slice(6, 8)]);
  chats[0].respond({ content: program(2) });
  chats[1].respond({}, { choices: [{ finish_reason: 'length', message: { content: null } }] });
  await until(async () => (await manifest(id)).state === 'failed');
  assert.equal(chats.length, 2);
  assert.equal(voices.length, 0);
  await films.dispatch('film.resume', { id, confirmed: true });
  await until(() => chats.length === 4);
  assert.deepEqual(chats.slice(2).map(r => r.data.shots), [[script.shots[6]], [script.shots[7]]]);
  chats[2].respond({ content: program(1) });
  chats[3].respond({ content: program(1) });
  await until(async () => (await manifest(id)).state === 'failed');
  assert.equal((await manifest(id)).program, program(14));
  assert.equal(chats.length, 4);
});

test('16 段全部拆分后为配音与剪辑保留 17 次调用，剩余批次等下次确认', async t => {
  const { home, films, chats, manifest, voices } = await fixture(t);
  const p = await production(home);
  const { id } = p.job;
  p.job.state = 'failed';
  p.job.script = { ...script, shots: [...script.shots, ...script.shots.slice(0, 2)] };
  p.job.steps = [1, 5, 9, 13].map(first => ({
    label: `编写三维动画程序 · 第 ${first} 至 ${first + 3} 段`, started: '', status: 'failed', model: models.code,
    detail: '模型输出超出长度限制，未自动重试',
  }));
  await p.save();
  await films.dispatch('film.resume', { id, confirmed: true });
  for (let i = 0; i < 5; i++) {
    await until(() => chats.length > i);
    chats[i].respond({ content: program(2) });
  }
  await until(async () => (await manifest(id)).state === 'failed');
  assert.equal(chats.length, 5);
  assert.equal(voices.length, 0);
  assert.match((await manifest(id)).error!, /确认后续做/);
  await films.dispatch('film.resume', { id, confirmed: true });
  await until(() => chats.length === 8);
  for (const request of chats.slice(5)) request.respond({ content: program(2) });
  await until(async () => (await manifest(id)).state === 'failed');
  assert.equal((await manifest(id)).program, program(16));
  assert.equal(chats.length, 8);
});

test('旧清单的第 6 段仅在真实帧长求值失败时，续做只重写第 5 到 8 段', async t => {
  const { home, chats } = await fixture(t);
  const p = await production(home);
  const source = program(14).replace('shot 6\ndock', 'shot 6\ndock\nlet x = 1/(s-2)');
  p.job.program = source;
  checkProgram(source, 14);
  const shot = parseProgram(source, 14)[5];
  queueFrameRepair(p, new Error('编码器异常'));
  assert.equal(p.job.program, source);
  assert.throws(() => drawFrame(shot, 60, 170, 6), err => {
    queueFrameRepair(p, err);
    return true;
  });
  assert.equal(p.job.program, undefined);
  const result = programFilm(p, script);
  await until(() => chats.length === 1);
  assert.deepEqual(chats[0].data.shots, script.shots.slice(4, 8));
  assert.match(chats[0].data.repair!.problem, /shot 2.*除以零/);
  assert.match(chats[0].data.repair!.previous, /^shot 1\n.*\n.*\n.*\nshot 2\ndock\nlet x/);
  chats[0].respond({ content: program(4) });
  assert.equal(await result, program(14));
});

function cut(i: number) {
  return { video: `v${i}`, audio: `a${i}`, trim: 6, lead: 120, gain: 0, transition: 'cut', effect: 'none', cue: 0 };
}
const edit = { score: 'dawn', music: -23, cuts: [cut(2), cut(1)] };
const call = { type: 'function', function: { name: 'compose_film', arguments: JSON.stringify(edit) } };

test('Flash 必须发出唯一合成工具调用，拒绝纯文字、未授权工具和违规剪辑参数', async t => {
  const { home, chats } = await fixture(t);
  const { agent } = await getFilmTargets(home);
  const tool = { name: 'compose_film', description: '合成', parameters: {} };
  for (const message of [{ content: JSON.stringify(edit) }, { tool_calls: [call, call] },
    { tool_calls: [{ ...call, function: { ...call.function, name: 'unknown' } }] }]) {
    const result = filmChat(agent, new AbortController().signal, () => {}, '剪辑', {}, tool);
    chats.at(-1)!.respond(message);
    await assert.rejects(result, /工具调用/);
  }
  for (const cuts of [[cut(1)], [cut(1), cut(1)], [cut(1), { ...cut(2), audio: 'a1' }],
    [cut(1), { ...cut(2), video: '../../file' }], [cut(1), { ...cut(2), trim: 9 }], [cut(1), { ...cut(2), path: 'xx' }]]) {
    assert.throws(() => timeline(JSON.stringify({ ...edit, cuts }), [36, 36]));
  }
});

function ffmpeg(cwd: string, ...args: string[]) {
  const result = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { cwd, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('Flash 工具参数控制实际成片顺序、裁剪、分句字幕和声轨，合成失败续做不重复调度', async t => {
  const { home, chats } = await fixture(t);
  const p = await production(home);
  const brief = { ...script, shots: [
    { direction: '白画面', narration: '第一段。' },
    { direction: '黑画面', narration: '第二段旁白比较长，所以这句话要分成两行显示。' },
  ] };
  const pcm = [440, 880].map((hz, i) => {
    ffmpeg(p.dir, '-f', 'lavfi', '-i', `color=c=${i ? 'black' : 'white'}:s=1920x1080:r=30:d=1.2`, '-c:v', 'libx264',
      '-preset', 'ultrafast', '-threads', '2', `clip-${i}.mp4`);
    return ffmpeg(p.dir, '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=0.6`, '-f', 's16le', 'pipe:1');
  });
  const pending = editFilm(p, brief, pcm, [36, 36]);
  await until(() => chats.length === 1);
  assert.equal(chats[0].payload.model, models.agent);
  assert.equal(chats[0].payload.tools?.[0].function.name, 'compose_film');
  assert.deepEqual(chats[0].data.resources, brief.shots.map((shot, i) => ({
    video: `v${i + 1}`, audio: `a${i + 1}`, frames: 36, videoSeconds: 1.2, audioSeconds: 0.6, ...shot,
  })));
  chats[0].respond({ tool_calls: [call] });
  await assert.rejects(pending, { code: 'ENOENT' });
  assert.equal(p.job.steps[0].returnedModel, models.agent);
  assert.deepEqual(JSON.parse(p.job.edit!), edit);
  await mkdir(path.join(home, 'exports'));
  assert.equal(await editFilm(p, brief, pcm, [36, 36]), 2);
  assert.equal(chats.length, 1);
  const events = (await readFile(path.join(p.dir, 'caption.ass'), 'utf8')).split('\n').filter(line => line.startsWith('Dialogue'));
  assert.equal(events.length, 3);
  assert.match(events[0], /0:00:00.12,.*第二段/);
  assert.match(events[1], /,0:00:00.72,/);
  assert.match(events[2], /0:00:01.12,0:00:01.72,.*第一段/);
  const movie = path.join(home, 'exports', p.job.id + '.mp4');
  const image = ffmpeg(home, '-ss', '0.35', '-i', movie, '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1');
  assert.equal(image.length, 1920 * 1080);
  assert.ok(image[0] < 20 && image.subarray(1920 * 880).some(value => value > 180));
  const sound = ffmpeg(home, '-i', movie, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1');
  function amplitude(second: number, hz: number) {
    let x = 0, y = 0;
    for (let i = 0; i < 4800; i++) {
      const sample = sound.readInt16LE(2 * (second * 48000 + 12000 + i));
      const angle = 2 * Math.PI * hz * i / 48000;
      x += sample * Math.cos(angle);
      y += sample * Math.sin(angle);
    }
    return Math.hypot(x, y) / 4800;
  }
  assert.ok(amplitude(0, 880) > 1000 && amplitude(0, 440) < 200);
  assert.ok(amplitude(1, 440) > 1000 && amplitude(1, 880) < 200);
});
