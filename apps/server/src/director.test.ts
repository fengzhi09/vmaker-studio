import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import test, { beforeEach, after, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DIRECTOR_DEFAULT_SHOT, DirectorClipSchema, DirectorStillSchema, DirectorSuggestSchema, directorFrames, directorSummary } from '@vmaker/shared/director';
import type { filmChat } from './ai-provider.js';
import { serveMedia } from './assets.js';
import { createDirector, DirectorError, type DirectorKind } from './director.js';
import { clipChecksum, runProcess, sha256Hex, sniffImage } from './media-files.js';
import { saveModel } from './model-files.js';

const signal = new AbortController().signal;
const PATH = process.env.PATH!;
const here = new URL('../../../', import.meta.url);
const source = new URL('engines/godot/cast/musicians.glb', here);
const released = fileURLToPath(new URL('engines/godot/director/main.gd', here));
const files = ['main.gd', 'main.tscn', 'project.godot'];
const projectId = '5a110000-0000-4000-8000-000000000001';
type Call = {
  pid: number; args: string[]; work: string; display?: string; tmpdir?: string; xdg?: string[];
  project: [string, string][]; input: { shot: unknown; mode: string; at: number }; model: string; frames: boolean;
};

// 假 Godot：按导演协议读取参数、写出约定文件，并记录本次调用。FAKE_GODOT 选择故障方式。
const fakeGodot = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');",
  "const args = process.argv.slice(2);",
  "const work = path.resolve(args[args.indexOf('--') + 1]);",
  "const behavior = process.env.FAKE_GODOT;",
  "const record = { pid: process.pid, args, work, display: process.env.DISPLAY, tmpdir: process.env.TMPDIR,",
  "  xdg: [process.env.XDG_DATA_HOME, process.env.XDG_CONFIG_HOME, process.env.XDG_CACHE_HOME] };",
  "const output = name => path.join(work, name);",
  'let code = 0;',
  'try {',
  "  record.project = fs.readdirSync(output('project')).sort()",
  "    .map(name => [name, crypto.createHash('sha256').update(fs.readFileSync(output('project/' + name))).digest('hex')]);",
  "  record.input = JSON.parse(fs.readFileSync(output('input.json'), 'utf8'));",
  "  record.model = crypto.createHash('sha256').update(fs.readFileSync(output('model.glb'))).digest('hex');",
  "  record.frames = fs.existsSync(output('frames'));",
  "  if (behavior === 'error') {",
  "    fs.writeFileSync(output('error.txt'), '模型 sk-abcdefghijklmnop1234 没有可渲染的网格：' + output('model.glb'));",
  '    code = 2;',
  "  } else if (behavior === 'script') {",
  "    fs.writeFileSync(process.env.FAKE_LOG, JSON.stringify(record)); console.error('SCRIPT ERROR: Parse Error: 预期换行');",
  "  } else if (behavior !== 'hang' && behavior !== 'no-facts') {",
  "    fs.writeFileSync(output('facts.json'), JSON.stringify({ meshes: 3, skeletons: 1, animations: [{ name: 'walk', seconds: 2 }] }));",
  "    if (record.input.mode === 'still') fs.copyFileSync(process.env.FAKE_STILL, output('still.png'));",
  '    else {',
  "      const count = Math.round(record.input.shot.seconds * 30) - (behavior === 'short' ? 1 : 0);",
  "      for (let i = 0; i < count; i++) fs.copyFileSync(process.env.FAKE_FRAME, output('frames/' + String(i).padStart(6, '0') + '.jpg'));",
  '    }',
  '  }',
  '} catch (error) {',
  "  fs.writeFileSync(output('error.txt'), String(error));",
  '  code = 1;',
  '}',
  "if (behavior !== 'script') fs.writeFileSync(process.env.FAKE_LOG, JSON.stringify(record));",
  "if (code === 0 && (behavior === 'hang' || behavior === 'script')) setInterval(() => {}, 1000);",
  'else process.exit(code);',
].join('\n');
// 假 xvfb-run：吃掉 -a 与 -s，补上 DISPLAY 后原样执行 Godot。
const fakeXvfb = [
  '#!/bin/sh',
  '[ "$1" = "-a" ] && shift',
  '[ "$1" = "-s" ] && shift 2',
  'export DISPLAY=:fake',
  'exec "$@"',
].join('\n');

