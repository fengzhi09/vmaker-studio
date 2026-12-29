import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADA_MIN_GATE_SCORE,
  ADA_PASS_SCORE,
  auditAndRepairStageDirection,
  auditModelSceneGraph,
  evaluateAdaReview,
  ModelReviewSchema,
  type AdaSceneSummary,
  type AdaStageDirectionLike,
  type ModelSpec,
} from './index';

test('evaluateAdaReview: 五闸门全达标且总分 >= 8.2 才放行，任一闸门 < 7.0 强制打回', () => {
  const pass = evaluateAdaReview({
    approved: true,
    score: 8.64,
    gates: { silhouette: 8.8, topology: 8.5, detail: 8.4, material: 8.9, sightline: 8.6 },
    comment: '比例与材质达标',
    tags: ['产品', '工业'],
  });
  assert.equal(pass.review.approved, true);
  assert.equal(pass.review.score, 8.6);
  assert.deepEqual(pass.failedGates, []);
  assert.ok(ModelReviewSchema.safeParse(pass.review).success);

  // 即使大模型乐观返回 approved: true 且总分 >= 8.2，只要单个闸门 < 7.0 仍强制打回
  const singleGateFail = evaluateAdaReview({
    approved: true,
    score: 8.5,
    gates: { silhouette: 9.0, topology: 6.4, detail: 8.8, material: 9.0, sightline: 9.2 },
    comment: '底部存在浮空',
  });
  assert.equal(singleGateFail.review.approved, false);
  assert.deepEqual(singleGateFail.failedGates, ['topology']);

  // 总分 < 8.2 即使闸门全部 >= 7.0 也不放行
  const lowTotal = evaluateAdaReview({
    approved: true,
    score: ADA_PASS_SCORE - 0.3,
    gates: { silhouette: 7.8, topology: 7.9, detail: 7.8, material: 8.0, sightline: 7.9 },
  });
  assert.equal(lowTotal.review.approved, false);
  assert.deepEqual(lowTotal.failedGates, []);

  // 旧工程不带 gates 的 review 保持向后兼容
  assert.ok(ModelReviewSchema.safeParse({ score: 8.3, approved: true, comment: 'legacy' }).success);
  assert.equal(ADA_MIN_GATE_SCORE, 7.0);
});

test('auditModelSceneGraph: 识别悬空/埋地/脱节/竖立圆环/外壳误标 rotor/缺少语义分组', () => {
  // 1. 干净接地且分组完整的模型应 0 告警
  const cleanSpec: ModelSpec = {
    parts: [
      { name: '底座', group: '底座总成', shape: 'cylinder', size: [1.0, 0.2, 1.0], position: [0, 0.1, 0], rotation: [0, 0, 0], color: '#222830' },
      { name: '主机身', group: '机身总成', shape: 'rounded_box', size: [0.5, 1.4, 0.5], position: [0, 0.9, 0], rotation: [0, 0, 0], color: '#334155' },
      { name: '装饰金环', group: '机身总成', shape: 'torus', size: [0.52, 0.52, 0.05], position: [0, 1.55, 0], rotation: [90, 0, 0], color: '#d4af37' },
      { name: '顶部盖板', group: '头部总成', shape: 'cylinder', size: [0.55, 0.15, 0.55], position: [0, 1.67, 0], rotation: [0, 0, 0], color: '#cbd5e1' },
    ],
  };
  assert.deepEqual(auditModelSceneGraph(cleanSpec), []);

  // 2. 问题模型触发全部确定性几何体检规则
  const flawedSpec: ModelSpec = {
    parts: [
      { name: '底座', shape: 'cylinder', size: [0.8, 0.2, 0.8], position: [0, 0.5, 0], rotation: [0, 0, 0], color: '#222222' },
      { name: '悬浮盖子', shape: 'box', size: [0.4, 0.2, 0.4], position: [0, 1.8, 0], rotation: [0, 0, 0], color: '#aaaaaa' },
      { name: '机身装饰金环', shape: 'torus', size: [0.6, 0.6, 0.06], position: [0, 0.8, 0], rotation: [0, 0, 0], color: '#d4af37' },
      { name: '刀头护圈外壳', shape: 'cylinder', size: [0.5, 0.1, 0.5], position: [0, 0.65, 0], rotation: [0, 0, 0], color: '#444444', role: 'rotor' },
      { name: '部件5', shape: 'box', size: [0.2, 0.2, 0.2], position: [0, 0.5, 0], rotation: [0, 0, 0], color: '#555555' },
      { name: '部件6', shape: 'box', size: [0.2, 0.2, 0.2], position: [0.1, 0.5, 0], rotation: [0, 0, 0], color: '#555555' },
      { name: '部件7', shape: 'box', size: [0.2, 0.2, 0.2], position: [-0.1, 0.5, 0], rotation: [0, 0, 0], color: '#555555' },
      { name: '部件8', shape: 'box', size: [0.2, 0.2, 0.2], position: [0, 0.5, 0.1], rotation: [0, 0, 0], color: '#555555' },
    ],
  };
  const warnings = auditModelSceneGraph(flawedSpec);
  assert.ok(warnings.some((w) => w.includes('模型整体悬空')), `missing float warning: ${warnings.join(' | ')}`);
  assert.ok(warnings.some((w) => w.includes('与相邻结构脱节浮空')), `missing detached warning: ${warnings.join(' | ')}`);
  assert.ok(warnings.some((w) => w.includes('rotation:[90,0,0]')), `missing torus warning: ${warnings.join(' | ')}`);
  assert.ok(warnings.some((w) => w.includes('role:"rotor"')), `missing rotor warning: ${warnings.join(' | ')}`);
  assert.ok(warnings.some((w) => w.includes('语义 group')), `missing group warning: ${warnings.join(' | ')}`);
});

