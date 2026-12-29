import type { RenderProgress } from './rpc';

export type ReplaceProgress = RenderProgress;
export type ReplacePass = 'image' | 'mask';

const BAR_MAX = 1000;

export type FrameProgress = {
  pass: ReplacePass;
  done: number;
  total: number;
  combined: number;
  overallTotal: number;
};

export type ReplaceView = {
  stage: string;
  bar: { value: number; max: number } | null;
  frames: string;
  percent: string;
};

function clamp(value: number, max: number) {
  return Math.min(Math.max(value, 0), max);
}

/** 帧数来自任务目录的实际产出；当前道工序的局部帧数由两阶段合计与 pass 还原。 */
export function replaceFrameProgress(progress: ReplaceProgress | null | undefined): FrameProgress | null {
  if (!progress || progress.phase !== 'rendering') return null;
  const { done, total } = progress;
  if (typeof done !== 'number' || typeof total !== 'number' || !Number.isFinite(done) || !Number.isFinite(total) || total <= 0) {
    return null;
  }
  const pass: ReplacePass = progress.pass === 'mask' ? 'mask' : 'image';
  const combined = clamp(done, total);
  const totalFrames = total / 2;
  const local = pass === 'mask' ? clamp(combined - totalFrames, totalFrames) : Math.min(combined, totalFrames);
  return { pass, done: local, total: totalFrames, combined, overallTotal: total };
}

/** 只把真实阶段翻译成文案；不根据已用时间推算百分比。 */
export function replaceStageText(progress: ReplaceProgress | null | undefined): string {
  switch (progress?.phase) {
    case 'preparing':
      return '正在准备首帧…';
    case 'rendering': {
      const frames = replaceFrameProgress(progress);
      if (frames) {
        if (frames.combined <= 0) return '正在准备首帧…';
        if (frames.combined >= frames.overallTotal) return '正在处理渲染结果…';
      }
      if (progress.pass === 'mask') return frames ? '2/2 · 生成部件索引' : '正在生成部件索引…';
      if (progress.pass === 'image') return frames ? '1/2 · 渲染画面' : '正在渲染画面…';
      return '正在重渲当前镜头…';
    }
    case 'compositing':
      return '正在合成新镜头…';
    case 'verifying':
      return '正在校验并保存新镜头…';
    default:
      return '正在准备首帧…';
  }
}

/** 统一换算阶段、总进度条与当前工序帧数；不足整体完成前不出现 100%。 */
export function describeReplaceProgress(progress: ReplaceProgress | null | undefined): ReplaceView {
  const stage = replaceStageText(progress);
  const frames = replaceFrameProgress(progress);
  if (!frames || frames.combined <= 0) return { stage, bar: null, frames: '', percent: '' };
  const label = (frames.pass === 'mask' ? '部件索引 ' : '画面 ') + frames.done + ' / ' + frames.total + ' 帧';
  if (frames.combined >= frames.overallTotal) return { stage, bar: null, frames: label, percent: '' };
  const value = Math.min(BAR_MAX - 1, Math.max(1, Math.round((frames.combined / frames.overallTotal) * BAR_MAX)));
  return {
    stage,
    bar: { value, max: BAR_MAX },
    frames: label,
    percent: '两阶段进度 ' + (value / 10).toFixed(1) + '%',
  };
}

export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}
