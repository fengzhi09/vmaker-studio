import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMotionPlan,
  computeHeadLook,
  lerpAngle,
  sampleActorMotion,
  travelProgress,
  travelSpeedFactor,
  wrapAngle,
} from './stage-motion.js';
import {
  keyframeOrbitSpan,
  sampleKeyframes,
  solveCameraFrame,
  sortKeyframes,
  type SubjectBox,
} from './stage-camera.js';
import { solveLightingRig } from './stage-lighting.js';
import {
  brushSideSign,
  canonicalAxisDirection,
  computeRotorAngle,
  detectFrontYaw,
  inferSpinAxisFromBoxSize,
  polarArrayItemTransform,
  rotorKindFromActorAxis,
  rotorRadiusFromSize,
} from './stage-rig.js';

const near = (a: number, b: number, eps = 1e-3) => assert.ok(Math.abs(a - b) <= eps, a + ' vs ' + b);

test('travel profile: monotonic, bounded, starts/ends at rest and peaks like trapezoid', () => {
  let prev = 0;
  for (let i = 0; i <= 100; i++) {
    const u = i / 100;
    const s = travelProgress(u);
    assert.ok(s >= prev - 1e-9);
    prev = s;
  }
  near(travelProgress(0), 0);
  near(travelProgress(1), 1);
  near(travelSpeedFactor(0), 0);
  near(travelSpeedFactor(1), 0);
  near(travelSpeedFactor(0.5), 1 / 0.86, 1e-6);
  assert.ok(travelSpeedFactor(0.02) < travelSpeedFactor(0.1));
});

test('angle helpers stay continuous across ±π', () => {
  assert.ok(Math.abs(wrapAngle(Math.PI * 3)) <= Math.PI + 1e-9);
  const r = lerpAngle(3.0, -3.0, 0.5);
  assert.ok(Math.abs(wrapAngle(r - Math.PI)) < 0.05);
});

test('moving actor faces travel direction even when director rotY conflicts', () => {
  const plan = buildMotionPlan({
    start: [1.4, 0, -3.9],
    end: [1.4, 0, -10.5],
    startRotY: 1.27,
    action: 'raise',
    role: 'person',
    height: 1.72,
    fps: 30,
    frames: 243,
    phase: 0.2,
  });
  const mid = sampleActorMotion(plan, 4);
  assert.ok(mid.speed > 0.1);
  near(wrapAngle(mid.yaw - Math.PI), 0, 0.05);
  const p0 = sampleActorMotion(plan, 0);
  near(p0.yaw, 1.27, 0.01);
  // moving with a performance action plays walk locomotion, not the raise clip
  const segs = mid.actions.map((a) => a.segment);
  assert.ok(segs.includes('walk'));
  assert.ok(!segs.includes('raise'));
});

test('stationary actor keeps directed orientation and performs requested action with rhythm', () => {
  const plan = buildMotionPlan({
    start: [0.5, 0, 2.5],
    startRotY: 0.35,
    endRotY: 0.35,
    action: 'talk',
    role: 'person',
    height: 1.72,
    fps: 30,
    frames: 120,
    phase: 0,
  });
  const mid = sampleActorMotion(plan, 2);
  near(mid.yaw, 0.35, 1e-6);
  near(mid.speed, 0, 1e-6);
  near(mid.movingWeight, 0, 1e-6);
  assert.equal(mid.actions.length, 1);
  assert.equal(mid.actions[0]!.segment, 'talk');
  assert.ok(mid.actions[0]!.time >= 3 && mid.actions[0]!.time <= 6);
  const raisePlan = { ...plan, action: 'raise' as const };
  const r1 = sampleActorMotion(raisePlan, 1).actions[0]!.time;
  const r2 = sampleActorMotion(raisePlan, 1.2).actions[0]!.time;
  assert.ok(r2 > r1, 'raise beat advances slower than real time');
  assert.ok(r2 - r1 < 0.2);
});