test('auditAndRepairStageDirection: 防相机穿模、防无故下蹲、强制演员接地与清理棚拍杂粒子', () => {
  const scene: AdaSceneSummary = {
    bounds: { min: [-2, 0, -2], max: [2, 2.5, 2], center: [0, 1.25, 0], size: [4, 2.5, 4] },
    nodes: [
      { name: 'floor', role: 'default', center: [0, 0, 0], size: [8, 0.05, 8] },
      { name: '主体机身', role: 'default', center: [0, 1.0, 0], size: [0.8, 1.8, 0.8] },
    ],
  };

  const baseDir: AdaStageDirectionLike = {
    lighting: {
      mood: 'studio_commercial',
      bgColor: '#0b0e14',
      fogDensity: 0.01,
      ambientIntensity: 0.5,
      keyColor: '#ffffff',
      keyIntensity: 2.2,
      rimColor: '#99ccff',
      rimIntensity: 1.8,
    },
    particles: 'spark_droplets',
    camera: {
      fov: 38,
      keyframes: [
        // 关键帧 1：落入「主体机身」实体盒内部（穿模）
        { t: 0, pos: [0.1, 1.0, 0.2], lookAt: [0, 1.0, 0] },
        // 关键帧 2：安全机位
        { t: 1, pos: [0, 1.2, 2.6], lookAt: [0, 1.0, 0] },
      ],
    },
    actors: [
      { index: 0, pos: [-1.2, -0.3, 0.5], rotY: 0.4, action: 'crouch' },
    ],
  };

  // 默认干净商业镜头：清理 spark_droplets、拉出穿模相机、接地并取消无故下蹲
  const repaired = auditAndRepairStageDirection(baseDir, scene, '金属机身三点布光全景展示');
  assert.equal(repaired.direction.particles, 'none');
  assert.equal(repaired.direction.actors?.[0]?.pos[1], 0);
  assert.equal(repaired.direction.actors?.[0]?.action, 'idle');
  const kf0 = repaired.direction.camera.keyframes[0]!;
  assert.ok(Math.hypot(kf0.pos[0], kf0.pos[1] - 1.0, kf0.pos[2]) >= 0.6, 'camera should be pushed outside solid node');
  assert.ok(repaired.repairs.length >= 3);

  // 若剧本明确写到「水花飞溅」和「蹲下」，应完整保留
  const scripted = auditAndRepairStageDirection(baseDir, scene, '男主蹲下检查全身水洗水花飞溅');
  assert.equal(scripted.direction.particles, 'spark_droplets');
  assert.equal(scripted.direction.actors?.[0]?.action, 'crouch');
});
