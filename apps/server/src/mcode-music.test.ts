import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { generateMcodeMusic, getMcodeMusicStatus } from './mcode-music.js';

const prompt = '机器人摇滚，重型吉他与机械鼓点';
const mp3 = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.1', '-f', 'mp3', 'pipe:1']);

async function fixture(t: TestContext) {
  const parent = join(tmpdir(), 'mcode-rock', 'server');
  await mkdir(parent, { recursive: true });
  const home = await mkdtemp(join(parent, 'mock-'));
  const original = {
    HOME: process.env.HOME, PATH: process.env.PATH,
    MINIMAX_CN_API_KEY: process.env.MINIMAX_CN_API_KEY, MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
  };
  process.env.HOME = home;
  process.env.PATH = '';
  process.env.MINIMAX_CN_API_KEY = 'sk-host-isolation-sentinel-cn-123457';
  process.env.MINIMAX_API_KEY = 'sk-host-isolation-sentinel-123456';
  t.after(async () => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  assert.equal(homedir(), home);
  await assert.rejects(getMcodeMusicStatus(), /未找到/);
  const bin = join(home, '.minimax-code', 'bin');
  await mkdir(bin, { recursive: true });
  const host = join(bin, 'mcode');
  await writeFile(host, `#!/bin/sh
printf '%s\\n' "$@" > host.args
cat > host.stdin
[ -z "$MINIMAX_CN_API_KEY" ] || exit 1
[ -z "$MINIMAX_API_KEY" ] || exit 1
if [ "$(cat ../mode)" = cancel ]; then
  exec setsid --wait node --import "$HOME/mock.mjs" run.mjs
fi
node --import "$HOME/mock.mjs" run.mjs
node --import "$HOME/mock.mjs" run.mjs
echo 'https://secret.invalid/host' >&2
`, { mode: 0o700 });
  await writeFile(join(bin, 'mcode-tools'), `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const mode = fs.readFileSync('../mode', 'utf8');
fs.appendFileSync('calls', JSON.stringify(args) + '\\n');
if (args[0] === 'connector') {
  if (mode === 'cancel') {
    setTimeout(() => fs.writeFileSync('../orphan', ''), 400);
  } else if (mode === 'quota') {
    console.error('quota exceeded https://secret.invalid/token');
    process.exit(1);
  } else if (mode === 'empty' || mode === 'song') {
    console.log(JSON.stringify({ success_items: [], message: mode === 'song' ? 'song unavailable' : 'none' }));
  } else {
    const music = { success_items: [{ node_id: 'track-1', file_name: '原始.mp3' }] };
    console.log(JSON.stringify(mode === 'plain' ? music : { content: [{ text: JSON.stringify(music) }] }));
  }
} else {
  const download_url = mode === 'insecure' ? 'http://secret.invalid/asset' : 'https://secret.invalid/asset';
  console.log(mode === 'plain' ? download_url : JSON.stringify({ node_id: args[1], download_url }));
}
`, { mode: 0o700 });
  await writeFile(join(home, 'mock.mjs'), `
import { readFileSync } from 'node:fs';
globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://secret.invalid/asset' || init.redirect !== 'error') throw new Error(String(url));
  const mode = readFileSync('../mode', 'utf8');
  const data = readFileSync(process.env.HOME + '/sound.mp3');
  const size = mode === 'oversize' ? 70_000_000 : data.length;
  return new Response(mode === 'partial' ? data.subarray(0, 100) : data, { headers: { 'content-length': String(size) } });
};
`);
  await writeFile(join(home, 'sound.mp3'), mp3);
  async function task(mode: string) {
    const work = join(home, mode);
    await mkdir(work);
    await writeFile(join(work, 'mode'), mode);
    const path = (name: string) => join(work, 'mcode', name);
    const read = (name: string) => readFile(path(name), 'utf8');
    const calls = async () => (await read('calls')).trim().split('\n').map(line => JSON.parse(line));
    return { work, path, read, calls };
  }
  return { task, host };
}

test('MCODE 只读探测本机安装，固定脚本重复启动也只提交一次，原样返回 MP3', async t => {
  const { task, host } = await fixture(t);
  assert.deepEqual(await getMcodeMusicStatus(), { music: 'mcode-music' });
  const input = { prompt, songName: '断电以后', lyrics: '[Verse]\n断电以后，灯光熄灭\n$(echo test)' };
  const { work, path, read, calls } = await task('nested');
  let started = 0;
  const bytes = await generateMcodeMusic(input, work, AbortSignal.timeout(10_000), () => { started++; });
  assert.equal(started, 1);
  assert.deepEqual(bytes, mp3);
  assert.deepEqual(await calls(), [
    ['connector', 'call', 'connector__matrix__batch_text_to_music', '--args-file', 'request.json'],
    ['get-asset-url', 'track-1'],
  ]);
  assert.deepEqual(JSON.parse(await read('request.json')), {
    requests: [{ prompt, song_name: input.songName, lyrics: input.lyrics, format: 'mp3', sample_rate: 44100, bitrate: 256000 }],
  });
  assert.equal((await stat(path('request.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(path('receipt.json'))).mode & 0o777, 0o600);
  assert.deepEqual((await read('host.args')).trim().split('\n'), [
    'exec', '--cwd', join(work, 'mcode'), '--model', 'minimax/MiniMax-M3.1-Flash',
    '--advisor', 'off', '--timeout', '600s', '--max-steps', '5', '--input', '-',
  ]);
  const instruction = await read('host.stdin');
  assert.match(instruction, /node run\.mjs/);
  for (const value of Object.values(input)) assert.ok(!instruction.includes(value));
  const plain = await task('plain');
  assert.deepEqual(await generateMcodeMusic({ prompt }, plain.work, AbortSignal.timeout(10_000), () => {}), mp3);
  assert.equal(await plain.read('host.stdin'), instruction);
  assert.doesNotMatch(await plain.read('request.json'), /lyrics|song_name|model/);
  await rm(host);
  await assert.rejects(getMcodeMusicStatus(), /未找到/);
});

test('MCODE 生成和下载失败时保留必要阶段，隐藏私密链接，禁止重提', async t => {
  const { task } = await fixture(t);
  for (const [mode, message] of Object.entries({
    song: /指定歌曲不可用/, quota: /额度/, empty: /没有返回/, insecure: /下载/, partial: /下载/, oversize: /下载/,
  })) {
    const { work, read, calls } = await task(mode);
    await assert.rejects(generateMcodeMusic({ prompt }, work, AbortSignal.timeout(10_000), () => {}), err =>
      message.test(String(err)) && !String(err).includes('secret'));
    assert.equal((await calls()).filter(args => args[0] === 'connector').length, 1);
    const receipt = await read('receipt.json');
    assert.doesNotMatch(receipt, /secret|https?:/);
    if (mode === 'insecure' || mode === 'partial' || mode === 'oversize') {
      assert.equal(JSON.parse(receipt).node_id, 'track-1');
    }
  }
});

test('MCODE 取消操作终止宿主和工具进程组', async t => {
  const { task } = await fixture(t);
  const { work, path } = await task('cancel');
  const abort = new AbortController();
  const result = assert.rejects(generateMcodeMusic({ prompt }, work, abort.signal, () => {}), { name: 'AbortError' });
  for (let i = 0; i < 500 && !existsSync(path('calls')); i++) await wait(10);
  abort.abort();
  await result;
  assert.ok(existsSync(path('calls')));
  await wait(450);
  assert.ok(!existsSync(join(work, 'orphan')));
});
