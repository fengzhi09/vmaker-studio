import assert from 'node:assert/strict';
import test from 'node:test';
import { makeProject, type SceneItem } from '@vmaker/shared';
import { previewChanges, type Batch } from './objectBatch';
import { commonPresets, matchingObjects } from './sceneObjects';
import { type Operation, hitObjects, localOperations, replaceAnimations, sourceFrame, updateObjects } from './objectEdits';

const scene: SceneItem[] = [
  { id: 'lantern:1', label: '灯笼', kind: 'lantern', bounds: [642, 152, 50, 85] },
  { id: 'actor:1', label: '阿焰', kind: 'actor', bounds: [518, 144, 185, 407] },
  { id: 'bike:1', label: '自行车', kind: 'bike', bounds: [410, 360, 520, 280] },
  { id: 'basket:1', label: '车篮', kind: 'basket', bounds: [782, 346, 111, 75] },
  { id: 'buns:1', label: '包子', kind: 'buns', bounds: [805, 370, 60, 30] },
  { id: 'ribbon:1', label: '红领巾', kind: 'ribbon' },
];

test('点按时人物优先于背景灯笼，包子优先于车篮，框选排除背景', () => {
  const face = { x: 652, y: 171 }, bun = { x: 827, y: 378 };
  assert.deepEqual(hitObjects(scene, face, face, true), ['actor:1', 'lantern:1']);
  assert.deepEqual(hitObjects(scene, bun, bun, true), ['buns:1', 'basket:1', 'bike:1']);
  assert.deepEqual(hitObjects(scene, { x: 710, y: 333 }, { x: 512, y: 132 }, false), ['actor:1']);
});

test('Godot 拖框只需部分相交，前景按框内相交面积排序，单独框背景也能选中', () => {
  assert.deepEqual(hitObjects(scene, { x: 516, y: 140 }, { x: 519, y: 145 }, false), ['actor:1']);
  assert.deepEqual(hitObjects(scene, { x: 921, y: 480 }, { x: 800, y: 368 }, false),
    ['bike:1', 'basket:1', 'buns:1']);
  const backdrop = scene.slice(0, 1);
  assert.deepEqual(hitObjects(backdrop, { x: 641, y: 151 }, { x: 643, y: 153 }, false), ['lantern:1']);
  assert.deepEqual(hitObjects(backdrop, { x: 600, y: 130 }, { x: 642, y: 180 }, false), []);
});

test('组合指令仅隐藏包子，骑车与领巾可同时绑定，缺少人物时保留其他操作', () => {
  const ops = localOperations('车篮里的包子干掉，让阿焰骑上自行车，红领巾绑到脖子上', []);
  const result = updateObjects(scene, [], ops, []);
  assert.deepEqual(result.edits, [
    { id: 'buns:1', hidden: true }, { id: 'actor:1', bind: 'ride', target: 'bike:1' },
    { id: 'ribbon:1', bind: 'neck', target: 'actor:1' },
  ]);
  const next = updateObjects(scene, result.edits, localOperations('把红领巾系到车把上', []), []);
  assert.deepEqual(next.edits[2], { id: 'ribbon:1', bind: 'handle', target: 'bike:1' });
  const other = updateObjects(scene.filter(o => o.kind !== 'actor'), [], ops, []);
  assert.deepEqual(other.edits, [{ id: 'buns:1', hidden: true }]);
  assert.ok(other.ignored.length);
});

test('所选对象叠加偏移和重置，不能越界或误处理未知指令', () => {
  const ids = ['bike:1', 'actor:1'];
  const ops = localOperations('把选中素材向左挪一点', ids);
  const { edits } = updateObjects(scene, [{ id: 'actor:1', x: .5 }], ops, ids);
  assert.deepEqual(edits, [{ id: 'actor:1', x: .3 }, { id: 'bike:1', x: -.2 }]);
  assert.deepEqual(updateObjects(scene, edits, localOperations('重置', ids), ids).edits, []);
  assert.throws(() => updateObjects(scene, [], localOperations('把人物向右移30米', []), []));
  assert.throws(() => localOperations('别删除包子', []));
  assert.throws(() => localOperations('把天变蓝', []));
});

test('缩短镜头后部件图集与画面在半帧处取同一源帧', () => {
  const [shot] = makeProject('演出', '舞台。').shots;
  shot.placed.animation = { id: 'a'.repeat(64), frames: 46, prompt: '舞台', model: 'local' };
  shot.frames = 31;
  assert.equal(sourceFrame(shot, 21), 32);
  shot.frames = 1;
  assert.equal(sourceFrame(shot, 0), 0);
});

