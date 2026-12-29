import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { builtinAssets, LibraryAssetSchema } from '@vmaker/shared';
import { jpegSize } from './characters.js';
import { createLibrary } from './library.js';
import { createCharacterParts } from './character-parts.js';
import { saveMediaBytes, sha256Hex } from './media-files.js';
import { readModel, saveModel } from './model-files.js';
import { V5_MODELS } from './provider-targets.js';
import { createRoutes } from './routes.js';
import { ProjectStore } from './store.js';

const design = 'character.design.one';
const study = 'character.study.one';
const build = 'character.build.one';
const imageModel = V5_MODELS.image;
const grid = new URL('../../../engines/blender/character-grid.png', import.meta.url);
const builder = fileURLToPath(new URL('../../../engines/godot/character/build.py', import.meta.url));
const verifier = fileURLToPath(new URL('../../../engines/godot/character/verify.gd', import.meta.url));
const glb = fileURLToPath(new URL('../../../engines/godot/cast/musicians.glb', import.meta.url));
const signal = new AbortController().signal;

function jpeg(size: string, filter?: string) {
  return execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=' + size,
    ...(filter ? ['-vf', filter] : []),
    '-frames:v', '1', '-threads', '2', '-f', 'mjpeg', 'pipe:1',
  ]);
}

function pixels(input: Buffer) {
  return execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { input, maxBuffer: 16 * 1024 * 1024 });
}

function sentPng(image: { image_url: string }) {
  assert.ok(image.image_url.startsWith('data:image/png;base64,'));
  return Buffer.from(image.image_url.split(',')[1], 'base64');
}

function assertEmptyGrid(guide: Buffer, rows: number) {
  const width = guide.readUInt32BE(16);
  const height = guide.readUInt32BE(20);
  assert.equal(width * 3328, height * 5120);
  const data = pixels(guide);
  const color = (x: number, y: number) => data.readUIntBE((y * width + x) * 3, 3);
  const blank = color(10, 10);
  const line = color(width / 24, 10);
  assert.notEqual(line, blank);
  const split = height * 2560 / 3328;
  const edge = (position: number, step: number, size: number) =>
    position > 0 && position < size - 1 && (position % step === 0 || (position + 1) % step === 0);
  for (let y = 0; y < height; y++) {
    const horizontal = y <= split && edge(y, split / rows, height);
    const cell = y < split ? width / 24 : width / rows;
    for (let x = 0; x < width; x++) {
      const expected = horizontal || edge(x, cell, width) ? line : blank;
      if (color(x, y) !== expected) assert.fail(`空白格线不符，像素 (${x}, ${y})`);
    }
  }
}

async function fixture(t: test.TestContext, imageChoice?: string) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-characters-'));
  await writeFile(join(root, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: 'offline-only',
    ...(imageChoice ? { choices: { image: imageChoice } } : {}),
  }));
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
  async function connect() {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
    await once(ws, 'open');
    return ws;
  }
  async function rpc(method: string, params: object) {
    const ws = await connect();
    const id = randomUUID();
    ws.send(JSON.stringify({ id, method, params }));
    const [message] = await once(ws, 'message');
    ws.close();
    const response = JSON.parse(message.toString());
    assert.equal(response.id, id);
    return response;
  }
  return { root, rpc, connect };
}

