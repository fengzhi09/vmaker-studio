import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER = path.join(ROOT, 'apps/mcp/server.mjs');
const TOKEN = 'sk-vmk-' + '0'.repeat(16);
const UUID1 = '5a110000-0000-4000-8000-000000000001';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function childEnv(extra = {}) {
  const env = { ...process.env };
  delete env.VMAKER_MCP_TOKEN;
  delete env.VMAKER_MCP_READ_ONLY;
  delete env.VMAKER_V5_PORT;
  delete env.VMAKER_MCP_IMPORT_DIR;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

function startClient(extraEnv = {}) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: childEnv(extraEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  let nextId = 1;
  const messages = [];
  const invalidLines = [];
  const used = new WeakSet();
  const waiters = new Set();
  let stderr = '';
  let exited = false;
  let exitInfo = null;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        invalidLines.push(line);
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        invalidLines.push(line);
        continue;
      }
      messages.push(parsed);
      for (const waiter of waiters) {
        if (waiter.predicate(parsed)) {
          waiters.delete(waiter);
          clearTimeout(waiter.timer);
          used.add(parsed);
          waiter.resolve(parsed);
          break;
        }
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('exit', (code, signal) => {
    exited = true;
    exitInfo = { code, signal };
    for (const waiter of waiters) {
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.reject(new Error('server exited: ' + JSON.stringify(exitInfo) + ' stderr=' + stderr));
    }
  });

  function waitFor(predicate, timeout = 5000) {
    for (const message of messages) {
      if (!used.has(message) && predicate(message)) {
        used.add(message);
        return Promise.resolve(message);
      }
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error('等待消息超时；stderr=' + stderr + ' stdoutMessages=' + JSON.stringify(messages)));
      }, timeout);
      waiters.add(waiter);
    });
  }

  function sendRaw(text) {
    child.stdin.write(text);
  }

  function sendLine(value) {
    sendRaw((typeof value === 'string' ? value : JSON.stringify(value)) + '\n');
  }

  function notify(method, params) {
    const message = { jsonrpc: '2.0', method };
    if (params !== undefined) message.params = params;
    sendLine(message);
  }

  function request(method, params, options = {}) {
    const id = options.id ?? nextId++;
    const message = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;
    const line = options.raw ?? JSON.stringify(message);
    const response = waitFor((m) => m.id === id && (Object.prototype.hasOwnProperty.call(m, 'result') || Object.prototype.hasOwnProperty.call(m, 'error')));
    sendRaw(line + '\n');
    return response;
  }

  function rawRequest(id, rawJson) {
    const response = waitFor((m) => m.id === id && (Object.prototype.hasOwnProperty.call(m, 'result') || Object.prototype.hasOwnProperty.call(m, 'error')));
    sendRaw(rawJson + '\n');
    return response;
  }

  async function stop() {
    if (!exited) {
      child.kill('SIGKILL');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }

  function endInput() {
    child.stdin.end();
  }

  function waitExit(timeout = 3000) {
    if (exited) return Promise.resolve(exitInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server 未退出；stderr=' + stderr)), timeout);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  }

  return {
    child, messages, invalidLines, sendRaw, sendLine, notify, request, rawRequest,
    waitFor, stop, endInput, waitExit, stderr: () => stderr,
  };
}

function sendWsText(socket, text) {
  const data = Buffer.from(text, 'utf8');
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x81, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  socket.write(Buffer.concat([header, data]));
}

async function startMockWs(onFrame) {
  const frames = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n',
    );
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        if (buffer.length < 2) break;
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) break;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) break;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        let mask = null;
        if (masked) {
          if (buffer.length < offset + 4) break;
          mask = buffer.subarray(offset, offset + 4);
          offset += 4;
        }
        if (buffer.length < offset + length) break;
        const payload = Buffer.from(buffer.subarray(offset, offset + length));
        if (mask) {
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        }
        buffer = buffer.subarray(offset + length);
        if (opcode === 0x8) {
          socket.end();
          break;
        }
        if (opcode !== 0x1 && opcode !== 0x0) continue;
        let message;
        try {
          message = JSON.parse(payload.toString('utf8'));
        } catch {
          continue;
        }
        frames.push(message);
        const replies = awaitReply(onFrame, message, socket);
        for (const reply of replies) sendWsText(socket, JSON.stringify(reply));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    port,
    frames,
    async close() {
      for (const socket of sockets) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function awaitReply(onFrame, message, socket) {
  if (typeof onFrame === 'function') {
    const value = onFrame(message, socket);
    if (Array.isArray(value)) return value;
    if (value === undefined || value === null) return [];
    return [value];
  }
  return [];
}

async function until(predicate, timeout = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('until 超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('initialize 兼容四个协议版本并回复能力与服务器信息', async (t) => {
  const client = startClient();
  t.after(() => client.stop());
  let id = 1;
  for (const version of PROTOCOLS) {
    const res = await client.request('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1' } }, { id: id++ });
    assert.equal(res.result.protocolVersion, version);
    assert.equal(res.result.serverInfo.name, 'vmaker');
    assert.match(res.result.serverInfo.version, /^\d+\.\d+\.\d+$/);
    assert.equal(res.result.serverInfo.version, '5.0.1');
    assert.equal(typeof res.result.capabilities.tools, 'object');
    assert.ok(res.result.instructions.includes('3D 资产市场、团队能力 · Coming soon'));
    assert.equal(res.result.instructions.includes('付费模型'), false);
  }
  const fallback = await client.request('initialize', { protocolVersion: '1900-01-01' }, { id: id++ });
  assert.equal(fallback.result.protocolVersion, '2025-11-25');
  client.notify('notifications/initialized');
  const ping = await client.request('ping', {}, { id: id++ });
  assert.deepEqual(ping.result, {});
  assert.deepEqual(client.invalidLines, []);
});

