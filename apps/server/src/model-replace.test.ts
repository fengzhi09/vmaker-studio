import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from './media-files.js';
import { ModelAssetSchema } from '@vmaker/shared';
import { replaceModel, selectParts, watchReplaceFrames, type ReplaceProgress } from './model-replace.js';

const signal = new AbortController().signal;
const scene = Buffer.from('测试场景');
const overlay = Buffer.from('文字包装');
const video = Buffer.from('原镜头');
const source = sha256Hex(video);
const asset = {
  id: randomUUID(), name: '剃须刀', spec: { base: { src: 'a'.repeat(64) }, parts: [] },
};
const meta: Parameters<typeof selectParts>[0] = {
  width: 320, height: 180, frames: 50, columns: 10, parts: [{ id: 1, label: '外壳' }], asset,
  source: { scene: sha256Hex(scene), overlay: sha256Hex(overlay), first: 1, root: '主轴', groups: { 外壳: 1 }, special: {} },
};

test('删除原生分组递归移除子件，改材质不恢复，新增几何重排编号不影响原件', () => {
  const model = ModelAssetSchema.parse({
    ...asset, spec: { ...asset.spec, parts: ['金环', '蓝环'].map(name => ({
      name, shape: 'torus', color: '#884422', size: [1, 1, 1], rotation: [0, 0, 0], position: [0, 0, 0],
    })) },
  });
  const current = {
    ...meta, asset: model,
    source: { ...meta.source, groups: { 外壳: 1, 悬架: 2, 刀盘: 3 }, special: { 开关: 4 } },
    parts: [
      { id: 1, label: '外壳', parent: 0 }, { id: 2, label: '悬架', parent: 0 },
      { id: 3, label: '刀盘', parent: 2 }, { id: 4, label: '开关', parent: 1 },
      { id: 5, label: '金环', parent: 0 }, { id: 6, label: '蓝环', parent: 0 },
    ],
  };
  const deleted = selectParts(current, model, [2, 5]);
  assert.deepEqual(deleted.source.omit, [2, 3]);
  assert.deepEqual(deleted.parts.map(p => [p.id, p.label]), [[1, '外壳'], [4, '开关'], [5, '蓝环']]);
  assert.equal(deleted.asset.spec.parts[0].name, '蓝环');
  assert.equal(model.spec.parts[0].name, '金环');
  assert.equal(current.source.omit, undefined);
  const changed = structuredClone(deleted.asset);
  changed.spec.base!.tint = '#7788ff';
  const next = selectParts({ ...current, ...deleted }, changed);
  assert.deepEqual(next.parts, deleted.parts);
  assert.deepEqual(next.source.omit, [2, 3]);
  const empty = selectParts({ ...current, ...next }, changed, [1, 4, 5]);
  assert.deepEqual(empty.source.omit, [1, 2, 3, 4]);
  assert.deepEqual(empty.parts, []);
  assert.ok(empty.removeAll);
  assert.throws(() => selectParts(current, changed, [2]), { code: 'CONFLICT' });
  assert.throws(() => selectParts({ ...current, ...next }, changed, [2]), { code: 'BAD_REQUEST' });
});

