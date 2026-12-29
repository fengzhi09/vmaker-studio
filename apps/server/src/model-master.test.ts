import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelSpecSchema, detailLevels, type ModelPart } from '@vmaker/shared';
import {
  MASTER_PART_BUDGET,
  MASTER_POLAR_MAX,
  auditMasterSpec,
  masterDetailMetrics,
  masterProfileFor,
  masterProfiles,
  minCylinderSegments,
  partBounds,
  vertexTierText,
} from './model-master.js';
import {
  ADA_DETAIL_METRICS,
  buildAdaModelGuidance,
  buildAdaModelReviewGuidance,
  buildAdaReferenceDesignGuidance,
  masterRequirementsFor,
} from './ada-3d.js';

function makeSpec(parts: unknown[]) {
  return ModelSpecSchema.parse({ parts });
}

function basePart(name: string, shape: ModelPart['shape'], extra: Partial<ModelPart> = {}): ModelPart {
  return {
    name, shape, color: '#808080', position: [0, 0, 0], rotation: [0, 0, 0], size: [1, 1, 1],
    ...extra,
  };
}

const floor = basePart('场景地面', 'box', {
  position: [0, -0.05, 0], size: [12, 0.1, 12], material: 'cobble',
});

test('MASTER_PROFILES 契约：ADR-006 四档数值、圆柱离散段数与人物顶点分档', () => {
  const profiles = masterProfiles();
  assert.deepEqual(Object.keys(profiles), [...detailLevels]);
  const expected = {
    low: { chordRatio: 600, angleDeg: 40, sceneFeatureMm: 200, minVertices: 0 },
    medium: { chordRatio: 2000, angleDeg: 40, sceneFeatureMm: 50, minVertices: 10000 },
    high: { chordRatio: 5000, angleDeg: 30, sceneFeatureMm: 20, minVertices: 20000 },
    ultra: { chordRatio: 10000, angleDeg: 20, sceneFeatureMm: 10, minVertices: 40000 },
  } as const;
  for (const level of detailLevels) assert.deepEqual(masterProfileFor(level), expected[level]);
  const diagonal = Math.hypot(0.2, 0.2, 0.05);
  assert.deepEqual(
    detailLevels.map((level) => minCylinderSegments(level, diagonal, 0.1)),
    [33, 59, 93, 132],
  );
  assert.deepEqual(
    detailLevels.map((level) => masterDetailMetrics(level).wheelSegments),
    [33, 59, 93, 132],
  );
  assert.equal(vertexTierText('low'), '少于 1 万');
  assert.equal(vertexTierText('medium'), '1 万 至不足 2 万');
  assert.equal(vertexTierText('high'), '2 万 至不足 4 万');
  assert.equal(vertexTierText('ultra'), '4 万 及以上');
  assert.equal(minCylinderSegments('high', 0, 0.1), 0);
  assert.equal(masterRequirementsFor('high').length, 3);
  // 低档 minVertices=0 只是契约区间下界：无几何模型被共享 Schema 拒绝，不能据此宣称合格。
  assert.deepEqual(masterDetailMetrics('low').vertexRange, { min: 0, maxExclusive: 10000 });
  assert.equal(ModelSpecSchema.safeParse({ parts: [] }).success, false);
  assert.equal(ModelSpecSchema.safeParse({ parts: [basePart('底座', 'box')] }).success, true);
  assert.equal(masterRequirementsFor('ultra').length, 4);
});