test('人物描述、参考图或两者合用，每次只发一张横版总图请求，原始 JPEG 与用量分开保存', async t => {
  const { root, rpc } = await fixture(t);
  const sheet = jpeg('5120x3328');
  // 模拟浏览器 canvas.toDataURL 的 APP2 色彩配置，使 FFprobe 为帧附加 side_data_list。
  const photoBytes = jpeg('96x120');
  const icc = Buffer.from('ffe200114943435f50524f46494c4500010100', 'hex');
  const reference = Buffer.concat([photoBytes.subarray(0, 2), icc, photoBytes.subarray(2)]).toString('base64');
  const projectId = randomUUID();
  const calls: { url: string; body: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, body: String(init.body) });
    return Response.json({ data: [{ b64_json: sheet.toString('base64') }], usage: { total_tokens: 42 } });
  });
  const original = pixels(await readFile(grid));
  const stride = 2560 * 3;
  // 第一排空白行只含底色和竖线。三视、标题、标签和两排面部必须逐像素保留。
  for (let y = 44; y < 603; y++) {
    original.copy(original, y * stride + 1097 * 3, 44 * stride + 1097 * 3, 45 * stride);
  }
  const description = '蓝衣短发'.repeat(125);
  const cases = [{ description }, { description: '', reference, projectId }, { description, reference, projectId }];
  for (const params of cases) {
    const reply = await rpc(design, params);
    assert.deepEqual(reply.result, { sheet: sha256Hex(sheet) });
    assert.deepEqual(await readFile(join(root, 'media', reply.result.sheet + '.jpg')), sheet);
    const call = calls.at(-1)!;
    assert.equal(call.url, 'https://api.minimaxi.com/v1/images/edits');
    const body = JSON.parse(call.body);
    assert.deepEqual([body.model, body.size, body.output_format, body.n], [imageModel, '5120x3328', 'jpeg', 1]);
    assert.ok(body.prompt.includes(params.description));
    assert.match(body.prompt, /七列三排.*21/);
    assert.match(body.prompt, /只露单侧.*两脚重合.*背向镜头.*后脑勺.*后跟/);
    assert.match(body.prompt, /绝不复制.*灰色材质/);
    assert.match(body.prompt, /眼线/);
    assert.match(body.prompt, /深蹲/);
    assert.match(body.prompt, /三到五个不可变特征/);
    assert.match(body.prompt, /肘、膝、肩和手指/);
    assert.match(body.prompt, /不得把整件衣服沿竖轴等比缩短/);
    assert.ok(!call.body.includes(projectId));
    assert.deepEqual(body.images.slice(0, -1), params.reference
      ? [{ image_url: 'data:image/jpeg;base64,' + reference }] : []);
    assert.ok(pixels(sentPng(body.images.at(-1))).equals(original), '四个动作格只保留分隔线和标签');
    assert.doesNotMatch(body.prompt, /严格遵循每格示意模特/);
    assert.match(body.prompt, /独立设计.*抬手.*递物.*奔跑.*深蹲/s);
  }
  assert.equal(calls.length, 3);
  const { projects } = (await rpc('usage.overview', {})).result;
  assert.equal(projects.find((p: { id: string }) => p.id === projectId).images.length, 2);
  assert.equal(projects.find((p: { name: string }) => p.name === '素材库').images[0].total, 42);
  assert.doesNotMatch(JSON.stringify(projects), /image_url|蓝衣|base64/);

  const photo = (await rpc('media.image.generate', { prompt: '海' })).result;
  assert.equal(calls[3].url, 'https://api.minimaxi.com/v1/images/generations');
  assert.equal(JSON.parse(calls[3].body).size, '1280x720');
  assert.equal(JSON.parse(calls[3].body).output_format, undefined);
  assert.equal((await rpc('media.image.generate', { prompt: '岛', reference: photo.id })).ok, true);
  const oldEdit = JSON.parse(calls[4].body);
  assert.equal(oldEdit.images.length, 1);
  assert.equal(oldEdit.size, '1280x720');
  assert.equal(oldEdit.output_format, undefined);
});

