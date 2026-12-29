import { useEffect, useMemo, useRef, useState } from 'react';
import './ScriptView.css';
import './MediaChoices.css';
import { FPS, layout, locate, makeShot, voiceState, type Scene, type Shot, type Style } from '@vmaker/shared';
import type { Editor } from './editor';
import { hasPendingChoice, placeSelected, sameScene, sceneLabel } from './generation';
import { useNativeDialog } from './projectUtils';
import { SCRIPT_PAGE_SIZE, clampPage, pageCount, pageIndexes, searchShots } from './scriptNav';
import { planScriptPaste, planScriptPasteFromShots, scriptSeriesLabel, storyboardRequestFor, type ScriptPasteMode } from './scriptPaste';
import { useStoryboardPlanner } from './StoryboardPlanner';
import { ShotTools, useShotTools } from './ShotTools';
import { ClipPreview, Icon, Still } from './ui';

const STYLE_NAMES: Record<Style, string> = { mint: '薄荷', paper: '浅纸', night: '深夜' };
const VOICE_LABEL: Record<ReturnType<typeof voiceState>, string> = {
  none: '未配音',
  stale: '配音已过期',
  short: '时长不足',
  ready: '已配音',
};
const MAX_TITLE = 32;
const MAX_CAPTION = 64;
const MAX_SHOTS = 300;
const VERSION_LETTERS = ['A', 'B', 'C'];

type Draft = { title: string; caption: string };

function draftScene(shot: Shot, source: Scene): Scene {
  return { ...source, title: shot.draft.title, caption: shot.draft.caption };
}

function isDraftStale(shot: Shot): boolean {
  const choice = shot.choices[shot.selected] ?? shot.choices[0];
  if (!choice) return true;
  return choice.title !== shot.draft.title.trim() || choice.caption !== shot.draft.caption.trim();
}

function shotMidpoint(shots: Shot[], index: number): number {
  const range = layout(shots)[index];
  if (!range) return 0;
  return range.start + Math.floor((range.end - range.start) / 2);
}

