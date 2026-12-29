import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FPS,
  StoryboardRequestSchema,
  buildStoryboard,
  fitShotFrames,
  manualMvStoryboard,
  readMvSource,
  validateStoryboard,
  type Shot,
  type StoryboardPlan,
  type StoryboardRequest,
} from '@vmaker/shared';
import { looksLikeMvProductionDraft } from './scriptPaste';
import { rpc } from './rpc';
import { usageContext } from './usage';
import './StoryboardPlanner.css';

export type StoryboardResult = { shots: Shot[]; scriptText: string };

type LastAction = 'ai' | 'local' | null;

const PAGE_SIZE = 3;

function messageOf(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const maybe = err as { message?: unknown; issues?: Array<{ message?: unknown }> };
    if (typeof maybe.message === 'string' && maybe.message.trim() && maybe.message !== '[]') {
      return maybe.message;
    }
    const first = Array.isArray(maybe.issues) ? maybe.issues.map((i) => i?.message).find((m) => typeof m === 'string' && m.trim()) : undefined;
    if (typeof first === 'string') return first;
  }
  return fallback;
}

function clipText(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') + '…' : text;
}

function chapterCountOf(plan: StoryboardPlan): number {
  let count = 0;
  let prev: string | null = null;
  for (const shot of plan.shots) {
    if (shot.chapter !== prev) {
      count += 1;
      prev = shot.chapter;
    }
  }
  return count;
}

function secondsLabel(frames: number): string {
  return (frames / FPS).toFixed(1);
}

/** 本地按段分镜的 MV 计划转为非 MV 计划：保留真实歌词字幕与画面说明，不带 lyricIds/主唱。 */
function nonMvPlanFromMv(raw: string, mvPlan: StoryboardPlan): StoryboardPlan['shots'] {
  const source = readMvSource(raw);
  return mvPlan.shots.map((shot) => {
    const lyricIds = shot.lyricIds ?? [];
    const rawCaption = lyricIds.length > 0
      ? lyricIds.map((id) => source.lines[id - 1]?.text ?? '').join('\n')
      : (shot.caption ?? shot.chapter);
    const caption = Array.from(rawCaption.trim() || shot.chapter).slice(0, 64).join('');
    return {
      chapter: shot.chapter,
      seconds: shot.seconds,
      direction: shot.direction,
      ...(shot.scene ? { scene: shot.scene } : {}),
      caption,
    };
  });
}

/**
 * AI 分镜规划 hook：显式点击才发起一次 media.storyboard.plan；原稿/类型/音轨/曲风变化即作废旧结果并中止迟到响应。
 * MV 与含景/人/词/曲的制作稿额外提供本地免费「本地按段分镜」入口；结果直接来自 buildStoryboard，不再二次拆句。
 */