test('未配置令牌仍可发现工具，tools/list 符合契约', async (t) => {
  const client = startClient();
  t.after(() => client.stop());
  await client.request('initialize', { protocolVersion: '2025-11-25' }, { id: 1 });
  const listed = await client.request('tools/list', {}, { id: 2 });
  const tools = listed.result.tools;
  assert.ok(Array.isArray(tools) && tools.length > 10);
  const names = new Set();
  for (const tool of tools) {
    assert.match(tool.name, /^vmaker_/);
    assert.equal(names.has(tool.name), false);
    names.add(tool.name);
    assert.equal(typeof tool.description, 'string');
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(typeof tool.inputSchema.properties, 'object');
    assert.ok(Array.isArray(tool.inputSchema.required));
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
    assert.equal(typeof tool.annotations.destructiveHint, 'boolean');
    assert.equal(typeof tool.annotations.openWorldHint, 'boolean');
  }
  assert.equal(names.has('vmaker_status'), true);
  const statusTool = tools.find((tool) => tool.name === 'vmaker_status');
  assert.ok(statusTool.description.includes('3D 资产市场'));
  assert.ok(statusTool.description.includes('团队能力'));
  for (const required of ['vmaker_project_list_all', 'vmaker_render']) {
    assert.equal(names.has(required), true);
  }
});

test('未配置令牌调用 status 返回 isError 且不泄露令牌', async (t) => {
  const client = startClient();
  t.after(() => client.stop());
  await client.request('initialize', { protocolVersion: '2025-11-25' }, { id: 1 });
  const res = await client.request('tools/call', { name: 'vmaker_status', arguments: {} }, { id: 2 });
  assert.equal(res.result.isError, true);
  const parsed = JSON.parse(res.result.content[0].text);
  assert.equal(parsed.error.code, 'UNAUTHORIZED');
  assert.equal(JSON.stringify(res.result).includes(TOKEN), false);
});

