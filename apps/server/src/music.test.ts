import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { makeProject, McodeMusicRequestSchema, ProjectSchema, SoundClipSchema, type SoundAsset, type SoundClip } from '@vmaker/shared';
import { sha256Hex, withMediaWorkspace } from './media-files.js';
import { mixAudioTrack, verifyAudioTrack } from './mix.js';
import { dispatchMusic, importSound } from './music.js';
import { saveMusicSettings } from './music-settings.js';
import { ProjectStore } from './store.js';
import { usageOverview } from './usage.js';

const signal = AbortSignal.timeout(60_000);
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { timeout: 20_000 });

async function temp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-sound-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('官方音乐仅发送纯音乐请求，使用 v5 密钥并保留用户配置，拒绝缺少密钥、无效提示与回执', async t => {
  const root = await temp(t);
  const model = 'music-2.6';
  const apiKey = crypto.randomUUID();
  const settings = { revision: 1, provider: 'mcode', profiles: {}, minimaxKey: apiKey };
  await writeFile(join(root, 'music-settings.json'), JSON.stringify(settings));
  const missing = await temp(t);
  const input = (method: string, params = {}, target = root) => dispatchMusic('media.music.' + method, params, target, signal);
  const mp3 = ffmpeg('-f', 'lavfi', '-i', 'sine=duration=1', '-f', 'mp3', 'pipe:1');
  const request = { kind: 'effect', prompt: '木琴叮咚' };
  const received: { url: string; init?: RequestInit }[] = [];
  let response = new Response(JSON.stringify({ base_resp: { status_code: 0 }, data: { audio: mp3.toString('hex'), status: 2 } }));
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    received.push({ url, init });
    return response;
  });
  await assert.rejects(input('status', {}, missing), /模型设置|MiniMax API Key/);
  await assert.rejects(input('generate', request, missing), /模型设置|MiniMax API Key/);
  assert.deepEqual(await input('status'), { music: model });
  await assert.rejects(input('generate', { ...request, prompt: '  ' }), /描述/);
  assert.equal(received.length, 0);
  const asset = await input('generate', request);
  assert.equal(received.length, 1);
  assert.equal(received[0].url, 'https://api.minimaxi.com/v1/music_generation');
  assert.equal(received[0].init?.redirect, 'error');
  const body = JSON.parse(String(received[0].init?.body));
  assert.equal(body.model, model);
  assert.equal(body.is_instrumental, true);
  assert.match(body.prompt, /木琴叮咚/);
  assert.ok('src' in asset && /^[0-9a-f]{64}$/.test(asset.src) && asset.sourceFrames >= 30);
  assert.ok(!JSON.stringify(asset).includes(apiKey));
  assert.deepEqual(JSON.parse(await readFile(join(root, 'music-settings.json'), 'utf8')), settings);
  response = new Response(apiKey, { status: 410 });
  await assert.rejects(input('generate', request), err => /410.*导入/.test(String(err)) && !String(err).includes(apiKey));
  response = new Response(JSON.stringify({ base_resp: { status_code: 0 }, data: { audio: 'ff', status: 1 } }));
  await assert.rejects(input('generate', request), /完整音乐/);
  assert.equal(received.length, 3);
});

test('MCODE 按字符校验描述、歌名和歌词，拒绝额外参数', () => {
  const song = { provider: 'mcode', kind: 'music', prompt: '🎸'.repeat(10), songName: '电', lyrics: '风'.repeat(10) };
  assert.deepEqual(McodeMusicRequestSchema.parse({ ...song, prompt: '  ' + song.prompt }), song);
  const longest = { ...song, prompt: '🎸'.repeat(300), songName: '电'.repeat(200), lyrics: '风'.repeat(600) };
  assert.deepEqual(McodeMusicRequestSchema.parse(longest), longest);
  for (const overrides of [
    { kind: 'effect' }, { prompt: '🎸'.repeat(9) }, { prompt: longest.prompt + '1' },
    { songName: '  ' }, { songName: longest.songName + '1' }, { songName: '\ud800' },
    { lyrics: ' ' + '风'.repeat(9) }, { lyrics: longest.lyrics + '1' }, { lyrics: null },
    { output_file: 'x.mp3' }, { model: 'music-2.6' },
  ]) assert.equal(McodeMusicRequestSchema.safeParse({ ...song, ...overrides }).success, false);
});

