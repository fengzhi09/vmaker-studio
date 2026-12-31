import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const LINK = '</llms.txt>; rel="describedby"; type="text/plain"; title="VMaker MCP (stdio)"';
const DOC_SOURCE = fileURLToPath(new URL('../../../doc/llms.txt', import.meta.url));
const DIST_INDEX = fileURLToPath(new URL('../../web/dist/index.html', import.meta.url));

type Reply = { status: number; headers: IncomingHttpHeaders; text: string };

async function freePort(): Promise<number> {
  const server = createNetServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function startServer(t: test.TestContext) {
  const port = await freePort();
  const home = await mkdtemp(path.join(tmpdir(), 'vmaker-mcp-discovery-'));
  const origin = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(import.meta.dirname, 'index.ts')], {
    env: {
      HOME: home,
      TMPDIR: tmpdir(),
      PATH: process.env.PATH,
      VMAKER_V5_HOME: home,
      VMAKER_V5_PORT: String(port),
      VMAKER_V5_HOST: '127.0.0.1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 60_000,
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    await closed;
    clearTimeout(force);
    await rm(home, { recursive: true, force: true });
  });
  let output = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (output.includes(origin) && output.includes('VMaker MCP')) resolve();
    });
    child.once('close', () => reject(new Error('临时服务提前退出：' + output)));
  });
  return { origin, port, output: () => output };
}

async function request(
  origin: string,
  pathName: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const url = new URL(origin);
  return await new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: url.hostname,
      port: Number(url.port),
      path: pathName,
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('启动日志、Link 响应头与 /llms.txt 发现 MCP，保留原健康响应', async (t) => {
  const server = await startServer(t);
  const { origin, port } = server;
  const manualUrl = 'http://127.0.0.1:' + port + '/llms.txt';
  const logs = server.output();
  assert.ok(logs.includes('VMaker MCP'), logs);
  assert.ok(logs.includes('stdio'), logs);
  assert.ok(logs.includes(manualUrl), logs);
  assert.ok(logs.includes('设置 → MCP'), logs);

  const healthGet = await request(origin, '/health');
  assert.equal(healthGet.status, 200);
  assert.equal(healthGet.text, '{"ok":true}\n');
  assert.equal(healthGet.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(healthGet.headers['cache-control'], 'no-store');
  assert.equal(healthGet.headers.link, LINK);

  const healthHead = await request(origin, '/health', { method: 'HEAD' });
  assert.equal(healthHead.status, 200);
  assert.equal(healthHead.text, '');
  assert.equal(healthHead.headers.link, LINK);

  for (const pathName of ['/', '/index.html']) {
    for (const method of ['GET', 'HEAD']) {
      const reply = await request(origin, pathName, { method });
      assert.equal(reply.headers.link, LINK, method + ' ' + pathName);
      assert.ok(reply.status === 200 || (reply.status === 404 && !existsSync(DIST_INDEX)), String(reply.status));
    }
  }

  const source = await readFile(DOC_SOURCE);
  for (const pathName of ['/llms.txt', '/llms.txt?v=1']) {
    const doc = await request(origin, pathName);
    assert.equal(doc.status, 200);
    assert.equal(doc.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(doc.headers['content-length'], String(source.length));
    assert.equal(doc.text, source.toString('utf8'));
  }
  const docHead = await request(origin, '/llms.txt', { method: 'HEAD' });
  assert.equal(docHead.status, 200);
  assert.equal(docHead.headers['content-length'], String(source.length));
  assert.equal(docHead.headers.link, undefined);
  assert.equal(docHead.text, '');

  const post = await request(origin, '/llms.txt', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
  const del = await request(origin, '/llms.txt', { method: 'DELETE' });
  assert.equal(del.status, 405);

  const badHost = await request(origin, '/llms.txt', { headers: { Host: 'evil.example' } });
  assert.equal(badHost.status, 403);
  const badOrigin = await request(origin, '/llms.txt', { headers: { Origin: 'http://evil.example' } });
  assert.equal(badOrigin.status, 403);
  const wrongPortOrigin = await request(origin, '/llms.txt', { headers: { Origin: 'http://127.0.0.1:' + (port + 1) } });
  assert.equal(wrongPortOrigin.status, 403);

  for (const pathName of ['/doc/README.md', '/doc/llms.txt', '/doc/', '/llms.txt/', '/..%2fdoc/README.md', '/llms.txt/..%2fdoc/README.md']) {
    const reply = await request(origin, pathName);
    assert.notEqual(reply.status, 200, pathName);
    assert.ok(!reply.text.includes('# VMaker'), pathName);
  }
});