test('动作研究仅发送已保存角色的正脸局部和空白格线，按次记用量', async t => {
  const { root, rpc } = await fixture(t);
  const { src } = await saveModel(root, await readFile(glb), signal);
  const source = jpeg('5120x3328', 'drawbox=4390:1380:720:836:c=lime:t=fill');
  const { id: sheet, filePath } = await saveMediaBytes(root, 'jpg', source, signal);
  const projectId = randomUUID();
  const request = { src, projectId, style: 'robe', rows: 5, actions: ['run'], fabric: '金燕红绸' };
  const result = jpeg('5120x3328');
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(String(init.body));
    return Response.json({ data: [{ b64_json: result.toString('base64') }], usage: { total_tokens: 67 } });
  });
  for (const patch of [
    { reference: source.toString('base64') }, { sheet }, { texture: sheet }, { prompt: '覆盖' }, { projectId: 'x' },
    { src: '../x' }, { rows: 6 }, { style: 'other' }, { actions: [] }, { actions: ['plan'] },
    { actions: ['clip:0'] }, { actions: ['run', 'other'] }, { fabric: '白'.repeat(501) },
  ]) assert.equal((await rpc(study, { ...request, ...patch })).error.code, 'BAD_REQUEST');
  assert.match((await rpc(study, request)).error.message, /设计图.*未.*(收费|计费|发送)/);
  assert.equal(calls.length, 0);
  const asset = { ...builtinAssets[0], id: randomUUID(), name: '阿梅',
    design: { sheet, src, look: 1, style: 'robe', brief: '不应发送的原描述' } };
  assert.equal((await rpc('library.save.one', { revision: 0, asset })).result.revision, 1);
  for (const input of [request,
    { src, rows: 4, style: 'casual', actions: ['walk', 'ride'] },
    { src, rows: 3, style: 'casual', actions: ['raise', 'run'], fabric: '蓝'.repeat(500) },
  ]) {
    const { rows } = input;
    const reply = await rpc(study, input);
    assert.deepEqual(reply.result, { sheet: sha256Hex(result) });
    const sent = calls.at(-1)!;
    const body = JSON.parse(sent);
    assert.deepEqual([body.n, body.size, body.output_format, body.images.length], [1, '5120x3328', 'jpeg', 2]);
    for (const secret of [src, sheet, projectId, asset.design.brief, source.toString('base64')]) {
      assert.ok(!sent.includes(secret));
    }
    assert.match(body.prompt, new RegExp(rows + ' 行.*24 列.*' + rows * 24));
    assert.match(body.prompt, /15°.*345°/);
    assert.match(body.prompt, /同一侧面.*不同/s);
    assert.match(body.prompt, /预备、发力、接触、释放和回稳/);
    assert.match(body.prompt, /接触何时建立和解除/);
    if (rows === 5) {
      assert.match(body.prompt, /金燕红绸/);
      assert.match(body.prompt, /奔跑.*落地.*支撑.*腾空/s);
    } else if (rows === 4) assert.match(body.prompt, /行走.*骑行/);
    else assert.match(body.prompt, /抬手.*奔跑.*落地支撑/s);
    const face = pixels(sentPng(body.images[0]));
    assert.equal(face.length, 704 * 812 * 3);
    assert.ok(face.every((v, i) => i % 3 === 1 ? v > 240 : v < 16), '只有第二排正脸格带有绿色标记');
    assertEmptyGrid(sentPng(body.images[1]), rows);
  }
  await installTool(t, root, 'ffmpeg', `cat "${fileURLToPath(grid)}"`);
  assert.equal((await rpc(study, request)).error?.code, 'SHEET_UNAVAILABLE', '裁剪器返回整张模板时不发送请求');
  await rm(filePath);
  const missing = (await rpc(study, request)).error;
  assert.equal(missing.code, 'SHEET_UNAVAILABLE');
  assert.match(missing.message, /不计费/);
  assert.equal(calls.length, 3);
  assert.equal((await rpc('usage.list', { projectId })).result.images[0].total, 67);
  const usage = (await rpc('usage.overview', {})).result;
  assert.equal(usage.projects.find((p: { name: string }) => p.name === '素材库').images.length, 2);
});

test('只传参考图可以完全省略 description，两项都缺失或全空时拒绝请求', async t => {
  const { rpc } = await fixture(t);
  const reference = jpeg('96x120').toString('base64');
  const sheet = jpeg('5120x3328');
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ data: [{ b64_json: sheet.toString('base64') }] }));
  assert.equal((await rpc(design, {})).error.code, 'BAD_REQUEST');
  assert.equal((await rpc(design, { description: ' ', reference: '' })).error.code, 'BAD_REQUEST');
  assert.deepEqual((await rpc(design, { reference })).result, { sheet: sha256Hex(sheet) });
  assert.equal(request.mock.callCount(), 1);
});

