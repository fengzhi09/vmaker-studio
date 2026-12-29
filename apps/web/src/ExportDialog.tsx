import React, { useEffect, useRef, useState } from 'react';
import { FPS, ProjectSchema, locate, totalFrames, voiceState, type Project } from '@vmaker/shared';
import type { Editor } from './editor';
import { Icon, draw, format } from './ui';
import { rpc } from './rpc';
import { CompletedUsage } from './UsageDialog';
import { PublishPanel } from './PublishPanel';
import { applyLocalRerender, localRerenderTargets, type LocalRerenderTarget } from './localRerender';
import { resolveRerenderRange } from './localRerenderRange';
import type { ReplaceProgress } from './replaceProgress';
import './ExportDialog.css';

type ClipMix = {
  model: string;
  tool: string;
  receipt: { returnedModel?: string; requestId?: string; tokens?: number };
  levels: { shot: number; gainDb: number }[];
};
type RenderResult = { url: string; frames: number; mix?: ClipMix };
type Progress = { done: number; total: number };
type PrepareImage = (id: string, src?: string) => Promise<void>;

type RerenderStatus = 'queued' | 'rendering' | 'saving' | 'done' | 'failed' | 'stopped';
type RerenderItem = LocalRerenderTarget & {
  status: RerenderStatus;
  progress: ReplaceProgress | null;
  message: string;
};
const RERENDER_STATUS_LABEL: Record<RerenderStatus, string> = {
  queued: '等待重渲', rendering: '正在重渲…', saving: '正在应用并保存…',
  done: '已完成', failed: '失败', stopped: '已停止',
};

type RerenderProgressView = {
  stage: string;
  frames: string;
  percent: string;
  bar: { value: number; max: number } | null;
};

function describeRerenderProgress(progress: ReplaceProgress | null | undefined): RerenderProgressView {
  if (!progress) return { stage: '正在准备首帧…', frames: '', percent: '', bar: null };
  const phase = progress.phase;
  if (phase === 'compositing') return { stage: '正在合成新镜头…', frames: '', percent: '', bar: null };
  if (phase === 'verifying') return { stage: '正在校验并保存新镜头…', frames: '', percent: '', bar: null };
  if (phase !== 'rendering') return { stage: '正在准备首帧…', frames: '', percent: '', bar: null };
  const done = progress.done;
  const total = progress.total;
  if (typeof done !== 'number' || typeof total !== 'number' || !Number.isFinite(done) || !Number.isFinite(total) || total <= 0) {
    return { stage: '正在渲染画面…', frames: '', percent: '', bar: null };
  }
  const totalFrames = Math.floor(total);
  if (totalFrames <= 0) return { stage: '正在渲染画面…', frames: '', percent: '', bar: null };
  const doneFrames = Math.min(Math.max(Math.floor(done), 0), totalFrames);
  const percent = Math.min(100, Math.floor((doneFrames / totalFrames) * 100));
  return {
    stage: '',
    frames: doneFrames + ' / ' + totalFrames + ' 帧',
    percent: percent + '%',
    bar: { value: doneFrames, max: totalFrames },
  };
}

type RenderPreset = '720p' | '1080p' | 'portrait';
const PRESET_INFO: Record<RenderPreset, { label: string; size: string }> = {
  '720p': { label: '16:9 横屏标准 (1280 × 720)', size: '1280 × 720' },
  '1080p': { label: '16:9 横屏高清 (1920 × 1080)', size: '1920 × 1080' },
  portrait: { label: '9:16 竖屏短剧 (720 × 1280)', size: '720 × 1280' },
};

function safeName(name: string): string {
  const cleaned = name.trim().replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '');
  return (cleaned || 'vmaker').slice(0, 60);
}

function triggerDownload(href: string, filename: string): void {
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  triggerDownload(url, filename);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message : fallback;
}

function listShots(nums: number[]): string {
  return nums.map((n) => `第 ${n} 镜`).join('、');
}

