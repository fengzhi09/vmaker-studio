import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { drawFrame, parseProgram } from './animation/program.js';
import { AnimationProgramError, checkProgram, programmingGuide, renderClips } from './film-engine.js';

const view = 'lake\norbit 0 1 0 0 10 5';
const base = `shot 1\n${view}`;

test('编程说明里的完整示例能通过校验', () => {
  checkProgram(programmingGuide.slice(programmingGuide.indexOf('\nshot 1\n')), 2);
});

test('位于两个抽样点之间的短镜头也要计算表达式', () => {
  const code = `${base}\ncut .01\n${view}\nball 0 0 0 1/0 #fff000\ncut .02\n${view}`;
  assert.throws(() => checkProgram(code, 1), (err: unknown) =>
    err instanceof AnimationProgramError && err.shot === 1 && err.line === 7);
});

test('接受冗余尾零、小数、常用插值和颜色写法', () => {
  const code = `${base}
    let p = lerp(0, 1, smoothstep(0, 1, t))
    boy 0 .5 0 0 0 0.5 0 0 0 0 0 0 0.0
    ball p 1 0 .2 #f01
    ball 1 1 0 .2 0xff0011
    line 0 0 0 1 1 1 .1 efddcc
    box 1 2 3 4 5 6 #fedcba 0`;
  checkProgram(code, 1);
  const canonical = code.replace('lerp', 'mix').replace('smoothstep', 'smooth')
    .replace(' 0.0\n', '\n').replace('#f01', '#ff0011')
    .replace('0xff0011', '#ff0011').replace('efddcc', '#efddcc');
  const frame = (source: string) => drawFrame(parseProgram(source, 1)[0], 1, 4);
  assert.equal(frame(code), frame(canonical));
  assert.equal(frame(`${base}\nball 1 1 1 .1 1e0000`), frame(`${base}\nball 1 1 1 .1 1`));
  assert.equal(frame(`${base}\nlet abcdef = 42\nball 1 1 1 .1 abcdef`), frame(`${base}\nball 1 1 1 .1 42`));
});

test('不截掉非零尾参，不接受未知代码、无效颜色和无归属的动作', () => {
  for (const step of [
    'boy 0 .5 0 0 0 0.5 0 0 0 0 0 0 1',
    'ball 0 0 0 1 #fb341',
    'ball 0 0 0 1 0x1000000',
    'ball 0 0 0 1 1.5',
    'let x = process.exit(1)',
    'let x = eval(t)',
    'let pi = 0',
    'pose 1',
    'carry',
    'cord 1 2 3',
    'deck old 0 0 0',
    'old 0 0 0\npose 0\npose 1',
  ]) assert.throws(() => checkProgram(`${base}\n${step}`, 1), Error, step);
});

test('实际帧求值失败时报告一基段号和行号', async () => {
  const program = `${base}\nshot 2\n${view}\nball 0 0 0 1/(s-2) #eeffaa`;
  checkProgram(program, 2);
  const dir = await mkdtemp(join(tmpdir(), 'vmaker-shot-'));
  try {
    await assert.rejects(renderClips({
      dir, program, frames: [1, 61], signal: new AbortController().signal,
    }), (err: unknown) => err instanceof AnimationProgramError && err.shot === 2 && err.line === 7);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('重用完整视频，摘要仍在但片段为空时重新渲染', async () => {
  const program = `shot 1
    dock
    orbit 0 1 0 0 10 5
    boat 0 0 0 1
    deck old 0 0 45
    pose t 1 0
    cord 1 1 1 .1
    deck boy 1 0 90
    pose 0 0 0 1
    scarf
    girl -1 0 1 0
    carry
    young 2 0 0 30
    pole 3 0 0`;
  const dir = await mkdtemp(join(tmpdir(), 'vmaker-clips-'));
  const file = join(dir, 'clip-0.mp4');
  const progress: number[][] = [];
  const options = {
    dir, program, frames: [2], signal: new AbortController().signal,
    onProgress(done: number, total: number) { progress.push([done, total]); },
  };
  try {
    await renderClips(options);
    const first = await stat(file);
    assert.ok(first.size > 0);
    await renderClips(options);
    assert.equal((await stat(file)).ino, first.ino);
    assert.deepEqual(progress, [[1, 1], [1, 1]]);
    const controller = new AbortController();
    await assert.rejects(renderClips({
      ...options, program: program + '\nshot 2\n' + view, frames: [2, 5], signal: controller.signal,
      onProgress(done, total) {
        progress.push([done, total]);
        controller.abort();
      },
    }), { name: 'AbortError' });
    assert.deepEqual(progress.at(-1), [1, 2]);
    assert.deepEqual((await readdir(dir)).sort(), ['clip-0.mp4', 'clip-0.mp4.sha256']);
    await writeFile(file, '');
    await renderClips(options);
    assert.ok((await readFile(file)).length > 0);
    const probe = spawnSync('ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_name,width,height,pix_fmt,r_frame_rate,nb_frames', '-of', 'json', file,
    ], { encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    assert.deepEqual(JSON.parse(probe.stdout).streams, [{
      codec_name: 'h264', width: 1920, height: 1080, pix_fmt: 'yuv420p', r_frame_rate: '30/1', nb_frames: '2',
    }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
