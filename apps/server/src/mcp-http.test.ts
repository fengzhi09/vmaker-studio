import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import test from 'node:test';
import type { DirectorKind } from './director.js';
import { createMcpAccess } from './mcp-access.js';
import { serveMcpHttp } from './mcp-http.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

type Reply = {
  status: number;
  headers: IncomingHttpHeaders;
  body: any;
  text: string;
};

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
  const home = await mkdtemp(join(tmpdir(), 'vmaker-mcp-http-'));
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
    await closed;
    await rm(home, { recursive: true, force: true });
  });
  const [message] = await Promise.race([
    once(child.stdout, 'data'),
    closed.then(() => {
      throw new Error('临时服务提前退出');
    }),
  ]);
  assert.ok(String(message).includes(origin), '临时服务启动失败');
  return { home, origin };
}

async function call(
  origin: string,
  pathName: string,
  options: { method?: string; headers?: Record<string, string | number>; body?: Buffer | string } = {},
): Promise<Reply> {
  const url = new URL(origin);
  const headers: Record<string, string | number> = { ...(options.headers ?? {}) };
  if (options.body !== undefined) headers['Content-Length'] = Buffer.byteLength(options.body);
  return await new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: url.hostname,
      port: Number(url.port),
      path: pathName,
      method: options.method ?? 'POST',
      headers,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {
          // Keep text for non-JSON replies.
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text });
      });
    });
    req.on('error', reject);
    if (options.body !== undefined) req.end(options.body);
    else req.end();
  });
}

test('authenticated MCP HTTP exposes only four POST paths, reuses importMedia, and rechecks the token every time', async (t) => {
  const { home, origin } = await startServer(t);
  const access = createMcpAccess(home);
  const first = await access.generate({ revision: 0 });
  const token = first.token;
  const auth = { Authorization: 'Bearer ' + token };
  const generic = { error: '未授权' };
  const glb = await readFile(path.join(import.meta.dirname, '../../../engines/godot/cast/musicians.glb'));

  const missing = await call(origin, '/mcp/media/import', {
    headers: { 'Content-Type': 'application/octet-stream' }, body: TINY_PNG,
  });
  const wrong = await call(origin, '/mcp/media/import', {
    headers: { Authorization: 'Bearer ' + 'sk-vmk-' + 'f'.repeat(16), 'Content-Type': 'application/octet-stream' }, body: TINY_PNG,
  });
  const localOriginNoToken = await call(origin, '/mcp/media/import', {
    headers: { Origin: origin, Authorization: 'Bearer bad', 'Content-Type': 'application/octet-stream' }, body: TINY_PNG,
  });
  for (const reply of [missing, wrong, localOriginNoToken]) {
    assert.equal(reply.status, 401);
    assert.deepEqual(reply.body, generic);
    assert.equal(reply.text.includes(token), false);
  }
  await assert.rejects(readdir(join(home, 'media')), 'failed auth must not fall back to public import');

  const badHost = await call(origin, '/mcp/media/import', {
    headers: { ...auth, Host: 'evil.example', 'Content-Type': 'application/octet-stream' }, body: TINY_PNG,
  });
  const badOrigin = await call(origin, '/mcp/media/import', {
    headers: { ...auth, Origin: 'http://evil.example', 'Content-Type': 'application/octet-stream' }, body: TINY_PNG,
  });
  assert.equal(badHost.status, 403);
  assert.equal(badOrigin.status, 403);

  const suggest = await call(origin, '/mcp/models/director/suggest', {
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId: '00000000-0000-4000-8000-000000000000', prompt: 'x', animations: [] }),
  });
  const query = await call(origin, '/mcp/media/import?x=1', { headers: auth });
  assert.equal(suggest.status, 404, 'director suggest must never be reachable');
  assert.equal(query.status, 404, 'only exact four paths are allowed');
  const get = await call(origin, '/mcp/models/director/clip', { method: 'GET', headers: auth });
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, 'POST');

  const audioWrong = await call(origin, '/mcp/media/import', {
    headers: { ...auth, 'Content-Type': 'application/octet-stream', 'x-vmaker-kind': 'audio' }, body: TINY_PNG,
  });
  assert.equal(audioWrong.status, 415, 'x-vmaker-kind is preserved for importMedia');

  const imported = await call(origin, '/mcp/media/import', {
    headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body: TINY_PNG,
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  const imageId = imported.body?.image?.id;
  assert.match(imageId, /^[0-9a-f]{64}$/);
  assert.ok((await readFile(join(home, 'media', imageId + '.jpg'))).length > 0);

  const model = await call(origin, '/mcp/models/import', {
    headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body: glb,
  });
  assert.equal(model.status, 200, JSON.stringify(model.body));
  const src = model.body?.src;
  assert.match(src, /^[0-9a-f]{64}$/);
  assert.ok((await readFile(join(home, 'models', src + '.glb'))).equals(glb));

  const second = await access.generate({ revision: first.revision });
  const rotatedOld = await call(origin, '/mcp/models/director/clip', { method: 'GET', headers: auth });
  assert.equal(rotatedOld.status, 401);
  assert.deepEqual(rotatedOld.body, generic);
  const rotatedNew = await call(origin, '/mcp/models/director/clip', {
    method: 'GET', headers: { Authorization: 'Bearer ' + second.token },
  });
  assert.equal(rotatedNew.status, 405);
  const revoked = await access.revoke({ revision: second.revision });
  assert.equal(revoked.configured, false);
  const afterRevoke = await call(origin, '/mcp/models/director/clip', {
    method: 'GET', headers: { Authorization: 'Bearer ' + second.token },
  });
  assert.equal(afterRevoke.status, 401);
  assert.deepEqual(afterRevoke.body, generic);
});

