import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { replaceModel } from './model-replace.js';
import test from 'node:test';
import { builtinAssets, parseScriptProject } from '@vmaker/shared';
import { ProjectStore } from './store.js';
import { createAudioLibrary } from './audio-library.js';
import { createLibrary } from './library.js';
import { dispatchMusic } from './music.js';
import { dispatchAI } from './assets.js';
import { saveProviderSettings } from './provider-settings.js';
import { saveMediaBytes } from './media-files.js';
import { execSync } from 'node:child_process';
import { dispatchTripo } from './tripo.js';
import { buildScene, renderCustomStageClip } from './scenes.js';
import { getDemoProject, listDemoProjects } from './demos.js';

function fakeJpeg(tag: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag), Buffer.from([0xff, 0xd9])]);
}

function fakeMp3(tag: string): Buffer {
  return Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.from(tag.repeat(40))]);
}

async function withRoot(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'vmaker-drama-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('ProjectStore.listDetailed 返回剧集分组与配音进度，ProjectStore.delete 安全删除项目', async (t) => {
  const root = await withRoot(t);
  const store = new ProjectStore(root);
  const p1 = parseScriptProject('星河旅店 S01E01', '场景1：雨夜\n林深：你好。\n苏晚：欢迎。', {
    name: '星河旅店', season: 1, episode: 1,
  });
  const saved = await store.save(p1);
  const list = await store.listDetailed();
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].series, { name: '星河旅店', season: 1, episode: 1 });
  assert.equal(list[0].shotCount, 2);
  assert.equal(list[0].voicedCount, 0);

  const deleted = await store.delete(saved.id);
  assert.equal(deleted.deleted, true);
  assert.equal((await store.listDetailed()).length, 0);
  await assert.rejects(() => store.delete(saved.id), { code: 'NOT_FOUND' });
});

test('AudioLibrary 持久化校验 MP3、去重与版本冲突控制', async (t) => {
  const root = await withRoot(t);
  const audioLib = createAudioLibrary(root);
  const mp3 = fakeMp3('theme-song-');
  const savedMedia = await saveMediaBytes(root, 'mp3', mp3, new AbortController().signal);

  const empty = await audioLib('audio.list.all', {});
  assert.equal(empty.revision, 0);

  const id = randomUUID();
  const created = await audioLib('audio.save.one', {
    revision: 0,
    asset: {
      id,
      name: '星河旅店主题曲',
      kind: 'music',
      src: savedMedia.id,
      sourceFrames: 30 * 60,
      model: 'music-3.0',
      series: '星河旅店',
      lyrics: '[Verse]\n雨夜灯火',
    },
  });
  assert.equal(created.revision, 1);
  assert.equal(created.assets[0].name, '星河旅店主题曲');

  await assert.rejects(
    () => audioLib('audio.save.one', {
      revision: 1,
      asset: {
        id: randomUUID(),
        name: '缺失音频',
        kind: 'music',
        src: '0'.repeat(64),
        sourceFrames: 30 * 10,
        model: 'local',
      },
    }),
    { code: 'BAD_REQUEST' },
  );

  const afterDel = await audioLib('audio.delete.one', { revision: 1, id });
  assert.equal(afterDel.revision, 2);
  assert.equal(afterDel.assets.length, 0);
});

test('Library 校验场景生图与人物定妆图文件存在，并保留详细设定与默认音色', async (t) => {
  const root = await withRoot(t);
  const library = createLibrary(root);
  const sceneJpg = await saveMediaBytes(root, 'jpg', fakeJpeg('scene-rain'), new AbortController().signal);
  const charJpg = await saveMediaBytes(root, 'jpg', fakeJpeg('char-linshen'), new AbortController().signal);

  const savedScene = await library('library.save.one', {
    revision: 0,
    asset: {
      id: randomUUID(),
      kind: 'scene',
      name: '雨夜旅店门口',
      model: builtinAssets[2].model,
      color: '#ff502d',
      description: '雨夜霓虹街角复古旅店入口',
      series: '星河旅店',
      image: { id: sceneJpg.id, brief: '潮湿石板路与暖黄煤油灯，远处雾气高架桥。', model: 'local' },
    },
  });
  assert.equal(savedScene.revision, 1);

  const savedChar = await library('library.save.one', {
    revision: 1,
    asset: {
      id: randomUUID(),
      kind: 'character',
      name: '林深',
      model: builtinAssets[6].model,
      color: '#384e71',
      description: '深灰风衣男侦探',
      series: '星河旅店',
      portrait: { id: charJpg.id, brief: '微卷黑短发，深灰风衣。', model: 'local' },
      voice: 'male-qn-jingying',
      speed: 1.05,
    },
  });
  assert.equal(savedChar.revision, 2);

  await assert.rejects(
    () => library('library.save.one', {
      revision: 2,
      asset: {
        id: randomUUID(),
        kind: 'scene',
        name: '缺图场景',
        model: 'city',
        color: '#ff502d',
        description: '缺少真实图片',
        image: { id: 'f'.repeat(64) },
      },
    }),
    { code: 'BAD_REQUEST' },
  );
});