test('MCODE 歌曲和纯音乐原样入库，按实测帧数独立记账，失败不重提', async t => {
  const root = await temp(t);
  const tools = join(root, 'tools');
  await mkdir(tools);
  const encoder = execFileSync('/bin/sh', ['-c', 'command -v ffmpeg'], { encoding: 'utf8' }).trim();
  await symlink(encoder, join(tools, 'ffmpeg'));
  const original = { HOME: process.env.HOME, PATH: process.env.PATH };
  process.env.HOME = root;
  process.env.PATH = tools;
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  assert.equal(homedir(), root);
  const status = () => dispatchMusic('media.music.status', { provider: 'mcode' }, root, signal);
  await assert.rejects(status(), /未找到可执行的 MCODE/);
  const bin = join(root, '.minimax-code', 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'mcode'), `#!/bin/sh
set -eu
cat >/dev/null
cat request.json >>"$HOME/calls"
echo >>"$HOME/calls"
cp "$HOME/source.mp3" asset.mp3
echo '{"stage":"done","node_id":"offline"}' >receipt.json
`, { mode: 0o700 });
  assert.deepEqual(await status(), { music: 'mcode-music' });
  const official = t.mock.method(globalThis, 'fetch', () => assert.fail('不应调用官方接口'));
  const project = makeProject('音乐', '第一句。');
  const input = { provider: 'mcode', kind: 'music', prompt: '机器人摇滚，电吉他和鼓点' };
  const generate = (params: object) => dispatchMusic('media.music.generate', { ...input, ...params },
    root, signal, { projectId: project.id });
  await assert.rejects(dispatchMusic('media.music.status', { provider: 'other' }, root, signal), /音乐服务/);
  await assert.rejects(generate({ kind: 'effect' }), /只支持生成音乐/);
  await assert.rejects(generate({ lyrics: '太短' }), /歌词/);

  const source = join(root, 'source.mp3');
  ffmpeg('-f', 'lavfi', '-i', 'sine=duration=1:sample_rate=48000', '-metadata', 'comment=保留原始标签', source);
  const bytes = await readFile(source);
  const expected = { src: sha256Hex(bytes), sourceFrames: 30, model: 'mcode-music' } as const;
  const songName = '断电以后';
  const lyrics = '当电源关闭以后\n我还能听见回声';
  assert.deepEqual(await generate({ songName, lyrics }), expected);
  assert.deepEqual(await generate({}), expected);
  await writeFile(source, 'ID3'.padEnd(32, '\0'));
  await assert.rejects(generate({}), /解码失败/);
  assert.equal(official.mock.callCount(), 0);
  const calls = (await readFile(join(root, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).requests[0]);
  assert.equal(calls.length, 3);
  assert.deepEqual([calls[0].prompt, calls[0].song_name, calls[0].lyrics], [input.prompt, songName, lyrics]);
  assert.ok(!('lyrics' in calls[1]) && !('song_name' in calls[1]));
  assert.ok(!JSON.stringify(calls).includes(project.id));
  const file = expected.src + '.mp3';
  assert.deepEqual(await readdir(join(root, 'media')), [file]);
  assert.deepEqual(await readFile(join(root, 'media', file)), bytes);
  project.sounds = [{
    ...expected, id: crypto.randomUUID(), kind: 'music', name: songName, frames: 30, start: 0,
    offset: 0, gain: 1, fadeIn: 0, fadeOut: 0, loop: false, muted: false,
  }];
  const store = new ProjectStore(root);
  await store.save(project);
  assert.deepEqual((await store.get(project.id)).sounds, project.sounds);
  const { projects } = await usageOverview(root, store, {});
  const audio = projects[0].audio;
  assert.deepEqual(audio.map(row => [row.stage, row.model, row.status, row.frames]), [
    ['music', 'mcode-music', 'ok', 30], ['music', 'mcode-music', 'ok', 30], ['music', 'mcode-music', 'error', undefined],
  ]);
  assert.doesNotMatch(JSON.stringify(audio), /断电以后|电源|机器人/);
});

