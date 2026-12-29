import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { builtinAssets, LibrarySchema, makeProject } from '@vmaker/shared';
import { prepareGodot } from './animation/godot.js';
import { dispatchAI } from './assets.js';
import { createLibrary } from './library.js';
import { saveMediaBytes } from './media-files.js';
import { saveModel } from './model-files.js';
import { ProjectStore } from './store.js';

async function workingDir(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-library-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const [rock, folk, city] = builtinAssets;
const save = 'library.save.one';
const remove = 'library.delete.one';
const list = 'library.list.all';

test('素材库跨工程和重启保留，编辑与删除后两份工程仍保留原快照', async t => {
  const root = await workingDir(t);
  const library = createLibrary(root);
  const initial = LibrarySchema.parse(await library(list, {}));
  assert.equal(initial.revision, 0);
  assert.deepEqual(initial.assets, []);
  const asset = { ...rock, id: randomUUID(), name: '新角色' };
  await library(save, { revision: 0, asset });
  const store = new ProjectStore(root);
  const projects = await Promise.all(['甲', '乙'].map(name => {
    const project = makeProject(name, name);
    project.shots[0].cinema = { characterAsset: asset, sceneAsset: city };
    return store.save(project);
  }));
  const reopened = createLibrary(root);
  const copy = (await reopened(list, {})).assets.find(a => a.id === asset.id);
  assert.deepEqual(copy, asset);
  const edited = await reopened(save, { revision: 1, asset: { ...asset, name: '新名字', color: '#12abcc' } });
  assert.equal(edited.assets.find(a => a.id === asset.id)?.name, '新名字');
  assert.deepEqual(await reopened(remove, { revision: 2, id: asset.id }), { assets: [], revision: 3 });
  for (const item of projects) assert.deepEqual((await store.get(item.id)).shots[0].cinema?.characterAsset, asset);
});

test('并发保存采用版本检查，不能删改内置素材或绕过校验，错误不阻塞后续读取', async t => {
  const root = await workingDir(t);
  const library = createLibrary(root);
  const asset = { ...city, id: randomUUID(), name: '暮色高架' };
  const created = library(save, { revision: 0, asset });
  await assert.rejects(library(save, { revision: 0, asset: { ...asset, color: '#aadd44' } }), { code: 'CONFLICT' });
  assert.equal((await created).revision, 1);
  await assert.rejects(library(remove, { revision: 0, id: asset.id }), { code: 'CONFLICT' });
  await assert.rejects(library(remove, { revision: 1, id: city.id }), { code: 'READ_ONLY' });
  await assert.rejects(library(save, { revision: 1, asset: city }), { code: 'READ_ONLY' });
  await assert.rejects(library(save, { revision: 1, asset: { ...asset, id: randomUUID() } }), { code: 'DUPLICATE' });
  await assert.rejects(library(remove, { revision: 1, id: randomUUID() }), { code: 'NOT_FOUND' });
  for (const patch of [
    { id: '../x' }, { color: 'red' }, { model: 'rock' }, { script: 'x' }, { name: '  ' },
    { description: '空\n白' }, { description: '细'.repeat(30) }, { name: '<think>' },
  ]) await assert.rejects(library(save, { revision: 1, asset: { ...asset, ...patch } }), { code: 'BAD_REQUEST' });
  assert.equal((await library(list, {})).revision, 1);
  const file = join(root, 'library.json');
  await writeFile(file, 'bad');
  await assert.rejects(library(save, { revision: 1, asset }), { code: 'CORRUPT' });
  assert.equal(await readFile(file, 'utf8'), 'bad');
});

test('同一数据目录的不同实例同时提交同一版本，只接受一次写入', async t => {
  const root = await workingDir(t);
  const first = createLibrary(root);
  const second = createLibrary(root);
  const person = { ...rock, id: randomUUID(), name: '新演员' };
  const scene = { ...city, id: randomUUID(), name: '山间公路' };
  const results = await Promise.allSettled([
    first(save, { revision: 0, asset: person }),
    second(save, { revision: 0, asset: scene }),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected')?.reason.code, 'CONFLICT');
  const winner = results[0].status === 'fulfilled' ? person : scene;
  const retry = results[0].status === 'fulfilled' ? scene : person;
  assert.deepEqual(await second(list, {}), { revision: 1, assets: [winner] });
  await createLibrary(root + '/.')(save, { revision: 1, asset: retry });
  assert.deepEqual(await first(list, {}), { revision: 2, assets: [retry, winner] });
});


test('道具三视图重建来源校验全部视图图片与结果模型，且不得标到人物资产', async t => {
  const root = await workingDir(t);
  const library = createLibrary(root);
  const signal = new AbortController().signal;
  const jpeg = (tag: number) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, tag, 0x00, 0x01, 0xff, 0xd9]);
  const front = await saveMediaBytes(root, 'jpg', jpeg(1), signal);
  const left = await saveMediaBytes(root, 'jpg', jpeg(2), signal);
  const back = await saveMediaBytes(root, 'jpg', jpeg(3), signal);
  const glbBytes = await readFile(new URL('../../../engines/godot/cast/musicians.glb', import.meta.url));
  const glb = await saveModel(root, glbBytes, signal);
  const base = {
    id: randomUUID(), kind: 'character', name: '长柄扫把', model: 'old', color: '#aa6633',
    description: '木柄扫把，刷头朝前', assetRole: 'prop', detail: 'high', heightM: 1.2,
    densitySelection: { style: 'industrial', shell: 'plastic', form: 'rounded_box', gloss: 'satin', color: 'split' },
    portrait: { id: front.id },
    modelSrc: glb.src,
    propReconstruction: {
      views: { front: front.id, left: left.id, back: back.id },
      result: {
        src: glb.src, engine: 'visual-hull', triangles: 1024,
        iou: { front: 0.9, left: 0.8, back: 0.85 }, warnings: ['静态网格，未绑定运动部件'],
      },
      detail: 'high',
    },
  };
  const saved = await library(save, { revision: 0, asset: base });
  assert.deepEqual(saved.assets[0], base);
  // 重启后仍可读回完整来源记录。
  const reloaded = await createLibrary(root)(list, {});
  assert.deepEqual(reloaded.assets[0], base);

  for (const [patch, code] of [
    [{ name: '缺左视图', propReconstruction: { ...base.propReconstruction, views: { front: front.id, left: 'a'.repeat(64), back: back.id } } }, 'BAD_REQUEST'],
    [{ name: '缺结果模型', propReconstruction: { ...base.propReconstruction, result: { ...base.propReconstruction.result, src: 'b'.repeat(64) } } }, 'MODEL_UNAVAILABLE'],
    [{ name: '整图缺失', propReconstruction: { views: { sheet: 'c'.repeat(64) }, detail: 'medium' } }, 'BAD_REQUEST'],
    [{ name: '人物误标', assetRole: 'person' as const }, 'BAD_REQUEST'],
    [{ name: '非道具保存选型', assetRole: 'person' as const, propReconstruction: undefined, densitySelection: base.densitySelection }, 'BAD_REQUEST'],
    [{ name: '非法面板', assetRole: 'prop' as const, propReconstruction: { views: { front: front.id, left: left.id }, detail: 'high' } }, 'BAD_REQUEST'],
  ] as const) {
    await assert.rejects(
      library(save, { revision: 1, asset: { ...base, id: randomUUID(), ...patch } }),
      { code },
    );
  }
  assert.equal((await library(list, {})).revision, 1);

  const sheetAsset = {
    ...base,
    id: randomUUID(),
    name: '整图道具',
    propReconstruction: { views: { sheet: front.id }, detail: 'medium' },
  };
  const sheetSaved = await library(save, { revision: 1, asset: sheetAsset });
  assert.equal(sheetSaved.revision, 2);
  assert.deepEqual(sheetSaved.assets.find(a => a.id === sheetAsset.id), sheetAsset);
});

test('非法造型和显式 EGL 在检查模型绑定前失败', async t => {
  const root = await workingDir(t);
  const previous = process.env.VMAKER_VIDEO_ENGINE;
  t.after(() => {
    if (previous === undefined) delete process.env.VMAKER_VIDEO_ENGINE;
    else process.env.VMAKER_VIDEO_ENGINE = previous;
  });
  process.env.VMAKER_VIDEO_ENGINE = 'egl';
  const animate = (look: unknown) => dispatchAI('media.animation.generate', {
    title: '测试', caption: '桥面', prompt: '城市', frames: 30, look,
  }, root, new AbortController().signal);
  for (const invalid of [
    {}, { sceneAsset: rock }, { characterAsset: city }, { characterAsset: { ...folk, model: './x.gd' } },
    { characterAsset: { ...rock, script: 'x' } }, { actionAsset: builtinAssets[12] },
  ]) await assert.rejects(animate(invalid), err => err instanceof Error && !/EGL|绑定/.test(err.message));
  await assert.rejects(animate({ characterAsset: rock }), /EGL.*Godot/);
  await assert.rejects(dispatchAI('media.ai.status', { look: { sceneAsset: city } }, root, new AbortController().signal), /EGL.*Godot/);
});

test('造型只写入 Godot 工作副本并进入缓存键，旧工程无 look.json', async t => {
  const root = await workingDir(t);
  const previous = process.env.VMAKER_GODOT_BIN;
  process.env.VMAKER_GODOT_BIN = process.execPath;
  t.after(() => {
    if (previous === undefined) delete process.env.VMAKER_GODOT_BIN;
    else process.env.VMAKER_GODOT_BIN = previous;
  });
  const look = { characterAsset: rock, sceneAsset: city };
  async function prepare(name: string, config?: Parameters<typeof prepareGodot>[3]) {
    const target = join(root, name);
    await mkdir(target);
    const { key } = await prepareGodot(target, true, new AbortController().signal, config);
    const file = join(target, 'project', 'look.json');
    if (config) assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), config);
    else await assert.rejects(readFile(file), { code: 'ENOENT' });
    return key;
  }
  const original = await prepare('original');
  const changed = await prepare('changed', look);
  assert.notEqual(original, changed);
  assert.equal(await prepare('same', look), changed);
  assert.notEqual(await prepare('color', { ...look, characterAsset: { ...rock, color: '#fedcba' } }), changed);
});
