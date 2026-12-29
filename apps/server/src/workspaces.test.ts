import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkspaces } from './workspaces.js';

test('项目容器支持创建空项目、防止重名、乐观锁校验与删除', async () => {
  const root = await mkdtemp(join(process.cwd(), 'tmp', 'vmaker-workspaces-'));
  try {
    const ws = createWorkspaces(root);
    const initial = await ws('workspace.list.all', {});
    assert.deepEqual(initial, { revision: 0, items: [] });

    const id1 = randomUUID();
    const afterSave = await ws('workspace.save.one', {
      revision: 0,
      item: { id: id1, name: '极锋 S9 旗舰企划', description: '2 条广告 + 3 首 MV + 5 集短剧' },
    });
    assert.equal(afterSave.revision, 1);
    assert.equal(afterSave.items.length, 1);
    assert.equal(afterSave.items[0]?.name, '极锋 S9 旗舰企划');

    // 同名项目拒绝
    await assert.rejects(
      () => ws('workspace.save.one', {
        revision: 1,
        item: { id: randomUUID(), name: '极锋 S9 旗舰企划' },
      }),
      /已存在同名项目/,
    );

    // 过期 revision 拒绝
    await assert.rejects(
      () => ws('workspace.save.one', {
        revision: 0,
        item: { id: randomUUID(), name: '另一个项目' },
      }),
      /其他窗口更新/,
    );

    // 删除空项目
    const afterDelete = await ws('workspace.delete.one', { revision: 1, id: id1 });
    assert.equal(afterDelete.revision, 2);
    assert.equal(afterDelete.items.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