test('同源片段只更新指定镜头，保留裁切、其他候选和时长，失败时原件不变', () => {
  const p = makeProject('桥', '灯亮了。\n人出发了。');
  const id = 'a'.repeat(64), after = 'b'.repeat(64);
  for (const shot of p.shots) {
    shot.placed.animation = { id, frames: 121, prompt: '灯', model: 'local' };
    shot.choices[0] = { ...shot.placed };
    shot.motion = { trim: { src: id, start: 12, end: 92 } };
  }
  const [s] = p.shots;
  assert.equal(sourceFrame(s, 0), 12);
  assert.equal(sourceFrame(s, s.frames - 1), 91);
  const result = replaceAnimations(p, new Map([[s.id, { id: after, frames: 121 }]]));
  assert.equal(result.shots[0].motion!.trim!.src, after);
  assert.equal(result.shots[0].placed.animation!.id, after);
  assert.equal(result.shots[0].choices[0].animation!.id, after);
  assert.deepEqual(result.shots[0].choices[1], s.choices[1]);
  assert.equal(result.shots[0].frames, s.frames);
  assert.deepEqual(result.shots[1], p.shots[1]);
  assert.throws(() => replaceAnimations(p, new Map([[s.id, { id: after, frames: 100 }]])));
  assert.equal(s.placed.animation!.id, id);
});

test('多人多车仅绑定明确角色与选中的车，其他无歧义动作可以单独生效', () => {
  const more: SceneItem[] = [...scene, { id: 'actor:2', kind: 'actor', label: '青禾' },
    { id: 'bike:2', kind: 'bike', label: '自行车' }];
  const apply = (text: string, selected: string[] = []) => updateObjects(more, [], localOperations(text, selected), selected);
  const partial = apply('让人物骑车，去掉包子');
  assert.deepEqual(partial.edits, [{ id: 'buns:1', hidden: true }]);
  assert.match(partial.ignored[0], /先选中一个人物/);
  assert.match(apply('推车', ['actor:1']).ignored[0], /先选中一个自行车/);
  assert.match(apply('红领巾系到脖子上').ignored[0], /先选中一个人物/);
  assert.deepEqual(apply('让青禾推车', ['bike:2']).edits, [{ id: 'actor:2', bind: 'push', target: 'bike:2' }]);
  assert.deepEqual(apply('骑车', ['actor:1', 'bike:2']).edits, [{ id: 'actor:1', bind: 'ride', target: 'bike:2' }]);
  assert.deepEqual(apply('骑车', ['actor:1', 'actor:2', 'bike:1']).edits, []);
  assert.deepEqual(apply('让青禾骑车', ['actor:1', 'bike:1']).edits, []);
  const taken = updateObjects(more, [{ id: 'actor:1', bind: 'ride', target: 'bike:1' }],
    localOperations('推车', []), ['actor:2', 'bike:1']);
  assert.equal(taken.changed, false);
  assert.match(taken.ignored[0], /先解除原绑定/);
  assert.deepEqual(updateObjects(scene, [], localOperations('骑车', []), ['actor:2']).edits, []);
});

test('全部或部分指令跳过时，预览均说明具体镜号与原因', async () => {
  const { shots: [shot] } = makeProject('桥', '灯亮了。');
  shot.placed.animation = { id: 'a'.repeat(64), frames: 100, prompt: '灯', model: 'local' };
  const objects: SceneItem[] = [...scene, { id: 'actor:2', kind: 'actor', label: '青禾' }];
  const preview = (text: string) => previewChanges([{ shot, index: 2, frame: 0 }],
    { objects, edits: [], image: '' }, null, localOperations(text, []), [], new AbortController().signal, () => {});
  await assert.rejects(preview('骑车'), /第 3 镜.*先选中一个人物/);
  const batch = await preview('推车，去掉包子');
  assert.match(batch.notes[0], /第 3 镜.*先选中一个人物/);
  assert.deepEqual(batch.rows[0].edits, [{ id: 'buns:1', hidden: true }]);
});

test('搜索匹配物体名称、同义词、编号和类别，跨类多选仅允许自定义动作', () => {
  const dog = { id: 'pet:2', kind: 'pet', label: '小狗' } as const;
  const items: SceneItem[] = [...scene, dog, { id: 'car:1', kind: 'car', label: '汽车' }];
  for (const term of ['小狗 2', '宠物', '犬', 'PET:2']) {
    assert.deepEqual(matchingObjects(items, term), [dog]);
  }
  assert.equal(matchingObjects(items, '单车')[0].id, 'bike:1');
  assert.equal(matchingObjects(items, '阿焰')[0].id, 'actor:1');
  const cars = matchingObjects(items, '车辆');
  assert.equal(cars.length, 2);
  assert.deepEqual(commonPresets(cars).map(p => p.name), ['drive', 'brake']);
  assert.deepEqual(commonPresets([...cars, dog]), []);
});

