import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FPS, layout, locate, totalFrames, voiceState, type Shot, type VoiceState } from '@vmaker/shared';
import { motionLanes, LaneRow, Diamonds } from './MotionLanes';
import { applyMotion, TRANSITIONS } from './motionEdit';
import type { Editor } from './editor';
import { Icon, Still, format } from './ui';
import './Timeline.css';
import type { SegmentSelection } from './ObjectPanel';

const MIN_PPS = 30;
const MARGIN_X = 34;
const OVERSCAN_MIN = 180;
const TICK_STEPS = [15, 30, 60, 150, 300, 450, 900, 1800, 3600, 9000, 18000];
const TICK_GAP = 82;

type ClipProps = {
  index: number;
  checked?: boolean;
  shot: Shot;
  start: number;
  total: number;
  width: number;
  rowH: number;
  active: boolean;
  visL: number;
  visR: number;
  onActivate: (frame: number) => void;
};

const Clip = memo(function Clip(props: ClipProps) {
  const { shot, start, total, width, rowH, active, visL, visR, onActivate } = props;
  const leftPct = (start / total) * 100;
  const widthPct = (shot.frames / total) * 100;
  const innerW = Math.max(1, (shot.frames / total) * width - 4);
  const maxCell = Math.max(24, (rowH - 4) * (16 / 9));
  const count = Math.max(1, Math.ceil(innerW / maxCell));
  const cellW = innerW / count;
  const tiles: React.ReactNode[] = [];
  if (visR > visL) {
    const first = Math.max(0, Math.floor(visL / cellW) - 1);
    const last = Math.min(count - 1, Math.ceil(visR / cellW));
    for (let i = first; i <= last; i++) {
      const local = Math.min(shot.frames - 1, Math.max(0, Math.floor(((i + 0.5) * shot.frames) / count)));
      tiles.push(
        <div className="thumb" key={i} style={{ left: `${(i / count) * 100}%`, width: `${100 / count}%` }}>
          <Still shot={shot} local={local} width={160} />
        </div>,
      );
    }
  }
  return (
    <button
      type="button"
      className={`clip${active ? ' active' : ''}`}
      style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
      title={shot.placed.title}
      data-index={props.index}
      aria-pressed={props.checked}
      onClick={(ev) => {
        if (ev.detail === 0) onActivate(start);
      }}
    >
      {props.checked !== undefined && <span className="objectMark" title="加入或移出多选">{props.checked ? '✓' : '+'}</span>}
      <div className="thumbs" aria-hidden="true">{tiles}</div>
      <span className="clipLabel">{shot.placed.title}</span>
      <Diamonds keys={shot.motion?.main?.keys} frames={shot.frames} />
      {shot.motion?.transition && start + shot.frames < total &&
        <span className="transitionMark">{TRANSITIONS[shot.motion.transition.kind]}</span>}
    </button>
  );
});

type CaptionProps = {
  shot: Shot; start: number; total: number; active: boolean;
  onActivate: (frame: number) => void;
};

const VOICE_STATUS: Record<Exclude<VoiceState, 'none'>, string> = {
  ready: '已配音',
  stale: '过期',
  short: '过短',
};

const CaptionClip = memo(function CaptionClip({ shot, start, total, active, onActivate }: CaptionProps) {
  const { voice, frames } = shot;
  const voiceKind = voiceState(shot);
  const style = shot.text?.caption;
  const first = style?.start ?? 0;
  const end = Math.min(frames, style?.end ?? frames);
  const caption = (style?.hidden ? '隐藏 · ' : '') + shot.placed.caption;
  const hasVoice = !!voice && voiceKind !== 'none';
  const pct = hasVoice && voice ? Math.round((voice.frames / frames) * 100) : 0;
  const barPct = hasVoice && voice ? Math.min(100, Math.max(0, (voice.frames / frames) * 100)) : 0;
  let voiceLabel = '';
  if (hasVoice && voice) {
    const detail =
      voiceKind === 'stale'
        ? '，配音文本与当前字幕不一致'
        : voiceKind === 'short'
          ? '，镜头时长短于配音'
          : '';
    voiceLabel = `配音${VOICE_STATUS[voiceKind]}：实际配音占本镜 ${pct}%（${(voice.frames / FPS).toFixed(1)} 秒 / 本镜 ${(frames / FPS).toFixed(1)} 秒）${detail}`;
  }
  return (
    <div className="captionGroup" style={{ left: `${100 * start / total}%`, width: `${100 * frames / total}%` }}>
      {end > first && <button type="button" className={`subclip${active ? ' active' : ''}${style?.hidden ? ' inactive' : ''}`}
        style={{ left: `${100 * first / frames}%`, width: `${100 * (end - first) / frames}%` }}
        title={caption} onClick={ev => { if (ev.detail === 0) onActivate(start + first); }}>
        <span>{caption}</span>
      </button>}
      {hasVoice && <span className={`voiceBar voice-${voiceKind}`} style={{ width: `${barPct}%` }}
        role="img" title={voiceLabel} aria-label={voiceLabel} />}
    </div>
  );
});

