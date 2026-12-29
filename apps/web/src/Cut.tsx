import React, { useCallback, useEffect, useRef, useState } from 'react';
import { formatSeriesCode, FPS, layout, locate, MAX_MODELS_PER_SHOT, seriesKindOf, totalFrames, voiceState, type Shot } from '@vmaker/shared';
import type { Editor } from './editor';
import { Inspector, type InspectorDraft, type Region } from './Inspector';
import { SoundTools } from './SoundTools';
import { Timeline } from './Timeline';
import { CutResize } from './CutResize';
import { useModelControl } from './ModelControl';
import { AddCharacter } from './ModelActionFields';
import { useMotionControl } from './MotionControl';
import { useTextTools } from './TextTools';
import { useNarration } from './useNarration';
import { draw, format, Icon, Still } from './ui';
import { rpc } from './rpc';
import { parseSummaries, type Summary } from './projectUtils';
import './CutMedia.css';
import { ObjectPanel, type SegmentSelection } from './ObjectPanel';
import './CutLayout.css';
import { sourceFrame, type Marquee } from './objectEdits';
type Box = { x: number; y: number; w: number; h: number };
function pointPct(ev: { clientX: number; clientY: number }, rect: DOMRect): { x: number; y: number } {
  return {
    x: Math.max(0, Math.min(100, ((ev.clientX - rect.left) / rect.width) * 100)),
    y: Math.max(0, Math.min(100, ((ev.clientY - rect.top) / rect.height) * 100)),
  };
}
function boxFrom(a: { x: number; y: number }, b: { x: number; y: number }): Box {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}
function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('input, textarea, select, [contenteditable], dialog, #textPanel, .panels') !== null;
}
function SparkIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z" />
      <path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z" />
    </svg>
  );
}
function MuteIcon({ muted }: { muted: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 9v6h4l5 4V5L8 9H4Z" />
      {muted
        ? <path d="m16 9 5 5m0-5-5 5" />
        : <><path d="M16 8.5a5 5 0 0 1 0 7" /><path d="M18.8 6a8.5 8.5 0 0 1 0 12" /></>}
    </svg>
  );
}
const ShotItem = React.memo(function ShotItem({
  shot, index, active, onSelect, objects,
}: { shot: Shot; index: number; active: boolean; objects?: SegmentSelection; onSelect: (index: number) => void }) {
  return (
    <button type="button" className={active ? 'shot active' : 'shot'}
      aria-current={active ? 'true' : undefined} aria-pressed={objects?.ids.has(shot.id)}
      onClick={ev => {
        if (objects && shot.placed.animation && (ev.ctrlKey || ev.metaKey || ev.shiftKey || (ev.target as Element).closest('.objectMark'))) {
          objects.toggle(index, ev.shiftKey);
        } else onSelect(index);
      }}>
      {objects && shot.placed.animation && <span className="objectMark" title="加入或移出多选">{objects.ids.has(shot.id) ? '✓' : '+'}</span>}
      <span className="shotImage">
        <Still shot={shot} width={480} />
        <span className="duration">{(shot.frames / FPS).toFixed(1)}s</span>
      </span>
      <span className="shotMeta">
        <span className="number">{String(index + 1).padStart(2, '0')}</span>
        <span className="shotTitle">{shot.placed.title}</span>
      </span>
    </button>
  );
});
function formatEpisodeOption(item: Summary, seriesName: string): string {
  const code = formatSeriesCode(item.series);
  const stripped = item.name.startsWith(seriesName) ? item.name.slice(seriesName.length).trim().replace(/^[\s·—-]+/, '') : item.name;
  if (!code) return stripped || item.name;
  return stripped.toUpperCase().includes(code.toUpperCase()) ? stripped : `${code} · ${stripped || item.name}`;
}