test('原场景替换拒绝注入路径、外来模型和损坏的注册表文件，保留旧镜头', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const picks = join(root, 'model-picks');
  const models = join(root, 'model-sources');
  const media = join(root, 'media');
  for (const dir of [picks, models, media]) await mkdir(dir);
  const path = join(picks, source + '.json');
  const bytes = JSON.stringify(meta);
  await writeFile(path, bytes);
  await writeFile(join(media, source + '.mp4'), video);
  const blend = join(models, sha256Hex(scene) + '.blend');
  const mov = join(models, meta.source.overlay + '.mov');
  await writeFile(blend, scene);
  await writeFile(mov, overlay);
  const params = { source, asset };
  await assert.rejects(replaceModel(root, params, signal, () => { throw new Error('进度回调失败'); }), /进度回调失败/);
  await assert.rejects(replaceModel(root, params, signal), { code: 'MODEL_UNAVAILABLE' });
  for (const omit of [[], [0], [256], [1, 1], [2], ['1']]) {
    await assert.rejects(replaceModel(root, { ...params, omit }, signal), { code: 'BAD_REQUEST' });
  }
  await assert.rejects(replaceModel(root, { ...params, scene: '../outside' }, signal), { code: 'BAD_REQUEST' });
  await assert.rejects(replaceModel(root, params, AbortSignal.abort()), { name: 'AbortError' });
  const first = replaceModel(root, params, signal);
  await assert.rejects(replaceModel(root, params, signal), { code: 'BUSY' });
  await assert.rejects(first, { code: 'MODEL_UNAVAILABLE' });
  const other = { ...asset, spec: { base: { src: 'b'.repeat(64) }, parts: [] } };
  await assert.rejects(replaceModel(root, { source, asset: other }, signal), { code: 'WRONG_MODEL' });
  await writeFile(blend, overlay);
  await assert.rejects(replaceModel(root, params, signal), { code: 'SOURCE_UNAVAILABLE' });
  await rm(blend);
  await symlink(mov, blend);
  await assert.rejects(replaceModel(root, params, signal), { code: 'SOURCE_UNAVAILABLE' });
  assert.deepEqual(await readdir(media), [source + '.mp4']);
  assert.deepEqual(await readdir(picks), [source + '.json']);
  assert.deepEqual(await readFile(join(media, source + '.mp4')), video);
  assert.equal(await readFile(path, 'utf8'), bytes);
});

