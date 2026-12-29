import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { UrlMusicProvider } from '@vmaker/shared';
import { generateHttpMusic, normalizeMusicUrl } from './music-http.js';

type Handler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>;

async function startServer(t: TestContext, handler: Handler) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('error', () => undefined);
    req.on('end', () => {
      Promise.resolve(handler(req, res, Buffer.concat(chunks))).catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
        if (!res.writableEnded) res.end('test handler failed');
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  t.after(async () => {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器未监听端口');
  return { base: `http://127.0.0.1:${address.port}`, port: address.port };
}

function sendJson(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'content-type': 'application/json', 'content-length': String(body.length), ...headers,
  });
  res.end(body);
}

function sendBytes(res: ServerResponse, status: number, value: Buffer) {
  res.writeHead(status, { 'content-type': 'audio/mpeg', 'content-length': String(value.length) });
  res.end(value);
}

async function scratchDir(t: TestContext) {
  const root = fileURLToPath(new URL('../../../tmp/music-config/http', import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('音乐服务地址规范化仅接受 HTTP(S) 且保留反代子路径', () => {
  const valid: Array<[UrlMusicProvider, string, string]> = [
    ['ace-step', 'http://127.0.0.1:8000/', 'http://127.0.0.1:8000'],
    ['ace-step', 'http://192.168.1.10:7865/ace/', 'http://192.168.1.10:7865/ace'],
    ['ace-step', 'http://localhost:8000/ace/release_task/', 'http://localhost:8000/ace'],
    ['ace-step', 'https://music.example.test/proxy/v1/release_task', 'https://music.example.test/proxy/v1'],
    ['ace-step', 'http://[::1]:8000/ace', 'http://[::1]:8000/ace'],
    ['minimax-compatible', 'http://127.0.0.1:9000/v1', 'http://127.0.0.1:9000'],
    ['minimax-compatible', 'http://127.0.0.1:9000/v1/music_generation/', 'http://127.0.0.1:9000'],
    ['minimax-compatible', 'https://music.example.test/proxy/v1/music_generation', 'https://music.example.test/proxy'],
    ['minimax-compatible', 'https://music.example.test/proxy/v1/', 'https://music.example.test/proxy'],
    ['minimax-compatible', 'https://music.example.test/proxy/', 'https://music.example.test/proxy'],
  ];
  for (const [provider, raw, expected] of valid) {
    const normalized = normalizeMusicUrl(provider, raw);
    assert.equal(normalized, expected, raw);
    assert.equal(normalizeMusicUrl(provider, normalized), expected, `幂等：${raw}`);
  }
  const invalid = [
    '', '   ', 'file:///tmp/music.mp3', 'ftp://127.0.0.1/music', 'not-a-url',
    'http://user:pass@127.0.0.1:8000/v1', 'http://user@127.0.0.1:8000/v1', 'http://@127.0.0.1:8000/v1',
    'http://127.0.0.1:8000/v1?foo=1', 'http://127.0.0.1:8000/v1?', 'http://127.0.0.1:8000/v1#hash', 'http://127.0.0.1:8000/v1#',
    'http://127.0.0.1:8000/v1/music_generation?x=1', 'http://127.0.0.1:99999/v1',
    `http://127.0.0.1:8000/${'a'.repeat(2050)}`,
  ];
  for (const raw of invalid) {
    assert.throws(() => normalizeMusicUrl('minimax-compatible', raw), /地址/, raw);
  }
  assert.throws(() => normalizeMusicUrl('unknown' as UrlMusicProvider, 'http://127.0.0.1:8000'), /渠道/);
});

test('ACE-Step 经反代路径提交、轮询并下载同源音频', async t => {
  const apiKey = 'ace-local-key-123';
  const audio = Buffer.from('ID3-ace-step-audio-bytes');
  const releases: Array<{ body: Record<string, unknown>; headers: IncomingHttpHeaders }> = [];
  const queries: Array<Record<string, unknown>> = [];
  const downloads: Array<{ url: string; auth: string | undefined }> = [];
  const { base } = await startServer(t, (req, res, body) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (req.method === 'POST' && url.pathname === '/ace/release_task') {
      releases.push({ body: JSON.parse(body.toString('utf8')) as Record<string, unknown>, headers: req.headers });
      return sendJson(res, 200, { data: { task_id: 'task-ace-1' } });
    }
    if (req.method === 'POST' && url.pathname === '/ace/query_result') {
      queries.push(JSON.parse(body.toString('utf8')) as Record<string, unknown>);
      if (queries.length === 1) {
        return sendJson(res, 200, {
          data: [
            { task_id: 'other-task', status: 2 },
            { task_id: 'task-ace-1', status: 0 },
          ],
        });
      }
      return sendJson(res, 200, {
        data: [{
          task_id: 'task-ace-1', status: 1,
          result: JSON.stringify([{ file: '/v1/audio?path=out%2Fsong.mp3', status: 1 }]),
        }],
      });
    }
    if (req.method === 'GET' && url.pathname === '/ace/v1/audio' && url.searchParams.get('path') === 'out/song.mp3') {
      downloads.push({ url: req.url ?? '', auth: req.headers.authorization });
      return sendBytes(res, 200, audio);
    }
    res.writeHead(404);
    res.end('not found');
  });
  const root = normalizeMusicUrl('ace-step', `${base}/ace/release_task/`);
  assert.equal(root, `${base}/ace`);
  let starts = 0;
  const result = await generateHttpMusic(
    { provider: 'ace-step', url: root, model: '', apiKey },
    { prompt: '  雨夜霓虹  ' }, new AbortController().signal, () => { starts += 1; },
  );
  assert.deepEqual(result, audio);
  assert.equal(starts, 1);
  assert.equal(releases.length, 1);
  assert.deepEqual(releases[0].body, {
    prompt: '雨夜霓虹', lyrics: '[Instrumental]', audio_format: 'mp3', batch_size: 1, thinking: false,
  });
  assert.equal(releases[0].headers.authorization, `Bearer ${apiKey}`);
  assert.match(String(releases[0].headers['content-type']), /^application\/json/);
  assert.deepEqual(queries, [{ task_id_list: ['task-ace-1'] }, { task_id_list: ['task-ace-1'] }]);
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].auth, `Bearer ${apiKey}`);
  assert.match(downloads[0].url, /^\/ace\/v1\/audio\?path=out%2Fsong\.mp3$/);
});

test('ACE-Step 使用歌词与模型、接受数组结果和相对下载地址', async t => {
  const audio = Buffer.from('ID3-ace-lyrics');
  const releases: Array<Record<string, unknown>> = [];
  const downloadPaths: string[] = [];
  const { base } = await startServer(t, (req, res, body) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (req.method === 'POST' && url.pathname === '/music/release_task') {
      releases.push(JSON.parse(body.toString('utf8')) as Record<string, unknown>);
      return sendJson(res, 200, { data: { task_id: 'task-ace-2' } });
    }
    if (req.method === 'POST' && url.pathname === '/music/query_result') {
      return sendJson(res, 200, {
        data: [{
          task_id: 'task-ace-2', status: 1,
          result: [{ file: 'v1/audio?path=clip.mp3', status: 1 }],
        }],
      });
    }
    if (req.method === 'GET' && url.pathname === '/music/v1/audio') {
      downloadPaths.push(req.url ?? '');
      return sendBytes(res, 200, audio);
    }
    res.writeHead(404);
    res.end('not found');
  });
  const root = normalizeMusicUrl('ace-step', `${base}/music/release_task`);
  let starts = 0;
  const result = await generateHttpMusic(
    { provider: 'ace-step', url: root, model: 'ace-step-v1' },
    { prompt: '摇滚', lyrics: '  第一行\n第二行  ' }, new AbortController().signal, () => { starts += 1; },
  );
  assert.deepEqual(result, audio);
  assert.equal(starts, 1);
  assert.deepEqual(releases, [{
    prompt: '摇滚', lyrics: '第一行\n第二行', audio_format: 'mp3', batch_size: 1,
    vocal_language: 'zh', model: 'ace-step-v1', thinking: false,
  }]);
  assert.deepEqual(downloadPaths, ['/music/v1/audio?path=clip.mp3']);
});

