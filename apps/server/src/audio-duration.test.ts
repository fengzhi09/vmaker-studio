import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { framesFromSeconds, probeMp3Duration } from './media-files.js';

const DECODE_ARGS = ['-vn', '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', '48000'];
const PCM_BYTES_PER_SECOND = 48000 * 2;

function decodeReference(filePath: string): Buffer {
  const r = spawnSync(
    'ffmpeg',
    ['-y', '-hide_banner', '-loglevel', 'error', '-i', filePath, ...DECODE_ARGS, 'pipe:1'],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  if (r.status !== 0) throw new Error(`参考解码失败：${r.stderr?.toString('utf8') ?? ''}`);
  return r.stdout;
}

function synthMp3(outPath: string, seconds: number): void {
  const r = spawnSync(
    'ffmpeg',
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
      '-c:a', 'libmp3lame', '-b:a', '64k', outPath,
    ],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(`合成 MP3 失败：${r.stderr ?? ''}`);
}

test('framesFromSeconds 向上取整并避免浮点误差', () => {
  assert.equal(framesFromSeconds(1), 30);
  assert.equal(framesFromSeconds(1 / 30), 1);
  assert.equal(framesFromSeconds(137 / 30), 137);
  assert.equal(framesFromSeconds(4.5), 135);
  assert.equal(framesFromSeconds(429106 / 96000), 135);
  assert.equal(framesFromSeconds(0.001), 1);
});

test('probeMp3Duration 按真实解码 PCM 字节计算时长', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'vmaker-audio-'));
  try {
    const mp3 = path.join(dir, 'sample.mp3');
    synthMp3(mp3, 4.5);
    const pcm = decodeReference(mp3);
    assert.ok(pcm.length > 0);
    const expectedSeconds = pcm.length / PCM_BYTES_PER_SECOND;
    const actual = await probeMp3Duration(mp3, new AbortController().signal);
    assert.equal(actual, expectedSeconds);
    assert.ok(actual > 0 && actual <= 60);
    assert.equal(framesFromSeconds(actual), Math.ceil(expectedSeconds * 30 - 1e-6));
    assert.equal(framesFromSeconds(actual), 135);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('probeMp3Duration 预取消返回 AbortError', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'vmaker-audio-'));
  try {
    const mp3 = path.join(dir, 'cancel.mp3');
    synthMp3(mp3, 1);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => probeMp3Duration(mp3, controller.signal),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('probeMp3Duration 对无效文件给出中文错误', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'vmaker-audio-'));
  try {
    const bogus = path.join(dir, 'broken.mp3');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(bogus, Buffer.from('not an mp3 file'));
    await assert.rejects(
      () => probeMp3Duration(bogus, new AbortController().signal),
      (err: unknown) => err instanceof Error && /音频探测失败/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('probeMp3Duration 拒绝超过 60 秒的音频', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'vmaker-audio-'));
  try {
    const mp3 = path.join(dir, 'long.mp3');
    const r = spawnSync(
      'ffmpeg',
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=61',
        '-c:a', 'libmp3lame', '-b:a', '32k', mp3,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    await assert.rejects(
      () => probeMp3Duration(mp3, new AbortController().signal),
      (err: unknown) => err instanceof Error && /60 秒/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
