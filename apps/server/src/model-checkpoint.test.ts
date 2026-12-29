import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ModelSpecSchema } from '@vmaker/shared';
import { generateModel } from './model-program.js';
import { buildScene } from './scenes.js';
import {
  MODEL_CHECKPOINT_TTL_MS,
  modelCheckpointKey,
  modelSpecHash,
  readModelCheckpoint,
  writeModelCheckpoint,
} from './model-checkpoint.js';
import { V5_MODELS } from './provider-targets.js';

const signal = new AbortController().signal;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

function mockChat(replies: Array<{ content?: string; model?: string }>) {
  const posts: Array<Record<string, unknown>> = [];
  let index = 0;
  const original = https.request;
  https.request = ((_url: string, _opts: object, respond: (arg: object) => void) => ({
    on() {},
    end(payload: string) {
      posts.push(JSON.parse(payload) as Record<string, unknown>);
      const reply = replies[index++] ?? replies[replies.length - 1]!;
      const data = {
        model: reply.model ?? V5_MODELS.code,
        usage: { total_tokens: 99 },
        choices: [{ finish_reason: 'stop', message: { content: reply.content ?? '' } }],
      };
      respond({
        statusCode: 200,
        headers: {},
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(data)); },
      });
    },
  })) as unknown as typeof https.request;
  return { posts, restore: () => { https.request = original; } };
}

function specContent(name = '测试底座'): string {
  return JSON.stringify({
    parts: [{
      name, shape: 'box', color: '#334455', position: [0, 0.5, 0], rotation: [0, 0, 0], size: [1, 1, 1],
      material: 'wood',
    }],
  });
}

async function makeRoot(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-checkpoint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: 'sk-not-real-checkpoint-test',
  }));
  return root;
}

async function writeRef(root: string, bytes = JPEG): Promise<string> {
  const id = createHash('sha256').update(bytes).digest('hex');
  await mkdir(join(root, 'media'), { recursive: true });
  await writeFile(join(root, 'media', `${id}.jpg`), bytes);
  return id;
}

test('建模断点键覆盖项目、主题、提示词、参考图、档位与生成方式/模型', () => {
  const base = {
    projectId: 'p1', subject: 'prop', prompt: '按图建模', referenceImageId: 'a'.repeat(64),
    detail: 'high', method: 'mcode', model: 'm1',
  };
  const key = modelCheckpointKey(base);
  assert.match(key, /^[a-f0-9]{64}$/);
  const changes: Array<[string, Partial<typeof base>]> = [
    ['项目', { projectId: 'p2' }],
    ['主题', { subject: 'scene' }],
    ['提示词', { prompt: '按图建模 ' }],
    ['参考图', { referenceImageId: 'b'.repeat(64) }],
    ['档位', { detail: 'ultra' }],
    ['生成方式', { method: 'minimax' }],
    ['模型', { model: 'm2' }],
  ];
  for (const [label, patch] of changes) {
    assert.notEqual(modelCheckpointKey({ ...base, ...patch }), key, `${label}变化必须得到不同键`);
  }
});

test('断点键与 spec 哈希按 UTF-8 字节取摘要且签名稳定', () => {
  const base = {
    projectId: 'p1', subject: 'prop', prompt: '按图建模', referenceImageId: 'a'.repeat(64),
    detail: 'high', method: 'mcode', model: 'm1',
  };
  const key = modelCheckpointKey(base);
  assert.equal(key, 'fe63faf6b24cf5ec7156f4b1f8ac429e20b56e8b8ff3b11b07497edcd10fb24c');
  const raw = JSON.stringify([
    'vmaker-model-checkpoint-v1', base.projectId, base.subject, base.prompt,
    base.referenceImageId, base.detail, base.method, base.model,
  ]);
  assert.equal(key, createHash('sha256').update(Buffer.from(raw, 'utf8')).digest('hex'));
  assert.equal(modelCheckpointKey({ ...base }), key);

  const spec = ModelSpecSchema.parse(JSON.parse(specContent()));
  const stable = '{"parts":[{"color":"#334455","material":"wood","name":"测试底座","position":[0,0.5,0],"rotation":[0,0,0],"shape":"box","size":[1,1,1]}]}';
  assert.equal(modelSpecHash(spec), createHash('sha256').update(Buffer.from(stable, 'utf8')).digest('hex'));
  assert.equal(modelSpecHash(spec), modelSpecHash(ModelSpecSchema.parse(JSON.parse(specContent()))));
});

