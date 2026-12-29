export type StageActionName = 'idle' | 'walk' | 'talk' | 'raise' | 'offer' | 'crouch' | 'run';
export type StageSegmentName = 'crouch' | 'talk' | 'raise' | 'run' | 'offer' | 'walk' | 'idle';

export const PACKED_SEGMENTS: Record<StageSegmentName, { offset: number; span: number }> = {
  crouch: { offset: 0, span: 3 - 1 / 24 },
  talk: { offset: 3, span: 3 - 1 / 24 },
  raise: { offset: 6, span: 3 - 1 / 24 },
  run: { offset: 9, span: 3 - 1 / 24 },
  offer: { offset: 12, span: 3 - 1 / 24 },
  walk: { offset: 15, span: 3 - 1 / 24 },
  idle: { offset: 3.04, span: 0.36 },
};

const PERFORMANCE_TEMPO: Record<Exclude<StageSegmentName, 'walk' | 'run'>, number> = {
  idle: 1,
  talk: 0.92,
  raise: 0.74,
  offer: 0.62,
  crouch: 0.8,
};

export type ActorPoseSample = {
  pos: [number, number, number];
  yaw: number;
  speed: number;
  pathDistance: number;
  movingWeight: number;
  actions: Array<{ segment: StageSegmentName; time: number; weight: number }>;
  lookWeight: number;
  breathPhase: number;
  breathAmount: number;
};

export type MotionPlan = {
  start: [number, number, number];
  end: [number, number, number];
  horizontalDist: number;
  duration: number;
  startRotY: number;
  endRotY: number;
  explicitEndRotY: boolean;
  moveYaw: number;
  move: boolean;
  role: 'person' | 'prop';
  height: number;
  action: StageActionName;
  phase: number;
};