export function ExportDialog({ e, onClose }: { e: Editor; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const exportPanelRef = useRef<HTMLDivElement>(null);
  const renderBtnRef = useRef<HTMLButtonElement>(null);
  const exportTabRef = useRef<HTMLButtonElement>(null);
  const publishTabRef = useRef<HTMLButtonElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const renderingRef = useRef(false);
  const closingRef = useRef(false);
  const rerenderAbortRef = useRef<Map<string, AbortController>>(new Map());
  const rerenderStopRef = useRef(false);
  const projectRef = useRef(e.project);

  const [tab, setTab] = useState<'export' | 'publish'>('export');
  const [publishMounted, setPublishMounted] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [result, setResult] = useState<(RenderResult & { project: Project }) | null>(null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [audioMode, setAudioMode] = useState<'local' | 'mute' | 'agent'>('local');
  const [preset, setPreset] = useState<RenderPreset>('720p');
  const [savingFrame, setSavingFrame] = useState(false);
  const [rerenderItems, setRerenderItems] = useState<RerenderItem[]>([]);
  const [rerenderRunning, setRerenderRunning] = useState(false);
  const [rerenderStopping, setRerenderStopping] = useState(false);
  const [rangeOpen, setRangeOpen] = useState(false);
  const [rangeText, setRangeText] = useState('');

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    renderBtnRef.current?.focus();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      rerenderStopRef.current = true;
      for (const controller of rerenderAbortRef.current.values()) controller.abort();
      rerenderAbortRef.current.clear();
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    if (!result) return;
    exportPanelRef.current?.scrollTo({ top: 0 });
  }, [result]);

  const requestClose = () => {
    if (closingRef.current) return;
    closingRef.current = true;
    abortRef.current?.abort();
    abortRef.current = null;
    onClose();
  };

  const openPublish = () => {
    setPublishMounted(true);
    setTab('publish');
    window.requestAnimationFrame(() => publishTabRef.current?.focus());
  };

  const selectTab = (next: 'export' | 'publish') => {
    if (next === 'publish') {
      openPublish();
      return;
    }
    setTab('export');
    window.requestAnimationFrame(() => exportTabRef.current?.focus());
  };

  const handleTabKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
    ev.preventDefault();
    if (ev.key === 'Home') {
      setTab('export');
      exportTabRef.current?.focus();
    } else if (ev.key === 'End') {
      openPublish();
    } else {
      selectTab(tab === 'export' ? 'publish' : 'export');
    }
  };

  const shots = e.project.shots;
  const frames = totalFrames(shots);
  const seconds = (frames / FPS).toFixed(2);

  const states = shots.map((shot) => voiceState(shot));
  const readyNums: number[] = [];
  const staleNums: number[] = [];
  const shortNums: number[] = [];
  states.forEach((st, i) => {
    const n = i + 1;
    if (st === 'ready') readyNums.push(n);
    else if (st === 'stale') staleNums.push(n);
    else if (st === 'short') shortNums.push(n);
  });
  const hasVoice = readyNums.length + staleNums.length + shortNums.length > 0;
  const soundCount = e.project.sounds?.filter(s => !s.muted && s.gain > 0 && s.start < frames).length ?? 0;
  const hasAudio = hasVoice || soundCount > 0;
  const blockers = staleNums.length + shortNums.length;
  const mute = audioMode === 'mute';
  const agent = hasVoice && audioMode === 'agent';
  const blockedWithVoice = hasVoice && !mute && blockers > 0;
  const mutedOutput = !hasAudio || mute;

  async function runRender() {
    if (renderingRef.current) return;
    if (blockedWithVoice) {
      setError('有配音镜头已过期或镜头太短，需先处理，或改为静音导出。');
      return;
    }
    renderingRef.current = true;
    setRendering(true);
    setProgress(null);
    setResult(null);
    setError('');
    setStatus('正在准备导出…');
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const snapshot = JSON.parse(JSON.stringify(e.project)) as Project;
      const params: Record<string, unknown> = { project: snapshot };
      if (mute) params.mute = true;
      if (agent) params.agent = true;
      if (preset !== '720p') params.preset = preset;
      const res = await rpc<RenderResult>('media.render.mp4', params, {
        signal: controller.signal,
        onProgress: (done, total) => {
          if (controller.signal.aborted) return;
          setProgress({ done, total });
        },
      });
      if (controller.signal.aborted) return;
      if (agent && !res.mix) throw new Error('没有收到 AI 合成回执，无法确认混音结果。请检查服务版本。');
      setResult({ ...res, project: snapshot });
      const audioNote = mutedOutput
        ? '无声'
        : `含 ${readyNums.length} 段配音、${soundCount} 段音乐与音效`;
      setStatus(`导出完成：共 ${res.frames} 帧，${format(res.frames)}，${PRESET_INFO[preset].size}，${audioNote}。`);
    } catch (err) {
      if (controller.signal.aborted) {
        setStatus('已取消导出');
      } else {
        setStatus('');
        setError(errorMessage(err, '导出失败，请重试'));
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      renderingRef.current = false;
      setRendering(false);
      setProgress(null);
    }
  }

  function cancelRender() {
    const controller = abortRef.current;
    if (!controller) return;
    setStatus('正在取消导出…');
    controller.abort();
  }

  async function saveFrame() {
    if (savingFrame) return;
    setSavingFrame(true);
    setError('');
    const canvas = document.createElement('canvas');
    try {
      const all = e.project.shots;
      const { index, local } = locate(all, e.frame);
      const shot = all[index];
      const imageId = shot?.placed.image?.id;
      if (imageId) {
        const prepare = (window as unknown as { prepareImage?: PrepareImage }).prepareImage;
        if (typeof prepare !== 'function') {
          throw new Error('当前环境不支持加载画面图片，无法保存当前帧');
        }
        try {
          await prepare(imageId);
        } catch (imgErr) {
          throw new Error(`加载当前镜头背景图片失败：${errorMessage(imgErr, '图片不存在或无法读取')}`);
        }
      }
      canvas.width = 1280;
      canvas.height = 720;
      await draw(canvas, shot, local, shot.placed, false, all[index - 1], all[index + 1]);
      const filename = `${safeName(e.project.name)}-${format(e.frame).replace(/[.:]/g, '-')}.png`;
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((b) => {
          if (b) resolve(b);
          else reject(new Error('保存当前帧失败：无法生成 PNG'));
        }, 'image/png');
      });
      if (!closingRef.current) downloadBlob(blob, filename);
      setStatus('已保存当前帧 PNG，尺寸 1280 × 720。');
    } catch (err) {
      setStatus('');
      setError(errorMessage(err, '保存当前帧失败，请重试'));
    } finally {
      window.clearMediaShot?.(canvas);
      setSavingFrame(false);
    }
  }

  async function rerenderAll() {
    if (rerenderRunning || renderingRef.current) return;
    const selection = resolveRerenderRange(localRerenderTargets(e.project), e.project.shots.length, rangeText);
    if (!selection.ok) return;
    const starts = selection.targets;
    if (!starts.length) return;
    projectRef.current = e.project;
    rerenderStopRef.current = false;
    setRerenderStopping(false);
    setRerenderRunning(true);
    setError('');
    setRerenderItems(starts.map((item) => ({ ...item, status: 'queued', progress: null, message: '' })));
    const update = (shotId: string, patch: Partial<RerenderItem>) => {
      setRerenderItems((prev) => prev.map((item) => item.shotId === shotId ? { ...item, ...patch } : item));
    };
    let cursor = 0;
    let applyChain: Promise<void> = Promise.resolve();
    const applyAndSave = async (item: LocalRerenderTarget, raw: unknown) => {
      update(item.shotId, { status: 'saving', progress: null, message: '正在应用并保存…' });
      let applied: ReturnType<typeof applyLocalRerender>;
      try {
        applied = applyLocalRerender(projectRef.current, item.shotId, item.sourceId, raw);
      } catch (err) {
        update(item.shotId, { status: 'failed', progress: null, message: errorMessage(err, '应用重渲结果失败') });
        return;
      }
      if (!applied.changed) {
        update(item.shotId, { status: 'done', progress: null, message: '新镜头与原片一致，原片保留为候选' });
        return;
      }
      e.commit(applied.project);
      projectRef.current = applied.project;
      try {
        const saved = ProjectSchema.parse(await rpc<unknown>('project.save.one', { project: applied.project }));
        projectRef.current = saved;
        e.markSaved(saved);
        update(item.shotId, { status: 'done', progress: null, message: '已保存，原片保留为候选' });
      } catch (err) {
        const conflict = err instanceof Error && (err as { code?: string }).code === 'CONFLICT';
        update(item.shotId, {
          status: 'failed',
          progress: null,
          message: conflict
            ? '保存冲突：项目已在其他窗口更新，本镜结果未保存，请刷新后重试。'
            : `重渲已应用但保存失败：${errorMessage(err, '请稍后手动保存')}`,
        });
        if (conflict) {
          rerenderStopRef.current = true;
          for (const controller of rerenderAbortRef.current.values()) controller.abort();
        }
      }
    };
    const worker = async () => {
      while (!rerenderStopRef.current) {
        const index = cursor;
        cursor += 1;
        const item = starts[index];
        if (!item) return;
        const controller = new AbortController();
        rerenderAbortRef.current.set(item.shotId, controller);
        update(item.shotId, { status: 'rendering', progress: { phase: 'preparing' }, message: '' });
        try {
          const raw = await rpc<unknown>('model.rerender.one', { source: item.sourceId }, {
            signal: controller.signal,
            onRenderProgress: (progress) => {
              if (!controller.signal.aborted && !rerenderStopRef.current) update(item.shotId, { progress });
            },
          });
          if (controller.signal.aborted || rerenderStopRef.current) {
            update(item.shotId, { status: 'stopped', progress: null, message: '已停止，原片与候选未改动' });
          } else {
            const step = applyChain.then(() => applyAndSave(item, raw));
            applyChain = step.catch(() => undefined);
            await step;
          }
        } catch (err) {
          if (controller.signal.aborted || rerenderStopRef.current) {
            update(item.shotId, { status: 'stopped', progress: null, message: '已停止，原片与候选未改动' });
          } else {
            update(item.shotId, { status: 'failed', progress: null, message: errorMessage(err, '本机重渲失败，原片未改动') });
          }
        } finally {
          rerenderAbortRef.current.delete(item.shotId);
        }
      }
    };
    try {
      await Promise.all([worker(), worker()]);
    } finally {
      rerenderAbortRef.current.clear();
      setRerenderItems((prev) => prev.map((item) => item.status === 'queued'
        ? { ...item, status: 'stopped', message: '已停止，未重渲' } : item));
      rerenderStopRef.current = false;
      setRerenderStopping(false);
      setRerenderRunning(false);
    }
  }

  function stopRerenderAll() {
    if (!rerenderRunning) return;
    rerenderStopRef.current = true;
    setRerenderStopping(true);
    for (const controller of rerenderAbortRef.current.values()) controller.abort();
  }

  function saveProjectJson() {
    setError('');
    try {
      const json = JSON.stringify(e.project, null, 2);
      downloadBlob(new Blob([json], { type: 'application/json' }), `${safeName(e.project.name)}.vmaker.json`);
      setStatus(`已导出完整工程 JSON（${e.project.shots.length} 个镜头），可在新建工程时还原。换电脑时请一并携带存放图片、视频和音频的 media 目录。`);
    } catch (err) {
      setStatus('');
      setError(errorMessage(err, '导出工程 JSON 失败，请重试'));
    }
  }

  const pct = progress && progress.total > 0 ? Math.min(100, Math.floor((progress.done / progress.total) * 100)) : 0;
  const displayStatus = rendering && progress
    ? pct === 100 && agent ? '画面已就绪，正在分析配音并执行 AI 合成…' : `正在导出 ${pct}%（${progress.done} / ${progress.total} 帧）…`
    : status;
  const renderLabel = agent ? '确认 AI 合成并导出（调用 1 次）'
    : mutedOutput ? '导出静音 MP4' : '本机导出有声 MP4';
  const rerenderTargets = localRerenderTargets(e.project);
  const rerenderSuccess = rerenderItems.filter((item) => item.status === 'done').length;
  const rerenderFailed = rerenderItems.filter((item) => item.status === 'failed').length;
  const rerenderStopped = rerenderItems.filter((item) => item.status === 'stopped').length;
  const rerenderRange = resolveRerenderRange(rerenderTargets, shots.length, rangeText);
  const plannedTargets = rerenderRange.ok ? rerenderRange.targets : rerenderTargets;
  const rerenderScope = rerenderRunning || rerenderItems.length > 0 ? rerenderItems : plannedTargets;
  const rerenderRangeLocked = rendering || rerenderRunning;
  const rerenderButtonLabel = rerenderRange.ok && rerenderRange.specified
    ? `本机重渲指定 3D 镜头（${plannedTargets.length} 镜）`
    : `本机重渲全部 3D 镜头（${plannedTargets.length} 镜）`;

  return (
    <dialog
      id="exportDialog"
      ref={dialogRef}
      data-tab={tab}
      aria-labelledby="exportHeading"
      onCancel={(ev) => {
        ev.preventDefault();
        requestClose();
      }}
      onClose={() => requestClose()}
    >
      <header>
        <h1 id="exportHeading">导出</h1>
        <button type="button" className="icon" data-close title="关闭" aria-label="关闭" onClick={requestClose}>
          <Icon name="close" />
        </button>
      </header>
      <div className="exportTabs" role="tablist" aria-label="导出与发布" onKeyDown={handleTabKeyDown}>
        <button
          type="button"
          role="tab"
          id="exportTab"
          ref={exportTabRef}
          aria-selected={tab === 'export'}
          tabIndex={tab === 'export' ? 0 : -1}
          onClick={() => selectTab('export')}
        >
          导出
        </button>
        <button
          type="button"
          role="tab"
          id="publishTab"
          ref={publishTabRef}
          aria-selected={tab === 'publish'}
          tabIndex={tab === 'publish' ? 0 : -1}
          onClick={() => openPublish()}
        >
          发布
        </button>
      </div>
      <div className="exportTabPanel" role="tabpanel" id="exportPanel" aria-labelledby="exportTab" hidden={tab !== 'export'} ref={exportPanelRef}>
      {result && (
        <section className="exportResult" aria-label="导出结果">
          <div className="exportResultHead">
            <strong>成片已就绪</strong>
            <span>{PRESET_INFO[preset].size} · {mutedOutput ? '不含音频' : '含音频'} · {format(result.frames)}</span>
          </div>
          <a
            className="primary"
            id="download"
            href={result.url}
            download={`${safeName(e.project.name)}.mp4`}
          >
            <Icon name="arrow" />
            下载视频
          </a>
          <div className="exportPublishPrompt">
            <span>成片已导出，可前往勾选已授权账号并多平台发布。不会自动上传。</span>
            <button type="button" className="minor" id="goPublish" onClick={openPublish}>
              <Icon name="arrow" />
              前往多选发布
            </button>
          </div>
          {result.mix && (
            <details className="mixReceipt">
              <summary>AI 合成回执 · {result.mix.receipt.returnedModel ?? result.mix.model}</summary>
              <div>{result.mix.receipt.returnedModel ? '返回模型' : '请求模型'} {result.mix.receipt.returnedModel ?? result.mix.model}</div>
              {result.mix.receipt.requestId && <div>请求编号 {result.mix.receipt.requestId}</div>}
              <div>执行工具 {result.mix.tool} · 各镜实际增益</div>
              <div>{result.mix.levels.map(({ shot, gainDb }) => `第 ${shot} 镜 ${gainDb > 0 ? '+' : ''}${gainDb} dB`).join('，')}</div>
            </details>
          )}
          <details className="exportUsageDetails">
            <summary>查看成本明细</summary>
            <CompletedUsage key={result.url} project={result.project} />
          </details>
        </section>
      )}
      {(rerenderTargets.length > 0 || rerenderItems.length > 0) && (
        <section className="exportRerender" aria-label="本机重渲 3D 镜头">
          <div className="exportRerenderHead">
            <h2 className="exportSectionTitle">本机重渲 3D 镜头</h2>
            <span>{rerenderRunning ? '正在处理' : '最多同时 2 路'} · 仅本机已渲 3D</span>
          </div>
          <p className="exportRerenderScope" id="rerenderLocal3dScope">
            {rerenderRange.ok
              ? <>范围：{listShots(rerenderScope.map((item) => item.shotNo))}，共 {rerenderScope.length} 个已上片的本机 3D 镜头。复用已保存的 Three.js 配方和最新引擎，原片保留为候选，上片音频、时长、文字与剪辑不变；不调用新 AI，不产生额外费用。</>
              : '当前镜头编号无效，修正后才会开始重渲；留空可重渲全部本机 3D 镜头。'}
          </p>
          <div className="exportRerenderRangeEntry">
            <button
              type="button"
              className="minor"
              id="rerenderRangeToggle"
              aria-expanded={rangeOpen}
              aria-controls="rerenderRangePanel"
              disabled={rerenderRangeLocked}
              onClick={() => setRangeOpen((open) => !open)}
            >
              {rangeOpen ? '收起指定镜头' : (rerenderRange.ok ? '指定镜头' : '指定镜头（有误）')}
            </button>
          </div>
          {rangeOpen && (
            <div className="exportRerenderRange" id="rerenderRangePanel">
              <label htmlFor="rerenderShotRange">镜头编号</label>
              <input
                id="rerenderShotRange"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                maxLength={200}
                placeholder="留空为全部，如 1,3-5"
                value={rangeText}
                disabled={rerenderRangeLocked}
                aria-invalid={!rerenderRange.ok}
                aria-describedby={rerenderRange.ok ? 'rerenderRangeHint' : 'rerenderRangeHint rerenderRangeError'}
                onChange={(ev) => setRangeText(ev.target.value)}
              />
              <small id="rerenderRangeHint">留空保持全部；支持单镜与范围，如 1,3-5，中文逗号、顿号、分号和全角数字均可。</small>
              {!rerenderRange.ok && (
                <p className="exportWarn exportRerenderRangeError" id="rerenderRangeError" role="alert">{rerenderRange.message}</p>
              )}
            </div>
          )}
          <div className="exportRerenderActions">
            <button
              type="button"
              className="minor"
              id="rerenderLocal3d"
              aria-describedby="rerenderLocal3dScope"
              disabled={rendering || rerenderRunning || !rerenderRange.ok}
              onClick={() => void rerenderAll()}
            >
              <Icon name="film" />
              {rerenderButtonLabel}
            </button>
            {rerenderRunning && (
              <button type="button" className="minor" id="stopRerenderLocal3d" disabled={rerenderStopping} onClick={stopRerenderAll}>
                {rerenderStopping ? '正在停止…' : '停止重渲'}
              </button>
            )}
          </div>
          {rerenderItems.length > 0 && (
            <div className="exportRerenderStatus">
              <p className="exportRerenderSummary" id="rerenderLocal3dStatus" role="status" aria-live="polite">
                {rerenderRunning
                  ? (rerenderStopping
                    ? `正在停止重渲…已完成 ${rerenderSuccess} / ${rerenderItems.length} 镜，已完成镜头已保存。`
                    : `正在重渲：已完成 ${rerenderSuccess} / ${rerenderItems.length} 镜，最多同时 2 路。`)
                  : `重渲结束：成功 ${rerenderSuccess} 镜${rerenderFailed ? `，失败 ${rerenderFailed} 镜` : ''}${rerenderStopped ? `，未完成 ${rerenderStopped} 镜` : ''}。成功镜头已逐个保存，原片保留为候选，可直接导出。`}
              </p>
              <ul className="exportRerenderItems">
                {rerenderItems.map((item) => {
                  const view = describeRerenderProgress(item.progress);
                  const label = RERENDER_STATUS_LABEL[item.status];
                  const detail = item.status === 'rendering'
                    ? [view.stage, view.frames, view.percent].filter(Boolean).join(' · ')
                    : item.message && item.message !== label ? item.message : '';
                  return (
                    <li key={item.shotId} data-status={item.status}>
                      <div className="exportRerenderItemHead">
                        <strong>第 {item.shotNo} 镜</strong>
                        <span>{label}</span>
                      </div>
                      {detail && <span>{detail}</span>}
                      {item.status === 'rendering' && view.bar && (
                        <progress aria-label={`第 ${item.shotNo} 镜重渲进度`} value={view.bar.value} max={view.bar.max} />
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>
      )}
      <section className="exportOther" aria-label="保存其他文件">
        <h2 className="exportSectionTitle">保存其他文件</h2>
        <div className="exportOtherGrid">
          <div className="exportOtherItem">
            <span className="exportOtherText">
              <strong>当前帧 · PNG</strong>
              <small>仅当前画面，1280 × 720</small>
            </span>
            <button type="button" className="minor" id="saveFrame" disabled={savingFrame} onClick={() => void saveFrame()}>
              <Icon name="image" />
              {savingFrame ? '正在读取画面…' : '保存当前帧'}
            </button>
          </div>
          <div className="exportOtherItem">
            <span className="exportOtherText">
              <strong>工程文件 · 不包含全部媒体</strong>
              <small>JSON，换电脑时另带 media 目录</small>
            </span>
            <button type="button" className="minor" id="saveProject" onClick={saveProjectJson}>
              <Icon name="script" />
              导出工程 JSON
            </button>
          </div>
        </div>
      </section>
      <div className="exportQuickPresets" role="group" aria-label="常用导出规格">
        <span>常用规格</span>
        <button type="button" className={'chip' + (preset === '720p' && audioMode === 'local' ? ' active' : '')}
          aria-pressed={preset === '720p' && audioMode === 'local'}
          disabled={rendering}
          onClick={() => { setPreset('720p'); setAudioMode('local'); }}>横屏本机</button>
        <button type="button" className={'chip' + (preset === 'portrait' && audioMode === 'mute' ? ' active' : '')}
          aria-pressed={preset === 'portrait' && audioMode === 'mute'}
          disabled={rendering}
          onClick={() => { setPreset('portrait'); setAudioMode('mute'); }}>竖屏静音</button>
      </div>
      <section className="exportSection" aria-label="视频渲染设置">
      <h2 className="exportSectionTitle">视频渲染设置</h2>
      <p className="exportHint">未送入时间线的候选画面不会包含在内。视频画面 {PRESET_INFO[preset].size}、30 fps，按当前时间线共{' '}{frames} 帧，时长 {format(frames)}（{seconds} 秒）。</p>
      <p className="exportSummary" id="exportOutputSummary">
        输出：{preset === 'portrait' ? '720 × 1280 · 9:16 竖屏' : PRESET_INFO[preset].label} · {mutedOutput ? '不含音频' : '含音频'} · {format(frames)}（{seconds} 秒）
      </p>
      <fieldset className="exportAudio" disabled={rendering}>
        <legend>画面尺寸与画幅</legend>
        {(['720p', '1080p', 'portrait'] as const).map((key) => (
          <label className="exportRadio" key={key} htmlFor={`exportPreset-${key}`}>
            <input id={`exportPreset-${key}`} type="radio" name="exportPreset"
              checked={preset === key} onChange={() => setPreset(key)} />
            <span>{PRESET_INFO[key].label}</span>
          </label>
        ))}
      </fieldset>

      {hasAudio ? (
        <>
          <div className="exportVoiceSummary" aria-live="polite">
            <p>
              配音就绪 <b>{readyNums.length}</b> / {shots.length} 个镜头，音乐与音效 <b>{soundCount}</b> 段。
            </p>
            {staleNums.length > 0 && (
              <p className="exportWarn">
                {listShots(staleNums)} 的配音已过期（上片正文已修改），需先在「AI 制作」中重新生成配音。
              </p>
            )}
            {shortNums.length > 0 && (
              <p className="exportWarn">
                {listShots(shortNums)} 镜头时长不足以容纳完整配音，不会截断；需先延长镜头或重新配音。
              </p>
            )}
          </div>
          <fieldset className="exportAudio" disabled={rendering}>
            <legend>声音与合成</legend>
            <label className="exportRadio" htmlFor="exportLocal">
              <input id="exportLocal" type="radio" name="exportAudioMode" checked={audioMode === 'local'} onChange={() => setAudioMode('local')} />
              <span>本机合成 · 按时间线混音，不调用模型</span>
            </label>
            <label className="exportRadio" htmlFor="exportMute">
              <input id="exportMute" type="radio" name="exportAudioMode" checked={mute} onChange={() => setAudioMode('mute')} />
              <span>静音导出 · 跳过配音、音乐和音效</span>
            </label>
            {hasVoice && <label className="exportRadio" htmlFor="exportAgent">
              <input id="exportAgent" type="radio" name="exportAudioMode" checked={agent} onChange={() => setAudioMode('agent')} />
              <span>AI 合成 · 由已选剪辑模型逐镜平衡配音音量</span>
            </label>}
            {agent && (
              <small className="exportWarn">
                确认后调用 1 次，可能消耗额度。只发送镜头顺序、类型、帧率、画面和配音时长、音量数据。
                文稿和音视频留在本机，剪辑顺序和时长保持不变。
              </small>
            )}
          </fieldset>
          {blockedWithVoice && (
            <p className="exportWarn" role="alert">
              请先处理{' '}
              {[staleNums.length ? `过期配音：${listShots(staleNums)}` : '', shortNums.length ? `镜头过短：${listShots(shortNums)}` : '']
                .filter(Boolean)
                .join('；')}
              ，或改选「静音导出」。
            </p>
          )}
        </>
      ) : (
        <p>当前时间线没有可听音轨，将按无声 MP4 导出。</p>
      )}

      </section>
      </div>
      {tab === 'export' && <div className="exportFooter">
        {rendering && (
          <progress
            value={progress?.done ?? 0}
            max={progress?.total || 1}
            aria-label="导出进度"
            style={{ width: '100%' }}
          />
        )}
        <div className="exportFooterActions">
          <button
            type="button"
            id="renderMovie"
            ref={renderBtnRef}
            className="primary"
            onClick={() => void runRender()}
            disabled={rendering || blockedWithVoice || rerenderRunning}
          >
            <Icon name="film" />
            {renderLabel}
          </button>
          <button type="button" className="minor" id="cancelRender" hidden={!rendering} onClick={cancelRender}>
            取消导出
          </button>
        </div>
        <output id="exportStatus" aria-live="polite">
          {displayStatus}
        </output>
        {error && (
          <p className="exportError" role="alert">
            {error}
          </p>
        )}
      </div>}
      <div className="exportTabPanel" role="tabpanel" id="publishPanel" aria-labelledby="publishTab" hidden={tab !== 'publish'}>
        {publishMounted && <PublishPanel exportUrl={result?.url} defaultTitle={e.project.name} />}
      </div>
    </dialog>
  );
}
