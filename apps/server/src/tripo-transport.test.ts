import assert from 'node:assert/strict';
import processes, { type SpawnOptions } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runTripo } from './tripo-transport.js';

const key = 'tsk_offline_fixture';
const model = fileURLToPath(new URL('../../../engines/godot/cast/musicians.glb', import.meta.url));
const taskId = 'task_offline-1';

// 直接运行项目锁定的 CLI，只在测试子进程中预置离线 HTTP 应答。
async function fixture(t: TestContext, transport: 'cli' | 'mcp') {
  const base = join(tmpdir(), 'tripo', 'transport');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mock = join(root, 'offline.mjs');
  const calls = join(root, 'posts.jsonl');
  await writeFile(mock, `
import { appendFileSync, readFileSync, symlinkSync } from 'node:fs';
const mode = process.env.MODE;
const url = 'https://assets.invalid/model.glb?signature=private';
const ok = data => Response.json({ code: 0, data });
globalThis.fetch = async (input, init) => {
  if (input === url) {
    if (mode === 'large') return new Response('file', { headers: { 'content-length': 33 * 1024 * 1024 } });
    if (mode === 'link') symlinkSync(${JSON.stringify(model)}, 'output/other.glb');
    return new Response(mode === 'ok' ? readFileSync(${JSON.stringify(model)}) : 'corrupt');
  }
  const endpoint = new URL(input);
  if (endpoint.hostname !== (process.env.TRIPO_REGION === 'cn' ? 'openapi.tripo3d.com' : 'openapi.tripo3d.ai') ||
      init.headers?.Authorization !== 'Bearer ' + process.env.TRIPO_API_KEY) process.exit(91);
  if (mode === 'auth') return Response.json({ code: 1002, message: process.env.TRIPO_API_KEY + url }, { status: 401 });
  if (mode === 'unauthorized') return Response.json({ code: 1002, message: url });
  if (mode === 'noise') {
    process.stdout.write('{"jsonrpc":"2.0","method":"notifications/message"}\\n');
    process.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"balance":7777}}\\n');
  }
  if (mode === 'overflow') process.stdout.write('x'.repeat(1_048_577));
  if (mode === 'hang') await new Promise(resolve => setTimeout(resolve, 30000));
  switch (endpoint.pathname) {
    case '/v3/account/balance': return ok({ balance: 125, frozen: 2, link: url });
    case '/v3/generation/text-to-model':
      appendFileSync(${JSON.stringify(calls)}, JSON.stringify(JSON.parse(init.body).prompt) + '\\n');
      if (mode === 'limit') return Response.json({ code: 1007 }, { status: 429 });
      if (mode === 'error') return Response.json({ code: 1000, message: url }, { status: 500 });
      return ok({ task_id: mode === 'leak' ? process.env.TRIPO_API_KEY : '${taskId}' });
    case '/v3/tasks/${taskId}':
      return ok({ task_id: '${taskId}', status: 'success', progress: 100, credits_consumed: 30, output: { model: url } });
    default: process.exit(92);
  }
};
`);
  const spawn = processes.spawn;
  let mode = 'ok';
  t.mock.method(processes, 'spawn', (command: string, args: string[], opts: SpawnOptions) => {
    assert.equal(command, process.execPath);
    assert.equal(opts.shell, false);
    assert.ok(!args.join(' ').includes(key));
    const env: NodeJS.ProcessEnv = { ...opts.env, MODE: mode };
    assert.equal(opts.env?.TRIPO_API_KEY, key);
    assert.equal(opts.env?.HOME, opts.cwd);
    assert.equal(opts.env?.TRIPO_HOME, join(String(opts.cwd), '.tripo'));
    assert.equal(opts.env?.TRIPO_NO_UPDATE_CHECK, '1');
    assert.equal(opts.env?.TRIPO_ANALYTICS_ENABLED, '0');
    for (const name of ['TRIPO_API_BASE_URL', 'PATH', 'NODE_OPTIONS']) assert.equal(opts.env?.[name], undefined);
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) delete env[name];
    return spawn(command, ['--import', pathToFileURL(mock).href, ...args], { ...opts, env });
  });
  const connection = { apiKey: key, transport, region: transport === 'cli' ? 'cn' : 'ov' } as const;
  async function run(op: Parameters<typeof runTripo>[1], response = 'ok', signal = AbortSignal.timeout(10_000)) {
    mode = response;
    const work = await mkdtemp(join(root, 'work-'));
    return runTripo(connection, op, work, signal);
  }
  return { run, posts: async () => (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) };
}

for (const transport of ['cli', 'mcp'] as const) {
  test(`Tripo ${transport} 固定文本入口，剥离链接并原样取回自包含模型`, async t => {
    const { run, posts } = await fixture(t, transport);
    assert.deepEqual(await run({ kind: 'balance' }), { balance: 125, frozen: 2 });
    const prompt = '--version $(exit) ./model.glb 中文';
    assert.deepEqual(await run({ kind: 'create', prompt }), { taskId });
    assert.deepEqual(await posts(), [prompt]);
    assert.deepEqual(await run({ kind: 'task', taskId }), { status: 'success', progress: 100, credits: 30 });
    assert.deepEqual(await run({ kind: 'download', taskId }), await readFile(model));
  });

  test(`Tripo ${transport} 拒绝失效凭据、无效模型、越界输入和重复提交`, async t => {
    const { run, posts } = await fixture(t, transport);
    const create = { kind: 'create', prompt: '纸飞机' } as const;
    await assert.rejects(run({ kind: 'task', taskId: '@last' }), { code: 'TRIPO_INPUT' });
    await assert.rejects(run({ ...create, prompt: key }), { code: 'TRIPO_INPUT' });
    await assert.rejects(run({ ...create, prompt: 'x'.repeat(1025) }), { code: 'TRIPO_INPUT' });
    await assert.rejects(run({ kind: 'balance' }, 'auth'), { code: 'TRIPO_AUTH', message: 'TRIPO_AUTH' });
    await assert.rejects(run({ kind: 'balance' }, 'unauthorized'), { code: 'TRIPO_AUTH' });
    await assert.rejects(run(create, 'leak'), { code: 'TRIPO_PROTOCOL' });
    await assert.rejects(run(create, 'limit'), { code: 'TRIPO_RATE_LIMIT' });
    await assert.rejects(run(create, 'error'), { code: 'TRIPO_NETWORK' });
    assert.deepEqual(await posts(), [create.prompt, create.prompt, create.prompt]);
    for (const response of ['link', 'large']) {
      await assert.rejects(run({ kind: 'download', taskId }, response), { code: 'TRIPO_INVALID_GLB' });
    }
    await assert.rejects(run({ kind: 'balance' }, 'hang', AbortSignal.timeout(150)), { code: 'TRIPO_CANCELLED' });
  });
}

test('Tripo MCP 只认对应请求的响应，限制输出和等待时间', async t => {
  const { run } = await fixture(t, 'mcp');
  assert.deepEqual(await run({ kind: 'balance' }, 'noise'), { balance: 125, frozen: 2 });
  await assert.rejects(run({ kind: 'balance' }, 'overflow'), { code: 'TRIPO_PROTOCOL' });
  const timeout = AbortSignal.timeout(150);
  t.mock.method(AbortSignal, 'timeout', () => timeout);
  await assert.rejects(run({ kind: 'balance' }, 'hang', new AbortController().signal), { code: 'TRIPO_TIMEOUT' });
});