function EpisodeQuickSwitch({ project, onSwitch }: { project: Editor['project']; onSwitch?: (id: string) => void }) {
  const series = project.series;
  const [siblings, setSiblings] = useState<Summary[]>([]);
  useEffect(() => {
    if (!series || !onSwitch) { setSiblings([]); return; }
    let cancelled = false;
    rpc<unknown>('project.list.all', { detailed: true })
      .then((raw) => {
        if (cancelled) return;
        const KIND_ORDER = { product: 0, mv: 1, drama: 2 } as const;
        const list = parseSummaries(raw)
          .filter((item) => item.series?.name === series.name)
          .sort((a, b) => {
            const ka = KIND_ORDER[seriesKindOf(a.series)];
            const kb = KIND_ORDER[seriesKindOf(b.series)];
            if (ka !== kb) return ka - kb;
            return ((a.series?.season ?? 1) - (b.series?.season ?? 1)) || ((a.series?.episode ?? 0) - (b.series?.episode ?? 0));
          });
        setSiblings(list);
      })
      .catch(() => { /* 列表暂不可用时保留上次结果，当前项名称仍以工程实时名称为准 */ });
    return () => { cancelled = true; };
  }, [series?.name, project.id, project.name, onSwitch]);

  if (!series || !onSwitch) return null;
  const listed: Summary[] = siblings.some((item) => item.id === project.id)
    ? siblings
    : [{ id: project.id, name: project.name, revision: project.revision, series }, ...siblings];
  if (listed.length < 2) return null;
  const options = listed.map((item) => item.id === project.id ? { ...item, name: project.name, series } : item);
  const idx = options.findIndex((item) => item.id === project.id);
  const prev = idx > 0 ? options[idx - 1] : undefined;
  const next = idx >= 0 && idx < options.length - 1 ? options[idx + 1] : undefined;

  return (
    <div className="episodeQuickSwitch" role="region" aria-label="同项目视频快捷切换">
      <div className="episodeQuickHead">
        <span className="episodeSeriesName" title={series.name}>{series.name}</span>
        <span className="episodeQuickCount">{idx >= 0 ? `${idx + 1}/${options.length}` : `${options.length} 条`}</span>
      </div>
      <div className="episodeQuickControls">
        <button type="button" className="icon" title={prev ? `上一条：${prev.name}` : '已是第一条'} aria-label="上一条"
          disabled={!prev} onClick={() => prev && onSwitch(prev.id)}>‹</button>
        <select aria-label="切换本项目视频" value={project.id} onChange={(ev) => onSwitch(ev.target.value)}>
          {options.map((item) => (
            <option key={item.id} value={item.id}>{formatEpisodeOption(item, series.name)}</option>
          ))}
        </select>
        <button type="button" className="icon" title={next ? `下一条：${next.name}` : '已是最后一条'} aria-label="下一条"
          disabled={!next} onClick={() => next && onSwitch(next.id)}>›</button>
      </div>
    </div>
  );
}

const TIP_3D_KEY = 'vmaker.cut.3dTipDismissed';

