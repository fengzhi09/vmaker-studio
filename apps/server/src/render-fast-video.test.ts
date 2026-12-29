import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeProject, type Project, type Shot } from '@vmaker/shared';
import { sha256Hex } from './media-files.js';
import { renderMp4 } from './render.js';
import {
  FAST_VIDEO_HEIGHT,
  FAST_VIDEO_WIDTH,
  fastVideoFfmpegArgs,
  hasStaticShotText,
  isExactLocalVideoSource,
  isLocalFastVideoShot,
  JpegStreamParser,
} from './render-fast-video.js';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

function ffmpeg(...args: string[]): Buffer {
  return execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
}

function shotWithLocalVideo(frames = 30): Shot {
  const project = makeProject('快路径', '测试。');
  const shot = project.shots[0];
  shot.frames = frames;
  shot.form = 'animation';
  shot.placed = {
    ...shot.placed,
    animation: { id: 'a'.repeat(64), frames, model: 'local', prompt: '三维导演' },
  };
  return shot;
}

function makeProbe(overrides: Record<string, unknown> = {}, formatDuration: unknown = '1.000000') {
  return {
    streams: [{
      codec_name: 'h264',
      pix_fmt: 'yuv420p',
      width: FAST_VIDEO_WIDTH,
      height: FAST_VIDEO_HEIGHT,
      r_frame_rate: '30/1',
      avg_frame_rate: '30/1',
      nb_frames: '30',
      duration: '1.000000',
      sample_aspect_ratio: '1:1',
      ...overrides,
    }],
    format: { duration: formatDuration },
  };
}

test('仅无转场、无叠加、帧数匹配且文字静态的本地视频镜头走快路径', () => {
  const base = shotWithLocalVideo(30);
  assert.equal(isLocalFastVideoShot(base), true);
  assert.equal(hasStaticShotText(base), true);

  const withAnimation = (field: string, value: unknown) => ({
    ...base,
    placed: { ...base.placed, animation: { ...base.placed.animation!, [field]: value } },
  }) as Shot;
  assert.equal(isLocalFastVideoShot(withAnimation('live', true)), false);
  assert.equal(isLocalFastVideoShot(withAnimation('model', 'remote')), false);
  assert.equal(isLocalFastVideoShot(withAnimation('frames', 31)), false);
  assert.equal(isLocalFastVideoShot({ ...base, frames: 29 }), false);

  assert.equal(isLocalFastVideoShot({
    ...base, placed: { ...base.placed, image: { id: 'b'.repeat(64), prompt: '静帧', model: 'local' } },
  }), false);
  const motion = { ...base, motion: { layers: [] } } as Shot;
  assert.equal(isLocalFastVideoShot(motion), false);
  assert.equal(isLocalFastVideoShot(base, { ...base, motion: { transition: { kind: 'dissolve', frames: 4 } } } as Shot), false);
  assert.equal(isLocalFastVideoShot({ ...base, models3d: [{}] } as unknown as Shot), false);

  const textShot = (text: Shot['text']) => ({ ...base, text }) as Shot;
  assert.equal(isLocalFastVideoShot(textShot({ title: { start: 0, end: 30 }, caption: { start: 0, end: 30 } })), true);
  assert.equal(isLocalFastVideoShot(textShot({ title: { start: 0, end: 30, enter: 'none', exit: 'none' } })), true);
  assert.equal(isLocalFastVideoShot(textShot({ title: { start: 1, end: 30 } })), false);
  assert.equal(isLocalFastVideoShot(textShot({ title: { start: 0, end: 29 } })), false);
  assert.equal(isLocalFastVideoShot(textShot({ title: { start: 0, end: 30, enter: 'fade' } })), false);
  assert.equal(isLocalFastVideoShot(textShot({ title: { start: 0, end: 30, exit: 'wipe' } })), false);
  assert.equal(isLocalFastVideoShot(textShot({ caption: { start: 0, end: 30, enter: 'typewriter' } })), false);
  assert.equal(isLocalFastVideoShot(textShot({ caption: { hidden: true, enter: 'fade' } })), true);
  assert.equal(isLocalFastVideoShot(textShot({
    layers: [{ id: '00000000-0000-4000-8000-000000000001', text: '浮层', x: 50, y: 50, style: { start: 4, end: 30 } }],
  })), false);
  assert.equal(isLocalFastVideoShot(textShot({
    layers: [{ id: '00000000-0000-4000-8000-000000000002', text: '浮层', x: 50, y: 50 }],
  })), true);
  const plain = { ...base, placed: { ...base.placed, title: '', caption: '' } } as Shot;
  assert.equal(isLocalFastVideoShot({ ...plain, text: { title: { enter: 'fade' } } }), true);
});

