import type { AnimationAsset, ImageAsset, Project, Scene, Shot, ShotForm, VoiceAsset } from '@vmaker/shared';
import { allCharacters, cameraOf, cinemaPrompt } from './cinemaPrompt';

export const MAX_CHOICES = 3;

export type Visual = { image: ImageAsset; animation?: never } | { animation: AnimationAsset; image?: never };

export const FORM_LABELS: Record<ShotForm, string> = {
  animation: '3D 动画',
  video: 'H3 视频直出',
  image: '图片镜头',
  template: '本地模板',
};

export function sceneForm(scene: Scene): ShotForm {
  if (scene.animation) {
    return (scene.animation.model === 'MiniMax-Hailuo-2.3' || scene.animation.model === 'MiniMax-H3-Video') ? 'video' : 'animation';
  }
  return scene.image ? 'image' : 'template';
}

export function sceneLabel(scene: Scene): string {
  if (scene.animation?.live) return 'Godot 实时';
  if (scene.animation?.model === 'MiniMax-Hailuo-2.3' || scene.animation?.model === 'MiniMax-H3-Video') return 'H3 视频';
  if (scene.animation?.model === 'local') return '本地视频';
  if (scene.image?.model === 'local') return '本地图片';
  return FORM_LABELS[sceneForm(scene)];
}

export function shotForm(shot: Shot): ShotForm {
  return shot.form ?? sceneForm(shot.choices[shot.selected] ?? shot.placed);
}

export function missingVisual(shot: Shot) {
  if (sceneForm(shot.placed) !== 'template' || shot.form === 'template') return null;
  // 画布上待选的素材交给用户上片，避免重复付费或改变待上片的选择。
  if (shot.choices.some((choice) => sceneForm(choice) !== 'template')) return null;
  return shot.form ?? 'image';
}

export function sameImage(a: ImageAsset | undefined, b: ImageAsset | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.id === b.id && a.prompt === b.prompt && a.model === b.model;
}

export function sameSettings(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameSettings(item, b[i]));
  }
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(k => sameSettings(left[k], right[k]));
}

export function sameScene(a: Scene, b: Scene): boolean {
  return a.title === b.title && a.caption === b.caption && a.style === b.style && a.accent === b.accent
    && sameImage(a.image, b.image) && sameImage(a.animation, b.animation) && a.animation?.frames === b.animation?.frames
    && sameSettings(a.animation?.live, b.animation?.live);
}

export function hasPendingChoice(shot: Shot): boolean {
  return !sameScene(shot.choices[shot.selected], shot.placed);
}

/** 批量制作先检查选用造型所需的引擎，避免在后续镜头才发现引擎不兼容。 */
export function animationLook(shots: Shot[]) {
  for (const shot of shots) {
    const { characterAsset, characterAssets, sceneAsset } = shot.cinema ?? {};
    if (characterAsset || characterAssets?.length || sceneAsset) {
      return {
        look: {
          ...(characterAsset && { characterAsset }),
          ...(characterAssets?.length && { characterAssets }),
          ...(sceneAsset && { sceneAsset }),
        },
      };
    }
  }
  return {};
}

export function animationParams(shot: Shot, text: Shot['draft'], previous?: Shot) {
  const title = text.title.trim();
  const caption = text.caption.trim();
  const detail = cinemaPrompt(shot, previous, false);
  const camera = cameraOf(shot.cinema ?? {});
  const cast = allCharacters(shot.cinema);
  const identities = cast.length > 1
    ? `演员身份与造型：${cast.map((item) => `${item.name}（${item.assetRole === 'prop' ? '道具' : '人物'}：${item.description}${'heightM' in item && item.heightM ? `，高度 ${item.heightM} 米` : ''}）`).join('；')}`
    : '';
  const prompt = [detail, identities, shot.direction?.trim() || caption].filter(Boolean).join('\n');
  return {
    title, caption, frames: shot.frames, prompt,
    ...(Object.values(camera).some(Boolean) && { camera }),
    ...(shot.cinema?.screenVideoId ? { screenVideoId: shot.cinema.screenVideoId } : {}),
    ...(shot.cinema?.renderQuality ? { quality: shot.cinema.renderQuality } : {}),
    ...animationLook([shot]),
  };
}

function findShot(project: Project, id: string): Shot {
  const shot = project.shots.find((item) => item.id === id);
  if (!shot) throw new Error('未找到指定镜头（' + id + '），请刷新项目后重试');
  return shot;
}

function replaceShot(project: Project, id: string, next: Shot): Project {
  return {
    ...project,
    shots: project.shots.map((item) => (item.id === id ? next : item)),
  };
}

function nonEmpty(text: string, fallback: string): string {
  const trimmed = text.trim();
  return trimmed ? trimmed : fallback.trim();
}

function dedupeScenes(scenes: Scene[]): Scene[] {
  const out: Scene[] = [];
  for (const scene of scenes) {
    if (!out.some((kept) => sameScene(kept, scene))) out.push(scene);
  }
  return out;
}