test('walk cadence is driven by travelled distance: slower path yields slower clip time', () => {
  const make = (frames: number) =>
    buildMotionPlan({
      start: [0, 0, 0],
      end: [0, 0, 3],
      startRotY: 0,
      action: 'walk',
      role: 'person',
      height: 1.72,
      fps: 30,
      frames,
      phase: 0,
    });
  const fast = sampleActorMotion(make(60), 1);
  const slow = sampleActorMotion(make(240), 1);
  const ft = fast.actions.find((a) => a.segment === 'walk')!.time;
  const st = slow.actions.find((a) => a.segment === 'walk')!.time;
  assert.ok(ft > st, 'same elapsed time, faster path advanced more walk phase');
  assert.ok(slow.speed > 0 && slow.pathDistance > 0);
});

test('head look clamps to natural range and follows camera side', () => {
  const plan = buildMotionPlan({
    start: [0, 0, 0],
    startRotY: 0,
    action: 'talk',
    role: 'person',
    height: 1.72,
    fps: 30,
    frames: 90,
    phase: 0,
  });
  const s = sampleActorMotion(plan, 1);
  const right = computeHeadLook(s, 0, 0, 5, 0);
  assert.ok(right.yaw > 0.3 && right.yaw <= 0.6);
  const behind = computeHeadLook(s, 0, 0, 0, -5);
  assert.ok(Math.abs(behind.yaw) <= 0.56);
  assert.ok(Math.abs(behind.pitch) <= 0.081);
});

function projectNdc(camPos: [number, number, number], lookAt: [number, number, number], fovDeg: number, aspect: number, p: [number, number, number]) {
  const f = [lookAt[0] - camPos[0], lookAt[1] - camPos[1], lookAt[2] - camPos[2]];
  const fl = Math.hypot(f[0], f[1], f[2]);
  const fw = [f[0] / fl, f[1] / fl, f[2] / fl];
  const rx = [-fw[2], 0, fw[0]];
  const rl = Math.hypot(rx[0], rx[2]) || 1;
  const r = [rx[0] / rl, 0, rx[2] / rl];
  const u = [
    r[1] * fw[2] - r[2] * fw[1],
    r[2] * fw[0] - r[0] * fw[2],
    r[0] * fw[1] - r[1] * fw[0],
  ];
  const v = [p[0] - camPos[0], p[1] - camPos[1], p[2] - camPos[2]];
  const vz = v[0] * fw[0] + v[1] * fw[1] + v[2] * fw[2];
  const vx = v[0] * r[0] + v[1] * r[1] + v[2] * r[2];
  const vy = v[0] * u[0] + v[1] * u[1] + v[2] * u[2];
  const tanV = Math.tan((fovDeg * Math.PI) / 360);
  return { x: vx / (vz * tanV * aspect), y: vy / (vz * tanV), z: vz };
}

test('sampleKeyframes and orbit span work on pre-sorted keys without mutating input', () => {
  const keys = [
    { t: 1, pos: [1, 0.5, 0] as [number, number, number], lookAt: [0, 0.5, 0] as [number, number, number] },
    { t: 0, pos: [0, 0.5, 2] as [number, number, number], lookAt: [0, 0.5, 0] as [number, number, number] },
  ];
  const sorted = sortKeyframes(keys);
  assert.equal(sorted[0]!.t, 0);
  assert.equal(keys[0]!.t, 1);
  const mid = sampleKeyframes(sorted, 0.5);
  near(mid.pos[0], 0.5);
  assert.ok(keyframeOrbitSpan(sorted) > 1);
});

