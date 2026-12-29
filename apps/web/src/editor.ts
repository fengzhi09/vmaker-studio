import { resizeModels } from './modelClips';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FPS, locate, makeDemo, resizeMotion, totalFrames,
  type Project, type Scene, type Shot, type ShotText, type SoundClip, type Style, type TextStyle, type VoiceAsset,
} from '@vmaker/shared';

import { sameScene, sameSettings, sceneForm } from './generation';
export { sameImage } from './generation';

export type View = 'library' | 'script' | 'board' | 'cut' | 'usage';

export type Editor = {
  project: Project;
  view: View;
  frame: number;
  playing: boolean;
  dirty: boolean;
  notice: string;
  canUndo: boolean;
  canRedo: boolean;
  selectedSound: string | null;
  selectSound(id: string | null): void;
  setSounds(sounds: SoundClip[]): void;
  setView(view: View): void;
  setFrame(n: number, source?: 'playback'): void;
  setPlaying(value: boolean): void;
  toast(message: string): void;
  undo(): void;
  redo(): void;
  replace(project: Project, view: View): void;
  commit(project: Project): void;
  markSaved(saved: Project): void;
  applySavedName(name: string, revision: number): void;
  placeEdit(id: string, patch: Partial<Scene>, frames?: number): void;
};

export type EditorState = {
  project: Project;
  view: View;
  frame: number;
  playing: boolean;
  dirty: boolean;
  notice: string;
  selectedSound: string | null;
  past: Project[];
  future: Project[];
  saved: Project;
};

export type EditorAction =
  | { type: 'setView'; view: View }
  | { type: 'setFrame'; frame: number; source?: 'playback' }
  | { type: 'setPlaying'; value: boolean }
  | { type: 'toast'; message: string }
  | { type: 'clearNotice' }
  | { type: 'selectSound'; id: string | null }
  | { type: 'setSounds'; sounds: SoundClip[] }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'replace'; project: Project; view: View }
  | { type: 'commit'; project: Project }
  | { type: 'markSaved'; saved: Project }
  | { type: 'applySavedName'; name: string; revision: number }
  | { type: 'placeEdit'; id: string; patch: Partial<Scene>; frames?: number };

const MIN_SHOT_FRAMES = FPS;
const MAX_SHOT_FRAMES = 60 * FPS;
const DEMO_START_FRAME = Math.round(5.4 * FPS);

function clampFrame(shots: Shot[], frame: number): number {
  const total = totalFrames(shots);
  if (total <= 0) return 0;
  const n = Number.isFinite(frame) ? Math.floor(frame) : 0;
  return Math.min(total - 1, Math.max(0, n));
}

function remapFrame(prevShots: Shot[], frame: number, nextShots: Shot[]): number {
  if (prevShots.length === 0 || nextShots.length === 0) return clampFrame(nextShots, frame);
  const loc = locate(prevShots, frame);
  const shotId = prevShots[loc.index].id;
  let cursor = 0;
  for (const shot of nextShots) {
    if (shot.id === shotId) {
      const local = Math.min(loc.local, shot.frames - 1);
      return clampFrame(nextShots, cursor + local);
    }
    cursor += shot.frames;
  }
  return clampFrame(nextShots, frame);
}

export function sameVoice(a: VoiceAsset | undefined, b: VoiceAsset | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.id === b.id && a.text === b.text && a.voice === b.voice && a.speed === b.speed && a.frames === b.frames && a.model === b.model;
}

function sameStyle(a?: TextStyle, b?: TextStyle): boolean {
  return sameSettings(a ?? {}, b ?? {});
}