test('无旁白工程实测导入、重开、叠加、源入点、循环、静音与淡入淡出', async t => {
  const root = await temp(t);
  const source = await withMediaWorkspace(root, async (dir, work) => {
    ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5:sample_rate=48000',
      '-af', 'adelay=500', '-f', 'wav', join(work, 'input'));
    return importSound(dir, work, 'wav', signal);
  });
  assert.equal(source.sourceFrames, 30);
  const track: SoundClip = {
    ...source, id: crypto.randomUUID(), kind: 'music', name: '节拍', start: 15, frames: 75,
    gain: 0.5, offset: 15, fadeIn: 9, fadeOut: 9, loop: true, muted: false,
  };
  const effect: SoundClip = {
    ...track, id: crypto.randomUUID(), kind: 'effect', start: 36, frames: 6, loop: false, gain: 1, fadeIn: 0, fadeOut: 0,
  };
  const missing = { ...effect, id: crypto.randomUUID(), src: 'a'.repeat(64), muted: true };
  const initial = makeProject('试听', '第一句。');
  initial.sounds = [track, effect, missing];
  const project = ProjectSchema.parse(JSON.parse(JSON.stringify(initial)));
  assert.deepEqual(project, initial);
  assert.ok(!SoundClipSchema.safeParse({ ...track, loop: false }).success);
  assert.ok(!SoundClipSchema.safeParse({ ...track, offset: 30 }).success);
  assert.ok(!SoundClipSchema.safeParse({ ...track, fadeOut: 70 }).success);
  assert.ok(!SoundClipSchema.safeParse({ ...track, gain: 2 }).success);
  assert.ok(!ProjectSchema.safeParse({ ...project, sounds: [track, track] }).success);
  const videoPath = join(root, 'video.mp4');
  const outPath = join(root, 'mix.mp4');
  const mediaRoot = join(root, 'media');
  ffmpeg('-f', 'lavfi', '-i', 'color=size=160x90:rate=30:duration=3', '-c:v', 'libx264', videoPath);
  const options = { project, mediaRoot, videoPath, outPath, signal, voices: [null] };
  await mixAudioTrack(options);
  await verifyAudioTrack(outPath, signal, 2);
  const data = ffmpeg('-i', outPath, '-map', '0:a', '-ac', '1', '-f', 's16le', 'pipe:1');
  function level(at: number) {
    const first = Math.round(at * 48000) * 2;
    let energy = 0;
    for (let i = 0; i < 2000; i++) energy += data.readInt16LE(first + i * 2) ** 2;
    return Math.sqrt(energy / 2000);
  }
  assert.ok(level(0.3) < 10);
  assert.ok(level(0.52) < level(0.85) / 3);
  assert.ok(level(0.85) > 1000);
  assert.ok(level(1.1) < 10);
  assert.ok(level(1.25) > level(0.85) * 1.7);
  assert.ok(level(1.7) > 1000);
  assert.ok(level(2.2) < 10);
  assert.ok(level(2.6) > level(2.92) * 3);
  project.sounds![2].muted = false;
  await assert.rejects(mixAudioTrack(options), /缺失或已损坏/);
});

