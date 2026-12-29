import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { frontPortrait } from './character-guides.js';

const signal = new AbortController().signal;

function jpeg(size: string) {
  return execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=' + size,
    '-frames:v', '1', '-threads', '2', '-f', 'mjpeg', 'pipe:1',
  ]);
}

function pngSize(bytes: Buffer) {
  return bytes.readUInt32BE(16) + 'x' + bytes.readUInt32BE(20);
}

test('legacy108 正脸裁切兼容 4096×3072 与历史 5120×3328，输出均为 704×812', async () => {
  for (const size of ['4096x3072', '5120x3328']) {
    const portrait = await frontPortrait(jpeg(size), signal, 'legacy108');
    assert.equal(pngSize(portrait), '704x812');
  }
});

test('默认与 atlas126 正脸裁切保持 704×812', async () => {
  const sheet = jpeg('5120x3328');
  assert.equal(pngSize(await frontPortrait(sheet, signal)), '704x812');
  assert.equal(pngSize(await frontPortrait(sheet, signal, 'atlas126')), '704x812');
});