function seconds(frames: number): string {
  return (frames / FPS).toFixed(1) + ' 秒';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function replaceShot(shots: Shot[], index: number, next: Shot): Shot[] {
  return shots.map((shot, i) => (i === index ? next : shot));
}

function VoiceBadge({ shot }: { shot: Shot }) {
  const state = voiceState(shot);
  return <span className={`voiceBadge voice-${state}`} data-voice-state={state}>{VOICE_LABEL[state]}</span>;
}

function StoryboardModes({ e }: { e: Editor }) {
  return <div className="storyboardModes" role="group" aria-label="分镜稿视图">
    <button type="button" id="openScript" aria-pressed={e.view === 'script'} onClick={() => e.setView('script')}>
      <Icon name="script" />文稿
    </button>
    <button type="button" data-view="board" aria-pressed={e.view === 'board'} onClick={() => e.setView('board')}>
      <Icon name="board" />候选画布
    </button>
  </div>;
}

function PasteScriptDialog({ e, close, onApplied, onOpenSettings }: {
  e: Editor;
  close: () => void;
  onApplied: (ids: string[], frame: number, firstIndex: number, message: string) => void;
  onOpenSettings?: () => void;
}) {
  const dialogRef = useNativeDialog(close);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const replaceTriggerRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const wasConfirm = useRef(false);
  const [text, setText] = useState('');
  const [mode, setMode] = useState<ScriptPasteMode>('append');
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [project] = useState(e.project);
  const doneRef = useRef(false);
  const shots = project.shots;
  const request = useMemo(() => storyboardRequestFor(project, text, mode), [project, text, mode]);
  const planner = useStoryboardPlanner(request, project.id, onOpenSettings);
  const requiresPlan = planner.requiresPlan;
  const plannedShots = planner.result?.shots ?? null;

  const preview = useMemo(() => {
    if (!text.trim()) return { kind: 'empty' as const };
    try {
      if (plannedShots) {
        return { kind: 'ok' as const, plan: planScriptPasteFromShots(project, plannedShots, mode) };
      }
      if (requiresPlan) {
        return {
          kind: 'needs-plan' as const,
          message: request.kind === 'mv'
            ? 'MV 文稿可点「AI 分镜」按章节、唱词时长与画面复杂度自主分镜，也可点「本地按段分镜」（本地免费）；生成后再预览应用。'
            : '该制作稿可点「AI 分镜」按当前视频类型自主分镜，也可点「本地按段分镜」（本地免费）；生成后再预览应用。',
        };
      }
      return { kind: 'ok' as const, plan: planScriptPaste(project, text, mode) };
    } catch (err) {
      return { kind: 'error' as const, message: errorMessage(err, '无法解析文稿') };
    }
  }, [project, text, mode, plannedShots, request.kind, requiresPlan]);

  const plannedSignature = plannedShots
    ? JSON.stringify(plannedShots.map((item) => [item.frames, item.direction ?? '', item.draft.title, item.draft.caption]))
    : '';
  const previewKey = preview.kind === 'ok'
    ? `${preview.plan.mode}|${preview.plan.afterCount}|${JSON.stringify(preview.plan.titles)}|${plannedSignature}`
    : `${preview.kind}|${'message' in preview ? preview.message : ''}`;

  useEffect(() => {
    setConfirmReplace(false);
  }, [previewKey]);

  useEffect(() => {
    textRef.current?.focus();
  }, []);

  useEffect(() => {
    if (confirmReplace) backRef.current?.focus();
    else if (wasConfirm.current) replaceTriggerRef.current?.focus();
    wasConfirm.current = confirmReplace;
  }, [confirmReplace]);

  function dismiss() {
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    else close();
  }

  function changeText(value: string) {
    setText(value);
    setConfirmReplace(false);
    setSubmitError('');
    planner.reset();
  }

  function changeMode(next: ScriptPasteMode) {
    setMode(next);
    setConfirmReplace(false);
    setSubmitError('');
  }

  function apply() {
    if (doneRef.current || planner.busy) return;
    setSubmitError('');
    if (preview.kind === 'needs-plan') {
      setSubmitError(preview.message);
      return;
    }
    if (preview.kind !== 'ok') return;
    try {
      const plan = preview.plan;
      const focusIndex = mode === 'append' ? plan.firstIndex : 0;
      const frame = shotMidpoint(plan.project.shots, focusIndex);
      const message = mode === 'append'
        ? `已追加 ${plan.addedCount} 个镜头，可撤销恢复`
        : `已替换为 ${plan.afterCount} 个镜头，可撤销恢复`;
      doneRef.current = true;
      e.commit(plan.project);
      onApplied(plan.addedIds, frame, focusIndex, message);
      dismiss();
    } catch (err) {
      doneRef.current = false;
      setSubmitError(errorMessage(err, mode === 'append' ? '追加文稿失败' : '替换文稿失败'));
    }
  }

  const plan = preview.kind === 'ok' ? preview.plan : null;
  const titles = plan?.titles ?? [];
  const visibleTitles = titles.slice(0, 8);
  const titleOffset = mode === 'append' && plan ? plan.beforeCount : 0;
  const applyBlocked = preview.kind !== 'ok' || planner.busy;

  return (
    <dialog ref={dialogRef} id="pasteScriptDialog" className="pasteScriptDialog" aria-labelledby="pasteScriptHeading"
      onCancel={(ev) => { ev.preventDefault(); dismiss(); }}>
      <header>
        <h1 id="pasteScriptHeading">粘贴文稿到当前视频</h1>
      </header>
      <div className="pasteScriptBody">
        <p className="pasteTarget">
          当前视频：<b>{project.name}</b> · {scriptSeriesLabel(project.series)} · 现有 {shots.length} 镜
        </p>
        <label className="pasteTextLabel" htmlFor="pasteScriptText">粘贴文稿</label>
        <textarea id="pasteScriptText" ref={textRef} rows={6} value={text}
          onChange={(ev) => changeText(ev.target.value)}
          placeholder="粘贴短剧、广告、分镜文稿或 MV 歌词/制作稿（## 段、景/人/词/曲）。可直接预览，也可先用分镜工具生成。" />
        <fieldset className="pasteMode">
          <legend>应用方式</legend>
          <label>
            <input type="radio" name="pasteMode" value="append" checked={mode === 'append'}
              onChange={() => changeMode('append')} />
            <span>追加到末尾（默认）</span>
          </label>
          <label>
            <input type="radio" name="pasteMode" value="replace" checked={mode === 'replace'}
              onChange={() => changeMode('replace')} />
            <span>替换全稿</span>
          </label>
        </fieldset>
        <div className="pastePlanner">{planner.controls}</div>
        <div className="pastePreview" aria-live="polite">
          {preview.kind === 'empty' && <p>粘贴后预览新增镜头，也可先用分镜工具生成；尚未改动原分镜。</p>}
          {preview.kind === 'error' && <p className="pasteError" role="alert">{preview.message}</p>}
          {preview.kind === 'needs-plan' && <p className="pastePlanHint" role="status">{preview.message}</p>}
          {preview.kind === 'ok' && plan && (
            <>
              <p className="pasteRange">
                变动预览：{mode === 'append'
                  ? `追加 ${plan.addedCount} 镜到第 ${plan.beforeCount + 1}–${plan.afterCount} 镜（原 ${plan.beforeCount} 镜不变）`
                  : `替换全稿为 ${plan.parsedCount} 镜${plan.keptCount ? `，保留 ${plan.keptCount} 个内容未变镜头` : ''}${plan.removedCount ? `，移除 ${plan.removedCount} 镜` : ''}`}
              </p>
              <p className="pasteNote">
                {plannedShots ? '使用已生成的分镜结果；' : ''}
                {mode === 'append'
                  ? '只追加到当前视频末尾；原分镜、已绑定媒体和当前镜头位置保持不变；提交后可撤销恢复。'
                  : plannedShots
                    ? '原分镜与绑定画面/配音将被替换，仅标题、字幕、时长、分镜方向都一致的镜头保留原素材；提交后仍可立即撤销恢复。'
                    : '原分镜与绑定画面/配音将被替换，同标题正文的已编辑镜头保留原素材；提交后仍可立即撤销恢复。'}
              </p>
              {!plannedShots && (
                <>
                  <ol className="pasteTitles">
                    {visibleTitles.map((item, i) => (
                      <li key={i}>
                        <b>第 {titleOffset + i + 1} 镜</b>
                        <span className="pasteShotTitle">{item.title}</span>
                        <span className="pasteShotCaption">{item.caption}</span>
                      </li>
                    ))}
                  </ol>
                  {titles.length > visibleTitles.length && (
                    <p className="pasteMore">另有 {titles.length - visibleTitles.length} 镜未逐条展开。</p>
                  )}
                </>
              )}
            </>
          )}
          {submitError && <p className="pasteError" role="alert">{submitError}</p>}
          {confirmReplace && preview.kind === 'ok' && plan && (
            <div className="pasteConfirm" role="alert">
              <p><strong>再次确认替换全稿？</strong>将用新文稿的 {plan.parsedCount} 镜替换当前 {shots.length} 镜
                {plan.removedCount > 0 ? `（移除 ${plan.removedCount} 镜原有绑定）` : ''}，原分镜可在提交后撤销恢复。</p>
            </div>
          )}
        </div>
      </div>
      <footer>
        <button type="button" className="minor" id="pasteCancel" onClick={dismiss}>取消</button>
        {confirmReplace && preview.kind === 'ok' ? (
          <>
            <button type="button" className="minor" ref={backRef} onClick={() => setConfirmReplace(false)}>返回修改</button>
            <button type="button" className="primary" id="confirmReplaceScript" disabled={planner.busy} onClick={apply}>
              {planner.busy ? '分镜生成中…' : '确认替换全稿'}
            </button>
          </>
        ) : mode === 'replace' ? (
          <button type="button" className="primary" ref={replaceTriggerRef} id="applyPaste" disabled={applyBlocked}
            onClick={() => { setSubmitError(''); setConfirmReplace(true); }}>
            {planner.busy ? '分镜生成中…' : preview.kind === 'needs-plan' ? '等待分镜结果' : '替换全稿…'}
          </button>
        ) : (
          <button type="button" className="primary" id="applyPaste" disabled={applyBlocked} onClick={apply}>
            {planner.busy ? '分镜生成中…' : plan ? `追加到末尾（新增 ${plan.addedCount} 镜）` : preview.kind === 'needs-plan' ? '等待分镜结果' : '追加到末尾'}
          </button>
        )}
      </footer>
    </dialog>
  );
}

export function ScriptView({ e, onOpenSettings }: { e: Editor; onOpenSettings?: () => void }) {
  const shots = e.project.shots;
  const { index: currentIndex } = locate(shots, e.frame);
  const preview = shots[currentIndex];
  const previewStale = isDraftStale(preview);
  const scene = preview.choices[preview.selected] ?? preview.placed;
  const tools = useShotTools(e);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(() => Math.floor(currentIndex / SCRIPT_PAGE_SIZE));

  const matched = useMemo(() => (query.trim() ? searchShots(shots, query) : null), [shots, query]);
  const scriptPages = pageCount(shots.length);
  const sourceIndices = matched ?? shots.map((_, i) => i);
  const resultPages = pageCount(sourceIndices.length);
  const safePage = clampPage(page, sourceIndices.length);
  useEffect(() => {
    // 撤销/重做或删除镜头后页码可能临时越界；同步回有效页码，避免重做时跳回旧页。
    if (safePage !== page) setPage(safePage);
  }, [page, safePage]);
  const visible = matched
    ? sourceIndices.slice(safePage * SCRIPT_PAGE_SIZE, (safePage + 1) * SCRIPT_PAGE_SIZE)
    : pageIndexes(shots.length, safePage);
  const recent = useMemo(() => new Set(recentIds), [recentIds]);
  const recentFirst = recentIds[0] ?? '';

  useEffect(() => {
    if (!recentFirst) return;
    document.getElementById(`scriptShot-${recentFirst}`)?.scrollIntoView({ block: 'nearest' });
  }, [recentFirst, shots.length]);

  function focusShot(index: number, source: Shot[] = shots, jumpPage = !query.trim()): void {
    if (index < 0 || index >= source.length) return;
    e.setFrame(shotMidpoint(source, index));
    if (jumpPage) setPage(Math.floor(index / SCRIPT_PAGE_SIZE));
  }

  function showCurrent(): void {
    setQuery('');
    setPage(Math.floor(currentIndex / SCRIPT_PAGE_SIZE));
  }

  function handlePasteApplied(ids: string[], frame: number, firstIndex: number, message: string): void {
    setRecentIds(ids);
    setQuery('');
    setPage(Math.floor(firstIndex / SCRIPT_PAGE_SIZE));
    e.setFrame(frame);
    e.toast(message);
  }

  function editDraft(index: number, patch: Partial<Draft>): void {
    const shot = shots[index];
    e.commit({
      ...e.project,
      shots: replaceShot(shots, index, { ...shot, draft: { ...shot.draft, ...patch } }),
    });
  }

  function editSpeaker(index: number, speaker: string): void {
    const shot = shots[index];
    const clean = speaker.trim();
    const nextShot = { ...shot };
    if (clean) nextShot.speaker = clean;
    else delete nextShot.speaker;
    e.commit({ ...e.project, shots: replaceShot(shots, index, nextShot) });
  }

  function moveShot(index: number, delta: number): void {
    const target = index + delta;
    if (target < 0 || target >= shots.length) return;
    const next = shots.slice();
    [next[index], next[target]] = [next[target], next[index]];
    e.commit({ ...e.project, shots: next });
    e.setFrame(shotMidpoint(next, target));
    setPage(Math.floor(target / SCRIPT_PAGE_SIZE));
  }

  function insertShot(index: number): void {
    if (shots.length >= MAX_SHOTS) {
      e.toast(`最多保留 ${MAX_SHOTS} 个镜头`);
      return;
    }
    try {
      const fresh = makeShot('新镜头', index + 1);
      const next = [...shots.slice(0, index + 1), fresh, ...shots.slice(index + 1)];
      e.commit({ ...e.project, shots: next });
      setQuery('');
      setRecentIds([fresh.id]);
      focusShot(index + 1, next, true);
      e.toast(`已插入第 ${index + 2} 镜，可撤销恢复`);
    } catch (err) {
      e.toast(errorMessage(err, '插入镜头失败'));
    }
  }

  function removeShot(index: number): void {
    if (shots.length <= 1) {
      e.toast('至少保留一个镜头');
      return;
    }
    const next = shots.filter((_, i) => i !== index);
    e.commit({ ...e.project, shots: next });
    const target = Math.min(index, next.length - 1);
    focusShot(target, next);
    e.toast('已删除镜头，可撤销恢复');
  }

  return (
    <section id="scriptView" className="view docView" aria-label="分镜文稿">
      <header className="viewTitle">
        <div>
          <StoryboardModes e={e} />
          <p>每段旁白对应一个镜头。按镜头生成画面，或添加本地图片和视频。</p>
        </div>
        <div className="docActions">
          <button id="pasteScript" className="minor" onClick={() => setPasteOpen(true)}><Icon name="script" />粘贴文稿</button>
          <button id="generate" className="primary" onClick={() => tools.start()}><Icon name="spark" />生成全部分镜</button>
        </div>
      </header>
      <div className="scriptToolbar">
        <label className="scriptSearch" htmlFor="scriptSearch">
          <span>搜索镜头</span>
          <input id="scriptSearch" type="search" value={query}
            onChange={(ev) => { setQuery(ev.target.value); setPage(0); }}
            placeholder="标题、旁白或镜头号，跨页查找" />
        </label>
        {query && <button type="button" className="minor clearSearch" onClick={showCurrent}>清空搜索</button>}
        <span className="scriptCurrent" role="status">
          当前第 {pad2(currentIndex + 1)} / {pad2(shots.length)} 镜 · {preview.draft.title || '未命名'}
        </span>
        {matched && <span className="searchMeta">找到 {matched.length} 镜（跨全部 {scriptPages} 页）</span>}
        {!visible.includes(currentIndex) && (
          <button type="button" className="minor backCurrent" onClick={showCurrent}>回到当前镜</button>
        )}
      </div>
      <div className="manuscript">
        <div id="scriptList">
          {visible.length === 0 && (
            <p className="scriptEmpty" role="status">没有找到匹配「{query.trim()}」的镜头，可清空搜索查看全部 {shots.length} 镜。</p>
          )}
          {visible.map((index) => {
            const shot = shots[index];
            if (!shot) return null;
            const choice = shot.choices[shot.selected] ?? shot.choices[0] ?? shot.placed;
            const stale = isDraftStale(shot);
            const isCurrent = index === currentIndex;
            const isRecent = recent.has(shot.id);
            if (!isCurrent) {
              return (
                <article className={'scriptShot compact' + (isRecent ? ' recent' : '')} key={shot.id} id={`scriptShot-${shot.id}`}>
                  <div className="scriptMeta">
                    <span className="number">{index + 1}</span>
                    <span className="time">{seconds(shot.frames)}</span>
                    {shot.speaker && <span className="speakerBadge">角色 · {shot.speaker}</span>}
                    <VoiceBadge shot={shot} />
                    {stale && <span className="draftStale" role="status">草稿已改</span>}
                    {isRecent && <span className="recentTag">新增</span>}
                    {scriptPages > 1 && <span className="pageTag">第 {Math.floor(index / SCRIPT_PAGE_SIZE) + 1} 页</span>}
                    <button type="button" className="minor selectShot" onClick={() => focusShot(index)}
                      aria-label={`编辑第 ${index + 1} 镜 ${shot.draft.title}`}>编辑这一镜</button>
                  </div>
                  <h3 className="compactTitle">{shot.draft.title || '（无标题）'}</h3>
                  <p className="compactCaption">{shot.draft.caption || '（无旁白）'}</p>
                  <div className="compactStatus">
                    <span>{shot.choices.length} 版候选</span>
                    {hasPendingChoice(shot) && <span>待上片</span>}
                  </div>
                </article>
              );
            }
            return (
              <article className={'scriptShot active' + (stale ? ' stale' : '') + (isRecent ? ' recent' : '')}
                key={shot.id} id={`scriptShot-${shot.id}`}>
                <div className="scriptMeta">
                  <span className="number">{index + 1}</span>
                  <span className="currentPos">当前 · {pad2(index + 1)} / {pad2(shots.length)}</span>
                  <span className="time">{seconds(shot.frames)}</span>
                  {shot.speaker && <span className="speakerBadge">角色 · {shot.speaker}</span>}
                  <VoiceBadge shot={shot} />
                  {stale && <span className="draftStale" role="status">草稿已改，未重新生成</span>}
                  {isRecent && <span className="recentTag">新增</span>}
                  <div className="docManage" aria-label={`镜头 ${index + 1} 管理`}>
                    <button type="button" className="minor" disabled={index === 0} onClick={() => moveShot(index, -1)} title="上移">上移</button>
                    <button type="button" className="minor" disabled={index === shots.length - 1} onClick={() => moveShot(index, 1)} title="下移">下移</button>
                    <button type="button" className="minor" onClick={() => insertShot(index)} title="在下方插入镜头">插入</button>
                    <button type="button" className="minor" disabled={shots.length <= 1} onClick={() => removeShot(index)} title="删除镜头">删除</button>
                  </div>
                </div>
                <div className="docForm">
                  <div className="docFormRow">
                    <label>
                      画面标题
                      <input
                        type="text"
                        className="titleInput"
                        maxLength={MAX_TITLE}
                        required
                        value={shot.draft.title}
                        onChange={(ev) => editDraft(index, { title: ev.target.value })}
                      />
                    </label>
                    <label>
                      说话角色
                      <input
                        type="text"
                        className="speakerInput"
                        maxLength={24}
                        placeholder="旁白留空，填角色名自动配音"
                        value={shot.speaker ?? ''}
                        onChange={(ev) => editSpeaker(index, ev.target.value)}
                      />
                    </label>
                  </div>
                  <label>
                    旁白与字幕
                    <textarea
                      className="captionInput"
                      rows={2}
                      maxLength={MAX_CAPTION}
                      required
                      value={shot.draft.caption}
                      onChange={(ev) => editDraft(index, { caption: ev.target.value })}
                    />
                  </label>
                </div>
                <div className="docArt">
                  <button type="button" className="shotPreviewWrap" onClick={() => focusShot(index)} aria-label={`预览第 ${index + 1} 镜`}>
                    <Still shot={shot} scene={draftScene(shot, choice)} className="shotPreview" width={384} />
                  </button>
                  <button type="button" className="viewChoice" onClick={() => { focusShot(index); e.setView('board'); }}>
                    {hasPendingChoice(shot) ? '待上片' : '挑选素材'}<span>· {shot.choices.length} 版</span><Icon name="arrow" />
                  </button>
                </div>
                <ShotTools e={e} index={index} start={tools.start} />
              </article>
            );
          })}
          {resultPages > 1 && (
            <nav className="scriptPager" aria-label={matched ? '搜索结果分页' : '分镜稿分页'}>
              <button type="button" className="minor" disabled={safePage <= 0} onClick={() => setPage(safePage - 1)}>上一页</button>
              <span>
                {matched ? `结果第 ${safePage + 1} / ${resultPages} 页 · ` : `第 ${safePage + 1} / ${resultPages} 页 · `}
                共 {sourceIndices.length} {matched ? '个结果' : '镜'}
              </span>
              <button type="button" className="minor" disabled={safePage >= resultPages - 1} onClick={() => setPage(safePage + 1)}>下一页</button>
            </nav>
          )}
        </div>
        <aside className="scriptAside">
          <div className="previewTitle">
            <Icon name="film" />第 {currentIndex + 1} 镜 · {sceneLabel(scene)}
            <span>{hasPendingChoice(preview) ? '候选待上片' : previewStale ? '草稿预览' : '已上片'}</span>
          </div>
          <ClipPreview key={preview.id} shot={preview} scene={draftScene(preview, scene)} />
          {previewStale && <p className="draftStale asideStale" role="status">预览使用新文案。请重新生成或更新候选文字后上片。</p>}
          <div className="previewCaption">
            <h2>{preview.draft.title || preview.placed.title}</h2>
            <button type="button" className="minor" onClick={() => e.setView('board')}><Icon name="board" />去画布挑选</button>
          </div>
          <p className="templateTip">
            <Icon name="tip" />
            <span>生成和添加只更新候选。在候选画布选好版本，送到编辑台后才能预览整片和导出。</span>
          </p>
        </aside>
      </div>
      {pasteOpen && (
        <PasteScriptDialog e={e} close={() => setPasteOpen(false)} onApplied={handlePasteApplied} onOpenSettings={onOpenSettings} />
      )}
      {tools.dialog}
    </section>
  );
}

export function BoardView({ e, onMedia }: { e: Editor; onMedia: (id: string) => void }) {
  const shots = e.project.shots;
  const { index } = locate(shots, e.frame);
  const shot = shots[index];
  const tools = useShotTools(e);

  function update(target: number, patch: Partial<Shot>) {
    e.commit({ ...e.project, shots: replaceShot(shots, target, { ...shots[target], ...patch }) });
    e.setFrame(shotMidpoint(shots, target));
  }

  function goShot(delta: number) {
    const next = index + delta;
    if (next < 0 || next >= shots.length) return;
    e.setFrame(shotMidpoint(shots, next));
  }

  function removeCandidate(target: number, choiceIndex: number) {
    const item = shots[target];
    const choices = item.choices.filter((_, i) => i !== choiceIndex);
    const selected = Math.max(0, choices.indexOf(item.choices[item.selected]));
    update(target, { choices, selected });
    e.toast('已移除候选，可撤销恢复');
  }

  function syncText(target: number) {
    const item = shots[target];
    const title = item.draft.title.trim();
    const caption = item.draft.caption.trim();
    if (!title || !caption) return e.toast('请先在文稿补全标题和旁白');
    const choices = item.choices.map((scene, i) => i === item.selected ? { ...scene, title, caption } : scene);
    update(target, { choices });
    e.toast('选中候选已应用新文案，原素材已保留');
  }

  function sendOne(target: number) {
    e.commit(placeSelected(e.project, shots[target].id));
    e.setView('cut');
    e.setFrame(shotMidpoint(shots, target));
    e.toast(`镜头 ${target + 1} 已送到编辑台`);
  }

  function sendAll(): void {
    const next = shots.map((item) => {
      const choice = item.choices[item.selected] ?? item.choices[0];
      return choice ? { ...item, placed: { ...choice } } : item;
    });
    e.commit({ ...e.project, shots: next });
    e.setView('cut');
    e.setFrame(shotMidpoint(shots, index));
    e.toast(`已将 ${next.length} 个镜头送到编辑台`);
  }

  const stale = isDraftStale(shot);
  const selectedIndex = shot.choices[shot.selected] ? shot.selected : 0;
  const selectedChoice = shot.choices[selectedIndex];
  const selectedLabel = selectedChoice ? sceneLabel(selectedChoice) : '无候选';
  const selectedPlaced = selectedChoice ? sameScene(selectedChoice, shot.placed) : false;
  const placedIndex = shot.choices.findIndex((choice) => sameScene(choice, shot.placed));
  const placedLabel = placedIndex >= 0 ? sceneLabel(shot.choices[placedIndex]) : '';

  return (
    <section id="boardView" className="view" aria-label="候选画布">
      <header className="viewTitle">
        <div>
          <StoryboardModes e={e} />
          <p>每镜选一版，送到编辑台后替换原画面。可添加 JPG、PNG、WebP 或 60 秒内的 MP4。</p>
        </div>
        <button id="sendAll" className="primary" onClick={sendAll}>全部送到剪辑<Icon name="arrow" /></button>
      </header>
      <div className="boardNav" role="navigation" aria-label="镜头导航">
        <button type="button" className="minor" id="prevShot" disabled={index <= 0} onClick={() => goShot(-1)}>上一镜</button>
        <span className="boardPos" role="status">
          第 {pad2(index + 1)} / {pad2(shots.length)} 镜 · {shot.draft.title || '未命名'}
        </span>
        <button type="button" className="minor" id="nextShot" disabled={index >= shots.length - 1} onClick={() => goShot(1)}>下一镜</button>
      </div>
      <div id="boardList">
        <article className={'node' + (stale ? ' stale' : '')} id={`boardShot-${shot.id}`}>
          <div className="source">
            <div className="nodeMeta">
              <span className="number">{index + 1}</span>
              <span className="currentPos">当前镜 · {pad2(index + 1)} / {pad2(shots.length)}</span>
              <span className="time">{seconds(shot.frames)}</span>
              {shot.speaker && <span className="speakerBadge">角色 · {shot.speaker}</span>}
              <VoiceBadge shot={shot} />
            </div>
            <h2>{shot.draft.title}</h2>
            <p className="sourceText">{shot.draft.caption || '（草稿为空）'}</p>
            {stale && <button type="button" className="syncChoice" onClick={() => syncText(index)}>将新文案用于所选候选</button>}
            <div className="boardState" role="status">
              <span>当前选中：版本 {VERSION_LETTERS[selectedIndex] ?? selectedIndex + 1} · {selectedLabel} · {selectedPlaced ? '已上片' : '待上片'}</span>
              {!selectedPlaced && placedLabel && <span>已上片：版本 {VERSION_LETTERS[placedIndex] ?? placedIndex + 1} · {placedLabel}</span>}
              {selectedPlaced && <span>已选即当前上片版本，无需重复选择</span>}
            </div>
          </div>
          <div className="choices">
            {shot.choices.map((choice, choiceIndex) => {
              const active = choiceIndex === selectedIndex;
              const placed = sameScene(choice, shot.placed);
              const label = choice.image || choice.animation ? sceneLabel(choice) : STYLE_NAMES[choice.style] + '模板';
              const letter = VERSION_LETTERS[choiceIndex] ?? String(choiceIndex + 1);
              return (
                <div className={'candidate' + (active ? ' selected' : '') + (placed ? ' placedChoice' : '')} key={choiceIndex}>
                  {active && choice.animation && <ClipPreview shot={shot} scene={choice} id={`preview-${shot.id}`} />}
                  <button type="button" className={'choice' + (active ? ' active' : '')}
                    aria-label={`第 ${index + 1} 镜版本 ${letter}，${label}${active ? '，已选' : ''}${placed ? '，已上片' : ''}`}
                    aria-pressed={active}
                    onClick={() => { if (!active) update(index, { selected: choiceIndex }); }}>
                    {!(active && choice.animation) && <Still shot={shot} scene={choice} width={480} />}
                    <span className="version">
                      <span className="pick"><Icon name="check" /></span>
                      <span className="styleName">版本 {letter} · {label}</span>
                      {active && <span className="statePill current">已选</span>}
                      {placed && <span className="statePill used">已上片</span>}
                    </span>
                  </button>
                  {!placed && shot.choices.length === 3 &&
                    <button type="button" className="removeChoice icon"
                      aria-label={`移除第 ${index + 1} 镜版本 ${letter}`}
                      onClick={() => removeCandidate(index, choiceIndex)}><Icon name="close" /></button>}
                </div>
              );
            })}
          </div>
          <div className="nodeFooter">
            <details className="boardTools">
              <summary>生成与素材（按需展开）</summary>
              <div className="boardToolsBody">
                <ShotTools e={e} index={index} start={tools.start} />
                <button type="button" className="aiMake minor" onClick={() => onMedia(shot.id)} data-shot-id={shot.id}>
                  <Icon name="spark" />AI 制作与配音
                </button>
              </div>
            </details>
            <div className="nodeActions">
              <button type="button" className="sendOne primary" onClick={() => sendOne(index)}
                title="采用当前选中版本并送到剪辑台">
                采用并送到剪辑<Icon name="arrow" />
              </button>
            </div>
          </div>
        </article>
      </div>
      {tools.dialog}
    </section>
  );
}