test('ACE-Step 可选时长严格校验并透传 audio_duration，纯器乐不强制中文语种，其他渠道拒绝时长', async t => {
  const audio = Buffer.from('ID3-ace-duration');
  const releases: Array<Record<string, unknown>> = [];
  const { base } = await startServer(t, (req, res, body) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (req.method === 'POST' && url.pathname === '/dur/release_task') {
      releases.push(JSON.parse(body.toString('utf8')) as Record<string, unknown>);
      return sendJson(res, 200, { data: { task_id: 'task-dur' } });
    }
    if (req.method === 'POST' && url.pathname === '/dur/query_result') {
      return sendJson(res, 200, {
        data: [{ task_id: 'task-dur', status: 1, result: JSON.stringify([{ file: '/v1/audio?path=dur.mp3', status: 1 }]) }],
      });
    }
    if (req.method === 'GET' && url.pathname === '/dur/v1/audio') return sendBytes(res, 200, audio);
    res.writeHead(404);
    res.end('not found');
  });
  const root = normalizeMusicUrl('ace-step', `${base}/dur/release_task`);
  const signal = new AbortController().signal;
  let starts = 0;
  const start = () => { starts += 1; };
  for (const bad of [0, 1.5, 601, -2, Number.NaN, Number.POSITIVE_INFINITY, '30', null]) {
    await assert.rejects(generateHttpMusic(
      { provider: 'ace-step', url: root, model: '' },
      { prompt: '时长校验', durationSeconds: bad as unknown as number }, signal, start,
    ), /时长/);
  }
  await assert.rejects(generateHttpMusic(
    { provider: 'minimax-compatible', url: 'http://127.0.0.1:1/v1', model: 'music-2.6' },
    { prompt: '其他渠道', durationSeconds: 30 }, signal, start,
  ), /仅 ACE-Step/);
  assert.deepEqual([starts, releases.length], [0, 0]);
  await generateHttpMusic(
    { provider: 'ace-step', url: root, model: '' },
    { prompt: '纯器乐', durationSeconds: 1 }, signal, start,
  );
  await generateHttpMusic(
    { provider: 'ace-step', url: root, model: '' },
    { prompt: '中文歌曲', lyrics: '月光落在窗台', durationSeconds: 600 }, signal, start,
  );
  await generateHttpMusic(
    { provider: 'ace-step', url: root, model: '' },
    { prompt: '英文歌曲', lyrics: 'Moonlight on the window' }, signal, start,
  );
  assert.equal(starts, 3);
  assert.deepEqual(releases, [
    {
      prompt: '纯器乐', lyrics: '[Instrumental]', audio_format: 'mp3', batch_size: 1,
      audio_duration: 1, thinking: false,
    },
    {
      prompt: '中文歌曲', lyrics: '月光落在窗台', audio_format: 'mp3', batch_size: 1,
      audio_duration: 600, vocal_language: 'zh', thinking: false,
    },
    {
      prompt: '英文歌曲', lyrics: 'Moonlight on the window', audio_format: 'mp3', batch_size: 1, thinking: false,
    },
  ]);
});

