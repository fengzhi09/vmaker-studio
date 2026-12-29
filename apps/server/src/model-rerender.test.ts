import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rerenderModel } from './model-replace.js';

const signal = new AbortController().signal;
const hex = (c: string) => c.repeat(64);
const hashA = 'a'.repeat(64);
const hashB = 'b'.repeat(64);
const hashC = 'c'.repeat(64);
const modelSrc = 'd'.repeat(64);
const screenId = 'e'.repeat(64);
const nodeSrc = 'f'.repeat(64);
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
  const root = await mkdtemp(join(tmpdir(), 'vmaker-rerender-' + name + '-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'model-sources'), { recursive: true });
  return root;
}

async function putRecipe(root: string, id: string, value: unknown) {
  await writeFile(join(root, 'model-sources', id + '.three.json'), typeof value === 'string' ? value : JSON.stringify(value));
}

test('本机重渲拒绝无效请求与缺失、空、旧版配方，并给出可理解错误', async (t) => {
  const root = await setup(t, 'errors');
  await putRecipe(root, hashA, '');
  await putRecipe(root, hashB, { engine: 'blender', frames: 30 });
  await putRecipe(root, hashC, { engine: 'threejs', frames: 30 });
  await assert.rejects(rerenderModel(root, {}, signal), { code: 'BAD_REQUEST' });
  await assert.rejects(rerenderModel(root, { source: '../outside' }, signal), { code: 'BAD_REQUEST' });
  await assert.rejects(rerenderModel(root, { source: 'a'.repeat(63) }, signal), { code: 'BAD_REQUEST' });
  await assert.rejects(rerenderModel(root, { source: '3'.repeat(64) }, signal), (err: Error & { code?: string }) => {
    assert.equal(err.code, 'MODEL_UNAVAILABLE');
    assert.match(err.message, /Three\.js 配方/);
    assert.match(err.message, /原片与候选均未改动/);
    return true;
  });
  for (const source of [hashA, hashB, hashC]) {
    await assert.rejects(rerenderModel(root, { source }, signal), (err: Error & { code?: string }) => {
      assert.equal(err.code, 'MODEL_UNAVAILABLE');
      assert.match(err.message, /配方/);
      return true;
    });
  }
  await assert.rejects(rerenderModel(root, { source: hashB }, AbortSignal.abort()), { name: 'AbortError' });
});

test('本机重渲完整透传配方字段，明确关闭 AI 导演并允许同 ID 返回', async (t) => {
  const root = await setup(t, 'forward');
  await putRecipe(root, hashA, recipe());
  const seen: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  let returnedId = newId;
  const fake = (async (options: Record<string, unknown>) => {
    seen.push(options);
    (options.onFrame as ((done: number, total: number) => void) | undefined)?.(4, 30);
    return { id: returnedId, frames: options.frames, model: 'local', prompt: options.prompt };
  }) as never;
  const result = await rerenderModel(root, { source: hashA }, signal, (progress) => events.push({ ...progress }), fake);
  assert.deepEqual(result, { id: newId, frames: 30 });
  assert.equal(seen.length, 1);
  const options = seen[0]!;
  const stored = recipe();
  assert.equal(options.root, root);
  for (const key of ['frames', 'title', 'caption', 'prompt', 'sceneName', 'camera', 'sceneModelSrc', 'actorModelSrcs', 'actorNames', 'actorRoles', 'actorHeights', 'actorDetails', 'screenVideoId', 'direction', 'quality', 'omitPartIds']) {
    assert.deepEqual(options[key], stored[key as keyof typeof stored], '配方字段 ' + key + ' 应原样保留');
  }
  assert.equal(options.useAiDirector, false);
  assert.equal(options.signal, signal);
  assert.equal(typeof options.onFrame, 'function');
  assert.equal(events[0]?.phase, 'preparing');
  assert.deepEqual(events.find((event) => event.done === 0), { phase: 'rendering', pass: 'image', done: 0, total: 30 });
  assert.deepEqual(events.at(-1), { phase: 'rendering', pass: 'image', done: 4, total: 30 });

  returnedId = hashA;
  const same = await rerenderModel(root, { source: hashA }, signal, undefined, fake);
  assert.deepEqual(same, { id: hashA, frames: 30 });
  assert.deepEqual(JSON.parse(await readFile(join(root, 'model-sources', hashA + '.three.json'), 'utf8')), recipe());
});

test('本机重渲校验返回帧数，最多同时 2 路，释放后可继续重渲', async (t) => {
  const root = await setup(t, 'pool');
  const ids = ['4'.repeat(64), '5'.repeat(64), '6'.repeat(64)] as const;
  for (const id of ids) await putRecipe(root, id, recipe({ prompt: id }));
  const releases = new Map<string, (value: unknown) => void>();
  let counter = 0;
  let mismatch = false;
  const fake = ((options: Record<string, unknown>) => new Promise((resolve) => {
    const prompt = String(options.prompt);
    releases.set(prompt, (value) => resolve(value));
    counter += 1;
    const id = '0'.repeat(62) + String(counter).padStart(2, '0');
    // 提前注册同一回调的返回值由释放处决定
    void id;
  })) as never;
  const waitFor = async (check: () => boolean) => {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > 3000) throw new Error('等待并发重渲启动超时');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const finish = (prompt: string, id: string, frames = 30) => {
    const release = releases.get(prompt);
    assert.ok(release, '应已启动 ' + prompt);
    release({ id, frames, model: 'local', prompt });
  };
  const first = rerenderModel(root, { source: ids[0] }, signal, undefined, fake);
  const second = rerenderModel(root, { source: ids[1] }, signal, undefined, fake);
  await waitFor(() => releases.size === 2);
  await assert.rejects(rerenderModel(root, { source: ids[2] }, signal, undefined, fake), { code: 'BUSY' });
  await assert.rejects(rerenderModel(root, { source: ids[0] }, signal, undefined, fake), { code: 'BUSY' });
  finish(ids[0], '7'.repeat(64));
  finish(ids[1], '8'.repeat(64));
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((item) => item.id).sort(), ['7'.repeat(64), '8'.repeat(64)]);
  assert.equal(counter, 2);

  const third = rerenderModel(root, { source: ids[2] }, signal, undefined, fake);
  await waitFor(() => releases.has(ids[2]));
  mismatch = true;
  finish(ids[2], '9'.repeat(64), 31);
  await assert.rejects(third, (err: Error & { code?: string }) => {
    assert.equal(err.code, 'MODEL_FAILED');
    assert.match(err.message, /时长/);
    return true;
  });
  assert.equal(mismatch, true);
  const fourth = rerenderModel(root, { source: ids[2] }, signal, undefined, fake);
  releases.delete(ids[2]);
  await waitFor(() => releases.has(ids[2]));
  finish(ids[2], '9'.repeat(64));
  assert.deepEqual(await fourth, { id: '9'.repeat(64), frames: 30 });
});