test('model.generate.one 首次成功留断点，同内容重试零调用命中，显式重建不命中', async (t) => {
  const root = await makeRoot(t);
  const id = await writeRef(root);
  const mock = mockChat([{ content: specContent('外壳') }, { content: specContent('显式重建') }]);
  t.after(() => mock.restore());
  const projectId = randomUUID();
  const params = {
    projectId, prompt: '按参考图做统一产品', referenceImageId: id, detail: 'high', subject: 'prop', review: false,
  };
  const first = await generateModel(params, root, signal);
  assert.equal(mock.posts.length, 1);
  assert.equal(first.parts[0]!.name, '外壳');

  const cacheDir = join(root, 'model-checkpoints');
  const files = (await readdir(cacheDir)).filter((name) => name.endsWith('.json'));
  assert.equal(files.length, 1);
  const cacheText = await readFile(join(cacheDir, files[0]!), 'utf8');
  assert.doesNotMatch(cacheText, /sk-not-real-checkpoint-test/, '断点不得保存密钥');
  assert.doesNotMatch(cacheText, new RegExp(JPEG.toString('base64').slice(0, 16)), '断点不得保存原图');
  assert.equal(cacheText.includes('按参考图做统一产品'), false, '断点不保存提示词明文');

  const retry = await generateModel(params, root, signal);
  assert.equal(mock.posts.length, 1, '同键重试命中断点不得再次计费');
  assert.deepEqual(retry, first);

  const otherProject = await generateModel({ ...params, projectId: randomUUID() }, root, signal);
  assert.equal(mock.posts.length, 2, '不同项目不得复用断点');
  assert.equal(otherProject.parts[0]!.name, '显式重建');

  const explicit = await generateModel({
    ...params, spec: { parts: [{ name: '已有件', shape: 'box', color: '#112233', size: [1, 1, 1], position: [0, 0.5, 0], rotation: [0, 0, 0] }] },
  }, root, signal);
  assert.equal(mock.posts.length, 3, '显式传入 spec 不得命中断点');
  assert.equal(explicit.parts[0]!.name, '显式重建');

  const noReviewFalse = await generateModel({ ...params, review: undefined }, root, signal);
  assert.equal(mock.posts.length, 4, 'review 非显式 false 不得命中首次断点');
  assert.equal(noReviewFalse.parts[0]!.name, '显式重建');
});

test('断点每次校验参考图引用与 abort，媒体失效不命中', async (t) => {
  const root = await makeRoot(t);
  const id = await writeRef(root);
  const mock = mockChat([{ content: specContent() }]);
  t.after(() => mock.restore());
  const params = {
    projectId: randomUUID(), prompt: '按图建模', referenceImageId: id, detail: 'medium', subject: 'prop', review: false,
  };
  await generateModel(params, root, signal);
  assert.equal(mock.posts.length, 1);

  const files = (await readdir(join(root, 'model-checkpoints'))).filter((name) => name.endsWith('.json'));
  assert.equal(files.length, 1);
  const key = files[0]!.replace(/\.json$/, '');
  const cached = await readModelCheckpoint(root, key, signal);
  assert.ok(cached);

  await assert.rejects(readModelCheckpoint(root, key, AbortSignal.abort()), (err: Error) => err.name === 'AbortError');
  await assert.rejects(
    writeModelCheckpoint(root, 'c'.repeat(64), cached!, AbortSignal.abort()),
    (err: Error) => err.name === 'AbortError',
  );

  await rm(join(root, 'media', `${id}.jpg`));
  await assert.rejects(generateModel(params, root, signal), { code: 'BAD_REQUEST' });
  assert.equal(mock.posts.length, 1, '参考图失效应直接拒绝，不得命中旧断点或调用模型');
});

