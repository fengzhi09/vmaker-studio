import React, { useRef, useState } from 'react';
import { MAX_KEYS, type Motion, type Pose, type VisualLayer, type Shot } from '@vmaker/shared';
import type { Editor } from './editor';
import { applyMotion, DEFAULT_MAIN, poseAt, setPose, updateVisual } from './motionEdit';
import { MotionTools } from './MotionTools';

type Drag = { x: number; y: number; width: number; height: number; id: number; pose: Pose };

export function Handle({ pose, preview, commit }: {
  pose: Pose; preview(p: Pose | null): void; commit(p: Pose): void;
}) {
  const drag = useRef<Drag | null>(null);
  const move = (start: Pose, dx: number, dy: number) => {
    const bound = (n: number) => Math.max(0, Math.min(100, Math.round(n * 10) / 10));
    return { x: bound(start.x + dx), y: bound(start.y + dy), scale: start.scale };
  };
  const pointer = (ev: React.PointerEvent) => {
    const start = drag.current;
    if (!start || start.id !== ev.pointerId) return;
    return move(start.pose, (ev.clientX - start.x) / start.width * 100, (ev.clientY - start.y) / start.height * 100);
  };
  return <button type="button" className="motionHandle" title="拖动定位 · 方向键微调" aria-label="拖动画面定位点，方向键微调"
    style={{ left: `clamp(16px, ${pose.x}%, 100% - 16px)`, top: `clamp(16px, ${pose.y}%, 100% - 16px)` }}
    onPointerDown={ev => {
      if (!ev.isPrimary || ev.button || ev.ctrlKey || ev.metaKey || drag.current) return;
      const { width, height } = ev.currentTarget.parentElement!.getBoundingClientRect();
      ev.currentTarget.setPointerCapture(ev.pointerId);
      drag.current = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, width, height, pose };
    }}
    onPointerMove={ev => { const next = pointer(ev); if (next) preview(next); }}
    onPointerUp={ev => {
      const next = pointer(ev);
      if (!next || !drag.current) return;
      const { pose: start } = drag.current;
      drag.current = null;
      preview(null);
      if (next.x !== start.x || next.y !== start.y) commit(next);
    }}
    onLostPointerCapture={() => { drag.current = null; preview(null); }}
    onKeyDown={ev => {
      const { key, shiftKey } = ev;
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) return;
      ev.preventDefault();
      const d = shiftKey ? 5 : 1;
      commit(move(pose, key === 'ArrowLeft' ? -d : key === 'ArrowRight' ? d : 0, key === 'ArrowUp' ? -d : key === 'ArrowDown' ? d : 0));
    }}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v20M2 12h20M8 6l4-4 4 4M8 18l4 4 4-4M6 8l-4 4 4 4M18 8l4 4-4 4"/></svg>
  </button>;
}

export function useMotionControl(e: Editor, shot: Shot, local: number, blocked: boolean, playTransition: () => void) {
  const [selected, setSelected] = useState<string | null>(null);
  const [moving, setMoving] = useState<{ layer: string; shot: Shot; frame: number; pose: Pose } | null>(null);
  const latest = useRef(e);
  latest.current = e;
  const overlay = shot.motion?.layers?.find(l => l.id === selected);
  const id = overlay?.id ?? 'main';
  const layer: VisualLayer = overlay ?? shot.motion?.main ?? DEFAULT_MAIN;
  const active = selected && !blocked;
  const canMove = active && !e.playing && (!overlay || (!overlay.hidden && local >= overlay.start && local < overlay.end));
  const draft = canMove && moving?.layer === id && moving.shot === shot && moving.frame === local ? moving.pose : null;
  const full = layer.keys?.length === MAX_KEYS && !layer.keys.some(k => k.frame === local);
  const moved = (pose: Pose) => updateVisual(shot.motion ?? {}, overlay, setPose(layer, local, pose));
  function change(motion: Motion) {
    const current = latest.current;
    if (!current.project.shots.includes(shot)) return;
    current.setPlaying(false);
    current.commit(applyMotion(current.project, shot, motion));
  }
  function select(target: string | null) {
    setMoving(null);
    setSelected(target);
  }
  const handle = canMove && !full ? <Handle key={shot.id + id + local}
    pose={draft ?? poseAt(layer, local)}
    preview={pose => setMoving(pose ? { shot, frame: local, layer: id, pose } : null)}
    commit={pose => change(moved(pose))} /> : null;
  const panel = active ? <MotionTools key={shot.id} e={e} shot={shot} local={local}
    last={shot === e.project.shots.at(-1)} overlay={overlay} playTransition={playTransition} select={select} change={change} /> : null;
  return { panel, handle, select, preview: draft && !full ? { ...shot, motion: moved(draft) } : shot };
}