async function tool(args: string[]) {
  const made = await runProcess('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=1280x720', ...args],
    { signal, label: '测试画面', timeoutMs: 60_000 });
  assert.equal(made.exitCode, 0, made.stderr);
}

const fake = await (async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vmaker-director-'));
  const bin = join(dir, 'bin');
  const project = join(dir, 'project');
  await mkdir(bin);
  await mkdir(project);
  for (const [name, body] of [['godot.cjs', fakeGodot], ['xvfb-run', fakeXvfb]]) {
    await writeFile(join(bin, name), body + '\n');
    await chmod(join(bin, name), 0o755);
  }
  for (const name of files) await writeFile(join(project, name), `# ${name}\n`);
  const still = join(dir, 'still.png');
  const frame = join(dir, 'frame.jpg');
  await tool(['-frames:v', '1', '-update', '1', still]);
  await tool(['-frames:v', '1', '-q:v', '3', '-update', '1', frame]);
  return { dir, bin, godot: join(bin, 'godot.cjs'), project, still, frame };
})();
const roots: string[] = [];
after(() => Promise.all([fake.dir, ...roots].map(dir => rm(dir, { recursive: true, force: true }))));
process.env.PATH = fake.bin + path.delimiter + PATH;
process.env.VMAKER_GODOT_BIN = fake.godot;
beforeEach(() => { process.env.FAKE_GODOT = 'ok'; });
process.env.FAKE_STILL = fake.still;
process.env.FAKE_FRAME = fake.frame;

const director = createDirector({ project: fake.project });
const glb = await readFile(source);

async function home() {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-director-home-'));
  roots.push(root);
  return { root, src: (await saveModel(root, glb, signal)).src };
}

async function record(file = process.env.FAKE_LOG!): Promise<Call> {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function digests(dir: string): Promise<[string, string][]> {
  return Promise.all(files.map(async name => [name, sha256Hex(await readFile(join(dir, name)))] as [string, string]));
}

async function media(root: string): Promise<string[]> {
  return readdir(join(root, 'media')).catch(() => [] as string[]);
}

const fails = (status: number, pattern: RegExp) => (err: unknown) => {
  assert.ok(err instanceof DirectorError, String(err));
  assert.equal(err.status, status, err.message);
  assert.match(err.message, pattern);
  return true;
};

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; !await condition() && i < 400; i++) await delay(25);
  assert.ok(await condition(), '等待超时');
}

/** 子进程被结束后由 libuv 回收，进程号不再存在。 */
async function gone(pids: number[]) {
  const alive = () => pids.filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
  await until(() => alive().length === 0);
}

async function probe(file: string, entries: string): Promise<Record<string, unknown>> {
  const out = await runProcess('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=' + entries, '-of', 'json', file],
    { signal, label: '测试核对', timeoutMs: 60_000 });
  assert.equal(out.exitCode, 0, out.stderr);
  return JSON.parse(out.stdout.toString('utf8')).streams[0];
}

async function listen(handler: RequestListener) {
  const server: Server = createHttpServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

/** 与 index.ts 相同的路由和素材服务，只把导演工程换成测试目录。 */
function serve(director: ReturnType<typeof createDirector>, root: string): RequestListener {
  return (req, res) => {
    const route = req.url ?? '';
    if (route.startsWith('/media/')) {
      void serveMedia(req, res, root, route);
      return;
    }
    const kind = /^\/models\/director\/(still|clip|suggest)$/.exec(route)?.[1] as DirectorKind;
    void director.serve(req, res, root, kind, true);
  };
}

type Reply = { status: number; json: Record<string, unknown> & { error?: string; image?: { id: string; model: string }; animation?: { id: string; frames: number } } };

async function post(origin: string, route: string, body: string, headers: Record<string, string> = {}) {
  const res = await fetch(origin + route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body });
  return { status: res.status, json: await res.json() as Reply['json'] };
}

