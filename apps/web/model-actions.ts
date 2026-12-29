import type { ActionPlan, ModelClip } from '@vmaker/shared';

export type ModelActionOption = { key: string; label: string; duration: number };

// 和 Blender 的 arrange_playback 顺序一致。每段 72 帧，下一段首帧不属于本段。
export const characterActions: ModelActionOption[] = [
  { key: 'crouch', label: '下蹲', duration: 3 },
  { key: 'talk', label: '说话', duration: 3 },
  { key: 'raise', label: '抬手', duration: 3 },
  { key: 'run', label: '跑步', duration: 3 },
  { key: 'offer', label: '递物', duration: 3 },
  { key: 'walk', label: '走路', duration: 3 },
];
export const rideAction: ModelActionOption = { key: 'ride', label: '骑自行车', duration: 3 };
export const boardYaw = Array.from({ length: 24 }, (_, i) => i * 15);

// 循环步态只取一个周期，避免三秒内跨过数个步相后采到雷同姿态。
export function boardPhases(key: string, rows: 3 | 4 | 5) {
  if (key === 'crouch') return { 3: [0, .56, 1], 4: [0, .31, .56, 1], 5: [0, .275, .56, .8, 1] }[rows];
  if (key === 'run') {
    return { 3: [0, 5, 10], 4: [0, 3, 6, 11], 5: [0, 2.5, 5, 7, 12] }[rows].map(frame => frame / 64);
  }
  const cycle = key === 'walk' || key === 'ride';
  return Array.from({ length: rows }, (_, i) => i / (cycle ? rows * 3 : rows - 1));
}

type Animation = {
  name: string;
  duration: number;
  tracks: { times: ArrayLike<number>; values: ArrayLike<number> }[];
};
type Segment = { option: ModelActionOption; index: number; offset: number; last: number };

function hasMotion({ times, values }: Animation['tracks'][number]) {
  if (times.length < 2) return false;
  const stride = values.length / times.length;
  for (let i = stride; i < values.length; ++i) {
    if (values[i] !== values[i - stride]) return true;
  }
  return false;
}

export function actionSegments(animations: Animation[], characterRig: boolean): Segment[] {
  return animations.flatMap(({ name, duration, tracks }, index) => {
    if (!Number.isFinite(duration) || duration <= 0 || !tracks.some(hasMotion)) return [];
    if (characterRig && name === 'Character' && duration === 18) {
      return characterActions.map((option, i) => ({
        option, index, offset: i * option.duration, last: option.duration - 1 / 24,
      }));
    }
    const label = name.trim() && name !== 'animation_' + index ? name.trim() : '动作 ' + (index + 1);
    return [{ option: { key: 'clip:' + index, label, duration }, index, offset: 0, last: duration }];
  });
}

type Pose = { index: number; seconds: number; cycle?: number; riding?: boolean; prior?: Pose & { weight: number } };

// 原跑步片段有 4.5 圈，末帧会接到另一条腿。三秒内走四整圈，始终从同侧落脚开始。
function timedPose(segment: Segment, seconds: number): Pose {
  const pose = { index: segment.index, seconds: segment.offset + Math.min(seconds, segment.last) };
  if (segment.option.key !== 'run') return pose;
  return { ...pose, cycle: (Math.min(1, seconds / segment.option.duration) * 4) % 1 };
}

function samplePlan(segments: Segment[], { steps }: ActionPlan, elapsed: number, loop: boolean): Pose {
  const sample = (key: string, percent: number) => {
    const segment = segments.find(item => item.option.key === key);
    if (!segment) throw new Error('当前骨模不支持所选动作过程');
    return timedPose(segment, segment.option.duration * percent / 100);
  };
  const total = steps.reduce((sum, step) => sum + step.seconds, 0) * 30;
  let local = loop ? elapsed % total : elapsed;
  for (const [i, step] of steps.entries()) {
    const span = step.seconds * 30;
    if (local >= span) { local -= span; continue; }
    const t = Math.min(1, local / (span - 1));
    const progress = step.ease === 'smooth' ? t * t * (3 - 2 * t) : t;
    const pose = sample(step.key, step.from + (step.to - step.from) * progress);
    const prev = steps[i - 1];
    // 连续调速和停顿严格沿用同一段原动画。跳姿时只在后一段开头混入前一段的定格。
    const blend = Math.min(5, span * .4);
    if (!prev || local >= blend || (step.key === prev.key && step.from === prev.to)) return pose;
    const a = local / blend;
    return { ...pose, prior: { ...sample(prev.key, prev.to), weight: 1 - a * a * (3 - 2 * a) } };
  }
  const last = steps[steps.length - 1];
  return sample(last.key, last.to);
}

export function sampleAction(segments: Segment[], action: ModelClip['action'], frame: number): Pose | undefined {
  if (!action) return;
  const elapsed = Math.max(0, frame) * action.speed;
  if (action.plan) return samplePlan(segments, action.plan, elapsed, action.loop);
  if (action.key === 'ride') {
    const segment = segments.find(item => item.option.key === 'run');
    if (!segment) throw new Error('当前骨模不支持骑自行车');
    const cycle = (action.loop ? elapsed : Math.min(elapsed, 90)) / 30 % 1;
    return { index: segment.index, seconds: segment.offset, riding: true, cycle };
  }
  const segment = segments.find(item => item.option.key === action.key);
  if (!segment) return;
  const local = action.loop ? elapsed % (segment.option.duration * 30) : elapsed;
  return timedPose(segment, local / 30);
}