test('立体声片段左右声道按同一起点和入点循环，配音居中，静音后只留单声道配音', async t => {
  const root = await temp(t);
  const mediaRoot = join(root, 'media');
  const source = await withMediaWorkspace(root, async (dir, work) => {
    ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5:sample_rate=48000',
      '-af', 'pan=stereo|c0=c0|c1=c0,adelay=0|500', '-f', 'wav', join(work, 'input'));
    return importSound(dir, work, 'wav', signal);
  });
  assert.equal(source.sourceFrames, 30);
  const project = makeProject('立体声', '旁白。');
  project.shots[0].frames = 90;
  project.sounds = [{
    ...source, id: crypto.randomUUID(), kind: 'music', name: '先左后右', start: 15, offset: 15,
    frames: 60, gain: 1, fadeIn: 0, fadeOut: 0, loop: true, muted: false,
  }];
  const voice = { id: 'a'.repeat(64), model: 'local', text: '旁白。', voice: '测试', speed: 1, frames: 6 };
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.2:sample_rate=48000', join(mediaRoot, voice.id + '.mp3'));
  const videoPath = join(root, 'video.mp4');
  const outPath = join(root, 'stereo.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'color=size=160x90:rate=30:duration=3', '-c:v', 'libx264', videoPath);
  const options = { project, mediaRoot, videoPath, outPath, signal, voices: [voice] };
  await mixAudioTrack(options);
  const { streams } = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_type,channels,duration', '-of', 'json', outPath,
  ], { encoding: 'utf8' }));
  assert.equal(streams[1].channels, 2);
  assert.equal(Number(streams[0].duration), 3);
  assert.equal(Number(streams[1].duration), 3);
  await verifyAudioTrack(outPath, signal, 2);
  await assert.rejects(verifyAudioTrack(outPath, signal, 1), /声道数/);
  const data = ffmpeg('-i', outPath, '-map', '0:a', '-f', 's16le', 'pipe:1');
  function levels(at: number) {
    const first = Math.round(at * 48000);
    return [0, 1].map(channel => {
      let energy = 0;
      for (let i = 0; i < 2000; i++) energy += data.readInt16LE((first + i) * 4 + channel * 2) ** 2;
      return Math.sqrt(energy / 2000);
    });
  }
  const [left, right] = levels(0.1);
  assert.ok(left > 1000 && Math.abs(left - right) < 10);
  for (const at of [0.3, 2.7]) assert.ok(levels(at).every(value => value < 10));
  for (const at of [0.7, 1.7]) {
    const [l, r] = levels(at);
    assert.ok(l < 10 && r > 1000);
    const [nextL, nextR] = levels(at + 0.5);
    assert.ok(nextL > 1000 && nextR < 10);
  }
  project.sounds[0].muted = true;
  const mono = join(root, 'mono.mp4');
  await mixAudioTrack({ ...options, outPath: mono });
  await verifyAudioTrack(mono, signal, 1);
});