test('far hero product shot gets pulled in and stays on the front hemisphere', () => {
  const robot: SubjectBox = {
    center: [0, 0.24, -18],
    half: [0.5, 0.24, 0.45],
    role: 'prop',
    height: 0.48,
    lead: true,
    frontYaw: 0,
  };
  const r = solveCameraFrame({
    keyPos: [1.35, 0.3, -5.6],
    keyLookAt: [0, 0.3, -18],
    subjects: [robot],
    fovDeg: 40,
    aspect: 16 / 9,
    groundY: 0,
    minCameraY: 0.28,
    framing: '全景',
    orbitIntent: false,
  });
  assert.ok(r.distance < 4, 'distance shrunk from 12.4m, got ' + r.distance);
  assert.ok(r.pos[2] > robot.center[2], 'camera remains in front of robot (+Z front)');
  const corner: [number, number, number] = [robot.center[0] + 0.5, robot.center[1] + 0.24, robot.center[2] + 0.45];
  const ndc = projectNdc(r.pos, r.lookAt, 40, 16 / 9, corner);
  assert.ok(Math.abs(ndc.x) <= 0.95 && Math.abs(ndc.y) <= 0.95 && ndc.z > 0);
});

test('rear-side keyframe on a lone prop is steered to three-quarter front unless orbit intended', () => {
  const robot: SubjectBox = { center: [0, 0.24, -4], half: [0.5, 0.24, 0.45], role: 'prop', height: 0.48, lead: true, frontYaw: 0 };
  const base = {
    keyPos: [0.2, 0.5, -6.5],
    keyLookAt: [0, 0.24, -4],
    subjects: [robot],
    fovDeg: 36,
    aspect: 16 / 9,
    groundY: 0,
    minCameraY: 0.28,
    framing: '中景',
    orbitIntent: false,
  };
  const fixed = solveCameraFrame(base);
  const off = [fixed.pos[0] - robot.center[0], fixed.pos[2] - robot.center[2]];
  const len = Math.hypot(off[0], off[1]) || 1;
  assert.ok(off[1] / len > 0.25, 'camera moved to front hemisphere, dot=' + off[1] / len);
  const orbit = solveCameraFrame({ ...base, orbitIntent: true });
  assert.ok(orbit.pos[2] < robot.center[2], 'orbit keeps rear keyframe');
});

test('mid-shot moved subject is re-centered and kept in frame (主角亮相 failure)', () => {
  const robot: SubjectBox = { center: [0, 0.24, -1.9], half: [0.5, 0.24, 0.45], role: 'prop', height: 0.48, lead: true, frontYaw: 0 };
  const r = solveCameraFrame({
    keyPos: [0.62, 1.02, -3.05],
    keyLookAt: [0, 0.44, -4],
    subjects: [robot],
    fovDeg: 32,
    aspect: 16 / 9,
    groundY: 0,
    minCameraY: 0.28,
    framing: '近景',
    orbitIntent: true,
  });
  near(r.lookAt[2], -1.9, 0.01);
  const corner: [number, number, number] = [0.5, 0.48, -1.9 - 0.45];
  const ndc = projectNdc(r.pos, r.lookAt, 32, 16 / 9, corner);
  assert.ok(ndc.z > 0.2, 'subject is in front of camera');
  assert.ok(Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1);
});

test('group shot centers on the actor cluster instead of a lone foreground prop', () => {
  const subjects: SubjectBox[] = [
    { center: [0.75, 0.86, 6.0], half: [0.4, 0.86, 0.35], role: 'person', height: 1.72, lead: true },
    { center: [-0.9, 0.86, 3.6], half: [0.4, 0.86, 0.35], role: 'person', height: 1.72 },
    { center: [0.3, 0.24, -1.1], half: [0.5, 0.24, 0.45], role: 'prop', height: 0.48 },
  ];
  const r = solveCameraFrame({
    keyPos: [1.5, 0.4, -6.8],
    keyLookAt: [0.3, 0.3, -3.5],
    subjects,
    fovDeg: 40,
    aspect: 16 / 9,
    groundY: 0,
    minCameraY: 0.28,
    framing: '全景',
    orbitIntent: false,
  });
  assert.ok(r.lookAt[2] > 1.0, 'lookAt moved from foreground prop toward cluster, got ' + r.lookAt[2]);
  for (const s of subjects) {
    for (const corner of [
      [s.center[0] - s.half[0], s.center[1] - s.half[1], s.center[2] - s.half[2]],
      [s.center[0] + s.half[0], s.center[1] + s.half[1], s.center[2] + s.half[2]],
    ] as Array<[number, number, number]>) {
      const ndc = projectNdc(r.pos, r.lookAt, 40, 16 / 9, corner);
      assert.ok(ndc.z > 0.2 && Math.abs(ndc.x) <= 1.02 && Math.abs(ndc.y) <= 1.02, 'subject stays in frame');
    }
  }
});