test('拒绝超限、损坏和多帧参考图，拒收低分辨率结果，出错不重试', async t => {
  const { rpc } = await fixture(t);
  const small = jpeg('160x90');
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ data: [{ b64_json: small.toString('base64') }] }));
  for (const params of [
    {}, { description: ' ' }, { description: '人'.repeat(501) }, { description: '人', projectId: 'abc' },
    { description: '人', prompt: '覆盖提示' }, { reference: 'data:image/jpeg;base64,' + small.toString('base64') },
    { reference: Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64') },
    { reference: Buffer.from('ffd8ff00000000000000ffd9', 'hex').toString('base64') },
    { reference: Buffer.concat([small, small]).toString('base64') },
  ]) assert.equal((await rpc(design, { description: '', ...params })).error.code, 'BAD_REQUEST');
  assert.equal(request.mock.callCount(), 0);
  assert.equal((await rpc(design, { description: '人' })).error.code, 'INVALID_SHEET');
  assert.equal(request.mock.callCount(), 1);
});

test('H3 只请求一次原生 5120×3328，上游返回较小尺寸时本地等比标准化为精确 JPEG 并保留参考图', async t => {
  const { root, rpc } = await fixture(t);
  const reference = jpeg('640x480').toString('base64');
  const source = jpeg('3840x2496', 'drawbox=0:0:1920:1248:c=lime:t=fill');
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({ data: [{ b64_json: source.toString('base64') }] });
  });
  const reply = await rpc(design, { description: '短发', reference, layout: 'atlas126' });
  assert.ok(reply.result?.sheet, JSON.stringify(reply.error));
  assert.equal(calls.length, 1, '只请求一次，不自动重试');
  assert.equal(calls[0].url, 'https://api.minimaxi.com/v1/images/edits');
  assert.deepEqual([calls[0].body.model, calls[0].body.size, calls[0].body.output_format], [imageModel, '5120x3328', 'jpeg']);
  assert.deepEqual(calls[0].body.images, [{ image_url: 'data:image/jpeg;base64,' + reference }], '真实用户参考图原样保留');
  const stored = await readFile(join(root, 'media', reply.result.sheet + '.jpg'));
  assert.equal(await jpegSize(stored, signal), '5120x3328');
  const color = (x: number, y: number) => execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-i', 'pipe:0', '-vf', `format=rgb24,crop=2:2:${x}:${y}`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { input: stored });
  const [r, g, b] = color(200, 200);
  assert.ok(g > 200 && r < 80 && b < 80, '左上象限保持原图绿色');
  const [r2, g2] = color(4500, 3000);
  assert.ok(r2 > 180 && g2 < 80, '其余象限保持原图红色');
});

test('上游返回非 JPEG 时请求 jpeg 并由本机按原尺寸转为 JPEG', async t => {
  const { root, rpc } = await fixture(t);
  const source = execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=3840x2496',
    '-frames:v', '1', '-threads', '2', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
  ]);
  const calls: Record<string, unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return Response.json({ data: [{ b64_json: source.toString('base64') }] });
  });
  const reply = await rpc(design, { description: '短发', layout: 'atlas126' });
  assert.ok(reply.result?.sheet, JSON.stringify(reply.error));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].output_format, 'jpeg');
  const stored = await readFile(join(root, 'media', reply.result.sheet + '.jpg'));
  assert.deepEqual([...stored.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.equal(await jpegSize(stored, signal), '5120x3328');
});

test('生图 HTTP 400 只回显不泄密枚举提示，不暴露上游原文且不重试', async t => {
  const { rpc } = await fixture(t);
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { message: 'invalid params size 5120x3328 secret-upstream-token' } }, { status: 400 }));
  const reply = await rpc(design, { description: '短发', layout: 'atlas126' });
  assert.equal(reply.error?.code, 'AI_FAILED');
  assert.match(reply.error.message, /HTTP 400/);
  assert.match(reply.error.message, /输出尺寸、宽高比、参考图格式或提示词长度/);
  assert.doesNotMatch(reply.error.message, /secret-upstream|invalid params|5120x3328/);
  assert.equal(request.mock.callCount(), 1, '不自动重试');
});

test('绑定不符时不发送设计图请求', async t => {
  const { rpc } = await fixture(t, 'MiniMax-H3-Image-Highspeed');
  const request = t.mock.method(globalThis, 'fetch', async () => Response.error());
  assert.match((await rpc(design, { description: '人' })).error.message, /MiniMax-H3-Image/);
  assert.equal(request.mock.callCount(), 0);
});