async function startServer(t: TestContext) {
  const probeServer = createServer().listen(0, '127.0.0.1');
  await once(probeServer, 'listening');
  const { port } = probeServer.address() as { port: number };
  probeServer.close();
  await once(probeServer, 'close');
  const home = await mkdtemp(join(tmpdir(), 'vmaker-director-server-'));
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))], {
    env: {
      HOME: home, TMPDIR: tmpdir(), PATH: fake.bin + path.delimiter + PATH,
      VMAKER_V5_HOME: home, VMAKER_V5_PORT: String(port), VMAKER_GODOT_BIN: fake.godot,
      FAKE_GODOT: process.env.FAKE_GODOT, FAKE_LOG: join(fake.dir, 'http.json'),
      FAKE_STILL: fake.still, FAKE_FRAME: fake.frame,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 60_000,
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    await rm(home, { recursive: true, force: true });
  });
  const [message] = await Promise.race([once(child.stdout, 'data'), closed]);
  assert.ok(String(message).includes(origin), '临时服务启动失败');
  return { home, origin };
}

test('静帧按协议调用 Godot，PNG 转成 1280×720 的 JPEG 入库，返回镜头与模型信息', async () => {
  const { root, src } = await home();
  process.env.FAKE_LOG = join(fake.dir, 'still.json');
  const shot = { move: 'orbit', light: 'warm', seconds: 2.5, angle: -40, tilt: 30 };
  const out = await director.still(root, { src, shot, at: 0.25 }, signal);
  assert.deepEqual(out, {
    image: { id: out.image.id, model: 'local', prompt: `三维导演 · ${src.slice(0, 12)}｜环绕 · 暖色 · 2.5 秒 · 机位 -40° / 30° · 静止` },
    shot, facts: { meshes: 3, skeletons: 1, animations: [{ name: 'walk', seconds: 2 }] },
  });
  assert.deepEqual(DirectorStillSchema.parse(out), out);
  const jpeg = join(root, 'media', out.image.id + '.jpg');
  const bytes = await readFile(jpeg);
  assert.equal(sniffImage(bytes), 'jpeg');
  assert.equal(sha256Hex(bytes), out.image.id);
  const image = await probe(jpeg, 'width,height');
  assert.deepEqual([image.width, image.height], [1280, 720]);
  const call = await record();
  const { work, args } = call;
  assert.equal(call.model, src, '工作目录里的 model.glb 就是已校验的原模型');
  assert.deepEqual(call.input, { shot, mode: 'still', at: 0.25 });
  assert.equal(call.frames, false, '静帧不建 frames 目录');
  assert.deepEqual(call.project, await digests(fake.project));
  assert.equal(call.display, ':fake');
  assert.equal(call.tmpdir, work);
  for (const item of call.xdg!) assert.ok(item!.startsWith(work + path.sep), String(item));
  assert.ok(work.startsWith(join(root, 'media') + path.sep), '工作目录在媒体目录下');
  assert.deepEqual(args.slice(0, 2), ['--audio-driver', 'Dummy']);
  assert.equal(args[args.indexOf('--') + 1], work);
  for (const [flag, value] of [['--resolution', '1280x720'], ['--fixed-fps', '30'], ['--path', join(work, 'project')]]) {
    assert.equal(args[args.indexOf(flag) + 1], value);
  }
  await assert.rejects(lstat(work), { code: 'ENOENT' }, '工作目录用完即删');
  assert.deepEqual(await media(root), [out.image.id + '.jpg']);
});

