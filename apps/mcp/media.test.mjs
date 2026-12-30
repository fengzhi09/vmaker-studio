import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mediaTools } from './media.mjs';

const TOKEN = 'sk-vmk-' + '0123456789abcdef';
const HEX = 'a'.repeat(64);
const tool = (name) => {
  const found = mediaTools.find((item) => item.name === name);
  assert.ok(found, 'missing tool ' + name);
  return found;
};
const originalToken = process.env.VMAKER_MCP_TOKEN;
const originalDir = process.env.VMAKER_MCP_IMPORT_DIR;

test.afterEach(() => {
  if (originalToken === undefined) delete process.env.VMAKER_MCP_TOKEN;
  else process.env.VMAKER_MCP_TOKEN = originalToken;
  if (originalDir === undefined) delete process.env.VMAKER_MCP_IMPORT_DIR;
  else process.env.VMAKER_MCP_IMPORT_DIR = originalDir;
});

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'vmaker-media-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function mockServer(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const captured = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks),
    };
    requests.push(captured);
    try {
      await handler(captured, res);
    } catch (error) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: String(error) }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: 'http://127.0.0.1:' + address.port, requests };
}

function json(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

const stillArgs = {
  src: HEX,
  shot: { move: 'push', light: 'studio', seconds: 3, angle: 25, tilt: 12, action: 'walk' },
  at: 0.5,
};

test('mediaTools schema contract: names, annotations, strict object schemas', () => {
  assert.deepEqual(
    mediaTools.map((item) => item.name).sort(),
    ['vmaker_director_clip', 'vmaker_director_still', 'vmaker_import_media'],
  );
  for (const item of mediaTools) {
    assert.equal(item.inputSchema.type, 'object', item.name + ' schema type');
    assert.equal(item.inputSchema.additionalProperties, false, item.name + ' additionalProperties');
    assert.ok(Array.isArray(item.inputSchema.required), item.name + ' required array');
    assert.ok(item.inputSchema.properties && typeof item.inputSchema.properties === 'object');
    for (const key of item.inputSchema.required) {
      assert.ok(Object.prototype.hasOwnProperty.call(item.inputSchema.properties, key), item.name + ' required key exists: ' + key);
    }
    for (const key of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) {
      assert.equal(typeof item.annotations[key], 'boolean', item.name + ' annotations.' + key);
    }
    assert.equal(item.annotations.readOnlyHint, false, item.name + ' must be readOnlyHint:false');
    assert.equal(typeof item.description, 'string');
    assert.ok(item.description.length > 0);
    assert.equal(typeof item.run, 'function');
  }
  for (const name of ['vmaker_director_still', 'vmaker_director_clip']) {
    const item = tool(name);
    const shot = item.inputSchema.properties.shot;
    assert.equal(shot.type, 'object');
    assert.equal(shot.additionalProperties, false);
    assert.deepEqual(shot.required, ['move', 'light', 'seconds']);
    assert.deepEqual(Object.keys(shot.properties).sort(), ['action', 'angle', 'light', 'move', 'seconds', 'tilt']);
    assert.equal(item.inputSchema.properties.src.pattern, '^[a-f0-9]{64}$');
  }
  assert.ok(tool('vmaker_director_still').inputSchema.properties.at);
  assert.equal(tool('vmaker_director_clip').inputSchema.properties.at, undefined);
  assert.deepEqual(tool('vmaker_import_media').inputSchema.properties.kind.enum, ['image', 'video', 'audio', 'glb', 'structure']);
  assert.deepEqual(tool('vmaker_import_media').inputSchema.required, ['filename']);
});

test('vmaker_import_media fails closed without config, rejects unsafe names/links/oversize, and never echoes paths or bytes', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'good.png');
  const marker = 'SECRET_BYTE_MARKER_9481';
  await writeFile(file, marker);
  const { base, requests } = await mockServer(t, (_req, res) => json(res, 200, { image: { id: HEX, model: 'local', prompt: 'x' } }));
  const ctx = { base, signal: new AbortController().signal };
  delete process.env.VMAKER_MCP_TOKEN;
  delete process.env.VMAKER_MCP_IMPORT_DIR;
  await assert.rejects(tool('vmaker_import_media').run({ filename: 'good.png' }, ctx), /VMAKER_MCP_IMPORT_DIR/);
  await assert.rejects(tool('vmaker_import_media').run({}, ctx), /VMAKER_MCP_IMPORT_DIR/);

  process.env.VMAKER_MCP_TOKEN = TOKEN;
  process.env.VMAKER_MCP_IMPORT_DIR = 'relative-dir';
  await assert.rejects(tool('vmaker_import_media').run({ filename: 'good.png' }, ctx), /绝对目录/);

  const linkDir = await mkdtemp(path.join(tmpdir(), 'vmaker-media-linkdir-'));
  t.after(() => rm(linkDir, { recursive: true, force: true }));
  await rm(linkDir, { recursive: true, force: true });
  await symlink(dir, linkDir);
  process.env.VMAKER_MCP_IMPORT_DIR = linkDir;
  await assert.rejects(tool('vmaker_import_media').run({ filename: 'good.png' }, ctx), /符号链接|目录/);

  process.env.VMAKER_MCP_IMPORT_DIR = dir;
  for (const filename of ['../good.png', 'sub/good.png', 'sub\\good.png', '.hidden.png', '..', 'a\0.png', 'good.gif', 'noext', 'bad\nname.png']) {
    await assert.rejects(tool('vmaker_import_media').run({ filename }, ctx), undefined, 'unsafe name rejected: ' + JSON.stringify(filename));
  }
  await assert.rejects(tool('vmaker_import_media').run({ filename: 'good.png', kind: 'video' }, ctx), /后缀/);
  await assert.rejects(tool('vmaker_import_media').run({ filename: 'good.png', kind: 'texture' }, ctx), /kind/);
  await assert.rejects(tool('vmaker_import_media').run({ filename: 'good.png', extra: 1 }, ctx), /不支持/);

  await symlink(file, path.join(dir, 'soft.png'));
  await link(file, path.join(dir, 'hard.png'));
  await mkdir(path.join(dir, 'folder.png'));
  await writeFile(path.join(dir, 'empty.png'), '');
  await writeFile(path.join(dir, 'big.png'), marker);
  await truncate(path.join(dir, 'big.png'), 64 * 1024 * 1024 + 1);
  await writeFile(path.join(dir, 'sheet.jpg'), marker);
  await truncate(path.join(dir, 'sheet.jpg'), 24 * 1024 * 1024 + 1);

  const cases = [
    ['soft.png', {}, /符号链接|链接|普通/],
    ['hard.png', {}, /硬链接|链接/],
    ['folder.png', {}, /普通|无法/],
    ['empty.png', {}, /非空/],
    ['big.png', {}, /大小|超过/],
    ['sheet.jpg', { kind: 'structure' }, /大小|超过/],
  ];
  for (const [filename, extra, pattern] of cases) {
    let error;
    try {
      await tool('vmaker_import_media').run({ filename, ...extra }, ctx);
      assert.fail('expected reject for ' + filename);
    } catch (caught) {
      error = caught;
    }
    assert.match(error.message, pattern);
    assert.equal(error.message.includes(dir), false, 'must not echo directory');
    assert.equal(error.message.includes(filename), false, 'must not echo filename');
    assert.equal(error.message.includes(marker), false, 'must not echo bytes');
  }
  assert.equal(requests.length, 0);
});

