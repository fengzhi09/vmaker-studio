import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeProject, ProjectSchema, type ModelClip, type Overlay } from '@vmaker/shared';
import { clipChecksum } from './media-files.js';
import { saveModel } from './model-files.js';
import { renderMp4 } from './render.js';
import { ProjectStore } from './store.js';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { timeout: 30_000 });

// 半秒内宽度缩至原来的 1/4。用纯红色的无光照材质，便于从压缩后的视频测出面积。
function triangleGlb() {
  const bin = Buffer.from(new Float32Array([
    -1, -1, 0, 1, -1, 0, 0, 1, 0,
    0, 0.5,
    1, 1, 1, 0.25, 1, 1,
  ]).buffer);
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 8 },
      { buffer: 0, byteOffset: 44, byteLength: 24 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [-1, -1, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [0.5] },
      { bufferView: 2, componentType: 5126, count: 2, type: 'VEC3' },
    ],
    extensionsUsed: ['KHR_materials_unlit'],
    materials: [{ extensions: { KHR_materials_unlit: {} }, pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    animations: [{
      samplers: [{ input: 1, output: 2 }],
      channels: [{ sampler: 0, target: { node: 0, path: 'scale' } }],
    }],
  }));
  const pad = Buffer.alloc((4 - json.length % 4) % 4, 32);
  const data = Buffer.concat([Buffer.alloc(20), json, pad, Buffer.alloc(8), bin]);
  data.write('glTF');
  data.writeUInt32LE(2, 4);
  data.writeUInt32LE(data.length, 8);
  data.writeUInt32LE(json.length + pad.length, 12);
  data.write('JSON', 16);
  data.writeUInt32LE(bin.length, data.length - bin.length - 8);
  data.write('BIN\0', data.length - bin.length - 4);
  return data;
}

test('项目重开后导出 MP4，同一模型可同时静止、播放一次和倍速循环', { skip: !existsSync(chrome) }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-action-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = AbortSignal.timeout(60_000);
  const base = await saveModel(root, triangleGlb(), signal);
  const project = makeProject('模型动作', '测试。');
  const [shot] = project.shots;
  shot.frames = 30;
  const still: ModelClip = {
    id: crypto.randomUUID(), asset: { id: crypto.randomUUID(), name: '三角形', spec: { base, parts: [] } },
    x: 22, y: 24, scale: 80, rotation: [0, 0, 0], spin: 0, start: 4, end: 30,
  };
  shot.models3d = [
    still,
    { ...still, id: crypto.randomUUID(), x: 50, action: { key: 'clip:0', speed: 1, loop: false } },
    { ...still, id: crypto.randomUUID(), x: 78, action: { key: 'clip:0', speed: 1.5, loop: true } },
  ];
  const store = new ProjectStore(root);
  await store.save(project);
  const result = join(root, 'exports', 'action.mp4');
  await renderMp4(await store.get(project.id), result, () => {}, signal, true);
  const pixels = ffmpeg('-i', result, '-vf', 'scale=128:72', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1');
  function areas(frame: number) {
    const counts = [0, 0, 0];
    for (let y = 0; y < 72; ++y) for (let x = 0; x < 128; ++x) {
      const i = ((frame * 72 + y) * 128 + x) * 3;
      if (pixels[i] > 200 && pixels[i + 1] < 60 && pixels[i + 2] < 60) counts[Math.floor(x * 3 / 128)]++;
    }
    return counts;
  }
  assert.deepEqual(areas(3), [0, 0, 0]);
  assert.ok(areas(4).every(n => n > 250), JSON.stringify(areas(4)));
  const halfway = areas(12);
  assert.ok(halfway[1] > 130 && halfway[1] < 220, JSON.stringify(halfway));
  // 从第 4 帧入场。原速第 19 帧到终点，1.5 倍速每 10 帧重播。
  for (const frame of [19, 24, 29]) {
    const [fixed, held, looping] = areas(frame);
    assert.ok(fixed > 250 && held > 20 && held < 100, JSON.stringify({ frame, fixed, held }));
    assert.ok(frame === 24 ? looping > 250 : looping > 130 && looping < 220, JSON.stringify({ frame, looping }));
  }
});

