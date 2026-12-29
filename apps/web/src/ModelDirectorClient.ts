import type { z } from 'zod';
import { locate, type Project } from '@vmaker/shared';
import {
  DIRECTOR_DEFAULT_SHOT, DIRECTOR_FPS, DIRECTOR_MAX_SECONDS, DirectorClipRequestSchema, DirectorClipSchema,
  DirectorSuggestRequestSchema, DirectorSuggestSchema, DirectorStillRequestSchema, DirectorStillSchema, directorLabels,
  type DirectorFacts, type DirectorShot,
} from '@vmaker/shared/director';
import { attachVisual, sameSettings, type Visual } from './generation';

export type DirectorStill = z.infer<typeof DirectorStillSchema>;
export type DirectorClip = z.infer<typeof DirectorClipSchema>;
export type DirectorIdea = z.infer<typeof DirectorSuggestSchema>;
export type DirectorStillRequest = z.infer<typeof DirectorStillRequestSchema>;
export type DirectorClipRequest = z.infer<typeof DirectorClipRequestSchema>;
export type DirectorSuggestRequest = z.infer<typeof DirectorSuggestRequestSchema>;
/** 本次会话里一个模型在导演台的进展，列表卡片据此显示状态。 */
export type DirectorRecord = { facts?: DirectorFacts; stills: number; clips: number; added: number };

type Parser<T> = { safeParse(raw: unknown): { success: true; data: T } | { success: false } };

function build<T>(schema: Parser<T>, input: unknown, message: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error(message);
  return parsed.data;
}

/** 镜头参数只经共享 schema 放行，浏览器从不传路径或代码。 */
export function directorStillRequest(src: string, shot: DirectorShot, at: number) {
  return build<DirectorStillRequest>(DirectorStillRequestSchema, { src, shot, at }, '镜头参数无效，请检查时长、角度和动作');
}

export function directorClipRequest(src: string, shot: DirectorShot) {
  return build<DirectorClipRequest>(DirectorClipRequestSchema, { src, shot }, '镜头参数无效，请检查时长、角度和动作');
}

/** 协议不接受控制字符，多行描述按一行送出。描述不合格时返回 null，由界面标出输入框。 */
export function directorSuggestRequest(projectId: string, prompt: string, animations: string[]): DirectorSuggestRequest | null {
  const text = prompt.split(/\r?\n/).map(part => part.trim()).filter(Boolean).join(' ');
  const parsed = DirectorSuggestRequestSchema.safeParse({ projectId, prompt: text, animations });
  return parsed.success ? parsed.data : null;
}

function serverError(raw: unknown): string {
  const error = raw && typeof raw === 'object' ? (raw as { error?: unknown }).error : undefined;
  return typeof error === 'string' && error.trim() ? error : '';
}

/** 导演接口的唯一出口：成功返回协议 JSON，失败抛出服务端的 {error}。 */
export async function directorPost<T>(
  kind: 'still' | 'clip' | 'suggest', body: unknown, schema: Parser<T>, signal: AbortSignal,
): Promise<T> {
  const reply = await fetch('/models/director/' + kind, {
    method: 'POST', mode: 'same-origin', referrerPolicy: 'same-origin',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  const raw: unknown = await reply.json().catch(() => undefined);
  if (!reply.ok) throw new Error(serverError(raw) || '导演服务请求失败（HTTP ' + reply.status + '），请检查本机服务');
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error('导演服务返回的数据格式无效，请确认服务与网页版本一致');
  return parsed.data;
}

/** 同一时间只认一个在途请求。取消、关闭或重新发起后，旧请求晚到的响应一律作废。 */
export class DirectorQueue {
  private current?: AbortController;

  start(): AbortSignal {
    this.current?.abort();
    this.current = new AbortController();
    return this.current.signal;
  }

  live(signal: AbortSignal): boolean {
    return this.current?.signal === signal && !signal.aborted;
  }

  finish(signal: AbortSignal) {
    if (this.current?.signal === signal) this.current = undefined;
  }

  cancel() {
    this.current?.abort();
    this.current = undefined;
  }
}

/** 片段默认与目标镜头等长，落在 0.5 秒的格子上；超出导演上限时取上限。 */
export function directorFitSeconds(frames: number): number {
  if (!Number.isFinite(frames) || frames <= 0) return DIRECTOR_DEFAULT_SHOT.seconds;
  return Math.min(DIRECTOR_MAX_SECONDS, Math.max(1, Math.round(frames / DIRECTOR_FPS * 2) / 2));
}

/** 动作只能来自渲染报告的清单；清单未知或没有这个动作时退回静止。 */
export function directorKeepAction(shot: DirectorShot, facts?: DirectorFacts): DirectorShot {
  const listed = facts?.animations.some(item => item.name === shot.action);
  return shot.action === undefined || listed ? shot : { ...shot, action: undefined };
}

/** 预览只对它渲染时的参数有效；表单或取帧位置一改就过期，避免把旧图当成新参数的结果。 */
export function directorStale(
  result: { shot: DirectorShot; at?: number } | undefined, shot: DirectorShot, at?: number,
): boolean {
  return !!result && !(sameSettings(result.shot, shot) && (at === undefined || result.at === at));
}

/** 非选择器打开时，当前镜头就是播放头所在的镜头。 */
export function directorTargetIndex(project: Project, frame: number, picked?: number): number {
  return picked ?? locate(project.shots, frame).index;
}

/** 复用工作台的候选逻辑：只追加候选，每镜最多三版，同一素材不重复，不改上片画面。 */
export function directorCandidate(project: Project, shotId: string, visual: Visual): Project {
  if (!project.shots.some(item => item.id === shotId)) throw new Error('目标镜头已改变，请关闭后重新打开三维导演');
  return attachVisual(project, shotId, visual, 'candidate');
}

export function directorFactsText(facts: DirectorFacts): string {
  return ['网格 ' + facts.meshes, '骨骼 ' + facts.skeletons,
    facts.animations.length ? '动作 ' + facts.animations.length : '没有动画，只能静止取景'].join(' · ');
}

export function directorCardStatus(record?: DirectorRecord): string {
  if (!record) return '就绪';
  const parts = [
    record.facts && (record.facts.animations.length ? record.facts.animations.length + ' 个动作' : '无动画'),
    record.stills && '出图 ' + record.stills,
    record.clips && '出片 ' + record.clips,
    record.added && '入候选 ' + record.added,
  ].filter((text): text is string => !!text);
  return parts.join(' · ') || '就绪';
}

const unsafe = /[\\/:*?"<>|]/g;
const safeName = (name: string) => (name.trim() || '三维导演').replace(unsafe, '_');
export function directorFileName(name: string, shot: DirectorShot, ext: 'jpg' | 'mp4'): string {
  return safeName(name) + '-' + directorLabels.move[shot.move] + '.' + ext;
}
export function directorModelFile(name: string): string {
  return safeName(name) + '.glb';
}
