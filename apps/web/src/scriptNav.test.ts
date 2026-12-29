import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeProject } from '@vmaker/shared';
import { SCRIPT_PAGE_SIZE, clampPage, pageCount, pageIndexes, searchShots } from './scriptNav';

test('分镜稿按页切片并限制越界页码', () => {
  assert.equal(SCRIPT_PAGE_SIZE, 6);
  assert.equal(pageCount(0), 1);
  assert.equal(pageCount(6), 1);
  assert.equal(pageCount(7), 2);
  assert.deepEqual(pageIndexes(8, 0), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(pageIndexes(8, 1), [6, 7]);
  assert.equal(clampPage(9, 8), 1);
  assert.equal(clampPage(-2, 8), 0);
});

test('搜索跨页命中标题、旁白、角色与镜号', () => {
  const text = Array.from({ length: 9 }, (_, i) => (i === 7 ? '跨页目标旁白。' : '普通旁白' + (i + 1) + '。')).join('\n');
  const project = makeProject('长稿', text);
  const hits = searchShots(project.shots, '跨页目标');
  assert.deepEqual(hits, [7]);
  assert.ok(hits[0]! >= SCRIPT_PAGE_SIZE, '目标位于第二页');
  assert.deepEqual(searchShots(project.shots, '镜头 9'), [8]);
  assert.equal(searchShots(project.shots, '  ').length, 9);
  assert.deepEqual(searchShots(project.shots, '不存在的词'), []);
});
