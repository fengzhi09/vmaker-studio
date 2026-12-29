import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeProject, ProjectSchema, type ModelAsset, type ModelPart } from '@vmaker/shared';
import { createInitialState, editorReducer } from './editor';
import { newModelClip } from './modelClips';
import { hitKey, modelTree, removeBranch } from './modelTree';

const box = (x: number): ModelPart => ({
  shape: 'box', name: '支架', color: '#ff8964', position: [x, 0, 0], size: [1, 1, 1], rotation: [0, 0, 0],
});
const assembly: ModelAsset = {
  id: crypto.randomUUID(), name: '模型', spec: { parts: [box(-1), box(1)] },
};

test('源片部件按上级编号组树，同名部件独立，整机与组件高亮均含下属', () => {
  const [shot] = makeProject('验收', '一。').shots;
  const tree = modelTree(shot, {
    parts: [
      { id: 8, label: '刀盘', parent: 5 }, { id: 9, label: '刀盘', parent: 5 },
      { id: 2, label: '机身' }, { id: 5, label: '悬架', parent: 0 }, { id: 12, label: '刀网', parent: 8 },
    ], asset: assembly,
  });
  const root = tree.get(hitKey(0))!;
  assert.equal(root.name, assembly.name);
  assert.deepEqual(root.children, [hitKey(2), hitKey(5)]);
  assert.deepEqual(new Set(root.sourceIds), new Set([2, 5, 8, 9, 12]));
  const group = tree.get(hitKey(5))!;
  assert.deepEqual(new Set(group.sourceIds), new Set([5, 8, 9, 12]));
  assert.deepEqual(group.children, [hitKey(8), hitKey(9)]);
  assert.equal(tree.get(hitKey(12))!.parent, hitKey(8));
  assert.notEqual(tree.get(hitKey(8))!.number, tree.get(hitKey(9))!.number);
  assert.notEqual(hitKey(8), hitKey('8'));
});

test('无效上级和循环引用回到整机，避免无限递归', () => {
  const [shot] = makeProject('验收', '一。').shots;
  const tree = modelTree(shot, { parts: [
    { id: 1, label: '甲', parent: 2 }, { id: 2, label: '乙', parent: 1 }, { id: 3, label: '丙', parent: 6 },
  ] });
  assert.deepEqual(tree.get(hitKey(0))!.sourceIds, [1, 2, 3]);
});

test('删除同名部件不改变其它编号，不影响素材、复用实例与邻镜，能撤销，删除最后一个部件移除模型', () => {
  const project = makeProject('验收', '一。二。');
  const [shot, next] = project.shots;
  const first = newModelClip(shot, assembly), second = newModelClip(shot, assembly);
  shot.models3d = [first, second];
  next.models3d = [newModelClip(next, assembly)];
  const tree = modelTree(shot);
  const root = tree.get(hitKey(first.id))!;
  const [left, right] = root.children.map(key => tree.get(key)!);
  const result = removeBranch(project, shot, left);
  assert.deepEqual(result.shots[0].models3d![0].asset.spec.parts, [box(1)]);
  assert.equal(result.shots[0].models3d![1], second);
  assert.equal(result.shots[1], next);
  assert.equal(assembly.spec.parts.length, 2);
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(result)));
  const after = modelTree(saved.shots[0]);
  assert.equal(after.get(right.key)?.number, right.number);
  const last = removeBranch(saved, saved.shots[0], right);
  assert.deepEqual(last.shots[0].models3d, [second]);
  assert.throws(() => removeBranch(saved, saved.shots[0], left), /已变更/);
  const initial = editorReducer(createInitialState(), { type: 'replace', project, view: 'cut' });
  const changed = editorReducer(initial, { type: 'commit', project: result });
  assert.deepEqual(editorReducer(changed, { type: 'undo' }).project, project);
  const empty = removeBranch(last, last.shots[0], tree.get(hitKey(second.id))!);
  assert.equal(empty.shots[0].models3d, undefined);
});