test('no-subject fallback clamps lookAt into bounds and camera above ground', () => {
  const r = solveCameraFrame({
    keyPos: [0, -2, 5],
    keyLookAt: [20, -5, -20],
    subjects: [],
    fovDeg: 45,
    aspect: 16 / 9,
    groundY: 0,
    minCameraY: 0.28,
    framing: '全景',
    orbitIntent: false,
    boundsMin: [-2, 0.25, -2],
    boundsMax: [2, 3, 2],
  });
  assert.ok(r.pos[1] >= 0.28);
  assert.deepEqual(r.lookAt, [2, 0.25, -2]);
});

test('lighting rig is centered on subject, shadow covers bounds, point irradiance stays stable across radii', () => {
  const a = solveLightingRig({
    mood: 'bright_day',
    direction: { ambientIntensity: 1.0, keyIntensity: 3.2, rimIntensity: 6 },
    center: [2, 1, -9],
    radius: 2,
    boxHalf: [2, 1.5, 3],
    groundY: 0,
    usePathTracer: false,
  });
  const b = solveLightingRig({
    mood: 'bright_day',
    direction: { ambientIntensity: 1.0, keyIntensity: 3.2, rimIntensity: 6 },
    center: [2, 1, -9],
    radius: 4,
    boxHalf: [2, 1.5, 3],
    groundY: 0,
    usePathTracer: false,
  });
  assert.deepEqual(a.key.target, [2, 1, -9]);
  assert.ok(a.shadow.half >= 3);
  near(a.shadow.center[0], 2);
  assert.ok(a.key.position[1] > a.key.target[1]);
  assert.ok(a.rim.position[2] < a.key.target[2], 'rim sits behind subject relative to key');
  const dirA = Math.hypot(a.rim.position[0] - 2, a.rim.position[1] - 1, a.rim.position[2] + 9);
  const dirB = Math.hypot(b.rim.position[0] - 2, b.rim.position[1] - 1, b.rim.position[2] + 9);
  near(a.rim.intensity / (dirA * dirA), b.rim.intensity / (dirB * dirB), 0.02);
  near((a.key.position[0] - 2) * 2, b.key.position[0] - 2, 0.05);
  const night = solveLightingRig({ mood: 'rainy_night', center: [0, 1, 0], radius: 2, boxHalf: [2, 1, 2], groundY: 0, usePathTracer: false });
  assert.equal(night.fill, null);
  assert.ok(night.environmentIntensity < a.environmentIntensity);
  const pt = solveLightingRig({ mood: 'studio_commercial', center: [0, 1, 0], radius: 2, boxHalf: [2, 1, 2], groundY: 0, usePathTracer: true });
  near(pt.environmentIntensity, 0.92);
});