export function Timeline({ e, objects, editingObjects, onSelectCaption, onSelectLetter, onSelectMotion, soundTools }: {
  e: Editor; objects: SegmentSelection; editingObjects: boolean; onSelectLetter: (shotId: string, id: string) => void;
  onSelectCaption: (id: string) => void; onSelectMotion: (id: string) => void; soundTools: React.ReactNode;
}) {
  const lanes = useMemo(() => motionLanes(e.project), [e.project]);
  const shots = e.project.shots;
  const total = useMemo(() => totalFrames(shots), [shots]);
  const ranges = useMemo(() => layout(shots), [shots]);
  const current = locate(shots, e.frame);

  const bodyRef = useRef<HTMLDivElement>(null);
  const tracksRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const filmRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<number | null>(null);
  const pressedCaption = useRef<number | null>(null);
  const eRef = useRef(e);
  eRef.current = e;
  const totalRef = useRef(total);
  totalRef.current = total;

  const [metric, setMetric] = useState({ contentW: 0, colW: 0, rowH: 0 });
  const [view, setView] = useState({ l: 0, r: 0, span: 0 });

  const measure = useCallback(() => {
    const body = bodyRef.current;
    const names = tracksRef.current;
    const film = filmRef.current;
    if (!body || !names || !film) return;
    const dur = total / FPS;
    if (dur <= 0) return;
    const namesW = names.getBoundingClientRect().width;
    const inner = Math.max(0, body.clientWidth - namesW - MARGIN_X);
    const contentW = Math.max(48, Math.ceil(Math.max(inner, dur * MIN_PPS)));
    const colW = contentW + MARGIN_X;
    const rowH = film.getBoundingClientRect().height;
    setMetric((prev) =>
      prev.contentW === contentW && prev.colW === colW && prev.rowH === rowH ? prev : { contentW, colW, rowH },
    );
  }, [total]);

  const syncView = useCallback(() => {
    const body = bodyRef.current;
    const track = trackRef.current;
    const names = tracksRef.current;
    if (!body || !track || !names) return;
    const span = track.clientWidth;
    if (span <= 0) return;
    const br = body.getBoundingClientRect();
    const tr = track.getBoundingClientRect();
    const namesW = names.getBoundingClientRect().width;
    const visible = Math.max(0, br.width - namesW);
    const overscan = Math.max(OVERSCAN_MIN, visible * 0.5);
    const l = Math.max(0, br.left + namesW - tr.left - overscan);
    const r = Math.min(span, br.right - tr.left + overscan);
    setView((prev) => (prev.l === l && prev.r === r && prev.span === span ? prev : { l, r, span }));
  }, []);

  useEffect(() => {
    measure();
    const ro = new ResizeObserver(measure);
    if (bodyRef.current) ro.observe(bodyRef.current);
    if (filmRef.current) ro.observe(filmRef.current);
    return () => ro.disconnect();
  }, [measure]);

  useLayoutEffect(() => {
    syncView();
  }, [syncView, metric, total]);

  useEffect(() => {
    if (dragRef.current !== null) return;
    const body = bodyRef.current;
    const track = trackRef.current;
    const names = tracksRef.current;
    if (!body || !track || !names || total <= 0) return;
    const tr = track.getBoundingClientRect();
    if (tr.width <= 0) return;
    const br = body.getBoundingClientRect();
    const namesW = names.getBoundingClientRect().width;
    const ratio = Math.min(1, Math.max(0, e.frame / total));
    const px = tr.left + ratio * tr.width;
    const pad = 8;
    const left = br.left + namesW + pad;
    const right = br.right - pad;
    if (px < left) body.scrollLeft -= left - px;
    else if (px > right) body.scrollLeft += px - right;
  }, [e.frame, e.playing, metric.contentW, total]);

  const jump = useCallback((frame: number) => {
    const ed = eRef.current;
    if (ed.playing) ed.setPlaying(false);
    const max = Math.max(0, totalRef.current - 1);
    ed.setFrame(Math.min(max, Math.max(0, Math.round(frame))));
  }, []);

  const activateCaption = useCallback((frame: number) => {
    const target = Math.min(totalRef.current - 1, Math.floor(frame));
    const shots = eRef.current.project.shots;
    jump(target);
    onSelectCaption(shots[locate(shots, target).index].id);
  }, [jump, onSelectCaption]);

  const seekAt = useCallback(
    (clientX: number, caption = false) => {
      const track = trackRef.current;
      if (!track) return;
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const frame = ratio * totalRef.current;
      if (caption) activateCaption(frame);
      else jump(frame);
    },
    [jump, activateCaption],
  );

  const onPointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    ev.preventDefault();
    const clip = (ev.target as Element).closest<HTMLElement>('.clip');
    if (clip && (ev.shiftKey || ev.ctrlKey || ev.metaKey || (ev.target as Element).closest('.objectMark'))) {
      pressedCaption.current = null;
      objects.toggle(Number(clip.dataset.index), ev.shiftKey);
      return;
    }
    const track = ev.currentTarget;
    // 在触屏完成点击前换镜头会重排时间线，导致同一次触摸点到别的控件。
    pressedCaption.current = ev.target instanceof Element && ev.target.closest('.subclip') ? ev.clientX : null;
    track.focus({ preventScroll: true });
    if (eRef.current.playing) eRef.current.setPlaying(false);
    dragRef.current = ev.pointerId;
    track.setPointerCapture(ev.pointerId);
    if (pressedCaption.current === null) seekAt(ev.clientX);
  };

  const onPointerMove = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current !== ev.pointerId) return;
    if (pressedCaption.current !== null && Math.abs(pressedCaption.current - ev.clientX) < 3) return;
    pressedCaption.current = null;
    seekAt(ev.clientX);
  };

  const endDrag = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current === ev.pointerId) dragRef.current = null;
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) ev.currentTarget.releasePointerCapture(ev.pointerId);
  };

  const onKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
    const ed = eRef.current;
    const clip = (ev.target as Element).closest<HTMLElement>('.clip');
    if (clip && (ev.key === 'Enter' || ev.key === ' ') && (ev.ctrlKey || ev.metaKey || ev.shiftKey)) {
      ev.preventDefault();
      ev.stopPropagation();
      objects.toggle(Number(clip.dataset.index), ev.shiftKey);
      return;
    }
    const max = Math.max(0, totalRef.current - 1);
    const cur = Math.min(max, Math.max(0, Math.floor(ed.frame)));
    const step = ev.shiftKey ? FPS : 1;
    let next: number | null = null;
    if (ev.key === 'ArrowLeft') next = cur - step;
    else if (ev.key === 'ArrowRight') next = cur + step;
    else if (ev.key === 'Home') next = 0;
    else if (ev.key === 'End') next = max;
    else if (ev.key === 'PageUp') next = cur - FPS;
    else if (ev.key === 'PageDown') next = cur + FPS;
    if (next === null) return;
    ev.preventDefault();
    ev.stopPropagation();
    jump(next);
  };

  const width = view.span || metric.contentW;

  const ticks = useMemo(() => {
    if (width <= 0 || total <= 0) return [];
    const pxPerFrame = width / total;
    const step = TICK_STEPS.find((s) => s * pxPerFrame >= TICK_GAP) ?? TICK_STEPS[TICK_STEPS.length - 1];
    const over = 80;
    const f0 = Math.max(0, Math.floor(((Math.max(0, view.l - over) / width) * total) / step) * step);
    const f1 = Math.min(total, Math.ceil(((Math.min(width, view.r + over) / width) * total) / step) * step);
    const out: { frame: number; end: boolean }[] = [];
    for (let f = f0; f <= f1 && f <= total; f += step) {
      out.push({ frame: f, end: f > 0 && (total - f) * pxPerFrame < 64 });
    }
    return out;
  }, [width, total, view.l, view.r]);

  const seconds = total / FPS;
  const durationText = seconds >= 60 ? format(total) : `${seconds.toFixed(1)} 秒`;
  const playRatio = Math.min(1, Math.max(0, e.frame / total));

  return (
    <section className={lanes.length ? 'timeline expanded' : 'timeline'} aria-label="时间线"
      style={{ '--lanes': lanes.length } as React.CSSProperties}>
      <div className="timelineTitle">
        <h2><Icon name="timeline" />时间线</h2>
        <div className="laneTools">
          <button type="button" className="openMotion" onClick={() => onSelectMotion('main')}><Icon name="image" />画面编辑</button>
          {soundTools}
        </div>
        <div className="metadata">1280 × 720<span></span>{FPS} fps<span></span>{durationText}</div>
      </div>
      <div
        className="timelineBody"
        ref={bodyRef}
        onScroll={syncView}
        style={{ '--track-col': metric.colW ? `${metric.colW}px` : undefined } as React.CSSProperties}
      >
        <div className="tracks" ref={tracksRef}>
          <div><Icon name="film" />画面</div>
          <div><Icon name="cc" />字幕</div>
          {lanes.map((lane, i) => <div key={i}>{lane.title}</div>)}
        </div>
        <div
          id="timelineTrack"
          ref={trackRef}
          aria-label="视频时间线"
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onClick={(ev) => {
            if (ev.detail > 0 && pressedCaption.current !== null) seekAt(pressedCaption.current, true);
            pressedCaption.current = null;
          }}
          onPointerCancel={endDrag}
          onLostPointerCapture={(ev) => {
            if (dragRef.current === ev.pointerId) dragRef.current = null;
          }}
          onKeyDown={onKeyDown}
        >
          <div id="ruler" aria-hidden="true">
            {ticks.map((t) => (
              <span
                key={t.frame}
                className={`tick${t.end ? ' tickEnd' : ''}`}
                style={{ left: `${(t.frame / total) * 100}%` }}
              >
                {format(t.frame)}
              </span>
            ))}
          </div>
          <div id="filmRow" ref={filmRef}>
            {shots.map((shot, i) => {
              const start = ranges[i].start;
              const clipLeft = (start / total) * width;
              const clipW = (shot.frames / total) * width;
              const visible = width > 0 && view.r > view.l && clipLeft < view.r && clipLeft + clipW > view.l;
              const visL = visible ? Math.max(0, view.l - clipLeft) : 0;
              const visR = visible ? Math.min(clipW, view.r - clipLeft) : 0;
              return (
                <Clip
                  key={shot.id}
                  index={i}
                  checked={editingObjects && shot.placed.animation ? objects.ids.has(shot.id) : undefined}
                  shot={shot}
                  start={start}
                  total={total}
                  width={width}
                  rowH={metric.rowH}
                  active={i === current.index}
                  visL={visL}
                  visR={visR}
                  onActivate={jump}
                />
              );
            })}
          </div>
          <div id="captionRow">
            {shots.map((shot, i) => (
              <CaptionClip key={shot.id} shot={shot} start={ranges[i].start} total={total}
                active={i === current.index} onActivate={activateCaption} />
            ))}
          </div>
          {lanes.map((lane, i) => <LaneRow key={i} lane={lane} total={total} trim={(clip, edge, frame) => {
            const shot = shots.find(s => s.id === clip.shot);
            if (!shot) return;
            if (frame !== clip[edge]) {
              const layers = shot.motion!.layers!.map(l => l.id === clip.id ? { ...l, [edge]: frame - clip.offset! } : l);
              e.commit(applyMotion(e.project, shot, { ...shot.motion, layers }));
            }
            jump(edge === 'start' ? frame : frame - 1);
            onSelectMotion(clip.id);
          }} select={(kind, clip, frame) => {
            jump(frame);
            if (kind === 'overlay') onSelectMotion(clip.id);
            else if (kind === 'letter') onSelectLetter(clip.shot!, clip.id);
            else e.selectSound(clip.id);
          }} />)}
          <div id="playhead" style={{ left: `${playRatio * 100}%` }} />
        </div>
      </div>
    </section>
  );
}
