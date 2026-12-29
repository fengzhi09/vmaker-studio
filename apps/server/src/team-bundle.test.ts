import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectSchema, makeProject, type Project } from '@vmaker/shared';
import { sha256Hex } from './media-files.js';
import { ProjectStore } from './store.js';
import { importTeamBundle, makeTeamBundle } from './team-bundle.js';

const MAGIC = Buffer.from('VMKTBND1', 'ascii');

const jpg1 = await readFile(new URL('../../../apps/web/public/library/rock.jpg', import.meta.url));
const jpg2 = await readFile(new URL('../../../apps/web/public/library/folk.jpg', import.meta.url));
const mp4 = await readFile(new URL('../../../apps/web/public/library/fox-run.mp4', import.meta.url));
const glb = await readFile(new URL('../../../engines/godot/cast/musicians.glb', import.meta.url));
const mp3 = execFileSync('ffmpeg', [
  '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2:sample_rate=48000', '-f', 'mp3', 'pipe:1',
]);

const hashes = {
  jpg1: sha256Hex(jpg1),
  jpg2: sha256Hex(jpg2),
  mp3: sha256Hex(mp3),
  mp4: sha256Hex(mp4),
  glb: sha256Hex(glb),
};

async function tempRoot(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-team-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function putFile(root: string, dir: 'media' | 'models', name: string, data: Buffer) {
  await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, dir, name), data);
}

async function seedSource(root: string) {
  await putFile(root, 'media', hashes.jpg1 + '.jpg', jpg1);
  await putFile(root, 'media', hashes.jpg2 + '.jpg', jpg2);
  await putFile(root, 'media', hashes.mp3 + '.mp3', mp3);
  await putFile(root, 'media', hashes.mp4 + '.mp4', mp4);
  await putFile(root, 'models', hashes.glb + '.glb', glb);
  // 未被工程引用的文件不应进入工程包。
  await putFile(root, 'media', sha256Hex(Buffer.concat([jpg1, Buffer.from('x')])) + '.jpg', Buffer.concat([jpg1, Buffer.from('x')]));
  await putFile(root, 'models', sha256Hex(Buffer.concat([glb, Buffer.from('y')])) + '.glb', Buffer.concat([glb, Buffer.from('y')]));
}

function buildProject(): Project {
  const base = makeProject('团队工程往返', '第一镜讲开场。');
  const shot = base.shots[0]!;
  const { image: _previousImage, ...sceneBase } = shot.placed;
  const imageScene = {
    ...shot.placed,
    image: { id: hashes.jpg1, prompt: '真实图片', model: 'local' },
  };
  const modelAsset = {
    id: randomUUID(),
    name: '乐手模型',
    spec: { parts: [], base: { src: hashes.glb } },
  };
  const animScene = {
    ...sceneBase,
    animation: {
      id: hashes.mp4,
      frames: 30,
      model: 'local' as const,
      prompt: '本地视频',
      live: { asset: modelAsset },
    },
  };
  const end = Math.min(10, shot.frames);
  const project: Project = {
    ...base,
    shots: [{
      ...shot,
      choices: [imageScene, animScene],
      selected: 0,
      placed: imageScene,
      voice: { id: hashes.mp3, text: '短句', voice: 'zh', speed: 1, frames: 30, model: 'local' },
      motion: {
        trim: { src: hashes.mp4, start: 0, end },
        layers: [{ id: randomUUID(), src: hashes.mp4, start: 0, end, name: '叠加', x: 50, y: 50, scale: 100 }],
      },
      models3d: [{
        id: randomUUID(),
        asset: modelAsset,
        start: 0,
        end,
        x: 50,
        y: 50,
        scale: 100,
        rotation: [0, 0, 0],
        spin: 0,
      }],
      cinema: {
        reference: hashes.jpg1,
        characterAsset: {
          id: randomUUID(),
          name: '角色',
          color: '#abcdef',
          kind: 'character',
          model: 'rock',
          description: '测试角色',
          design: { sheet: hashes.jpg2, look: 1, style: 'casual', src: hashes.glb },
        },
      },
    }],
    sounds: [{
      src: hashes.mp3,
      sourceFrames: 60,
      model: 'local',
      id: randomUUID(),
      kind: 'effect',
      name: '音效',
      start: 0,
      offset: 0,
      frames: 30,
      gain: 1,
      fadeIn: 0,
      fadeOut: 0,
      loop: false,
      muted: false,
    }],
  };
  return ProjectSchema.parse(project);
}

