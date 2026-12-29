import type { ImageAsset, Project, VoiceAsset } from '@vmaker/shared';
import { rpc } from './rpc';
import { usageContext } from './usage';
import { imageParams } from './cinemaPrompt';
import { attachImage, attachVoice } from './generation';
import { errText, isAbort } from './MediaDialog.helpers';

export type ImageItem = {
  id: string;
  no: number;
  prompt: string;
  reference?: string;
  characterReferences?: string[];
  sceneReference?: string;
};
export type VoiceItem = { id: string; no: number; text: string; voice: string; speed: number };
export type BulkHooks = {
  commit(next: Project): void;
  canCommit(signal: AbortSignal, pid: string): boolean;
  patch(done: number, total: number): void;
  fail(message: string): void;
  done(message: string): void;
};

export async function runBulkImages(
  base: Project,
  items: ImageItem[],
  signal: AbortSignal,
  pid: string,
  hooks: BulkHooks,
): Promise<void> {
  let working = base;
  let done = 0;
  for (const item of items) {
    if (signal.aborted || !hooks.canCommit(signal, pid)) break;
    let asset: ImageAsset;
    try {
      asset = await rpc<ImageAsset>('media.image.generate', {
        ...imageParams(item.prompt, item.reference, item.sceneReference, item.characterReferences), ...usageContext(pid, item.no - 1),
      }, { signal });
    } catch (err) {
      if (isAbort(err)) break;
      hooks.fail(`第 ${item.no} 镜生图失败：${errText(err)}；已完成 ${done}/${items.length} 个，成功结果已保留。`);
      return;
    }
    if (signal.aborted || !hooks.canCommit(signal, pid)) break;
    if (!working.shots.some((s) => s.id === item.id)) continue;
    const next = attachImage(working, item.id, asset);
    if (next !== working) { hooks.commit(next); working = next; }
    done += 1;
    hooks.patch(done, items.length);
  }
  if (signal.aborted) hooks.done(`已停止整片生图：已完成 ${done} 个已保留。`);
  else hooks.done(`整片生图完成：${done}/${items.length} 个已追加候选并选中，需逐镜点「用于本镜」。`);
}

export async function runBulkVoices(
  base: Project,
  items: VoiceItem[],
  signal: AbortSignal,
  pid: string,
  hooks: BulkHooks,
): Promise<void> {
  let working = base;
  let done = 0;
  for (const item of items) {
    if (signal.aborted || !hooks.canCommit(signal, pid)) break;
    let asset: VoiceAsset;
    try {
      asset = await rpc<VoiceAsset>('media.voice.generate', {
        text: item.text, voice: item.voice, speed: item.speed, ...usageContext(pid, item.no - 1),
      }, { signal });
    } catch (err) {
      if (isAbort(err)) break;
      hooks.fail(`第 ${item.no} 镜配音失败：${errText(err)}；已完成 ${done}/${items.length} 个，成功结果已保留。`);
      return;
    }
    if (signal.aborted || !hooks.canCommit(signal, pid)) break;
    if (!working.shots.some((s) => s.id === item.id)) continue;
    const next = attachVoice(working, item.id, asset);
    if (next !== working) { hooks.commit(next); working = next; }
    done += 1;
    hooks.patch(done, items.length);
  }
  if (signal.aborted) hooks.done(`已停止整片配音：已完成 ${done} 个已保留。`);
  else hooks.done(`整片配音完成：${done}/${items.length} 个镜头已更新。`);
}
