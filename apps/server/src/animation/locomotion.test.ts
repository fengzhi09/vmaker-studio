import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { drawFrame, parseProgram } from './program.js';

test('行走、跑步、急转和停步保持手脚协调，车轮按有符号行程旋转', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vmaker-motion-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'motion');
  execFileSync('g++', ['-std=c++17', '-I', '../../../../examples/ferry', 'locomotion.test.cpp', '-o', binary],
    { cwd: import.meta.dirname });
  execFileSync(binary);
});

test('切镜只在首个实际帧标记，单车自动朝向与固定朝向可区分', () => {
  const scene = 'lake\norbit 0 1 0 0 10 5';
  const [shot] = parseProgram(`shot 1
    ${scene}
    bike t 0 0
    cut 0.4
    ${scene}
    bike 0 0 t 1
    bike 1-t 0 0 0 0`, 1);
  const frames = Array.from({ length: 5 }, (_, i) => drawFrame(shot, i, 5));
  assert.deepEqual(frames.map(frame => frame.startsWith('cut\n')), [false, false, true, false, false]);
  assert.match(frames[0], /^bike 0 0 0$/m);
  assert.match(frames[4], /^bike 0 0 1 1\nbike 0 0 0 0 0$/m);
});

test('运动导出保留偏移和切镜，在所属演员和单车之后写入局部骨点与轮角', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vmaker-joints-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [shot] = parseProgram(`shot 1
    dock
    boy t 0.54 2 0
    bike t 0.54 2 0 0
    ball 0 0 0 1 #ffffff
    orbit 0 1 0 0 10 5
    cut 0.5
    river
    boat t 0
    deck old 0 0 0
    pose 1 0 0 0
    cam 1 2 3 0 1 0`, 1);
  const input = join(dir, 'input');
  const output = join(dir, 'motion');
  const binary = join(dir, 'studio');
  await writeFile(input, '45 4\n' + Array.from({ length: 4 }, (_, i) => drawFrame(shot, i, 4)).join(''));
  execFileSync('g++', ['-std=c++17', '-I', '../../../../examples/ferry', 'studio.cpp', '-lGL', '-lEGL', '-o', binary],
    { cwd: import.meta.dirname });
  execFileSync(binary, ['--motion', input, output], { env: { ...process.env, DISPLAY: '', EGL_PLATFORM: 'invalid' } });
  const [header, ...rows] = (await readFile(output, 'utf8')).trim().split('\n');
  assert.equal(header, '45 4');
  assert.deepEqual(rows.map(line => line.split(' ')[0]), [
    ...Array(2).fill(['dock', 'actor', 'joints', 'bike', 'wheels', 'ball', 'orbit', 'end']).flat(),
    'cut', ...Array(2).fill(['river', 'boat', 'deck', 'joints', 'cam', 'end']).flat(),
  ]);
  assert.ok(rows.includes('ball 0 0 0 1 16777215'));
  const values = (op: string) => rows.filter(line => line.startsWith(op + ' ')).map(line => line.split(' ').slice(1).map(Number));
  const joints = values('joints');
  for (const frame of joints) {
    assert.equal(frame.length, 48);
    assert.ok(frame.every(Number.isFinite));
    assert.ok(frame[11] < 0 && frame[30] > 0);
  }
  assert.notEqual(joints[0][47], joints[1][47]);
  assert.equal(joints[2][47], joints[3][47]);
  const wheels = values('wheels');
  assert.equal(wheels[0].length, 3);
  assert.equal(Math.abs(wheels[0][2]), 0);
  assert.ok(wheels[1][2] < 0);
});
