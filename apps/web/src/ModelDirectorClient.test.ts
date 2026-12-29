import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeDemo, type Project } from '@vmaker/shared';
import { DIRECTOR_DEFAULT_SHOT, DirectorShotSchema, DirectorStillSchema } from '@vmaker/shared/director';
import {
  DirectorQueue, directorCandidate, directorCardStatus, directorClipRequest, directorFileName, directorFitSeconds,
  directorKeepAction, directorModelFile, directorPost, directorStale, directorStillRequest, directorSuggestRequest,
  directorTargetIndex, type DirectorStill,
} from './ModelDirectorClient';

const src = 'a'.repeat(64);
const shot = DirectorShotSchema.parse(DIRECTOR_DEFAULT_SHOT);
const projectId = '5a110000-0000-4000-8000-000000000001';

test('出图、出片和描述请求只带协议字段，参数不合规时拒绝', () => {
  assert.deepEqual(directorStillRequest(src, shot, 0.25), { src, shot, at: 0.25 });
  assert.deepEqual(directorClipRequest(src, shot), { src, shot });
  assert.deepEqual(JSON.parse(JSON.stringify(directorClipRequest(src, { ...shot, action: undefined }))), { src, shot });
  assert.throws(() => directorClipRequest('../models/x.glb', shot), /镜头参数无效/);
  assert.throws(() => directorStillRequest(src, { ...shot, seconds: 2.3 }, 0.5), /镜头参数无效/);
  assert.throws(() => directorStillRequest(src, shot, 1.2), /镜头参数无效/);
  assert.deepEqual(directorSuggestRequest(projectId, ' 绕着走一圈\n暖色侧光 ', ['walk']),
    { projectId, prompt: '绕着走一圈 暖色侧光', animations: ['walk'] });
  for (const bad of ['', '   ', '\n', '字'.repeat(301), 'a\u0000b']) {
    assert.equal(directorSuggestRequest(projectId, bad, []), null, JSON.stringify(bad));
  }
  assert.equal(directorSuggestRequest('not-a-uuid', '环绕', []), null);
});

test('同一时间只认一个在途请求，取消或重新发起后旧响应作废', () => {
  const queue = new DirectorQueue();
  const first = queue.start();
  assert.equal(queue.live(first), true);
  const second = queue.start();
  assert.equal(first.aborted, true);
  assert.equal(queue.live(first), false);
  assert.equal(queue.live(second), true);
  queue.finish(first);
  assert.equal(queue.live(second), true, '旧请求收尾不影响新请求');
  queue.cancel();
  assert.equal(second.aborted, true);
  assert.equal(queue.live(second), false);
  const third = queue.start();
  queue.finish(third);
  assert.equal(queue.live(third), false, '已收尾的请求不再有效');
});

test('接口失败时抛出服务端的错误，成功时按协议校验', async () => {
  const original = globalThis.fetch;
  const calls: { url: string; method?: string }[] = [];
  const reply = (status: number, body: unknown): typeof fetch => async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    return new Response(JSON.stringify(body), { status });
  };
  const still: DirectorStill = {
    image: { id: 'b'.repeat(64), prompt: '三维导演 · 台灯｜推近', model: 'local' },
    shot, facts: { meshes: 3, skeletons: 1, animations: [] },
  };
  const signal = new AbortController().signal;
  try {
    globalThis.fetch = reply(500, { error: '模型没有可渲染的网格' });
    await assert.rejects(directorPost<DirectorStill>('still', {}, DirectorStillSchema, signal), /模型没有可渲染的网格/);
    globalThis.fetch = reply(503, '<html>busy</html>');
    await assert.rejects(directorPost<DirectorStill>('still', {}, DirectorStillSchema, signal), /HTTP 503/);
    globalThis.fetch = reply(200, { unexpected: true });
    await assert.rejects(directorPost<DirectorStill>('still', {}, DirectorStillSchema, signal), /格式无效/);
    globalThis.fetch = reply(200, still);
    assert.deepEqual(await directorPost<DirectorStill>('still', { src, shot, at: 0.5 }, DirectorStillSchema, signal), still);
    assert.deepEqual(calls.at(-1), { url: '/models/director/still', method: 'POST' });
  } finally {
    globalThis.fetch = original;
  }
});