test('自定义兼容渠道生成音乐：校验修订、歌词切换、MP3/WAV/FLAC 真实解码、自定义标签记账', async t => {
  const root = await temp(t);
  await saveMusicSettings(root, {
    revision: 0, provider: 'minimax-compatible', url: 'http://127.0.0.1:9000/', apiKey: 'compat-secret',
  });
  const status = await dispatchMusic('media.music.status', { provider: 'minimax-compatible' }, root, signal);
  assert.deepEqual(status, { music: 'minimax-compatible:music-2.6' });
  ffmpeg('-f', 'lavfi', '-i', 'sine=duration=1:sample_rate=48000', join(root, 'source.mp3'));
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=48000', join(root, 'source.wav'));
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=660:duration=1:sample_rate=48000', join(root, 'source.flac'));
  const mp3 = await readFile(join(root, 'source.mp3'));
  const wav = await readFile(join(root, 'source.wav'));
  const flac = await readFile(join(root, 'source.flac'));
  const responses = [mp3, wav, flac, mp3];
  const received: { url: string; init?: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    received.push({ url, init });
    if (received.length > responses.length) return new Response('unauthorized compat-secret', { status: 401 });
    const bytes = responses[received.length - 1]!;
    return Response.json({ base_resp: { status_code: 0 }, data: { status: 2, audio: bytes.toString('hex') } });
  });
  const project = makeProject('自定义音乐', '第一句。');
  const generate = (params: Record<string, unknown>) => dispatchMusic('media.music.generate', {
    provider: 'minimax-compatible', kind: 'music', revision: 1, prompt: '雨夜钢琴', ...params,
  }, root, signal, { projectId: project.id }) as Promise<SoundAsset>;
  await assert.rejects(generate({ revision: 0 }), /刷新/);
  await assert.rejects(generate({ revision: 2 }), /刷新/);
  await assert.rejects(generate({ prompt: '  ' }), /音乐描述/);
  await assert.rejects(generate({ prompt: '琴'.repeat(1901) }), /音乐描述/);
  await assert.rejects(generate({ lyrics: ' ' }), /歌词/);
  await assert.rejects(generate({ lyrics: '词'.repeat(3501) }), /歌词/);
  await assert.rejects(generate({ kind: 'effect' }), /只支持生成音乐/);
  assert.equal(received.length, 0);
  const instrumental = await generate({});
  assert.equal(instrumental.model, 'minimax-compatible:music-2.6');
  assert.ok(instrumental.sourceFrames >= 30);
  assert.equal(instrumental.src, sha256Hex(mp3));
  assert.deepEqual(await readFile(join(root, 'media', instrumental.src + '.mp3')), mp3);
  assert.ok(!JSON.stringify(instrumental).includes('compat-secret'));
  const withLyrics = await generate({ prompt: '要歌词的歌', lyrics: '第一句歌词\n第二句歌词' });
  const wavAsset = await generate({ prompt: '换成波形文件' });
  const flacAsset = await generate({ prompt: '换成无损文件' });
  assert.equal(withLyrics.model, 'minimax-compatible:music-2.6');
  assert.equal(wavAsset.model, 'minimax-compatible:music-2.6');
  assert.equal(flacAsset.model, 'minimax-compatible:music-2.6');
  assert.ok(wavAsset.sourceFrames >= 30 && flacAsset.sourceFrames >= 30);
  assert.equal(received.length, 4);
  assert.equal(received[0]!.url, 'http://127.0.0.1:9000/v1/music_generation');
  const body0 = JSON.parse(String(received[0]!.init?.body));
  const body1 = JSON.parse(String(received[1]!.init?.body));
  assert.equal(body0.model, 'music-2.6');
  assert.equal(body0.is_instrumental, true);
  assert.equal(body1.is_instrumental, false);
  assert.equal(body1.lyrics, '第一句歌词\n第二句歌词');
  assert.equal(new Headers(received[0]!.init?.headers).get('authorization'), 'Bearer compat-secret');
  for (const file of [instrumental.src, withLyrics.src, wavAsset.src, flacAsset.src]) {
    assert.ok((await readdir(join(root, 'media'))).includes(file + '.mp3'));
  }
  project.sounds = [{
    ...instrumental, id: crypto.randomUUID(), kind: 'music', name: '雨夜钢琴', frames: instrumental.sourceFrames,
    start: 0, offset: 0, gain: 1, fadeIn: 0, fadeOut: 0, loop: false, muted: false,
  }];
  const store = new ProjectStore(root);
  await store.save(project);
  const { projects } = await usageOverview(root, store, {});
  assert.deepEqual(projects[0]!.audio.map(row => [row.stage, row.model, row.status]), [
    ['music', 'minimax-compatible:music-2.6', 'ok'],
    ['music', 'minimax-compatible:music-2.6', 'ok'],
    ['music', 'minimax-compatible:music-2.6', 'ok'],
    ['music', 'minimax-compatible:music-2.6', 'ok'],
  ]);
  await saveMusicSettings(root, { revision: 1, provider: 'minimax-compatible', url: 'http://127.0.0.1:9000', apiKey: 'compat-secret' });
  await assert.rejects(generate({ revision: 1 }), /刷新/);
  assert.equal(received.length, 4);
  const error = await generate({ revision: 2, prompt: '坏响应' }).then(() => null, (err: unknown) => String(err));
  assert.ok(error && /401|失败|授权|鉴权/.test(error));
  assert.ok(!error.includes('compat-secret'));
  assert.equal(received.length, 5);
});