function compactStyle(style?: TextStyle): TextStyle | undefined {
  if (!style) return undefined;
  const entries = Object.entries(style).filter(([, value]) => value !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function sameText(a?: ShotText, b?: ShotText): boolean {
  if (a === b) return true;
  if (!sameStyle(a?.title, b?.title) || !sameStyle(a?.caption, b?.caption)) return false;
  const left = a?.layers ?? [];
  const right = b?.layers ?? [];
  return left.length === right.length && left.every((layer, i) => {
    const other = right[i];
    return layer.id === other.id && layer.text === other.text && layer.x === other.x &&
      layer.y === other.y && sameStyle(layer.style, other.style);
  });
}

/** 替换本镜文字设置。恢复默认后沿用旧工程的无覆盖格式。 */
export function withShotText(project: Project, id: string, text: ShotText): Project {
  const shot = project.shots.find((item) => item.id === id);
  if (!shot || sameText(shot.text, text)) return project;
  const next = { ...shot };
  const settings: ShotText = {};
  const title = compactStyle(text.title);
  const caption = compactStyle(text.caption);
  if (title) settings.title = title;
  if (caption) settings.caption = caption;
  if (text.layers?.length) {
    settings.layers = text.layers.map(({ style, ...layer }) => {
      const override = compactStyle(style);
      return override ? { ...layer, style: override } : layer;
    });
  }
  if (settings.title || settings.caption || settings.layers) next.text = settings;
  else delete next.text;
  return { ...project, shots: project.shots.map((item) => item === shot ? next : item) };
}

function sameShot(a: Shot, b: Shot): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.frames === b.frames &&
    a.art === b.art &&
    a.form === b.form &&
    a.direction === b.direction &&
    sameSettings(a.motion, b.motion) &&
    sameSettings(a.models3d ?? [], b.models3d ?? []) &&
    sameSettings(a.cinema, b.cinema) &&
    a.draft.title === b.draft.title &&
    a.draft.caption === b.draft.caption &&
    a.selected === b.selected &&
    sameScene(a.placed, b.placed) &&
    sameVoice(a.voice, b.voice) &&
    sameText(a.text, b.text) &&
    a.choices.length === b.choices.length &&
    a.choices.every((choice, i) => sameScene(choice, b.choices[i]))
  );
}

export function sameProjectContent(a: Project, b: Project): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    sameSettings(a.sounds ?? [], b.sounds ?? []) &&
    a.shots.length === b.shots.length &&
    a.shots.every((shot, i) => sameShot(shot, b.shots[i]))
  );
}

function withRevision(project: Project, revision: number): Project {
  return project.revision === revision ? project : { ...project, revision };
}

function normalizeFrames(frames: number): number {
  if (!Number.isFinite(frames)) throw new Error('镜头时长必须是有效数字');
  return Math.min(MAX_SHOT_FRAMES, Math.max(MIN_SHOT_FRAMES, Math.round(frames)));
}

function mergeScene(base: Scene, patch: Partial<Scene>): Scene {
  const next: Scene = {
    title: patch.title ?? base.title,
    caption: patch.caption ?? base.caption,
    style: patch.style ?? base.style,
    accent: patch.accent ?? base.accent,
  };
  const image = 'image' in patch ? patch.image : base.image;
  const animation = 'animation' in patch ? patch.animation : base.animation;
  if (animation && !patch.image) next.animation = animation;
  else if (image) next.image = image;
  return next;
}

export const TEMPLATE_STYLES: Style[] = ['mint', 'paper', 'night'];

export type DraftText = { title: string; caption: string };

/** 生成本地模板候选时保留已有图片和视频候选，总数不超过 3 个，并尽量保留无图版。 */
export function buildTemplateChoices(
  shot: Shot,
  draft: DraftText,
  makeScene: (style: Style) => Scene,
): Scene[] {
  const media = shot.choices
    .filter((choice) => sceneForm(choice) !== 'template')
    .map((choice) => ({ ...choice, title: draft.title, caption: draft.caption }));
  const room = Math.max(0, 3 - media.length);
  const count = Math.min(2, room);
  const originalStyle = shot.placed.style;
  const otherStyle = TEMPLATE_STYLES.find((style) => style !== originalStyle) ?? originalStyle;
  const styles: Style[] = count === 0 ? [] : count === 1 ? [originalStyle] : [originalStyle, otherStyle];
  const templates = styles.map((style) => makeScene(style));
  return [...templates, ...media];
}

/** 下一个可补充的无图模板样式；图片和视频即使同风格也不占用模板样式。 */
export function nextTemplateStyle(shot: Shot): Style | null {
  const used = shot.choices.filter((choice) => sceneForm(choice) === 'template').map((choice) => choice.style);
  return TEMPLATE_STYLES.find((style) => !used.includes(style)) ?? null;
}

export function placeEditProject(
  project: Project,
  id: string,
  patch: Partial<Scene>,
  frames?: number,
): Project {
  const index = project.shots.findIndex((shot) => shot.id === id);
  if (index < 0) return project;
  const shot = project.shots[index];
  const oldPlaced = shot.placed;
  const placed = mergeScene(oldPlaced, patch);
  const nextFrames = frames === undefined ? shot.frames : normalizeFrames(frames);
  const choices = shot.choices.map((choice) => ({
    ...choice,
    title: patch.title !== undefined && choice.title === oldPlaced.title ? patch.title : choice.title,
    caption:
      patch.caption !== undefined && choice.caption === oldPlaced.caption ? patch.caption : choice.caption,
    style: patch.style !== undefined && choice.style === oldPlaced.style ? patch.style : choice.style,
    accent:
      patch.accent !== undefined && choice.accent === oldPlaced.accent ? patch.accent : choice.accent,
  }));
  const draft = {
    title: patch.title !== undefined && shot.draft.title === oldPlaced.title ? patch.title : shot.draft.title,
    caption:
      patch.caption !== undefined && shot.draft.caption === oldPlaced.caption
        ? patch.caption
        : shot.draft.caption,
  };
  const nextShot: Shot = { ...shot, frames: nextFrames, placed, choices, draft };
  if (shot.motion && nextFrames !== shot.frames) nextShot.motion = resizeMotion(shot.motion, shot.frames, nextFrames);
  if (shot.models3d && nextFrames !== shot.frames) nextShot.models3d = resizeModels(shot.models3d, shot.frames, nextFrames);
  if (sameShot(shot, nextShot)) return project;
  const shots = project.shots.slice();
  shots[index] = nextShot;
  return { ...project, shots };
}