test('预览只对渲染时的参数有效', () => {
  const result = { shot: DirectorShotSchema.parse({ move: 'orbit', light: 'warm', seconds: 2 }), at: 0.5 };
  assert.equal(directorStale(undefined, result.shot, 0.5), false);
  assert.equal(directorStale(result, result.shot, 0.5), false);
  assert.equal(directorStale(result, { ...result.shot }, 0.5), false, '结构相同即未过期');
  assert.equal(directorStale(result, { ...result.shot, angle: 26 }, 0.5), true);
  assert.equal(directorStale(result, result.shot, 0.75), true, '取帧位置改变即过期');
  assert.equal(directorStale(result, result.shot), false, '视频不比较取帧位置');
});

test('动作只认渲染报告里的清单，片段默认与目标镜头等长', () => {
  const facts = { meshes: 3, skeletons: 1, animations: [{ name: 'walk', seconds: 1.2 }] };
  const walk = { ...shot, action: 'walk' };
  assert.equal(directorKeepAction(walk, facts), walk);
  assert.equal(directorKeepAction({ ...shot, action: 'run' }, facts).action, undefined);
  assert.equal(directorKeepAction(walk).action, undefined, '清单未知时退回静止');
  assert.equal(directorKeepAction(shot, facts).action, undefined);
  assert.equal(directorFitSeconds(30), 1);
  assert.equal(directorFitSeconds(129), 4.5);
  assert.equal(directorFitSeconds(1800), 10);
  assert.equal(directorFitSeconds(15), 1);
  assert.equal(directorFitSeconds(Number.NaN), DIRECTOR_DEFAULT_SHOT.seconds);
});

test('导演结果只追加到目标镜头的候选，不改上片画面，镜头消失时拒绝', () => {
  const project: Project = makeDemo();
  const first = project.shots[0];
  const image = { id: 'b'.repeat(64), prompt: '三维导演 · 台灯｜推近', model: 'local' };
  const animation = { id: 'c'.repeat(64), frames: 75, model: 'local' as const, prompt: '三维导演 · 台灯｜环绕' };
  const next = directorCandidate(project, first.id, { image });
  assert.equal(next.shots[0].choices.length, 3);
  assert.equal(next.shots[0].selected, 2);
  assert.ok(next.shots[0].choices.some(choice => choice.image?.id === image.id));
  assert.deepEqual(next.shots[0].placed, first.placed, '只进候选，不上片');
  assert.equal(next.shots[1], project.shots[1]);
  assert.equal(directorCandidate(next, first.id, { image }).shots[0].choices.length, 3, '同一静帧不重复占位');
  const done = directorCandidate(next, first.id, { animation }).shots[0];
  assert.equal(done.choices.length, 3, '每镜最多三版');
  assert.ok(done.choices.some(choice => choice.animation?.id === animation.id));
  assert.ok(done.choices.some(choice => choice.image?.id === image.id), '三版内同时保留静帧与视频');
  assert.deepEqual(done.placed, first.placed);
  assert.throws(() => directorCandidate(project, 'missing', { image }), /目标镜头已改变/);
  assert.equal(directorTargetIndex(project, 0), 0);
  assert.equal(directorTargetIndex(project, 129), 1);
  assert.equal(directorTargetIndex(project, 400), 2, '越界时停在最后一镜');
  assert.equal(directorTargetIndex(project, 0, 2), 2, '选择器指定的镜头优先');
});

test('卡片状态与下载文件名稳定', () => {
  assert.equal(directorCardStatus(), '就绪');
  assert.equal(directorCardStatus({ facts: { meshes: 1, skeletons: 0, animations: [] }, stills: 0, clips: 0, added: 0 }), '无动画');
  const facts = { meshes: 1, skeletons: 0, animations: [{ name: 'walk', seconds: 1 }] };
  assert.equal(directorCardStatus({ facts, stills: 1, clips: 2, added: 1 }), '1 个动作 · 出图 1 · 出片 2 · 入候选 1');
  assert.equal(directorFileName('银色/台灯: v2', { ...shot, move: 'orbit' }, 'jpg'), '银色_台灯_ v2-环绕.jpg');
  assert.equal(directorFileName('', shot, 'mp4'), '三维导演-推近.mp4');
  assert.equal(directorModelFile(' 台灯 '), '台灯.glb');
});