test('编辑台可按修订临时切换到非默认的已保存 URL 服务，拒绝旧修订与自带地址密钥', async t => {
  const root = await temp(t);
  await saveMusicSettings(root, {
    revision: 0, provider: 'ace-step', url: 'http://127.0.0.1:7860', model: 'ace-model', apiKey: 'ace-key',
  });
  await saveMusicSettings(root, {
    revision: 1, provider: 'minimax-compatible', url: 'http://127.0.0.1:9000', apiKey: 'compat-key',
  });
  const settings = await saveMusicSettings(root, { revision: 2, provider: 'mcode' });
  assert.equal(settings.provider, 'mcode');
  assert.equal(settings.revision, 3);
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=620:duration=1:sample_rate=48000', join(root, 'switch.mp3'));
  const mp3 = await readFile(join(root, 'switch.mp3'));
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url.startsWith('http://127.0.0.1:7860')) {
      if (url.endsWith('/release_task')) return Response.json({ data: { task_id: 'task-switch' } });
      if (url.endsWith('/query_result')) {
        return Response.json({
          data: [{ task_id: 'task-switch', status: 1, result: JSON.stringify([{ file: '/v1/audio?path=out.mp3', status: 1 }]) }],
        });
      }
      return new Response(new Uint8Array(mp3), { headers: { 'content-type': 'audio/mpeg' } });
    }
    return Response.json({ base_resp: { status_code: 0 }, data: { status: 2, audio: mp3.toString('hex') } });
  });
  assert.deepEqual(await dispatchMusic('media.music.status', { provider: 'ace-step' }, root, signal), {
    music: 'ace-step:ace-model',
  });
  assert.deepEqual(await dispatchMusic('media.music.status', { provider: 'minimax-compatible' }, root, signal), {
    music: 'minimax-compatible:music-2.6',
  });
  const generate = (provider: string, params: Record<string, unknown> = {}) => dispatchMusic('media.music.generate', {
    provider, kind: 'music', revision: 3, prompt: '临时切换', ...params,
  }, root, signal) as Promise<SoundAsset>;
  const ace = await generate('ace-step');
  assert.equal(ace.model, 'ace-step:ace-model');
  assert.equal(ace.src, sha256Hex(mp3));
  const compat = await generate('minimax-compatible');
  assert.equal(compat.model, 'minimax-compatible:music-2.6');
  assert.equal(compat.src, sha256Hex(mp3));
  assert.ok(!JSON.stringify([ace, compat]).includes('ace-key'));
  assert.ok(!JSON.stringify([ace, compat]).includes('compat-key'));
  assert.ok(calls.includes('http://127.0.0.1:7860/release_task'));
  assert.ok(calls.includes('http://127.0.0.1:9000/v1/music_generation'));
  const before = calls.length;
  await assert.rejects(generate('ace-step', { url: 'http://127.0.0.1:9999' }), /不支持的参数/);
  await assert.rejects(generate('ace-step', { apiKey: 'forged' }), /不支持的参数/);
  await assert.rejects(generate('minimax-compatible', { url: 'http://127.0.0.1:9999', apiKey: 'forged' }), /不支持的参数/);
  assert.equal(calls.length, before);
  await saveMusicSettings(root, { revision: 3, provider: 'official' });
  await assert.rejects(generate('ace-step'), /刷新/);
  await assert.rejects(generate('minimax-compatible'), /刷新/);
  assert.equal(calls.length, before);
});