test('建模提示词：首发参考图绑定设计依据、避免未见编造、轮廓/识别点/坐标/角色/场景通道与 CIM 门槛', () => {
  const reference = buildAdaReferenceDesignGuidance({ subject: 'prop', detail: 'high' });
  assert.match(reference, /首发参考图绑定设计任务/);
  assert.match(reference, /避免未见即编造结构/);
  assert.match(reference, /保持参考轮廓与识别点/);
  assert.match(reference, /圆润流线外壳必须用带真实弧度的 profile/);
  assert.match(reference, /设计尺寸/);
  assert.match(reference, /材质真实/);
  assert.match(reference, /推断/);

  const prop = buildAdaModelGuidance({ detail: 'high', subject: 'prop', referenceAttached: true });
  assert.match(prop, /本次附带参考图/);
  assert.match(prop, /纯 JSON/);
  assert.match(prop, /精细度 high/);
  assert.ok(prop.includes('主视觉/产品正面/人物面部与镜头都在 +Z 侧'));
  assert.ok(prop.includes('车轮/圆盘/轮毂旋转轴是 X 或 Z'));
  assert.ok(prop.includes('extrude：profile: [[x, y], ...]'));
  assert.match(prop, /role: "rotor" 只给真正绕轴旋转的运动件/);
  assert.match(prop, /role: "light" 只给真实照明灯具/);
  assert.match(prop, /输出精简与可靠性/);
  assert.match(prop, /D\/5000/);
  assert.match(prop, /20 mm/);
  assert.match(prop, /2 万 至不足 4 万/);
  assert.match(prop, /至少 93 段/);

  const scene = buildAdaModelGuidance({ detail: 'ultra', subject: 'scene' });
  assert.match(scene, /贯穿 Z 轴通道/);
  assert.match(scene, /远处收口与天空/);
  assert.match(scene, /禁盒子树/);
  assert.match(scene, /CIM/);
  assert.match(scene, /10 mm/);
  assert.match(scene, /可编辑层级/);

  for (const level of detailLevels) {
    const guidance = buildAdaModelGuidance({ detail: level, subject: 'prop' });
    const m = masterProfileFor(level);
    assert.match(guidance, new RegExp(`D/${m.chordRatio}`));
    assert.match(guidance, new RegExp(`${m.angleDeg}°`));
    assert.match(ADA_DETAIL_METRICS[level], new RegExp(`${m.sceneFeatureMm} mm`));
  }

  const review = buildAdaModelReviewGuidance();
  assert.match(review, /size 放大成 1 米巨块/);
  assert.match(review, /参考忠实度/);
  assert.match(review, /贯穿 \+Z→−Z 的通透通道/);
  assert.match(review, /盒子树/);
  assert.match(review, /data\.masterProfile/);
});

test('母版结构体检：预算、重复小件、缺 profile、灯角色与接地', () => {
  const many = Array.from({ length: MASTER_PART_BUDGET.low.max + 1 }, (_, i) =>
    basePart(`零件${String.fromCharCode(0x4e00 + i)}`, 'box', { position: [0, 0.05, 0], size: [1, 0.1, 1] }));
  assert.ok(auditMasterSpec(makeSpec(many), { detail: 'low', subject: 'prop' })
    .some((w) => /超出 low 档母版预算/.test(w)));

  const repeated = ['一', '二', '三', '四'].map((n) =>
    basePart(`右刷毛${n}`, 'box', { position: [0, 0.05, 0], size: [0.02, 0.1, 0.02] }));
  const repeatedWarnings = auditMasterSpec(makeSpec(repeated), { detail: 'medium', subject: 'prop' });
  assert.ok(repeatedWarnings.some((w) => /重复小件过多.*右刷毛×4/.test(w)));

  const latheMissing = basePart('机身外壳', 'lathe', { position: [0, 0, 0], size: [1, 1, 1] });
  assert.ok(auditMasterSpec(makeSpec([latheMissing]), { detail: 'medium', subject: 'prop' })
    .some((w) => /缺少有效米制 profile/.test(w)));

  const silentLight = basePart('吊灯', 'sphere', { position: [0, 2, 0], size: [0.2, 0.2, 0.2], role: 'light' });
  assert.ok(auditMasterSpec(makeSpec([silentLight]), { detail: 'medium', subject: 'prop' })
    .some((w) => /标 role:"light" 但未设置 emissive/.test(w)));

  const grounded = basePart('底座', 'box', { position: [0, 0.5, 0], size: [1, 1, 1] });
  assert.deepEqual(auditMasterSpec(makeSpec([grounded]), { detail: 'medium', subject: 'prop' }), []);

  const floating = basePart('底座', 'box', { position: [0, 1, 0], size: [1, 1, 1] });
  assert.ok(auditMasterSpec(makeSpec([floating]), { detail: 'medium', subject: 'prop' })
    .some((w) => /未贴地/.test(w)));

  const buried = basePart('底座', 'box', { position: [0, -0.5, 0], size: [1, 1, 1] });
  assert.ok(auditMasterSpec(makeSpec([buried]), { detail: 'medium', subject: 'prop' })
    .some((w) => /埋入地面/.test(w)));

  // lathe 米制轮廓按真实 Y 原点接地，不能被 size=[1,1,1] 误判为埋地
  const metricLathe = basePart('灯罩', 'lathe', {
    position: [0, 0, 0], size: [1, 1, 1], profile: [[0, 0], [0.132, 0.02], [0.132, 0.06], [0, 0.08]],
  });
  assert.deepEqual(auditMasterSpec(makeSpec([metricLathe]), { detail: 'medium', subject: 'prop' }), []);
});