test('hard-surface front yaw detection resolves front/back token parts', () => {
  const robotParts = [
    { name: '前保险杠', center: [0, 0.06, 0.33] as [number, number, number], size: [0.54, 0.07, 0.1] as [number, number, number] },
    { name: '后保险杠', center: [0, 0.06, -0.33] as [number, number, number], size: [0.5, 0.07, 0.1] as [number, number, number] },
    { name: '墨绿玻璃面板', center: [0, 0.39, 0.32] as [number, number, number], size: [0.52, 0.1, 0.02] as [number, number, number] },
    { name: '充电触点左', center: [-0.08, 0.07, -0.38] as [number, number, number], size: [0.04, 0.02, 0.02] as [number, number, number] },
  ];
  const front = detectFrontYaw(robotParts);
  assert.ok(front.confidence > 0.2);
  near(wrapAngle(front.yaw), 0, 0.05);
  const mirrored = detectFrontYaw(robotParts.map((p) => ({ ...p, center: [p.center[0], p.center[1], -p.center[2]] as [number, number, number] })));
  near(Math.abs(wrapAngle(mirrored.yaw)), Math.PI, 0.05);
  const symmetric = detectFrontYaw([
    { name: '壳', center: [0, 0.2, 0], size: [1, 0.4, 0.8] },
    { name: '盖', center: [0, 0.45, 0], size: [0.2, 0.05, 0.2] },
  ]);
  assert.equal(symmetric.confidence, 0);
});

test('rotor classification, side sign and speed coupling', () => {
  assert.equal(rotorKindFromActorAxis([1, 0, 0]), 'wheel');
  assert.equal(rotorKindFromActorAxis([0.1, 0.99, 0]), 'brush');
  assert.equal(brushSideSign(0.3, '右边刷盘', 0), -1);
  assert.equal(brushSideSign(-0.3, '左边刷盘', 1), 1);
  assert.equal(brushSideSign(0, '左刷', 0), 1);
  assert.equal(brushSideSign(0, '右刷', 0), -1);
  near(rotorRadiusFromSize([0.264, 0.082, 0.264]), 0.132);
  const wheel = computeRotorAngle({ kind: 'wheel', sideSign: 1, radius: 0.132, pathDistance: 1.32, time: 3 });
  near(wheel, 10);
  const wheel2 = computeRotorAngle({ kind: 'wheel', sideSign: 1, radius: 0.132, pathDistance: 2.64, time: 6 });
  near(wheel2, 20);
  const brushR = computeRotorAngle({ kind: 'brush', sideSign: -1, radius: 0.055, pathDistance: 1.32, time: 3, explicitSpinSpeed: 0 });
  const brushL = computeRotorAngle({ kind: 'brush', sideSign: 1, radius: 0.055, pathDistance: 1.32, time: 3, explicitSpinSpeed: 0 });
  near(brushR, -brushL);
  assert.ok(Math.abs(brushR) > Math.abs(wheel), 'brush spins faster than wheel over same distance');
  const still = computeRotorAngle({ kind: 'brush', sideSign: 1, radius: 0.055, pathDistance: 0, time: 3, explicitSpinSpeed: 0 });
  near(still, 0);
  const idleBrush = computeRotorAngle({ kind: 'brush', sideSign: 1, radius: 0.055, pathDistance: 0, time: 3, explicitSpinSpeed: 4 });
  near(idleBrush, 12);
  // 真实轴分类：Z 轴刷盘不再误判为车轮；滚刷即使轴 X 也按刷类，不被一律当轮子
  assert.equal(rotorKindFromActorAxis([0, 0, 1]), 'brush');
  assert.equal(rotorKindFromActorAxis([0, 0, 1], '左内旋刷盘'), 'brush');
  assert.equal(rotorKindFromActorAxis([1, 0, 0], '横向滚刷'), 'brush');
  assert.equal(rotorKindFromActorAxis([0.1, 0.99, 0], '左边刷毛'), 'brush');
  assert.equal(rotorKindFromActorAxis([0, 0, 1], '右后轮毂'), 'wheel');
  assert.equal(rotorKindFromActorAxis([1, 0, 0], '左后轮胎'), 'wheel');
  // 回转体/车削件绕局部 Y，即使细长也不是“最薄轴”
  assert.deepEqual(inferSpinAxisFromBoxSize([0.3008, 0.0829, 0.3008]), [0, 1, 0]);
  assert.deepEqual(inferSpinAxisFromBoxSize([0.1, 0.03, 0.0999]), [0, 1, 0]);
  assert.deepEqual(inferSpinAxisFromBoxSize([0.02, 0.2, 0.02]), [0, 1, 0]);
  assert.deepEqual(inferSpinAxisFromBoxSize([0.2, 0.05, 0.1]), [0, 1, 0]);
  assert.deepEqual(inferSpinAxisFromBoxSize([0.1, 0.2, 0.05]), [0, 0, 1]);
  const canonical = canonicalAxisDirection([0, 0, -0.9]);
  near(canonical[2], 1);
  const canonicalX = canonicalAxisDirection([-2, 0, 0]);
  near(canonicalX[0], 1);
});

