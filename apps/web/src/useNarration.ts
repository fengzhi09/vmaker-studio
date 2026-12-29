import { useCallback, useEffect, useRef, useState } from 'react';
import { FPS, locate, voiceState, type Shot } from '@vmaker/shared';
import type { Editor } from './editor';

const MEDIA_PREFIX = '/media/';
const DRIFT_SECONDS = 0.25;

type Entry = {
  el: HTMLAudioElement;
  pendingSeek: number | null;
  failed: boolean;
};

function clampTarget(duration: number, target: number): number {
  const value = Number.isFinite(target) ? Math.max(0, target) : 0;
  if (Number.isFinite(duration) && duration > 0) return Math.min(value, Math.max(0, duration - 0.02));
  return value;
}

function findNextVoice(shots: Shot[], fromIndex: number): string | null {
  for (let i = Math.max(0, fromIndex); i < shots.length; i++) {
    const shot = shots[i];
    if (voiceState(shot) === 'ready' && shot.voice) return shot.voice.id;
  }
  return null;
}

export function useNarration(e: Editor): { muted: boolean; toggleMute: () => void; error: string } {
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState('');
  const entriesRef = useRef<Map<string, Entry>>(new Map());
  const currentIdRef = useRef<string | null>(null);
  const wasPlayingRef = useRef(false);
  const playedOnceRef = useRef(false);
  const mountedRef = useRef(true);
  const errorRef = useRef('');
  errorRef.current = error;

  const reportError = useCallback((message: string) => {
    if (!mountedRef.current) return;
    setError((prev) => (prev === message ? prev : message));
  }, []);

  const clearError = useCallback(() => {
    if (!mountedRef.current) return;
    setError((prev) => (prev ? '' : prev));
  }, []);

  const getEntry = useCallback((id: string): Entry => {
    const existing = entriesRef.current.get(id);
    if (existing) return existing;
    const el = new Audio();
    el.preload = 'auto';
    el.src = `${MEDIA_PREFIX}${id}.mp3`;
    const entry: Entry = { el, pendingSeek: null, failed: false };
    entriesRef.current.set(id, entry);
    el.addEventListener('loadedmetadata', () => {
      if (!mountedRef.current || currentIdRef.current !== id) return;
      if (entry.pendingSeek !== null) {
        const target = clampTarget(el.duration, entry.pendingSeek);
        entry.pendingSeek = null;
        try {
          el.currentTime = target;
        } catch {
          /* 元数据尚未就绪时忽略，下一次同步会再校正 */
        }
      }
    });
    el.addEventListener('error', () => {
      entry.failed = true;
      if (!mountedRef.current || currentIdRef.current !== id) return;
      reportError(`配音音频加载失败，请确认 ${MEDIA_PREFIX}${id}.mp3 存在且可访问`);
    });
    return entry;
  }, [reportError]);

  const pauseAll = useCallback((exceptId?: string) => {
    for (const [id, entry] of entriesRef.current) {
      if (id === exceptId) continue;
      if (!entry.el.paused) entry.el.pause();
    }
  }, []);

  const disposeAll = useCallback(() => {
    for (const entry of entriesRef.current.values()) {
      try {
        entry.el.pause();
        entry.el.removeAttribute('src');
        entry.el.load();
      } catch {
        /* 清理阶段的异常不影响后续使用 */
      }
    }
    entriesRef.current.clear();
    currentIdRef.current = null;
    wasPlayingRef.current = false;
  }, []);

  // 切换项目或组件卸载时释放音频元素，避免继续播放旧项目的声音
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      disposeAll();
    };
  }, [e.project.id, disposeAll]);

  useEffect(() => {
    const shots = e.project.shots;
    const loc = locate(shots, e.frame);
    const shot = shots[loc.index];
    const prevPlaying = wasPlayingRef.current;
    wasPlayingRef.current = e.playing;

    if (!shot) {
      pauseAll();
      currentIdRef.current = null;
      return;
    }
    const voice = shot.voice;
    const ready = voiceState(shot) === 'ready' && voice != null;

    // 预加载接下来真正需要的配音（仅在用户主动播放过一次后发起请求）
    if (playedOnceRef.current) {
      const nextId = findNextVoice(shots, ready ? loc.index + 1 : loc.index);
      if (nextId && nextId !== (ready && voice ? voice.id : '') && !entriesRef.current.has(nextId)) {
        getEntry(nextId);
      }
    }

    if (!ready || !voice) {
      pauseAll();
      currentIdRef.current = null;
      return;
    }

    // 用户重新点击播放时允许重试之前失败的音频
    if (e.playing && !prevPlaying) {
      for (const entry of entriesRef.current.values()) entry.failed = false;
      if (errorRef.current) clearError();
    }

    const id = voice.id;
    currentIdRef.current = id;
    const atProjectTail = loc.index === shots.length - 1 && loc.local >= shot.frames - 1;
    const voiceFinished = loc.local >= voice.frames;
    const wantPlay = e.playing && !muted && !atProjectTail && !voiceFinished;

    if (!wantPlay) {
      const entry = entriesRef.current.get(id);
      if (entry) {
        entry.el.muted = muted;
        if (!entry.el.paused) entry.el.pause();
        const target = clampTarget(entry.el.duration, loc.local / FPS);
        if (entry.el.readyState >= 1) {
          try {
            if (Math.abs(entry.el.currentTime - target) > DRIFT_SECONDS) entry.el.currentTime = target;
          } catch {
            entry.pendingSeek = target;
          }
        } else if (entry.pendingSeek === null || Math.abs(entry.pendingSeek - target) > DRIFT_SECONDS) {
          entry.pendingSeek = target;
        }
      }
      pauseAll(id);
      return;
    }

    playedOnceRef.current = true;
    const entry = getEntry(id);
    pauseAll(id);
    if (entry.failed) return;
    entry.el.muted = false;

    const fresh = !prevPlaying || entry.el.paused;
    const target = clampTarget(entry.el.duration, loc.local / FPS);

    if (entry.el.readyState >= 1) {
      if (fresh || Math.abs(entry.el.currentTime - target) > DRIFT_SECONDS) {
        try {
          entry.el.currentTime = target;
          entry.pendingSeek = null;
        } catch {
          entry.pendingSeek = target;
        }
      }
    } else if (fresh || entry.pendingSeek === null || Math.abs(entry.pendingSeek - target) > DRIFT_SECONDS) {
      entry.pendingSeek = target;
    }

    if (entry.el.paused) {
      let promise: Promise<void> | undefined;
      try {
        promise = entry.el.play();
      } catch {
        entry.failed = true;
        reportError('配音播放失败，请点击播放按钮重试');
        return;
      }
      if (promise) {
        promise.catch((err: unknown) => {
          if (!mountedRef.current) return;
          if (err instanceof DOMException && err.name === 'AbortError') return;
          entry.failed = true;
          if (currentIdRef.current !== id) return;
          if (err instanceof DOMException && err.name === 'NotAllowedError') {
            reportError('浏览器阻止了配音播放，请点击播放按钮重新开始');
          } else if (err instanceof DOMException && err.name === 'NotSupportedError') {
            reportError(`配音音频无法解码，请确认 ${MEDIA_PREFIX}${id}.mp3 可用`);
          } else {
            reportError('配音播放失败，请检查音频文件或点击播放按钮重试');
          }
        });
      }
    }
  }, [e.frame, e.playing, e.project.id, e.project.shots, muted, getEntry, pauseAll, clearError, reportError]);

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      if (next) {
        for (const entry of entriesRef.current.values()) {
          if (!entry.el.paused) entry.el.pause();
          entry.el.muted = true;
        }
      }
      return next;
    });
  }, []);

  return { muted, toggleMute, error };
}
