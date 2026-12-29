import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { readModel } from './model-files.js';
import { createRoutes } from './routes.js';
import { ProjectStore, StoreError } from './store.js';
import type { runTripo } from './tripo-transport.js';

const secret = 'fixture-private-credential';
const cli = { region: 'ov', transport: 'cli' };
const mcp = { region: 'cn', transport: 'mcp' };
const balance = { balance: 73.5, frozen: 0 };
const taskId = 'task_123-abc';

async function fixture(t: TestContext, tripoTransport: typeof runTripo, customRoot = false) {
  const base = join(tmpdir(), 'tripo', 'service');
  await mkdir(base, { recursive: true });
  const home = await mkdtemp(join(base, 'home-'));
  const root = customRoot ? join(home, 'isolated') : join(home, '.vmaker', 'v5');
  const previous = process.env;
  // os.homedir() 读取原生环境，替换 process.env 对象无法改变它。
  const originalHome = previous.HOME;
  previous.HOME = home;
  process.env = { HOME: home, VMAKER_V5_HOME: root, TMPDIR: base };
  t.after(() => {
    process.env = previous;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    return rm(home, { recursive: true, force: true });
  });
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;
  const routes = createRoutes({ store: new ProjectStore(root), port, exportsDir: join(root, 'exports'), tripoTransport });
  server.on('upgrade', routes.handleUpgrade);
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
  t.after(() => { ws.terminate(); routes.dispose(); server.close(); });
  await once(ws, 'open');
  async function call(method: string, params: object = {}) {
    const id = randomUUID();
    ws.send(JSON.stringify({ id, method: 'tripo.' + method, params }));
    const [data] = await once(ws, 'message');
    const result = JSON.parse(data.toString());
    assert.equal(result.id, id);
    assert.ok(!data.toString().includes(secret));
    return result;
  }
  return { call, root, ws, home, bashrc: join(home, '.bashrc') };
}

test('Tripo 在本机动态读取导出值，进程变量优先，脚本和非回环代理无效', async t => {
  const accounts: [string, string | undefined][] = [];
  const { call, home, bashrc } = await fixture(t, async ({ apiKey, proxy }) => {
    accounts.push([apiKey, proxy]);
    return balance;
  });
  const missing = { configured: false, region: 'ov', source: 'none' };
  assert.deepEqual((await call('status')).result, missing);
  assert.match((await call('balance', cli)).error.message, /TRIPO_API_KEY/);
  const marker = join(home, 'executed');
  for (const value of ['$(touch ' + marker + ')', '$(echo key)', '"$TOKEN"', 'a;echo hi', 'a`id`']) {
    await writeFile(bashrc, 'export TRIPO_API_KEY=' + value, { mode: 0o600 });
    assert.deepEqual((await call('status')).result, missing);
  }
  await writeFile(bashrc, [
    'touch ' + marker,
    'export TRIPO_API_KEY=unused',
    "  export TRIPO_API_KEY='" + secret + "' # account",
    'export HTTPS_PROXY="http://127.0.0.1:8123"',
  ].join('\r\n'));
  assert.deepEqual((await call('status')).result, { configured: true, region: 'ov', source: 'bashrc' });
  assert.deepEqual((await call('balance', cli)).result, balance);
  assert.deepEqual(accounts.pop(), [secret, 'http://127.0.0.1:8123']);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  for (const proxy of ['https://proxy.test:8090', 'http://user@localhost:9000', 'http://localhost:99999', 'http://127.0.0.1:5500/a']) {
    await writeFile(bashrc, 'export TRIPO_API_KEY="updated"\nexport HTTPS_PROXY=' + proxy);
    await call('balance', cli);
    assert.deepEqual(accounts.pop(), ['updated', undefined]);
  }
  await writeFile(bashrc, 'export TRIPO_API_KEY=updated\nexport HTTPS_PROXY=http://[::1]:8900\nexport TRIPO_REGION="cn"');
  assert.deepEqual((await call('status')).result, { configured: true, region: 'cn', source: 'bashrc' });
  process.env.TRIPO_API_KEY = secret;
  assert.deepEqual((await call('status')).result, { configured: true, region: 'cn', source: 'environment' });
  process.env.TRIPO_REGION = 'ov';
  assert.equal((await call('status')).result.region, 'ov');
  await call('balance', mcp);
  assert.deepEqual(accounts.pop(), [secret, 'http://[::1]:8900']);
  process.env.HTTPS_PROXY = 'http://localhost:8901';
  await call('balance', mcp);
  assert.deepEqual(accounts.pop(), [secret, undefined]);
});