test('组合模型单独移除导入基模，原文件和附加几何不变', () => {
  const project = makeProject('验收', '一。');
  const [shot] = project.shots;
  const asset = { ...assembly, spec: { ...assembly.spec, base: { src: 'a'.repeat(64) } } };
  const model = newModelClip(shot, asset);
  model.action = { key: 'clip:0', speed: 1, loop: false };
  shot.models3d = [model];
  const child = [...modelTree(shot).values()].find(b => b.part === 'base')!;
  const updated = removeBranch(project, shot, child);
  assert.deepEqual(updated.shots[0].models3d![0].asset.spec, assembly.spec);
  assert.equal(updated.shots[0].models3d![0].action, undefined);
  assert.ok(ProjectSchema.safeParse(updated).success);
  assert.equal(asset.spec.base.src, 'a'.repeat(64));
});

test('GLB 节点沿导入文件的真实编号组织，删除组件仅隐藏该子树，最后一个可见网格删除后清理实例', () => {
  const project = makeProject('验收', '一。');
  const [shot] = project.shots;
  const base = { src: 'd'.repeat(64) };
  const model = newModelClip(shot, { ...assembly, spec: { parts: [], base } });
  shot.models3d = [model];
  const nodes = () => [
    { node: 80, name: '主轴', mesh: false },
    { node: 9, name: '悬架', mesh: false, parent: 80 },
    { node: 7, name: '刀盘', mesh: true, parent: 9 },
    { node: 13, name: '机身', mesh: true, parent: 80 },
  ];
  const tree = modelTree(shot, undefined, nodes);
  const branches = [...tree.values()];
  const group = branches.find(b => b.part === 'node:9')!;
  const body = branches.find(b => b.part === 'node:13')!;
  assert.equal(group.number, 'N-9');
  assert.equal(tree.get(group.children[0])!.name, '刀盘');
  const updated = removeBranch(project, shot, group, nodes);
  assert.deepEqual(updated.shots[0].models3d![0].asset.spec.base, { ...base, nodes: [{ node: 9, hidden: true }] });
  const treeAfter = modelTree(updated.shots[0], undefined, nodes);
  assert.equal(treeAfter.has(group.key), false);
  assert.equal(treeAfter.has(group.children[0]), false);
  assert.ok(treeAfter.has(body.key));
  const clean = removeBranch(updated, updated.shots[0], body, nodes);
  assert.equal(clean.shots[0].models3d, undefined);
  assert.ok(ProjectSchema.safeParse(updated).success);
});

test('扁平场景部件自动按语义合成整体对象分组，点击子部件优先提升为整体且面包屑与高亮包含全部下属', async () => {
  const { branchPath, wholeObjectKey } = await import('./modelTree');
  const { rankWholeObjects } = await import('./modelPicking');
  const [shot] = makeProject('验收', '一。').shots;
  const tree = modelTree(shot, {
    asset: { ...assembly, name: '旅店前台大厅' },
    parts: [
      { id: 1, label: '周姐' },
      { id: 2, label: '胡桃木地板' },
      { id: 3, label: '胡桃木装饰后墙' },
      { id: 4, label: '前台柜体' },
      { id: 5, label: '前台台面' },
      { id: 6, label: '陶瓷花盆' },
      { id: 7, label: '绿植主冠' },
      { id: 8, label: '绿植侧冠' },
    ],
  });
  const plantGroup = tree.get('group:绿植盆栽')!;
  assert.ok(plantGroup, '应自动合成「绿植盆栽」整体分组');
  assert.deepEqual(new Set(plantGroup.sourceIds), new Set([6, 7, 8]));
  assert.equal(wholeObjectKey(tree, hitKey(7)), plantGroup.key);
  assert.equal(wholeObjectKey(tree, hitKey(1)), hitKey(1));
  assert.deepEqual(branchPath(tree, hitKey(7)).map(b => b.name), ['旅店前台大厅', '绿植盆栽', '绿植主冠']);
  // 点击只命中绿植主冠时，聚合命中应直接返回整盆「绿植盆栽」
  assert.deepEqual(rankWholeObjects([{ id: 7, count: 40 }, { id: 8, count: 15 }, { id: 1, count: 30 }], tree, true), [
    plantGroup.key, hitKey(1),
  ]);
});
