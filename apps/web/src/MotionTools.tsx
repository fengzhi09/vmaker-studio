import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { MAX_KEYS, MAX_OVERLAYS, type Motion, type MotionKey, type Overlay, type Pose, type Shot, type VisualLayer } from '@vmaker/shared';
import { DEFAULT_MAIN, EASES, EMPTY_CROP, TRANSITIONS, newOverlay, poseAt, setPose, visualSources, updateVisual, withKey } from './motionEdit';
import { importVisual } from './shotCreation';
import type { Editor } from './editor';
import './Motion.css';

type Field = { label: string; value: number; min: number; max: number; decimal?: boolean; step?: number; onSet(n: number): void };

export function NumberField({ label, value, min, max, decimal, step, onSet }: Field) {
  const id = useId();
  const [draft, setDraft] = useState<string>();
  const shown = Number(value.toFixed(2));
  useEffect(() => setDraft(undefined), [shown]);
  return <label htmlFor={id}>{label}
    <input type="number" id={id} name={id} min={min} max={max} step={step ?? (decimal ? 0.1 : 1)} value={draft ?? shown}
      onChange={ev => setDraft(ev.target.value)}
      onBlur={ev => {
        const n = ev.currentTarget.valueAsNumber;
        setDraft(undefined);
        if (Number.isFinite(n) && n !== shown) onSet(Math.min(max, Math.max(min, decimal ? Number(n.toFixed(2)) : Math.round(n))));
      }}
      onKeyDown={ev => {
        if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) ev.currentTarget.blur();
        if (ev.key === 'Escape') setDraft(undefined);
      }} />
  </label>;
}

function Span({ start, end, frames, set }: { start: number; end: number; frames: number; set(start: number, end: number): void }) {
  return <div className="motionRow">
    <NumberField label="入点（帧）" min={0} max={end - 1} value={start} onSet={n => set(n, end)} />
    <NumberField label="出点（不含）" min={start + 1} max={frames} value={end} onSet={n => set(start, n)} />
  </div>;
}

type PanelProps = {
  e: Editor; shot: Shot; local: number; last: boolean; overlay?: Overlay;
  playTransition(): void;
  select(id: string): void; change(next: Motion): void;
};

function AddLayer({ e, shot, select, change }: PanelProps) {
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const task = useRef<AbortController | null>(null);
  const sources = useMemo(() => visualSources(e.project.shots), [e.project.shots]);
  const layers = shot.motion?.layers ?? [];
  const full = layers.length >= MAX_OVERLAYS;
  useEffect(() => () => { task.current?.abort(); }, [shot]);
  function add(src: string, name: string, frames?: number) {
    const item = newOverlay(src, name, shot.frames, frames);
    change({ ...shot.motion, layers: [...layers, item] });
    select(item.id);
  }
  async function load(image: File) {
    task.current?.abort();
    const controller = new AbortController();
    task.current = controller;
    setBusy(true);
    try {
      const result = await importVisual(image, controller.signal);
      if (controller.signal.aborted) return;
      add((result.animation ?? result.image).id, image.name, result.animation?.frames);
    } catch (error) {
      if (!controller.signal.aborted) e.toast(error instanceof Error ? error.message : '画中画素材导入失败');
    } finally {
      if (task.current === controller) setBusy(false);
    }
  }
  return <div className="motionRow">
    <input ref={file} type="file" accept="image/jpeg,image/png,image/webp,video/mp4" hidden onChange={ev => {
      const image = ev.target.files?.[0];
      ev.target.value = '';
      if (image) void load(image);
    }} />
    <button type="button" className="minor" disabled={busy || full}
      onClick={() => file.current?.click()}>{full ? '图层已满' : busy ? '导入中…' : '导入图片 / 视频'}</button>
    <select aria-label="复用画面素材" disabled={busy || full || !sources.size} value="" onChange={ev => {
      const src = ev.target.value;
      const source = sources.get(src);
      if (source) add(src, source.name, source.frames);
    }}>
      <option value="">{sources.size ? '复用素材…' : '无可用素材'}</option>
      {[...sources].map(([src, source], index) =>
        <option key={src} value={src}>{index + 1}. {source.frames ? '视频' : '图片'} · {source.name}</option>)}
    </select>
  </div>;
}