/** 最多三个候选。保留新版和上片，再保留视频、模板，最后按从新到旧补足。 */
function appendScene(shot: Shot, scene: Scene, keepPlaced: boolean): Shot {
  const existing = keepPlaced ? [...shot.choices, shot.placed] : shot.choices;
  const choices = dedupeScenes(existing);
  const candidate = choices.find((item) => sameScene(item, scene)) ?? scene;
  if (!choices.includes(candidate)) choices.push(candidate);
  const pinned = new Set<Scene>([candidate]);
  const pin = (item?: Scene) => {
    if (item && pinned.size < MAX_CHOICES) pinned.add(item);
  };
  pin(choices.find((item) => sameScene(item, shot.placed)));
  const newestFirst = [...choices].reverse();
  pin(newestFirst.find((item) => item.animation && !pinned.has(item)));
  if (![...pinned].some((item) => sceneForm(item) === 'template')) {
    pin(choices.find((item) => sceneForm(item) === 'template'));
  }
  newestFirst.forEach(pin);
  const kept = choices.filter((item) => pinned.has(item));
  return { ...shot, choices: kept, selected: kept.indexOf(candidate) };
}

/** 手动制作只追加候选。自动补齐才沿用上片文案并直接上片。 */
export function attachVisual(project: Project, id: string, visual: Visual, target: 'candidate' | 'automatic' = 'candidate'): Project {
  const shot = findShot(project, id);
  const { style, accent, title, caption } = shot.placed;
  const automatic = target === 'automatic';
  const candidate: Scene = {
    title: automatic ? title : nonEmpty(shot.draft.title, title),
    caption: automatic ? caption : nonEmpty(shot.draft.caption, caption),
    style,
    accent,
    ...structuredClone(visual),
  };
  const next = appendScene(shot, candidate, automatic);
  if (automatic) next.placed = structuredClone(candidate);
  return replaceShot(project, id, next);
}

export function attachImage(project: Project, id: string, asset: ImageAsset): Project {
  return attachVisual(project, id, { image: asset });
}

/** 绑定配音；镜头时长只增不减，避免截断已有画面。 */
export function attachVoice(project: Project, id: string, voice: VoiceAsset): Project {
  const shot = findShot(project, id);
  return replaceShot(project, id, {
    ...shot,
    voice: { ...voice },
    frames: Math.max(shot.frames, voice.frames),
  });
}

/** 移除配音但保留镜头时长，不截断画面。 */
export function dropVoice(project: Project, id: string): Project {
  const shot = findShot(project, id);
  const next: Shot = { ...shot };
  delete next.voice;
  return replaceShot(project, id, next);
}

/** 把当前选中的候选真正送上片；draft 与候选列表保持不变。 */
export function placeSelected(project: Project, id: string): Project {
  const shot = findShot(project, id);
  if (!Number.isInteger(shot.selected) || !shot.choices[shot.selected]) {
    throw new Error('当前选中的候选无效，无法上片，请重新选择候选');
  }
  return replaceShot(project, id, {
    ...shot,
    placed: structuredClone(shot.choices[shot.selected]),
  });
}

/** 合并标题、旁白与画面说明，自动去除已被画面说明完整包含的重复片段。 */
function mergeShotTheme(title: string, caption: string, direction?: string): string {
  const dir = direction?.trim() ?? '';
  const parts: string[] = [];
  const pushIfNew = (seg: string) => {
    const s = seg.trim();
    if (!s) return;
    if (parts.some((p) => p.includes(s))) return;
    if (dir && s !== dir && dir.includes(s)) return;
    // 若标题形如「角色 · 场景」，且场景已在 dir 中出现，只避免重复长段
    const sep = s.indexOf(' · ');
    if (sep > 0 && dir && dir.includes(s.slice(sep + 3).trim())) return;
    parts.push(s);
  };
  pushIfNew(title);
  pushIfNew(caption);
  if (dir) parts.push(dir);
  return parts.join('，');
}

/** 生成适合宽屏视频背景的默认图片提示词。 */
export function defaultPrompt(shot: Shot, previous?: Shot): string {
  const title = shot.draft.title.trim() || shot.placed.title.trim();
  const caption = shot.draft.caption.trim() || shot.placed.caption.trim();
  const theme = mergeShotTheme(title, caption, shot.direction) || '简洁的抽象视觉场景';
  const detail = cinemaPrompt(shot, previous, true);
  if (detail) return [detail, theme, '16:9 单幅定格，上下区域保留环境细节，画面铺满，无黑边无文字水印。'].join('\n');
  return '为短视频生成宽屏 16:9 视频背景画面，主题：' + theme +
    '。主体居中，前中后景分明，主光方向明确，标题字幕后期叠加。上下区域保留环境细节，画面铺满，无黑边无文字水印或标志。';
}

/** 生成面向视频模型（H3 / Hailuo）的动态运镜提示词，不含「图1/单幅定格」等生图专用指令。 */
export function videoPrompt(shot: Shot, previous?: Shot, usePlaced = false): string {
  const text = usePlaced ? shot.placed : shot.draft;
  const title = text.title.trim() || shot.placed.title.trim();
  const caption = text.caption.trim() || shot.placed.caption.trim();
  const dir = shot.direction?.trim() ?? '';
  const theme = dir
    ? mergeShotTheme(title, caption, dir)
    : mergeShotTheme(title, caption);
  const detail = cinemaPrompt(shot, previous, false);
  const tail = '保持首帧人物五官、发型、服饰与场景光影一致，动作表情与镜头运动自然连贯，无文字水印。';
  const raw = [detail, theme || '连贯自然的影视动态镜头', tail].filter(Boolean).join('\n');
  const chars = Array.from(raw);
  return chars.length <= 1500 ? raw : chars.slice(0, 1500).join('');
}