test('素材说明写素材库里的模型名称，清单缺失或损坏时退回编号前缀', async () => {
  const { root, src } = await home();
  process.env.FAKE_LOG = join(fake.dir, 'name.json');
  const part = { name: '底座', shape: 'box', color: '#65dbc2', position: [0, 0, 0], rotation: [0, 0, 0], size: [1, 1, 1] };
  const library = join(root, 'models.json');
  await writeFile(library, JSON.stringify({
    revision: 1,
    assets: [
      { id: '5a110000-0000-4000-8000-000000000003', name: '积木', spec: { parts: [part] } },
      { id: '5a110000-0000-4000-8000-000000000002', name: '银色台灯', spec: { base: { src }, parts: [] } },
    ],
  }));
  const short = { ...DIRECTOR_DEFAULT_SHOT, seconds: 1 };
  assert.equal((await director.still(root, { src, shot: DIRECTOR_DEFAULT_SHOT }, signal)).image.prompt,
    `三维导演 · 银色台灯｜${directorSummary(DIRECTOR_DEFAULT_SHOT)}`);
  await writeFile(library, '{');
  assert.equal((await director.clip(root, { src, shot: short }, signal)).animation.prompt,
    `三维导演 · ${src.slice(0, 12)}｜${directorSummary(short)}`);
});

test('视频核对帧数后编码为 1280×720、30 fps 的 MP4 入库', async () => {
  const { root, src } = await home();
  process.env.FAKE_LOG = join(fake.dir, 'clip.json');
  const out = await director.clip(root, { src, shot: { move: 'push', light: 'stage', seconds: 1.5, action: 'walk' } }, signal);
  assert.deepEqual(DirectorClipSchema.parse(out), out);
  assert.deepEqual(out.shot, { move: 'push', light: 'stage', seconds: 1.5, angle: 25, tilt: 12, action: 'walk' });
  assert.equal(out.animation.frames, directorFrames(out.shot));
  const file = join(root, 'media', out.animation.id + '.mp4');
  assert.equal(await clipChecksum(file), out.animation.id);
  const video = await probe(file, 'codec_name,pix_fmt,width,height,r_frame_rate,nb_read_frames');
  assert.deepEqual(
    [video.codec_name, video.pix_fmt, video.width, video.height, video.r_frame_rate, Number(video.nb_read_frames)],
    ['h264', 'yuv420p', 1280, 720, '30/1', 45],
  );
  const call = await record();
  assert.deepEqual(call.input, { shot: out.shot, mode: 'clip', at: 0 }, '视频的 at 不参与渲染');
  assert.equal(call.frames, true, 'frames 目录由服务端先建好');
  await assert.rejects(lstat(call.work), { code: 'ENOENT' });
  assert.deepEqual(await media(root), [out.animation.id + '.mp4']);
});

test('动作不在清单、缺帧、Godot 报错、缺少信息或模型损坏时失败，不留素材和临时目录', async () => {
  const { root, src } = await home();
  const body = { src, shot: DIRECTOR_DEFAULT_SHOT };
  process.env.FAKE_LOG = join(fake.dir, 'fail.json');
  await assert.rejects(director.still(root, { src, shot: { ...body.shot, action: 'run' } }, signal), fails(422, /动作「run」/));
  process.env.FAKE_GODOT = 'short';
  await assert.rejects(director.clip(root, body, signal), fails(502, /应输出 90 帧，实际收到 89 帧/));
  process.env.FAKE_GODOT = 'error';
  await assert.rejects(director.still(root, body, signal), fails(422, /^模型 \*\*\* 没有可渲染的网格：…$/));
  process.env.FAKE_GODOT = 'no-facts';
  await assert.rejects(director.clip(root, body, signal), fails(502, /模型信息/));
  await appendFile(join(root, 'models', src + '.glb'), Buffer.from([0]));
  process.env.FAKE_GODOT = 'ok';
  await assert.rejects(director.still(root, body, signal), fails(404, /原模型不存在或已损坏/));
  assert.deepEqual(await media(root), []);
});

