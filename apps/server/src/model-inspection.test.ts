import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { inspectModel, parseGeometryReport } from './model-inspection.js';
import { saveModel } from './model-files.js';
import { createRoutes } from './routes.js';
import { ProjectStore, StoreError } from './store.js';

const source = new URL('../../../engines/godot/cast/musicians.glb', import.meta.url);
const signal = new AbortController().signal;

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-inspect-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = await readFile(source);
  const { src } = await saveModel(root, bytes, signal);
  return { root, src };
}

test('几何报告拒绝缺少测量、错误帧号、非有限数与多余字段', () => {
  const supported = {
    supported: true,
    samples: 360,
    hz: 120,
    sole: { minCm: -1.25, frame: 12, flightCm: 0 },
    ankle: { rangeCm: 4.5, frame: 30 },
    contact: { count: 2, frame: 8 },
    opposition: -0.35,
  };
  assert.deepEqual(parseGeometryReport(JSON.stringify(supported)), supported);

  const zeroContact = { supported: true, samples: 120, hz: 120, contact: { count: 0 } };
  assert.deepEqual(parseGeometryReport(JSON.stringify(zeroContact)), zeroContact);

  const legacyContact = { supported: true, samples: 120, hz: 120, contact: { count: 2, frame: 8 } };
  assert.deepEqual(parseGeometryReport(JSON.stringify(legacyContact)), legacyContact, '旧报告缺少 contactTarget 仍可读取');
  const skirtContact = {
    supported: true, samples: 120, hz: 120, contactTarget: 'skirt', contact: { count: 100, frame: 3 },
  };
  assert.deepEqual(parseGeometryReport(JSON.stringify(skirtContact)), skirtContact);
  const skirtZero = {
    supported: true, samples: 120, hz: 120, contactTarget: 'skirt', contact: { count: 0 },
  };
  assert.deepEqual(parseGeometryReport(JSON.stringify(skirtZero)), skirtZero);

  const unsupported = { supported: false, reason: '该动作暂不支持本机几何抽查，请以画面检查为准。' };
  assert.deepEqual(parseGeometryReport(JSON.stringify(unsupported)), unsupported);

  const invalid: string[] = [
    'not json',
    JSON.stringify({ supported: true, samples: 360, hz: 120 }),
    JSON.stringify({ supported: true, samples: 0, hz: 120, opposition: 0 }),
    JSON.stringify({ supported: true, samples: 360, hz: 60, opposition: 0 }),
    JSON.stringify({ supported: true, samples: 360, hz: 120, contact: { count: 0, frame: 1 } }),
    JSON.stringify({ supported: true, samples: 360, hz: 120, contact: { count: 2 } }),
    JSON.stringify({ supported: true, samples: 360, hz: 120, contactTarget: 'skirt' }),
    JSON.stringify({ supported: true, samples: 360, hz: 120, contactTarget: 'dress', contact: { count: 0 } }),
    JSON.stringify({ supported: true, samples: 360, hz: 120, contactTarget: 'skirt', contact: { count: 0 }, extra: true }),
    JSON.stringify({ supported: true, samples: 360, hz: 120, contact: { count: 2, frame: 0 } }),
    JSON.stringify({ supported: true, samples: 360, hz: 120, sole: { minCm: 0, frame: 1.5, flightCm: 0 } }),
    JSON.stringify({ supported: true, samples: 360, hz: 120, sole: { minCm: 0, frame: 1, flightCm: -1 } }),
    JSON.stringify({ supported: true, samples: 360, hz: 120, ankle: { rangeCm: -0.1, frame: 1 } }),
    JSON.stringify({ supported: true, samples: 360, hz: 120, opposition: 1.1 }),
    '{"supported":true,"samples":360,"hz":120,"opposition":1e999}',
    JSON.stringify({ supported: true, samples: 360, hz: 120, opposition: 0, extra: true }),
    JSON.stringify({ supported: false, reason: '   ' }),
    JSON.stringify({ supported: false, reason: '原因', extra: true }),
  ];
  for (const raw of invalid) {
    assert.throws(
      () => parseGeometryReport(raw),
      (err: unknown) => err instanceof StoreError && err.code === 'INSPECTION_FAILED',
    );
  }
});

test('非法模型编号、动作编号与已取消信号在读取模型前拒绝', async t => {
  const { root, src } = await fixture(t);
  const invalid: unknown[] = [
    undefined,
    null,
    {},
    { src, key: '' },
    { src, key: ' walk' },
    { src, key: 'a'.repeat(101) },
    { src, key: 'walk\n' },
    { src, key: '--walk' },
    { src, key: 'walk/../run' },
    { src: src.toUpperCase(), key: 'walk' },
    { src: src.slice(1), key: 'walk' },
    { src, key: 'walk', extra: true },
  ];
  for (const params of invalid) {
    await assert.rejects(
      inspectModel(params, root, signal),
      (err: unknown) => err instanceof StoreError && err.code === 'BAD_REQUEST',
    );
  }
  await assert.rejects(inspectModel({ src, key: 'walk' }, root, AbortSignal.abort()), /操作已取消/);
});

test('不适用动作返回不支持报告，缺失模型返回可读错误', async t => {
  const { root, src } = await fixture(t);
  for (const key of ['run', 'ride', 'plan', 'studio:plan', 'studio:outfit']) {
    const report = await inspectModel({ src, key }, root, signal);
    assert.equal(report.supported, false);
    if (!report.supported) assert.match(report.reason, /画面|暂不支持/);
  }
  const missing = await inspectModel({ src: '0'.repeat(64), key: 'crouch' }, root, signal)
    .then(() => null, (err: unknown) => err);
  assert.ok(missing instanceof StoreError);
  assert.equal(missing.code, 'MODEL_UNAVAILABLE');
});

test('路由 model.inspect.one 不依赖模型配置并校验坏参数', async t => {
  const { root, src } = await fixture(t);
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const routes = createRoutes({ store: new ProjectStore(root), port, exportsDir: join(root, 'exports') });
  server.on('upgrade', routes.handleUpgrade);
  t.after(() => {
    routes.dispose();
    server.close();
  });
  async function rpc(method: string, params: object) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
    await once(ws, 'open');
    const id = randomUUID();
    ws.send(JSON.stringify({ id, method, params }));
    const [message] = await once(ws, 'message');
    ws.close();
    return JSON.parse(message.toString()) as {
      ok: boolean;
      result?: { supported: boolean; reason?: string };
      error?: { code: string; message: string };
    };
  }

  const bad = await rpc('model.inspect.one', { src, key: 'bad key' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error?.code, 'BAD_REQUEST');

  const unsupported = await rpc('model.inspect.one', { src, key: 'run' });
  assert.equal(unsupported.ok, true);
  assert.equal(unsupported.result?.supported, false);
  assert.match(unsupported.result?.reason ?? '', /画面/);

  const missing = await rpc('model.inspect.one', { src: '0'.repeat(64), key: 'walk' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error?.code, 'MODEL_UNAVAILABLE');
});
