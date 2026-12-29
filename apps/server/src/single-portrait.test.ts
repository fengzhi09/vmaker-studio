import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { CharacterBuildSchema } from '@vmaker/shared';
import { saveMediaBytes, sha256Hex } from './media-files.js';
import { readModel } from './model-files.js';
import { createRoutes } from './routes.js';
import { ProjectStore } from './store.js';

const build = 'character.build.one';
const builder = fileURLToPath(new URL('../../../engines/godot/character/build.py', import.meta.url));
const verifier = fileURLToPath(new URL('../../../engines/godot/character/verify.gd', import.meta.url));
const glb = fileURLToPath(new URL('../../../engines/godot/cast/musicians.glb', import.meta.url));
const signal = new AbortController().signal;

// 非网格尺寸的正面全身定妆图：5120×3328 才允许走原有设定图路径。
function jpeg(size: string) {
  return execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=' + size,
    '-frames:v', '1', '-threads', '2', '-f', 'mjpeg', 'pipe:1',
  ]);
}

async function installTool(t: test.TestContext, root: string, tool: 'godot' | 'python3', script: string) {
  const path = process.env.PATH;
  await writeFile(join(root, tool), '#!/bin/sh\nset -eu\n' + script, { mode: 0o700 });
  process.env.PATH = root + ':' + path;
  t.after(() => { process.env.PATH = path; });
}

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-single-portrait-'));
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;
  const routes = createRoutes({ store: new ProjectStore(root), port, exportsDir: join(root, 'exports') });
  server.on('upgrade', routes.handleUpgrade);
  t.after(async () => {
    routes.dispose();
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  async function rpc(method: string, params: object) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
    await once(ws, 'open');
    const id = randomUUID();
    ws.send(JSON.stringify({ id, method, params }));
    const [message] = await once(ws, 'message');
    ws.close();
    const response = JSON.parse(message.toString());
    assert.equal(response.id, id);
    return response;
  }
  return { root, rpc };
}

test('单张定妆图模式只接受合法字段，拒绝与版式、服装序号或非真值同用', async t => {
  const { root, rpc } = await fixture(t);
  const { id: sheet } = await saveMediaBytes(root, 'jpg', jpeg('1024x1536'), signal);
  const recipe = { sheet, style: 'casual', look: 1, detail: 'high', singlePortrait: true };
  assert.equal(CharacterBuildSchema.safeParse(recipe).success, true);
  for (const bad of [
    { ...recipe, singlePortrait: false },
    { ...recipe, singlePortrait: 'yes' },
    { ...recipe, singlePortrait: true, extra: 1 },
  ]) {
    assert.equal(CharacterBuildSchema.safeParse(bad).success, false);
  }
  // layout/outfit 与 singlePortrait 互斥由建模入口校验（保留对象 schema 的 .shape 供既有表单复用）。
  assert.equal((await rpc(build, { ...recipe, singlePortrait: false })).error.code, 'BAD_REQUEST');
  for (const patch of [
    { layout: 'atlas126' },
    { layout: 'atlas126', outfit: 1 },
    { outfit: 1 },
  ]) {
    const reply = await rpc(build, { ...recipe, ...patch });
    assert.equal(reply.error.code, 'BAD_REQUEST');
    assert.match(reply.error.message, /单张定妆图/);
  }
  // 原有设定图路径仍要求 5120×3328，不受单张定妆图影响。
  const legacy = await rpc(build, { sheet, style: 'casual', look: 1 });
  assert.equal(legacy.error.code, 'SHEET_UNAVAILABLE');
});

test('单张定妆图按内容哈希读取媒体真实 JPEG，透传 --single-portrait 并保存验证后的 GLB', async t => {
  const { root, rpc } = await fixture(t);
  const bytes = jpeg('1024x1536');
  const { id: sheet, filePath } = await saveMediaBytes(root, 'jpg', bytes, signal);
  const recipe = { sheet, style: 'casual', look: 1, detail: 'high', singlePortrait: true };
  // 缺失、损坏与非 JPEG 都拒收，不启动建模器。
  for (const wrong of ['0'.repeat(64), sha256Hex(Buffer.from('missing')), sheet.replace(/[0-9a-f]/u, c => (c === '0' ? '1' : '0'))]) {
    assert.equal((await rpc(build, { ...recipe, sheet: wrong })).error.code, 'SHEET_UNAVAILABLE');
  }
  assert.equal((await rpc(build, { ...recipe, sheet: randomUUID() })).error.code, 'BAD_REQUEST');
  await writeFile(filePath, Buffer.from('not a jpeg'));
  assert.equal((await rpc(build, recipe)).error.code, 'SHEET_UNAVAILABLE');
  await rm(filePath);
  await writeFile(join(root, 'other.jpg'), bytes);
  await symlink(join(root, 'other.jpg'), filePath);
  assert.equal((await rpc(build, recipe)).error.code, 'SHEET_UNAVAILABLE');
  await rm(filePath);
  await writeFile(filePath, bytes);

  await installTool(t, root, 'python3', `
    printf '%s\\n' "$@" >"${root}/python.args"
    cmp "$3" "${filePath}"
    /bin/cp "${glb}" "$PWD/character.glb"
  `);
  await installTool(t, root, 'godot', `printf '%s\\n' "$@" >"${root}/godot.args"`);
  const previousGodot = process.env.VMAKER_GODOT_BIN;
  process.env.VMAKER_GODOT_BIN = join(root, 'godot');
  t.after(() => {
    if (previousGodot === undefined) delete process.env.VMAKER_GODOT_BIN;
    else process.env.VMAKER_GODOT_BIN = previousGodot;
  });
  const expected = sha256Hex(await readFile(glb));
  const reply = await rpc(build, recipe);
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.deepEqual(reply.result, { src: expected });
  assert.deepEqual(await readModel(root, expected), await readFile(glb));
  const args = (await readFile(join(root, 'python.args'), 'utf8')).trim().split('\n');
  assert.equal(args[0], builder);
  assert.equal(args[1], '--sheet');
  assert.ok(args[2].startsWith(join(root, 'media') + '/.clip-') && args[2].endsWith('/sheet.jpg'));
  const out = args[4];
  assert.ok(out.startsWith(join(root, 'media') + '/.clip-'));
  assert.deepEqual(args.slice(3, 11), ['--out', out, '--look', '1', '--style', 'casual', '--single-portrait', '--detail']);
  assert.equal(args[11], 'high');
  assert.ok(!args.includes('--layout') && !args.includes('--outfit'));
  const godotArgs = (await readFile(join(root, 'godot.args'), 'utf8')).trim().split('\n');
  assert.deepEqual(godotArgs.slice(0, 4), ['--headless', '--script', verifier, '--']);
  assert.ok(godotArgs[4].endsWith('/character.glb'));

  const { detail: _omit, ...plain } = recipe;
  assert.deepEqual((await rpc(build, plain)).result, { src: expected });
  const plainArgs = (await readFile(join(root, 'python.args'), 'utf8')).trim().split('\n');
  assert.ok(plainArgs.includes('--single-portrait'));
  assert.ok(!plainArgs.includes('--detail'));
});