test('参数不合法时在读取模型和调用 Godot 之前拒绝', async () => {
  const { root, src } = await home();
  const log = join(fake.dir, 'none.json');
  process.env.FAKE_LOG = log;
  for (const bad of [
    { src, shot: { ...DIRECTOR_DEFAULT_SHOT, path: '/tmp/x.gd' } },
    { src, shot: DIRECTOR_DEFAULT_SHOT, at: 2 },
    { src, shot: { ...DIRECTOR_DEFAULT_SHOT, seconds: 11 } },
    { src, shot: { ...DIRECTOR_DEFAULT_SHOT, action: 'run\u0000' } },
    { src: '../models/x.glb', shot: DIRECTOR_DEFAULT_SHOT },
    { src, code: 'quit()' }, null, 'x',
  ]) {
    await assert.rejects(director.still(root, bad, signal), fails(400, /参数|无效|动作名|时长/));
  }
  await assert.rejects(director.clip(root, { src, shot: DIRECTOR_DEFAULT_SHOT, file: 'a.glb' }, signal), fails(400, /不支持的参数：file/));
  await assert.rejects(lstat(log), { code: 'ENOENT' });
  assert.deepEqual(await media(root), []);
});

test('同时最多两个渲染，第三个立即被拒；取消会结束 Godot 进程并清理目录', { timeout: 60_000 }, async () => {
  const { root, src } = await home();
  process.env.FAKE_GODOT = 'hang';
  const body = { src, shot: { ...DIRECTOR_DEFAULT_SHOT, seconds: 1 } };
  const started = async (file: string, signal: AbortSignal) => {
    process.env.FAKE_LOG = file;
    const pending = director.still(root, body, signal).then(() => null, (err: Error) => err);
    await until(() => existsSync(file));
    return { pending };
  };
  const first = new AbortController();
  const second = new AbortController();
  const one = await started(join(fake.dir, 'one.json'), first.signal);
  const two = await started(join(fake.dir, 'two.json'), second.signal);
  const refused = join(fake.dir, 'three.json');
  process.env.FAKE_LOG = refused;
  await assert.rejects(director.clip(root, body, signal), fails(429, /稍后再试/));
  await assert.rejects(lstat(refused), { code: 'ENOENT' }, '被拒的请求不启动 Godot');
  const pids = await Promise.all(['one.json', 'two.json'].map(async name => (await record(join(fake.dir, name))).pid));
  first.abort();
  second.abort();
  for (const { pending } of [one, two]) assert.equal((await pending)?.name, 'AbortError');
  await gone(pids);
  assert.deepEqual(await media(root), []);
});

test('超时或脚本错误会停止 Godot，不会长时间挂起', { timeout: 60_000 }, async () => {
  const { root, src } = await home();
  const body = { src, shot: DIRECTOR_DEFAULT_SHOT };
  process.env.FAKE_GODOT = 'hang';
  const hanging = join(fake.dir, 'timeout.json');
  process.env.FAKE_LOG = hanging;
  const began = Date.now();
  await assert.rejects(createDirector({ project: fake.project, timeoutMs: 1500 }).still(root, body, signal), fails(504, /超时/));
  assert.ok(Date.now() - began < 15_000);
  await gone([(await record(hanging)).pid]);
  process.env.FAKE_GODOT = 'script';
  const broken = join(fake.dir, 'script.json');
  process.env.FAKE_LOG = broken;
  await assert.rejects(director.still(root, body, signal), fails(422, /渲染失败/));
  await gone([(await record(broken)).pid]);
  assert.deepEqual(await media(root), []);
});