test('ACE-Step 拒绝非同源、非法音频地址和重定向且不访问其他服务', async t => {
  const otherHits: string[] = [];
  const other = await startServer(t, (req, res) => {
    otherHits.push(req.url ?? '');
    sendBytes(res, 200, Buffer.from('should-not-download'));
  });
  let scenario = 'foreign';
  let releaseHits = 0;
  let audioHits = 0;
  const { base } = await startServer(t, (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (req.method === 'POST' && url.pathname === '/proxy/release_task') {
      releaseHits += 1;
      return sendJson(res, 200, { data: { task_id: 'task-safe' } });
    }
    if (req.method === 'POST' && url.pathname === '/proxy/query_result') {
      if (scenario === 'redirect') {
        return sendJson(res, 200, {
          data: [{ task_id: 'task-safe', status: 1, result: JSON.stringify([{ file: '/v1/audio?path=redir', status: 1 }]) }],
        });
      }
      const files: Record<string, string> = {
        foreign: `http://127.0.0.1:${other.port}/proxy/v1/audio?path=x`,
        path: '/proxy/other?path=x',
        query: '/v1/audio?path=x&extra=1',
      };
      return sendJson(res, 200, {
        data: [{ task_id: 'task-safe', status: 1, result: [{ file: files[scenario], status: 1 }] }],
      });
    }
    if (req.method === 'GET' && url.pathname === '/proxy/v1/audio') {
      audioHits += 1;
      if (scenario === 'redirect') {
        res.writeHead(302, { location: `http://127.0.0.1:${other.port}/v1/audio?path=stolen` });
        res.end();
        return;
      }
      return sendBytes(res, 200, Buffer.from('ok'));
    }
    res.writeHead(404);
    res.end('not found');
  });
  const root = normalizeMusicUrl('ace-step', `${base}/proxy/release_task`);
  const run = () => generateHttpMusic(
    { provider: 'ace-step', url: root, model: '' }, { prompt: '安全测试' }, new AbortController().signal, () => undefined,
  );
  await assert.rejects(run(), /音频地址无效或不在原服务/);
  scenario = 'path';
  await assert.rejects(run(), /音频地址无效或不在原服务/);
  scenario = 'query';
  await assert.rejects(run(), /音频地址无效或不在原服务/);
  scenario = 'redirect';
  await assert.rejects(run(), /重定向/);
  assert.equal(otherHits.length, 0);
  assert.equal(audioHits, 1);
  assert.equal(releaseHits, 4);
});