test('MP4 同源双画中画分别定位、裁切、定时和转场，隐藏层无需文件', { skip: !existsSync(chrome) }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-motion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const media = join(root, 'media');
  await mkdir(media);
  const source = join(media, 'fixture.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'color=red:size=320x180:rate=30:duration=0.5',
    '-f', 'lavfi', '-i', 'color=blue:size=320x180:rate=30:duration=0.5',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source);
  const src = await clipChecksum(source);
  assert.ok(src);
  await rename(source, join(media, src + '.mp4'));
  const project = makeProject('多轨', '第一镜。第二镜。');
  const [first, second] = project.shots;
  first.frames = second.frames = 30;
  const layer = (x: number, start: number): Overlay => ({
    id: crypto.randomUUID(), src, name: '画中画', x, y: 35, scale: 32, start: 5, end: 30,
    crop: { left: 15, right: 0, top: 0, bottom: 10 },
    video: { frames: 30, start, end: start + 15 },
  });
  first.motion = {
    layers: [layer(25, 0), layer(75, 15), { ...layer(25, 15), src: 'a'.repeat(64), hidden: true }],
    transition: { kind: 'wipe', frames: 10 },
  };
  const result = join(root, 'exports', 'composite.mp4');
  await renderMp4(ProjectSchema.parse(project), result, () => {}, AbortSignal.timeout(60_000), true);
  const pixels = ffmpeg('-i', result, '-vf', 'scale=64:36', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1');
  const pair = (frame: number) => [16, 48].map(x => {
    const offset = ((frame * 36 + 12) * 64 + x) * 3;
    return [...pixels.subarray(offset, offset + 3)];
  });
  const hasRedAndBlue = (frame: number) => {
    const [[r, , b], [r2, , b2]] = pair(frame);
    return r > 200 && b < 40 && r2 < 40 && b2 > 200;
  };
  assert.equal(pixels.length, 60 * 64 * 36 * 3);
  for (const frame of [5, 14, 29, 30]) assert.ok(hasRedAndBlue(frame), JSON.stringify({ frame, pixels: pair(frame) }));
  for (const frame of [0, 4, 35, 40]) assert.equal(hasRedAndBlue(frame), false);
});

test('同一视频跨镜头划像保留前镜尾帧，后镜从裁切入点按时推进到出点', { skip: !existsSync(chrome) }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-transition-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const media = join(root, 'media');
  await mkdir(media);
  const source = join(media, 'frames.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'color=red:size=96x54:rate=30:duration=0.3',
    '-vf', "drawbox=c=lime:t=fill:enable='eq(n,2)',drawbox=c=blue:t=fill:enable='eq(n,8)'",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source);
  const src = await clipChecksum(source);
  assert.ok(src);
  await rename(source, join(media, src + '.mp4'));
  const project = makeProject('转场', '第一镜。第二镜。');
  const [first, second] = project.shots;
  first.frames = second.frames = 30;
  first.placed.animation = second.placed.animation = { id: src, frames: 9, prompt: '转场', model: 'local' };
  first.motion = { transition: { kind: 'wipe', frames: 4 } };
  second.motion = { trim: { src, start: 2, end: 9 }, main: { x: 50, y: 50, scale: 100 } };
  const result = join(root, 'exports', 'transition.mp4');
  await renderMp4(ProjectSchema.parse(project), result, () => {}, AbortSignal.timeout(60_000), true);
  const pixels = ffmpeg('-i', result, '-vf', 'scale=64:36', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1');
  assert.equal(pixels.length, 60 * 64 * 36 * 3);
  for (let frame = 0; frame < 60; frame++) {
    const local = frame % 30;
    for (const x of [8, 24, 40, 56]) {
      const frozen = frame >= 30 && x >= local * 16;
      const index = frame < 30 ? Math.round(local * 8 / 29) : frozen ? 8 : 2 + Math.round(local * 6 / 29);
      const channel = index === 8 ? 2 : index === 2 ? 1 : 0;
      const offset = ((frame * 36 + 18) * 64 + x) * 3;
      const rgb = pixels.subarray(offset, offset + 3);
      assert.ok(rgb[channel] > 160, JSON.stringify({ frame, x, index, rgb: [...rgb] }));
    }
  }
});