async function installTool(t: test.TestContext, root: string, tool: 'blender' | 'ffmpeg' | 'godot' | 'python3', script: string) {
  const path = process.env.PATH;
  await writeFile(join(root, tool), '#!/bin/sh\nset -eu\n' + script, { mode: 0o700 });
  process.env.PATH = root + ':' + path;
  t.after(() => { process.env.PATH = path; });
}

// 让服务器优先使用模拟的 Godot，结束后恢复原值。
function preferGodot(t: test.TestContext, bin: string) {
  const previous = process.env.VMAKER_GODOT_BIN;
  process.env.VMAKER_GODOT_BIN = bin;
  t.after(() => {
    if (previous === undefined) delete process.env.VMAKER_GODOT_BIN;
    else process.env.VMAKER_GODOT_BIN = previous;
  });
}

test('设计图草稿可重开建模并转存模型库，建模只读隔离副本，拒绝失效文件和非法参数', async t => {
  const { root, rpc } = await fixture(t);
  const request = t.mock.method(globalThis, 'fetch', async () => Response.error());
  const bytes = jpeg('5120x3328');
  const { id: sheet, filePath, dir } = await saveMediaBytes(root, 'jpg', bytes, signal);
  const recipe = { sheet, look: 4, style: 'robe' };
  const asset = { ...builtinAssets[0], id: randomUUID(), name: '雨燕', design: { ...recipe, brief: '青衣' } };
  assert.equal((await rpc('library.save.one', { revision: 0, asset })).result.revision, 1);
  assert.deepEqual((await createLibrary(root)('library.list.all', {})).assets.at(-1), asset);
  for (const patch of [{ sheet: '../dir' }, { look: 0 }, { look: '1' }, { style: 'cmd' }, { src: sheet }]) {
    assert.equal((await rpc(build, { ...recipe, ...patch })).error.code, 'BAD_REQUEST');
  }
  for (const kind of ['scene', 'action']) {
    const item = builtinAssets.find(a => a.kind === kind);
    assert.equal(LibraryAssetSchema.safeParse({ ...item, design: recipe }).success, false);
  }
  // 模拟的 Blender 一旦被调用就留下记录：任何失败都不得改用它。
  await installTool(t, root, 'blender', `touch "${root}/fell-back"`);
  await installTool(t, root, 'python3', `
    touch "${root}/built"
    test "$1" = "${builder}"
    test "$2" = "--sheet" && test "$3" = "$PWD/sheet.jpg" || exit 2
    test "$4" = "--out" && test "$5" = "$PWD" || exit 2
    test "$6" = "--look" && test "$8" = "--style" || exit 2
    cmp "$3" "${filePath}"
    if test "$7" = 4 && test "$9" = robe; then cp "${glb}" "$5/character.glb"
    else echo broken >"$5/character.glb"; fi
  `);
  const touched = async () => (await readdir(root)).filter(file => /^(built|fell-back)$/.test(file));
  // 找不到 Godot 就直接报错，建模器和 Blender 都不运行。
  preferGodot(t, join(root, 'missing-godot'));
  const absent = await rpc(build, recipe);
  assert.equal(absent.error.code, 'MODEL_FAILED');
  assert.match(absent.error.message, /Godot/);
  assert.deepEqual(await touched(), []);
  // 验证器读到的必须是建模器刚写出的文件；产物不是有效 GLB 时拒收。
  await installTool(t, root, 'godot', `
    printf '%s\\n' "$@" >"${root}/godot.args"
    test "$1" = "--headless" && test "$2" = "--script" && test "$3" = "${verifier}" || exit 3
    test "$4" = "--" && test "$5" = "$PWD/character.glb" || exit 3
    cmp "$5" "${glb}"
  `);
  process.env.VMAKER_GODOT_BIN = join(root, 'godot');
  const broken = await rpc(build, { ...recipe, look: 2, style: 'casual' });
  assert.equal(broken.error.code, 'MODEL_FAILED');
  assert.match(broken.error.message, /验证/);
  const { result } = await rpc(build, recipe);
  const model = await readFile(glb);
  assert.deepEqual(result, { src: sha256Hex(model) });
  assert.deepEqual(await readModel(root, result.src), model);
  const call = (await readFile(join(root, 'godot.args'), 'utf8')).split('\n');
  assert.deepEqual(call.slice(0, 4), ['--headless', '--script', verifier, '--']);
  assert.ok(call[4].startsWith(join(root, 'media') + '/.clip-') && call[4].endsWith('/character.glb'));
  assert.deepEqual(call.slice(5), ['']);
  assert.deepEqual(await touched(), ['built'], '建模器运行过，Blender 始终未被调用');
  assert.deepEqual(await readdir(dir), [sheet + '.jpg']);
  const save = (src: string, revision: number) => rpc('library.save.one', {
    revision, asset: { ...asset, design: { ...asset.design, src } },
  });
  assert.equal((await save(sheet, 1)).error.code, 'MODEL_UNAVAILABLE');
  assert.equal((await save(result.src, 1)).result.revision, 2);
  const saved = { id: randomUUID(), name: asset.name, spec: { parts: [], base: result } };
  assert.deepEqual((await rpc('model.save.one', { revision: 0, asset: saved })).result.assets, [saved]);
  await writeFile(filePath, jpeg('64x48'));
  assert.equal((await save(result.src, 2)).error.code, 'SHEET_UNAVAILABLE');
  await rm(filePath);
  await writeFile(join(root, 'other.jpg'), bytes);
  await symlink(join(root, 'other.jpg'), filePath);
  assert.equal((await rpc(build, recipe)).error.code, 'SHEET_UNAVAILABLE');
  assert.equal((await save(result.src, 2)).error.code, 'SHEET_UNAVAILABLE');
  assert.equal(request.mock.callCount(), 0);
});

