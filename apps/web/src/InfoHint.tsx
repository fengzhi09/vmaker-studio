import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import './InfoHint.css';

type PopoverMode = 'command' | 'popovertarget' | 'manual';

function detectPopoverMode(): PopoverMode {
  if (typeof window === 'undefined' || typeof document === 'undefined') return 'manual';
  const hasPopover = typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;
  if (!hasPopover) return 'manual';
  const hasCommand = typeof HTMLButtonElement !== 'undefined' && 'commandForElement' in HTMLButtonElement.prototype;
  return hasCommand ? 'command' : 'popovertarget';
}

type PopoverPosition = { top: number; left: number; width: number; maxHeight: number };

export function InfoHint({
  label,
  id,
  children,
  className,
}: {
  label: string;
  id?: string;
  children: React.ReactNode;
  className?: string;
}) {
  const reactId = useId();
  const panelId = 'info-hint-' + reactId.replace(/[^a-zA-Z0-9_-]/g, '');
  const [mode] = useState<PopoverMode>(detectPopoverMode);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<PopoverPosition | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const place = useCallback(() => {
    const button = buttonRef.current;
    const panel = panelRef.current;
    if (!button || !panel || typeof window === 'undefined') return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 8;
    const gap = 8;
    const width = Math.min(340, Math.max(200, vw - pad * 2));
    panel.style.width = width + 'px';
    panel.style.maxHeight = (vh - pad * 2) + 'px';
    const rect = button.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const height = Math.min(panelRect.height || 0, vh - pad * 2);
    let left = rect.left + rect.width / 2 - width / 2;
    left = Math.max(pad, Math.min(left, vw - width - pad));
    const below = rect.bottom + gap;
    const above = rect.top - gap - height;
    const fitsBelow = below + height <= vh - pad;
    const fitsAbove = above >= pad;
    let top: number;
    if (fitsBelow || (!fitsAbove && vh - rect.bottom >= rect.top)) {
      top = fitsBelow ? below : Math.max(pad, vh - pad - height);
    } else {
      top = Math.max(pad, above);
    }
    const roundedTop = Math.round(top);
    const roundedLeft = Math.round(left);
    // Apply before React re-render so the very first painted frame is already on-screen.
    panel.style.top = roundedTop + 'px';
    panel.style.left = roundedLeft + 'px';
    panel.style.maxHeight = (vh - pad * 2) + 'px';
    setPos({ top: roundedTop, left: roundedLeft, width, maxHeight: vh - pad * 2 });
  }, []);

  const close = useCallback(() => {
    const panel = panelRef.current;
    if (mode === 'manual') {
      setOpen(false);
      buttonRef.current?.focus();
      return;
    }
    if (panel && panel.matches(':popover-open')) {
      try { panel.hidePopover(); } catch { /* already closed */ }
    }
    setOpen(false);
  }, [mode]);

  useEffect(() => {
    if (mode === 'manual') return;
    const panel = panelRef.current;
    if (!panel) return;
    const onBeforeToggle = (ev: Event) => {
      const next = (ev as Event & { newState?: string }).newState;
      if (next !== 'open') return;
      const prevDisplay = panel.style.display;
      const prevVisibility = panel.style.visibility;
      panel.style.display = 'block';
      panel.style.visibility = 'hidden';
      place();
      panel.style.display = prevDisplay;
      panel.style.visibility = prevVisibility;
    };
    const onToggle = (ev: Event) => {
      const state = (ev as Event & { newState?: string }).newState;
      let isOpen = state === 'open';
      if (state === undefined) {
        try { isOpen = panel.matches(':popover-open'); } catch { isOpen = false; }
      }
      setOpen(isOpen);
      if (isOpen) {
        place();
        requestAnimationFrame(place);
      } else {
        setPos(null);
      }
    };
    panel.addEventListener('beforetoggle', onBeforeToggle);
    panel.addEventListener('toggle', onToggle);
    return () => {
      panel.removeEventListener('beforetoggle', onBeforeToggle);
      panel.removeEventListener('toggle', onToggle);
    };
  }, [mode, place]);

  useLayoutEffect(() => {
    if (mode === 'manual' && open) place();
  }, [mode, open, place]);

  useEffect(() => {
    if (!open) return;
    const onResize = () => place();
    const onPointerDown = (ev: PointerEvent) => {
      if (mode !== 'manual') return;
      const target = ev.target as Node | null;
      if (target && (panelRef.current?.contains(target) || buttonRef.current?.contains(target))) return;
      close();
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
      close();
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, mode, place, close]);

  const invokerAttrs: Record<string, string> =
    mode === 'command'
      ? { commandfor: panelId, command: 'toggle-popover' }
      : mode === 'popovertarget'
        ? { popovertarget: panelId }
        : {};
  const panelAttrs: Record<string, string> = mode === 'manual' ? {} : { popover: 'auto' };

  return (
    <span className={'infoHint' + (className ? ' ' + className : '')}>
      <button
        ref={buttonRef}
        type="button"
        className="infoHintButton"
        aria-label={label}
        aria-expanded={open}
        aria-controls={panelId}
        {...invokerAttrs}
        onClick={
          mode === 'manual'
            ? () => {
                const next = !open;
                setOpen(next);
                if (next) {
                  place();
                  requestAnimationFrame(place);
                } else {
                  setPos(null);
                }
              }
            : undefined
        }
      >
        <svg className="infoHintIcon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
          <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1" />
          <circle cx="8" cy="4.9" r="0.85" fill="currentColor" />
          <path d="M8 7.1v4.1" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
        </svg>
      </button>
      <div
        ref={panelRef}
        id={panelId}
        className="infoHintPanel"
        {...panelAttrs}
        hidden={mode === 'manual' ? !open : undefined}
        style={pos ? { top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight } : undefined}
        onKeyDown={(ev) => {
          if (ev.key !== 'Escape') return;
          ev.preventDefault();
          ev.stopPropagation();
          close();
        }}
      >
        <div className="infoHintContent" {...(id ? { id } : {})}>{children}</div>
      </div>
    </span>
  );
}
