import {
  AnimationAssetSchema, DirectorCinemaSchema, ImageAssetSchema, ProjectSchema, makeShot, type Project, type Shot,
} from '@vmaker/shared';
import { buildTemplateChoices, nextTemplateStyle } from './editor';
import { animationParams, attachVisual, defaultPrompt, sceneForm, shotForm, videoPrompt, type Visual } from './generation';
import { clipName } from './projectUtils';
import { rpc } from './rpc';
import { usageContext } from './usage';
import { characterReferenceIds, imageParams } from './cinemaPrompt';
import { prepareVideoFirstFrame } from './videoConsistency';

/** 导演分镜已经分好段，保留句内标点和每段独立的画面说明。 */
export function directedProject(raw: unknown, id: string = crypto.randomUUID()): Project {
  if (!raw || typeof raw !== 'object' || !('shots' in raw) || !Array.isArray(raw.shots)
    || !('title' in raw) || typeof raw.title !== 'string' || !raw.title.trim()
    || !raw.shots.length || raw.shots.length > 300) throw new Error('返回的剧本分镜格式无效');
  const shots = raw.shots.map((item, index) => {
    if (typeof item?.narration !== 'string' || typeof item?.direction !== 'string' || !item.direction.trim()) {
      throw new Error(`第 ${index + 1} 镜缺少旁白或画面说明`);
    }
    if (item.cinema?.reference !== undefined) throw new Error('请在文稿中手动选择本片参考图');
    return {
      ...makeShot(item.narration, index), form: 'animation', direction: item.direction.trim(),
      ...(item.cinema !== undefined && { cinema: DirectorCinemaSchema.parse(item.cinema) }),
    };
  });
  return ProjectSchema.parse({
    id, revision: 0, name: clipName(raw.title), shots,
  });
}

export function templateShot(shot: Shot, addVersion: boolean): Shot {
  const draft = { title: shot.draft.title.trim(), caption: shot.draft.caption.trim() };
  const style = addVersion && shot.choices.length < 3 ? nextTemplateStyle(shot) : null;
  if (style) {
    const choices = [...shot.choices, { ...draft, style, accent: '' }];
    return { ...shot, choices, selected: choices.length - 1 };
  }
  const choices = buildTemplateChoices(shot, draft, (style) => ({ ...draft, style, accent: '' }));
  return { ...shot, choices, selected: 0 };
}

export function checkDraft(shot: Shot, no: number, importing = false) {
  if (!shot.draft.title.trim() || !shot.draft.caption.trim()) throw new Error(`请补全第 ${no} 镜的标题和旁白`);
  if (!importing && shotForm(shot) === 'template' && shot.choices.every((choice) => sceneForm(choice) !== 'template') && shot.choices.length === 3) {
    throw new Error(`第 ${no} 镜已有三个素材候选，请先在画布移除一个未上片候选`);
  }
}

export async function importVisual(file: File, signal: AbortSignal, kind?: 'texture'): Promise<Visual> {
  if (!file.size || file.size > 64 * 1024 * 1024) throw new Error('请选择非空文件，大小不能超过 64 MiB');
  const response = await fetch('/media/import', {
    method: 'POST', mode: 'same-origin', headers: { 'Content-Type': 'application/octet-stream', ...(kind && { 'X-Vmaker-Kind': kind }) },
    referrerPolicy: 'same-origin', body: file, signal,
  });
  const data = await response.json().catch(() => {
    throw new Error('导入服务返回异常，请检查本机服务是否可用');
  });
  if (!response.ok) throw new Error(data?.error || '添加素材失败，请检查文件格式和大小');
  if (data?.image && !data.animation) return { image: ImageAssetSchema.parse(data.image) };
  if (data?.animation && !data.image) return { animation: AnimationAssetSchema.parse(data.animation) };
  throw new Error('无法识别导入的素材');
}

export type GenerateCandidateOptions = {
  call?: typeof rpc;
  onStep?: (label: string) => void;
  onIntermediate?: (next: Project) => void;
  syncLibrary?: boolean;
};

export async function generateCandidate(
  project: Project,
  index: number,
  signal: AbortSignal,
  file?: File,
  options: GenerateCandidateOptions = {},
): Promise<Project> {
  const shot = project.shots[index];
  if (file) return attachVisual(project, shot.id, await importVisual(file, signal));
  const call = options.call ?? rpc;
  switch (shotForm(shot)) {
    case 'animation': {
      options.onStep?.(`第 ${index + 1} 镜：生成 3D 动画`);
      const raw = await call('media.animation.generate', {
        ...animationParams(shot, shot.draft, project.shots[index - 1]), ...usageContext(project.id, index, shot.id),
      }, { signal });
      return attachVisual(project, shot.id, { animation: AnimationAssetSchema.parse(raw) });
    }
    case 'video': {
      const prepared = await prepareVideoFirstFrame(project, index, signal, {
        call,
        onStep: options.onStep,
        onProject: (next) => { options.onIntermediate?.(next); },
        syncLibrary: options.syncLibrary ?? (call === rpc),
      });
      if (signal.aborted) return prepared.project;
      const readyShot = prepared.project.shots[index];
      options.onStep?.(`第 ${index + 1} 镜：${prepared.firstFrame ? '基于首帧图调用视频模型生成视频' : '调用视频模型生成视频'}`);
      const prompt = videoPrompt(readyShot, prepared.project.shots[index - 1], false);
      const raw = await call('media.video.generate', {
        prompt,
        frames: readyShot.frames,
        ...(prepared.firstFrame ? { firstFrame: prepared.firstFrame } : {}),
        ...usageContext(prepared.project.id, index),
      }, { signal });
      return attachVisual(prepared.project, readyShot.id, { animation: AnimationAssetSchema.parse(raw) });
    }
    case 'image': {
      options.onStep?.(`第 ${index + 1} 镜：生成图片`);
      const charRefs = characterReferenceIds(shot.cinema);
      const params = imageParams(
        defaultPrompt(shot, project.shots[index - 1]),
        charRefs[0] ?? shot.cinema?.reference,
        shot.cinema?.sceneReference,
        charRefs,
      );
      const raw = await call('media.image.generate', { ...params, ...usageContext(project.id, index) }, { signal });
      return attachVisual(project, shot.id, { image: ImageAssetSchema.parse(raw) });
    }
    case 'template': {
      const shots = project.shots.slice();
      shots[index] = templateShot(shot, false);
      return { ...project, shots };
    }
  }
}
