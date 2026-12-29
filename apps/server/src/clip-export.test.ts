import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { makeProject } from '@vmaker/shared';
import { parseLevels } from './clip-export.js';
import { CLIP_ENCODING, sha256Hex } from './media-files.js';
import { renderMp4 } from './render.js';
import { V5_MODELS } from './provider-targets.js';
import { listUsage } from './usage.js';

const model = V5_MODELS.agent;
const levels = [{ shot: 1, gainDb: -6 }, { shot: 3, gainDb: 0 }];

test('AI 合成拒绝错序、重复、遗漏、越界增益和额外指令', () => {
  for (const raw of [
    'null', '[]', '{', JSON.stringify({ levels: levels.slice(1) }),
    JSON.stringify({ levels: [...levels].reverse() }),
    JSON.stringify({ levels: [levels[0], levels[0]] }),
    JSON.stringify({ levels: [{ shot: 1, gainDb: 4 }, levels[1]] }),
    JSON.stringify({ levels: [{ ...levels[0], start: 1 }, levels[1]] }),
    JSON.stringify({ levels, command: 'ffmpeg' }),
  ]) assert.throws(() => parseLevels(raw, [1, 3]), /AI 合成/);
});

function ffmpeg(args: string[], input?: Buffer) {
  return execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args], { input });
}