function rawBundle(manifest: unknown, payloads: Buffer[]): Buffer {
  const body = Buffer.from(JSON.stringify(manifest), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  return Buffer.concat([MAGIC, len, body, ...payloads]);
}

test('两个独立数据目录往返：真实图片、视频、音频和 GLB 原样导入并生成新工程', async (t) => {
  const rootA = await tempRoot(t);
  const rootB = await tempRoot(t);
  await seedSource(rootA);
  const project = buildProject();
  const bundle = await makeTeamBundle(rootA, project);
  assert.ok(bundle.size > hashes.jpg1.length && bundle.size > 0);
  await access(bundle.path);

  const storeB = new ProjectStore(rootB);
  const saved = await importTeamBundle(rootB, storeB, bundle.path);
  assert.notEqual(saved.id, project.id);
  assert.equal(saved.name, project.name);
  const imported = await storeB.get(saved.id);
  assert.equal(imported.revision, 1);
  assert.deepEqual({ ...imported, id: project.id, revision: project.revision }, project);

  const mediaFiles = await readdir(join(rootB, 'media'));
  assert.deepEqual(mediaFiles.filter((name) => name.startsWith('.') === false).sort(), [
    hashes.jpg1 + '.jpg', hashes.jpg2 + '.jpg', hashes.mp3 + '.mp3', hashes.mp4 + '.mp4',
  ].sort());
  const modelFiles = await readdir(join(rootB, 'models'));
  assert.deepEqual(modelFiles, [hashes.glb + '.glb']);
  assert.deepEqual(await readFile(join(rootB, 'media', hashes.jpg1 + '.jpg')), jpg1);
  assert.deepEqual(await readFile(join(rootB, 'media', hashes.jpg2 + '.jpg')), jpg2);
  assert.deepEqual(await readFile(join(rootB, 'media', hashes.mp3 + '.mp3')), mp3);
  assert.deepEqual(await readFile(join(rootB, 'media', hashes.mp4 + '.mp4')), mp4);
  assert.deepEqual(await readFile(join(rootB, 'models', hashes.glb + '.glb')), glb);

  await bundle.cleanup();
  await assert.rejects(access(bundle.path));
  await bundle.cleanup();
});

test('引用文件缺失、哈希不符、类型不符时打包失败且不留下临时目录', async (t) => {
  const base = await tempRoot(t);
  const project = buildProject();

  const missing = await tempRoot(t);
  await mkdir(join(missing, 'media'), { recursive: true });
  await mkdir(join(missing, 'models'), { recursive: true });
  await assert.rejects(makeTeamBundle(missing, project), /不存在、是符号链接或不可读/);
  assert.deepEqual(await readdir(missing).then((items) => items.filter((n) => n.includes('.team-bundle-'))), []);

  const wrongHash = await tempRoot(t);
  await seedSource(wrongHash);
  const badHashId = sha256Hex(Buffer.from('different bytes'));
  await putFile(wrongHash, 'media', badHashId + '.jpg', jpg1);
  const hashProject = ProjectSchema.parse({
    ...project,
    shots: [{
      ...project.shots[0]!,
      choices: [{ ...project.shots[0]!.choices[0]!, image: { id: badHashId, prompt: '坏哈希', model: 'local' } }],
      placed: { ...project.shots[0]!.placed, image: { id: badHashId, prompt: '坏哈希', model: 'local' } },
      cinema: undefined,
      voice: undefined,
      motion: undefined,
      models3d: undefined,
    }],
    sounds: undefined,
  });
  await assert.rejects(makeTeamBundle(wrongHash, hashProject), /校验失败/);

  const wrongType = await tempRoot(t);
  await mkdir(join(wrongType, 'media'), { recursive: true });
  await mkdir(join(wrongType, 'models'), { recursive: true });
  await putFile(wrongType, 'media', hashes.mp3 + '.jpg', mp3);
  const typeProject = ProjectSchema.parse({
    ...project,
    shots: [{
      ...project.shots[0]!,
      choices: [{ ...project.shots[0]!.choices[0]!, image: { id: hashes.mp3, prompt: '错类型', model: 'local' } }],
      placed: { ...project.shots[0]!.placed, image: { id: hashes.mp3, prompt: '错类型', model: 'local' } },
      cinema: undefined,
      voice: undefined,
      motion: undefined,
      models3d: undefined,
    }],
    sounds: undefined,
  });
  await assert.rejects(makeTeamBundle(wrongType, typeProject), /格式无效/);
  assert.ok(base);
});

test('源媒体为符号链接时拒绝打包', async (t) => {
  const root = await tempRoot(t);
  await mkdir(join(root, 'media'), { recursive: true });
  await mkdir(join(root, 'models'), { recursive: true });
  await writeFile(join(root, 'real.jpg'), jpg1);
  await symlink(join(root, 'real.jpg'), join(root, 'media', hashes.jpg1 + '.jpg'));
  const base = makeProject('符号链接', '第一镜讲开场。');
  const project = ProjectSchema.parse({
    ...base,
    shots: [{
      ...base.shots[0]!,
      choices: [{ ...base.shots[0]!.choices[0]!, image: { id: hashes.jpg1, prompt: '符号链接', model: 'local' } }],
      placed: { ...base.shots[0]!.placed, image: { id: hashes.jpg1, prompt: '符号链接', model: 'local' } },
    }],
  });
  await assert.rejects(makeTeamBundle(root, project), /不存在、是符号链接或不可读/);
});

test('工程包损坏、截断、哈希不符或清单与引用不一致时拒绝导入', async (t) => {
  const rootA = await tempRoot(t);
  await seedSource(rootA);
  const project = buildProject();
  const bundle = await makeTeamBundle(rootA, project);
  t.after(() => bundle.cleanup());
  const bytes = await readFile(bundle.path);

  const rootB = await tempRoot(t);
  const storeB = new ProjectStore(rootB);

  const tampered = Buffer.from(bytes);
  tampered[tampered.length - 1] = (tampered[tampered.length - 1]! ^ 0xff);
  const badPath = join(rootB, 'tampered.vmtb');
  await writeFile(badPath, tampered);
  await assert.rejects(importTeamBundle(rootB, storeB, badPath), /校验失败|格式无效/);

  const shortPath = join(rootB, 'short.vmtb');
  await writeFile(shortPath, bytes.subarray(0, bytes.length - 1));
  await assert.rejects(importTeamBundle(rootB, storeB, shortPath), /大小与清单不一致|不完整/);

  const badMagic = Buffer.from(bytes);
  badMagic[0] = 0x58;
  const magicPath = join(rootB, 'magic.vmtb');
  await writeFile(magicPath, badMagic);
  await assert.rejects(importTeamBundle(rootB, storeB, magicPath), /格式无效/);

  const dangling = rawBundle({ version: 1, project, files: [] }, []);
  const danglingPath = join(rootB, 'dangling.vmtb');
  await writeFile(danglingPath, dangling);
  await assert.rejects(importTeamBundle(rootB, storeB, danglingPath), /与工程引用不一致/);

  const plain = makeProject('无引用', '第一镜讲开场。');
  const extraId = sha256Hex(jpg2);
  const extra = rawBundle({
    version: 1,
    project: plain,
    files: [{ kind: 'image', id: extraId, size: jpg2.length }],
  }, [jpg2]);
  const extraPath = join(rootB, 'extra.vmtb');
  await writeFile(extraPath, extra);
  await assert.rejects(importTeamBundle(rootB, storeB, extraPath), /与工程引用不一致/);

  assert.deepEqual(await storeB.list(), []);
  const media = await readdir(join(rootB, 'media')).catch(() => []);
  assert.equal(media.filter((name) => name.endsWith('.jpg') || name.endsWith('.mp3') || name.endsWith('.mp4')).length, 0);
});

test('恶意路径和清单字段被拒绝，不写出目标目录之外', async (t) => {
  const root = await tempRoot(t);
  const store = new ProjectStore(root);
  const plain = makeProject('恶意清单', '第一镜讲开场。');
  const evil = rawBundle({
    version: 1,
    project: plain,
    files: [{ kind: 'image', id: '../../escape', size: 1, name: '../../escape.jpg' }],
  }, [Buffer.from([0xff])]);
  const bundlePath = join(root, 'evil.vmtb');
  await writeFile(bundlePath, evil);
  await assert.rejects(importTeamBundle(root, store, bundlePath), /工程清单格式无效/);
  await assert.rejects(access(join(root, '..', 'escape.jpg')));
  await assert.rejects(access(join(root, 'escape.jpg')));
  assert.deepEqual(await store.list(), []);

  const linkBundle = join(root, 'link.vmtb');
  await symlink(bundlePath, linkBundle);
  await assert.rejects(importTeamBundle(root, store, linkBundle), /不存在、是符号链接或不可读/);
});

test('导入不覆盖已有数据：已有工程和已有媒体保持不变，重复导入生成新工程', async (t) => {
  const rootA = await tempRoot(t);
  await seedSource(rootA);
  const source = buildProject();
  const bundle = await makeTeamBundle(rootA, source);
  t.after(() => bundle.cleanup());

  const rootB = await tempRoot(t);
  const storeB = new ProjectStore(rootB);
  const existing = await storeB.save(makeProject('已有工程', '已有内容。'));
  const sourceWithSameId = ProjectSchema.parse({ ...source, id: existing.id });
  const bundle2 = await makeTeamBundle(rootA, sourceWithSameId);
  t.after(() => bundle2.cleanup());

  const spyInputs: Project[] = [];
  class SpyStore extends ProjectStore {
    override async save(input: Project) {
      spyInputs.push(input);
      return super.save(input);
    }
  }
  const spy = new SpyStore(rootB);
  const first = await importTeamBundle(rootB, spy, bundle2.path);
  assert.notEqual(first.id, existing.id);
  assert.equal(spyInputs[0]?.revision, 0);
  assert.equal(spyInputs[0]?.id, first.id);
  assert.deepEqual(await storeB.get(existing.id), existing);

  const imagePath = join(rootB, 'media', hashes.jpg1 + '.jpg');
  const before = await stat(imagePath);
  const second = await importTeamBundle(rootB, spy, bundle.path);
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.id, existing.id);
  const after = await stat(imagePath);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal((await storeB.list()).length, 3);
});

test('目标目录已有同名但内容不同的媒体时拒绝导入且不覆盖', async (t) => {
  const rootA = await tempRoot(t);
  await seedSource(rootA);
  const bundle = await makeTeamBundle(rootA, buildProject());
  t.after(() => bundle.cleanup());

  const rootB = await tempRoot(t);
  await putFile(rootB, 'media', hashes.jpg1 + '.jpg', jpg2);
  const storeB = new ProjectStore(rootB);
  await assert.rejects(importTeamBundle(rootB, storeB, bundle.path), /拒绝覆盖/);
  assert.deepEqual(await readFile(join(rootB, 'media', hashes.jpg1 + '.jpg')), jpg2);
  assert.deepEqual(await storeB.list(), []);
  const leftovers = (await readdir(join(rootB, 'media'))).filter((name) => name.startsWith('.'));
  assert.deepEqual(leftovers, []);
});
