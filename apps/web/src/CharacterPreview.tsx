import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import type { CharacterDesign } from '@vmaker/shared';
import { characterActions, rideAction, type ModelActionOption } from '../model-actions';
import { MotionReview, reviewScope } from './MotionReview';
import { errorText } from './projectUtils';
import { Icon } from './ui';
import './CharacterPreview.css';

type Draw = ((seconds: number, angle: number, measure?: boolean) => void | number[]) & { actions?: ModelActionOption[] };
declare global {
  interface Window {
    openCharacter(canvas: HTMLCanvasElement, src: string, signal: AbortSignal): Promise<Draw>;
  }
}

// 回退到 Blender 的六段动作与本机骑行；实际模型附带动作时以绘制函数返回的清单为准。
const fallbackActions: ModelActionOption[] = [...characterActions, rideAction];
const fps = 24;
const actionMemoryPrefix = 'vmaker.characterPreview.action.v1:';
const actionMemory = new Map<string, string>();
type PreviewPage = 'settings' | 'preview' | 'report' | 'repair';
type PageTab = { key: PreviewPage; label: string };
type InitialPage = 'preview' | 'report' | 'repair';

// 只记住用户明确选过的动作；恢复时仍以当前模型 draw.actions 中的真实动作清单为准。
function rememberedAction(src: string): string | undefined {
  const cached = actionMemory.get(src);
  if (cached) return cached;
  try {
    if (typeof localStorage === 'undefined') return;
    const stored = localStorage.getItem(actionMemoryPrefix + src);
    if (stored && stored.length <= 80) {
      actionMemory.set(src, stored);
      return stored;
    }
  } catch {
    // 本地存储不可用时只在本次会话内记住动作。
  }
  return;
}

function rememberAction(src: string, key: string) {
  if (!key) return;
  actionMemory.delete(src);
  actionMemory.set(src, key);
  if (actionMemory.size > 32) {
    const oldest = actionMemory.keys().next().value;
    if (oldest !== undefined) actionMemory.delete(oldest);
  }
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(actionMemoryPrefix + src, key);
  } catch {
    // 本地存储不可用时只在本次会话内记住动作。
  }
}

function abortError(): Error {
  const err = new Error('请求已取消');
  err.name = 'AbortError';
  return err;
}

// 切页和定位只重置所属弹窗，不滚动背景页面。
function scrollDialogTop(node: HTMLElement | null | undefined) {
  const dialog = node?.closest('dialog');
  if (!dialog) return;
  dialog.scrollTop = 0;
  dialog.scrollLeft = 0;
}