export function MotionTools(props: PanelProps) {
  const { e, shot, local, last, overlay, select, change } = props;
  const motion = shot.motion ?? {};
  const layers = motion.layers ?? [];
  const index = layers.findIndex(l => l.id === overlay?.id);
  const layer: VisualLayer = overlay ?? motion.main ?? DEFAULT_MAIN;
  const keys = layer.keys ?? [];
  const key = keys.find(k => k.frame === local);
  const pose = poseAt(layer, local);
  const crop = layer.crop ?? EMPTY_CROP;
  const video = overlay ? overlay.video : shot.placed.animation;
  const trim = overlay ? overlay.video : motion.trim?.src === shot.placed.animation?.id ? motion.trim : undefined;
  function setSource(start: number, end: number) {
    if (overlay?.video) patch({ video: { ...overlay.video, start, end } });
    else if (shot.placed.animation) {
      const { frames, id } = shot.placed.animation;
      change({ ...motion, trim: !start && end === frames ? undefined : { src: id, start, end } });
    }
  }
  const transition = motion.transition;
  const next = e.project.shots[e.project.shots.indexOf(shot) + 1];
  const mix = transition?.kind === 'wipe' || transition?.kind === 'dissolve';
  const limit = Math.min(60, mix ? Math.floor((next?.frames ?? 0) / 2) : Math.min(shot.frames, next?.frames ?? 0));
  const full = !key && keys.length >= MAX_KEYS;
  const seek = (n: number) => { e.setPlaying(false); e.setFrame(e.frame - local + n); };
  const visual = (value: VisualLayer) => change(updateVisual(motion, overlay, value));
  const patch = (value: Partial<Overlay>) => { if (overlay) visual({ ...overlay, ...value }); };
  const swap = (dir: number) => {
    const ordered = layers.slice();
    [ordered[index], ordered[index + dir]] = [ordered[index + dir], ordered[index]];
    change({ ...motion, layers: ordered });
  };
  function alterPose(patch: Partial<Pose>) {
    if (full) return e.toast('请先移除一个关键帧');
    visual(setPose(layer, local, { ...pose, ...patch }));
  }
  return <div id="motionPanel" onFocusCapture={() => { if (e.playing) e.setPlaying(false); }}>
    <fieldset>
      <legend>画面层 · {layers.length} / {MAX_OVERLAYS}</legend>
      <select id="motionTarget" aria-label="选择画面层" value={overlay?.id ?? 'main'} onChange={ev => select(ev.target.value)}>
        <option value="main">主画面 · {shot.placed.title}</option>
        {layers.map((l, i) => <option value={l.id} key={l.id}>叠加 {i + 1} · {l.name}{l.hidden && '（隐藏）'}</option>)}
      </select>
      <AddLayer {...props} />
      {overlay && <>
        <div className="motionRow">
          <button type="button" onClick={() => patch({ hidden: !overlay.hidden })}>{overlay.hidden ? '显示' : '隐藏'}</button>
          <button type="button" disabled={index === layers.length - 1} onClick={() => swap(1)}>上移</button>
          <button type="button" disabled={!index} onClick={() => swap(-1)}>下移</button>
          <button type="button" className="danger" onClick={() => {
            change({ ...motion, layers: layers.filter(item => item !== overlay) });
            select('main');
          }}>移除</button>
        </div>
        <Span {...overlay} frames={shot.frames} set={(start, end) => patch({ start, end })} />
        {(local < overlay.start || local >= overlay.end) &&
          <button type="button" className="minor" onClick={() => seek(overlay.start)}>当前不在层内 · 跳至入点</button>}
      </>}
    </fieldset>
    <fieldset>
      <legend>位置与缩放 · %</legend>
      <div className="motionRow">
        <NumberField label="中心 X" decimal min={-100} max={200} value={pose.x} onSet={x => alterPose({ x })} />
        <NumberField label="中心 Y" decimal min={-100} max={200} value={pose.y} onSet={y => alterPose({ y })} />
        <NumberField label="缩放" decimal min={1} max={500} value={pose.scale} onSet={scale => alterPose({ scale })} />
      </div>
      <div className="motionRow">
        <NumberField label={`当前帧 / ${shot.frames - 1}`} min={0} max={shot.frames - 1} value={local} onSet={seek} />
        <button type="button" disabled={full} className={key ? 'minor danger' : 'primary'} onClick={() => {
          if (!key) visual(withKey(layer, local, pose));
          else visual({ ...layer, ...(keys.length === 1 ? pose : {}), keys: keys.filter(k => k !== key) });
        }}>{key ? '删除关键帧' : '添加关键帧'}</button>
      </div>
      {keys.length > 0 && <>
        <div className="motionKeys">
          {keys.map(k => <button type="button" key={k.frame} aria-pressed={local === k.frame}
            onClick={() => seek(k.frame)}>◆ {k.frame}</button>)}
        </div>
        <label>到下一关键帧的缓动
          <select disabled={!key} value={key?.ease ?? ''} onChange={ev => visual(withKey(layer, local, pose, ev.target.value as MotionKey['ease']))}>
            {!key && <option value="">选择关键帧后设置</option>}
            {Object.entries(EASES).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        </label>
      </>}
      <p>{keys.length ? '修改位置或缩放会在当前帧写入关键帧。' : '拖动画面中的定位点，或用方向键微调。'}</p>
    </fieldset>
    <details>
      <summary>裁切画面 · %</summary>
      <div className="motionRow">
        {([['left', '左', 'right'], ['right', '右', 'left'], ['top', '上', 'bottom'], ['bottom', '下', 'top']] as const)
          .map(([side, name, opposite]) => <NumberField key={side} label={name} min={0} max={95 - crop[opposite]}
            value={crop[side]} onSet={n => visual({ ...layer, crop: { ...crop, [side]: n } })} />)}
      </div>
      <button type="button" disabled={!layer.crop} onClick={() => visual({ ...layer, crop: undefined })}>清除裁切</button>
      {!overlay && motion.main && <button type="button" onClick={() => change({ ...motion, main: undefined })}>
        恢复主画面并清除关键帧
      </button>}
    </details>
    {video && <fieldset>
      <legend>源视频 · {video.frames} 帧</legend>
      <Span start={trim?.start ?? 0} end={trim?.end ?? video.frames} frames={video.frames}
        set={setSource} />
      <p>选中段按{overlay ? '叠加层' : '本镜'}时长变速播放，不使用视频原声。</p>
      <button type="button" disabled={!trim || (!trim.start && trim.end === video.frames)}
        onClick={() => setSource(0, video.frames)}>恢复完整视频</button>
    </fieldset>}
    {!last && <fieldset>
      <legend>转场到下一镜</legend>
      <select aria-label="转场方式" value={transition?.kind ?? ''} onChange={ev => {
        const kind = ev.target.value as keyof typeof TRANSITIONS;
        change({ ...motion, transition: kind ? { kind, frames: transition?.frames ?? 15 } : undefined });
      }}>
        <option value="">直接切换</option>
        {Object.entries(TRANSITIONS).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
      </select>
      {transition && <><div className="motionRow">
        <NumberField label="转场帧数" min={2} max={60} value={transition.frames}
          onSet={frames => change({ ...motion, transition: { ...transition, frames } })} />
        <button type="button" className="minor" onClick={props.playTransition}>预览转场</button>
      </div>
      <p>{mix ? '从本镜末帧过渡到下一镜。' : '本镜淡出，下一镜淡入。'}
        {transition.frames > limit && `受镜长限制，最多使用 ${limit} 帧。`}</p>
      </>}
    </fieldset>}
  </div>;
}