async function fixture(t: test.TestContext) {
  const parent = join(tmpdir(), 'clips', 'render');
  await mkdir(parent, { recursive: true });
  const home = await mkdtemp(join(parent, 'test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const media = join(home, 'media');
  await mkdir(media);
  const output = join(home, 'exports', 'out.mp4');
  const project = makeProject('本地测试', '文稿不外传。\n静音镜头。\n另一段配音。');
  for (const shot of project.shots) shot.frames = 30;
  const input = Buffer.concat(Array.from({ length: 9 }, (_, i) => {
    const pixel = Buffer.alloc(3);
    pixel[i % 3] = 255;
    return Buffer.alloc(96 * 54 * 3, pixel);
  }));
  const source = join(home, 'source.mp4');
  ffmpeg(['-f', 'rawvideo', '-s', '96x54', '-pix_fmt', 'rgb24', '-r', '30', '-i', 'pipe:0', ...CLIP_ENCODING, source], input);
  const bytes = await readFile(source);
  const id = sha256Hex(bytes);
  await writeFile(join(media, id + '.mp4'), bytes);
  project.shots[0].placed.animation = { id, frames: 9, prompt: '私有提示', model: 'local' };
  const voice = 'a'.repeat(64);
  ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.4', join(media, voice + '.mp3')]);
  for (const i of [0, 2]) {
    const shot = project.shots[i];
    shot.voice = { id: voice, text: shot.placed.caption, frames: 12, speed: 1, voice: 'voice', model: 'tts' };
  }
  return { home, project, output };
}

test('真实导出按时间线呈现视频帧，Flash 仅收数值和素材类型，逐镜混音保留静音段', async t => {
  const { home, project, output } = await fixture(t);
  await writeFile(join(home, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: 'sk-offline-test',
  }));
  const requests: string[] = [];
  const urls: string[] = [];
  t.mock.method(https, 'request', (url: string, _opts: object, respond: (arg: object) => void) => ({
    on() {},
    end(payload: string) {
      urls.push(url);
      requests.push(payload);
      const message = { tool_calls: [{ type: 'function', function: { name: 'mix_clips', arguments: JSON.stringify({ levels }) } }] };
      const data = { model, trace_id: 'offline-1', usage: { prompt_tokens: 50, completion_tokens: 6 }, choices: [{ finish_reason: 'tool_calls', message }] };
      respond({ statusCode: 200, headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(data)); } });
    },
  }));
  const signal = new AbortController().signal;
  await assert.rejects(renderMp4(project, output, () => {}, signal, true, true), /有效配音/);
  const mix = await renderMp4(project, output, () => {}, signal, false, true);
  assert.equal(requests.length, 1);
  assert.equal(urls[0], 'https://api.minimaxi.com/v1/chat/completions');
  assert.doesNotMatch(requests[0], /私有提示|文稿不外传|sk-offline-test|\.mp[34]/);
  const request = JSON.parse(requests[0]);
  assert.equal(request.model, model);
  assert.equal(request.tools[0].function.name, 'mix_clips');
  const { clips } = JSON.parse(request.messages[1].content);
  assert.equal(clips[0].kind, 'video');
  assert.ok(clips[0].peakDb > clips[0].rmsDb);
  assert.equal(clips[1].voiceFrames, 0);
  const { entries } = await listUsage(home, { projectId: project.id });
  assert.deepEqual(entries.map(e => [e.stage, e.model, e.input, e.output, e.total]), [['agent', model, 50, 6, 56]]);
  assert.equal(mix?.receipt.requestId, 'offline-1');
  assert.equal(mix?.receipt.returnedModel, model);
  assert.deepEqual(mix?.levels, levels);
  const pixels = ffmpeg(['-i', output, '-frames:v', '30', '-vf', 'crop=4:4:640:360,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
  assert.equal(pixels.length, 90);
  for (let frame = 0; frame < 30; frame++) {
    const rgb = pixels.subarray(frame * 3, frame * 3 + 3);
    const channel = Math.round(frame * 8 / 29) % 3;
    assert.ok(rgb[channel] > 160, `第 ${frame} 帧的通道 ${channel} 异常，实际 RGB 为 ${[...rgb]}`);
  }
  const audio = ffmpeg(['-i', output, '-vn', '-f', 's16le', 'pipe:1']);
  const amplitude = (shot: number) => {
    let sum = 0;
    for (let i = 2400; i < 14400; i++) sum += Math.abs(audio.readInt16LE((shot * 48000 + i) * 2));
    return sum;
  };
  const ratio = amplitude(0) / amplitude(2);
  assert.ok(ratio > 0.47 && ratio < 0.53, `第一镜减 6 dB 后振幅比为 ${ratio}`);
  assert.equal(amplitude(1), 0);
  assert.deepEqual(await readdir(join(home, 'exports')), ['out.mp4']);
});

test('视频帧数不符、取消及文件缺失不留下错误成片', async t => {
  const { home, project, output } = await fixture(t);
  const shot = project.shots[0];
  const asset = shot.placed.animation!;
  const controller = new AbortController();
  await assert.rejects(renderMp4(project, output, () => controller.abort(), controller.signal, true), { name: 'AbortError' });
  const signal = new AbortController().signal;
  asset.frames++;
  await assert.rejects(renderMp4(project, output, () => {}, signal, true), /时长与工程记录不符/);
  asset.id = 'b'.repeat(64);
  await assert.rejects(renderMp4(project, output, () => {}, signal, true), /第 1 镜视频缺失/);
  assert.deepEqual(await readdir(join(home, 'exports')), []);
});

test('离线视频反复定位时每次交付目标帧，包括从尾帧返回首帧', { timeout: 30000 }, async t => {
  const { home } = await fixture(t);
  const browser = await chromium.launch({
    executablePath: process.env.VMAKER_CHROME || '/usr/bin/google-chrome',
    headless: true, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  await page.setContent('<input type="file"><canvas width="96" height="54"></canvas>');
  await page.locator('input').setInputFiles(join(home, 'source.mp4'));
  for (const name of ['text-paint.js', 'media-art.js']) {
    await page.addScriptTag({ path: join(import.meta.dirname, '../../web/public', name) });
  }
  const mismatch = await page.evaluate(async () => {
    const canvas = document.querySelector('canvas')!;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const file = document.querySelector('input')!.files![0];
    const scene = { animation: { id: 'fixture', frames: 9 } };
    const draw = (window as unknown as { drawVideoShot: (...args: unknown[]) => Promise<void> }).drawVideoShot;
    for (let i = 0; i < 900; i++) {
      const frame = i % 9;
      await draw(canvas, scene, frame, file, 0, undefined, frame, 9, true);
      const pixel = ctx.getImageData(48, 27, 1, 1).data;
      if (pixel[frame % 3] <= 160) return { i, frame, pixel: [...pixel] };
    }
    // 持续提供上一帧，确保释放画布能中止等待。
    Object.defineProperty(VideoFrame.prototype, 'timestamp', {
      get() {
        queueMicrotask(() => window.clearMediaShot!(canvas));
        return 0;
      },
    });
    try {
      await draw(canvas, scene, 8, file, 0, undefined, 8, 9, true);
      throw new Error('释放画布后仍然交付了画面');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('取消')) throw error;
    }
    return null;
  });
  assert.equal(mismatch, null);
});
