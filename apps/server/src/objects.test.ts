import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { builtinAssets, SceneInfoSchema, ScenePreviewSchema, SceneResultSchema } from '@vmaker/shared';
import { clipChecksum, sha256Hex } from './media-files.js';
import { createRoutes } from './routes.js';
import { ProjectStore } from './store.js';
import { dispatchScene } from './objects.js';
import { V5_MODELS } from './provider-targets.js';
import { listUsage } from './usage.js';
import { saveStage } from './animation/stage.js';

const signal = new AbortController().signal;
const look = { characterAsset: builtinAssets[0], sceneAsset: builtinAssets[2] };
const changes = [
  { id: 'actor:1', bind: 'ride', target: 'bike:1' },
  { id: 'ribbon:1', bind: 'neck', target: 'actor:1' },
  { id: 'buns:1', hidden: true },
];
const person = 'actor 4 0 0 0 0 0 0.25 0 0 0 0 0 0\njoints ' + Array(48).fill('0').join(' ');
const motion = `0 2
dock
${person}
carry 1
bike 1 0 0
wheels 0 0 0
ribbon 0 1 0 1 14422528
cam 0 1 6 0 1 0 35 1
end
cut
river
boat 1 0 0 1 0
basket 0 0 0 1
cam 0 1 6 0 1 0 35 1
end
`;

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-objects-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const media = join(root, 'media');
  await mkdir(media);
  const video = Buffer.from('仅用于校验源编号');
  const id = sha256Hex(video);
  const file = join(media, id + '.mp4');
  await writeFile(file, video);
  const scene = { id, frames: 2, look, edits: [], motion };
  const path = join(media, id + '.stage.json');
  const invoke = (method: string, params: object) => dispatchScene('scene.' + method, params, root, signal);
  return { root, media, path, scene, id, file, invoke };
}

test('按源帧枚举角色和随身、车载篮子，镜外项编号稳定，不向浏览器返回动作程序', async t => {
  const { id, path, scene, invoke } = await fixture(t);
  await writeFile(path, JSON.stringify(scene));
  const info = SceneInfoSchema.parse(await invoke('info', { id }));
  assert.deepEqual(info.objects.map(o => [o.id, o.label]), [
    ['actor:1', '阿焰'], ['basket:1', '竹篮'], ['buns:1', '包子'],
    ['bike:1', '自行车'], ['basket:2', '车篮'], ['buns:2', '包子'], ['ribbon:1', '红领巾'],
  ]);
  const other = await invoke('info', { id, frame: 1 });
  assert.deepEqual(other, {
    frames: 2, edits: [], objects: [
      { kind: 'boat', id: 'boat:1', label: '木船' },
      { kind: 'basket', id: 'basket:1', label: '竹篮' },
      { kind: 'buns', id: 'buns:1', label: '包子' },
    ],
  });
  assert.deepEqual(await invoke('render', { id, edits: [] }), { id, frames: 2 });
  await assert.rejects(invoke('preview', { id, frame: 2 }), { code: 'BAD_REQUEST' });
});

test('跨切镜重载新增物体，保留间断编号、动作与隐藏状态', async t => {
  const { id, media, scene, invoke } = await fixture(t);
  const edits = [
    { id: 'pet:3', added: true, action: { name: 'wag', direction: 'right', distance: 0, speed: 1 } },
    { id: 'car:1', added: true, hidden: true },
    { id: 'reptile:2', added: true, action: { name: 'custom', direction: 'left', distance: .8, speed: 1.5 } },
  ] as const;
  await saveStage(media, { ...scene, edits: [...edits] }, signal);
  for (const frame of [0, 1]) {
    const info = SceneInfoSchema.parse(await invoke('info', { id, frame }));
    assert.deepEqual(info.objects.slice(-3), [
      { id: 'pet:3', kind: 'pet', label: '小狗' },
      { id: 'car:1', kind: 'car', label: '汽车' },
      { id: 'reptile:2', kind: 'reptile', label: '蜥蜴' },
    ]);
    assert.deepEqual(info.edits, edits);
  }
  const invalid = [{ id: 'bike:1', action: edits[0].action }];
  await assert.rejects(invoke('preview', { id, frame: 0, edits: invalid }), { code: 'BAD_REQUEST' });
  await assert.rejects(invoke('render', { id, edits: invalid }), { code: 'BAD_REQUEST' });
});