test('缺少 Godot 或工程文件时给出明确错误', async () => {
  const { root, src } = await home();
  const body = { src, shot: DIRECTOR_DEFAULT_SHOT };
  process.env.FAKE_LOG = join(fake.dir, 'missing.json');
  try {
    process.env.VMAKER_GODOT_BIN = join(fake.dir, 'missing-godot');
    await assert.rejects(director.still(root, body, signal), fails(503, /VMAKER_GODOT_BIN/));
  } finally {
    process.env.VMAKER_GODOT_BIN = fake.godot;
  }
  await assert.rejects(createDirector({ project: join(fake.dir, 'empty') }).clip(root, body, signal), fails(503, /工程不完整/));
  await assert.rejects(lstat(process.env.FAKE_LOG!), { code: 'ENOENT' });
  assert.deepEqual(await media(root), []);
});

/** 写入只用于解析绑定的本机 v5 模型配置；对话由假通道接管，不访问网络。 */
async function configure(root: string) {
  await writeFile(join(root, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: 'fake-key-123456789',
  }));
}

test('建议只在显式请求时访问已配置模型，动作限定在模型清单内', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-director-ai-'));
  roots.push(root);
  const ask = { projectId, prompt: '绕着走一圈', animations: ['walk', 'walk', 'run'] };
  type Tool = { name: string; parameters: { properties: Record<string, { enum?: string[] }> } };
  const calls: { model: string; usage: unknown; data: unknown; tool: Tool }[] = [];
  let answer = '';
  const chat: typeof filmChat = async (target, _signal, _report, _system, data, tool) => {
    calls.push({ model: target.modelId, usage: target.usage, data, tool: tool as Tool });
    return answer;
  };
  const adviser = createDirector({ chat });
  await assert.rejects(adviser.suggest(root, ask, signal), fails(502, /设置|MiniMax API Key/));
  await writeFile(join(root, 'music-settings.json'), '{');
  await assert.rejects(adviser.suggest(root, ask, signal), fails(502, /损坏/));
  assert.equal(calls.length, 0, '未配置好模型时不发起对话');
  await configure(root);
  answer = JSON.stringify({ move: 'orbit', light: 'stage', seconds: 4, angle: 60, tilt: 20, action: 'walk', note: '  绕着角色环视一圈。' });
  assert.deepEqual(await adviser.suggest(root, ask, signal), {
    shot: { move: 'orbit', light: 'stage', seconds: 4, angle: 60, tilt: 20, action: 'walk' }, note: '绕着角色环视一圈。',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'MiniMax-M4');
  assert.deepEqual(calls[0].usage, { projectId, root, stage: 'code' });
  assert.deepEqual(calls[0].data, { prompt: '绕着走一圈', animations: ['walk', 'run'] });
  assert.equal(calls[0].tool.name, 'set_director_shot');
  assert.deepEqual(calls[0].tool.parameters.properties.action?.enum, ['walk', 'run']);
  for (const bad of [
    '不是 JSON',
    JSON.stringify({ move: 'zoom', light: 'studio', seconds: 3, note: 'x' }),
    JSON.stringify({ move: 'push', light: 'studio', seconds: 3, note: 'x', action: 'fly' }),
    JSON.stringify({ move: 'push', note: 'x' }),
  ]) {
    answer = bad;
    await assert.rejects(adviser.suggest(root, ask, signal), fails(502, /镜头建议/));
  }
  answer = JSON.stringify({ move: 'fixed', light: 'studio', seconds: 3, note: '' });
  const fixed = { ...DIRECTOR_DEFAULT_SHOT, move: 'fixed' as const };
  assert.deepEqual(await adviser.suggest(root, { ...ask, animations: [] }, signal), { shot: fixed, note: directorSummary(fixed) });
  assert.equal('action' in calls.at(-1)!.tool.parameters.properties, false, '模型没有动作时不提供 action');
  for (const bad of [{ ...ask, prompt: ' ' }, { ...ask, animations: ['x', 2] }, { ...ask, extra: 1 }, { ...ask, projectId: '1' }]) {
    await assert.rejects(adviser.suggest(root, bad, signal), fails(400, /./));
  }
  assert.equal(calls.length, 6);
});