test('partBounds 遵循真实引擎的 rotate + 米制 lathe/extrude 语义', () => {
  const shell = basePart('外壳', 'extrude', {
    position: [0, 0.245, 0], rotation: [90, 0, 0], size: [1, 1, 0.33],
    profile: [[-0.43, -0.36], [0.43, -0.36], [0.43, 0.36], [-0.43, 0.36]],
  });
  const box = partBounds(shell);
  assert.ok(Math.abs(box.min[1] - 0.08) < 1e-6);
  assert.ok(Math.abs(box.max[1] - 0.41) < 1e-6);
  assert.ok(Math.abs(box.max[2] - 0.36) < 1e-6);

  const lathe = basePart('雷达壳体', 'lathe', {
    position: [0, 0.402, -0.03], size: [1, 1, 1],
    profile: [[0, 0], [0.08, 0], [0.08, 0.072], [0, 0.072]],
  });
  const latheBox = partBounds(lathe);
  assert.ok(Math.abs(latheBox.min[1] - 0.402) < 1e-6);
  assert.ok(Math.abs(latheBox.max[1] - 0.474) < 1e-6);
  assert.ok(Math.abs(latheBox.max[0] - 0.08) < 1e-6);
});

test('场景母版体检：地面、贯穿 Z 轴通道、+Z 封镜、盒子树与 CIM 微件门槛', () => {
  const goodScene = makeSpec([
    floor,
    basePart('背景围墙', 'box', { position: [0, 1.5, -5], size: [10, 3, 0.3], material: 'brick' }),
    basePart('树干', 'cylinder', { position: [4, 1, -2], size: [0.3, 2, 0.3], material: 'wood' }),
    basePart('树冠', 'sphere', { position: [4, 2.6, -2], size: [2, 1.6, 2], material: 'default' }),
  ]);
  assert.deepEqual(auditMasterSpec(goodScene, { detail: 'medium', subject: 'scene' }), []);

  const noFloor = makeSpec([basePart('远山', 'cone', { position: [6, 1, -6], size: [4, 2, 4] })]);
  assert.ok(auditMasterSpec(noFloor, { detail: 'medium', subject: 'scene' })
    .some((w) => /缺少有厚度的水平地面/.test(w)));

  const blocked = makeSpec([
    floor,
    basePart('中央展台', 'box', { position: [0, 1, 2], size: [2, 2, 2] }),
  ]);
  assert.ok(auditMasterSpec(blocked, { detail: 'medium', subject: 'scene' })
    .some((w) => /贯穿 Z 轴的通道/.test(w)));

  const frontWall = makeSpec([
    floor,
    basePart('正面围墙', 'box', { position: [0, 1.5, 1.2], size: [6, 3, 0.2] }),
  ]);
  assert.ok(auditMasterSpec(frontWall, { detail: 'medium', subject: 'scene' })
    .some((w) => /相机侧 \(\+Z\) 存在大面积高墙.*封镜/.test(w)));

  const boxTree = makeSpec([
    floor,
    basePart('树冠', 'box', { position: [4, 2, -3], size: [2, 2, 2], material: 'wood' }),
  ]);
  assert.ok(auditMasterSpec(boxTree, { detail: 'medium', subject: 'scene' })
    .some((w) => /盒子树/.test(w)));

  const microParts = ['石子一', '石子二', '石子三'].map((name, i) =>
    basePart(name, 'box', { position: [4 + i * 0.5, 0.01, -2], size: [0.02, 0.02, 0.02] }));
  const microScene = makeSpec([floor, ...microParts]);
  assert.ok(auditMasterSpec(microScene, { detail: 'medium', subject: 'scene' })
    .some((w) => /CIM 显式建模门槛 50mm/.test(w)));
  assert.equal(auditMasterSpec(microScene, { detail: 'ultra', subject: 'scene' })
    .some((w) => /CIM 显式建模门槛/.test(w)), false);
});

