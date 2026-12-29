import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import './CutResize.css';

const storageKey = 'vmaker.v5.cut.panels';
const panels = ['rail', 'side', 'timeline'] as const;
type Panel = typeof panels[number];
type Sizes = Partial<Record<Panel, number>>;
type Defaults = Required<Sizes> & { width: number; height: number; objectMode: boolean };
const names = { rail: '分镜栏宽度', side: '右侧栏宽度', timeline: '时间线高度' };

function loadSizes(): Sizes {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    const sizes: Sizes = {};
    for (const key of panels) if (Number.isFinite(saved?.[key])) sizes[key] = saved[key];
    return sizes;
  } catch {
    return {};
  }
}

function limits(min: number, max: number, size: number) {
  return { min, max, value: Math.max(min, Math.min(max, Math.round(size))) };
}

function measureDefaults(view: HTMLElement): Defaults | undefined {
  view.removeAttribute('data-custom-timeline');
  for (const key of panels) view.style.removeProperty('--' + key);
  const { clientWidth: width, clientHeight: height } = view;
  if (width <= 960 || height < 520 || view.classList.contains('focusMode') || document.fullscreenElement) return;

  // 从现有网格获取默认值，保留不同窗口、对象面板和扩展轨道的布局。
  const viewer = view.querySelector<HTMLElement>('.viewer')!;
  const timeline = view.querySelector<HTMLElement>('.timeline')!;
  const left = viewer.offsetLeft;
  const right = width - left - viewer.offsetWidth;
  return { width, height, rail: left, side: right, timeline: timeline.offsetHeight,
    objectMode: view.classList.contains('objectMode') };
}

function fit(defaults: Defaults, saved: Sizes) {
  const { width, height, rail: left, side: right } = defaults;
  const available = Math.max(left + right, width - 500);
  const sideMin = Math.min(defaults.objectMode ? 315 : 292, right);
  const rail = limits(156, Math.min(440, available - (saved.side === undefined ? right : sideMin)), saved.rail ?? left);
  const side = limits(sideMin, Math.min(640, available - rail.value), saved.side ?? right);
  rail.max = Math.min(440, available - side.value);
  const timeline = limits(Math.min(defaults.timeline, 180), Math.max(defaults.timeline, height - 335),
    saved.timeline ?? defaults.timeline);
  return { rail, side, timeline };
}

function persist(value: Sizes) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    // 禁用存储时仍保留当前编辑台内的设置。
  }
}

function coordinate(event: PointerEvent, key: Panel) {
  return key === 'timeline' ? -event.clientY : key === 'rail' ? event.clientX : -event.clientX;
}

export function CutResize() {
  const host = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState(loadSizes);
  const [defaults, setDefaults] = useState<Defaults>();
  const bounds = defaults && fit(defaults, sizes);
  const drag = useRef<{ key: Panel; pointer: number; offset: number; before: Sizes }>();
  const [active, setActive] = useState<Panel>();

  useLayoutEffect(() => {
    const view = host.current!.parentElement!;
    const timeline = view.querySelector<HTMLElement>('.timeline')!;
    function measure() {
      setDefaults(measureDefaults(view));
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    const changes = new MutationObserver(measure);
    changes.observe(view, { attributeFilter: ['class'] });
    changes.observe(timeline, { attributeFilter: ['class', 'style'] });
    document.addEventListener('fullscreenchange', measure);
    return () => {
      observer.disconnect();
      changes.disconnect();
      document.removeEventListener('fullscreenchange', measure);
    };
  }, []);

  useLayoutEffect(() => {
    if (!bounds) {
      drag.current = undefined;
      setActive(undefined);
      return;
    }
    const view = host.current!.parentElement!;
    view.toggleAttribute('data-custom-timeline', sizes.timeline !== undefined);
    for (const key of panels) {
      if (sizes[key] === undefined) view.style.removeProperty('--' + key);
      else view.style.setProperty('--' + key, bounds[key].value + 'px');
    }
  }, [defaults, sizes]);

  function apply(next: Sizes, save = true) {
    setSizes(next);
    if (save) persist(next);
  }

  function reset(key: Panel) {
    const next = { ...sizes };
    delete next[key];
    apply(next);
  }

  function resize(key: Panel, size: number, save = true) {
    const { min, max } = bounds![key];
    const next = limits(min, max, size).value;
    if (next !== bounds![key].value) apply({ ...sizes, [key]: next }, save);
  }

  function onKey(event: KeyboardEvent, key: Panel) {
    const { min, max, value } = bounds![key];
    const step = event.shiftKey ? 1 : 12;
    const forward = key === 'timeline' ? 'ArrowUp' : key === 'rail' ? 'ArrowRight' : 'ArrowLeft';
    const back = key === 'timeline' ? 'ArrowDown' : key === 'rail' ? 'ArrowLeft' : 'ArrowRight';
    if (event.key === forward || event.key === back) resize(key, value + (event.key === forward ? step : -step));
    else if (event.key === 'Home' || event.key === 'End') resize(key, event.key === 'Home' ? min : max);
    else if (event.key === 'Enter') reset(key);
    else if (event.key === 'Escape' && drag.current) {
      apply(drag.current.before);
      drag.current = undefined;
      setActive(undefined);
    } else if (!event.key.startsWith('Arrow')) return;
    event.preventDefault();
    event.stopPropagation();
  }

  return <div className="cutResizers" ref={host}>
    {bounds && panels.map(key => <div key={key} role="separator" tabIndex={0}
      data-resize={key} data-dragging={active === key || undefined}
      aria-orientation={key === 'timeline' ? 'horizontal' : 'vertical'}
      aria-label={names[key] + '，方向键调节，回车重置'}
      aria-valuemin={bounds[key].min} aria-valuemax={bounds[key].max} aria-valuenow={bounds[key].value}
      aria-valuetext={bounds[key].value + ' 像素'} title={'拖动调节' + names[key] + '，双击重置'}
      onKeyDown={event => onKey(event, key)} onDoubleClick={() => reset(key)}
      onPointerDown={event => {
        if (drag.current || !event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { key, pointer: event.pointerId, offset: coordinate(event, key) - bounds[key].value, before: sizes };
        setActive(key);
      }}
      onPointerMove={event => {
        if (drag.current?.pointer === event.pointerId) resize(key, coordinate(event, key) - drag.current.offset, false);
      }}
      onPointerCancel={event => {
        if (drag.current?.pointer !== event.pointerId) return;
        apply(drag.current.before);
        drag.current = undefined;
        setActive(undefined);
      }}
      onLostPointerCapture={event => {
        if (drag.current?.pointer !== event.pointerId) return;
        drag.current = undefined;
        setActive(undefined);
        persist(sizes);
      }}
    />)}
  </div>;
}