test('只读模式只列出并只允许 readOnlyHint===true 的工具', async (t) => {
  const client = startClient({ VMAKER_MCP_READ_ONLY: '1' });
  t.after(() => client.stop());
  await client.request('initialize', { protocolVersion: '2025-11-25' }, { id: 1 });
  const listed = await client.request('tools/list', {}, { id: 2 });
  const tools = listed.result.tools;
  assert.ok(tools.length > 0);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint === true));
  assert.equal(tools.some((tool) => tool.name === 'vmaker_status'), true);
  assert.equal(tools.some((tool) => tool.name === 'vmaker_render'), false);

  const denied = await client.request('tools/call', {
    name: 'vmaker_render',
    arguments: { id: UUID1, revision: 0 },
  }, { id: 3 });
  assert.equal(denied.error.code, -32602);
  assert.match(denied.error.message, /不可用/);

  const readOnlyCall = await client.request('tools/call', {
    name: 'vmaker_project_list_all',
    arguments: {},
  }, { id: 4 });
  assert.equal(readOnlyCall.result.isError, true);
  assert.equal(JSON.parse(readOnlyCall.result.content[0].text).error.code, 'UNAUTHORIZED');
});

test('server 校验顶层必填、未知字段、类型、枚举和危险键', async (t) => {
  const client = startClient();
  t.after(() => client.stop());
  await client.request('initialize', { protocolVersion: '2025-11-25' }, { id: 1 });
  let id = 2;
  const cases = [
    [{ name: 'vmaker_render', arguments: { revision: 0 } }, /缺少必填参数/],
    [{ name: 'vmaker_render', arguments: { id: UUID1, revision: 0, extra: true } }, /未知参数/],
    [{ name: 'vmaker_render', arguments: { id: UUID1, revision: '0' } }, /类型无效/],
    [{ name: 'vmaker_render', arguments: { id: UUID1, revision: 0, preset: '4k' } }, /取值不在允许范围/],
    [{ name: 'vmaker_render', arguments: [] }, /arguments 必须是 JSON 对象/],
    [{ name: 'vmaker_status', arguments: { extra: 1 } }, /未知参数/],
    [{ name: 'vmaker_does_not_exist', arguments: {} }, /未知或不可用的工具/],
  ];
  for (const [params, pattern] of cases) {
    const res = await client.request('tools/call', params, { id: id++ });
    assert.equal(res.error.code, -32602);
    assert.match(res.error.message, pattern);
  }
  const protoRaw = '{"jsonrpc":"2.0","id":' + (id++) + ',"method":"tools/call","params":{"name":"vmaker_status","arguments":{"__proto__":{"polluted":true}}}}';
  const protoRes = await client.rawRequest(Number(protoRaw.match(/"id":(\d+)/)[1]), protoRaw);
  assert.equal(protoRes.error.code, -32602);
  assert.match(protoRes.error.message, /不允许的键/);

  const constructorRaw = '{"jsonrpc":"2.0","id":' + (id++) + ',"method":"tools/call","params":{"name":"vmaker_status","arguments":{"constructor":1}}}';
  const constructorRes = await client.rawRequest(Number(constructorRaw.match(/"id":(\d+)/)[1]), constructorRaw);
  assert.equal(constructorRes.error.code, -32602);

  const ping = await client.request('ping', {}, { id: id++ });
  assert.deepEqual(ping.result, {});
});