export function createInitialState(): EditorState {
  const project = makeDemo();
  return {
    project,
    selectedSound: null,
    view: 'cut',
    frame: clampFrame(project.shots, DEMO_START_FRAME),
    playing: false,
    dirty: false,
    notice: '',
    past: [],
    future: [],
    saved: project,
  };
}

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'selectSound':
      return { ...state, selectedSound: action.id };
    case 'setSounds': {
      if (sameSettings(state.project.sounds ?? [], action.sounds)) return state;
      const project = { ...state.project };
      if (action.sounds.length) project.sounds = action.sounds;
      else delete project.sounds;
      return editorReducer(state, { type: 'commit', project });
    }
    case 'setView': {
      if (action.view === state.view) return state;
      return { ...state, view: action.view, playing: false, selectedSound: null };
    }
    case 'setFrame': {
      // 手动定位立即暂停。异步绘制落后于播放时钟时，不靠比较帧号推测用户操作。
      const playing = action.source === 'playback';
      if (playing && !state.playing) return state;
      const frame = clampFrame(state.project.shots, action.frame);
      return frame === state.frame && playing === state.playing ? state : { ...state, frame, playing };
    }
    case 'setPlaying': {
      if (state.playing === action.value) return state;
      return { ...state, playing: action.value };
    }
    case 'toast': {
      if (state.notice === action.message) return state;
      return { ...state, notice: action.message };
    }
    case 'clearNotice':
      return state.notice ? { ...state, notice: '' } : state;
    case 'undo': {
      if (state.past.length === 0) return state;
      const prev = state.past[state.past.length - 1];
      const revision = Math.max(state.project.revision, prev.revision, state.saved.revision);
      const restored = withRevision(prev, revision);
      const current = withRevision(state.project, revision);
      return {
        ...state,
        project: restored,
        saved: withRevision(state.saved, revision),
        past: state.past.slice(0, -1),
        future: [current, ...state.future],
        dirty: !sameProjectContent(restored, state.saved),
        frame: remapFrame(state.project.shots, state.frame, restored.shots),
      };
    }
    case 'redo': {
      if (state.future.length === 0) return state;
      const next = state.future[0];
      const revision = Math.max(state.project.revision, next.revision, state.saved.revision);
      const restored = withRevision(next, revision);
      const current = withRevision(state.project, revision);
      return {
        ...state,
        project: restored,
        saved: withRevision(state.saved, revision),
        past: [...state.past, current],
        future: state.future.slice(1),
        dirty: !sameProjectContent(restored, state.saved),
        frame: remapFrame(state.project.shots, state.frame, restored.shots),
      };
    }
    case 'replace': {
      return {
        ...state,
        project: action.project,
        saved: action.project,
        selectedSound: null,
        past: [],
        future: [],
        dirty: false,
        view: action.view,
        frame: 0,
        playing: false,
        notice: '',
      };
    }
    case 'commit': {
      if (action.project === state.project) return state;
      const revision = Math.max(state.project.revision, action.project.revision, state.saved.revision);
      const nextProject = withRevision(action.project, revision);
      return {
        ...state,
        project: nextProject,
        saved: withRevision(state.saved, revision),
        past: [...state.past, withRevision(state.project, revision)],
        future: [],
        dirty: !sameProjectContent(nextProject, state.saved),
        frame: remapFrame(state.project.shots, state.frame, nextProject.shots),
      };
    }
    case 'markSaved': {
      const saved = action.saved;
      if (saved.id !== state.project.id || saved.revision < state.project.revision) return state;
      const revision = Math.max(state.project.revision, saved.revision, state.saved.revision);
      const normalized = withRevision(saved, revision);
      if (sameProjectContent(state.project, normalized)) {
        return {
          ...state,
          project: normalized,
          saved: normalized,
          past: [],
          future: [],
          dirty: false,
          frame: remapFrame(state.project.shots, state.frame, normalized.shots),
        };
      }
      return {
        ...state,
        project: withRevision(state.project, revision),
        saved: normalized,
        past: state.past.map((p) => withRevision(p, revision)),
        future: state.future.map((p) => withRevision(p, revision)),
        dirty: true,
      };
    }
    case 'applySavedName': {
      if (action.revision < state.saved.revision) return state;
      const revision = Math.max(state.project.revision, action.revision, state.saved.revision);
      const rename = (project: Project): Project => {
        const next = withRevision(project, revision);
        return next.name === action.name ? next : { ...next, name: action.name };
      };
      const project = rename(state.project);
      const saved = rename(state.saved);
      return {
        ...state,
        project,
        saved,
        past: state.past.map(rename),
        future: state.future.map(rename),
        dirty: !sameProjectContent(project, saved),
      };
    }
    case 'placeEdit': {
      const updated = placeEditProject(state.project, action.id, action.patch, action.frames);
      if (updated === state.project) return state;
      const revision = Math.max(state.project.revision, updated.revision, state.saved.revision);
      const nextProject = withRevision(updated, revision);
      return {
        ...state,
        project: nextProject,
        saved: withRevision(state.saved, revision),
        past: [...state.past, withRevision(state.project, revision)],
        future: [],
        dirty: true,
        frame: remapFrame(state.project.shots, state.frame, nextProject.shots),
      };
    }
  }
}

