import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { auditModelSpec, generateModel } from './model-program.js';
import { validateGlb } from './model-glb.js';
import { saveModel, readModel } from './model-files.js';
import { createModels } from './models.js';
import { V5_MODELS } from './provider-targets.js';
import { listUsage } from './usage.js';

const source = new URL('../../../engines/godot/cast/musicians.glb', import.meta.url);
const signal = new AbortController().signal;

test('GLB 只接收内嵌且有界的资源，防止跨文件访问及递归节点', async () => {
  const bytes = await readFile(source);
  const end = 20 + bytes.readUInt32LE(12);
  const nodes = validateGlb(bytes);
  assert.ok(nodes.length > 1);
  assert.throws(() => validateGlb(bytes.subarray(0, -1)));
  for (const property of [{ uri: 'https://example.invalid' }, { children: [0] }, { mesh: 999999 }]) {
    const doc = JSON.parse(bytes.toString('utf8', 20, end));
    const root = doc.scenes[0].nodes[0];
    Object.assign(doc.nodes[root], property);
    doc.nodes[root].children = property.children ? [root] : [];
    const json = Buffer.from(JSON.stringify(doc));
    const pad = Buffer.alloc((4 - json.length % 4) % 4, 32);
    const changed = Buffer.concat([bytes.subarray(0, 20), json, pad, bytes.subarray(end)]);
    changed.writeUInt32LE(changed.length, 8);
    changed.writeUInt32LE(json.length + pad.length, 12);
    assert.throws(() => validateGlb(changed));
  }
});

test('内嵌纹理按解码后像素限额，保留常用 4K 贴图', async () => {
  const bytes = await readFile(source);
  const end = 20 + bytes.readUInt32LE(12);
  const doc = JSON.parse(bytes.toString('utf8', 20, end));
  const offset = bytes.length - end - 8;
  doc.images = [{ mimeType: 'image/png', bufferView: doc.bufferViews.length }];
  doc.bufferViews.push({ buffer: 0, byteLength: 24, byteOffset: offset });
  doc.buffers[0].byteLength = offset + 24;
  const json = Buffer.from(JSON.stringify(doc));
  const span = json.length + (4 - json.length % 4) % 4;
  const png = Buffer.from('89504e470d0a1a0a0000000d494844520000100000001000', 'hex');
  const data = Buffer.concat([bytes.subarray(0, 20), json, Buffer.alloc(span - json.length, 32), bytes.subarray(end), png]);
  data.writeUInt32LE(data.length, 8);
  data.writeUInt32LE(span, 12);
  data.writeUInt32LE(offset + 24, 20 + span);
  assert.ok(validateGlb(data).length);
  data.writeUInt32BE(65535, data.length - 4);
  assert.throws(() => validateGlb(data), /纹理过大/);
});

test('模型版本冲突、失效引用和符号链接均拒绝，删除模型仍保留轨道依赖的源文件', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-model-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = createModels(root);
  const bytes = await readFile(source);
  const base = await saveModel(root, bytes, signal);
  const asset = { id: randomUUID(), name: '乐手', spec: { parts: [], base } };
  const save = { revision: 0, asset };
  const first = library('model.save.one', save);
  const second = createModels(root)('model.save.one', save);
  assert.deepEqual((await first).assets, [asset]);
  await assert.rejects(second, { code: 'CONFLICT' });
  assert.deepEqual(await library('model.list.all', {}), { revision: 1, assets: [asset] });
  const id = asset.id;
  await assert.rejects(library('model.save.one', { revision: 1, asset: { ...asset, id: randomUUID() } }), { code: 'DUPLICATE' });
  const missing = { ...asset, spec: { parts: [], base: { ...base, nodes: [{ node: 4095 }] } } };
  await assert.rejects(library('model.save.one', { revision: 1, asset: missing }), { code: 'BAD_REQUEST' });
  assert.deepEqual(await library('model.delete.one', { id, revision: 1 }), { revision: 2, assets: [] });
  assert.deepEqual(await readModel(root, base.src), bytes);
  const path = join(root, 'models', base.src + '.glb');
  await rm(path);
  await symlink(source, path);
  await assert.rejects(readModel(root, base.src), { code: 'MODEL_UNAVAILABLE' });
});

test('M4 只生成经校验的建模代码，允许引用原节点，禁止伪造文件和执行脚本', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-model-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const model = V5_MODELS.code;
  await writeFile(join(root, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: 'sk-not-real-test',
  }));
  const posts: string[] = [];
  const part = { name: '琴箱', shape: 'box', color: '#987654', size: [1, 2, 1], rotation: [0, 0, 0], position: [0, 0, 0] };
  let args: object = { parts: [part] };
  t.mock.method(https, 'request', (_url: string, _opts: object, respond: (arg: object) => void) => ({
    on() {},
    end(payload: string) {
      posts.push(payload);
      const message = { tool_calls: [{ type: 'function', function: { name: 'build_model', arguments: JSON.stringify(args) } }] };
      const data = { model, usage: { total_tokens: 123 }, choices: [{ finish_reason: 'tool_calls', message }] };
      respond({ statusCode: 200, headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(data)); } });
    },
  }));
  const projectId = randomUUID();
  const build = (spec?: object) => generateModel({ projectId, prompt: '制作琴箱', spec }, root, signal);
  assert.deepEqual(await build(), args);
  const base = await saveModel(root, await readFile(source), signal);
  const current = { parts: [], base };
  const nodes = [{ node: 1, hidden: true }];
  args = { parts: [part], base: { nodes } };
  assert.deepEqual(await build(current), { parts: [part], base: { ...base, nodes } });
  for (const output of [{ nodes: [{ node: 4095 }] }, { script: 'bad' }, { src: base.src }]) {
    args = { parts: [], base: output };
    await assert.rejects(build(current), { code: 'INVALID_MODEL' });
  }
  assert.match(posts[0], /先定最大体型和比例/);
  assert.match(posts[0], /单个部件不声称可弯曲/);
  for (const body of posts) {
    assert.equal(JSON.parse(body).model, model);
    assert.ok(!body.includes(base.src) && !body.includes(projectId));
    assert.doesNotMatch(body, /sk-not-real-test/);
  }
  const { entries } = await listUsage(root, { projectId });
  assert.deepEqual(entries.map(e => [e.stage, e.total]), Array(posts.length).fill(['code', 123]));
});

test('auditModelSpec 检出悬空、未平放的水平圆环与外圈误标旋转件', () => {
  const warnings = auditModelSpec({
    parts: [
      {
        name: '左前刀头外圈', shape: 'torus', color: '#c8d0dc',
        position: [0, 1.5, 0], rotation: [0, 0, 0], size: [0.4, 0.4, 0.08], role: 'rotor',
      },
      {
        name: '正确平放光环', shape: 'torus', color: '#38e8ff',
        position: [0, 1.1, 0], rotation: [90, 0, 0], size: [0.5, 0.5, 0.05], role: 'default',
      },
    ],
  });
  assert.ok(warnings.some(w => /模型整体悬空/.test(w)));
  assert.ok(warnings.some(w => /rotation:\[90,0,0\]/.test(w)));
  assert.ok(warnings.some(w => /role:"default"/.test(w)));
});