test('ACE-Step 失败不自动重提，任务不匹配与错误正文均被检测和脱敏', async t => {
  const secret = 'ace-secret-token-987';
  let releaseHits = 0;
  let queryHits = 0;
  let mode = 'http400';
  const { base } = await startServer(t, (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (req.method === 'POST' && url.pathname === '/fail/release_task') {
      releaseHits += 1;
      if (mode === 'http400') return sendJson(res, 400, { error: `bad key ${secret}` });
      return sendJson(res, 200, { data: { task_id: 'real-task' } });
    }
    if (req.method === 'POST' && url.pathname === '/fail/query_result') {
      queryHits += 1;
      if (mode === 'task2') return sendJson(res, 200, { data: [{ task_id: 'real-task', status: 2, error: `failed ${secret}` }] });
      return sendJson(res, 200, { data: [{ task_id: 'other-task', status: 1, result: '[]' }] });
    }
    res.writeHead(404);
    res.end('not found');
  });
  const root = normalizeMusicUrl('ace-step', `${base}/fail`);
  let starts = 0;
  const run = () => generateHttpMusic(
    { provider: 'ace-step', url: root, model: '', apiKey: secret },
    { prompt: '失败测试' }, new AbortController().signal, () => { starts += 1; },
  );
  await assert.rejects(run(), error => /400/.test(String(error)) && !String(error).includes(secret));
  assert.deepEqual([starts, releaseHits, queryHits], [1, 1, 0]);
  mode = 'mismatch';
  await assert.rejects(run(), /不匹配/);
  assert.deepEqual([starts, releaseHits, queryHits], [2, 2, 1]);
  mode = 'task2';
  await assert.rejects(run(), error => /失败/.test(String(error)) && !String(error).includes(secret));
  assert.deepEqual([starts, releaseHits, queryHits], [3, 3, 2]);
});

test('ACE-Step status=2 无错误正文时提示检查服务日志与模型加载且只提交一次', async t => {
  let starts = 0;
  let releaseHits = 0;
  let queryHits = 0;
  const { base } = await startServer(t, (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (req.method === 'POST' && url.pathname === '/model-fail/release_task') {
      releaseHits += 1;
      return sendJson(res, 200, { data: { task_id: 'model-task' } });
    }
    if (req.method === 'POST' && url.pathname === '/model-fail/query_result') {
      queryHits += 1;
      return sendJson(res, 200, {
        data: [{ task_id: 'model-task', status: 2, result: JSON.stringify([{ status: 2, stage: 'failed' }]) }],
      });
    }
    res.writeHead(404);
    res.end('not found');
  });
  const root = normalizeMusicUrl('ace-step', `${base}/model-fail`);
  await assert.rejects(generateHttpMusic(
    { provider: 'ace-step', url: root, model: '', apiKey: 'ace-key' },
    { prompt: '模型失败测试' }, new AbortController().signal, () => { starts += 1; },
  ), error => /ACE-Step 音乐生成失败，未自动重试/.test(String(error))
    && /服务日志/.test(String(error))
    && /模型是否加载成功/.test(String(error)));
  assert.deepEqual([starts, releaseHits, queryHits], [1, 1, 1]);
});