test('拒绝缺源、篡改和符号链接，修改协议不接受路径、脚本和错误的绑定', async t => {
  const { id, path, scene, file, media, invoke } = await fixture(t);
  await assert.rejects(invoke('info', { id }), { code: 'SCENE_UNAVAILABLE' });
  await symlink(file, path);
  await assert.rejects(invoke('info', { id }), { code: 'SCENE_FAILED' });
  await rm(path);
  for (const data of [{ ...scene, id: '1'.repeat(64) }, { ...scene, frames: 9 }, { ...scene, motion: '1 2\nend\n' }]) {
    await writeFile(path, JSON.stringify(data));
    await assert.rejects(invoke('info', { id }), { code: 'SCENE_FAILED' });
  }
  await writeFile(path, JSON.stringify(scene));
  await writeFile(file, '已修改');
  await assert.rejects(invoke('info', { id }), { code: 'SCENE_FAILED' });
  for (const params of [
    { id: '../file', edits: [] }, { id, motion, edits: [] }, { id, script: 'x', edits: [] },
    { id, edits: [changes[0], changes[0]] }, { id, edits: [{ id: 'actor:1', scale: .2 }] },
    { id, edits: [{ id: 'actor:1', bind: 'ride', target: 'boat:1' }] },
    { id, edits: [{ id: 'basket:1', bind: 'neck', target: 'actor:1' }] },
    { id, edits: [{ id: 'ribbon:1', bind: 'neck' }] }, { id, edits: [{ id: 'bike:1', x: 14 }] },
  ]) await assert.rejects(invoke('render', params), { code: 'BAD_REQUEST' });
  assert.equal((await readdir(media)).length, 2);
});

test('同源并发恢复不覆盖已有修订，取消后不写入新轨迹', async t => {
  const { scene, media, id, path } = await fixture(t);
  await Promise.all([saveStage(media, scene, signal), saveStage(media, scene, signal)]);
  await assert.rejects(saveStage(media, { ...scene, edits: [{ id: 'buns:1', hidden: true }] }, signal), { code: 'SCENE_FAILED' });
  await assert.rejects(saveStage(media, { ...scene, id: '3'.repeat(64) }, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), scene);
  assert.deepEqual((await readdir(media)).sort(), [id + '.mp4', id + '.stage.json']);
});