test('Tripo 拒绝软链接、可被其他用户修改或过大的 .bashrc', async t => {
  const { home, bashrc, call } = await fixture(t, async () => balance);
  const source = join(home, 'other');
  await writeFile(source, 'export TRIPO_API_KEY=' + secret);
  await symlink(source, bashrc);
  assert.equal((await call('status')).result.configured, false);
  await rm(bashrc);
  await writeFile(bashrc, 'export TRIPO_API_KEY=' + secret);
  await chmod(bashrc, 0o666);
  assert.equal((await call('status')).result.configured, false);
  await chmod(bashrc, 0o600);
  assert.equal((await call('status')).result.configured, true);
  await writeFile(bashrc, '#'.repeat(1024 * 1024) + '\nexport TRIPO_API_KEY=' + secret);
  assert.equal((await call('status')).result.configured, false);
});

test('Tripo 隔离实例只用进程变量，不读取宿主 .bashrc', async t => {
  const { bashrc, call } = await fixture(t, async () => balance, true);
  await writeFile(bashrc, 'export TRIPO_API_KEY=' + secret, { mode: 0o600 });
  assert.equal((await call('status')).result.configured, false);
  assert.equal((await call('balance', cli)).error.code, 'TRIPO_UNCONFIGURED');
  process.env.TRIPO_API_KEY = secret;
  assert.deepEqual((await call('balance', cli)).result, balance);
});

test('Tripo 五个 RPC 拒绝客户端凭据、下载地址和不合法的站点、描述或任务编号', async t => {
  let calls = 0;
  const { call } = await fixture(t, async () => { calls++; });
  process.env.TRIPO_API_KEY = secret;
  const invalid: [string, object][] = [
    ['status', { apiKey: secret }], ['balance', { ...cli, apiKey: secret }],
    ['balance', { ...mcp, region: 'us' }], ['balance', { ...mcp, transport: 'shell' }],
    ['create', { ...mcp, prompt: '  ' }], ['create', { ...mcp, prompt: 'a\0b' }],
    ['create', { ...cli, prompt: 'a'.repeat(1025) }], ['create', { ...cli, prompt: '\ud800' }],
    ['task', { ...cli, taskId: '../x' }], ['task', { ...mcp, taskId: '--help' }],
    ['download', { ...cli, taskId, url: 'https://example.invalid/' }], ['download', { taskId }],
  ];
  for (const [method, params] of invalid) assert.equal((await call(method, params)).error.code, 'BAD_REQUEST');
  assert.equal(calls, 0);
});

