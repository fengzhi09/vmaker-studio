import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

type SceneLike = { title: string; caption: string; style: string; accent: string; image?: { id: string; prompt: string; model: string } };

type Call = { fn: string; args: unknown[] };

const FRAME_PATH = fileURLToPath(new URL('../public/frame.js', import.meta.url));
const FRAME_CODE = readFileSync(FRAME_PATH, 'utf8');

function makeImage(id: string) {
  return { id, prompt: '山间晨雾', model: 'image-01' };
}

function makeShot(overrides: Record<string, unknown> = {}) {
  return {
    id: 'shot-1',
    frames: 90,
    art: 'type',
    draft: { title: '草稿标题', caption: '草稿正文' },
    choices: [],
    selected: 0,
    placed: { title: '上片标题', caption: '上片正文', style: 'mint', accent: '' },
    ...overrides,
  };
}

function loadFrame() {
  const calls: Call[] = [];
  const canvas = { id: 'canvas-1' };
  const windowObj: Record<string, unknown> = {
    drawPaper: (...args: unknown[]) => calls.push({ fn: 'drawPaper', args }),
    drawType: (...args: unknown[]) => calls.push({ fn: 'drawType', args }),
    drawMediaShot: (...args: unknown[]) => calls.push({ fn: 'drawMediaShot', args }),
    drawVideoShot: (...args: unknown[]) => calls.push({ fn: 'drawVideoShot', args }),
    clearMediaShot: (...args: unknown[]) => calls.push({ fn: 'clearMediaShot', args }),
  };
  const sandbox = { window: windowObj, console };
  vm.runInNewContext(FRAME_CODE, sandbox, { filename: FRAME_PATH });
  const drawFrame = windowObj.drawFrame as (canvas: unknown, shot: unknown, localFrame: number, scene?: unknown) => void;
  assert.equal(typeof drawFrame, 'function', 'frame.js 应挂载 window.drawFrame');
  return { calls, canvas, drawFrame };
}

test('视频按镜头长度映射首尾帧，显式候选始终覆盖上片', () => {
  const { calls, canvas, drawFrame } = loadFrame();
  const scene = { title: '视频', caption: '字幕', animation: { id: 'd'.repeat(64), frames: 61 } };
  const shot = makeShot({ frames: 31, placed: scene });
  for (const frame of [-1, 15, 30, 999]) drawFrame(canvas, shot, frame);
  assert.deepEqual(calls.map(c => c.args[2]), [0, 30, 60, 60]);
  drawFrame(canvas, makeShot({ frames: 121 }), 60, scene);
  assert.equal(calls.at(-1)?.args[2], 30);
  assert.ok(calls.every(c => c.fn === 'drawVideoShot' && c.args[1] === scene));
  drawFrame(canvas, shot, 0, { ...scene, animation: undefined });
  assert.equal(calls.at(-1)?.fn, 'drawType');
});

test('显式模板场景不渲染 placed.image，即使上片有图', () => {
  const { calls, canvas, drawFrame } = loadFrame();
  const placed: SceneLike = { title: '上片', caption: '上片正文', style: 'mint', accent: '#112233', image: makeImage('a'.repeat(64)) };
  const template: SceneLike = { title: '模板标题', caption: '模板正文', style: 'paper', accent: '#445566' };
  const shot = makeShot({ frames: 60, art: 'paper0', placed });
  drawFrame(canvas, shot, 0, template);
  assert.equal(calls.filter((c) => c.fn === 'drawMediaShot').length, 0, '模板不应走图片绘制');
  assert.deepEqual(calls.map((c) => c.fn), ['clearMediaShot', 'drawPaper']);
  assert.equal(calls[0].args[0], canvas);
  assert.equal(calls[1].args[0], canvas);
  assert.equal(calls[1].args[1], 0, 'paper0 第 0 帧对应 0 秒');
  assert.equal(calls[1].args[2], template, '绘制应使用显式模板场景');
});

test('显式 AI 候选场景有图时渲染该候选图片', () => {
  const { calls, canvas, drawFrame } = loadFrame();
  const placed: SceneLike = { title: '上片', caption: '上片正文', style: 'mint', accent: '' };
  const image = makeImage('b'.repeat(64));
  const candidate: SceneLike = { title: 'AI 候选', caption: '候选正文', style: 'night', accent: '#000000', image };
  const shot = makeShot({ frames: 90, art: 'type', placed });
  drawFrame(canvas, shot, 12, candidate);
  assert.deepEqual(calls.map((c) => c.fn), ['drawMediaShot']);
  const [c, active, img, local, total, s] = calls[0].args;
  assert.equal(c, canvas);
  assert.equal(active, candidate);
  assert.equal(img, image);
  assert.equal(local, 12);
  assert.equal(total, 90);
  assert.equal(s, shot);
});

test('未传 scene 时默认使用已上片图片', () => {
  const { calls, canvas, drawFrame } = loadFrame();
  const image = makeImage('c'.repeat(64));
  const placed: SceneLike = { title: '上片', caption: '上片正文', style: 'paper', accent: '', image };
  const shot = makeShot({ frames: 45, art: 'paper1', placed });
  drawFrame(canvas, shot, 10);
  assert.deepEqual(calls.map((c) => c.fn), ['drawMediaShot']);
  const [c, active, img, local, total, s] = calls[0].args;
  assert.equal(c, canvas);
  assert.equal(active, placed);
  assert.equal(img, image);
  assert.equal(local, 10);
  assert.equal(total, 45);
  assert.equal(s, shot);
});

test('无图场景走绘制并清理旧图登记', () => {
  const { calls, canvas, drawFrame } = loadFrame();
  const placed: SceneLike = { title: '上片', caption: '上片正文', style: 'mint', accent: '' };
  const shot = makeShot({ frames: 90, art: 'type', placed });
  drawFrame(canvas, shot, 15);
  assert.deepEqual(calls.map((c) => c.fn), ['clearMediaShot', 'drawType']);
  assert.equal(calls[0].args[0], canvas);
  assert.equal(calls[1].args[0], canvas);
  assert.equal(calls[1].args[1], 0.5, 'localFrame 15 应按 30fps 换算为 0.5 秒');
  assert.equal(calls[1].args[2], placed);
});

test('旧稿缺少图片或 placed 字段时按无图处理', () => {
  const { calls, canvas, drawFrame } = loadFrame();
  const legacy = makeShot({ frames: 57, art: 'paper2', placed: undefined });
  drawFrame(canvas, legacy, 56);
  assert.deepEqual(calls.map((c) => c.fn), ['clearMediaShot', 'drawPaper']);
  assert.equal(calls[1].args[0], canvas);
  assert.equal(calls[1].args[1], 262 / 30, 'paper2 末帧锚定到原时段末帧');
  const drawnScene = calls[1].args[2];
  assert.equal(typeof drawnScene, 'object');
  assert.notEqual(drawnScene, null);
  assert.deepEqual(Object.keys(drawnScene as object), []);
});