test('官方音乐接口支持传入歌词并拒绝音效传歌词；生图接口支持同时传角色和场景双参考图', async (t) => {
  const root = await withRoot(t);
  const received: { url: string; contentType: string; raw: Buffer }[] = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks);
      received.push({ url: req.url ?? '', contentType: String(req.headers['content-type'] ?? ''), raw });
      if (req.url?.includes('/images/')) {
        const b64 = fakeJpeg('out').toString('base64');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: b64 }] }));
        return;
      }
      res.writeHead(404).end();
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  await saveProviderSettings(root, {
    revision: 0,
    routes: { director: 'local', code: 'local', agent: 'local', reason: 'local', image: 'local', tts: 'local' },
    local: { image: { url: baseUrl, model: 'test-img' } },
    music: { provider: 'official' },
  });

  // 音效传入歌词被拒绝
  await assert.rejects(
    () => dispatchMusic('media.music.generate', { kind: 'effect', prompt: '木琴', lyrics: '不应允许' }, root, new AbortController().signal),
    /音乐或音效|音效不支持歌词/,
  );

  // 本地生图接收角色 + 场景两张参考图，以及多角色 characterReferences
  const charImg = await saveMediaBytes(root, 'jpg', fakeJpeg('ref-char'), new AbortController().signal);
  const charImg2 = await saveMediaBytes(root, 'jpg', fakeJpeg('ref-char-2'), new AbortController().signal);
  const sceneImg = await saveMediaBytes(root, 'jpg', fakeJpeg('ref-scene'), new AbortController().signal);
  assert.equal(charImg.id, createHash('sha256').update(fakeJpeg('ref-char')).digest('hex'));
  await assert.rejects(
    () => dispatchAI('media.image.generate', {
      prompt: '双参考图测试',
      reference: charImg.id,
      characterReferences: [charImg.id, charImg2.id],
      sceneReference: sceneImg.id,
    }, root, new AbortController().signal),
    /图片转码失败|无法解码|不是有效图片/,
  );
  assert.equal(received.length, 1);
  assert.ok(received[0].url.includes('/images/edits'));
  assert.ok(received[0].raw.includes(Buffer.from('ref-char')));
  assert.ok(received[0].raw.includes(Buffer.from('ref-char-2')));
  assert.ok(received[0].raw.includes(Buffer.from('ref-scene')));
});

test('media.video.generate 传入角色参考图且无首帧图时，先基于参考图生首帧图再调用视频模型', async (t) => {
  const root = await withRoot(t);
  const realJpg = execSync(
    'ffmpeg -v error -f lavfi -i color=c=#3a556a:s=640x360:d=1 -frames:v 1 -f mjpeg pipe:1',
  );
  const charImg = await saveMediaBytes(root, 'jpg', realJpg, new AbortController().signal);
  const seenUrls: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    seenUrls.push(req.url ?? '');
    if (req.url?.includes('/images/edits')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: realJpg.toString('base64') }] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  await saveProviderSettings(root, {
    revision: 0,
    routes: { director: 'local', code: 'local', agent: 'local', reason: 'local', image: 'local', tts: 'local' },
    local: { image: { url: baseUrl, model: 'test-img' } },
    music: { provider: 'official' },
  });

  // 未配置视频密钥时，依然必须先走 /images/edits 生成一致首帧图，再在视频阶段报错
  await assert.rejects(
    () => dispatchAI('media.video.generate', {
      prompt: '男子推门走进温暖旅店',
      reference: charImg.id,
      keyframePrompt: '电影宽银幕定格，参考图1男子推门走进温暖旅店',
    }, root, new AbortController().signal),
    /视频模型|H3|Hailuo|MiniMax/,
  );
  assert.equal(seenUrls.length, 1);
  assert.ok(seenUrls[0].includes('/images/edits'));
});

test('tripo.create.image 校验本地场景/人物图片后向 Tripo 发起图生 3D 任务，拒绝缺失图片', async (t) => {
  const root = await withRoot(t);
  const oldKey = process.env.TRIPO_API_KEY;
  process.env.TRIPO_API_KEY = 'tsk_test_demo_key_123456';
  t.after(() => {
    if (oldKey === undefined) delete process.env.TRIPO_API_KEY;
    else process.env.TRIPO_API_KEY = oldKey;
  });

  const saved = await saveMediaBytes(root, 'jpg', fakeJpeg('scene-for-3d'), new AbortController().signal);
  const seenOps: unknown[] = [];
  const res = await dispatchTripo(
    'tripo.create.image',
    { region: 'ov', transport: 'cli', imageId: saved.id, prompt: '复古旅店建筑' },
    root,
    new AbortController().signal,
    async (_conn, op) => {
      seenOps.push(op);
      return { taskId: 'task_img3d_001' };
    },
  );
  assert.deepEqual(res, { taskId: 'task_img3d_001' });
  assert.equal(seenOps.length, 1);
  assert.equal((seenOps[0] as { kind: string }).kind, 'create-image');
  assert.match((seenOps[0] as { imagePath: string }).imagePath, /input\.jpg$/);

  await assert.rejects(
    () => dispatchTripo(
      'tripo.create.image',
      { region: 'ov', transport: 'cli', imageId: '0'.repeat(64) },
      root,
      new AbortController().signal,
      async () => ({ taskId: 'never' }),
    ),
    { code: 'TRIPO_INPUT' },
  );
});