test('源视频规格探测仅在精确 1280×720@30fps 固定帧数时放行', () => {
  assert.equal(isExactLocalVideoSource(makeProbe(), 30), true);
  assert.equal(isExactLocalVideoSource(makeProbe({ sample_aspect_ratio: undefined }), 30), true);
  assert.equal(isExactLocalVideoSource(makeProbe({ sample_aspect_ratio: '0:1' }), 30), true);
  assert.equal(isExactLocalVideoSource(makeProbe({ codec_name: 'hevc' }), 30), false);
  assert.equal(isExactLocalVideoSource(makeProbe({ pix_fmt: 'yuv444p' }), 30), false);
  assert.equal(isExactLocalVideoSource(makeProbe({ width: 1920, height: 1080 }), 30), false);
  assert.equal(isExactLocalVideoSource(makeProbe({ r_frame_rate: '25/1' }), 30), false);
  assert.equal(isExactLocalVideoSource(makeProbe({ avg_frame_rate: '30000/1001' }), 30), false);
  assert.equal(isExactLocalVideoSource(makeProbe({ nb_frames: '29' }), 30), false);
  assert.equal(isExactLocalVideoSource(makeProbe({ nb_frames: undefined }), 30), false);
  assert.equal(isExactLocalVideoSource(makeProbe({ sample_aspect_ratio: '4:3' }), 30), false);
  assert.equal(isExactLocalVideoSource(makeProbe({ duration: '1.2' }), 30), false);
  assert.equal(isExactLocalVideoSource(makeProbe({}, '1.2'), 30), false);
  assert.equal(isExactLocalVideoSource(makeProbe({ duration: 'N/A' }, 'N/A'), 30), false);
  assert.equal(isExactLocalVideoSource(makeProbe(), 29), false);
  assert.equal(isExactLocalVideoSource({}, 30), false);
});

test('快速 FFmpeg 合成保留本地源帧率并在 RGB 空间叠加透明层', () => {
  const args = fastVideoFfmpegArgs('/media/source.mp4', '/exports/overlay.png', 120);
  const filter = args[args.indexOf('-filter_complex') + 1];
  assert.ok(filter.includes('overlay=0:0:format=rgb'), filter);
  assert.ok(filter.includes('format=yuvj420p'), filter);
  assert.ok(args.includes('/media/source.mp4'));
  assert.ok(args.includes('/exports/overlay.png'));
  assert.deepEqual(args.slice(args.indexOf('-frames:v'), args.indexOf('-frames:v') + 2), ['-frames:v', '120']);
  assert.ok(args.includes('-an'));
  assert.equal(args.at(-1), 'pipe:1');
});

function segment(marker: number, payload: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

test('JPEG 流解析按标记结构切帧，兼容分段、多扫描与任意分块', () => {
  const frameA = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, Buffer.from('JFIF\0', 'latin1')),
    // 段长度内的 FF D8 FF D9 是有效负载，不能当作帧边界。
    segment(0xe1, Buffer.from([0xff, 0xd8, 0xff, 0xd9, 1, 2, 3])),
    segment(0xda, Buffer.from([1, 2, 3])),
    Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]),
    Buffer.from([0xff, 0xd9]),
  ]);
  const frameB = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xda, Buffer.from([1])),
    Buffer.from([0xaa, 0xff, 0x00, 0xbb]),
    segment(0xc4, Buffer.from([2, 3, 4])),
    segment(0xda, Buffer.from([5])),
    Buffer.from([0xcc, 0xdd]),
    Buffer.from([0xff, 0xd9]),
  ]);
  const stream = Buffer.concat([Buffer.from([0, 1, 2]), frameA, frameB]);
  for (const chunkSize of [1, 2, 3, 5, 7, 13, stream.length]) {
    const frames: Buffer[] = [];
    const parser = new JpegStreamParser((frame) => frames.push(frame));
    for (let offset = 0; offset < stream.length; offset += chunkSize) {
      parser.push(stream.subarray(offset, offset + chunkSize));
    }
    assert.equal(frames.length, 2, `chunkSize=${chunkSize}`);
    assert.deepEqual(frames[0], frameA);
    assert.deepEqual(frames[1], frameB);
  }
  assert.throws(() => new JpegStreamParser(() => {}).push(Buffer.from([0xff, 0xd8, 0x00, 0x00])), /JPEG 标记结构异常/);
  assert.throws(() => new JpegStreamParser(() => {}).push(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01])), /JPEG 段长度异常/);
  assert.throws(() => new JpegStreamParser(() => {}).push(Buffer.from([0xff, 0xd8, 0xff, 0xd8])), /JPEG 帧边界异常/);
});