export function Cut({ e, inspectorDraft, onMedia, onSwitchProject, cut3dHint }: {
  e: Editor;
  inspectorDraft: React.MutableRefObject<InspectorDraft | undefined>;
  onMedia: (id: string) => void;
  onSwitchProject?: (id: string) => void;
  cut3dHint?: { openObjects?: boolean; seq: number } | null;
}) {
  const shots = e.project.shots;
  const at = locate(shots, e.frame);
  const shot = shots[at.index];
  const total = totalFrames(shots);
  const { muted, toggleMute, error: narrationError } = useNarration(e);
  const narrationState = voiceState(shot);
  const [region, setRegion] = useState<Region | null>(null);
  const [loop, setLoop] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [regionMode, setRegionMode] = useState(false);
  const [draft, setDraft] = useState<Box | null>(null);
  const [tipDismissed, setTipDismissed] = useState<boolean>(() => {
    try { return window.localStorage.getItem(TIP_3D_KEY) === '1'; } catch { return false; }
  });
  const dismiss3dTip = useCallback(() => {
    setTipDismissed(true);
    try { window.localStorage.setItem(TIP_3D_KEY, '1'); } catch {}
  }, []);
  const text = useTextTools(e, shot, setRegionMode);
  const motion = useMotionControl(e, shot, at.local, !!text.panel || regionMode || focusMode, () => {
    setLoop(false);
    e.setFrame(e.frame - at.local + Math.max(0, shot.frames - (shot.motion?.transition?.frames ?? 0) - 12));
    e.setPlaying(true);
  });
  const [sceneGroup, group] = useState<Set<string>>();
  const [marquee, mark] = useState<Marquee>();
  const src = shot.placed.animation?.id;
  const selection = marquee?.shot === shot.id && marquee.local === at.local && marquee.src === src ? marquee : undefined;
  const inspecting = !!sceneGroup && !focusMode && !text.panel && !motion.panel;
  const browsing = inspecting && !e.playing;
  const previewRef = useRef<HTMLCanvasElement>(null);
  const actionEnd = useRef<number>();
  const models = useModelControl(e, shot, at.local, previewRef, browsing, selection, model => {
    const start = e.frame - at.local;
    actionEnd.current = start + model.end;
    e.setFrame(start + model.start);
    e.setPlaying(true);
  });
  const selectMotion = (target: string | null) => {
    models.clear();
    if (target) {
      e.setPlaying(false);
      text.clear();
      setRegionMode(false);
      setFocusMode(false);
    }
    motion.select(target);
  };
  const [command, compose] = useState('');
  const drawing = browsing && !!src && !shot.placed.animation?.live && !models.pending && !models.atlas && !shot.models3d?.length;
  const closeObjects = () => { group(undefined); mark(undefined); compose(''); models.clear(); };
  const openObjects = (ids: Set<string>, box?: Box) => {
    models.clear();
    mark(box && { ...box, shot: shot.id, src, local: at.local });
    text.clear();
    motion.select(null);
    setFocusMode(false);
    setRegionMode(false);
    setRegion(null);
    e.setPlaying(false);
    group(ids);
  };
  useEffect(() => {
    if (marquee && !selection) mark(undefined);
    if (sceneGroup && !sceneGroup.has(shot.id)) group(new Set([shot.id]));
  }, [marquee, selection, shot.id, sceneGroup]);
  function objectTab(open: boolean) {
    setRegionMode(false);
    if (!open) closeObjects();
    else if (!browsing) openObjects(new Set([shot.id]));
  }
  const preview = text.panel ? text.preview : motion.panel ? motion.preview : models.preview;
  const eRef = useRef(e); eRef.current = e;
  const loopRef = useRef(loop); loopRef.current = loop;
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ objects: boolean; pointerId: number; start: { x: number; y: number }; rect: DOMRect; id: string; local: number } | null>(null);
  const togglePlay = useCallback(() => {
    const cur = eRef.current;
    if (cur.playing) { cur.setPlaying(false); return; }
    const all = totalFrames(cur.project.shots);
    if (!loopRef.current && cur.frame >= all - 1) cur.setFrame(0);
    cur.setPlaying(true);
  }, []);
  const stepFrame = useCallback((delta: number) => {
    const cur = eRef.current;
    cur.setPlaying(false);
    const all = totalFrames(cur.project.shots);
    cur.setFrame(Math.max(0, Math.min(all - 1, cur.frame + delta)));
  }, []);
  const jumpShot = useCallback((dir: number) => {
    const cur = eRef.current;
    cur.setPlaying(false);
    const list = cur.project.shots;
    const index = locate(list, cur.frame).index;
    const target = Math.max(0, Math.min(list.length - 1, index + dir));
    cur.setFrame(layout(list)[target].start);
  }, []);
  const selectShot = useCallback((index: number) => {
    const cur = eRef.current;
    cur.setPlaying(false);
    const list = cur.project.shots;
    const bounds = layout(list)[index];
    if (bounds) cur.setFrame(bounds.start + Math.floor(list[index].frames / 2));
  }, []);
  const objects: SegmentSelection = {
    ids: sceneGroup?.has(shot.id) ? sceneGroup : new Set([shot.id]),
    toggle(index, range) {
      if (!shots[index].placed.animation) return;
      const ids = new Set(objects.ids);
      if (!shot.placed.animation) ids.delete(shot.id);
      if (range) {
        for (const item of shots.slice(Math.min(at.index, index), Math.max(at.index, index) + 1)) {
          if (item.placed.animation) ids.add(item.id);
        }
      } else if (ids.has(shots[index].id) && ids.size > 1) ids.delete(shots[index].id);
      else ids.add(shots[index].id);
      if (!ids.has(shot.id)) selectShot(shots.findIndex(item => ids.has(item.id)));
      openObjects(ids);
    },
  };
  // 按真实时间推进播放，不依赖 rAF 回调次数
  useEffect(() => {
    if (!e.playing) { actionEnd.current = undefined; return; }
    const cur = eRef.current;
    const startFrame = cur.frame;
    const list = cur.project.shots;
    const bounds = layout(list)[locate(list, startFrame).index];
    const startTime = performance.now();
    let lastWritten = startFrame;
    let raf = 0;
    const tick = (now: number) => {
      const latest = eRef.current;
      if (!latest.playing) return;
      const elapsed = Math.max(0, Math.floor(((now - startTime) * FPS) / 1000));
      let target: number;
      if (loop && actionEnd.current === undefined) {
        const span = Math.max(1, bounds.end - bounds.start);
        target = bounds.start + ((startFrame - bounds.start + elapsed) % span);
      } else {
        const all = Math.min(totalFrames(latest.project.shots), actionEnd.current ?? Infinity);
        target = startFrame + elapsed;
        if (target >= all) {
          target = all - 1;
          if (lastWritten !== target) latest.setFrame(target, 'playback');
          latest.setPlaying(false);
          return;
        }
      }
      if (lastWritten !== target) { lastWritten = target; latest.setFrame(target, 'playback'); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [e.playing, loop]);
  useEffect(() => () => { if (eRef.current.playing) eRef.current.setPlaying(false); }, []);
  // 任意弹窗打开时暂停
  useEffect(() => {
    const check = () => {
      if (eRef.current.playing && document.querySelector('dialog[open]')) eRef.current.setPlaying(false);
    };
    const mo = new MutationObserver(check);
    mo.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
    check();
    return () => mo.disconnect();
  }, []);
  useEffect(() => {
    const canvas = previewRef.current;
    return () => { if (canvas) { window.clearMotion(canvas); window.clearMediaShot?.(canvas); } };
  }, []);
  useEffect(() => {
    const canvas = previewRef.current;
    if (!canvas) return;
    let current = true;
    Promise.resolve(draw(canvas, preview, at.local, preview.placed, e.playing, shots[at.index - 1], shots[at.index + 1])).then(() => {
      if (current) models.redraw();
    }).catch(() => {
      if (current) {
        models.redraw(true);
        eRef.current.setPlaying(false);
      }
    });
    return () => { current = false; };
  }, [preview, shots, at.index, at.local, e.playing]);
  // 文字热区随当前镜头 art 切换
  useEffect(() => {
    document.body.classList.toggle('type-project', shot.art === 'type');
    return () => { document.body.classList.remove('type-project'); };
  }, [shot.art]);
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (document.querySelector('dialog[open]')) return;
      if (isEditableTarget(ev.target) || isEditableTarget(document.activeElement)) return;
      if (ev.key === ' ' || ev.code === 'Space') {
        if (ev.target instanceof Element && ev.target.closest('button')) return;
        ev.preventDefault();
        if (!ev.repeat) togglePlay();
        return;
      }
      if (ev.key === 'ArrowLeft') { ev.preventDefault(); stepFrame(-1); }
      else if (ev.key === 'ArrowRight') { ev.preventDefault(); stepFrame(1); }
    };
    const onDown = (ev: PointerEvent) => {
      const target = ev.target;
      if (target instanceof Element && target.closest('#timelineTrack') && eRef.current.playing) eRef.current.setPlaying(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [togglePlay, stepFrame]);
  const onStagePointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (drawing || ev.button !== 0 || !ev.isPrimary || (ev.target as Element).closest('.motionHandle')) return;
    const objects = !regionMode && !browsing && !ev.ctrlKey && !ev.metaKey;
    if (objects && (ev.pointerType === 'touch' || (!shot.placed.animation && !shot.models3d?.length) || ev.target !== previewRef.current ||
      e.playing || text.panel || motion.panel || focusMode || ev.altKey)) return;
    const stage = stageRef.current;
    if (!stage) return;
    ev.preventDefault();
    text.clear();
    motion.select(null);
    const cur = eRef.current;
    if (cur.playing) cur.setPlaying(false);
    const rect = stage.getBoundingClientRect();
    const pos = pointPct(ev, rect);
    const loc = locate(cur.project.shots, cur.frame);
    dragRef.current = { objects, pointerId: ev.pointerId, start: pos, rect, id: cur.project.shots[loc.index].id, local: loc.local };
    stage.setPointerCapture(ev.pointerId);
    setDraft({ x: pos.x, y: pos.y, w: 0, h: 0 });
  };
  const onStagePointerMove = (ev: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== ev.pointerId) return;
    setDraft(boxFrom(drag.start, pointPct(ev, drag.rect)));
  };
  const finishPointer = (ev: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== ev.pointerId) return;
    const box = boxFrom(drag.start, pointPct(ev, drag.rect));
    dragRef.current = null;
    const stage = stageRef.current;
    if (stage?.hasPointerCapture(ev.pointerId)) stage.releasePointerCapture(ev.pointerId);
    setDraft(null);
    if (!commit || drag.id !== shot.id || drag.local !== at.local) return;
    if (shot.placed.animation?.live || models.atlas || shot.models3d?.length || (shot.placed.animation && box.w >= .5 && box.h >= .5)) {
      openObjects(new Set([shot.id]), box);
      return;
    }
    if (box.w < 0.5 || box.h < 0.5) {
      if (!box.w && !box.h) setRegion(null);
      return;
    }
    if (!drag.objects) {
      closeObjects();
      setRegion({ id: drag.id, local: drag.local, ...box });
    }
  };
  const onStageLostCapture = () => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDraft(null);
  };
  const activeRegion = !drawing && !text.panel && !motion.panel && region && region.id === shot.id ? region : null;
  const box: Box | null = draft ?? activeRegion;
  const boxStyle = box ? { left: `${box.x}%`, top: `${box.y}%`, width: `${box.w}%`, height: `${box.h}%` } : undefined;
  const stageClass = [regionMode || browsing || draft ? 'selecting' : '', shot.placed.image || shot.placed.animation ? 'with-image' : ''].filter(Boolean).join(' ') || undefined;
  const statusByState: Record<ReturnType<typeof voiceState>, { tone: string; text: string }> = {
    none: { tone: 'none', text: muted ? '本镜未配音 · 预览已静音' : e.project.sounds?.length ? '本镜未配音 · 已添加音轨' : '本镜未配音 · 预览静音' },
    stale: { tone: 'warn', text: '配音已过期：上片正文已修改，请重新配音' },
    short: { tone: 'warn', text: '镜头短于配音，请延长本镜或重新配音' },
    ready: { tone: 'ready', text: muted ? '配音已就绪 · 预览已静音' : '配音已就绪 · 预览带声音' },
  };
  const narrationStatus = narrationError ? { tone: 'error', text: `配音异常：${narrationError}` } : statusByState[narrationState];
  const objectPanel = inspecting && (browsing || models.panel) ? <>
    <AddCharacter full={(shot.models3d?.length ?? 0) >= MAX_MODELS_PER_SHOT} add={models.addCharacter} />
    {drawing ? <ObjectPanel key={[shot.id, src, at.local, sourceFrame(shot, at.local)].join('/')} e={e} current={at.index} local={at.local}
          stage={stageRef} marquee={selection} scope={objects} close={closeObjects} command={command} compose={compose}
          fallback={selection && (() => {
            closeObjects();
            setRegionMode(true);
            const { x, y, w, h } = selection;
            setRegion({ id: shot.id, local: at.local, x, y, w, h });
          })}
          all={all => group(new Set(all ? shots.filter(s => s.placed.animation).map(s => s.id) : [shot.id]))} />
      : models.panel || <p className="modelHint">{models.hint}</p>}
  </> : null;
  useEffect(() => {
    if (!cut3dHint) return;
    if (cut3dHint.openObjects) {
      objectTab(true);
      dismiss3dTip();
    } else {
      setTipDismissed(false);
    }
  }, [cut3dHint?.seq]);
  // 小屏打开对象工具时，若面板已被布局移到视口外，就近滚动到工具区；不改变桌面布局与页签。
  const objectPanelOpen = Boolean(objectPanel);
  const objectPanelShown = useRef(false);
  useEffect(() => {
    if (!objectPanelOpen) { objectPanelShown.current = false; return; }
    if (objectPanelShown.current) return;
    objectPanelShown.current = true;
    if (!window.matchMedia?.('(max-width: 860px)').matches) return;
    requestAnimationFrame(() => {
      const inspector = document.querySelector<HTMLElement>('#cutView .inspector');
      const main = inspector?.closest<HTMLElement>('main');
      if (!inspector || !main) return;
      const rect = inspector.getBoundingClientRect();
      const bounds = main.getBoundingClientRect();
      if (rect.top < bounds.top || rect.top > bounds.bottom - 120) {
        inspector.scrollIntoView?.({ block: 'start' });
      }
    });
  }, [objectPanelOpen]);
  const show3dEditTip = Boolean(shot.placed.animation && !objectPanel && !focusMode && !tipDismissed);

  return (
    <>
      <section id="cutView" className={`view${drawing ? ' objectMode' : ''}${focusMode ? ' focusMode' : ''}${text.panel ? ' hasText' : (motion.panel || objectPanel) ? ' hasMotion' : ''}`} aria-label="编辑台">
        <aside className="shots">
          <EpisodeQuickSwitch project={e.project} onSwitch={onSwitchProject} />
          <h2 className="sideHeading"><Icon name="list" />分镜<span className="count">{shots.length}</span></h2>
          <div id="shotList">
            {shots.map((item, i) => (
              <ShotItem key={item.id} shot={item} index={i} active={i === at.index} onSelect={selectShot} objects={drawing ? objects : undefined} />
            ))}
          </div>
          <button type="button" id="toBoard" className="minor" onClick={() => e.setView('board')}>
            <Icon name="board" />挑选素材
            <svg className="endIcon"><use href="#i-arrow" /></svg>
          </button>
        </aside>
        <section className="viewer" aria-label="镜头预览">
          <div className="stageHeading">
            <h1 id="shotName">{shot.placed.title}</h1>
            <div className="stageActions">
              {(shot.placed.animation || !!shot.models3d?.length) && <button type="button" id="editObjects" title="点选或框选三维对象。暂停时也可在画面空白处直接拖框" aria-pressed={!!objectPanel}
                onClick={() => objectTab(!objectPanel)}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10" /></svg>
                对象
              </button>}
              <button type="button" id="regionMode" aria-label="框选" title="框选画面" aria-pressed={regionMode}
                onClick={() => { text.clear(); motion.select(null); closeObjects(); setRegionMode((v) => !v); }}>
                <Icon name="region" /><span className="cutActionText">框选</span>
              </button>
              <span className="divider"></span>
              <button type="button" id="editTitle" aria-label="改字" title="修改所选文字，未选时修改标题" onClick={text.edit}>
                <Icon name="text" /><span className="cutActionText">改字</span>
              </button>
              <button type="button" id="addText" onClick={text.add}>
                <Icon name="plus" /><span>添加文字</span>
              </button>
              <button type="button" id="cutMedia" className="aiMediaButton" title="为当前镜头生成 AI 画面或配音" aria-label="AI 制作" onClick={() => onMedia(shot.id)}>
                <SparkIcon /><span>AI 制作</span>
              </button>
            </div>
          </div>
          <div className="stage">
            <div id="stageWrap" ref={stageRef} className={stageClass}
              onPointerDown={onStagePointerDown} onPointerMove={onStagePointerMove}
              onPointerUp={(ev) => finishPointer(ev, true)} onPointerCancel={(ev) => finishPointer(ev, false)}
              onLostPointerCapture={onStageLostCapture}>
              <canvas id="preview" ref={previewRef} width={1280} height={720} aria-label="当前视频画面" onClick={text.clear} />
              {!drawing && text.hits}
              {motion.handle}
              {models.outline}
              <div id="regionBox" hidden={!box} style={boxStyle} />
            </div>
          </div>
          <div className={`narrationBar ${narrationStatus.tone}`} role={narrationError ? 'alert' : 'status'} aria-live="polite">
            <span className="narrationDot" aria-hidden="true" />
            <span className="narrationText">{narrationStatus.text}</span>
            {show3dEditTip && (
              <span className="edit3dTip">
                <span>✨ 3D 可编辑：点「对象」或在暂停画面拖框修改建模</span>
                <button type="button" className="edit3dTipAction" onClick={() => { objectTab(true); dismiss3dTip(); }}>
                  编辑 3D
                </button>
                <button type="button" className="edit3dTipClose" aria-label="关闭 3D 编辑提示" onClick={dismiss3dTip}>×</button>
              </span>
            )}
          </div>
          <div className="transport">
            <output id="timecode" aria-live="off">{format(e.frame)} / {format(total)}</output>
            <div className="playControls">
              <button type="button" id="prev" className="icon" title="上一镜头" aria-label="上一镜头" onClick={() => jumpShot(-1)}>
                <Icon name="prev" />
              </button>
              <button type="button" id="play" className="icon" title="播放或暂停" aria-label="播放或暂停"
                aria-pressed={e.playing} onClick={togglePlay}>
                <span className="playIcon" hidden={e.playing}><Icon name="play" /></span>
                <span className="pauseIcon" hidden={!e.playing}><Icon name="pause" /></span>
              </button>
              <button type="button" id="next" className="icon" title="下一镜头" aria-label="下一镜头" onClick={() => jumpShot(1)}>
                <Icon name="next" />
              </button>
            </div>
            <div className="playOptions">
              <button type="button" id="mute" className="muteToggle" title={muted ? '取消静音预览' : '静音预览'} aria-label={muted ? '取消静音预览' : '静音预览'} aria-pressed={muted} onClick={toggleMute}>
                <MuteIcon muted={muted} /><span className="muteText">{muted ? '已静音' : '有声'}</span>
              </button>
              <button type="button" id="loop" className="icon" title="循环本镜头" aria-label="循环本镜头"
                aria-pressed={loop} onClick={() => setLoop((v) => !v)}>
                <Icon name="repeat" />
              </button>
              <button type="button" id="focus" className="icon" title="切换专注模式" aria-label="切换专注模式" aria-pressed={focusMode} onClick={() => setFocusMode((v) => !v)}>
                <svg className="expand"><use href="#i-full" /></svg>
                <svg className="shrink"><use href="#i-restore" /></svg>
              </button>
            </div>
          </div>
        </section>
        <Inspector e={e} draft={inspectorDraft} region={region} setRegion={setRegion} textPanel={text.panel}
          objectPanel={objectPanel} onObjectTab={objectTab}
          motionPanel={motion.panel} onMotionTab={open => selectMotion(open ? 'main' : null)}
          onTextTab={(open) => open ? text.selectCaption(shot.id) : text.clear()} />
        <Timeline e={e} objects={objects} editingObjects={drawing} onSelectCaption={text.selectCaption} onSelectLetter={text.select} onSelectMotion={selectMotion}
          soundTools={<SoundTools e={e} muted={muted} />} />
        <CutResize />
      </section>
      {text.dialog}
      {models.dialog}
    </>
  );
}
