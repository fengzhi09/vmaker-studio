import React, { useRef, useState } from 'react';
import { layout, type MotionKey, type Project } from '@vmaker/shared';

type LaneClip = {
  id: string; name: string; start: number; end: number; hidden?: boolean;
  shot?: string; keys?: MotionKey[]; offset?: number; limit?: number;
};
type Lane = { kind: 'music' | 'effect' | 'overlay' | 'letter'; title: string; clips: LaneClip[] };

export function motionLanes(project: Project) {
  const ranges = layout(project.shots);
  const overlays: Lane[] = [], letters: Lane[] = [], sounds: Lane[] = [];
  project.shots.forEach((shot, i) => {
    const { start, end } = ranges[i];
    shot.motion?.layers?.forEach((l, j) => {
      const lane = overlays[j] ??= { kind: 'overlay', title: `叠加 ${j + 1}`, clips: [] };
      lane.clips.push({ ...l, shot: shot.id, offset: start, limit: end, start: start + l.start, end: start + l.end });
    });
    const title = shot.text?.title;
    const extra = (shot.text?.layers ?? []).map(l => ({ id: l.id, name: l.text, style: l.style }));
    if (title?.start !== undefined || title?.end !== undefined || title?.hidden) {
      extra.unshift({ id: 'title', name: shot.placed.title, style: title });
    }
    extra.forEach((l, j) => {
      const lane = letters[j] ??= { kind: 'letter', title: `文字 ${j + 1}`, clips: [] };
      lane.clips.push({ ...l, hidden: l.style?.hidden, shot: shot.id, start: start + (l.style?.start ?? 0), end: Math.min(end, start + (l.style?.end ?? shot.frames)) });
    });
  });
  const total = ranges[ranges.length - 1].end;
  for (const sound of [...project.sounds ?? []].sort((a, b) => a.start - b.start)) {
    if (sound.start >= total) continue;
    let lane = sounds.find(l => l.kind === sound.kind && l.clips.at(-1)!.end <= sound.start);
    if (!lane) {
      lane = { kind: sound.kind, title: sound.kind === 'music' ? '音乐' : '音效', clips: [] };
      sounds.push(lane);
    }
    lane.clips.push({ ...sound, hidden: sound.muted, end: Math.min(total, sound.start + sound.frames) });
  }
  return [...overlays.reverse(), ...sounds, ...letters];
}

type Edge = 'start' | 'end';
type RowProps = {
  lane: Lane; total: number;
  select(kind: Lane['kind'], clip: LaneClip, frame: number): void;
  trim(clip: LaneClip, edge: Edge, frame: number): void;
};

export function LaneRow(props: RowProps) {
  const { lane } = props;
  return <div className={`laneRow ${lane.kind}`}>
    {lane.clips.map(item => item.start < item.end &&
      <Segment key={item.id + (item.shot ?? '')} {...props} item={item} />)}
  </div>;
}

function Segment({ lane, total, select, trim, item }: RowProps & { item: LaneClip }) {
  const drag = useRef<{ id: number; x: number; px: number; item: LaneClip } | null>(null);
  const [draft, setDraft] = useState<{ edge: Edge; frame: number } | null>(null);
  const start = draft?.edge === 'start' ? draft.frame : item.start;
  const end = draft?.edge === 'end' ? draft.frame : item.end;
  const bound = (edge: Edge, frame: number) => edge === 'start'
    ? Math.max(item.offset!, Math.min(frame, item.end - 1))
    : Math.min(item.limit!, Math.max(frame, item.start + 1));
  function handle(edge: Edge) {
    const label = edge === 'start' ? '入点' : '出点';
    function target(ev: React.PointerEvent) {
      const d = drag.current;
      if (d?.id !== ev.pointerId || d.item !== item) return;
      return bound(edge, item[edge] + Math.round((ev.clientX - d.x) / d.px));
    }
    return <button type="button" className={`trimHandle ${edge}`} title={`拖动调整${label}，方向键微调`}
      aria-label={`${item.name} ${label}，方向键微调`}
      onPointerDown={ev => {
        if (ev.button !== 0 || drag.current) return;
        const row = ev.currentTarget.closest('.laneRow')!;
        drag.current = { id: ev.pointerId, x: ev.clientX, px: row.getBoundingClientRect().width / total, item };
        ev.currentTarget.setPointerCapture(ev.pointerId);
      }}
      onPointerMove={ev => {
        const frame = target(ev);
        if (frame !== undefined) setDraft({ edge, frame });
      }}
      onLostPointerCapture={() => { drag.current = null; setDraft(null); }}
      onPointerUp={ev => {
        const frame = target(ev);
        if (frame !== undefined) trim(item, edge, frame);
        drag.current = null;
        setDraft(null);
      }}
      onClick={ev => {
        if (!ev.detail) select(lane.kind, item, edge === 'start' ? start : end - 1);
      }}
      onKeyDown={ev => {
        if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
        ev.preventDefault();
        ev.stopPropagation();
        trim(item, edge, bound(edge, item[edge] + (ev.key === 'ArrowLeft' ? -1 : 1)));
      }} />;
  }
  const overlay = lane.kind === 'overlay';
  return <div className={`laneSegment${draft ? ' trimming' : ''}`}
    style={{ left: `${100 * start / total}%`, width: `${100 * (end - start) / total}%` }}
    onPointerDown={ev => ev.stopPropagation()} onClick={ev => ev.stopPropagation()}>
    <button type="button" className={`laneClip${item.hidden ? ' inactive' : ''}`}
      aria-label={`${lane.title} · ${item.name}`} title={item.name}
      onClick={ev => {
        const rect = ev.currentTarget.getBoundingClientRect();
        const frame = ev.detail ? Math.floor(start + (end - start) * (ev.clientX - rect.left) / rect.width) : start;
        select(lane.kind, item, Math.max(start, Math.min(end - 1, frame)));
      }}>
      {item.hidden && '○ '}{item.name}
      <Diamonds keys={item.keys} frames={end - start} from={start - (item.offset ?? start)} />
    </button>
    {overlay && <>{handle('start')}{handle('end')}</>}
    {draft && <output className={draft.edge}>{draft.frame - item.offset!} 帧</output>}
  </div>;
}

export function Diamonds({ keys, frames, from = 0 }: { keys?: MotionKey[]; frames: number; from?: number }) {
  return keys?.map(({ frame }) => frame < from || frame >= from + frames ? null :
    <i className="keyDot" key={frame} style={{ left: `${100 * (frame - from) / frames}%` }} aria-hidden="true" />);
}