async function fixture(t: test.TestContext, options: { frames?: number; width?: number; height?: number } = {}) {
  const frames = options.frames ?? 30;
  const width = options.width ?? FAST_VIDEO_WIDTH;
  const height = options.height ?? FAST_VIDEO_HEIGHT;
  const parent = join(tmpdir(), 'render-fast-video');
  await mkdir(parent, { recursive: true });
  const home = await mkdtemp(join(parent, 'test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const media = join(home, 'media');
  await mkdir(media, { recursive: true });
  await mkdir(join(home, 'exports'), { recursive: true });
  const source = join(home, 'source.mp4');
  const filter = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},` +
    'scale=iw:ih:in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p';
  ffmpeg(
    '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=30:duration=${frames / 30}`,
    '-frames:v', String(frames), '-vf', filter,
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-r', '30', source,
  );
  const bytes = await readFile(source);
  const id = sha256Hex(bytes);
  await writeFile(join(media, id + '.mp4'), bytes);
  const project = makeProject('快路径导出', '测试。');
  const [shot] = project.shots;
  shot.frames = frames;
  shot.form = 'animation';
  shot.placed = {
    ...shot.placed,
    title: '社区清洁机器人的一天',
    caption: '清晨六点，清洁机器人沿着小区主路缓缓出发，两侧边刷同时向内旋转。',
    style: 'night',
    accent: '#85dcff',
    animation: { id, frames, model: 'local', prompt: '三维导演' },
  };
  shot.text = { title: { start: 0, end: frames }, caption: { start: 0, end: frames } };
  return { home, media, id, frames, project, output: join(home, 'exports', 'out.mp4') };
}

function probe(file: string, entries: string) {
  const result = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=' + entries, '-of', 'json', file], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).streams[0];
}

function psnr(a: string, b: string) {
  const result = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-i', a, '-i', b,
    '-lavfi', '[0:v][1:v]psnr', '-f', 'null', '-'], { encoding: 'utf8' });
  const line = (result.stderr ?? '').split('\n').find(value => value.includes('PSNR y:'));
  const matched = line?.match(/y:([\d.]+).*average:([\d.]+)/);
  assert.ok(matched, line);
  return { y: Number(matched[1]), average: Number(matched[2]) };
}

test('本地视频快路径与旧 Chrome 逐帧路径画面一致并显著提速', { skip: !existsSync(chrome), timeout: 180_000 }, async t => {
  const { home, frames, project, output } = await fixture(t);
  const fastOutput = join(home, 'exports', 'fast.mp4');
  const serialOutput = join(home, 'exports', 'serial.mp4');

  delete process.env.VMAKER_RENDER_SERIAL;
  const fastProgress: Array<[number, number]> = [];
  const fastStart = Date.now();
  await renderMp4(project, fastOutput, (done, total) => fastProgress.push([done, total]), AbortSignal.timeout(90_000), true);
  const fastMs = Date.now() - fastStart;

  process.env.VMAKER_RENDER_SERIAL = '1';
  const serialProgress: Array<[number, number]> = [];
  const serialStart = Date.now();
  try {
    await renderMp4(project, serialOutput, (done, total) => serialProgress.push([done, total]), AbortSignal.timeout(120_000), true);
  } finally {
    delete process.env.VMAKER_RENDER_SERIAL;
  }
  const serialMs = Date.now() - serialStart;

  const expected = { codec_name: 'h264', width: FAST_VIDEO_WIDTH, height: FAST_VIDEO_HEIGHT, nb_read_frames: String(frames) };
  for (const file of [fastOutput, serialOutput]) {
    assert.deepEqual(probe(file, 'codec_name,width,height,nb_read_frames'), expected);
  }
  for (const progress of [fastProgress, serialProgress]) {
    assert.ok(progress.length >= 1);
    assert.deepEqual(progress.at(-1), [frames, frames]);
  }
  const quality = psnr(serialOutput, fastOutput);
  assert.ok(quality.y >= 34 && quality.average >= 34, JSON.stringify(quality));
  assert.ok(fastMs < serialMs, `快路径 ${fastMs}ms 未快于原路径 ${serialMs}ms`);
  assert.deepEqual((await readdir(join(home, 'exports'))).filter(name => !name.endsWith('.mp4')), []);
});

