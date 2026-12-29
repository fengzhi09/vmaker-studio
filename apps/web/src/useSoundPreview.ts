import { useEffect, useRef } from 'react';
import { FPS, type SoundClip } from '@vmaker/shared';
import type { Editor } from './editor';

type Player = { audio: HTMLAudioElement; failed: boolean };

export function soundVolume(clip: SoundClip, local: number) {
  const rise = clip.fadeIn ? local / clip.fadeIn : 1;
  const fall = clip.fadeOut ? (clip.frames - local) / clip.fadeOut : 1;
  return clip.gain * Math.max(0, Math.min(1, rise, fall));
}

/** 每段各用一个播放器，允许同一文件交叠。只预载播放头附近的音轨。 */
export function useSoundPreview({ project, frame, playing, toast }: Editor, muted: boolean) {
  const pool = useRef(new Map<string, Player>());

  useEffect(() => {
    const players = pool.current;
    return () => {
      for (const { audio } of players.values()) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
      players.clear();
    };
  }, [project.id, project.sounds]);

  useEffect(() => {
    for (const clip of project.sounds ?? []) {
      const local = frame - clip.start;
      const players = pool.current;
      const cached = players.get(clip.id);
      if (muted || clip.muted || !clip.gain || local < -FPS || local >= clip.frames) {
        cached?.audio.pause();
        continue;
      }
      const player = cached ?? { audio: new Audio(`/media/${clip.src}.mp3`), failed: false };
      const { audio } = player;
      if (!cached) players.set(clip.id, player);
      if (!playing || local < 0) {
        audio.pause();
        player.failed = false;
        continue;
      }
      if (player.failed) continue;
      audio.loop = clip.loop;
      audio.volume = soundVolume(clip, local);
      const elapsed = (clip.offset + local) / FPS;
      const length = audio.duration > 0 ? audio.duration : clip.sourceFrames / FPS;
      const target = clip.loop ? elapsed % length : elapsed;
      if (!clip.loop && audio.ended && local >= clip.frames - 1) continue;
      if (audio.paused || (!audio.seeking && Math.abs(audio.currentTime - target) > 0.1)) {
        audio.currentTime = target;
      }
      if (audio.paused) {
        void audio.play().catch(error => {
          if (players.get(clip.id) !== player || error.name === 'AbortError') return;
          player.failed = true;
          toast(`无法播放「${clip.name}」，请检查声音文件后重试`);
        });
      }
    }
  }, [frame, playing, muted, project.sounds, toast]);
}