test('重渲进度按任务目录的 image 与 mask 实际帧计数，忽略目录与非规范文件名并支持非 1 起始帧', async t => {
  const work = await mkdtemp(join(tmpdir(), 'vmaker-watch-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const waitFor = async (check: () => boolean, timeout = 3000) => {
    const started = Date.now();
    while (!check()) {
      if (Date.now() - started > timeout) throw new Error('等待帧进度超时');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await mkdir(join(work, 'image'));
  await writeFile(join(work, 'image', '0851.png'), 'x');
  await writeFile(join(work, 'image', '0852.png'), 'x');
  await writeFile(join(work, 'image', '0001.png'), 'x');
  await writeFile(join(work, 'image', '0854.png'), 'x');
  await writeFile(join(work, 'image', '0000851.png'), 'x');
  await writeFile(join(work, 'image', '0853.PNG'), 'x');
  await writeFile(join(work, 'image', '851.png'), 'x');
  await writeFile(join(work, 'image', 'notes.txt'), 'x');
  await mkdir(join(work, 'image', '0857.png'));
  const controller = new AbortController();
  const events: ReplaceProgress[] = [];
  const stop = watchReplaceFrames(work, 851, 3, controller.signal, event => events.push(event));
  t.after(stop);
  assert.deepEqual(events[0], { phase: 'rendering', pass: 'image', done: 0, total: 6 });
  await waitFor(() => events.at(-1)?.done === 2);
  assert.deepEqual(events.at(-1), { phase: 'rendering', pass: 'image', done: 2, total: 6 });
  await writeFile(join(work, 'image', '0853.png'), 'x');
  await waitFor(() => events.at(-1)?.done === 3);
  assert.deepEqual(events.at(-1), { phase: 'rendering', pass: 'mask', done: 3, total: 6 });
  await mkdir(join(work, 'mask'));
  await writeFile(join(work, 'mask', '0851.png'), 'x');
  await writeFile(join(work, 'mask', '0852.png'), 'x');
  await writeFile(join(work, 'mask', '0850.png'), 'x');
  await writeFile(join(work, 'mask', '0000851.png'), 'x');
  await mkdir(join(work, 'mask', '0859.png'));
  await waitFor(() => events.at(-1)?.done === 5);
  assert.deepEqual(events.at(-1), { phase: 'rendering', pass: 'mask', done: 5, total: 6 });
  assert.deepEqual(events.map(event => event.done), [0, 2, 3, 5]);
  assert.equal(new Set(events.map(event => event.done)).size, events.length);
  assert.ok(events.every(event => event.phase === 'rendering' && event.done !== undefined && event.total === 6));
  controller.abort();
  await writeFile(join(work, 'mask', '0853.png'), 'x');
  const before = events.length;
  await new Promise(resolve => setTimeout(resolve, 320));
  stop();
  assert.equal(events.length, before);
});

test('重渲进度保留超万位规范帧名且未传进度回调时不轮询', async t => {
  const work = await mkdtemp(join(tmpdir(), 'vmaker-watch-wide-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const waitFor = async (check: () => boolean, timeout = 3000) => {
    const started = Date.now();
    while (!check()) {
      if (Date.now() - started > timeout) throw new Error('等待帧进度超时');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await mkdir(join(work, 'image'));
  await writeFile(join(work, 'image', '9998.png'), 'x');
  await writeFile(join(work, 'image', '09998.png'), 'x');
  await writeFile(join(work, 'image', '10000.png'), 'x');
  await writeFile(join(work, 'image', '010000.png'), 'x');
  await writeFile(join(work, 'image', '10002.png'), 'x');
  const controller = new AbortController();
  const events: ReplaceProgress[] = [];
  const stop = watchReplaceFrames(work, 9998, 4, controller.signal, event => events.push(event));
  t.after(stop);
  await waitFor(() => events.at(-1)?.done === 2);
  assert.deepEqual(events, [
    { phase: 'rendering', pass: 'image', done: 0, total: 8 },
    { phase: 'rendering', pass: 'image', done: 2, total: 8 },
  ]);
  controller.abort();
  stop();

  let timers = 0;
  const schedule = globalThis.setTimeout;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    timers += 1;
    return schedule(...args);
  }) as typeof setTimeout;
  try {
    const quiet = watchReplaceFrames(work, 9998, 4, new AbortController().signal);
    quiet();
  } finally {
    globalThis.setTimeout = schedule;
  }
  assert.equal(timers, 0);
  await assert.rejects(replaceModel(work, { source, asset }, signal, event => events.push(event)), { code: 'SOURCE_UNAVAILABLE' });
  assert.equal(events.at(-1)?.phase, 'preparing');
  const none: ReplaceProgress[] = [];
  await assert.rejects(replaceModel(work, {}, signal, event => none.push(event)), { code: 'BAD_REQUEST' });
  assert.deepEqual(none, []);
});

test('海滩只使用固定工程，包装源必须完整，越界帧或外部入口不得触发渲染', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-beach-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const picks = join(root, 'model-picks');
  const sources = join(root, 'model-sources');
  const media = join(root, 'media');
  for (const dir of [picks, sources, media]) await mkdir(dir);
  const path = join(picks, source + '.json');
  await writeFile(join(media, source + '.mp4'), video);
  const layer = join(sources, sha256Hex(overlay) + '.mov');
  await writeFile(layer, overlay);
  const beach = {
    engine: 'beach', root: '落日海滩', first: 851, overlay: sha256Hex(overlay),
    special: { 领舞: 1, 右臂: 2, 荧光棒: 3 }, groups: {},
  } as const;
  const registered = {
    ...meta, source: beach,
    parts: [{ id: 1, label: '领舞' }, { id: 2, label: '右臂', parent: 1 }, { id: 3, label: '荧光棒', parent: 2 }],
  };
  const next = selectParts(registered, asset, [2]);
  assert.deepEqual(next.source, { ...beach, omit: [2, 3] });
  assert.deepEqual(next.parts, [registered.parts[0]]);
  for (const extra of [
    { scene: sha256Hex(scene) }, { engine: 'res://other.tscn' }, { root: '../other' },
    { script: 'beach/stage.gd' }, { first: 0 }, { first: 852 }, { groups: { 外壳: 1 } },
  ]) {
    await writeFile(path, JSON.stringify({ ...registered, source: { ...beach, ...extra } }));
    await assert.rejects(replaceModel(root, { source, asset }, signal), { code: 'SOURCE_UNAVAILABLE' });
  }
  await writeFile(path, JSON.stringify(registered));
  await assert.rejects(replaceModel(root, { source, asset }, signal), { code: 'MODEL_UNAVAILABLE' });
  await writeFile(layer, scene);
  await assert.rejects(replaceModel(root, { source, asset }, signal), { code: 'SOURCE_UNAVAILABLE' });
  assert.deepEqual(await readdir(media), [source + '.mp4']);
  assert.deepEqual(await readdir(picks), [source + '.json']);
});