export function CharacterPreview({ src, design, projectId, children, settingsLabel = '人物设定', startOnSettings = false, initialPage }: {
  src: string; design?: CharacterDesign; projectId?: string;
  children?: ReactNode; settingsLabel?: string; startOnSettings?: boolean;
  initialPage?: InitialPage;
}) {
  const id = useId();
  const tabsId = useId();
  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [draw, setDraw] = useState<Draw>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const [action, select] = useState(0);
  const [frame, seek] = useState(0);
  const [angle, rotate] = useState(0);
  const [startFrame, play] = useState<number>();
  const [reviewing, setReviewing] = useState(false);
  const [work, setWork] = useState<'report' | 'repair' | null>(null);
  const hasSettings = Boolean(children);
  // initialPage 优先于 startOnSettings，便于从素材卡片直达检查或修复页签。
  const homePage: PreviewPage = initialPage ?? (hasSettings && startOnSettings ? 'settings' : 'preview');
  const [page, setPage] = useState<PreviewPage>(homePage);
  const homeRef = useRef(homePage);
  homeRef.current = homePage;
  // 默认停在模型编辑时不调用 openCharacter；首次进入其它页签才加载并保持挂载。
  const [loadSrc, setLoadSrc] = useState<string | null>(() => homePage === 'settings' ? null : src);
  const initialRef = useRef(initialPage);
  const tabRefs = useRef<Partial<Record<PreviewPage, HTMLButtonElement | null>>>({});
  const revision = useRef(0);
  const actionPicked = useRef<string | undefined>(undefined);
  const previousPage = useRef<PreviewPage>(homePage === 'settings' ? 'settings' : homePage);
  const playing = startFrame !== undefined;
  const modelActions = draw?.actions;
  const actions = modelActions?.length ? modelActions : fallbackActions;
  const active = Math.min(action, actions.length - 1);
  const activeKey = actions[active].key;
  const crouch = actions.findIndex(item => item.key === 'crouch');
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  const frames = Math.max(1, Math.round(actions[active].duration * fps));
  const at = Math.min(frame, frames - 1);
  const shownPage: PreviewPage = page === 'settings' && !hasSettings ? 'preview' : page;
  const checking = reviewing || work === 'report';
  const repairing = work === 'repair';
  const taskBusy = checking || repairing;
  const tabs: PageTab[] = [
    ...(hasSettings ? [{ key: 'settings' as const, label: settingsLabel }] : []),
    { key: 'preview', label: '动作预览' },
    { key: 'report', label: '检查报告' },
    { key: 'repair', label: '修复版本' },
  ];

  useEffect(() => {
    setError('');
    setDraw(undefined);
    setReviewing(false);
    setWork(null);
    setPage(homeRef.current);
    select(0);
    seek(0);
    rotate(0);
    play(undefined);
    actionPicked.current = undefined;
    setLoadSrc(homeRef.current === 'settings' ? null : src);
  }, [src]);

  useEffect(() => {
    if (initialRef.current === initialPage) return;
    initialRef.current = initialPage;
    if (!initialPage) return;
    if (initialPage !== 'preview') play(undefined);
    setLoadSrc(src);
    setPage(initialPage);
  }, [initialPage, src]);

  useEffect(() => {
    if (loadSrc !== src) return;
    const request = new AbortController();
    setError('');
    setDraw(undefined);
    if (typeof window.openCharacter !== 'function') {
      setError('当前环境不支持模型预览');
      return () => request.abort();
    }
    window.openCharacter(canvas.current!, src, request.signal).then(next => {
      if (request.signal.aborted) return;
      const list = next.actions?.length ? next.actions : fallbackActions;
      const preferred = actionPicked.current ?? rememberedAction(src);
      const index = preferred ? list.findIndex(item => item.key === preferred) : -1;
      select(index >= 0 ? index : 0);
      setDraw(() => next);
    }).catch(err => { if (!request.signal.aborted) setError(errorText(err)); });
    return () => request.abort();
  }, [src, attempt, loadSrc]);

  useEffect(() => {
    if (!draw) return;
    try {
      const start = actions.slice(0, active).reduce((sum, item) => sum + item.duration, 0);
      draw(start + at / fps, angle);
    } catch (err) {
      setError(errorText(err));
      setDraw(undefined);
      play(undefined);
    }
  }, [draw, actions, active, at, angle]);

  useEffect(() => {
    if (startFrame === undefined) return;
    const start = performance.now() - startFrame * 1000 / fps;
    let handle = requestAnimationFrame(tick);
    function tick(now: number) {
      const next = Math.floor(Math.max(0, now - start) * fps / 1000);
      seek(Math.min(frames - 1, next));
      if (next < frames - 1) handle = requestAnimationFrame(tick);
      else play(undefined);
    }
    return () => cancelAnimationFrame(handle);
  }, [startFrame, frames]);

  useEffect(() => {
    if (previousPage.current === shownPage) return;
    previousPage.current = shownPage;
    scrollDialogTop(root.current);
  }, [shownPage]);

  function pauseAt(index: number) {
    play(undefined);
    seek(index);
  }

  function changePage(next: PreviewPage) {
    if (next !== 'preview') play(undefined);
    if (next !== 'settings') setLoadSrc(current => current ?? src);
    setPage(next);
  }

  function activateTab(next: PreviewPage) {
    changePage(next);
    tabRefs.current[next]?.focus({ preventScroll: true });
  }

  function onTabKeyDown(ev: ReactKeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex(tab => tab.key === shownPage);
    let next: PreviewPage | undefined;
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') next = tabs[(index + 1) % tabs.length].key;
    else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') next = tabs[(index - 1 + tabs.length) % tabs.length].key;
    else if (ev.key === 'Home') next = tabs[0].key;
    else if (ev.key === 'End') next = tabs[tabs.length - 1].key;
    else return;
    ev.preventDefault();
    activateTab(next);
  }

  function beginReview() {
    const resumeAt = startFrame !== undefined ? at : undefined;
    const key = activeKey;
    const version = revision.current;
    if (startFrame !== undefined) play(undefined);
    setReviewing(true);
    return (resume: boolean) => {
      setReviewing(false);
      if (resume && resumeAt !== undefined && activeKeyRef.current === key && revision.current === version) play(resumeAt);
    };
  }

  function locateReview(target: number, targetAngle: 0 | 90) {
    revision.current++;
    pauseAt(Math.max(0, Math.min(frames - 1, target - 1)));
    rotate(targetAngle);
    if (shownPage === 'preview') {
      scrollDialogTop(root.current);
      return;
    }
    setPage('preview');
    tabRefs.current.preview?.focus({ preventScroll: true });
  }

  async function openReviewRenderer(targetCanvas: HTMLCanvasElement, signal: AbortSignal) {
    const target = actions[active];
    const next = await window.openCharacter(targetCanvas, src, signal);
    if (signal.aborted) throw abortError();
    const list = next.actions?.length ? next.actions : fallbackActions;
    const index = list.findIndex(item => item.key === target.key);
    if (index < 0) throw new Error('当前动作无法生成检查图');
    const start = list.slice(0, index).reduce((sum, item) => sum + item.duration, 0);
    return (frameIndex: number, angleDeg: number) => {
      if (signal.aborted) throw abortError();
      return next(start + frameIndex / fps, angleDeg, angleDeg === 0);
    };
  }

  function returnPage(): PreviewPage {
    return hasSettings ? 'settings' : 'preview';
  }

  function errorActions(back?: PreviewPage) {
    return <div className="characterErrorActions">
      <button type="button" className="minor" onClick={() => retry(attempt + 1)}>重新加载</button>
      {back && <button type="button" className="minor" onClick={() => changePage(back)}>
        返回{back === 'settings' ? settingsLabel : '动作预览'}
      </button>}
    </div>;
  }

  return <div className="characterPreview" data-page={shownPage} ref={root}>
    <span className="characterSrOnly" role="status" aria-live="polite">
      {taskBusy ? (repairing ? '修复任务进行中' : '检查任务进行中') : ''}
    </span>
    <div className="characterTabBar">
      <div className="characterTabs" role="tablist" aria-label="预览与检查" onKeyDown={onTabKeyDown}>
        {tabs.map(tab => {
          const selected = shownPage === tab.key;
          const working = tab.key === 'report' ? checking : tab.key === 'repair' ? repairing : false;
          return <button key={tab.key} ref={node => { tabRefs.current[tab.key] = node; }} type="button" role="tab"
            id={tabsId + '-tab-' + tab.key} className="characterTab"
            aria-selected={selected} aria-controls={tabsId + '-panel-' + tab.key}
            aria-label={working ? tab.label : undefined} tabIndex={selected ? 0 : -1}
            onClick={() => changePage(tab.key)}>
            <span className="characterTabLabel">{tab.label}</span>
            {working && <span className="characterTabWork" aria-hidden="true">
              <span className="characterTabDot"/><span className="characterTabWorkText">{tab.key === 'repair' ? '修复中' : '检查中'}</span>
            </span>}
          </button>;
        })}
      </div>
      <div className="characterActionBar" hidden={shownPage === 'settings'}>
        <label className="characterActionPick" htmlFor={id + 'action'}>
          <span>预览动作</span>
          <select id={id + 'action'} name="action" aria-label="预览动作" value={active}
            disabled={!draw || taskBusy}
            onChange={ev => {
              const next = Number(ev.target.value);
              const picked = actions[next];
              if (!picked) return;
              actionPicked.current = picked.key;
              rememberAction(src, picked.key);
              revision.current++;
              setWork(null);
              select(next);
              pauseAt(0);
            }}>
            {actions.map(({ key, label }, i) => <option key={key} value={i}>{label}</option>)}
          </select>
        </label>
      </div>
    </div>
    {hasSettings && <div className="characterPanel characterSettings" role="tabpanel" id={tabsId + '-panel-settings'}
      aria-labelledby={tabsId + '-tab-settings'} hidden={shownPage !== 'settings'}>
      {children}
    </div>}
    <div className="characterPanel characterStagePanel" role="tabpanel" id={tabsId + '-panel-preview'}
      aria-labelledby={tabsId + '-tab-preview'} hidden={shownPage !== 'preview'}>
      <div className="modelPreview">
        <canvas width={800} height={640} role="img" aria-label={'人物模型 · ' + actions[active].label} ref={canvas} />
        {error ? <div className="characterPreviewError" role="alert">
          <div>
            <p>预览失败，{error}</p>
            {errorActions(hasSettings ? 'settings' : undefined)}
          </div>
        </div> : !draw && <p role="status">载入 3D 模型…</p>}
      </div>
      <div className="characterTransport">
        <div className="characterActions">
          <button type="button" className="assetPick characterPlay" disabled={!draw || reviewing || repairing}
            onClick={() => { revision.current++; play(playing ? undefined : at === frames - 1 ? 0 : at); }}>
            <Icon name={playing ? 'pause' : 'play'}/>{playing ? '暂停' : '播放' + actions[active].label}
          </button>
          {crouch >= 0 && <button type="button" className="characterCrouch" disabled={!draw || taskBusy}
            onClick={() => {
              const picked = actions[crouch];
              actionPicked.current = picked.key;
              rememberAction(src, picked.key);
              revision.current++;
              select(crouch);
              pauseAt(Math.min(40, Math.max(1, Math.round(actions[crouch].duration * fps)) - 1));
            }}>蹲到最低</button>}
        </div>
        <div className="characterRanges">
          <label htmlFor={id + 'frame'}>动作帧 · {at + 1} / {frames}
            <input id={id + 'frame'} name="frame" type="range" min={0} max={frames - 1} value={at}
              disabled={!draw || reviewing || repairing}
              onChange={ev => { revision.current++; pauseAt(ev.target.valueAsNumber); }}/>
          </label>
          <label htmlFor={id + 'angle'}>旋转 · {angle}°
            <input id={id + 'angle'} name="angle" type="range" min={-180} max={180} value={angle}
              disabled={!draw || reviewing || repairing}
              onChange={ev => { revision.current++; rotate(ev.target.valueAsNumber); }}/>
          </label>
        </div>
      </div>
    </div>
    {draw ? <MotionReview
      key={reviewScope(src, activeKey, design)}
      src={src}
      actionKey={activeKey}
      actionLabel={actions[active].label}
      frames={frames}
      design={design}
      projectId={projectId}
      openRenderer={openReviewRenderer}
      onStartReview={beginReview}
      onLocate={locateReview}
      page={shownPage}
      tabsId={tabsId}
      onPage={activateTab}
      onWork={setWork}
    /> : <>
      {(['report', 'repair'] as const).map(mode => <section key={mode}
        className="characterPanel characterPendingPanel" role="tabpanel"
        id={tabsId + '-panel-' + mode} aria-labelledby={tabsId + '-tab-' + mode}
        hidden={shownPage !== mode}>
        {error ? <div className="characterPanelError" role="alert">
          <p>预览失败，{error}</p>
          {errorActions(returnPage())}
        </div> : <p className="characterPanelPending" role="status">
          载入 3D 模型后显示{mode === 'report' ? '检查报告' : '修复版本'}。
        </p>}
      </section>)}
    </>}
  </div>;
}