test('解析错误、超限消息、分批写入、多行消息均可恢复', async (t) => {
  const client = startClient();
  t.after(() => client.stop());
  client.sendRaw('{not-json\n');
  const parseErr = await client.waitFor((m) => m.error && m.error.code === -32700);
  assert.equal(parseErr.id, null);
  const arrayRes = await client.rawRequest(null, '[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
  assert.equal(arrayRes.error.code, -32600);
  const badId = await client.rawRequest(null, '{"jsonrpc":"2.0","id":true,"method":"ping"}');
  assert.equal(badId.error.code, -32600);
  const badVersion = await client.request('ping', {}, { id: 2, raw: '{"jsonrpc":"1.0","id":2,"method":"ping"}' });
  assert.equal(badVersion.error.code, -32600);
  const unknownMethod = await client.request('no/such/method', {}, { id: 3 });
  assert.equal(unknownMethod.error.code, -32601);

  client.sendRaw('{"jsonrpc":"2.0","id":4,"method":"pi');
  client.sendRaw('ng","params":{}}\n');
  const splitRes = await client.waitFor((m) => m.id === 4 && m.result);
  assert.deepEqual(splitRes.result, {});

  client.sendRaw('{"jsonrpc":"2.0","id":5,"method":"ping"}\n{"jsonrpc":"2.0","id":6,"method":"ping"}\n');
  assert.deepEqual((await client.waitFor((m) => m.id === 5 && m.result)).result, {});
  assert.deepEqual((await client.waitFor((m) => m.id === 6 && m.result)).result, {});

  const huge = '{"jsonrpc":"2.0","id":7,"method":"ping","params":{"blob":"' + 'a'.repeat(2 * 1024 * 1024 + 100) + '"}}';
  client.sendRaw(huge);
  client.sendRaw('\n');
  const sizeErr = await client.waitFor((m) => m.error && /超过大小限制/.test(m.error.message), 8000);
  assert.equal(sizeErr.id, null);
  const after = await client.request('ping', {}, { id: 8 });
  assert.deepEqual(after.result, {});
  assert.deepEqual(client.invalidLines, []);
});

test('令牌在协议错误消息中脱敏', async (t) => {
  const client = startClient({ VMAKER_MCP_TOKEN: TOKEN });
  t.after(() => client.stop());
  const res = await client.request('Bearer ' + TOKEN, {}, { id: 1 });
  assert.equal(res.error.code, -32601);
  assert.equal(res.error.message.includes(TOKEN), false);
  assert.ok(!JSON.stringify(res).includes('0123456789abcdef'));
  const toolRes = await client.request('tools/call', { name: 'Bearer ' + TOKEN, arguments: {} }, { id: 2 });
  assert.equal(toolRes.error.code, -32602);
  assert.equal(JSON.stringify(toolRes).includes(TOKEN), false);
});

test('mock 本机服务：status 调用 mcp.ping，返回到期字段且 content/structuredContent 一致', async (t) => {
  const mock = await startMockWs((frame) => {
    if (frame.method === 'mcp.ping') return { id: frame.id, ok: true, result: { online: true } };
    return { id: frame.id, ok: false, error: { code: 'BAD', message: 'unexpected' } };
  });
  t.after(() => mock.close());
  const client = startClient({ VMAKER_MCP_TOKEN: TOKEN, VMAKER_V5_PORT: mock.port });
  t.after(() => client.stop());
  await client.request('initialize', { protocolVersion: '2025-11-25' }, { id: 1 });
  const listed = await client.request('tools/list', {}, { id: 2 });
  const status = await client.request('tools/call', { name: 'vmaker_status', arguments: {} }, { id: 3 });
  assert.equal(status.result.isError, undefined);
  const structured = status.result.structuredContent;
  assert.deepEqual(structured, {
    online: true,
    base: 'http://127.0.0.1:' + mock.port,
    version: '5.0.1',
    assetMarketplace: 'Coming soon',
    teamFeatures: 'Coming soon',
    toolCount: listed.result.tools.length,
  });
  assert.equal('paidModels' in structured, false);
  assert.deepEqual(JSON.parse(status.result.content[0].text), structured);
  const pingFrame = mock.frames.find((frame) => frame.method === 'mcp.ping');
  assert.ok(pingFrame);
  assert.deepEqual(pingFrame.params, {});
  assert.equal(pingFrame.token, TOKEN);
  assert.ok(mock.frames.every((frame) => frame.method === 'mcp.ping'));
});

test('mock 本机服务：远端错误含令牌时 isError 且脱敏', async (t) => {
  const mock = await startMockWs((frame) => ({
    id: frame.id,
    ok: false,
    error: { code: 'UNAUTHORIZED', message: '令牌无效 ' + TOKEN + ' 路径 /home/secret/file' },
  }));
  t.after(() => mock.close());
  const client = startClient({ VMAKER_MCP_TOKEN: TOKEN, VMAKER_V5_PORT: mock.port });
  t.after(() => client.stop());
  await client.request('initialize', { protocolVersion: '2025-11-25' }, { id: 1 });
  const status = await client.request('tools/call', { name: 'vmaker_status', arguments: {} }, { id: 2 });
  assert.equal(status.result.isError, true);
  const raw = JSON.stringify(status.result);
  assert.equal(raw.includes(TOKEN), false);
  assert.equal(raw.includes('/home/secret/file'), false);
  const parsed = JSON.parse(status.result.content[0].text);
  assert.equal(parsed.error.code, 'UNAUTHORIZED');
  assert.match(parsed.error.message, /\*\*\*/);
  assert.deepEqual(status.result.structuredContent, parsed);
});

test('mock 本机服务：长字段与 base64 仅脱敏令牌，保留合法 base64 与普通大字符串', async (t) => {
  const fakeToken = 'sk-vmk-' + 'f'.repeat(16);
  const prefix = '前'.repeat(2100);
  const plainLong = '普通长文本'.repeat(1000);
  const legitBase64 = 'QUJD'.repeat(1500);
  const longText = prefix + '紧邻' + fakeToken + '后缀' + TOKEN + '结尾';
  const mock = await startMockWs((frame) => ({
    id: frame.id,
    ok: true,
    result: {
      id: UUID1,
      name: '测试',
      revision: 0,
      shots: [],
      longText,
      base64: 'A'.repeat(5000) + 'x' + fakeToken + 'y',
      legitBase64,
      plainLong,
    },
  }));
  t.after(() => mock.close());
  const client = startClient({ VMAKER_MCP_TOKEN: TOKEN, VMAKER_V5_PORT: mock.port });
  t.after(() => client.stop());
  await client.request('initialize', { protocolVersion: '2025-11-25' }, { id: 1 });
  const res = await client.request('tools/call', { name: 'vmaker_project_get_one', arguments: { id: UUID1 } }, { id: 2 });
  assert.equal(res.result.isError, undefined);
  const raw = JSON.stringify(res.result);
  assert.equal(raw.includes(fakeToken), false);
  assert.equal(raw.includes(TOKEN), false);
  assert.equal(raw.includes('sk-vmk-'), false);
  const out = res.result.structuredContent;
  assert.equal(out.longText, prefix + '紧邻***后缀***结尾');
  assert.equal(out.base64, 'A'.repeat(5000) + 'x***y');
  assert.equal(out.legitBase64, legitBase64);
  assert.equal(out.plainLong, plainLong);
});

test('mock 本机服务：progressToken 转为 notifications/progress', async (t) => {
  const mock = await startMockWs((frame) => {
    if (frame.method === 'project.get.one') {
      return {
        id: frame.id,
        ok: true,
        result: { id: UUID1, name: '测试', revision: 0, shots: [] },
      };
    }
    if (frame.method === 'media.render.mp4') {
      return [
        { id: frame.id, event: 'render.progress', done: 3, total: 10 },
        { id: frame.id, ok: true, result: { url: '/exports/demo.mp4' } },
      ];
    }
    return { id: frame.id, ok: false, error: { code: 'BAD', message: 'unexpected' } };
  });
  t.after(() => mock.close());
  const client = startClient({ VMAKER_MCP_TOKEN: TOKEN, VMAKER_V5_PORT: mock.port });
  t.after(() => client.stop());
  await client.request('initialize', { protocolVersion: '2025-11-25' }, { id: 1 });
  const callPromise = client.request('tools/call', {
    name: 'vmaker_render',
    arguments: { id: UUID1, revision: 0 },
    _meta: { progressToken: 'progress-1' },
  }, { id: 2 });
  const progress = await client.waitFor((m) => m.method === 'notifications/progress');
  assert.deepEqual(progress.params, { progressToken: 'progress-1', progress: 3, total: 10 });
  const res = await callPromise;
  assert.equal(res.result.isError, undefined);
  assert.equal(res.result.structuredContent.url, 'http://127.0.0.1:' + mock.port + '/exports/demo.mp4');
});

test('mock 本机服务：notifications/cancelled 中止请求且可继续服务', async (t) => {
  const mock = await startMockWs(() => undefined);
  t.after(() => mock.close());
  const client = startClient({ VMAKER_MCP_TOKEN: TOKEN, VMAKER_V5_PORT: mock.port });
  t.after(() => client.stop());
  await client.request('initialize', { protocolVersion: '2025-11-25' }, { id: 1 });
  const call = client.request('tools/call', { name: 'vmaker_project_list_all', arguments: {} }, { id: 77 });
  await until(() => mock.frames.some((frame) => frame.method === 'project.list.all'));
  client.notify('notifications/cancelled', { requestId: 77, reason: '用户取消' });
  const res = await call;
  assert.equal(res.result.isError, true);
  assert.equal(JSON.parse(res.result.content[0].text).error.code, 'CANCELLED');
  const ping = await client.request('ping', {}, { id: 78 });
  assert.deepEqual(ping.result, {});
});

test('mock 本机服务：重复 ID 与并发上限可恢复', async (t) => {
  const mock = await startMockWs(() => undefined);
  t.after(() => mock.close());
  const client = startClient({ VMAKER_MCP_TOKEN: TOKEN, VMAKER_V5_PORT: mock.port });
  t.after(() => client.stop());
  await client.request('initialize', { protocolVersion: '2025-11-25' }, { id: 1 });

  client.sendLine({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: { name: 'vmaker_project_list_all', arguments: {} },
  });
  await until(() => mock.frames.length >= 1);
  const duplicatePromise = client.waitFor((m) => m.id === 42 && m.error);
  client.sendLine({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: { name: 'vmaker_project_list_all', arguments: {} },
  });
  const duplicateRes = await duplicatePromise;
  assert.equal(duplicateRes.error.code, -32600);
  assert.match(duplicateRes.error.message, /重复/);
  const firstPromise = client.waitFor((m) => m.id === 42 && m.result);
  client.notify('notifications/cancelled', { requestId: 42 });
  const firstRes = await firstPromise;
  assert.equal(firstRes.result.isError, true);

  for (let i = 0; i < 8; i += 1) {
    client.sendLine({
      jsonrpc: '2.0',
      id: 100 + i,
      method: 'tools/call',
      params: { name: 'vmaker_project_list_all', arguments: {} },
    });
  }
  client.sendLine({
    jsonrpc: '2.0',
    id: 200,
    method: 'tools/call',
    params: { name: 'vmaker_project_list_all', arguments: {} },
  });
  const busy = await client.waitFor((m) => m.id === 200);
  assert.equal(busy.error.code, -32000);
  for (let i = 0; i < 8; i += 1) {
    client.notify('notifications/cancelled', { requestId: 100 + i });
  }
  for (let i = 0; i < 8; i += 1) {
    const res = await client.waitFor((m) => m.id === 100 + i && m.result);
    assert.equal(res.result.isError, true);
  }
  const ping = await client.request('ping', {}, { id: 201 });
  assert.deepEqual(ping.result, {});
});

test('EOF 时挂起请求会中止并正常退出', async (t) => {
  const mock = await startMockWs(() => undefined);
  t.after(() => mock.close());
  const client = startClient({ VMAKER_MCP_TOKEN: TOKEN, VMAKER_V5_PORT: mock.port });
  t.after(() => client.stop());
  await client.request('initialize', { protocolVersion: '2025-11-25' }, { id: 1 });
  const call = client.request('tools/call', { name: 'vmaker_project_list_all', arguments: {} }, { id: 9 });
  await until(() => mock.frames.some((frame) => frame.method === 'project.list.all'));
  client.endInput();
  const res = await call;
  assert.equal(res.result.isError, true);
  assert.equal(JSON.parse(res.result.content[0].text).error.code, 'CANCELLED');
  const info = await client.waitExit();
  assert.equal(info.code, 0);
});

test('EOF 后空闲进程正常退出', async (t) => {
  const client = startClient();
  t.after(() => client.stop());
  const ping = await client.request('ping', {}, { id: 1 });
  assert.deepEqual(ping.result, {});
  client.endInput();
  const info = await client.waitExit();
  assert.equal(info.code, 0);
  assert.deepEqual(client.invalidLines, []);
});