test('Godot 原生场景重建（无需 Blender）输出校验通过的 GLB，并可由 Godot 自定义舞台渲染 3D 镜头 MP4', async (t) => {
  const root = await withRoot(t);
  const sheetJpg = execSync(
    'ffmpeg -v error -f lavfi -i color=c=#1c2b3a:s=1280x720:d=1 -vf "drawbox=x=20:y=20:w=400:h=320:color=#f5b963:t=fill" -frames:v 1 -f mjpeg pipe:1',
  );
  const savedSheet = await saveMediaBytes(root, 'jpg', sheetJpg, new AbortController().signal);
  const built = await buildScene({
    name: '雨夜旅店门口',
    sheetId: savedSheet.id,
    color: '#ff9040',
    spec: {
      parts: [
        { name: '潮湿石板路面', shape: 'box', color: '#1b2430', position: [0, -0.1, 0], size: [10, 0.2, 8], rotation: [0, 0, 0] },
        { name: '旅店主立面建筑', shape: 'box', color: '#393230', position: [0, 2.4, -3.2], size: [7.2, 4.8, 1.2], rotation: [0, 0, 0] },
        { name: '霓虹招牌灯箱', shape: 'box', color: '#58e0c0', position: [0, 3.6, -2.5], size: [3.2, 0.5, 0.2], rotation: [0, 0, 0] },
      ],
    },
  }, root, new AbortController().signal);
  assert.match(built.src, /^[0-9a-f]{64}$/);

  const clip = await renderCustomStageClip({
    root,
    frames: 12,
    sceneName: '雨夜旅店门口',
    prompt: '雨夜旅店门口缓推',
    camera: { framing: '全景', angle: '平视', move: '缓推', light: '暖调侧光' },
    sceneModelSrc: built.src,
    actorModelSrcs: [],
    signal: new AbortController().signal,
  });
  assert.match(clip.id, /^[0-9a-f]{64}$/);
  assert.equal(clip.frames, 12);

  // 验证同步产出逐帧对象拾取图集（JSON + PNG）与 Three.js 配方，并支持删除部件重渲
  const pickMeta = JSON.parse(await readFile(join(root, 'model-picks', `${clip.id}.json`), 'utf8')) as {
    width: number;
    height: number;
    columns: number;
    frames: number;
    parts: Array<{ id: number; label: string }>;
    asset: { id: string; name: string; spec: { base?: { src: string }; parts: unknown[] } };
    source: { engine: string };
  };
  assert.equal(pickMeta.width, 160);
  assert.equal(pickMeta.height, 90);
  assert.equal(pickMeta.frames, 12);
  assert.equal(pickMeta.source.engine, 'threejs');
  assert.equal(pickMeta.asset.name, '雨夜旅店门口');
  const neon = pickMeta.parts.find((p) => p.label.includes('霓虹招牌'));
  assert.ok(neon, '拾取索引应包含场景部件名称');

  const pickPng = await readFile(join(root, 'model-picks', `${clip.id}.png`));
  assert.equal(pickPng.readUInt32BE(16), pickMeta.width * pickMeta.columns);
  assert.equal(pickPng.readUInt32BE(20), pickMeta.height * Math.ceil(pickMeta.frames / pickMeta.columns));

  const replaced = await replaceModel(root, {
    source: clip.id,
    asset: pickMeta.asset,
    omit: [neon.id],
  }, new AbortController().signal);
  assert.match(replaced.id, /^[0-9a-f]{64}$/);
  assert.notEqual(replaced.id, clip.id);
  assert.equal(replaced.frames, 12);
  const nextMeta = JSON.parse(await readFile(join(root, 'model-picks', `${replaced.id}.json`), 'utf8')) as {
    parts: Array<{ id: number; label: string }>;
  };
  assert.equal(nextMeta.parts.some((p) => p.id === neon.id), false);
});

test('示例项目提供《星河旅店》三集演示（3D 动画 / H3 视频直出 / 图片分镜直出）并自动备齐媒体文件', async (t) => {
  const root = await withRoot(t);
  const demos = await listDemoProjects(root);
  assert.equal(demos.length, 3);
  assert.deepEqual(demos.map((d) => d.badge), ['3D 动画', 'H3 视频直出', '图片分镜直出']);
  for (const item of demos) {
    const project = await getDemoProject(root, item.id);
    assert.equal(project.series?.name, '星河旅店');
    assert.ok(project.shots.length >= 1);
  }
});
