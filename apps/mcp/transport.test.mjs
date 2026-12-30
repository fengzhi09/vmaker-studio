import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createContext } from './transport.mjs';

const TOKEN_PREFIX = 'sk-vmk-';
const TOKEN = `${TOKEN_PREFIX}${'0'.repeat(16)}`;

function withEnv(values, run) {
  const saved = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withEnvAsync(values, run) {
  const saved = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function createFakeServer(onFrame) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const record = [];
    const requests = [];
    const upgradedSockets = new Set();
    const wss = new WebSocketServer({ noServer: true });
    let connections = 0;
    const server = http.createServer((req, res) => {
      res.writeHead(404);
      res.end();
    });
    server.on('error', reject);
    server.on('upgrade', (req, socket, head) => {
      requests.push(req.url);
      upgradedSockets.add(socket);
      socket.on('close', () => upgradedSockets.delete(socket));
      socket.on('error', () => {});
      wss.handleUpgrade(req, socket, head, (ws) => {
        connections += 1;
        const conn = {
          send(obj) {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
          },
          close() {
            if (ws.readyState === WebSocket.OPEN) ws.close();
            else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
          },
        };
        ws.on('message', (raw) => {
          let frame;
          try {
            frame = JSON.parse(raw.toString('utf8'));
          } catch {
            return;
          }
          frames.push(frame);
          record.push({ type: 'frame', frame });
          if (onFrame) onFrame(frame, conn);
        });
        ws.on('close', () => {
          record.push({ type: 'close' });
        });
        ws.on('error', () => {});
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        frames,
        record,
        requests,
        get connections() {
          return connections;
        },
        close: async () => {
          for (const ws of wss.clients) ws.terminate();
          for (const socket of upgradedSockets) socket.destroy();
          server.closeAllConnections?.();
          await Promise.all([
            new Promise((done) => wss.close(() => done())),
            new Promise((done) => server.close(() => done())),
          ]);
        },
      });
    });
  });
}

async function waitFor(check, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error('waitFor timeout');
}

test('校验端口与令牌且错误不泄露令牌', () => {
  withEnv({ VMAKER_V5_PORT: '70000', VMAKER_MCP_TOKEN: TOKEN }, () => {
    assert.throws(() => createContext(), (err) => err.code === 'INVALID_PORT');
  });
  withEnv({ VMAKER_V5_PORT: 'abc', VMAKER_MCP_TOKEN: TOKEN }, () => {
    assert.throws(() => createContext(), (err) => err.code === 'INVALID_PORT');
  });
  withEnv({ VMAKER_V5_PORT: undefined, VMAKER_MCP_TOKEN: undefined }, () => {
    assert.throws(() => createContext(), (err) => err.code === 'UNAUTHORIZED' && !err.message.includes(TOKEN_PREFIX));
  });
  const badToken = `${TOKEN_PREFIX}${'x'.repeat(16)}`;
  withEnv({ VMAKER_V5_PORT: '5288', VMAKER_MCP_TOKEN: badToken }, () => {
    assert.throws(() => createContext(), (err) => {
      assert.equal(err.code, 'UNAUTHORIZED');
      assert.ok(!err.message.includes(badToken));
      assert.ok(!String(err.stack).includes(badToken));
      return true;
    });
  });
  withEnv({ VMAKER_V5_PORT: undefined, VMAKER_MCP_TOKEN: TOKEN }, () => {
    const ctx = createContext();
    assert.equal(ctx.base, 'http://127.0.0.1:5288');
  });
});

test('通过独立 /mcp/ws 发送带令牌帧并返回结果', { timeout: 10_000 }, async () => {
  const server = await createFakeServer((frame, conn) => {
    if (frame.method === 'mcp.ping') conn.send({ id: frame.id, ok: true, result: { online: true } });
  });
  try {
    await withEnvAsync({ VMAKER_V5_PORT: String(server.port), VMAKER_MCP_TOKEN: TOKEN }, async () => {
      const ctx = createContext();
      assert.equal(ctx.base, `http://127.0.0.1:${server.port}`);
      const result = await ctx.rpc('mcp.ping', {});
      assert.deepEqual(result, { online: true });
      assert.equal(server.frames.length, 1);
      const frame = server.frames[0];
      assert.equal(frame.method, 'mcp.ping');
      assert.deepEqual(frame.params, {});
      assert.equal(frame.token, TOKEN);
      assert.equal(typeof frame.id, 'string');
      assert.ok(frame.id.length > 0);
      assert.equal(server.requests[0], '/mcp/ws');
      assert.ok(!server.requests[0].includes(TOKEN));
      assert.equal(server.connections, 1);
    });
  } finally {
    await server.close();
  }
});

