import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createAudioLibrary } from './audio-library.js';
import { createLibrary } from './library.js';
import { createModels } from './models.js';
import { saveMediaBytes } from './media-files.js';
import { saveModel } from './model-files.js';
import { cloneSeriesAssets, exportAssetPack, importAssetPack, serveAssetPackHttp } from './asset-pack.js';

const fixtureGlb = new URL('../../../engines/godot/cast/musicians.glb', import.meta.url);
async function loadTestGlb(): Promise<Buffer> {
  return readFile(fixtureGlb);
}

function makeMinimalJpeg(): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0xff, 0xd9]);
}

function makeMinimalMp3(): Buffer {
  return Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]);
}

test('系列内资产支持显式手动克隆到其他系列且彼此隔离', async () => {
  const root = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-clone-'));
  try {
    const library = createLibrary(root);
    const models = createModels(root);
    const audioLibrary = createAudioLibrary(root);
    const deps = { mediaRoot: root, library, models, audioLibrary };
    const signal = new AbortController().signal;

    const img = await saveMediaBytes(root, 'jpg', makeMinimalJpeg(), signal);
    const mp3 = await saveMediaBytes(root, 'mp3', makeMinimalMp3(), signal);
    const glb = await saveModel(root, await loadTestGlb(), signal);

    await library('library.save.one', {
      revision: 0,
      asset: {
        id: randomUUID(),
        kind: 'scene',
        name: '旗舰棚拍',
        model: 'city',
        color: '#22aa88',
        description: '暗金科技棚拍背景',
        series: '极锋 S9 宣发',
        image: { id: img.id },
        modelSrc: glb.src,
      },
    });
    await models('model.save.one', {
      revision: 0,
      asset: {
        id: randomUUID(),
        name: '极锋 S9 主机',
        series: '极锋 S9 宣发',
        spec: { base: { src: glb.src }, parts: [] },
      },
    });
    await audioLibrary('audio.save.one', {
      revision: 0,
      asset: {
        id: randomUUID(),
        name: '极锋主旋律',
        kind: 'music',
        src: mp3.id,
        sourceFrames: 900,
        model: 'local',
        series: '极锋 S9 宣发',
      },
    });

    const cloned = await cloneSeriesAssets(deps, {
      sourceSeries: '极锋 S9 宣发',
      targetSeries: '极锋 S10 宣发',
    });
    assert.deepEqual(cloned.cloned, { assets: 1, models: 1, audios: 1 });
    assert.equal(cloned.library.assets.length, 2);
    assert.equal(cloned.models.assets.length, 2);
    assert.equal(cloned.audios.assets.length, 2);
    assert.ok(cloned.library.assets.some((a) => a.series === '极锋 S10 宣发' && a.name === '旗舰棚拍'));
    assert.ok(cloned.models.assets.some((m) => m.series === '极锋 S10 宣发' && m.name === '极锋 S9 主机'));

    // 重复克隆到同一目标系列会自动避开重名
    const clonedAgain = await cloneSeriesAssets(deps, {
      sourceSeries: '极锋 S9 宣发',
      targetSeries: '极锋 S10 宣发',
    });
    assert.ok(clonedAgain.library.assets.some((a) => a.series === '极锋 S10 宣发' && a.name === '旗舰棚拍 2'));
    assert.ok(clonedAgain.models.assets.some((m) => m.series === '极锋 S10 宣发' && m.name === '极锋 S9 主机 2'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('显式指定素材 id 克隆时即使传入 sourceSeries 也不连带克隆其它类型', async () => {
  const root = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-clone-ids-'));
  try {
    const library = createLibrary(root);
    const models = createModels(root);
    const audioLibrary = createAudioLibrary(root);
    const deps = { mediaRoot: root, library, models, audioLibrary };
    const signal = new AbortController().signal;
    const mp3 = await saveMediaBytes(root, 'mp3', makeMinimalMp3(), signal);
    const audioId = randomUUID();
    await library('library.save.one', {
      revision: 0,
      asset: {
        id: randomUUID(), kind: 'action', name: '原动作', model: 'pose',
        color: '#22aa88', description: '测试动作', series: '来源池',
      },
    });
    await models('model.save.one', {
      revision: 0,
      asset: {
        id: randomUUID(), name: '原模型', series: '来源池',
        spec: {
          parts: [{ name: '底座', shape: 'box', color: '#8b5a2b', position: [0, 0, 0], size: [1, 1, 1], rotation: [0, 0, 0] }],
        },
      },
    });
    await audioLibrary('audio.save.one', {
      revision: 0,
      asset: {
        id: audioId, name: '原音频', kind: 'music', src: mp3.id,
        sourceFrames: 900, model: 'local', series: '来源池',
      },
    });

    const cloned = await cloneSeriesAssets(deps, {
      sourceSeries: '来源池',
      audioIds: [audioId],
      targetSeries: '目标池',
    });
    assert.deepEqual(cloned.cloned, { assets: 0, models: 0, audios: 1 });
    assert.equal(cloned.library.assets.length, 1);
    assert.equal(cloned.models.assets.length, 1);
    assert.equal(cloned.audios.assets.length, 2);
    assert.ok(cloned.audios.assets.some((a) => a.series === '目标池' && a.name === '原音频'));
    assert.ok(cloned.library.assets.every((a) => a.series === '来源池'));
    assert.ok(cloned.models.assets.every((m) => m.series === '来源池'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('导入 targetSeries 为 null 时明确写入全局通用库，省略字段才回退来源系列', async () => {
  const rootA = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-global-src-'));
  const rootB = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-global-dst-'));
  try {
    const signal = new AbortController().signal;
    const depsA = {
      mediaRoot: rootA,
      library: createLibrary(rootA),
      models: createModels(rootA),
      audioLibrary: createAudioLibrary(rootA),
    };
    const depsB = {
      mediaRoot: rootB,
      library: createLibrary(rootB),
      models: createModels(rootB),
      audioLibrary: createAudioLibrary(rootB),
    };
    await depsA.library('library.save.one', {
      revision: 0,
      asset: {
        id: randomUUID(), kind: 'action', name: '来源动作', model: 'pose',
        color: '#22aa88', description: '来源测试动作', series: '来源池',
      },
    });
    const pack = await exportAssetPack(depsA, { series: '来源池', includeFiles: true });

    const toGlobal = await importAssetPack(depsB, { pack, targetSeries: null }, signal);
    assert.equal(toGlobal.targetSeries, null);
    assert.deepEqual(toGlobal.imported, { assets: 1, models: 0, audios: 0, files: 0 });
    assert.equal(toGlobal.library.assets.length, 1);
    assert.equal(toGlobal.library.assets[0]?.series, undefined);

    const fallback = await importAssetPack(depsB, { pack }, signal);
    assert.equal(fallback.targetSeries, '来源池');
    assert.ok(fallback.library.assets.some((a) => a.series === '来源池' && a.name === '来源动作'));
  } finally {
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});

test('资产包缺少内嵌媒体且本地不存在时拒绝导入且不留下半个素材，本地已有引用可复用', async () => {
  const rootA = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-missing-src-'));
  const rootB = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-missing-dst-'));
  try {
    const signal = new AbortController().signal;
    const depsA = {
      mediaRoot: rootA,
      library: createLibrary(rootA),
      models: createModels(rootA),
      audioLibrary: createAudioLibrary(rootA),
    };
    const depsB = {
      mediaRoot: rootB,
      library: createLibrary(rootB),
      models: createModels(rootB),
      audioLibrary: createAudioLibrary(rootB),
    };
    const img = await saveMediaBytes(rootA, 'jpg', makeMinimalJpeg(), signal);
    const glb = await saveModel(rootA, await loadTestGlb(), signal);
    await depsA.library('library.save.one', {
      revision: 0,
      asset: {
        id: randomUUID(), kind: 'character', name: '主唱', model: 'girl',
        color: '#ff6688', description: '带定妆图的人物', series: '沿海系列',
        portrait: { id: img.id },
      },
    });
    await depsA.models('model.save.one', {
      revision: 0,
      asset: {
        id: randomUUID(), name: '舞台模型', series: '沿海系列',
        spec: { base: { src: glb.src }, parts: [] },
      },
    });
    const pack = await exportAssetPack(depsA, { series: '沿海系列', includeFiles: true });
    assert.equal(pack.files?.length, 2);

    // 去掉模型文件，保留图片文件：预检必须整体拒绝，且不能先写入图片或任何素材记录。
    const missingModel = { ...pack, files: pack.files?.filter((f) => f.kind !== 'model') };
    await assert.rejects(
      () => importAssetPack(depsB, { pack: missingModel, targetSeries: '新池' }, signal),
      /缺少.*媒体/,
    );
    assert.equal((await depsB.library('library.list.all', {})).assets.length, 0);
    assert.equal((await depsB.models('model.list.all', {})).assets.length, 0);
    await assert.rejects(() => readFile(join(rootB, 'media', `${img.id}.jpg`)));

    // 目标工作台本地已经存在同内容媒体时，允许导入不带文件的包并保留引用。
    await saveMediaBytes(rootB, 'jpg', makeMinimalJpeg(), signal);
    await saveModel(rootB, await loadTestGlb(), signal);
    const reused = await importAssetPack(depsB, { pack: missingModel, targetSeries: '新池' }, signal);
    assert.deepEqual(reused.imported, { assets: 1, models: 1, audios: 0, files: 1 });
    assert.equal(reused.library.assets[0]?.kind === 'character' ? reused.library.assets[0].portrait?.id : undefined, img.id);
    assert.equal(reused.models.assets[0]?.spec.base?.src, glb.src);
  } finally {
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});

test('跨工作台导出与导入自包含资产包校验 SHA-256 与文件完整性', async () => {
  const rootA = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-src-'));
  const rootB = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-dst-'));
  try {
    const signal = new AbortController().signal;
    const depsA = {
      mediaRoot: rootA,
      library: createLibrary(rootA),
      models: createModels(rootA),
      audioLibrary: createAudioLibrary(rootA),
    };
    const depsB = {
      mediaRoot: rootB,
      library: createLibrary(rootB),
      models: createModels(rootB),
      audioLibrary: createAudioLibrary(rootB),
    };

    const img = await saveMediaBytes(rootA, 'jpg', makeMinimalJpeg(), signal);
    const glb = await saveModel(rootA, await loadTestGlb(), signal);

    await depsA.library('library.save.one', {
      revision: 0,
      asset: {
        id: randomUUID(),
        kind: 'character',
        name: '主唱林夏',
        model: 'girl',
        color: '#ff6688',
        description: '民谣主唱定妆',
        series: '民谣专辑',
        portrait: { id: img.id },
        modelSrc: glb.src,
      },
    });
    await depsA.models('model.save.one', {
      revision: 0,
      asset: {
        id: randomUUID(),
        name: '木质小舞台',
        series: '民谣专辑',
        spec: {
          base: { src: glb.src },
          parts: [{ name: '舞台地板', shape: 'box', color: '#8b5a2b', position: [0, 0, 0], size: [4, 0.2, 3], rotation: [0, 0, 0] }],
        },
      },
    });

    const pack = await exportAssetPack(depsA, { series: '民谣专辑', includeFiles: true });
    assert.equal(pack.assets.length, 1);
    assert.equal(pack.models.length, 1);
    assert.equal(pack.files?.length, 2);

    const imported = await importAssetPack(depsB, { pack, targetSeries: '新专辑企划' }, signal);
    assert.deepEqual(imported.imported, { assets: 1, models: 1, audios: 0, files: 2 });
    assert.equal(imported.library.assets[0]?.series, '新专辑企划');
    assert.equal(imported.models.assets[0]?.series, '新专辑企划');

    // 篡改 base64 内容会被 SHA-256 校验拒绝
    const tampered = {
      ...pack,
      files: pack.files!.map((f, i) => i === 0 ? { ...f, base64: Buffer.from('corrupt').toString('base64') } : f),
    };
    await assert.rejects(
      () => importAssetPack(depsB, { pack: tampered }, signal),
      /SHA-256/,
    );
  } finally {
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});


test('道具三视图重建来源的视图图片与结果模型随资产包导出导入并纳入完整性校验', async () => {
  const rootA = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-prop-src-'));
  const rootB = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-prop-dst-'));
  try {
    const signal = new AbortController().signal;
    const depsA = {
      mediaRoot: rootA,
      library: createLibrary(rootA),
      models: createModels(rootA),
      audioLibrary: createAudioLibrary(rootA),
    };
    const depsB = {
      mediaRoot: rootB,
      library: createLibrary(rootB),
      models: createModels(rootB),
      audioLibrary: createAudioLibrary(rootB),
    };
    const taggedJpeg = (tag: number) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, tag, 0x00, 0x01, 0xff, 0xd9]);
    const front = await saveMediaBytes(rootA, 'jpg', taggedJpeg(1), signal);
    const left = await saveMediaBytes(rootA, 'jpg', taggedJpeg(2), signal);
    const back = await saveMediaBytes(rootA, 'jpg', taggedJpeg(3), signal);
    const glb = await saveModel(rootA, await loadTestGlb(), signal);
    const prop = {
      id: randomUUID(), kind: 'character' as const, name: '长柄扫把', model: 'old' as const,
      color: '#aa6633', description: '木柄扫把，刷头朝前', series: '道具库',
      assetRole: 'prop' as const, detail: 'high' as const, heightM: 1.2,
      densitySelection: { style: 'industrial', shell: 'paint', form: 'rounded_box', gloss: 'glossy', color: 'intricate' },
      portrait: { id: front.id },
      modelSrc: glb.src,
      propReconstruction: {
        views: { front: front.id, left: left.id, back: back.id },
        result: {
          src: glb.src, engine: 'visual-hull' as const, triangles: 1024,
          iou: { front: 0.9, left: 0.8, back: 0.85 }, warnings: ['静态网格，未绑定运动部件'],
        },
        detail: 'high' as const,
      },
    };
    await depsA.library('library.save.one', { revision: 0, asset: prop });

    const pack = await exportAssetPack(depsA, { series: '道具库', includeFiles: true });
    assert.equal(pack.assets.length, 1);
    assert.equal(pack.models.length, 0);
    const fileKeys = (pack.files ?? []).map((f) => f.kind + ':' + f.id).sort();
    assert.deepEqual(fileKeys, [
      'image:' + front.id,
      'image:' + left.id,
      'image:' + back.id,
      'model:' + glb.src,
    ].sort());

    // 缺少任一视图图片时整体拒绝导入，不写入素材或残留文件。
    const missingView = { ...pack, files: pack.files?.filter((f) => !(f.kind === 'image' && f.id === left.id)) };
    await assert.rejects(
      () => importAssetPack(depsB, { pack: missingView, targetSeries: '新道具库' }, signal),
      /缺少.*媒体/,
    );
    assert.equal((await depsB.library('library.list.all', {})).assets.length, 0);
    await assert.rejects(() => readFile(join(rootB, 'media', front.id + '.jpg')));

    const imported = await importAssetPack(depsB, { pack, targetSeries: '新道具库' }, signal);
    assert.deepEqual(imported.imported, { assets: 1, models: 0, audios: 0, files: 4 });
    const saved = imported.library.assets[0];
    assert.equal(saved?.kind, 'character');
    if (saved?.kind !== 'character') throw new Error('expected character asset');
    assert.equal(saved.assetRole, 'prop');
    assert.deepEqual(saved.propReconstruction, prop.propReconstruction);
    assert.deepEqual(saved.densitySelection, prop.densitySelection);
    assert.equal(saved.modelSrc, glb.src);
    assert.equal((await depsB.library('library.list.all', {})).assets.some((a) => {
      if (a.kind !== 'character') return false;
      const views = a.propReconstruction?.views;
      return Boolean(views && 'left' in views && views.left === left.id);
    }), true);
  } finally {
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});

test('真实 HTTP 导入资产包（含 JPG）在请求体读完后仍成功入库，不误判为客户端断开', async () => {
  const rootA = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-http-src-'));
  const rootB = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-http-dst-'));
  const server = createServer();
  try {
    const signal = new AbortController().signal;
    const depsA = {
      mediaRoot: rootA,
      library: createLibrary(rootA),
      models: createModels(rootA),
      audioLibrary: createAudioLibrary(rootA),
    };
    const depsB = {
      mediaRoot: rootB,
      library: createLibrary(rootB),
      models: createModels(rootB),
      audioLibrary: createAudioLibrary(rootB),
    };
    const img = await saveMediaBytes(rootA, 'jpg', makeMinimalJpeg(), signal);
    await depsA.library('library.save.one', {
      revision: 0,
      asset: {
        id: randomUUID(), kind: 'character', name: '照片人物', model: 'girl',
        color: '#ff6688', description: '带定妆图的人物', series: '沿海系列',
        portrait: { id: img.id },
      },
    });
    const pack = await exportAssetPack(depsA, { series: '沿海系列', includeFiles: true });
    assert.equal(pack.files?.length, 1);
    assert.equal(pack.files?.[0]?.kind, 'image');

    server.on('request', (req, res) => { void serveAssetPackHttp(req, res, depsB, true); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}`;

    const res = await fetch(url + '/assets/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pack, targetSeries: '新池' }),
    });
    const body = await res.json() as { imported?: { assets: number; files: number }; error?: string };
    assert.equal(res.status, 200, body.error);
    assert.deepEqual(body.imported && { assets: body.imported.assets, files: body.imported.files }, { assets: 1, files: 1 });

    const saved = await depsB.library('library.list.all', {});
    assert.equal(saved.assets.length, 1);
    assert.equal(saved.assets[0]?.series, '新池');
    assert.equal(saved.assets[0]?.kind === 'character' ? saved.assets[0].portrait?.id : undefined, img.id);

    // 同一来源导出请求在真实 HTTP 下也正常返回
    const exportRes = await fetch(url + '/assets/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ series: '新池', includeFiles: false }),
    });
    assert.equal(exportRes.status, 200);
    const exported = await exportRes.json() as { assets: unknown[] };
    assert.equal(exported.assets.length, 1);

    // 安全校验仍保留：跨源 403、错误方法 405、篡改文件 400
    const otherServer = createServer();
    otherServer.on('request', (req, res) => { void serveAssetPackHttp(req, res, depsB, false); });
    await new Promise<void>((resolve) => otherServer.listen(0, '127.0.0.1', resolve));
    const deniedAddr = otherServer.address();
    assert.ok(deniedAddr && typeof deniedAddr === 'object');
    const deniedBase = `http://127.0.0.1:${deniedAddr.port}`;
    assert.equal((await fetch(deniedBase + '/assets/import', { method: 'POST', body: '{}' })).status, 403);
    assert.equal((await fetch(url + '/assets/import')).status, 405);
    const tampered = { ...pack, files: pack.files!.map((f) => ({ ...f, base64: Buffer.from('bad').toString('base64') })) };
    const badRes = await fetch(url + '/assets/import', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pack: tampered }),
    });
    assert.equal(badRes.status, 400);
    assert.match((await badRes.json() as { error: string }).error, /SHA-256/);
    await new Promise<void>((resolve) => otherServer.close(() => resolve()));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});

test('真实 HTTP 客户端中途断开不会破坏服务，也不会残留资产', async () => {
  const root = await mkdtemp(join(process.cwd(), 'tmp', 'asset-pack-abort-'));
  const server = createServer();
  try {
    const deps = {
      mediaRoot: root,
      library: createLibrary(root),
      models: createModels(root),
      audioLibrary: createAudioLibrary(root),
    };
    server.on('request', (req, res) => { void serveAssetPackHttp(req, res, deps, true); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}`;

    await new Promise<void>((resolve) => {
      const req = request(url + '/assets/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '100000' },
      });
      req.on('error', () => resolve());
      req.write('{"pack":{"version":1,"assets":[],"models":[],"audios":[]');
      setTimeout(() => { req.destroy(); resolve(); }, 20);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // 断开后服务仍可正常处理新请求，且没有写入任何资产
    const res = await fetch(url + '/assets/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pack: { version: 1, assets: [], models: [], audios: [] } }),
    });
    assert.equal(res.status, 200);
    const saved = await deps.library('library.list.all', {});
    assert.equal(saved.assets.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