test('关闭设计图或建模连接会中止请求和子进程，释放工作目录', async t => {
  const { root, connect, rpc } = await fixture(t);
  const { id: sheet, dir } = await saveMediaBytes(root, 'jpg', jpeg('5120x3328'), signal);
  let active: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: string, { signal }: { signal: AbortSignal }) => {
    active = signal;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  async function until(check: () => Promise<boolean>) {
    for (let i = 0; i < 200; i++) {
      if (await check()) return;
      await delay(25);
    }
    assert.fail('等待取消或清理超时');
  }
  const first = await connect();
  first.send(JSON.stringify({ id: '1', method: design, params: { description: '人' } }));
  await until(async () => !!active);
  first.close();
  await until(async () => active?.aborted === true);
  // 只从 PATH 查找 Godot，本机没有安装时也能走到挂起的建模器。
  await installTool(t, root, 'godot', 'exit 1');
  await installTool(t, root, 'python3', `
    (
      trap 'touch "${root}/stopped"; exit 0' TERM
      touch "${root}/running"
      sleep 15
    ) &
    wait
  `);
  const second = await connect();
  second.send(JSON.stringify({ id: '2', method: build, params: { sheet, look: 1, style: 'casual' } }));
  await until(async () => (await readdir(root)).includes('running'));
  assert.equal((await rpc(build, { sheet, look: 4, style: 'robe' })).error.code, 'BUSY');
  second.close();
  await until(async () => (await readdir(root)).includes('stopped') && (await readdir(dir)).length === 1);
  assert.deepEqual(await readdir(dir), [sheet + '.jpg']);
});

