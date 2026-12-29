import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rerenderModel } from './model-replace.js';

const signal = new AbortController().signal;
const modelSrc = 'd'.repeat(64);
const nodeSrc = 'f'.repeat(64);
const screenId = 'e'.repeat(64);
const newId = '1'.repeat(64);

function recipe(overrides: Record<string, unknown> = {}) {
  return {
    engine: 'threejs',
    frames: 30,
    title: '产品特写',
    caption: '机械臂展示',
    prompt: '保持原分镜与构图，展示装配完成后的产品',
    sceneName: '舞台',
    camera: { move: '缓推' },
    sceneModelSrc: modelSrc,
    actorModelSrcs: [modelSrc, nodeSrc],
    actorNames: ['主角', '道具'],
    actorRoles: ['person', 'prop'],
    actorHeights: [1.72, 0.6],
    actorDetails: ['high', 'low'],
    screenVideoId: screenId,
    direction: {
      lighting: { mood: 'studio_commercial', bgColor: '#101018', fogDensity: 0, ambientIntensity: 1, keyColor: '#ffffff', keyIntensity: 2, rimColor: '#66d8ff', rimIntensity: 8 },
      particles: 'none',
      camera: { fov: 40, keyframes: [{ t: 0, pos: [0, 1.6, 5], lookAt: [0, 1.2, 0] }] },
      actors: [{ index: 0, pos: [0, 0, 0], rotY: 0, action: 'idle' }],
    },
    quality: 'ultra',
    omitPartIds: [2, 5],
    ...overrides,
  };
}

async function setup(t: { after(fn: () => unknown): void }, name: string) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-rerender-null-' + name + '-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'model-sources'), { recursive: true });
  return root;
}

async function putRecipe(root: string, id: string, value: unknown) {
  await writeFile(join(root, 'model-sources', id + '.three.json'), typeof value === 'string' ? value : JSON.stringify(value));
}

test('本机重渲接受角色元数据 null 占位并在渲染前归一为 undefined', async (t) => {
  const root = await setup(t, 'normalize');
  const id = 'a'.repeat(64);
  // 模拟 JSON.stringify 稀疏数组：undefined 占位落盘为 null。
  const raw = JSON.stringify(recipe());
  const serialized = raw
    .replace('"actorRoles":["person","prop"]', '"actorRoles":["person",null]')
    .replace('"actorHeights":[1.72,0.6]', '"actorHeights":[null,0.48]')
    .replace('"actorDetails":["high","low"]', '"actorDetails":[null,"high"]');
  await putRecipe(root, id, serialized);
  const seen: Array<Record<string, unknown>> = [];
  const fake = (async (options: Record<string, unknown>) => {
    seen.push(options);
    return { id: newId, frames: options.frames, model: 'local', prompt: options.prompt };
  }) as never;
  const result = await rerenderModel(root, { source: id }, signal, undefined, fake);
  assert.deepEqual(result, { id: newId, frames: 30 });
  assert.equal(seen.length, 1);
  const options = seen[0]!;
  assert.deepEqual(options.actorRoles, ['person', undefined]);
  assert.deepEqual(options.actorHeights, [undefined, 0.48]);
  assert.deepEqual(options.actorDetails, [undefined, 'high']);
  assert.equal(options.actorRoles && (options.actorRoles as unknown[])[1] === undefined, true);
  assert.equal(options.actorHeights && (options.actorHeights as unknown[])[0] === undefined, true);
  assert.equal(options.actorDetails && (options.actorDetails as unknown[])[0] === undefined, true);
  assert.deepEqual(options.actorModelSrcs, [modelSrc, nodeSrc]);
  assert.equal(options.sceneModelSrc, modelSrc);
  assert.equal(options.screenVideoId, screenId);
  assert.equal(options.useAiDirector, false);
  // 原配方文件不被修改，仍是落盘时的 null 占位。
  assert.equal(await readFile(join(root, 'model-sources', id + '.three.json'), 'utf8'), serialized);
});

test('本机重渲仍严格拒绝非法角色元数据与必需字段 null', async (t) => {
  const root = await setup(t, 'reject');
  const invalid: Array<[string, Record<string, unknown>]> = [
    ['role', { actorRoles: ['person', null, 'robot'] }],
    ['role-type', { actorRoles: 'person' }],
    ['height-type', { actorHeights: [null, '0.48'] }],
    ['height-boolean', { actorHeights: [null, true] }],
    ['detail', { actorDetails: [null, '8k'] }],
    ['roles-null', { actorRoles: null }],
    ['heights-null', { actorHeights: null }],
    ['details-null', { actorDetails: null }],
    ['actor-src-null', { actorModelSrcs: [null] }],
    ['actor-src-partial-null', { actorModelSrcs: [modelSrc, null] }],
    ['scene-null', { sceneModelSrc: null }],
    ['screen-null', { screenVideoId: null }],
    ['names-null', { actorNames: ['主角', null] }],
    ['name-null', { actorNames: [null] }],
    ['omit-null', { omitPartIds: [null] }],
  ];
  let rendered = 0;
  const fake = (async () => {
    rendered += 1;
    return { id: newId, frames: 30, model: 'local', prompt: '' };
  }) as never;
  for (const [index, [label, overrides]] of invalid.entries()) {
    const id = (index + 1).toString(16).padStart(2, '0').repeat(32);
    await putRecipe(root, id, recipe(overrides));
    await assert.rejects(rerenderModel(root, { source: id }, signal, undefined, fake), (err: Error & { code?: string }) => {
      assert.equal(err.code, 'MODEL_UNAVAILABLE', label + ' 应被拒绝');
      assert.match(err.message, /配方/);
      return true;
    });
  }
  // JSON 中有限数字之外的 1e999 解析为 Infinity，仍须拒绝。
  const infId = 'cc'.repeat(32);
  await putRecipe(root, infId, JSON.stringify(recipe()).replace('"actorHeights":[1.72,0.6]', '"actorHeights":[null,1e999]'));
  await assert.rejects(rerenderModel(root, { source: infId }, signal, undefined, fake), { code: 'MODEL_UNAVAILABLE' });
  assert.equal(rendered, 0);
});

test('本机重渲接受缺省元数据数组整体省略或空值占位', async (t) => {
  const root = await setup(t, 'omitted');
  const id = 'b'.repeat(64);
  const partial: Record<string, unknown> = recipe();
  delete partial.actorRoles;
  delete partial.actorHeights;
  delete partial.actorDetails;
  await putRecipe(root, id, partial);
  const seen: Array<Record<string, unknown>> = [];
  const fake = (async (options: Record<string, unknown>) => {
    seen.push(options);
    return { id: newId, frames: options.frames, model: 'local', prompt: options.prompt };
  }) as never;
  const result = await rerenderModel(root, { source: id }, signal, undefined, fake);
  assert.deepEqual(result, { id: newId, frames: 30 });
  assert.equal(seen[0]?.actorRoles, undefined);
  assert.equal(seen[0]?.actorHeights, undefined);
  assert.equal(seen[0]?.actorDetails, undefined);

  const allNullId = 'c'.repeat(64);
  await putRecipe(root, allNullId, recipe({ actorRoles: [null, null], actorHeights: [null, null], actorDetails: [null, null] }));
  seen.length = 0;
  assert.deepEqual(await rerenderModel(root, { source: allNullId }, signal, undefined, fake), { id: newId, frames: 30 });
  assert.deepEqual(seen[0]?.actorRoles, [undefined, undefined]);
  assert.deepEqual(seen[0]?.actorHeights, [undefined, undefined]);
  assert.deepEqual(seen[0]?.actorDetails, [undefined, undefined]);
});