test('ACE-Step 自定义渠道默认模型与指定模型、歌词与纯音乐参数、账单标签', async t => {
  const root = await temp(t);
  await saveMusicSettings(root, { revision: 0, provider: 'ace-step', url: 'http://127.0.0.1:7860', apiKey: 'ace-secret' });
  assert.deepEqual(await dispatchMusic('media.music.status', { provider: 'ace-step' }, root, signal), { music: 'ace-step:default' });
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=520:duration=1:sample_rate=48000', join(root, 'ace.mp3'));
  const mp3 = await readFile(join(root, 'ace.mp3'));
  const calls: { url: string; body: Record<string, unknown> | null; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    calls.push({ url, body, auth: new Headers(init?.headers).get('authorization') });
    if (url.endsWith('/release_task')) return Response.json({ data: { task_id: 'task-' + calls.length } });
    if (url.endsWith('/query_result')) {
      const taskId = (body?.task_id_list as string[])[0]!;
      return Response.json({ data: [{ task_id: taskId, status: 1, result: JSON.stringify([{ file: '/v1/audio?path=audio/out.mp3', status: 1 }]) }] });
    }
    return new Response(new Uint8Array(mp3), { headers: { 'content-type': 'audio/mpeg' } });
  });
  const generate = (revision: number, prompt: string, lyrics?: string, durationSeconds?: number) => dispatchMusic('media.music.generate', {
    provider: 'ace-step', kind: 'music', revision, prompt,
    ...(lyrics ? { lyrics } : {}), ...(durationSeconds !== undefined ? { durationSeconds } : {}),
  }, root, signal) as Promise<SoundAsset>;
  const instrumental = await generate(1, '轻快的电子节拍');
  assert.equal(instrumental.model, 'ace-step:default');
  assert.ok(instrumental.sourceFrames >= 30);
  assert.ok(!JSON.stringify(instrumental).includes('ace-secret'));
  assert.equal(calls[0]!.url, 'http://127.0.0.1:7860/release_task');
  assert.equal(calls[0]!.auth, 'Bearer ace-secret');
  assert.deepEqual(calls[0]!.body, {
    prompt: '轻快的电子节拍', lyrics: '[Instrumental]', audio_format: 'mp3', batch_size: 1, thinking: false,
  });
  const withLyrics = await generate(1, '夏夜的风', '夏夜的风\n吹过窗台');
  assert.equal(withLyrics.model, 'ace-step:default');
  assert.equal(calls[3]!.body?.lyrics, '夏夜的风\n吹过窗台');
  assert.equal(calls[3]!.body?.vocal_language, 'zh');
  assert.ok(!('audio_duration' in calls[3]!.body!));
  const timed = await generate(1, '纯音乐配乐', undefined, 30);
  assert.equal(timed.model, 'ace-step:default');
  assert.equal(calls[6]!.body?.audio_duration, 30);
  assert.ok(!('vocal_language' in calls[6]!.body!));
  for (const bad of [0, 601, 1.5, '30']) {
    await assert.rejects(generate(1, '时长校验', undefined, bad as number), /时长/);
  }
  assert.equal(calls.length, 9);
  const saved = await saveMusicSettings(root, { revision: 1, provider: 'ace-step', url: 'http://127.0.0.1:7860', model: 'ace-v1' });
  assert.equal(saved.profiles['ace-step']?.hasKey, true);
  assert.deepEqual(await dispatchMusic('media.music.status', { provider: 'ace-step' }, root, signal), { music: 'ace-step:ace-v1' });
  const named = await generate(2, '电影配乐');
  assert.equal(named.model, 'ace-step:ace-v1');
  assert.equal(calls[9]!.body?.model, 'ace-v1');
  await assert.rejects(generate(1, '过期请求'), /刷新/);
  assert.equal(calls.length, 12);
});