test('换装只发一张 24 列动作模板，重试拟合不再生图，保存并删除衣服后仍可复用贴图', async t => {
  const { root, rpc } = await fixture(t);
  const jpg = jpeg('5120x3328');
  const reference = jpg.toString('base64');
  const projectId = randomUUID();
  const info = { description: '玉色梅纹', reference, projectId, style: 'robe', rows: 5 };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(String(init.body));
    return Response.json({ data: [{ b64_json: reference }], usage: { total_tokens: 45 } });
  });
  for (const patch of [{ rows: 2 }, { style: 'bad' }, { reference: jpeg('64x32').toString('base64') }]) {
    assert.equal((await rpc('character.outfit.one', { ...info, ...patch })).error.code, 'BAD_REQUEST');
  }
  const reply = await rpc('character.outfit.one', info);
  assert.deepEqual(reply.result, { sheet: sha256Hex(jpg) });
  const body = JSON.parse(calls[0]);
  assert.equal(body.n, 1);
  assert.equal(body.size, '5120x3328');
  assert.deepEqual(body.images, [{ image_url: 'data:image/jpeg;base64,' + reference }]);
  assert.match(body.prompt, /5 行.*24 列.*120/);
  assert.match(body.prompt, /15°.*345°/);
  assert.match(body.prompt, /1536×768.*平铺/);
  assert.ok(!calls[0].includes(projectId));
  const tex = jpeg('96x96');
  await writeFile(join(root, 'tile.jpg'), tex);
  await installTool(t, root, 'python3', `
    test "$1" = "${fileURLToPath(new URL('../../../engines/blender/character/fit_outfit.py', import.meta.url))}"
    test "$2" = 5 && test "$3" = robe || exit 2
    cmp sheet.jpg reference.jpg
    cp "${root}/tile.jpg" texture.jpg
    echo '{"color":"#187458","trim":"#ffd8a8","fold":1.26}' >fit.json
  `);
  const fit = () => rpc('character.fit.one', { sheet: reply.result.sheet, reference, style: info.style, rows: 5 });
  const { result: asset } = await fit();
  assert.equal(asset.texture, sha256Hex(tex));
  assert.equal(asset.reference, reply.result.sheet);
  assert.equal(asset.fold, 1.26);
  assert.equal(asset.hem, 1);
  assert.equal((await fit()).result.texture, asset.texture);
  assert.equal(calls.length, 1);
  assert.equal((await rpc('usage.list', { projectId })).result.images[0].total, 45);
  const save = { revision: 0, kind: 'outfit', asset };
  const expected = { revision: 1, outfits: [asset], plans: [] };
  assert.deepEqual((await rpc('parts.save.one', save)).result, expected);
  assert.deepEqual(await createCharacterParts(root)('parts.list.all', {}), expected);
  const missing = { asset: { ...asset, texture: 'a'.repeat(64) }, revision: 1, kind: 'outfit' };
  assert.equal((await rpc('parts.save.one', missing)).error.code, 'TEXTURE_UNAVAILABLE');
  assert.equal((await rpc('parts.delete.one', { revision: 1, kind: 'outfit', id: asset.id })).result.revision, 2);
  assert.deepEqual(await readFile(join(root, 'media', asset.texture + '.jpg')), tex);
  assert.deepEqual((await rpc('parts.list.all', {})).result, { revision: 2, outfits: [], plans: [] });
});

test('M4 编排动作只收步骤和指令，拒绝脚本、超时段和未知动作，动作库阻止并发覆盖', async t => {
  const model = V5_MODELS.code;
  const { root, rpc } = await fixture(t);
  const step = { key: 'crouch', from: 0, to: 50, seconds: 1.5, ease: 'smooth' };
  const current = { id: randomUUID(), name: '半蹲', steps: [step] };
  const request = { projectId: randomUUID(), prompt: '蹲下后停半秒', current };
  const good = { name: '稍停', steps: [step, { ...step, from: 50, seconds: .5 }] };
  let answer: object = good;
  const sent: string[] = [];
  t.mock.method(https, 'request', (_url: string, _opts: object, respond: (arg: object) => void) => ({
    on() {},
    end(payload: string) {
      sent.push(payload);
      const message = { tool_calls: [{ type: 'function', function: { name: 'compose_action', arguments: JSON.stringify(answer) } }] };
      const data = { model, usage: { total_tokens: 122 }, choices: [{ finish_reason: 'tool_calls', message }] };
      respond({ statusCode: 200, headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(data)); } });
    },
  }));
  assert.equal((await rpc('character.plan.one', { ...request, prompt: '  ' })).error.code, 'BAD_REQUEST');
  const { result: asset } = await rpc('character.plan.one', request);
  assert.notEqual(asset.id, current.id);
  assert.deepEqual(asset.steps, good.steps);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].includes(current.id) && !sent[0].includes(request.projectId));
  assert.equal(JSON.parse(sent[0]).model, model);
  assert.deepEqual(JSON.parse(JSON.parse(sent[0]).messages[1].content).current.steps, current.steps);
  assert.equal((await rpc('usage.list', { projectId: request.projectId })).result.entries[0].total, 122);
  for (answer of [
    { ...good, id: current.id }, { ...good, script: 'bad' }, { ...good, steps: [{ ...step, key: 'bad' }] },
    { ...good, steps: Array(7).fill({ ...step, seconds: 10 }) },
  ]) assert.equal((await rpc('character.plan.one', request)).error.code, 'INVALID_ACTION');
  const save = { revision: 0, kind: 'plan', asset };
  const results = await Promise.allSettled([createCharacterParts(root), createCharacterParts(root)].map(
    library => library('parts.save.one', save)));
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal(results[1].reason.code, 'CONFLICT');
  assert.deepEqual((await rpc('parts.list.all', {})).result, { revision: 1, plans: [asset], outfits: [] });
});