test('选走跑时解除骑行，再次绑定时保留骑车支持的挥手', () => {
  const riding = localOperations('让人物骑车', []);
  const start = updateObjects(scene, [{ id: 'actor:1', z: .25 }], riding, []);
  const walk = updateObjects(scene, start.edits, localOperations('行走', ['actor:1']), []);
  assert.equal(walk.edits[0].action?.name, 'walk');
  assert.equal(walk.edits[0].bind, undefined);
  assert.equal(walk.edits[0].target, undefined);
  assert.deepEqual(updateObjects(scene, walk.edits, riding, []).edits, start.edits);
  const wave = updateObjects(scene, start.edits, localOperations('人物挥手', []), []);
  assert.equal(wave.edits[0].action?.name, 'wave');
  assert.equal(wave.edits[0].bind, 'ride');
  assert.deepEqual(updateObjects(scene, wave.edits, [{ ids: ['actor:1'], action: { set: { action: undefined } } }], []).edits, start.edits);
});

test('本地指令保留飘动方向、距离和速度，不会误改为静态偏移', () => {
  const ops = localOperations('让红领巾向左飘动40厘米，人物挥手1.5倍速', []);
  const { edits } = updateObjects(scene, [], ops, []);
  assert.deepEqual(edits[0].action, { name: 'drift', direction: 'left', distance: .4, speed: 1 });
  assert.equal(edits[1].action?.speed, 1.5);
});

test('批量添加新对象在所有镜头共用空编号，支持预览中设置动作、复位与移除', async () => {
  const project = makeProject('街道', '一号。\n二号。');
  const rows = project.shots.map((shot, index) => {
    shot.placed.animation = { id: String(index).repeat(64), frames: 120, prompt: '街道', model: 'local' };
    const id = 'pet:' + (index + 1);
    const objects: SceneItem[] = [{ id, kind: 'pet', label: '小狗' }];
    return { target: { shot, index, frame: 24 }, objects, edits: [{ id, added: true as const }] };
  });
  const execute = (batch: Batch, ops: Operation[] | 'pet') => previewChanges(rows.map(row => row.target), null,
    batch, ops, [], new AbortController().signal, () => {});
  const added = await execute({ rows, notes: [] }, 'pet');
  assert.equal(added.addedId, 'pet:3');
  const ids = [added.addedId];
  const moving = await execute(added, localOperations('摇尾巴', ids));
  for (const row of moving.rows) {
    assert.equal(row.edits[0].action, undefined);
    assert.equal(row.edits[1].action?.name, 'wag');
    assert.equal(row.edits[1].added, true);
  }
  const reset = await execute(moving, [{ ids, action: { reset: true } }]);
  assert.deepEqual(reset.rows, added.rows);
  const removed = await execute(reset, [{ ids, action: { remove: true } }]);
  assert.deepEqual(removed.rows, rows);
  const full = await execute(added, 'pet');
  await assert.rejects(execute(full, 'pet'), /最多 4 个/);
});

test('跨镜操作以当前显示的人物为准，编号相同但换人时只跳过该人物及其绑定', async () => {
  const rows = makeProject('桥', '青禾。\n阿焰。\n阿焰回来了。').shots.map((shot, index) => {
    shot.placed.animation = { id: String(index).repeat(64), frames: 120, prompt: '桥', model: 'local' };
    const objects = scene.map(o => o.kind === 'actor' && !index ? { ...o, label: '青禾' } : o);
    return { target: { shot, index, frame: 20 }, objects, edits: [{ id: 'lantern:1', hidden: true }] };
  });
  const preview = (ops: Operation[], selected: string[] = []) => previewChanges(rows.map(r => r.target),
    { objects: rows[0].objects, edits: [], image: '' }, { rows, notes: [] }, ops, selected,
    new AbortController().signal, () => {}, rows[1].objects);
  const actor = ['actor:1'];
  const edits = await preview([
    { ids: [...actor, 'bike:1'], action: { set: { x: .4 } } },
    { ids: ['ribbon:1'], action: { set: { bind: 'neck', target: 'actor:1' } } },
    ...localOperations('人物挥手，骑车', actor),
  ], actor);
  assert.match(edits.notes[0], /第 1 镜.*阿焰.*青禾.*跳过/);
  assert.deepEqual(edits.rows[0].edits, [...rows[0].edits, { id: 'bike:1', x: .4 }]);
  assert.deepEqual(edits.rows[1].edits, edits.rows[2].edits);
  assert.equal(edits.rows[1].edits.find(e => e.id === 'actor:1')?.action?.name, 'wave');
  assert.equal(edits.rows[1].edits.find(e => e.id === 'actor:1')?.bind, 'ride');
  assert.equal(edits.rows[1].edits.find(e => e.id === 'ribbon:1')?.target, 'actor:1');
  const named = await preview(localOperations('阿焰挥手，红领巾系到阿焰脖子上', []));
  assert.deepEqual(named.rows[0].edits, rows[0].edits);
  const generic = await preview(localOperations('让人物挥手', []));
  assert.ok(generic.rows.every(r => r.edits.some(e => e.action?.name === 'wave')));
});
