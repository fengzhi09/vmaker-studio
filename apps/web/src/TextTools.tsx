import React, { useCallback, useEffect, useRef, useState } from 'react';
import { locate, type Shot, type ShotText, type TextFont, type TextLayer, type TextStyle } from '@vmaker/shared';
import { withShotText, type Editor } from './editor';
import { TextEffects } from './TextEffects';
import { Icon } from './ui';
import './TextTools.css';

type Field = 'title' | 'caption';
type Target = Field | TextLayer;
type Point = { x: number; y: number };

declare global {
  interface Window {
    textLayerBounds(layer: TextLayer): { left: number; top: number; width: number; height: number };
    textDefaults(shot: Shot, field: Field): { color: string };
    textPaint: {
      resolveFont(name: TextFont): { font: string; weight: number };
      visible(style: TextStyle | undefined, frame: number): boolean;
    };
  }
}

const FONTS: Record<TextFont, string> = {
  sans: '思源黑体', serif: '思源宋体', kai: '楷体', hei: '文泉驿微米黑',
};
const COLORS = { '#ffffff': '白色', '#182339': '藏青', '#ffd250': '金黄', '#74e8c5': '薄荷绿', '#ff7666': '珊瑚红' };
const MOVES = [
  { key: 'ArrowLeft', name: '左移', x: -1, y: 0, angle: 180 },
  { key: 'ArrowUp', name: '上移', x: 0, y: -1, angle: -90 },
  { key: 'ArrowDown', name: '下移', x: 0, y: 1, angle: 90 },
  { key: 'ArrowRight', name: '右移', x: 1, y: 0, angle: 0 },
];

function targetId(target: Target) {
  return typeof target === 'string' ? target : target.id;
}

function replaceLayer(text: ShotText, layer: TextLayer): ShotText {
  return { ...text, layers: text.layers?.map((item) => item.id === layer.id ? layer : item) };
}

function newLayer(text: string, layers: TextLayer[]): TextLayer {
  const layer = { id: crypto.randomUUID(), text, x: 50, y: 50 };
  const occupied = layers.map((item) => window.textLayerBounds(item));
  for (const x of [50, 25, 75]) {
    for (const y of [50, 38, 62, 26]) {
      const box = window.textLayerBounds({ ...layer, x, y });
      const fits = occupied.every((other) =>
        other.left + other.width <= box.left || box.left + box.width <= other.left ||
        other.top + other.height <= box.top || box.top + box.height <= other.top);
      if (fits) return { ...layer, x, y };
    }
  }
  return layer;
}

function offset(layer: TextLayer, dx: number, dy: number): TextLayer {
  const { left, top, width, height } = window.textLayerBounds(layer);
  const clamp = (n: number) => Math.max(0, Math.min(100, n));
  return { ...layer, x: clamp(left + width / 2 + dx), y: clamp(top + height / 2 + dy) };
}

// 参考 OpenCut Classic preview-snap.ts。按屏幕像素判断每条中线，缩放预览不改变吸附手感。
function snapPosition(layer: TextLayer, rect: DOMRect): TextLayer {
  const snap = (percent: number, pixels: number) => Math.abs(percent - 50) * pixels / 100 <= 8 ? 50 : percent;
  return { ...layer, x: snap(layer.x, rect.width), y: snap(layer.y, rect.height) };
}

type HitProps = {
  layer: TextLayer;
  index: number;
  selected: boolean;
  onPause(): void;
  onSelect(): void;
  onEdit(): void;
  onPreview(layer: TextLayer | null): void;
  onMove(layer: TextLayer): void;
};

