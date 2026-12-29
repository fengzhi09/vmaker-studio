import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { saveModel } from './model-files.js';
import { liveImage } from './model-live.js';
import { liveJob } from './model-replace.js';

const signal = new AbortController().signal;
const source = '1'.repeat(64);

test('实时镜头仅从注册表和模型读取编辑状态，允许改色与删除共存，无需旧视频和索引', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-live-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = await saveModel(root, await readFile(new URL('../../../engines/godot/cast/musicians.glb', import.meta.url)), signal);
  const asset = { id: randomUUID(), name: '舞台', spec: { base, parts: [] } };
  const meta = {
    asset, width: 320, height: 180, columns: 10, frames: 2,
    parts: [{ id: 1, label: '舞台' }, { id: 2, parent: 1, label: '音箱' }],
    source: {
      engine: 'beach', first: 899, overlay: '2'.repeat(64), root: '落日海滩', groups: {},
      special: { 舞台: 1, 音箱: 2, 灯: 3 }, omit: [3],
    },
  };
  const picks = join(root, 'model-picks');
  await mkdir(picks);
  const file = join(picks, source + '.json');
  await writeFile(file, JSON.stringify(meta));
  const edited = { ...asset, spec: { base: { ...base, tint: '#33cc33' }, parts: [] } };
  const live = { asset: edited, omit: [1] };
  const job = await liveJob(root, source, live);
  assert.deepEqual(job.source.omit, [1, 2, 3]);
  assert.equal(job.partStart, 4);
  assert.equal(job.spec.base?.tint, '#33cc33');
  assert.deepEqual((await liveJob(root, source, { asset })).source.omit, [3]);

  await assert.rejects(liveJob(root, source, { asset, omit: [4] }), { code: 'BAD_REQUEST' });
  const wrong = { ...asset, spec: { base: { src: '0'.repeat(64) }, parts: [] } };
  await assert.rejects(liveJob(root, source, { asset: wrong }), { code: 'WRONG_MODEL' });
  const request = { source, live, frame: 0, pass: 'color' };
  for (const change of [{ frame: 2 }, { frame: -1 }, { source: '../scene' }, { pass: 'script' }, { path: 'stage.gd' }]) {
    await assert.rejects(liveImage(root, { ...request, ...change }, signal), { code: 'BAD_REQUEST' });
  }
  await assert.rejects(liveImage(root, request, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual((await readdir(root)).sort(), ['model-picks', 'models']);
  assert.deepEqual(await readdir(picks), [source + '.json']);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), meta);
  await writeFile(file, JSON.stringify({ ...meta, source: { ...meta.source, first: 900 } }));
  await assert.rejects(liveJob(root, source, live), { code: 'SOURCE_UNAVAILABLE' });
  await writeFile(file, JSON.stringify({ ...meta, source: { ...meta.source, engine: undefined, scene: source } }));
  await assert.rejects(liveJob(root, source, live), { code: 'BAD_REQUEST' });
});