test('MiniMax 兼容接口按歌词切换、默认模型并隔离已保存设置', async t => {
  const dir = await scratchDir(t);
  const savedKey = 'saved-settings-key-should-never-send';
  await writeFile(join(dir, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: savedKey,
  }));
  const apiKey = 'compatible-custom-key-456';
  const firstAudio = Buffer.from('ID3-minimax-audio-one');
  const secondAudio = Buffer.from('ID3-minimax-audio-two');
  const requests: Array<{ body: Record<string, unknown>; headers: IncomingHttpHeaders }> = [];
  const { base } = await startServer(t, (req, res, body) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (req.method === 'POST' && url.pathname === '/gw/v1/music_generation') {
      requests.push({ body: JSON.parse(body.toString('utf8')) as Record<string, unknown>, headers: req.headers });
      if (requests.length === 1) {
        return sendJson(res, 200, {
          model: 'music-2.6', base_resp: { status_code: 0 },
          data: { status: 2, audio: firstAudio.toString('hex') },
        });
      }
      return sendJson(res, 200, {
        base_resp: { status_code: 0 }, data: { status: 2, audio: secondAudio.toString('hex') },
      });
    }
    res.writeHead(404);
    res.end('not found');
  });
  const root = normalizeMusicUrl('minimax-compatible', `${base}/gw/v1/music_generation/`);
  assert.equal(root, `${base}/gw`);
  let starts = 0;
  const first = await generateHttpMusic(
    { provider: 'minimax-compatible', url: root, model: 'music-2.6', apiKey },
    { prompt: '  轻快电子  ', lyrics: '  你好世界\n再见  ' }, new AbortController().signal, () => { starts += 1; },
  );
  assert.deepEqual(first, firstAudio);
  assert.equal(starts, 1);
  assert.deepEqual(requests[0].body, {
    model: 'music-2.6', prompt: '轻快电子', is_instrumental: false, stream: false, output_format: 'hex',
    audio_setting: { sample_rate: 44100, bitrate: 128000, format: 'mp3' }, lyrics: '你好世界\n再见',
  });
  assert.equal(requests[0].headers.authorization, `Bearer ${apiKey}`);
  assert.ok(!JSON.stringify(requests[0]).includes(savedKey));
  const second = await generateHttpMusic(
    { provider: 'minimax-compatible', url: root, model: '' },
    { prompt: '纯音乐' }, new AbortController().signal, () => { starts += 1; },
  );
  assert.deepEqual(second, secondAudio);
  assert.equal(starts, 2);
  assert.deepEqual(requests[1].body, {
    model: 'music-2.6', prompt: '纯音乐', is_instrumental: true, stream: false, output_format: 'hex',
    audio_setting: { sample_rate: 44100, bitrate: 128000, format: 'mp3' },
  });
  assert.ok(!('lyrics' in requests[1].body));
  assert.equal(requests[1].headers.authorization, undefined);
});

test('MiniMax 兼容接口拒绝异常、不完整、模型不匹配、超大和重定向响应', async t => {
  const secret = 'compatible-secret-xyz';
  const audioHex = Buffer.from('valid-audio').toString('hex');
  const otherHits: string[] = [];
  const other = await startServer(t, (req, res) => {
    otherHits.push(req.url ?? '');
    sendBytes(res, 200, Buffer.from('should-not-follow'));
  });
  const plans: Array<{ status?: number; headers?: Record<string, string>; body: string }> = [
    { body: JSON.stringify({ base_resp: { status_code: 1004, status_msg: `bad ${secret}` }, data: { status: 2, audio: audioHex } }) },
    { body: JSON.stringify({ base_resp: { status_code: 0 }, data: { status: 1, audio: audioHex } }) },
    { body: JSON.stringify({ base_resp: { status_code: 0 }, data: { status: 2, audio: 'abc' } }) },
    { body: JSON.stringify({ base_resp: { status_code: 0 }, data: { status: 2, audio: 'zz' } }) },
    { body: JSON.stringify({ model: 'other-model', base_resp: { status_code: 0 }, data: { status: 2, audio: audioHex } }) },
    { body: JSON.stringify({ base_resp: { status_code: 0 }, data: { status: 2 } }) },
    { body: 'not-json' },
    { status: 400, body: JSON.stringify({ error: `bad key ${secret}` }) },
    { headers: { 'content-length': '25000001' }, body: '{}' },
    { status: 302, headers: { location: `http://127.0.0.1:${other.port}/v1/music_generation` }, body: '' },
  ];
  let calls = 0;
  let starts = 0;
  const { base } = await startServer(t, (req, res) => {
    calls += 1;
    const plan = plans.shift();
    if (!plan) {
      res.writeHead(500);
      res.end('unexpected request');
      return;
    }
    res.writeHead(plan.status ?? 200, { 'content-type': 'application/json', ...plan.headers });
    res.end(plan.body);
  });
  const root = normalizeMusicUrl('minimax-compatible', `${base}/v1/music_generation`);
  const run = () => generateHttpMusic(
    { provider: 'minimax-compatible', url: root, model: 'music-2.6', apiKey: secret },
    { prompt: '失败路径' }, new AbortController().signal, () => { starts += 1; },
  );
  await assert.rejects(run(), error => /1004|凭据/.test(String(error)) && !String(error).includes(secret));
  await assert.rejects(run(), /完整音乐/);
  await assert.rejects(run(), /完整音乐/);
  await assert.rejects(run(), /完整音乐/);
  await assert.rejects(run(), /模型与请求不符/);
  await assert.rejects(run(), /完整音乐/);
  await assert.rejects(run(), /无法解析/);
  await assert.rejects(run(), error => /400/.test(String(error)) && !String(error).includes(secret));
  await assert.rejects(run(), /响应过大/);
  await assert.rejects(run(), /重定向/);
  assert.equal(calls, 10);
  assert.equal(starts, 10);
  assert.equal(otherHits.length, 0);
});