function LayerHit({ layer, index, selected, onPause, onSelect, onEdit, onPreview, onMove }: HitProps) {
  const drag = useRef<{ pointer: number; origin: Point; rect: DOMRect; start: TextLayer } | null>(null);
  const { left, top, width, height } = window.textLayerBounds(layer);
  const startDrag = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !event.isPrimary || event.ctrlKey || event.metaKey) return;
    const button = event.currentTarget;
    const rect = button.parentElement!.getBoundingClientRect();
    drag.current = { pointer: event.pointerId, origin: { x: event.clientX, y: event.clientY }, rect, start: layer };
    button.setPointerCapture(event.pointerId);
    onPause();
  };
  const move = (event: React.PointerEvent<HTMLButtonElement>, finish: boolean) => {
    const d = drag.current;
    if (!d || event.pointerId !== d.pointer) return;
    const dx = event.clientX - d.origin.x;
    const dy = event.clientY - d.origin.y;
    const next = Math.hypot(dx, dy) < 3 ? null :
      snapPosition(offset(d.start, 100 * dx / d.rect.width, 100 * dy / d.rect.height), d.rect);
    if (!finish) { onPreview(next); return; }
    drag.current = null;
    onPreview(null);
    if (next) onMove(next);
  };
  const cancel = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.pointerId !== drag.current?.pointer) return;
    drag.current = null;
    onPreview(null);
  };
  return (
    <button type="button" className="editHit textLayerHit" data-layer-id={layer.id}
      style={{ left: left + '%', top: top + '%', width: width + '%', height: height + '%' }}
      aria-pressed={selected} aria-label={`文字 ${index + 1}，${layer.text}，可用方向键移动`}
      title="拖动或用方向键移动，双击改字" onClick={onSelect} onDoubleClick={onEdit}
      onPointerDown={startDrag} onPointerMove={(ev) => move(ev, false)} onPointerUp={(ev) => move(ev, true)}
      onPointerCancel={cancel} onLostPointerCapture={cancel}
      onKeyDown={(ev) => {
        if (ev.ctrlKey || ev.altKey || ev.metaKey) return;
        const direction = MOVES.find((m) => m.key === ev.key);
        if (!direction) return;
        ev.preventDefault();
        const step = ev.shiftKey ? 5 : 1;
        onMove(offset(layer, step * direction.x, step * direction.y));
      }} />
  );
}

type PanelProps = {
  shot: Shot;
  target: Target;
  local: number;
  seek(frame: number): void;
  onSelect(id: string): void;
  onEdit(): void;
  onStyle(style?: TextStyle): void;
  onMove(layer: TextLayer): void;
  onDelete(): void;
  onClear(): void;
  toast(message: string): void;
};

function TextPanel({ shot, target, local, seek, onSelect, onEdit, onStyle, onMove, onDelete, onClear, toast }: PanelProps) {
  const layer = typeof target === 'string' ? null : target;
  const style = typeof target === 'string' ? shot.text?.[target] : target.style;
  const content = typeof target === 'string' ? shot.placed[target] : target.text;
  const color = style?.color ?? (typeof target === 'string' ? window.textDefaults(shot, target).color : '#ffffff');
  const size = style?.size ?? (layer ? 48 : '');
  const font = style?.font ?? (layer ? 'sans' : undefined);
  const [typing, setTyping] = useState<string | null>(null);
  const changeSize = (el: HTMLInputElement) => {
    setTyping(el.value);
    if (el.value && el.validity.valid) onStyle({ ...style, size: el.valueAsNumber });
  };
  return (
    <div id="textPanel" role="tabpanel" aria-labelledby="textTab">
      <div className="textObject">
        <label htmlFor="textTarget">本镜文字</label>
        <select id="textTarget" value={targetId(target)} onChange={(ev) => onSelect(ev.target.value)}>
          <option value="title">标题</option>
          <option value="caption">字幕</option>
          {shot.text?.layers?.map((item, i) => (
            <option key={item.id} value={item.id}>文字 {i + 1} · {item.text}</option>
          ))}
        </select>
        <button type="button" className="icon" title="取消选中" aria-label="取消选中文字" onClick={onClear}>
          <Icon name="close" />
        </button>
      </div>
      <div className="textContentRow">
        <button type="button" className="textContent" title="修改文字内容" onClick={onEdit}>
          <span>{content}</span><span>改字</span>
        </button>
        <button type="button" id="textHidden" aria-pressed={!!style?.hidden}
          onClick={() => onStyle({ ...style, hidden: style?.hidden ? undefined : true })}>
          {style?.hidden ? '显示' : '隐藏'}
        </button>
      </div>
      <div className="textType">
        <label htmlFor="textFont">字体
          <select id="textFont" value={font ?? ''} style={{ fontFamily: font && window.textPaint.resolveFont(font).font }}
            onChange={(ev) => onStyle({ ...style, font: ev.target.value as TextFont || undefined })}>
            {!layer && <option value="">跟随模板</option>}
            {Object.entries(FONTS).map(([value, name]) => (
              <option key={value} value={value} style={{ fontFamily: window.textPaint.resolveFont(value as TextFont).font }}>{name}</option>
            ))}
          </select>
        </label>
        <label htmlFor="textSize">字号 (px)
          <input id="textSize" type="number" inputMode="numeric" min="12" max="144" step="1"
            title="12 至 144 像素" value={typing ?? size} placeholder="自动"
            onChange={(ev) => changeSize(ev.currentTarget)}
            onKeyDown={(ev) => { if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) ev.currentTarget.blur(); }}
            onBlur={(ev) => {
              if (!ev.currentTarget.validity.valid) toast('字号请填 12 到 144 的整数');
              else if (typing === '') onStyle({ ...style, size: undefined });
              setTyping(null);
            }} />
        </label>
      </div>
      <div className="textColors">
        <label htmlFor="textColor">颜色</label>
        <span>{color.toUpperCase()}</span>
        <div>
          <input id="textColor" type="color" value={color.toLowerCase()} title="自定义颜色"
            onChange={(ev) => onStyle({ ...style, color: ev.target.value })} />
          {Object.entries(COLORS).map(([hex, name]) => (
            <button type="button" key={hex} title={name} aria-label={name} aria-pressed={color.toLowerCase() === hex}
              style={{ '--swatch': hex } as React.CSSProperties} onClick={() => onStyle({ ...style, color: hex })} />
          ))}
        </div>
      </div>
      {layer && (
        <div className="textPosition">
          <span>位置</span>
          <button type="button" onClick={() => onMove({ ...layer, x: 50, y: 50 })}>居中</button>
          {MOVES.map(({ key, name, x, y, angle }) => (
            <button type="button" key={key} title={name} aria-label={name} onClick={() => onMove(offset(layer, x, y))}>
              <svg viewBox="0 0 24 24" aria-hidden="true" style={{ transform: `rotate(${angle}deg)` }}><use href="#i-arrow" /></svg>
            </button>
          ))}
        </div>
      )}
      <TextEffects style={style} frames={shot.frames} local={local} onStyle={onStyle} toast={toast} seek={seek} />
      <p className="propHint">{layer ? '直接拖动画面中的文字，或用方向键微调。' : '仅更改本镜样式，文字过长时自动缩小。'}</p>
      <div className="textActions">
        <button type="button" id="resetTextStyle" disabled={!style} onClick={() => onStyle()}>
          <Icon name="reset" />重置样式
        </button>
        {layer && <button type="button" id="deleteText" onClick={onDelete}>删除文字</button>}
      </div>
    </div>
  );
}

