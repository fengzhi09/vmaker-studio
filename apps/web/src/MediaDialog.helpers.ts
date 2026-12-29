import { FPS, voiceState, type Shot } from '@vmaker/shared';
import { defaultPrompt, missingVisual } from './generation';

export type VoiceState = ReturnType<typeof voiceState>;
export type JobKind = 'image' | 'animation' | 'video' | 'voice' | 'bulk-image' | 'bulk-voice';
export type Job = { kind: JobKind; done: number; total: number };
export type AiStatus = { image: string; tts: string; reason: string };
export type ConfirmKind = 'image' | 'voice';

export const DEFAULT_VOICE = 'male-qn-qingse';
export const DEFAULT_SPEED = '1';
export const MAX_PROMPT = 1500;
export const MAX_VOICE_ID = 100;
export const SAVE_TIP = '手动生成后请点「保存」保存工程，调用可能消耗额度。';
export const VOICE_LABEL: Record<VoiceState, string> = { none: '未配音', stale: '配音过期', short: '时长不足', ready: '配音可用' };

export function charLen(text: string): number {
  return Array.from(text).length;
}
export function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}
export function errText(err: unknown): string {
  return err instanceof Error && err.message.trim() ? err.message : '操作失败，请稍后重试';
}
export function formatSec(frames: number): string {
  const safe = Number.isFinite(frames) ? Math.max(0, frames) : 0;
  return (safe / FPS).toFixed(1);
}
export function validatePrompt(prompt: string): string {
  const len = charLen(prompt);
  if (len === 0) return '请先填写图片提示词';
  if (len > MAX_PROMPT) return `图片提示词最多 ${MAX_PROMPT} 字，当前 ${len} 字`;
  return '';
}
export function validateVoiceId(voice: string): string {
  if (!voice) return '音色 id 不能为空';
  if (charLen(voice) > MAX_VOICE_ID) return `音色 id 最多 ${MAX_VOICE_ID} 个字符`;
  return '';
}
export function parseSpeed(raw: string): { value: number } | { message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { message: '请输入语速（0.5 到 2）' };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0.5 || value > 2) return { message: '语速需在 0.5 到 2 之间' };
  return { value: Math.round(value * 100) / 100 };
}
export function needsImage(shot: Shot): boolean {
  return missingVisual(shot) === 'image';
}
export function currentImagePrompt(shot: Shot, previous?: Shot): string {
  const image = shot.choices[shot.selected]?.image ?? shot.placed.image;
  return image && image.model !== 'local' && !shot.cinema ? image.prompt : defaultPrompt(shot, previous);
}
export function voiceNote(status: VoiceState, shot: Shot): string {
  switch (status) {
    case 'none':
      return '本镜未配音，导出时静音。';
    case 'stale':
      return `上片正文已改，旧配音过期，不能试听或导出${shot.voice ? '；可重新生成或移除' : ''}。`;
    case 'short':
      return `配音约 ${formatSec(shot.voice?.frames ?? 0)} 秒，长于镜头 ${formatSec(shot.frames)} 秒；导出不截断，请加长镜头或重配。`;
    case 'ready':
      return '配音与正文一致且时长足够，导出会合成为有声视频。';
  }
}
export function jobText(job: Job): string {
  switch (job.kind) {
    case 'image':
      return '正在外部生图：当前镜 1 次调用…';
    case 'animation':
      return '正在由 Three.js AI 导演重拍当前 3D 镜头…';
    case 'video':
      return '正在生成首帧参考并调用 H3 视频重拍本镜…';
    case 'voice':
      return '正在外部配音：当前镜 1 次调用…';
    case 'bulk-image':
      return `正在串行生图：已完成 ${job.done}/${job.total}（逐镜外部调用）`;
    case 'bulk-voice':
      return `正在串行配音：已完成 ${job.done}/${job.total}（逐镜外部调用）`;
  }
}