test('HTTP 入口返回三种结果的 JSON，素材按本地图片和视频提供', { timeout: 60_000 }, async t => {
  const { root, src } = await home();
  process.env.FAKE_LOG = join(fake.dir, 'http-inproc.json');
  await configure(root);
  const served = createDirector({
    project: fake.project,
    chat: async () => JSON.stringify({ move: 'orbit', light: 'warm', seconds: 2, note: '环绕展示。' }),
  });
  const { server, origin } = await listen(serve(served, root));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const still = await post(origin, '/models/director/still', JSON.stringify({ src, shot: { ...DIRECTOR_DEFAULT_SHOT, move: 'fixed' }, at: 0.8 }));
  assert.equal(still.status, 200, JSON.stringify(still));
  assert.deepEqual(DirectorStillSchema.parse(still.json), still.json, '成功时直接返回 DirectorStillSchema');
  assert.equal(still.json.image!.model, 'local');
  const image = await fetch(`${origin}/media/${still.json.image!.id}.jpg`);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.equal(sha256Hex(Buffer.from(await image.arrayBuffer())), still.json.image!.id);
  const clip = await post(origin, '/models/director/clip', JSON.stringify({ src, shot: { ...DIRECTOR_DEFAULT_SHOT, seconds: 1, action: 'walk' } }));
  assert.equal(clip.status, 200, JSON.stringify(clip));
  assert.deepEqual(DirectorClipSchema.parse(clip.json), clip.json, '成功时直接返回 DirectorClipSchema');
  assert.equal(clip.json.animation!.frames, 30);
  const video = await fetch(`${origin}/media/${clip.json.animation!.id}.mp4`);
  assert.equal(video.headers.get('content-type'), 'video/mp4');
  assert.equal(sha256Hex(Buffer.from(await video.arrayBuffer())), clip.json.animation!.id);
  const suggest = await post(origin, '/models/director/suggest', JSON.stringify({ projectId, prompt: '环绕', animations: ['walk'] }));
  assert.equal(suggest.status, 200, JSON.stringify(suggest));
  assert.deepEqual(DirectorSuggestSchema.parse(suggest.json), suggest.json, '成功时直接返回 DirectorSuggestSchema');
  const wrong = await post(origin, '/models/director/still', JSON.stringify({ src, shot: { ...DIRECTOR_DEFAULT_SHOT, action: 'fly' } }));
  assert.equal(wrong.status, 422);
  assert.equal(typeof wrong.json.error, 'string');
  // 正文超过 64 KiB 时在解析前拒绝，不会进入参数校验。
  const oversized = await post(origin, '/models/director/still', JSON.stringify({ src, shot: DIRECTOR_DEFAULT_SHOT, pad: 'x'.repeat(70 * 1024) }));
  assert.deepEqual(oversized, { status: 413, json: { error: '请求内容过大' } });
  assert.deepEqual((await media(root)).sort(), [still.json.image!.id + '.jpg', clip.json.animation!.id + '.mp4'].sort());
});

test('浏览器断开后渲染被取消，Godot 进程结束且不留临时目录', { timeout: 60_000 }, async t => {
  const { root, src } = await home();
  process.env.FAKE_GODOT = 'hang';
  const log = join(fake.dir, 'cancel.json');
  process.env.FAKE_LOG = log;
  const { server, origin } = await listen(serve(director, root));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const client = new AbortController();
  const pending = fetch(origin + '/models/director/clip', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ src, shot: DIRECTOR_DEFAULT_SHOT }), signal: client.signal,
  }).catch(() => null);
  await until(() => existsSync(log));
  const { pid } = await record(log);
  client.abort();
  await pending;
  await gone([pid]);
  await until(async () => (await media(root)).length === 0);
  process.env.FAKE_GODOT = 'ok';
});