export function useEditor(): Editor {
  const [state, setState] = useState<EditorState>(createInitialState);
  const dispatch = useCallback((action: EditorAction) => {
    setState((prev) => editorReducer(prev, action));
  }, []);
  const noticeToken = useRef(0);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    };
  }, []);

  const selectSound = useCallback((id: string | null) => dispatch({ type: 'selectSound', id }), [dispatch]);
  const setSounds = useCallback((sounds: SoundClip[]) => dispatch({ type: 'setSounds', sounds }), [dispatch]);
  const setView = useCallback((view: View) => {
    dispatch({ type: 'setView', view });
  }, [dispatch]);
  const setFrame = useCallback((n: number, source?: 'playback') => {
    dispatch({ type: 'setFrame', frame: n, source });
  }, [dispatch]);
  const setPlaying = useCallback((value: boolean) => {
    dispatch({ type: 'setPlaying', value });
  }, [dispatch]);
  const clearNotice = useCallback(() => {
    dispatch({ type: 'clearNotice' });
  }, [dispatch]);
  const toast = useCallback((message: string) => {
    noticeToken.current += 1;
    if (noticeTimer.current) {
      clearTimeout(noticeTimer.current);
      noticeTimer.current = null;
    }
    dispatch({ type: 'toast', message });
    if (message) {
      const token = noticeToken.current;
      noticeTimer.current = setTimeout(() => {
        noticeTimer.current = null;
        if (noticeToken.current === token) clearNotice();
      }, 2600);
    }
  }, [clearNotice, dispatch]);
  const undo = useCallback(() => {
    dispatch({ type: 'undo' });
  }, [dispatch]);
  const redo = useCallback(() => {
    dispatch({ type: 'redo' });
  }, [dispatch]);
  const replace = useCallback((project: Project, view: View) => {
    dispatch({ type: 'replace', project, view });
  }, [dispatch]);
  const commit = useCallback((project: Project) => {
    dispatch({ type: 'commit', project });
  }, [dispatch]);
  const markSaved = useCallback((saved: Project) => {
    dispatch({ type: 'markSaved', saved });
  }, [dispatch]);
  const applySavedName = useCallback((name: string, revision: number) => {
    dispatch({ type: 'applySavedName', name, revision });
  }, [dispatch]);
  const placeEdit = useCallback((id: string, patch: Partial<Scene>, frames?: number) => {
    dispatch({ type: 'placeEdit', id, patch, frames });
  }, [dispatch]);

  return useMemo<Editor>(
    () => ({
      project: state.project,
      view: state.view,
      frame: state.frame,
      playing: state.playing,
      dirty: state.dirty,
      notice: state.notice,
      selectedSound: state.selectedSound,
      selectSound,
      setSounds,
      canUndo: state.past.length > 0,
      canRedo: state.future.length > 0,
      setView,
      setFrame,
      setPlaying,
      toast,
      undo,
      redo,
      replace,
      commit,
      markSaved,
      applySavedName,
      placeEdit,
    }),
    [state, selectSound, setSounds, setView, setFrame, setPlaying, toast, undo, redo, replace, commit, markSaved, applySavedName, placeEdit],
  );
}
