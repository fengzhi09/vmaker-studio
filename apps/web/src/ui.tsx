import React, { memo, useEffect, useRef, useState } from 'react';
import { FPS } from '@vmaker/shared';
import type { Scene, Shot } from '@vmaker/shared';

declare global {
  interface Window {
    drawFrame?: (canvas: HTMLCanvasElement, shot: Shot, localFrame: number, scene?: Scene, videoFile?: File, playing?: boolean, previous?: Shot, next?: Shot) => void | Promise<void>;
    clearMediaShot?: (canvas: HTMLCanvasElement) => void;
  }
}

const STILL_WIDTH = 480;
const OFFSCREEN_MARGIN = 300;
// 时间线可同时出现数十张缩略图。串行取图，给预览和对象拾取留出渲染机会。
let liveStills = Promise.resolve();

export function Icon({ name, className }: { name: string; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <use href={`#i-${name}`} />
    </svg>
  );
}

export function draw(canvas: HTMLCanvasElement, shot: Shot, local: number, scene?: Scene, playing = false, previous?: Shot, next?: Shot) {
  const fn = window.drawFrame;
  if (typeof fn !== 'function') throw new Error('画面绘制脚本尚未加载，无法渲染此帧');
  return fn(canvas, shot, local, scene, undefined, playing, previous, next);
}

export function format(frame: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(frame) ? frame : 0));
  const totalSeconds = Math.floor(safe / FPS);
  const centis = Math.floor(((safe % FPS) * 100) / FPS);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  const cc = String(centis).padStart(2, '0');
  return `${mm}:${ss}.${cc}`;
}

type StillProps = {
  shot: Shot;
  scene?: Scene;
  className?: string;
  id?: string;
  width?: number;
  local?: number;
};

function paintError(canvas: HTMLCanvasElement, message: string): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#111317';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#ffae9d';
  ctx.font = `${Math.max(12, Math.round(width / 32))}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(message, width / 2, height / 2, Math.max(40, width - 24));
}

function StillBase({ shot, scene, className, id, width = STILL_WIDTH, local }: StillProps) {
  const live = (scene ?? shot.placed).animation?.live;
  const hasVideo = !!(scene ?? shot.placed).animation || !!shot.motion?.layers?.some(layer => !layer.hidden && layer.video);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawnRef = useRef(false);
  const [error, setError] = useState('');

  const w = Number.isFinite(width) && width > 0 ? Math.round(width) : STILL_WIDTH;
  const h = Math.round((w * 9) / 16);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let disposed = false;
    let observer: IntersectionObserver | null = null;

    const paint = async () => {
      if (disposed) return;
      try {
        await draw(canvas, shot, local ?? Math.floor(shot.frames / 2), scene);
        if (disposed) return;
        if (hasVideo) { window.clearMotion(canvas); window.clearMediaShot?.(canvas); }
        drawnRef.current = true;
        setError((prev) => (prev ? '' : prev));
      } catch (err) {
        if (disposed) return;
        const message = err instanceof Error ? err.message : String(err);
        console.error('Still 绘制失败:', err);
        paintError(canvas, message);
        setError((prev) => (prev === message ? prev : message));
      }
    };

    const schedule = () => {
      if (live) liveStills = liveStills.then(paint);
      else void paint();
    };
    if ((!drawnRef.current || hasVideo) && typeof IntersectionObserver !== 'undefined') {
      const rect = canvas.getBoundingClientRect();
      const unmeasured = rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0;
      const nearViewport = unmeasured ? !hasVideo
        : rect.bottom > -OFFSCREEN_MARGIN && rect.top < window.innerHeight + OFFSCREEN_MARGIN;
      if (!nearViewport) {
        observer = new IntersectionObserver(
          (entries) => {
            if (entries.some((entry) => entry.isIntersecting)) {
              observer?.disconnect();
              observer = null;
              schedule();
            }
          },
          { rootMargin: `${OFFSCREEN_MARGIN}px` },
        );
        observer.observe(canvas);
        return () => {
          disposed = true;
          observer?.disconnect();
        };
      }
    }

    schedule();
    return () => {
      disposed = true;
      observer?.disconnect();
    };
  }, [shot, scene, w, local]);

  useEffect(() => {
    const canvas = canvasRef.current;
    return () => { if (canvas) { window.clearMotion(canvas); window.clearMediaShot?.(canvas); } };
  }, []);

  const label = error || `${(scene ?? shot.placed).title} 画面`;
  return (
    <canvas
      ref={canvasRef}
      id={id}
      className={className}
      width={w}
      height={h}
      role="img"
      aria-label={label}
      title={error || undefined}
      data-error={error || undefined}
    />
  );
}

export const Still = memo(StillBase);
Still.displayName = 'Still';

type PreviewProps = { shot: Shot; scene: Scene; id?: string };

export function ClipPreview({ shot, scene, id = 'scriptPreview' }: PreviewProps) {
  if (!scene.animation) return <Still shot={shot} scene={scene} id={id} />;
  return <VideoPreview key={`${shot.id}-${scene.animation.id}`} shot={shot} scene={scene} id={id} />;
}

function VideoPreview({ shot, scene, id }: PreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  const [playing, setPlaying] = useState(false);
  const [local, setLocal] = useState(0);
  const frame = Math.min(local, shot.frames - 1);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(([entry]) => {
      setVisible(entry.isIntersecting);
      if (!entry.isIntersecting) setPlaying(false);
    });
    observer?.observe(canvas);
    return () => {
      observer?.disconnect();
      window.clearMotion(canvas);
      window.clearMediaShot?.(canvas);
    };
  }, []);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!visible) {
      window.clearMotion(canvas);
      window.clearMediaShot?.(canvas);
      return;
    }
    let current = true;
    draw(canvas, shot, frame, scene, playing)?.catch(() => {
      if (current) setPlaying(false);
    });
    return () => { current = false; };
  }, [visible, shot, scene, frame, playing]);
  useEffect(() => {
    if (!playing) return;
    const start = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const next = frame + Math.floor(Math.max(0, now - start) * FPS / 1000);
      setLocal(Math.min(shot.frames - 1, next));
      if (next >= shot.frames - 1) setPlaying(false);
      else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, shot.frames]);

  return (
    <>
      <canvas ref={canvasRef} id={id} width={960} height={540} role="img" aria-label={`${scene.title}，${scene.caption}`} />
      <button type="button" className="minor clipPlay" aria-controls={id} onClick={() => {
        if (frame === shot.frames - 1) setLocal(0);
        setPlaying(!playing);
      }}>
        <Icon name={playing ? 'pause' : 'play'} />
        {playing ? '暂停' : '播放'}预览
        <span aria-hidden="true">{format(frame)} / {format(shot.frames)}</span>
      </button>
    </>
  );
}