test('polar array: cylinder/cone polarTilt tilts radially; box keeps legacy yaw semantics', () => {
  const rotate = (q: number[], v: number[]) => {
    const [qx, qy, qz, qw] = q as [number, number, number, number];
    const [vx, vy, vz] = v as [number, number, number];
    const tx = 2 * (qy * vz - qz * vy);
    const ty = 2 * (qz * vx - qx * vz);
    const tz = 2 * (qx * vy - qy * vx);
    return [
      vx + qw * tx + (qy * tz - qz * ty),
      vy + qw * ty + (qz * tx - qx * tz),
      vz + qw * tz + (qx * ty - qy * tx),
    ];
  };
  const cone0 = polarArrayItemTransform({ shape: 'cone', index: 0, count: 24, radius: 0.075, tiltDeg: 90 });
  assert.equal(cone0.radialTilt, true);
  near(cone0.position[2], 0.075);
  const tip0 = rotate(cone0.quaternion, [0, 1, 0]);
  near(tip0[0], 0);
  near(tip0[1], 0, 1e-6);
  near(tip0[2], 1, 1e-6);
  const root0 = rotate(cone0.quaternion, [0, -1, 0]);
  near(root0[2], -1, 1e-6);
  const coneQ = polarArrayItemTransform({ shape: 'cone', index: 6, count: 24, radius: 0.075, tiltDeg: 90 });
  const tipQ = rotate(coneQ.quaternion, [0, 1, 0]);
  near(tipQ[0], 1, 1e-6);
  near(tipQ[1], 0, 1e-6);
  near(tipQ[2], 0, 1e-6);
  const cylFlat = polarArrayItemTransform({ shape: 'cylinder', index: 0, count: 8, radius: 0.1, tiltDeg: 0 });
  const cylUp = rotate(cylFlat.quaternion, [0, 1, 0]);
  near(cylUp[1], 1, 1e-6);
  const box = polarArrayItemTransform({ shape: 'box', index: 1, count: 4, radius: 0.2, tiltDeg: 30 });
  assert.equal(box.radialTilt, false);
  const boxForward = rotate(box.quaternion, [0, 0, 1]);
  const yaw = Math.PI / 2 + Math.PI / 6;
  near(boxForward[0], Math.sin(yaw), 1e-6);
  near(boxForward[1], 0, 1e-6);
  near(boxForward[2], Math.cos(yaw), 1e-6);
});

test('director keyframe is preserved when it already frames the subjects (第三场 石板路)', () => {
  const subjects: SubjectBox[] = [
    { center: [-1.15, 0.86, -7.2], half: [0.39, 0.86, 0.29], role: 'person', height: 1.72, lead: true },
    { center: [0, 0.86, -7], half: [0.39, 0.86, 0.29], role: 'person', height: 1.72 },
    { center: [1.05, 0.24, -7], half: [0.555, 0.24, 0.505], role: 'prop', height: 0.48, frontYaw: 0 },
  ];
  const r = solveCameraFrame({
    keyPos: [2.6, 0.62, -1.9],
    keyLookAt: [0.1, 0.95, -7],
    subjects,
    fovDeg: 40,
    aspect: 16 / 9,
    groundY: 0,
    minCameraY: 0.28,
    framing: '全景',
    orbitIntent: false,
  });
  assert.ok(Math.abs(r.distance - 5.69) < 0.08, 'keeps keyframe distance, got ' + r.distance);
  assert.ok(Math.abs(r.pos[0] - 2.6) < 0.1 && Math.abs(r.pos[2] + 1.9) < 0.1, 'keeps keyframe position');
  assert.ok(Math.abs(r.pos[1] - 0.62) < 0.05, 'camera does not sink to ground level, y=' + r.pos[1]);
});

