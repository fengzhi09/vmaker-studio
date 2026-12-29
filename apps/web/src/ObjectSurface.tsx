import { useRef, useState } from 'react';
import type { CSSProperties, PointerEvent } from 'react';
import type { ScenePreview } from '@vmaker/shared';
import { boundsBetween, hitObjects } from './objectEdits';

type Point = { x: number; y: number };
type Gesture = { start: Point; end: Point; pointerId: number };
const style = ([x, y, w, h]: readonly number[]): CSSProperties => ({
  left: x / 12.8 + '%', top: y / 7.2 + '%', width: w / 12.8 + '%', height: h / 7.2 + '%',
});
function position(ev: PointerEvent<HTMLDivElement>) {
  const box = ev.currentTarget.getBoundingClientRect();
  return {
    x: 1280 * Math.min(1, Math.max(0, (ev.clientX - box.left) / box.width)),
    y: 720 * Math.min(1, Math.max(0, (ev.clientY - box.top) / box.height)),
  };
}

export function ObjectSurface({ preview, selection, choose, label, locked, onBox }: {
  preview: ScenePreview; selection: string[]; choose: (ids: string[], additive: boolean) => void;
  onBox(start: Point, end: Point): void;
  label: string; locked: boolean;
}) {
  const [hover, setHover] = useState('');
  const [drag, setDrag] = useState<Gesture>();
  const last = useRef({ x: -100, y: -100, id: '' });
  return <div id="sceneSurface" aria-hidden="true"
    onPointerDown={ev => {
      if (locked || ev.button !== 0 || !ev.isPrimary) return;
      ev.preventDefault();
      ev.stopPropagation();
      const start = position(ev);
      ev.currentTarget.setPointerCapture(ev.pointerId);
      setDrag({ start, end: start, pointerId: ev.pointerId });
      setHover('');
    }}
    onPointerMove={ev => {
      if (locked) return;
      const end = position(ev);
      if (drag?.pointerId === ev.pointerId) setDrag({ ...drag, end });
      else if (!drag && ev.pointerType === 'mouse') setHover(hitObjects(preview.objects, end, end, true)[0] ?? '');
    }}
    onPointerLeave={() => setHover('')}
    onPointerCancel={() => setDrag(undefined)}
    onLostPointerCapture={() => setDrag(undefined)}
    onPointerUp={ev => {
      if (!drag || drag.pointerId !== ev.pointerId) return;
      setDrag(undefined);
      if (locked) return;
      const end = position(ev);
      const threshold = 4 * 1280 / ev.currentTarget.getBoundingClientRect().width;
      const point = Math.hypot(end.x - drag.start.x, end.y - drag.start.y) < threshold;
      const ids = hitObjects(preview.objects, drag.start, end, point);
      const additive = ev.shiftKey || ev.ctrlKey || ev.metaKey;
      if (point && ids.length) {
        const same = !additive && Math.hypot(last.current.x - end.x, last.current.y - end.y) < threshold;
        const id = ids[same ? (ids.indexOf(last.current.id) + 1) % ids.length : 0];
        last.current = { ...end, id };
        setHover('');
        choose([id], additive);
      } else {
        if (!point) onBox(drag.start, end);
        choose(ids, additive);
      }
    }}>
    <img src={preview.image} draggable={false} alt="" />
    <span className="sceneFrameLabel">{label}</span>
    {preview.objects.map(o => o.bounds && (selection.includes(o.id) || hover === o.id) &&
      <span key={o.id} className={'sceneOutline' + (selection.includes(o.id) ? ' picked' : '')} style={style(o.bounds)}>
        <span className={o.bounds[1] < 80 ? 'inside' : undefined}>{o.label}</span>
      </span>)}
    {drag && <span className="sceneOutline marquee" style={style(boundsBetween(drag.start, drag.end))} />}
  </div>;
}
