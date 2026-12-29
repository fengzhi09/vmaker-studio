import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { ProjectSchema, makeDemo, replaceProjectMedia, type Project } from '@vmaker/shared';
import { ProjectStore } from './store.js';
import { createRoutes } from './routes.js';
import { checkProjectMedia } from './project-import.js';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 1), Buffer.from([0xff, 0xd9])]);
const MP3 = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.alloc(32, 2)]);
const MP4 = Buffer.from('fake-video-payload-for-hash-check');

async function putMedia(root: string, ext: 'jpg' | 'mp3' | 'mp4', bytes: Buffer): Promise<string> {
  const dir = join(root, 'media');
  await mkdir(dir, { recursive: true });
  const id = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(dir, id + '.' + ext), bytes);
  return id;
}

function withMedia(demo: Project, ids: { image?: string; video?: string; voice?: string }): Project {
  const videoIndex = ids.image ? 1 : 0;
  const shots = demo.shots.map((shot, index) => {
    if (index === 0) {
      return {
        ...shot,
        placed: {
          ...shot.placed,
          ...(ids.image ? { image: { id: ids.image, prompt: '本地图片', model: 'local' } } : {}),
          ...(ids.video && videoIndex === 0 ? { animation: { id: ids.video, frames: 30, model: 'local' as const, prompt: '本地视频' } } : {}),
        },
        ...(ids.voice ? { voice: { id: ids.voice, text: '旁白', voice: 'v', speed: 1, frames: 30, model: 'local' } } : {}),
      };
    }
    if (index === videoIndex && ids.video) {
      return { ...shot, placed: { ...shot.placed, animation: { id: ids.video, frames: 30, model: 'local' as const, prompt: '本地视频' } } };
    }
    return shot;
  });
  return ProjectSchema.parse({ ...demo, shots });
}

test('checkProjectMedia reports missing, corrupt and symlinked media by kind and shot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-import-check-'));
  try {
    const image = await putMedia(root, 'jpg', JPEG);
    const video = await putMedia(root, 'mp4', MP4);
    const audio = await putMedia(root, 'mp3', MP3);
    const demo = makeDemo();
    const complete = withMedia(demo, { image, video, voice: audio });
    assert.deepEqual(await checkProjectMedia(root, complete), []);

    const missingVideo = withMedia(demo, { image, video: 'f'.repeat(64), voice: audio });
    const missing = await checkProjectMedia(root, missingVideo);
    assert.deepEqual(missing.map((item) => [item.kind, item.id, item.shots]), [['video', 'f'.repeat(64), [2]]]);

    // 符号链接即使指向有效媒体也必须按缺失处理
    const linkId = 'e'.repeat(64);
    await symlink(join(root, 'media', video + '.mp4'), join(root, 'media', linkId + '.mp4'));
    const symlinked = withMedia(demo, { image, video: linkId, voice: audio });
    const linkedMissing = await checkProjectMedia(root, symlinked);
    assert.equal(linkedMissing.length, 1);
    assert.equal(linkedMissing[0].kind, 'video');
    assert.equal(linkedMissing[0].id, linkId);
    assert.deepEqual(linkedMissing[0].shots, [2]);

    // 内容编号与文件内容不一致按缺失处理
    const badId = 'd'.repeat(64);
    await writeFile(join(root, 'media', badId + '.jpg'), Buffer.concat([JPEG, Buffer.from([0])]));
    const badImage = withMedia(demo, { image: badId, voice: audio });
    const badMissing = await checkProjectMedia(root, badImage);
    assert.deepEqual(badMissing.map((item) => [item.kind, item.id]), [['image', badId]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('checkProjectMedia accepts relinked ID3 mp3 and rejects truncated ID3 headers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-import-mp3-'));
  try {
    const image = await putMedia(root, 'jpg', JPEG);
    const video = await putMedia(root, 'mp4', MP4);
    // 最短合法 ID3v2 头正好 10 字节，必须完整读取后再交给 isMp3 判定。
    const minimumId3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    const validAudio = await putMedia(root, 'mp3', minimumId3);
    const demo = makeDemo();
    const relinked = replaceProjectMedia(withMedia(demo, { image, video, voice: '1'.repeat(64) }), 'audio', '1'.repeat(64), {
      id: validAudio,
      frames: 30,
    });
    assert.deepEqual(await checkProjectMedia(root, relinked), []);

    const truncatedId3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00]);
    const badAudio = await putMedia(root, 'mp3', truncatedId3);
    const broken = withMedia(demo, { image, video, voice: badAudio });
    const missing = await checkProjectMedia(root, broken);
    assert.deepEqual(missing.map((item) => [item.kind, item.id]), [['audio', badAudio]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('project.import.check validates duplicates and media over WebSocket', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-import-route-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const image = await putMedia(root, 'jpg', JPEG);
  const demo = makeDemo();
  const existing = withMedia(demo, { image });
  const store = new ProjectStore(root);
  const saved = await store.save(existing);
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;
  const routes = createRoutes({ store, port, exportsDir: join(root, 'exports') });
  server.on('upgrade', routes.handleUpgrade);
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
  t.after(() => { ws.terminate(); routes.dispose(); server.close(); });
  await once(ws, 'open');
  async function invoke(method: string, params: object) {
    const id = randomUUID();
    ws.send(JSON.stringify({ id, method, params }));
    while (true) {
      const [data] = await once(ws, 'message');
      const reply = JSON.parse(data.toString());
      if (reply.id === id) return reply;
    }
  }

  const sameName = { ...existing, id: randomUUID(), revision: 0 };
  const duplicate = await invoke('project.import.check', { project: sameName });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.result.duplicate, true);
  assert.equal(duplicate.result.suggestedName, saved.name + ' 副本');
  assert.deepEqual(duplicate.result.missing, []);
  assert.ok(duplicate.result.existingNames.includes(saved.name));

  const [first, ...rest] = existing.shots;
  const missingProject = ProjectSchema.parse({
    ...existing,
    id: randomUUID(),
    name: '跨工作区工程',
    shots: [
      { ...first, placed: { ...first.placed, image: { id: '9'.repeat(64), prompt: '缺失', model: 'local' } } },
      ...rest,
    ],
  });
  const checked = await invoke('project.import.check', { project: missingProject });
  assert.equal(checked.ok, true);
  assert.equal(checked.result.duplicate, false);
  assert.deepEqual(checked.result.missing.map((item: { kind: string; id: string; shots: number[] }) => [item.kind, item.id, item.shots]), [['image', '9'.repeat(64), [1]]]);

  const invalid = await invoke('project.import.check', { project: { id: randomUUID() } });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'BAD_REQUEST');
});
