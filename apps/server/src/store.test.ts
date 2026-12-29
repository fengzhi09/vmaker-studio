import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeProject, type Project } from '@vmaker/shared';
import { ProjectStore, StoreError } from './store.js';

async function withTempRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-store-'));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function errCode(error: unknown): string {
  assert.ok(error instanceof StoreError, `期望 StoreError，实际：${String(error)}`);
  assert.ok(error.message.length > 0);
  return error.code;
}

function freshProject(name = '测试项目'): Project {
  return makeProject(name, '第一镜讲开场。第二镜讲过程，包含足够字数来形成分镜。');
}

test('保存新项目递增版本，get 读回一致', async () => {
  await withTempRoot(async (root) => {
    const store = new ProjectStore(root);
    const project = freshProject();
    assert.equal(project.revision, 0);
    const saved = await store.save(project);
    assert.equal(saved.revision, 1);
    assert.deepEqual(await store.get(project.id), saved);
    assert.equal(project.revision, 0, '不修改输入对象');

    const again = await store.save({ ...saved, name: '改名项目' });
    assert.equal(again.revision, 2);
    assert.equal(again.name, '改名项目');
    const fetched = await store.get(project.id);
    assert.equal(fetched.revision, 2);
    assert.equal(fetched.name, '改名项目');
  });
});

test('并发保存同 id 串行，旧版本冲突被拒绝', async () => {
  await withTempRoot(async (root) => {
    const store = new ProjectStore(root);
    const base = await store.save(freshProject());
    const results = await Promise.allSettled([
      store.save({ ...base, name: 'A' }),
      store.save({ ...base, name: 'B' }),
      store.save({ ...base, name: 'C' }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(ok.length, 1);
    assert.equal(failed.length, 2);
    for (const item of failed) assert.equal(errCode(item.reason), 'CONFLICT');
    const final = await store.get(base.id);
    assert.equal(final.revision, 2);
  });
});

test('并发保存不同 id 全部成功且无临时文件残留', async () => {
  await withTempRoot(async (root) => {
    const store = new ProjectStore(root);
    const projects = Array.from({ length: 8 }, (_, i) => freshProject(`项目${i}`));
    const saved = await Promise.all(projects.map((p) => store.save(p)));
    assert.equal(saved.length, 8);
    for (const s of saved) assert.equal(s.revision, 1);
    const files = await readdir(join(root, 'projects'));
    assert.equal(files.filter((f) => f.endsWith('.tmp')).length, 0);
    assert.equal(files.filter((f) => f.endsWith('.json')).length, 8);
  });
});

test('模拟重开：新实例读取同一目录', async () => {
  await withTempRoot(async (root) => {
    const first = new ProjectStore(root);
    const saved = await first.save(freshProject('重开项目'));
    const second = new ProjectStore(root);
    assert.deepEqual(await second.get(saved.id), saved);
    const list = await second.list();
    assert.deepEqual(list, [{ id: saved.id, name: '重开项目', revision: 1 }]);
    const next = await second.save({ ...saved, revision: saved.revision });
    assert.equal(next.revision, 2);
    assert.deepEqual(await first.get(saved.id), next);
  });
});

test('list 按更新时间倒序，忽略非 UUID 与 tmp 文件', async () => {
  await withTempRoot(async (root) => {
    const store = new ProjectStore(root);
    assert.deepEqual(await store.list(), []);
    const a = await store.save(freshProject('早'));
    const b = await store.save(freshProject('中'));
    const c = await store.save(freshProject('晚'));
    const dir = join(root, 'projects');
    const t1 = new Date('2026-01-01T00:00:00Z');
    const t2 = new Date('2026-01-02T00:00:00Z');
    const t3 = new Date('2026-01-03T00:00:00Z');
    await utimes(join(dir, `${a.id}.json`), t1, t1);
    await utimes(join(dir, `${b.id}.json`), t3, t3);
    await utimes(join(dir, `${c.id}.json`), t2, t2);
    await writeFile(join(dir, 'notes.txt'), 'x');
    await writeFile(join(dir, `.${a.id}.abc.tmp`), '{}');
    await writeFile(join(dir, 'not-a-uuid.json'), '{}');
    const list = await store.list();
    assert.deepEqual(list.map((p) => p.name), ['中', '晚', '早']);
    assert.ok(list.every((p) => Object.keys(p).sort().join(',') === 'id,name,revision'));
  });
});

test('不存在的项目与损坏文件有明确错误', async () => {
  await withTempRoot(async (root) => {
    const store = new ProjectStore(root);
    const missingId = freshProject().id;
    await assert.rejects(store.get(missingId), (e) => errCode(e) === 'NOT_FOUND');

    const project = freshProject('待损坏');
    await store.save(project);
    const file = join(root, 'projects', `${project.id}.json`);
    await writeFile(file, '{broken');
    await assert.rejects(store.get(project.id), (e) => errCode(e) === 'CORRUPT');
    await assert.rejects(store.save({ ...project, revision: 1 }), (e) => errCode(e) === 'CORRUPT');

    await writeFile(file, JSON.stringify({ id: project.id, name: 'x' }));
    await assert.rejects(store.get(project.id), (e) => errCode(e) === 'CORRUPT');
    assert.equal(await readFile(file, 'utf8'), JSON.stringify({ id: project.id, name: 'x' }));
  });
});

test('id 越界与非法参数被拒绝，且不会写到 projects 之外', async () => {
  await withTempRoot(async (root) => {
    const store = new ProjectStore(root);
    for (const bad of ['../escape', '..\\escape', `${freshProject().id}/x`, 'not-a-uuid']) {
      await assert.rejects(store.get(bad), (e) => errCode(e) === 'INVALID_ID');
    }
    const project = freshProject();
    await assert.rejects(store.save({ ...project, id: '../escape' as string }), (e) => errCode(e) === 'INVALID_DATA');
    await assert.rejects(store.save(null as unknown as Project), (e) => errCode(e) === 'INVALID_DATA');
    await assert.rejects(
      store.save({ ...project, name: '' }),
      (e) => errCode(e) === 'INVALID_DATA',
    );
    await assert.rejects(
      store.save({ ...project, shots: [] }),
      (e) => errCode(e) === 'INVALID_DATA',
    );
    const entries = await readdir(root).catch(() => []);
    assert.ok(!entries.some((n) => n.includes('escape')));
  });
});

test('新建时版本非 0 判 CONFLICT，损坏数据不覆盖', async () => {
  await withTempRoot(async (root) => {
    const store = new ProjectStore(root);
    const project = freshProject();
    await assert.rejects(store.save({ ...project, revision: 3 }), (e) => errCode(e) === 'CONFLICT');
    await assert.rejects(store.get(project.id), (e) => errCode(e) === 'NOT_FOUND');
  });
});