function TextDialog({ shot, target, onApply, onClose }: {
  shot: Shot;
  target: Target | 'new';
  onApply(text: string): void;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = target === 'title' || target === 'caption' ? target : null;
  const limit = field === 'title' ? 32 : field === 'caption' ? 64 : 100;
  const heading = target === 'new' ? '添加文字' : field === 'title' ? '修改标题' : field === 'caption' ? '修改字幕' : '修改文字';
  const value = typeof target === 'object' ? target.text : field ? shot.placed[field] : '';
  const [error, setError] = useState('');
  useEffect(() => {
    const el = dialog.current!;
    if (!el.open) el.showModal();
    const input = el.querySelector<HTMLInputElement | HTMLTextAreaElement>('#textInput')!;
    input.focus();
    input.select();
  }, []);

  // 原生 close 事件异步派发，不能让它清掉用户紧接着打开的下一次编辑。
  const close = () => {
    dialog.current?.close();
    onClose();
  };
  const submit = (ev: React.FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const input = ev.currentTarget.elements.namedItem('content') as HTMLInputElement | HTMLTextAreaElement;
    const text = input.value.trim();
    if (!text || Array.from(text).length > limit) {
      setError(text ? `请将内容缩短到 ${limit} 字以内` : '请输入文字内容');
      input.focus();
      return;
    }
    onApply(text);
    close();
  };
  const inputProps = {
    id: 'textInput', name: 'content', required: true, defaultValue: value,
    'aria-labelledby': 'textHeading', 'aria-describedby': 'textHint textError', 'aria-invalid': !!error,
    onChange: () => setError(''),
  };
  return (
    <dialog id="textDialog" ref={dialog} aria-labelledby="textHeading" onCancel={(ev) => { ev.preventDefault(); close(); }}>
      <form onSubmit={submit} aria-labelledby="textHeading">
        <header>
          <h1 id="textHeading">{heading}</h1>
          <button type="button" className="icon" aria-label="关闭" title="关闭" onClick={close}>
            <Icon name="close" />
          </button>
        </header>
        <p id="textHint">{field ? `最多 ${limit} 字` : '仅在本镜头显示，不参与配音。可换行，最多 100 字。'}</p>
        {field ? <input type="text" {...inputProps} /> : <textarea rows={3} placeholder="输入文字" {...inputProps} />}
        <div id="textError" role="status">{error}</div>
        <footer>
          <button type="button" className="minor" onClick={close}>取消</button>
          <button type="submit" id="applyText" className="primary">应用</button>
        </footer>
      </form>
    </dialog>
  );
}

const FIELD_NAMES = { title: '标题', caption: '字幕' } as const;

export function useTextTools(e: Editor, shot: Shot, setRegionMode: (active: boolean) => void) {
  const [selection, setSelection] = useState<{ shotId: string; id: string } | null>(null);
  const [editing, setEditing] = useState<Target | 'new' | null>(null);
  const [moving, setMoving] = useState<TextLayer | null>(null);
  const [movement, setMovement] = useState('');
  const text = shot.text ?? {};
  const layers = text.layers ?? [];
  const { local } = locate(e.project.shots, e.frame);
  const id = selection?.shotId === shot.id ? selection.id : null;
  const target = id === 'title' || id === 'caption' ? id : layers.find((layer) => layer.id === id);
  const preview = moving ? { ...shot, text: replaceLayer(text, moving) } : shot;

  useEffect(() => {
    setMoving(null);
    if (e.playing) setEditing(null);
    setSelection((current) => current?.shotId === shot.id && !e.playing ? current : null);
  }, [shot.id, e.playing]);

  const select = useCallback((shotId: string, id: string) => {
    e.setPlaying(false);
    setRegionMode(false);
    setSelection({ shotId, id });
  }, [e.setPlaying, setRegionMode]);
  const selectCaption = useCallback((shotId: string) => select(shotId, 'caption'), [select]);
  const clear = () => setSelection(null);
  const commit = (next: ShotText) => e.commit(withShotText(e.project, shot.id, next));
  const move = (layer: TextLayer) => {
    const previous = layers.find((item) => item.id === layer.id);
    if (!previous) return;
    const dx = layer.x - previous.x;
    const dy = layer.y - previous.y;
    const horizontal = dx > 0 ? '右' : dx < 0 ? '左' : '';
    const vertical = dy > 0 ? '下' : dy < 0 ? '上' : '';
    if (horizontal || vertical) setMovement(`文字已向${horizontal}${vertical}移动`);
    select(shot.id, layer.id);
    commit(replaceLayer(text, layer));
  };
  const edit = (item: Target = target ?? 'title') => {
    select(shot.id, targetId(item));
    setEditing(item);
  };
  const add = () => {
    if (layers.length >= 12) { e.toast('每个镜头最多添加 12 层文字'); return; }
    e.setPlaying(false);
    setRegionMode(false);
    setEditing('new');
  };
  const apply = (content: string) => {
    if (editing === 'new') {
      const layer = newLayer(content, layers);
      commit({ ...text, layers: [...layers, layer] });
      select(shot.id, layer.id);
    } else if (editing === 'title' || editing === 'caption') {
      e.placeEdit(shot.id, { [editing]: content });
    } else if (editing) {
      commit(replaceLayer(text, { ...editing, text: content }));
    }
  };

  const hits = (
    <>
      {(['title', 'caption'] as const).map((field) => window.textPaint.visible(text[field], local) && (
        <button key={field} type="button" id={field + 'Hit'} className="editHit"
          aria-label={`编辑画面${FIELD_NAMES[field]}`} title={`单击调整样式，双击修改${FIELD_NAMES[field]}`}
          aria-pressed={id === field} onClick={() => select(shot.id, field)} onDoubleClick={() => edit(field)} />
      ))}
      {preview.text?.layers?.map((layer, i) => window.textPaint.visible(layer.style, local) && (
        <LayerHit key={layer.id} layer={layer} index={i} selected={moving ? moving.id === layer.id : id === layer.id} onPause={() => e.setPlaying(false)}
          onSelect={() => select(shot.id, layer.id)} onEdit={() => edit(layer)} onPreview={setMoving} onMove={move} />
      ))}
      {moving?.x === 50 && <span aria-hidden="true" className="textGuide vertical" />}
      {moving?.y === 50 && <span aria-hidden="true" className="textGuide horizontal" />}
      <span className="textMovement" role="status">{movement}</span>
    </>
  );
  const panel = target ? (
    <TextPanel key={shot.id + id} shot={shot} target={target} toast={e.toast} local={local}
      seek={frame => e.setFrame(e.frame - local + frame)}
      onSelect={(next) => select(shot.id, next)} onEdit={() => edit()} onClear={clear} onMove={move}
      onStyle={(style) => commit(typeof target === 'string' ? { ...text, [target]: style } : replaceLayer(text, { ...target, style }))}
      onDelete={() => { commit({ ...text, layers: layers.filter((layer) => layer.id !== id) }); clear(); }} />
  ) : null;
  const dialog = editing ? (
    <TextDialog shot={shot} target={editing} onApply={apply} onClose={() => setEditing(null)} />
  ) : null;
  return { preview, hits, panel, dialog, add, edit: () => edit(), clear, selectCaption, select };
}