export function useStoryboardPlanner(request: StoryboardRequest, projectId: string, onOpenSettings?: () => void, targetFrames?: number | null): {
  result: StoryboardResult | null;
  busy: boolean;
  requiresPlan: boolean;
  controls: React.ReactNode;
  cancel: () => void;
  reset: () => void;
} {
  const [result, setResult] = useState<StoryboardResult | null>(null);
  const [planView, setPlanView] = useState<StoryboardPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [lastAction, setLastAction] = useState<LastAction>(null);
  const [page, setPage] = useState(0);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const focusSource = useRef(false);

  const signature = JSON.stringify({
    kind: request.kind,
    raw: request.raw,
    trackFrames: request.trackFrames ?? null,
    style: request.style ?? null,
  });
  const signatureRef = useRef(signature);

  const clearAll = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    seqRef.current += 1;
    setBusy(false);
    setError('');
    setResult(null);
    setPlanView(null);
    setLastAction(null);
    setPage(0);
  }, []);

  // 原文、类型、音轨时长、风格变化：中止进行中的请求并作废旧结果（含防迟到）。
  useEffect(() => {
    if (signatureRef.current === signature) return;
    signatureRef.current = signature;
    clearAll();
  }, [signature, clearAll]);

  useEffect(() => () => {
    abortRef.current?.abort();
    seqRef.current += 1;
  }, []);

  const reset = useCallback(() => {
    clearAll();
  }, [clearAll]);

  const cancel = useCallback(() => {
    const controller = abortRef.current;
    if (!controller) return;
    abortRef.current = null;
    seqRef.current += 1;
    controller.abort();
    setBusy(false);
    setError('');
  }, []);

  const parseRequest = useCallback((rawText: string, emptyHint: string): StoryboardRequest | null => {
    if (!rawText.trim()) {
      setError(emptyHint);
      return null;
    }
    try {
      return StoryboardRequestSchema.parse(request);
    } catch (err) {
      setError(messageOf(err, '文稿或分镜参数不合法，请检查后再试'));
      return null;
    }
  }, [request]);

  const planWithAi = useCallback(async () => {
    if (busy) return;
    const parsedRequest = parseRequest(request.raw ?? '', '请先输入或粘贴文稿，再点 AI 分镜');
    if (!parsedRequest) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;
    setLastAction('ai');
    setBusy(true);
    setError('');
    setResult(null);
    setPlanView(null);
    setPage(0);
    try {
      const rawPlan = await rpc<unknown>(
        'media.storyboard.plan',
        { ...parsedRequest, ...usageContext(projectId) },
        { signal: controller.signal },
      );
      if (seq !== seqRef.current || controller.signal.aborted) return;
      const plan = validateStoryboard(parsedRequest, rawPlan);
      const built = buildStoryboard(parsedRequest, plan);
      if (seq !== seqRef.current || controller.signal.aborted) return;
      setPlanView(plan);
      setResult({ shots: built.shots, scriptText: built.scriptText });
      setPage(0);
    } catch (err) {
      if (seq !== seqRef.current || controller.signal.aborted) return;
      setError(messageOf(err, 'AI 分镜失败，请重试'));
    } finally {
      if (seq === seqRef.current) {
        if (abortRef.current === controller) abortRef.current = null;
        setBusy(false);
      }
    }
  }, [busy, parseRequest, projectId, request]);

  const requiresPlan = request.kind === 'mv' || looksLikeMvProductionDraft(request.raw);

  const planLocalMv = useCallback(() => {
    if (busy) return;
    if (!requiresPlan) return;
    const parsedRequest = parseRequest(request.raw ?? '', '请先输入或粘贴文稿，再点「本地按段分镜」');
    if (!parsedRequest) return;
    abortRef.current?.abort();
    abortRef.current = null;
    seqRef.current += 1;
    setLastAction('local');
    setBusy(true);
    setError('');
    setResult(null);
    setPlanView(null);
    setPage(0);
    try {
      const mvRequest: StoryboardRequest = { ...parsedRequest, kind: 'mv' };
      const rawPlan = manualMvStoryboard(mvRequest);
      const plan = parsedRequest.kind === 'mv'
        ? validateStoryboard(parsedRequest, rawPlan)
        : validateStoryboard(parsedRequest, { shots: nonMvPlanFromMv(parsedRequest.raw, rawPlan) });
      const built = buildStoryboard(parsedRequest, plan);
      setPlanView(plan);
      setResult({ shots: built.shots, scriptText: built.scriptText });
    } catch (err) {
      setError(messageOf(err, '本地按段分镜失败，请检查文稿格式'));
    } finally {
      setBusy(false);
    }
  }, [busy, parseRequest, request, requiresPlan]);

  const retry = useCallback(() => {
    if (busy) return;
    if (lastAction === 'local' && requiresPlan) planLocalMv();
    else void planWithAi();
  }, [busy, lastAction, planLocalMv, planWithAi, requiresPlan]);

  const preview = useMemo(() => {
    if (!result || !planView) return null;
    const total = result.shots.length;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const current = Math.min(Math.max(0, page), pages - 1);
    const start = current * PAGE_SIZE;
    const end = Math.min(total, start + PAGE_SIZE);
    // 统一 3D 布景指定合法总时长时，用与最终成片相同的 fitShotFrames 对齐预览帧数；
    // targetFrames 只参与展示计算，不进入 signature，改秒数不会作废或重发 AI 分镜。
    const rawFrames = result.shots.map((shot) => shot.frames);
    let displayFrames = rawFrames;
    let fitted = false;
    if (typeof targetFrames === 'number' && targetFrames > 0) {
      try {
        displayFrames = fitShotFrames(rawFrames, targetFrames);
        fitted = true;
      } catch {
        displayFrames = rawFrames;
      }
    }
    const totalFrames = displayFrames.reduce((sum, frames) => sum + frames, 0);
    const sections: Array<{ chapter: string; items: Array<{ index: number; shot: Shot; plan: StoryboardPlan['shots'][number] }> }> = [];
    for (let i = start; i < end; i++) {
      const shot = result.shots[i]!;
      const itemPlan = planView.shots[i];
      if (!itemPlan) continue;
      const last = sections[sections.length - 1];
      if (last && last.chapter === itemPlan.chapter) {
        last.items.push({ index: i, shot, plan: itemPlan });
      } else {
        sections.push({ chapter: itemPlan.chapter, items: [{ index: i, shot, plan: itemPlan }] });
      }
    }
    return {
      total, pages, current, start, end, sections, frames: displayFrames,
      chapters: chapterCountOf(planView),
      totalSeconds: secondsLabel(totalFrames),
      aligned: typeof request.trackFrames === 'number',
      fitted,
    };
  }, [page, planView, request.trackFrames, result, targetFrames]);

  useEffect(() => {
    if (!preview) return;
    if (preview.current !== page) setPage(preview.current);
  }, [page, preview]);

  useEffect(() => {
    if (!focusSource.current) return;
    focusSource.current = false;
    const el = typeof document !== 'undefined' ? document.getElementById('planStoryboard') : null;
    el?.focus();
  }, [result]);

  useEffect(() => {
    if (!result || typeof document === 'undefined') return;
    const el = document.getElementById('storyboardPreview');
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > window.innerHeight) {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [result]);

  const isMv = request.kind === 'mv';

  const controls = (
    <section className="splanner" aria-label="分镜规划">
      {!preview && (
        <>
          <div className="splannerActions" role="group" aria-label="分镜操作">
            <button
              type="button"
              id="planStoryboard"
              className="primary splannerAiBtn"
              disabled={busy}
              onClick={() => void planWithAi()}
              aria-describedby="planStoryboardCost"
            >
              {busy && lastAction === 'ai' ? 'AI 分镜中…' : 'AI 分镜'}
            </button>
            {requiresPlan && (
              <button
                type="button"
                id="localMvPlan"
                className="minor"
                disabled={busy}
                onClick={planLocalMv}
              >
                本地按段分镜
              </button>
            )}
            {busy && (
              <button type="button" id="cancelPlanStoryboard" className="minor" onClick={cancel}>
                停止分镜
              </button>
            )}
            {!busy && error && (
              <button type="button" id="retryPlanStoryboard" className="minor" onClick={retry}>
                重试
              </button>
            )}
            {!busy && error && lastAction === 'ai' && onOpenSettings && (
              <button type="button" id="openModelSettingsFromPlan" className="minor" onClick={onOpenSettings}>
                打开模型设置
              </button>
            )}
          </div>
          <p className="splannerNote" id="planStoryboardCost">
            AI 分镜将调用 1 次编导模型，可能产生费用。
          </p>
          {busy && (
            <p className="splannerStatus" role="status" aria-live="polite">
              {lastAction === 'local' ? '正在本地按段分镜…' : 'AI 编导正在分镜，可点「停止分镜」取消…'}
            </p>
          )}
          {error && (
            <div className="splannerError" role="alert" id="planStoryboardError">
              <strong>分镜失败：</strong>{error}
            </div>
          )}
        </>
      )}
      {preview && result && (
        <div className="splannerPreview" id="storyboardPreview" aria-label="分镜预览">
          <div className="splannerPreviewHead">
            <strong role="status" aria-live="polite">
              已生成分镜 · {preview.total} 镜 · {preview.chapters} 章
            </strong>
            <div className="splannerPreviewBtns">
              <button
                type="button"
                id="backToSource"
                className="minor"
                disabled={busy}
                onClick={() => {
                  focusSource.current = true;
                  reset();
                }}
              >
                返回原稿
              </button>
            </div>
          </div>
          <p className="splannerTiming">
            {preview.fitted ? '按目标总时长对齐 ' : preview.aligned ? '已对齐音轨 ' : '预计 '}<strong>{preview.totalSeconds} 秒</strong>
          </p>
          <div className="splannerPages">
            <span>
              第 {preview.start + 1}–{preview.end} 镜
            </span>
            {preview.pages > 1 && (
              <span className="splannerPager" role="group" aria-label="分镜分页">
                <button type="button" id="prevPlanPage" className="minor" disabled={preview.current <= 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}>
                  上一页
                </button>
                <span aria-live="polite">{preview.current + 1} / {preview.pages}</span>
                <button type="button" id="nextPlanPage" className="minor" disabled={preview.current >= preview.pages - 1}
                  onClick={() => setPage((p) => Math.min(preview.pages - 1, p + 1))}>
                  下一页
                </button>
              </span>
            )}
          </div>
          <div className="splannerChapters">
            {preview.sections.map((section) => (
              <div key={section.chapter + '-' + section.items[0]!.index} className="splannerChapter">
                <h3 className="splannerChapterTitle">{section.chapter}</h3>
                <ol className="splannerShots">
                  {section.items.map(({ index, shot, plan: itemPlan }) => {
                    const caption = shot.draft.caption || itemPlan.caption || '';
                    const direction = (shot.direction || itemPlan.direction || '').replace(/(^|\n)\s*(?:景|人|曲)[：:]\s*/g, '$1').trim();
                    const speakerText = (itemPlan.speaker || shot.speaker || '').trim();
                    return (
                      <li key={shot.id} className="splannerShot">
                        <div className="splannerShotTop">
                          <span className="splannerShotNo">镜 {index + 1}</span>
                          <span className="splannerShotMeta">{secondsLabel(preview.frames[index] ?? shot.frames)} 秒</span>
                          {speakerText && <span className="splannerShotSpeaker">{speakerText}</span>}
                        </div>
                        <p className="splannerShotCaption">
                          <span className="splannerLabel">{isMv ? '歌词/字幕' : '文案/对白'}</span>
                          {clipText(caption, 64)}
                        </p>
                        <p className="splannerShotDirection">
                          <span className="splannerLabel">画面</span>
                          {clipText(direction, 80)}
                        </p>
                      </li>
                    );
                  })}
                </ol>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );

  return { result, busy, requiresPlan, controls, cancel, reset };
}