test('断点短时过期、损坏或目录不可用均回退原流程', async (t) => {
  const root = await makeRoot(t);
  const id = await writeRef(root);
  const projectId = randomUUID();
  const prompt = '按图建模';
  const mock = mockChat([{ content: specContent('一') }, { content: specContent('二') }, { content: specContent('三') }]);
  t.after(() => mock.restore());
  const params = {
    projectId, prompt, referenceImageId: id, detail: 'high', subject: 'prop', review: false,
  };
  const first = await generateModel(params, root, signal);
  assert.equal(mock.posts.length, 1);

  const files = (await readdir(join(root, 'model-checkpoints'))).filter((name) => name.endsWith('.json'));
  const file = join(root, 'model-checkpoints', files[0]!);
  const parsed = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;

  await writeFile(file, JSON.stringify({ ...parsed, createdAt: Date.now() - MODEL_CHECKPOINT_TTL_MS - 1000 }));
  assert.equal(await readModelCheckpoint(root, files[0]!.replace(/\.json$/, ''), signal), undefined, '过期断点应不可读');
  const second = await generateModel(params, root, signal);
  assert.equal(mock.posts.length, 2, '过期断点不得命中，必须重新生成');
  assert.equal(second.parts[0]!.name, '二');

  await writeFile(file, '{broken-json');
  const third = await generateModel(params, root, signal);
  assert.equal(mock.posts.length, 3, '损坏断点不得破坏原流程，应正常重新生成');
  assert.equal(third.parts[0]!.name, '三');
  assert.deepEqual(first.parts[0]!.name, '一');

  const plainRoot = await makeRoot(t);
  const plainId = await writeRef(plainRoot);
  await writeFile(join(plainRoot, 'model-checkpoints'), 'not-a-directory');
  const fourth = await generateModel({ ...params, projectId: randomUUID(), referenceImageId: plainId }, plainRoot, signal);
  assert.equal(mock.posts.length, 4, '断点不可用时仍完成建模并调用模型');
  assert.equal(fourth.parts[0]!.name, '三');
});

test('scene.build.one 成功打包后断点失效，打包失败则保留供重试', async (t) => {
  const root = await makeRoot(t);
  const id = await writeRef(root);
  const mock = mockChat([{ content: specContent('首包') }, { content: specContent('重建') }]);
  t.after(() => mock.restore());
  const params = {
    projectId: randomUUID(), prompt: '按图做场景道具', referenceImageId: id, detail: 'low', subject: 'prop', review: false,
  };
  const generated = await generateModel(params, root, signal);
  assert.equal(mock.posts.length, 1);

  await assert.rejects(buildScene({ name: '无效打包', spec: { parts: 'bad' } }, root, signal), { code: 'BAD_REQUEST' });
  const retryAfterFailure = await generateModel(params, root, signal);
  assert.equal(mock.posts.length, 1, '打包失败后重试仍命中断点、不再计费');
  assert.deepEqual(retryAfterFailure, generated);

  const built = await buildScene({
    name: '断点测试模型', spec: generated, sheetId: id, detail: 'low', color: '#ffffff',
  }, root, signal);
  assert.match(built.src, /^[a-f0-9]{64}$/);
  const left = (await readdir(join(root, 'model-checkpoints'))).filter((name) => name.endsWith('.json'));
  assert.equal(left.length, 0, 'scene.build.one 成功后必须清除对应断点');

  const rebuilt = await generateModel(params, root, signal);
  assert.equal(mock.posts.length, 2, '成功后再次显式生成必须重新调用模型');
  assert.equal(rebuilt.parts[0]!.name, '重建');
});