test('快路径后接非快路径镜头可继续渲染，中止会清理临时文件', { skip: !existsSync(chrome), timeout: 120_000 }, async t => {
  const { home, frames, media, id, output } = await fixture(t, { frames: 12 });
  const other = makeProject('混合导出', '第一镜。第二镜。');
  assert.equal(other.shots.length, 2);
  const [first, second] = other.shots;
  first.frames = frames;
  first.form = 'animation';
  first.placed = {
    ...first.placed, title: '第一镜', caption: '本地视频字幕。', style: 'night', accent: '#85dcff',
    animation: { id, frames, model: 'local', prompt: '三维导演' },
  };
  first.text = { title: { start: 0, end: frames }, caption: { start: 0, end: frames } };
  second.frames = 3;
  second.art = 'type';
  second.placed = { ...second.placed, title: '第二镜', caption: '回退文字镜头。', style: 'mint', accent: '' };
  second.text = { title: { start: 0, end: 3, enter: 'fade' }, caption: { start: 0, end: 3 } };
  const project: Project = { ...other, shots: [first, second] };
  const progress: Array<[number, number]> = [];
  await renderMp4(project, output, (done, total) => progress.push([done, total]), AbortSignal.timeout(90_000), true);
  assert.deepEqual(progress.at(-1), [frames + 3, frames + 3]);
  assert.deepEqual(probe(output, 'codec_name,width,height,nb_read_frames'), {
    codec_name: 'h264', width: FAST_VIDEO_WIDTH, height: FAST_VIDEO_HEIGHT, nb_read_frames: String(frames + 3),
  });
  const tail = ffmpeg('-i', output, '-vf', `select=eq(n\\,${frames})`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1');
  let luma = 0;
  for (let i = 0; i < tail.length; i += 3) luma += tail[i] + tail[i + 1] + tail[i + 2];
  assert.ok(luma / (tail.length / 3) / 3 > 12, '回退镜头画面为空');
  assert.deepEqual(await readdir(join(home, 'exports')), ['out.mp4']);
  assert.ok(existsSync(join(media, id + '.mp4')));

  const controller = new AbortController();
  const aborted = join(home, 'exports', 'aborted.mp4');
  await assert.rejects(
    renderMp4(project, aborted, (done) => { if (done >= 1) controller.abort(); }, controller.signal, true),
    { name: 'AbortError' },
  );
  assert.deepEqual(await readdir(join(home, 'exports')), ['out.mp4']);
});

test('快路径保留配音音轨并支持竖屏预置', { skip: !existsSync(chrome), timeout: 120_000 }, async t => {
  const { home, frames, media, project, output } = await fixture(t, { frames: 12 });
  const voice = 'c'.repeat(64);
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.4', join(media, voice + '.mp3'));
  const shot = project.shots[0];
  shot.voice = { id: voice, text: shot.placed.caption, frames, speed: 1, voice: 'voice', model: 'tts' };
  const progress: Array<[number, number]> = [];
  await renderMp4(project, output, (done, total) => progress.push([done, total]), AbortSignal.timeout(90_000), false, false, 'portrait');
  assert.deepEqual(progress.at(-1), [frames, frames]);
  assert.deepEqual(probe(output, 'codec_name,width,height,nb_read_frames'), {
    codec_name: 'h264', width: 720, height: 1280, nb_read_frames: String(frames),
  });
  const audio = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
    '-show_entries', 'stream=codec_name', '-of', 'json', output], { encoding: 'utf8' });
  assert.equal(audio.status, 0, audio.stderr);
  assert.equal(JSON.parse(audio.stdout).streams[0].codec_name, 'aac');
  assert.deepEqual(await readdir(join(home, 'exports')), ['out.mp4']);
});

test('规格不符的本地视频安全回退 Chrome 路径', { skip: !existsSync(chrome), timeout: 90_000 }, async t => {
  const { frames, project, output } = await fixture(t, { frames: 6, width: 640, height: 360 });
  const progress: Array<[number, number]> = [];
  await renderMp4(project, output, (done, total) => progress.push([done, total]), AbortSignal.timeout(60_000), true);
  assert.deepEqual(progress.at(-1), [frames, frames]);
  assert.deepEqual(probe(output, 'codec_name,width,height,nb_read_frames'), {
    codec_name: 'h264', width: FAST_VIDEO_WIDTH, height: FAST_VIDEO_HEIGHT, nb_read_frames: String(frames),
  });
});