test('vmaker_import_media maps all five kinds to the four authenticated MCP paths without echoing bytes', async (t) => {
  const dir = await makeTempDir(t);
  process.env.VMAKER_MCP_TOKEN = TOKEN;
  process.env.VMAKER_MCP_IMPORT_DIR = dir;
  const bodies = {
    'photo.png': Buffer.from('image-bytes-' + '1'.repeat(20)),
    'clip.mp4': Buffer.from('video-bytes-' + '2'.repeat(20)),
    'sound.mp3': Buffer.from('audio-bytes-' + '3'.repeat(20)),
    'model.glb': Buffer.from('glb-bytes-' + '4'.repeat(20)),
    'sheet.jpg': Buffer.from('sheet-bytes-' + '5'.repeat(20)),
  };
  for (const [name, bytes] of Object.entries(bodies)) await writeFile(path.join(dir, name), bytes);
  const { base, requests } = await mockServer(t, (req, res) => {
    if (req.url === '/mcp/models/import') return json(res, 200, { src: HEX });
    return json(res, 200, { image: { id: HEX, model: 'local', prompt: 'ok' } });
  });
  const ctx = { base, signal: new AbortController().signal };
  const def = tool('vmaker_import_media');
  const calls = [
    ['photo.png', undefined, '/mcp/media/import', undefined],
    ['clip.mp4', undefined, '/mcp/media/import', undefined],
    ['sound.mp3', 'audio', '/mcp/media/import', 'audio'],
    ['model.glb', 'glb', '/mcp/models/import', undefined],
    ['sheet.jpg', 'structure', '/mcp/media/import', 'prop-reference'],
  ];
  for (const [filename, kind, expectedPath, expectedKind] of calls) {
    const args = kind === undefined ? { filename } : { filename, kind };
    const result = await def.run(args, ctx);
    assert.equal(JSON.stringify(result).includes('bytes'), false, 'result must not echo bytes');
    assert.equal(JSON.stringify(result).includes(dir), false, 'result must not echo path');
    const captured = requests.at(-1);
    assert.equal(captured.method, 'POST');
    assert.equal(captured.url, expectedPath);
    assert.equal(captured.headers.authorization, 'Bearer ' + TOKEN);
    assert.equal(captured.headers['content-type'], 'application/octet-stream');
    assert.equal(captured.headers['x-vmaker-kind'], expectedKind);
    assert.ok(captured.body.equals(bodies[filename]), 'uploaded bytes match file');
  }
  assert.equal(requests.length, calls.length);
});