test('进度事件回调且不提前 resolve，错误映射 code，逐次新建连接', { timeout: 10_000 }, async () => {
  const server = await createFakeServer((frame, conn) => {
    if (frame.method === 'demo.render') {
      conn.send({ id: frame.id, event: 'render.progress', done: 1, total: 2 });
      conn.send({ id: frame.id, event: 'render.queued', id2: 'ignore' });
      conn.send({ id: frame.id, event: 'render.progress', done: 2, total: 2 });
      conn.send({ id: frame.id, ok: true, result: { url: '/exports/demo.mp4' } });
    } else if (frame.method === 'demo.fail') {
      conn.send({ id: frame.id, ok: false, error: { code: 'FORBIDDEN', message: '当前方法未授权给 MCP' } });
    }
  });
  try {
    await withEnvAsync({ VMAKER_V5_PORT: String(server.port), VMAKER_MCP_TOKEN: TOKEN }, async () => {
      const progress = [];
      const ctx = createContext(undefined, (done, total) => progress.push([done, total]));
      let resolvedEarly = false;
      const pending = ctx.rpc('demo.render', { a: 1 }).then((value) => {
        resolvedEarly = true;
        return value;
      });
      assert.equal(resolvedEarly, false);
      const result = await pending;
      assert.equal(resolvedEarly, true);
      assert.deepEqual(progress, [[1, 2], [2, 2]]);
      assert.deepEqual(result, { url: '/exports/demo.mp4' });
      await assert.rejects(ctx.rpc('demo.fail', {}), (err) => {
        assert.equal(err.code, 'FORBIDDEN');
        assert.equal(err.message, '当前方法未授权给 MCP');
        assert.ok(!err.message.includes(TOKEN));
        return true;
      });
      assert.equal(server.connections, 2);
    });
  } finally {
    await server.close();
  }
});

test('media.render.mp4 取消先在同连接发送独立 id 的取消帧再关闭', { timeout: 10_000 }, async () => {
  const server = await createFakeServer();
  try {
    await withEnvAsync({ VMAKER_V5_PORT: String(server.port), VMAKER_MCP_TOKEN: TOKEN }, async () => {
      const controller = new AbortController();
      const ctx = createContext(controller.signal, () => {});
      const pending = ctx.rpc('media.render.mp4', { project: { id: 'p1' } });
      await waitFor(() => server.frames.length === 1);
      const originalId = server.frames[0].id;
      controller.abort();
      await assert.rejects(pending, (err) => {
        assert.equal(err.name, 'AbortError');
        assert.equal(err.code, 'CANCELLED');
        assert.ok(!err.message.includes(TOKEN));
        return true;
      });
      await waitFor(() => server.frames.length === 2 && server.record.some((entry) => entry.type === 'close'));
      const cancel = server.frames[1];
      assert.equal(cancel.method, 'media.render.cancel');
      assert.equal(cancel.token, TOKEN);
      assert.deepEqual(cancel.params, { requestId: originalId });
      assert.equal(typeof cancel.id, 'string');
      assert.ok(cancel.id.length > 0);
      assert.notEqual(cancel.id, originalId);
      const order = server.record.map((entry) => (
        entry.type === 'frame' ? `${entry.frame.method}:${entry.frame.id}` : 'close'
      ));
      const renderAt = order.indexOf(`media.render.mp4:${originalId}`);
      const cancelAt = order.indexOf(`media.render.cancel:${cancel.id}`);
      const closeAt = order.indexOf('close');
      assert.ok(renderAt >= 0 && cancelAt > renderAt && closeAt > cancelAt);
      assert.equal(server.connections, 1);
    });
  } finally {
    await server.close();
  }
});

test('已中止信号不发请求，超时返回 TIMEOUT', { timeout: 10_000 }, async () => {
  const server = await createFakeServer((frame, conn) => {
    if (frame.method === 'demo.close') conn.close();
  });
  try {
    await withEnvAsync({ VMAKER_V5_PORT: String(server.port), VMAKER_MCP_TOKEN: TOKEN }, async () => {
      const aborted = new AbortController();
      aborted.abort();
      const pre = createContext(aborted.signal, () => {});
      await assert.rejects(pre.rpc('mcp.ping', {}), (err) => err.code === 'CANCELLED');
      assert.equal(server.connections, 0);

      const originalSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...args) => originalSetTimeout(fn, ms === 120_000 ? 5 : ms, ...args);
      try {
        const ctx = createContext();
        await assert.rejects(ctx.rpc('demo.slow', {}), (err) => err.code === 'TIMEOUT');
      } finally {
        globalThis.setTimeout = originalSetTimeout;
      }
      const ctx2 = createContext();
      await assert.rejects(ctx2.rpc('demo.close', {}), (err) => err.code === 'UNAVAILABLE');
    });
  } finally {
    await server.close();
  }
});
