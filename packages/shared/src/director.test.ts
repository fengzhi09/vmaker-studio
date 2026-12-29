import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECTOR_DEFAULT_SHOT, DirectorClipRequestSchema, DirectorShotSchema, DirectorStillRequestSchema,
  DirectorSuggestRequestSchema, directorFrames, directorPrompt, directorSupported, directorSummary,
} from './director';
import { ModelSpecSchema } from './index';

const src = 'a'.repeat(64);
const base = ModelSpecSchema.parse({ base: { src }, parts: [] });

test('镜头参数只接受白名单字段和范围内的值', () => {
  const shot = DirectorShotSchema.parse({ move: 'orbit', light: 'stage', seconds: 2.5, angle: -40, tilt: 30, action: 'walk' });
  assert.deepEqual(shot, { move: 'orbit', light: 'stage', seconds: 2.5, angle: -40, tilt: 30, action: 'walk' });
  assert.deepEqual(DirectorShotSchema.parse({ move: 'push', light: 'studio', seconds: 3 }), DIRECTOR_DEFAULT_SHOT);
  assert.equal(DirectorShotSchema.parse({ move: 'fixed', light: 'studio', seconds: 3 }).move, 'fixed', '固定机位不会变成默认的推近');
  for (const patch of [
    { move: 'zoom' }, { light: 'neon' }, { seconds: 0.4 }, { seconds: 10.5 }, { seconds: 2.3 }, { seconds: '3' },
    { angle: 181 }, { tilt: -11 }, { action: '' }, { action: 'a'.repeat(65) }, { action: 'run\u0000' },
    { path: '/tmp/x.gd' }, { script: 'quit()' }, { at: 0.5 }, { src },
  ]) {
    assert.ok(!DirectorShotSchema.safeParse({ ...DIRECTOR_DEFAULT_SHOT, ...patch }).success, JSON.stringify(patch));
  }
  assert.equal(DirectorShotSchema.safeParse({ move: 'push', light: 'warm' }).success, false, '时长必填');
  assert.ok(!DirectorShotSchema.safeParse({ ...DIRECTOR_DEFAULT_SHOT, move: undefined }).success);
});

test('出图、出视频和 AI 请求都绑定模型哈希，拒绝路径与多余字段', () => {
  const shot = { move: 'push', light: 'studio', seconds: 3 };
  assert.deepEqual(DirectorStillRequestSchema.parse({ src, shot }), { src, shot: DIRECTOR_DEFAULT_SHOT, at: 0.5 });
  assert.deepEqual(DirectorClipRequestSchema.parse({ src, shot }), { src, shot: DIRECTOR_DEFAULT_SHOT });
  assert.equal(DirectorStillRequestSchema.safeParse({ src, shot, at: 1.2 }).success, false);
  for (const bad of ['A'.repeat(64), '../models/x.glb', src.slice(1), '']) {
    assert.equal(DirectorClipRequestSchema.safeParse({ src: bad, shot }).success, false);
  }
  assert.equal(DirectorClipRequestSchema.safeParse({ src, shot, file: 'a.glb' }).success, false);
  assert.equal(DirectorStillRequestSchema.safeParse({ src, shot: { ...shot, code: 'x' } }).success, false);
  const suggest = { projectId: '5a110000-0000-4000-8000-000000000001', prompt: '绕着走一圈', animations: ['walk'] };
  assert.deepEqual(DirectorSuggestRequestSchema.parse(suggest), suggest);
  assert.equal(DirectorSuggestRequestSchema.parse({ ...suggest, animations: [] }).animations.length, 0);
  for (const bad of [{ prompt: ' ' }, { prompt: '字'.repeat(301) }, { prompt: 'a\nb\u0001' }, { projectId: '1' },
    { animations: ['x', 2] }, { animations: Array(65).fill('a') }, { video: true }]) {
    assert.equal(DirectorSuggestRequestSchema.safeParse({ ...suggest, ...bad }).success, false, JSON.stringify(bad));
  }
});

test('只有原样导入的 GLB 显示导演入口，派生数值与说明稳定', () => {
  assert.equal(directorSupported(base), true);
  assert.equal(directorSupported(undefined), false);
  assert.equal(directorSupported(ModelSpecSchema.parse({ parts: [baseAsset()] })), false, '参数模型没有 GLB');
  assert.equal(directorSupported(ModelSpecSchema.parse({ ...base, parts: [baseAsset()] })), false, '附加部件不会被渲染');
  assert.equal(directorSupported(ModelSpecSchema.parse({ base: { src, tint: '#ff0000' }, parts: [] })), false);
  assert.equal(directorSupported(ModelSpecSchema.parse({ base: { src, nodes: [{ node: 1, hidden: true }] }, parts: [] })), false);
  assert.equal(directorSupported(ModelSpecSchema.parse({ base: { src, size: [1, 2, 1] }, parts: [] })), false);
  assert.equal(directorFrames({ ...DIRECTOR_DEFAULT_SHOT, seconds: 2.5 }), 75);
  assert.equal(directorFrames({ ...DIRECTOR_DEFAULT_SHOT, seconds: 10 }), 300);
  assert.equal(directorSummary({ ...DIRECTOR_DEFAULT_SHOT, action: 'walk' }), '推近 · 棚拍 · 3 秒 · 机位 25° / 12° · 动作「walk」');
  assert.equal(directorSummary(DIRECTOR_DEFAULT_SHOT), '推近 · 棚拍 · 3 秒 · 机位 25° / 12° · 静止');
  assert.equal(directorPrompt('银色台灯', DIRECTOR_DEFAULT_SHOT), '三维导演 · 银色台灯｜推近 · 棚拍 · 3 秒 · 机位 25° / 12° · 静止');
});

function baseAsset() {
  return { name: '底座', shape: 'box', color: '#65dbc2', position: [0, 0, 0], rotation: [0, 0, 0], size: [1, 1, 1] };
}