test('director still/clip use honest local HTTP endpoints, strict args and abortable fetch', async (t) => {
  const { base, requests } = await mockServer(t, (req, res) => {
    if (req.url === '/mcp/models/director/still') {
      return json(res, 200, {
        image: { id: HEX, model: 'local', prompt: 'still' },
        shot: stillArgs.shot,
        facts: { meshes: 1, skeletons: 0, animations: [] },
      });
    }
    return json(res, 200, {
      animation: { id: HEX, model: 'local', frames: 45, prompt: 'clip' },
      shot: { move: 'fixed', light: 'warm', seconds: 1.5, angle: 25, tilt: 12 },
      facts: { meshes: 1, skeletons: 0, animations: [] },
    });
  });
  process.env.VMAKER_MCP_TOKEN = TOKEN;
  const signal = new AbortController().signal;
  const ctx = { base, signal };
  const still = tool('vmaker_director_still');
  const clip = tool('vmaker_director_clip');
  const stillResult = await still.run(stillArgs, ctx);
  assert.equal(stillResult.image.id, HEX);
  assert.equal(requests.at(-1).url, '/mcp/models/director/still');
  assert.equal(requests.at(-1).headers.authorization, 'Bearer ' + TOKEN);
  assert.equal(requests.at(-1).headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(requests.at(-1).body.toString('utf8')), stillArgs);

  const clipArgs = { src: HEX, shot: { move: 'fixed', light: 'warm', seconds: 1.5 } };
  const clipResult = await clip.run(clipArgs, ctx);
  assert.equal(clipResult.animation.frames, 45);
  assert.equal(requests.at(-1).url, '/mcp/models/director/clip');
  assert.deepEqual(JSON.parse(requests.at(-1).body.toString('utf8')), clipArgs);

  const before = requests.length;
  const invalid = [
    ['still', { ...stillArgs, projectId: 'x' }],
    ['still', { ...stillArgs, shot: { ...stillArgs.shot, extra: 1 } }],
    ['still', { src: HEX.toUpperCase(), shot: stillArgs.shot }],
    ['still', { src: 'abc', shot: stillArgs.shot }],
    ['still', { src: HEX, shot: { ...stillArgs.shot, move: 'pan' } }],
    ['still', { src: HEX, shot: { ...stillArgs.shot, light: 'neon' } }],
    ['still', { src: HEX, shot: { ...stillArgs.shot, seconds: 0.5 } }],
    ['still', { src: HEX, shot: { ...stillArgs.shot, seconds: 11 } }],
    ['still', { src: HEX, shot: { ...stillArgs.shot, seconds: 1.3 } }],
    ['still', { src: HEX, shot: { ...stillArgs.shot, angle: 181 } }],
    ['still', { src: HEX, shot: { ...stillArgs.shot, tilt: -11 } }],
    ['still', { src: HEX, shot: { ...stillArgs.shot, action: '' } }],
    ['still', { src: HEX, shot: { ...stillArgs.shot, action: 'bad\naction' } }],
    ['still', { ...stillArgs, at: 1.1 }],
    ['still', { ...stillArgs, at: -0.1 }],
    ['clip', { src: HEX, shot: clipArgs.shot, at: 0.5 }],
    ['clip', { src: HEX, shot: { ...clipArgs.shot, extra: true } }],
    ['clip', null],
  ];
  for (const [which, args] of invalid) {
    const def = which === 'still' ? still : clip;
    await assert.rejects(def.run(args, ctx), undefined, which + ' invalid args rejected');
  }
  assert.equal(requests.length, before, 'invalid args must not reach the server');

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(still.run(stillArgs, { base, signal: controller.signal }), (error) => error.name === 'AbortError');
  assert.equal(requests.length, before, 'aborted request must not reach the server');
});