export function clampNumber(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function smoothStep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clampNumber((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function wrapAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

export function lerpAngle(a: number, b: number, t: number): number {
  return a + wrapAngle(b - a) * t;
}

const TRAVEL_ACCEL = 0.14;

/** 梯形速度曲线的位移归一化：起步短加速、中途匀速、结尾短减速，避免全程 smoothstep 的“飘”。 */
export function travelProgress(u: number, accel = TRAVEL_ACCEL): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  const a = clampNumber(accel, 0.02, 0.45);
  const denom = a * (1 - a);
  if (u < a) return (u * u) / (2 * denom);
  if (u > 1 - a) {
    const w = 1 - u;
    return 1 - (w * w) / (2 * denom);
  }
  return (u - a / 2) / (1 - a);
}

/** travelProgress 对 u 的导数（峰值 1/(1-accel)）。 */
export function travelSpeedFactor(u: number, accel = TRAVEL_ACCEL): number {
  if (u <= 0 || u >= 1) return 0;
  const a = clampNumber(accel, 0.02, 0.45);
  if (u < a) return u / (a * (1 - a));
  if (u > 1 - a) return (1 - u) / (a * (1 - a));
  return 1 / (1 - a);
}

export function buildMotionPlan(args: {
  start: [number, number, number];
  end?: [number, number, number];
  startRotY: number;
  endRotY?: number;
  action?: StageActionName;
  role: 'person' | 'prop';
  height: number;
  fps: number;
  frames: number;
  phase: number;
}): MotionPlan {
  const end = args.end ?? args.start;
  const dx = end[0] - args.start[0];
  const dz = end[2] - args.start[2];
  const horizontalDist = Math.hypot(dx, dz);
  const frames = Math.max(1, args.frames);
  const fps = Math.max(1, args.fps);
  const duration = Math.max(1 / fps, (frames - 1) / fps);
  return {
    start: args.start,
    end,
    horizontalDist,
    duration,
    startRotY: args.startRotY,
    endRotY: args.endRotY ?? args.startRotY,
    explicitEndRotY: typeof args.endRotY === 'number',
    moveYaw: horizontalDist > 1e-4 ? Math.atan2(dx, dz) : args.startRotY,
    move: horizontalDist > 0.25,
    role: args.role,
    height: Math.max(0.2, args.height),
    action: args.action ?? 'idle',
    phase: args.phase,
  };
}

function performanceSegment(action: StageActionName): Exclude<StageSegmentName, 'walk' | 'run'> {
  if (action === 'talk' || action === 'raise' || action === 'offer' || action === 'crouch') return action;
  return 'idle';
}

function performanceClipTime(segment: Exclude<StageSegmentName, 'walk' | 'run'>, t: number, phase: number): number {
  const seg = PACKED_SEGMENTS[segment];
  if (segment === 'idle') {
    const sway = 0.5 - 0.5 * Math.cos(t * 1.25 + phase * 2.1);
    return seg.offset + sway * seg.span;
  }
  const tempo = PERFORMANCE_TEMPO[segment];
  const period = Math.max(0.4, seg.span * 2);
  const raw = t * tempo + phase * 0.9;
  const pos = ((raw % period) + period) % period;
  const local = pos <= seg.span ? pos : period - pos;
  return seg.offset + local;
}

export function sampleActorMotion(plan: MotionPlan, t: number): ActorPoseSample {
  const u = plan.duration > 1e-6 ? clampNumber(t / plan.duration, 0, 1) : 0;
  const progress = plan.move ? travelProgress(u) : 0;
  const pos: [number, number, number] = [
    plan.start[0] + (plan.end[0] - plan.start[0]) * progress,
    plan.start[1] + (plan.end[1] - plan.start[1]) * progress,
    plan.start[2] + (plan.end[2] - plan.start[2]) * progress,
  ];
  const speed = plan.move
    ? (plan.horizontalDist * travelSpeedFactor(u)) / Math.max(1e-6, plan.duration)
    : 0;
  const pathDistance = plan.horizontalDist * progress;

  let yaw = plan.startRotY;
  if (plan.move) {
    const turnIn = smoothStep(0, 0.14, u);
    yaw = lerpAngle(plan.startRotY, plan.moveYaw, turnIn);
    if (plan.explicitEndRotY && Math.abs(wrapAngle(plan.endRotY - plan.moveYaw)) < 1.15) {
      yaw = lerpAngle(yaw, plan.endRotY, smoothStep(0.84, 1, u));
    }
  } else if (plan.explicitEndRotY) {
    yaw = lerpAngle(plan.startRotY, plan.endRotY, smoothStep(0, 0.22, u));
  }

  const movingWeight = plan.role === 'person' ? smoothStep(0.05, 0.22, speed) : 0;
  const actions: ActorPoseSample['actions'] = [];
  if (plan.role === 'person') {
    if (movingWeight > 0.001) {
      const loco: 'walk' | 'run' = plan.action === 'run' || speed > 1.8 ? 'run' : 'walk';
      const seg = PACKED_SEGMENTS[loco];
      const naturalSpeed = plan.height * (loco === 'run' ? 1.45 : 0.66);
      const phaseShift = plan.phase * (loco === 'run' ? 0.7 : 1.0);
      const cycleTime = pathDistance / Math.max(0.2, naturalSpeed) + phaseShift;
      actions.push({
        segment: loco,
        time: seg.offset + (((cycleTime % seg.span) + seg.span) % seg.span),
        weight: movingWeight,
      });
    }
    if (movingWeight < 0.999) {
      const perf = performanceSegment(plan.action);
      actions.push({
        segment: perf,
        time: performanceClipTime(perf, t, plan.phase),
        weight: 1 - movingWeight,
      });
    }
  }

  return {
    pos,
    yaw,
    speed,
    pathDistance,
    movingWeight,
    actions,
    lookWeight: clampNumber(1 - speed / 2.2, 0.12, 1),
    breathPhase: t * 1.25 + plan.phase * 2.1,
    breathAmount: 1 - movingWeight * 0.6,
  };
}

/** 头部朝镜头与呼吸点头的程序化表演量；yaw/pitch 约束在自然范围。 */
export function computeHeadLook(
  sample: ActorPoseSample,
  actorX: number,
  actorZ: number,
  cameraX: number,
  cameraZ: number,
): { yaw: number; pitch: number } {
  const toCam = Math.atan2(cameraX - actorX, cameraZ - actorZ);
  const rel = wrapAngle(toCam - sample.yaw);
  const yaw = clampNumber(rel, -0.55, 0.55) * (0.35 + 0.55 * sample.lookWeight);
  const nod = Math.sin(sample.breathPhase * 0.9) * 0.03 * sample.breathAmount;
  const pitch = clampNumber(nod + 0.035 * sample.lookWeight, -0.08, 0.08);
  return { yaw, pitch };
}