test('正式服务入口只接受同源 POST JSON，失败统一返回非 200 与 {error}', { timeout: 120_000 }, async t => {
  const { origin } = await startServer(t);
  const route = '/models/director/still';
  const get = await fetch(origin + route, { headers: { Origin: origin } });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  assert.deepEqual(await get.json(), { error: '请使用 POST 提交镜头' });
  assert.deepEqual(await post(origin, route, '{}', { Origin: 'http://127.0.0.1:1' }), { status: 403, json: { error: '仅允许从当前工作台使用三维导演' } });
  assert.equal((await post(origin, route, '{}', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.deepEqual(await post(origin, route, '{}', { 'Content-Type': 'text/plain' }), { status: 415, json: { error: '请提交 JSON 数据' } });
  assert.deepEqual(await post(origin, '/models/director/clip', '{'), { status: 400, json: { error: '请求不是有效的 JSON' } });
  const missing = await post(origin, '/models/director/suggest', JSON.stringify({ prompt: '推近' }));
  assert.equal(missing.status, 400);
  assert.equal(typeof missing.json.error, 'string');
  const extra = { src: 'a'.repeat(64), shot: DIRECTOR_DEFAULT_SHOT };
  assert.deepEqual(await post(origin, route, JSON.stringify({ ...extra, path: '/etc/passwd' })), { status: 400, json: { error: '包含不支持的参数：path' } });
  assert.equal((await post(origin, '/models/director/clip', JSON.stringify(extra))).status, 404);
  // 声明超限直接拒绝；不声明长度时按实际收到的字节数拒绝。
  for (const headers of [{ 'Content-Length': String(70 * 1024) }, {}]) {
    const req = request(origin + route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers } });
    req.on('error', () => {});
    req.end(Buffer.alloc(70 * 1024, 0x20));
    const [res] = await once(req, 'response');
    const text = await reply(res);
    assert.equal(res.statusCode, 413, text);
    assert.deepEqual(JSON.parse(text), { error: '请求内容过大' });
  }
  // 未配置模型时建议失败，不会访问网络。
  const suggest = await post(origin, '/models/director/suggest', JSON.stringify({ projectId, prompt: '推近', animations: [] }));
  assert.equal(suggest.status, 502);
  assert.match(String(suggest.json.error), /设置|MiniMax API Key/);
});

test('正式服务入口向模拟进程传递随应用发布的导演工程', { timeout: 120_000, skip: !existsSync(released) && '导演工程尚未发布' }, async t => {
  const { home: root, origin } = await startServer(t);
  const imported = await fetch(origin + '/models/import', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(glb),
  });
  assert.equal(imported.status, 200);
  const { src } = await imported.json() as { src: string };
  const still = await post(origin, '/models/director/still', JSON.stringify({ src, shot: { ...DIRECTOR_DEFAULT_SHOT, move: 'orbit', seconds: 4 } }));
  assert.equal(still.status, 200, JSON.stringify(still));
  assert.deepEqual(DirectorStillSchema.parse(still.json), still.json);
  const image = await fetch(`${origin}/media/${still.json.image!.id}.jpg`);
  assert.equal(sniffImage(Buffer.from(await image.arrayBuffer())), 'jpeg');
  const clip = await post(origin, '/models/director/clip', JSON.stringify({ src, shot: { ...DIRECTOR_DEFAULT_SHOT, seconds: 2 } }));
  assert.equal(clip.status, 200, JSON.stringify(clip));
  assert.deepEqual(DirectorClipSchema.parse(clip.json), clip.json);
  assert.equal(clip.json.animation!.frames, 60);
  assert.equal((await fetch(`${origin}/models/${src}.glb`)).status, 200, '浏览器仍直读原 GLB');
  assert.deepEqual((await record(join(fake.dir, 'http.json'))).project, await digests(fileURLToPath(new URL('engines/godot/director/', here))));
});

async function reply(res: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}