test('client refuses non-127.0.0.1 bases, redirects, missing token, and redacts server errors', async (t) => {
  process.env.VMAKER_MCP_TOKEN = TOKEN;
  const still = tool('vmaker_director_still');
  const goodCtx = { base: 'http://127.0.0.1:5288', signal: new AbortController().signal };
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error('fetch should not be called');
  };
  try {
    for (const base of [
      'http://example.com:5288',
      'http://localhost:5288',
      'https://127.0.0.1:5288',
      'http://user:pass@127.0.0.1:5288',
      'http://127.0.0.1:5288/sub',
      'http://127.0.0.1:5288/?x=1',
      '',
    ]) {
      await assert.rejects(still.run(stillArgs, { ...goodCtx, base }), undefined, 'base rejected: ' + base);
    }
    delete process.env.VMAKER_MCP_TOKEN;
    await assert.rejects(still.run(stillArgs, goodCtx), /VMAKER_MCP_TOKEN/);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchCalls, 0);

  process.env.VMAKER_MCP_TOKEN = TOKEN;
  const dir = await makeTempDir(t);
  process.env.VMAKER_MCP_IMPORT_DIR = dir;
  const filename = 'secret-name.png';
  await writeFile(path.join(dir, filename), 'bytes');
  const redirects = await mockServer(t, (_req, res) => {
    res.writeHead(302, { Location: '/somewhere-else' });
    res.end();
  });
  let redirectError;
  try {
    await still.run(stillArgs, { base: redirects.base, signal: new AbortController().signal });
    assert.fail('redirect must be rejected');
  } catch (error) {
    redirectError = error;
  }
  assert.equal(redirectError.code, 'REDIRECT_REJECTED');
  assert.equal(redirects.requests.length, 1, 'redirect target must not be fetched');
  assert.equal(redirectError.message.includes(TOKEN), false);
  assert.equal(redirectError.message.includes('/somewhere-else'), false);

  const failing = await mockServer(t, (_req, res) => json(res, 422, {
    error: 'bad /tmp/private/secret.png token ' + TOKEN + ' file ' + filename,
  }));
  let serverError;
  try {
    await tool('vmaker_import_media').run({ filename }, { base: failing.base, signal: new AbortController().signal });
    assert.fail('HTTP error must reject');
  } catch (error) {
    serverError = error;
  }
  assert.equal(serverError.message.includes(TOKEN), false);
  assert.equal(serverError.message.includes('/tmp/private'), false);
  assert.equal(serverError.message.includes(filename), false);

  const optionsServer = await mockServer(t, (_req, res) => json(res, 200, {
    image: { id: HEX, model: 'local', prompt: 'x' },
    shot: stillArgs.shot,
    facts: { meshes: 1, skeletons: 0, animations: [] },
  }));
  let seen;
  const controller = new AbortController();
  globalThis.fetch = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({
      image: { id: HEX, model: 'local', prompt: 'x' },
      shot: stillArgs.shot,
      facts: { meshes: 1, skeletons: 0, animations: [] },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    await still.run(stillArgs, { base: optionsServer.base, signal: controller.signal });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(seen.url, optionsServer.base + '/mcp/models/director/still');
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.redirect, 'error');
  assert.equal(seen.init.signal, controller.signal);
  assert.equal(seen.init.headers.Authorization, 'Bearer ' + TOKEN);
});