test('超高母版预算收敛为 36–58 组有意义部件，避免强求 96 件导致截断', () => {
  assert.deepEqual(MASTER_PART_BUDGET.ultra, { min: 36, max: 58 });
  assert.deepEqual(MASTER_POLAR_MAX, { low: 8, medium: 12, high: 16, ultra: 24 });
  assert.match(ADA_DETAIL_METRICS.ultra, /36–58 组有意义部件/);
  assert.match(ADA_DETAIL_METRICS.ultra, /不必凑满/);
  const parts = (count: number) => makeSpec(Array.from({ length: count }, (_, i) =>
    basePart(`部件${String.fromCharCode(0x4e00 + i)}`, 'box', { position: [0, 0.05, 0], size: [1, 0.1, 1] })));
  assert.equal(auditMasterSpec(parts(58), { detail: 'ultra', subject: 'prop' })
    .some((w) => /超出 ultra 档母版预算/.test(w)), false);
  assert.ok(auditMasterSpec(parts(59), { detail: 'ultra', subject: 'prop' })
    .some((w) => /超出 ultra 档母版预算上限 58/.test(w)));
});

test('极性阵列体检：禁止复制高成本曲面，基本体阵列受档位上限约束', () => {
  const curved = basePart('曲面刷盘', 'lathe', {
    position: [0, 0, 0], size: [1, 1, 1], profile: [[0, 0], [0.2, 0], [0.2, 0.3], [0, 0.3]],
    polarCount: 16, polarRadius: 0.3,
  });
  const curvedWarnings = auditMasterSpec(makeSpec([curved]), { detail: 'medium', subject: 'prop' });
  assert.ok(curvedWarnings.some((w) => /lathe 曲面上使用 polarCount=16.*box\/cylinder\/cone/.test(w)));
  assert.ok(curvedWarnings.some((w) => /超过 medium 档阵列上限 12/.test(w)));

  const basicOk = basePart('螺钉阵列', 'box', {
    position: [0, 0.05, 0], size: [0.05, 0.1, 0.05], polarCount: 12, polarRadius: 0.2,
  });
  assert.deepEqual(auditMasterSpec(makeSpec([basicOk]), { detail: 'medium', subject: 'prop' }), []);

  const basicTooMany = basePart('螺钉阵列', 'cylinder', {
    position: [0, 0.05, 0], size: [0.05, 0.1, 0.05], polarCount: 13, polarRadius: 0.2,
  });
  assert.ok(auditMasterSpec(makeSpec([basicTooMany]), { detail: 'medium', subject: 'prop' })
    .some((w) => /超过 medium 档阵列上限 12/.test(w)));
});

test('参考图首发提示词去冗余：移除清单/自查推理诱导，保留比例/关键件/角色动画/+Z/主体色/米制与紧凑 JSON', () => {
  const ref = buildAdaReferenceDesignGuidance({ subject: 'prop', detail: 'ultra' });
  assert.match(ref, /角色动画关联/);
  assert.match(ref, /对齐正面方向 \+Z/);
  assert.match(ref, /主体色/);
  assert.match(ref, /米制/);
  assert.match(ref, /不展开长推理、不反复自查、不输出设计清单/);
  assert.doesNotMatch(ref, /先在心里列出设计清单/);
  assert.doesNotMatch(ref, /完成后自查/);

  const guidance = buildAdaModelGuidance({ detail: 'ultra', subject: 'prop', referenceAttached: true });
  assert.match(guidance, /36–58 组有意义部件/);
  assert.match(guidance, /禁止对 lathe\/extrude\/sphere\/torus\/tube\/rounded_box 等曲面使用 polarCount/);
  assert.match(guidance, /仅用于 box\/cylinder\/cone 等基本体/);
  assert.match(guidance, /优先输出紧凑 JSON/);
  assert.match(guidance, /带真实弧度的 profile/);
  assert.match(guidance, /至少 132 段/);
  assert.ok(guidance.length < 6000, `参考图提示词应保持紧凑，实际 ${guidance.length} 字`);
});