test('人物精细度透传建模器，无 Godot 时使用 Python 等效验证并保留显式 Godot 缺失报错', async t => {
  const { root, rpc } = await fixture(t);
  const pythonVerifier = fileURLToPath(new URL('../../../engines/godot/character/verify_glb.py', import.meta.url));
  const bytes = jpeg('5120x3328');
  const { id: sheet } = await saveMediaBytes(root, 'jpg', bytes, signal);
  const recipe = { sheet, look: 1, style: 'robe', detail: 'ultra' };
  for (const detail of ['extreme', 'LOW', 2]) {
    assert.equal((await rpc(build, { ...recipe, detail })).error.code, 'BAD_REQUEST');
  }
  await installTool(t, root, 'python3', `
    printf '%s\\n' "$@" >"${root}/python.args"
    /bin/cp "${glb}" "$PWD/character.glb"
  `);
  await installTool(t, root, 'godot', `exit 0`);
  const previousGodot = process.env.VMAKER_GODOT_BIN;
  process.env.VMAKER_GODOT_BIN = join(root, 'godot');
  t.after(() => {
    if (previousGodot === undefined) delete process.env.VMAKER_GODOT_BIN;
    else process.env.VMAKER_GODOT_BIN = previousGodot;
  });
  assert.deepEqual((await rpc(build, recipe)).result, { src: sha256Hex(await readFile(glb)) });
  const args = (await readFile(join(root, 'python.args'), 'utf8')).trim().split('\n');
  assert.deepEqual(args.slice(-2), ['--detail', 'ultra']);
  assert.deepEqual((await rpc(build, { ...recipe, detail: undefined })).result, { src: sha256Hex(await readFile(glb)) });
  assert.ok(!(await readFile(join(root, 'python.args'), 'utf8')).includes('--detail'));

  // 未显式配置且 PATH 中找不到 Godot 时，回退到无需 Godot 的 Python 验证器。
  delete process.env.VMAKER_GODOT_BIN;
  await rm(join(root, 'godot'));
  await writeFile(join(root, 'python3'), `#!/bin/sh
set -eu
echo "$1" >>"${root}/verify.calls"
if [ "$1" = "${builder}" ]; then
  /bin/cp "${glb}" "$PWD/character.glb"
elif [ "$1" = "${pythonVerifier}" ]; then
  /bin/cp "$2" "${root}/verified.glb"
else
  exit 3
fi
`, { mode: 0o700 });
  const originalPath = process.env.PATH ?? '';
  const PATH = originalPath.split(':').filter(dir => dir !== root && !(dir && existsSync(join(dir, 'godot'))));
  process.env.PATH = root + ':' + PATH.join(':');
  t.after(() => {
    process.env.PATH = originalPath;
  });
  // 支持显式 VMAKER_GODOT_BIN 指向缺失文件时仍提前报错，不运行建模器。
  process.env.VMAKER_GODOT_BIN = join(root, 'missing-godot');
  const missing = await rpc(build, recipe);
  assert.equal(missing.error.code, 'MODEL_FAILED');
  assert.match(missing.error.message, /Godot/);
  delete process.env.VMAKER_GODOT_BIN;
  assert.deepEqual((await rpc(build, recipe)).result, { src: sha256Hex(await readFile(glb)) });
  assert.deepEqual(await readFile(join(root, 'verified.glb')), await readFile(glb));
  const calls = (await readFile(join(root, 'verify.calls'), 'utf8')).trim().split('\n');
  assert.deepEqual(calls, [builder, pythonVerifier]);
});
