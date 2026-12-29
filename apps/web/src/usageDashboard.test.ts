import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { modelLabel } from './usage';
import { calendar, dayKey, groupBy, summarize, usageRows, type UsageProject } from './usageStats';

const request = (patch: Partial<UsageProject['entries'][number]> = {}): UsageProject['entries'][number] => ({
  id: randomUUID(), model: 'MiniMax-M4', at: '2026-12-16T07:50:00Z', stage: 'director', status: 'ok', ...patch,
});
function project(...entries: UsageProject['entries']): UsageProject {
  return { id: randomUUID(), name: '同名工程', entries, images: [], audio: [] };
}

test('月历按周一排列，支持跨年和闰日', () => {
  assert.equal(calendar('2024-02').days.at(-1), '2024-02-29');
  assert.equal(calendar('2026-02').offset, 6);
  assert.equal(calendar('2026-12').next, '2027-01');
  assert.equal(calendar('2026-01').prev, '2025-12');
});

test('同名项目按 ID 区分，重试独立保留，含偏移的时间按本地日历归组', () => {
  const retry = request({ at: '2026-12-17T00:00:01+08:00', stage: 'code', shot: 2 });
  const first = project(retry, request({ status: 'error', stage: 'code', shot: 2 }));
  const second = project(request({ at: '2026-12-16T16:00:01Z' }));
  const rows = usageRows([first, second]);
  assert.equal(rows[2].entry.status, 'error');
  assert.equal(rows[0].day, rows[1].day);
  assert.equal(rows[0].day, dayKey(new Date(Date.UTC(2026, 11, 16, 16, 0, 1))));
  assert.deepEqual([...groupBy(rows, row => row.projectId).values()].map(group => group.length), [2, 1]);
});

test('堆叠柱扣除缓存与推理，旧回执只有总量时独立显示未拆分，零值和缺记录分开', () => {
  const rows = usageRows([project(
    request({ input: 80, cached: 30, output: 20, reasoning: 12 }),
    request({ total: 37 }), request({ total: 0 }), request({ status: 'cancelled' }),
    request({ input: 50, output: 3, total: 55 }),
  )]);
  const result = summarize(rows);
  assert.deepEqual(result.tokens, [50, 30, 11, 12, 89]);
  assert.equal(result.total, 192);
  assert.equal(result.known, 4);
  assert.equal(result.missing, 1);
});

test('不从总量猜测分类，分类矛盾不会让图表超过回执总额', () => {
  const result = summarize(usageRows([project(
    request({ total: 10, input: 9, cached: 10, output: 1 }),
    request({ total: 20, input: 30, output: 20 }),
    request({ total: 30, output: 8, reasoning: 1 }),
    request({ total: 70, cached: 7 }),
  )]));
  assert.deepEqual(result.tokens, [0, 7, 7, 1, 115]);
  assert.equal(result.total, result.tokens.reduce((a, b) => a + b));
});

test('图片和音频只增加各自请求数，不影响文本小计', () => {
  const data = project(request({ total: 90 }));
  data.images.push({ ...request(), stage: 'image', total: 777 });
  data.audio.push({ ...request(), stage: 'music', frames: 900 }, { ...request(), stage: 'voice', characters: 55 });
  const result = summarize(usageRows([data]));
  assert.equal(result.total, 90);
  assert.deepEqual(result.requests, [1, 1, 1, 1]);
});

test('MCODE 与官方音乐在模型筛选中独立分组，不推断平台模型版本', () => {
  const data = project();
  for (const model of ['mcode-music', 'music-3.0']) data.audio.push({ ...request(), stage: 'music', model });
  const models = groupBy(usageRows([data]), row => row.entry.model);
  assert.deepEqual([...models.keys()].map(modelLabel), ['MCODE 连接器', 'music-3.0']);
  assert.deepEqual(summarize(models.get('mcode-music')!).requests, [0, 0, 0, 1]);
});

test('模型堆叠使用每个模型已知的文本词元，重试独立计数，缺总量与媒体不进入堆叠', () => {
  const data = project(
    request({ total: 263 }), request({ total: 4, status: 'error' }),
    request({ model: 'MiniMax-M3.1-Flash', input: 15, output: 25, cached: 5, reasoning: 20 }),
    request({ model: 'MiniMax-M3.1-Flash', input: 15 }),
  );
  data.images.push({ ...request(), stage: 'image', total: 500 });
  const result = summarize(usageRows([data]));
  assert.deepEqual([...result.modelTokens], [['MiniMax-M4', 267], ['MiniMax-M3.1-Flash', 40]]);
  assert.equal([...result.modelTokens.values()].reduce((a, b) => a + b), result.total);
  assert.equal(result.missing, 1);
});