test('serveMcpHttp forwards director still/clip to existing paths with verified same-origin view and blocks everything else', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-mcp-http-direct-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const access = createMcpAccess(root);
  const generated = await access.generate({ revision: 0 });
  let verifyCalls = 0;
  const verify = async (token: unknown) => {
    verifyCalls++;
    if (token === 'boom-token') throw new Error('verify failed');
    return access.verify(token);
  };
  type Call = {
    url: string | undefined;
    headers: IncomingHttpHeaders;
    root: string;
    kind: DirectorKind;
    allowed: boolean;
    method: string | undefined;
    body: string;
  };
  const calls: Call[] = [];
  const director = {
    async serve(req: IncomingMessage, res: ServerResponse, targetRoot: string, kind: DirectorKind, allowed: boolean) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({ url: req.url, headers: req.headers, root: targetRoot, kind, allowed, method: req.method, body });
      if (req.headers.origin !== 'http://' + req.headers.host) {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: 'origin mismatch' }));
        return;
      }
      if (req.headers['sec-fetch-site'] !== 'same-origin') {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: 'site mismatch' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ kind, url: req.url, body: JSON.parse(body) }));
    },
  };
  let port = 0;
  const server = createServer((req, res) => {
    void serveMcpHttp(req, res, { port, root, access: { verify }, director }).catch(() => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'handler failed' }));
      } else res.destroy();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = (server.address() as AddressInfo).port;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = 'http://127.0.0.1:' + port;
  const auth = { Authorization: 'Bearer ' + generated.token };
  const shot = { move: 'push', light: 'studio', seconds: 3 };

  const stillReply = await call(origin, '/mcp/models/director/still', {
    headers: { ...auth, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ src: 'a'.repeat(64), shot, at: 0.5 }),
  });
  assert.equal(stillReply.status, 200, JSON.stringify(stillReply.body));
  assert.equal(stillReply.body.kind, 'still');
  assert.equal(stillReply.body.url, '/models/director/still');
  assert.deepEqual(calls.at(-1)?.body, JSON.stringify({ src: 'a'.repeat(64), shot, at: 0.5 }));
  assert.equal(calls.at(-1)?.root, root);
  assert.equal(calls.at(-1)?.allowed, true);
  assert.equal(calls.at(-1)?.headers.host, '127.0.0.1:' + port);
  assert.equal(calls.at(-1)?.headers.origin, origin, 'valid Origin is preserved');
  assert.equal(calls.at(-1)?.headers['sec-fetch-site'], 'same-origin');
  assert.ok(verifyCalls > 0);

  const clipReply = await call(origin, '/mcp/models/director/clip', {
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ src: 'b'.repeat(64), shot }),
  });
  assert.equal(clipReply.status, 200, JSON.stringify(clipReply.body));
  assert.equal(clipReply.body.kind, 'clip');
  assert.equal(clipReply.body.url, '/models/director/clip');
  assert.equal(calls.at(-1)?.url, '/models/director/clip');
  assert.equal(calls.at(-1)?.headers.origin, origin, 'origin-less local client gets same-origin view');
  assert.equal(calls.at(-1)?.headers.host, '127.0.0.1:' + port);

  const before = calls.length;
  const badOrigin = await call(origin, '/mcp/models/director/still', {
    headers: { ...auth, Origin: 'http://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ src: 'a'.repeat(64), shot }),
  });
  const suggest = await call(origin, '/mcp/models/director/suggest', {
    headers: { ...auth, 'Content-Type': 'application/json' }, body: '{}',
  });
  const missing = await call(origin, '/mcp/models/director/still', {
    headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  const throwToken = await call(origin, '/mcp/models/director/still', {
    headers: { Authorization: 'Bearer boom-token', 'Content-Type': 'application/json' }, body: '{}',
  });
  const wrongMethod = await call(origin, '/mcp/models/director/still', { method: 'GET', headers: auth });
  assert.equal(badOrigin.status, 403);
  assert.equal(suggest.status, 404);
  assert.equal(missing.status, 401);
  assert.equal(throwToken.status, 401);
  assert.deepEqual(throwToken.body, { error: '未授权' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(calls.length, before, 'rejected requests must never reach director.serve');
  assert.equal(verifyCalls, 4, 'every request that presents a bearer token checks verify again');
});