test('对象 RPC 限制建议只能修改已选对象，响应只作预览，助手用量独立记录', async t => {
  const { root, id, path, scene } = await fixture(t);
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;
  const routes = createRoutes({ store: new ProjectStore(root), port, exportsDir: join(root, 'exports') });
  server.on('upgrade', routes.handleUpgrade);
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
  t.after(() => { ws.terminate(); routes.dispose(); server.close(); });
  await once(ws, 'open');
  async function invoke(method: string, params: object) {
    const id = randomUUID();
    ws.send(JSON.stringify({ id, method, params }));
    const [data] = await once(ws, 'message');
    const result = JSON.parse(data.toString());
    assert.equal(result.id, id);
    return result;
  }
  assert.equal((await invoke('scene.preview', { id, frame: 0 })).error.code, 'SCENE_UNAVAILABLE');
  await writeFile(path, JSON.stringify(scene));
  const { objects } = (await invoke('scene.info', { id })).result;
  const model = V5_MODELS.agent;
  await writeFile(join(root, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: 'sk-not-real-test',
  }));
  const posts: string[] = [];
  let args: object = { edits: changes };
  t.mock.method(https, 'request', (_url: string, _opts: object, respond: (arg: object) => void) => ({
    on() {},
    end(payload: string) {
      posts.push(payload);
      const message = { tool_calls: [{ type: 'function', function: { name: 'edit_objects', arguments: JSON.stringify(args) } }] };
      const data = { model, usage: { total_tokens: 123 }, choices: [{ finish_reason: 'tool_calls', message }] };
      respond({ statusCode: 200, headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(data)); } });
    },
  }));
  const request = { objects, selected: changes.map(c => c.id), instruction: '骑车、系红领巾，去掉包子', projectId: randomUUID() };
  assert.equal((await invoke('scene.suggest', { ...request, selected: ['actor:9'] })).error.code, 'BAD_REQUEST');
  assert.equal(posts.length, 0);
  assert.deepEqual((await invoke('scene.suggest', request)).result, args);
  assert.equal(JSON.parse(posts[0]).tools[0].function.name, 'edit_objects');
  assert.doesNotMatch(posts[0], /sk-not-real-test|\.mp4|projectId|bounds|joints/);
  for (const edits of [[{ id: 'basket:1', hidden: true }], [{ ...changes[0], target: 'bike:2' }], [{ ...changes[0], command: 'x' }]]) {
    args = { edits };
    assert.equal((await invoke('scene.suggest', request)).error.code, 'SCENE_FAILED');
  }
  const pet = { id: 'pet:2', kind: 'pet', label: '小狗' };
  const dogRequest = { ...request, objects: [...objects, pet], selected: [pet.id], instruction: '让小狗摇尾巴' };
  const wag = { name: 'wag', direction: 'right', speed: 1, distance: 0 };
  args = { edits: [{ id: pet.id, action: wag }] };
  assert.deepEqual((await invoke('scene.suggest', dogRequest)).result, {
    edits: [{ id: pet.id, added: true, action: wag }],
  });
  const call = JSON.parse(posts.at(-1)!);
  assert.deepEqual(Object.keys(JSON.parse(call.messages[1].content).presets), ['pet']);
  assert.match(call.messages[0].content, /连续运动写入 action/);
  assert.deepEqual(call.tools[0].function.parameters.properties.edits.items.properties.action.required,
    ['name', 'direction', 'distance', 'speed']);
  for (const edit of [
    { id: pet.id, action: { ...wag, name: 'brake' } },
    { id: 'pet:1', action: wag },
    { id: pet.id, added: true, action: wag },
    { id: pet.id },
  ]) {
    args = { edits: [edit] };
    assert.equal((await invoke('scene.suggest', dogRequest)).error.code, 'SCENE_FAILED');
  }
  const { entries } = await listUsage(root, { projectId: request.projectId });
  assert.deepEqual(entries.map(e => [e.stage, e.total]), Array(posts.length).fill(['assistant', 123]));
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), scene);
});

if (process.env.VMAKER_VIDEO_ENGINE === 'godot') {
  test('旧程序恢复、单帧预览、骑行和去包子全片渲染、重载及无损恢复', { timeout: 120000 }, async t => {
    const { id, media, path, invoke } = await fixture(t);
    const program = `shot 1
river
bike t 0 .4
ribbon t .95 .4 .65 #d33915
young t 0 -.4 0
cam 2 1.4 5 .4 1 0 32`;
    await writeFile(join(media, id + '.program.json'), JSON.stringify({ id, engine: 'godot', program, frames: 3, look }));
    const base = ScenePreviewSchema.parse(await invoke('preview', { id, frame: 1 }));
    const numeric = JSON.parse(await readFile(path, 'utf8'));
    assert.match(numeric.motion, /\njoints /);
    assert.match(numeric.motion, /\nwheels /);
    const info = SceneInfoSchema.parse(await invoke('info', { id }));
    assert.deepEqual(base.objects.map(({ bounds, depth, ...o }) => o), info.objects);
    const draft = ScenePreviewSchema.parse(await invoke('preview', { id, frame: 1, edits: changes }));
    assert.notEqual(draft.image, base.image);
    assert.ok(draft.objects.find(o => o.id === 'actor:1')?.bounds);
    assert.ok(!draft.objects.find(o => o.id === 'buns:1')?.bounds);
    const output = SceneResultSchema.parse(await invoke('render', { id, edits: changes }));
    assert.equal(output.frames, 3);
    assert.notEqual(output.id, id);
    assert.equal(await clipChecksum(join(media, output.id + '.mp4')), output.id);
    assert.deepEqual((await invoke('info', { id: output.id }) as typeof info).edits, changes);
    assert.deepEqual(await invoke('render', { id: output.id, edits: changes }), output);
    assert.deepEqual(await invoke('render', { id: output.id, edits: [] }), { id, frames: 3 });
    assert.deepEqual(await invoke('info', { id }), info);
    assert.equal((await readdir(media)).some(f => f.startsWith('.clip-')), false);
  });
}