test('Tripo 保留所选通道与站点，只返回白名单字段，下载后校验并读回原 GLB', async t => {
  const bytes = await readFile(new URL('../../../engines/godot/cast/musicians.glb', import.meta.url));
  const workspaces = new Set<string>();
  const seen: unknown[] = [];
  const { call, root } = await fixture(t, async ({ region, transport }, operation, work) => {
    workspaces.add(work);
    seen.push([region, transport, operation]);
    await writeFile(join(work, 'temporary'), 'fixture');
    if (operation.kind === 'create') return { taskId, key: secret };
    if (operation.kind === 'task') return { status: 'success', progress: 100, credits: 3, url: secret };
    if (operation.kind === 'balance') return { ...balance, user: secret };
    return bytes;
  });
  process.env.TRIPO_API_KEY = secret;
  assert.deepEqual((await call('balance', cli)).result, balance);
  assert.deepEqual((await call('create', { ...mcp, prompt: '  乐手 🎵  ' })).result, { taskId });
  assert.deepEqual((await call('task', { ...mcp, taskId })).result, { status: 'success', progress: 100, credits: 3 });
  const { src } = (await call('download', { ...cli, taskId })).result;
  assert.deepEqual(await readModel(root, src), bytes);
  assert.deepEqual(seen, [
    ['ov', 'cli', { kind: 'balance' }], ['cn', 'mcp', { kind: 'create', prompt: '乐手 🎵' }],
    ['cn', 'mcp', { kind: 'task', taskId }], ['ov', 'cli', { kind: 'download', taskId }],
  ]);
  assert.equal(workspaces.size, 4);
  assert.deepEqual(await readdir(join(root, 'media')), []);
  assert.deepEqual(await readdir(join(root, 'models')), [src + '.glb']);
});

test('Tripo 拦截异常原文、原始凭据和无效模型，创建失败不重试', async t => {
  const logs = t.mock.method(console, 'error', () => {});
  let response: unknown;
  let calls = 0;
  const { call, root } = await fixture(t, async () => {
    calls++;
    if (response instanceof Error) throw response;
    return response;
  });
  process.env.TRIPO_API_KEY = secret;
  for (const code of ['TRIPO_AUTH', 'TRIPO_TIMEOUT', secret]) {
    response = new StoreError(code, secret);
    const { error } = await call('create', { ...cli, prompt: '手风琴' });
    assert.equal(error.code, code === secret ? 'TRIPO_FAILED' : code);
    if (code === 'TRIPO_TIMEOUT') assert.match(error.message, /避免重复扣费/);
  }
  assert.equal(calls, 3);
  response = { taskId: secret };
  assert.equal((await call('create', { ...mcp, prompt: '手风琴' })).error.code, 'TRIPO_PROTOCOL');
  response = { status: secret, progress: 42 };
  assert.equal((await call('task', { ...mcp, taskId })).error.code, 'TRIPO_PROTOCOL');
  response = { status: 'running', progress: 101 };
  assert.equal((await call('task', { ...cli, taskId })).error.code, 'TRIPO_PROTOCOL');
  response = { balance: Infinity, frozen: 0 };
  assert.equal((await call('balance', cli)).error.code, 'TRIPO_PROTOCOL');
  const bytes = await readFile(new URL('../../../engines/godot/cast/musicians.glb', import.meta.url));
  bytes.write(secret, bytes.length - secret.length);
  for (response of [Buffer.from('glTF'), bytes, { url: secret }]) {
    assert.equal((await call('download', { ...mcp, taskId })).error.code, 'TRIPO_INVALID_GLB');
  }
  await assert.rejects(readdir(join(root, 'models')), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(root, 'media')), []);
  assert.equal(logs.mock.callCount(), 0);
});

test('Tripo 占用同一连接的 AI 请求名额，断开 WebSocket 后中止下载', { timeout: 5000 }, async t => {
  let started!: (signal: AbortSignal) => void;
  const active = new Promise<AbortSignal>(resolve => { started = resolve; });
  const { call, ws } = await fixture(t, async (_, _operation, _work, signal) => {
    started(signal);
    await once(signal, 'abort');
    throw new Error('cancelled');
  });
  process.env.TRIPO_API_KEY = secret;
  ws.send(JSON.stringify({ id: 'download', method: 'tripo.download', params: { ...mcp, taskId } }));
  const signal = await active;
  assert.equal((await call('balance', cli)).error.code, 'BUSY');
  const stopped = once(signal, 'abort');
  ws.terminate();
  await stopped;
  assert.equal(signal.aborted, true);
});