test('非法描述、歌词、模型、密钥和地址在请求前被拒绝', async t => {
  let hits = 0;
  let starts = 0;
  const { base } = await startServer(t, (req, res) => {
    hits += 1;
    res.writeHead(500);
    res.end('unexpected request');
  });
  const root = normalizeMusicUrl('ace-step', base);
  const signal = new AbortController().signal;
  const start = () => { starts += 1; };
  await assert.rejects(generateHttpMusic(
    { provider: 'ace-step', url: root, model: '' }, { prompt: '   ' }, signal, start,
  ), /音乐描述/);
  await assert.rejects(generateHttpMusic(
    { provider: 'ace-step', url: root, model: '' }, { prompt: '有效', lyrics: '  ' }, signal, start,
  ), /歌词/);
  await assert.rejects(generateHttpMusic(
    { provider: 'ace-step', url: root, model: 'bad model' }, { prompt: '有效' }, signal, start,
  ), /模型名/);
  await assert.rejects(generateHttpMusic(
    { provider: 'ace-step', url: root, model: 'sk-secret' }, { prompt: '有效' }, signal, start,
  ), /疑似密钥/);
  await assert.rejects(generateHttpMusic(
    { provider: 'ace-step', url: root, model: '', apiKey: 'bad\nkey' }, { prompt: '有效' }, signal, start,
  ), /密钥/);
  await assert.rejects(generateHttpMusic(
    { provider: 'minimax-compatible', url: 'http://user:pass@127.0.0.1:1/v1', model: 'music-2.6' },
    { prompt: '有效' }, signal, start,
  ), /地址/);
  assert.deepEqual([hits, starts], [0, 0]);
});

test('取消信号在提交前及轮询等待期间生效且不重复提交', async t => {
  let releaseHits = 0;
  let queryHits = 0;
  let controller: AbortController | undefined;
  const { base } = await startServer(t, (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (req.method === 'POST' && url.pathname === '/cancel/release_task') {
      releaseHits += 1;
      return sendJson(res, 200, { data: { task_id: 'wait-task' } });
    }
    if (req.method === 'POST' && url.pathname === '/cancel/query_result') {
      queryHits += 1;
      if (queryHits === 1) setTimeout(() => controller?.abort(), 30);
      return sendJson(res, 200, { data: [{ task_id: 'wait-task', status: 0 }] });
    }
    res.writeHead(404);
    res.end('not found');
  });
  const root = normalizeMusicUrl('ace-step', `${base}/cancel`);
  const preAborted = new AbortController();
  preAborted.abort();
  let starts = 0;
  await assert.rejects(generateHttpMusic(
    { provider: 'ace-step', url: root, model: '' }, { prompt: '已取消' }, preAborted.signal, () => { starts += 1; },
  ), /取消/);
  assert.deepEqual([starts, releaseHits, queryHits], [0, 0, 0]);
  controller = new AbortController();
  const startedAt = Date.now();
  await assert.rejects(generateHttpMusic(
    { provider: 'ace-step', url: root, model: '' }, { prompt: '轮询取消' }, controller.signal, () => { starts += 1; },
  ), /取消/);
  assert.ok(Date.now() - startedAt < 800);
  assert.deepEqual([starts, releaseHits, queryHits], [1, 1, 1]);
});