test('occluder between camera and subject is cleared by lifting or orbiting', () => {
  const robot: SubjectBox = { center: [0, 0.24, 0], half: [0.5, 0.24, 0.45], role: 'prop', height: 0.48, lead: true, frontYaw: 0 };
  const hedge = { min: [-4, 0, 1.4] as [number, number, number], max: [4, 1.05, 2.4] as [number, number, number] };
  const r = solveCameraFrame({
    keyPos: [0, 0.5, 4],
    keyLookAt: [0, 0.24, 0],
    subjects: [robot],
    fovDeg: 36,
    aspect: 16 / 9,
    groundY: 0,
    minCameraY: 0.28,
    framing: '中景',
    orbitIntent: false,
    occluders: [hedge],
  });
  const blocked =
    r.pos[1] <= hedge.max[1] + 0.1 && r.pos[0] >= hedge.min[0] && r.pos[0] <= hedge.max[0] && r.pos[2] >= hedge.min[2] && r.pos[2] <= hedge.max[2];
  assert.ok(!blocked, 'camera clears hedge box, pos=' + r.pos.join(','));
  const corner: [number, number, number] = [0.5, 0.48, 0.45];
  const ndc = projectNdc(r.pos, r.lookAt, 36, 16 / 9, corner);
  assert.ok(ndc.z > 0.2 && Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1.05, 'subject stays in frame after avoidance');
});

test('orbit sampling keeps subject centered and trajectory continuous through keyframe pass-through', () => {
  const keys = [
    { t: 0, pos: [2.1, 0.95, -1.9] as [number, number, number], lookAt: [0, 0.26, -4] as [number, number, number] },
    { t: 0.34, pos: [-2.05, 0.85, -6.05] as [number, number, number], lookAt: [0, 0.26, -4] as [number, number, number] },
    { t: 0.66, pos: [0.62, 1.02, -3.05] as [number, number, number], lookAt: [0, 0.44, -4] as [number, number, number] },
    { t: 1, pos: [1.05, 0.3, 0.75] as [number, number, number], lookAt: [0, 0.22, -1.1] as [number, number, number] },
  ];
  let prevPos: [number, number, number] | null = null;
  for (let i = 0; i <= 60; i++) {
    const u = i / 60;
    const k = sampleKeyframes(keys, u);
    const robot: SubjectBox = { center: [0, 0.24, -4 + 2.9 * u], half: [0.5, 0.24, 0.45], role: 'prop', height: 0.48, lead: true, frontYaw: 0 };
    const r = solveCameraFrame({
      keyPos: k.pos,
      keyLookAt: k.lookAt,
      subjects: [robot],
      fovDeg: 32,
      aspect: 16 / 9,
      groundY: 0,
      minCameraY: 0.28,
      framing: '全景',
      orbitIntent: true,
      orbitKeys: keys,
      u,
    });
    const ndc = projectNdc(r.pos, r.lookAt, 32, 16 / 9, [robot.center[0], robot.center[1], robot.center[2]]);
    assert.ok(ndc.z > 0.2 && Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1, 'subject in frame at u=' + u);
    assert.ok(r.pos[1] < 2.2, 'camera does not spike upward, y=' + r.pos[1]);
    if (prevPos) {
      const jump = Math.hypot(r.pos[0] - prevPos[0], r.pos[1] - prevPos[1], r.pos[2] - prevPos[2]);
      assert.ok(jump < 0.9, 'camera step continuous at u=' + u + ' jump=' + jump);
    }
    prevPos = r.pos;
  }
});
