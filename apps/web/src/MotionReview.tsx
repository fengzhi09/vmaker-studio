import { useEffect, useId, useRef, useState, type SyntheticEvent } from 'react';
import type { CharacterDesign } from '@vmaker/shared';
import { makeReviewBoard } from './reviewBoard';
import { errorText } from './projectUtils';
import { rpc } from './rpc';
import { GeometryCheck } from './GeometryCheck';
import { RepairPanel } from './RepairPanel';
import {
  canInspectGeometry, contactCoverageText, geometryAnomalyFrames, parseGeometryReport, type GeometryReport,
} from './geometryCheck';
import './MotionReview.css';

type CheckKind = '穿模' | '动作' | '协调' | '保真度';
type CheckStatus = 'issue' | 'uncertain' | 'clear';
type ReviewCheck = {
  kind: CheckKind;
  status: CheckStatus;
  frame: number;
  angle: 0 | 90;
  evidence: string;
  fix: string;
};
type ReviewReport = {
  model: 'MiniMax-M4';
  requestId?: string;
  tokens?: number;
  checks: ReviewCheck[];
  frames: number[];
  checkedAt: number;
  geometry?: GeometryReport;
};
type CheckOutcome =
  | { outcome: 'ok'; checks: ReviewCheck[]; geometry?: GeometryReport }
  | { outcome: 'error'; error: string }
  | { outcome: 'cancelled' };

const kinds: CheckKind[] = ['穿模', '动作', '协调', '保真度'];
const statuses: CheckStatus[] = ['issue', 'uncertain', 'clear'];
const statusLabels: Record<CheckStatus, string> = {
  issue: '有问题',
  uncertain: '无法确定',
  clear: '未发现明显问题',
};
const storagePrefix = 'vmaker.modelReview.v1:';
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;
const maxFrames = 12;
const maxRequestBytes = 6 * 1024 * 1024;

/** 报告与界面状态按模型、动作、设计图和服装隔离。 */
export function reviewScope(src: string, actionKey: string, design?: CharacterDesign): string {
  return JSON.stringify([
    src,
    actionKey,
    design ? [design.sheet, design.look, design.style, design.layout ?? null, design.outfit ?? null] : null,
  ]);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readFrames(value: unknown, limit?: number): number[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxFrames) return;
  const frames: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 1) return;
    if (limit !== undefined && item > limit) return;
    if (frames.length && item <= frames[frames.length - 1]) return;
    frames.push(item);
  }
  return frames;
}

function readPoses(value: unknown, frameCount: number): number[][] | undefined {
  if (!Array.isArray(value) || value.length !== frameCount) return;
  const poses: number[][] = [];
  for (const item of value) {
    if (!Array.isArray(item) || item.length !== 9) return;
    const row: number[] = [];
    for (const number of item) {
      if (typeof number !== 'number' || !Number.isFinite(number)) return;
      row.push(number);
    }
    poses.push(row);
  }
  return poses;
}

function readChecks(value: unknown, allowed: ReadonlySet<number>, source: string): ReviewCheck[] {
  if (!Array.isArray(value)) throw new Error(source + '缺少检查项');
  const byKind = new Map<CheckKind, ReviewCheck>();
  for (const item of value) {
    const row = asRecord(item);
    if (!row) throw new Error(source + '包含无效检查项');
    const kind = row.kind;
    if (typeof kind !== 'string' || !kinds.includes(kind as CheckKind) || byKind.has(kind as CheckKind)) {
      throw new Error(source + '的检查项缺失或重复');
    }
    const status = row.status;
    if (typeof status !== 'string' || !statuses.includes(status as CheckStatus)) {
      throw new Error(source + '的状态无效');
    }
    const frame = row.frame;
    if (typeof frame !== 'number' || !Number.isInteger(frame) || !allowed.has(frame)) {
      throw new Error(source + '返回了未抽样的帧号');
    }
    const angle = row.angle;
    if (angle !== 0 && angle !== 90) throw new Error(source + '的角度无效');
    if (typeof row.evidence !== 'string' || typeof row.fix !== 'string') {
      throw new Error(source + '的证据或建议无效');
    }
    byKind.set(kind as CheckKind, {
      kind: kind as CheckKind,
      status: status as CheckStatus,
      frame,
      angle,
      evidence: row.evidence,
      fix: row.fix,
    });
  }
  if (byKind.size !== kinds.length) throw new Error(source + '未包含全部四项检查');
  return kinds.map(kind => byKind.get(kind)!);
}

function forceFidelity(checks: ReviewCheck[], hasReference: boolean) {
  if (hasReference) return;
  const fidelity = checks.find(item => item.kind === '保真度')!;
  if (fidelity.status === 'uncertain') return;
  fidelity.status = 'uncertain';
  fidelity.evidence = '未发送人物设计图参考，无法判断保真度。';
  fidelity.fix = '如需检查保真度，请从带设计图的人物预览发起检查，或人工对照设计图。';
}

function parseReply(raw: unknown, frames: number[], hasReference: boolean): Omit<ReviewReport, 'frames' | 'checkedAt'> {
  const row = asRecord(raw);
  if (!row || row.model !== 'MiniMax-M4') throw new Error('MiniMax-M4 返回了无法识别的检查结果');
  const checks = readChecks(row.checks, new Set(frames), 'MiniMax-M4 返回的检查结果');
  forceFidelity(checks, hasReference);
  const result: Omit<ReviewReport, 'frames' | 'checkedAt'> = { model: 'MiniMax-M4', checks };
  if (row.requestId !== undefined) {
    if (typeof row.requestId !== 'string') throw new Error('MiniMax-M4 返回的请求编号无效');
    result.requestId = row.requestId;
  }
  if (row.tokens !== undefined) {
    if (typeof row.tokens !== 'number' || !Number.isFinite(row.tokens) || row.tokens < 0) {
      throw new Error('MiniMax-M4 返回的用量无效');
    }
    result.tokens = row.tokens;
  }
  return result;
}

function loadReport(storageKey: string, hasReference: boolean): ReviewReport | undefined {
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(storageKey);
    if (!raw) return;
    const row = asRecord(JSON.parse(raw));
    if (!row || row.model !== 'MiniMax-M4') return;
    const frames = readFrames(row.frames);
    if (!frames) return;
    const checks = readChecks(row.checks, new Set(frames), '本地检查报告');
    forceFidelity(checks, hasReference);
    if (typeof row.checkedAt !== 'number' || !Number.isFinite(row.checkedAt) || row.checkedAt < 0) return;
    const report: ReviewReport = { model: 'MiniMax-M4', checks, frames, checkedAt: row.checkedAt };
    if (row.requestId !== undefined) {
      if (typeof row.requestId !== 'string') return;
      report.requestId = row.requestId;
    }
    if (row.tokens !== undefined) {
      if (typeof row.tokens !== 'number' || !Number.isFinite(row.tokens) || row.tokens < 0) return;
      report.tokens = row.tokens;
    }
    if (row.geometry !== undefined) {
      try {
        report.geometry = parseGeometryReport(row.geometry);
      } catch {
        // 忽略损坏的本机几何证据，保留 M4 检查结果。
      }
    }
    return report;
  } catch {
    return;
  }
}

function storeReport(storageKey: string, report: ReviewReport): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(storageKey, JSON.stringify({
      model: report.model,
      checks: report.checks,
      frames: report.frames,
      checkedAt: report.checkedAt,
      ...(report.requestId !== undefined ? { requestId: report.requestId } : {}),
      ...(report.tokens !== undefined ? { tokens: report.tokens } : {}),
      ...(report.geometry !== undefined ? { geometry: report.geometry } : {}),
    }));
    return true;
  } catch {
    return false;
  }
}

function base64Image(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0 || !base64Pattern.test(value)) {
    throw new Error(label + '不是有效的纯 base64 JPEG 数据');
  }
  return value;
}

function formatTime(value: number): string {
  try {
    return new Date(value).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

function coverageText(report: ReviewReport, applicable: boolean): string {
  if (!applicable) {
    return '本机几何不适用此动作（需 24fps 原始模型的 clip:N 或下蹲/说话/抬手/递物/走路），M4 仅依据抽帧。';
  }
  const geometry = report.geometry;
  if (!geometry) return '本次无本机几何测量，M4 仅依据抽帧，未覆盖的几何问题不能据此排除。';
  if (!geometry.supported) {
    return '本机几何未覆盖：' + (geometry.reason.trim() || '当前模型或动作不支持')
      + '。M4 仅依据抽帧，未覆盖不等于通过。';
  }
  const missing: string[] = [];
  if (geometry.contact === undefined) missing.push('手部与衣物相交');
  if (geometry.sole === undefined) missing.push('鞋底与双脚腾空');
  if (geometry.ankle === undefined) missing.push('踝前后范围');
  return '已附本机 ' + geometry.hz + 'Hz 几何摘要（' + geometry.samples + ' 采样）：'
    + contactCoverageText(geometry)
    + (missing.length ? '；未检测：' + missing.join('、') + '（未检测不等于通过）' : '')
    + '；本机测量有覆盖范围，不等同于 M4 结论。';
}

function downloadReport(
  report: ReviewReport, actionLabel: string, actionKey: string, fps: number, geometry: GeometryReport | undefined,
) {
  const payload = {
    model: report.model,
    action: actionLabel,
    actionKey,
    fps,
    checkedAt: report.checkedAt,
    frames: report.frames,
    checks: report.checks,
    geometry: report.geometry ?? geometry ?? null,
    ...(report.requestId !== undefined ? { requestId: report.requestId } : {}),
    ...(report.tokens !== undefined ? { tokens: report.tokens } : {}),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'vmaker-motion-review-' + report.checkedAt + '.json';
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

const wideLayoutQuery = '(min-width: 900px)';

function closeExclusiveDetails(event: SyntheticEvent<HTMLDetailsElement>) {
  const target = event.currentTarget;
  if (!target.open) return;
  const group = target.dataset.exclusive;
  if (!group) return;
  const root = target.closest('.motionChecks, .motionReport');
  if (!root) return;
  root.querySelectorAll<HTMLDetailsElement>('details[data-exclusive]').forEach(node => {
    if (node !== target && node.dataset.exclusive === group && node.open) node.open = false;
  });
}

type MotionReviewProps = {
  src: string;
  actionKey: string;
  actionLabel: string;
  frames: number;
  fps?: 24 | 30;
  design?: CharacterDesign;
  projectId?: string;
  openRenderer: (canvas: HTMLCanvasElement, signal: AbortSignal) => Promise<(index: number, angle: number) => void | number[] | Promise<void>>;
  onStartReview: () => (resume: boolean) => void;
  onLocate: (frame: number, angle: 0 | 90) => void;
  page?: 'settings' | 'preview' | 'report' | 'repair';
  tabsId?: string;
  onPage?: (page: 'report' | 'repair') => void;
  onWork?: (work: 'report' | 'repair' | null) => void;
};

export function MotionReview({
  src, actionKey, actionLabel, frames: totalFrames, fps = 24, design, projectId, openRenderer, onStartReview, onLocate,
  page, tabsId, onPage, onWork,
}: MotionReviewProps) {
  const uid = useId();
  const storageKey = storagePrefix + reviewScope(src, actionKey, design);
  const [wideLayout, setWideLayout] = useState(() => (
    typeof window === 'undefined' || typeof window.matchMedia !== 'function'
      ? true
      : window.matchMedia(wideLayoutQuery).matches
  ));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(wideLayoutQuery);
    const update = () => setWideLayout(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const [report, setReport] = useState<ReviewReport | undefined>(() => loadReport(storageKey, !!design));
  const [previous, setPrevious] = useState<ReviewReport>();
  const [status, setStatus] = useState<'idle' | 'checking' | 'error'>('idle');
  const [stage, setStage] = useState<'inspect' | 'render' | 'analyze' | ''>('');
  const [error, setError] = useState('');
  const [stored, setStored] = useState(() => report !== undefined);
  const [done, setDone] = useState('');
  const geometryScope = src + '\n' + actionKey;
  const geometryApplicable = canInspectGeometry(fps, actionKey);
  const [geometry, setGeometry] = useState<GeometryReport | undefined>();
  const [geometryStatus, setGeometryStatus] = useState<'idle' | 'checking' | 'error'>('idle');
  const [geometryError, setGeometryError] = useState('');
  const [repairing, setRepairing] = useState(false);
  const running = useRef<{ controller: AbortController; finish: (resume: boolean) => void } | null>(null);
  const geometryRef = useRef<{ scope: string; report: GeometryReport } | null>(null);
  const geometryTask = useRef<{ scope: string; controller: AbortController; promise: Promise<GeometryReport | undefined> } | null>(null);
  const scopeRef = useRef(storageKey);

  useEffect(() => {
    if (scopeRef.current === storageKey) return;
    scopeRef.current = storageKey;
    const active = running.current;
    running.current = null;
    if (active) {
      active.controller.abort();
      active.finish(false);
    }
    const task = geometryTask.current;
    geometryTask.current = null;
    task?.controller.abort();
    geometryRef.current = null;
    setGeometry(undefined);
    setGeometryStatus('idle');
    setGeometryError('');
    const loaded = loadReport(storageKey, !!design);
    setReport(loaded);
    setStored(loaded !== undefined);
    setPrevious(undefined);
    setStatus('idle');
    setStage('');
    setError('');
    setDone('');
    setRepairing(false);
  }, [storageKey, design]);

  useEffect(() => () => {
    const active = running.current;
    running.current = null;
    if (active) {
      active.controller.abort();
      active.finish(false);
    }
    const task = geometryTask.current;
    geometryTask.current = null;
    task?.controller.abort();
  }, []);

  function runGeometry(ownerSignal?: AbortSignal, force = false): Promise<GeometryReport | undefined> {
    if (!geometryApplicable) return Promise.resolve(undefined);
    if (!force && geometryRef.current?.scope === geometryScope) return Promise.resolve(geometryRef.current.report);
    const existing = geometryTask.current;
    if (existing && existing.scope === geometryScope) {
      if (ownerSignal) {
        if (ownerSignal.aborted) existing.controller.abort();
        else ownerSignal.addEventListener('abort', () => existing.controller.abort(), { once: true });
      }
      return existing.promise;
    }
    if (force) {
      geometryRef.current = null;
      setGeometry(undefined);
    }
    const controller = new AbortController();
    const abortOwner = () => controller.abort();
    if (ownerSignal) {
      if (ownerSignal.aborted) controller.abort();
      else ownerSignal.addEventListener('abort', abortOwner, { once: true });
    }
    setGeometryError('');
    setGeometryStatus('checking');
    const promise = (async () => {
      try {
        if (controller.signal.aborted) return undefined;
        const raw = await rpc<unknown>('model.inspect.one', { src, key: actionKey }, { signal: controller.signal });
        if (controller.signal.aborted) return undefined;
        const parsed = parseGeometryReport(raw);
        if (controller.signal.aborted) return undefined;
        geometryRef.current = { scope: geometryScope, report: parsed };
        setGeometry(parsed);
        setGeometryError('');
        setGeometryStatus('idle');
        return parsed;
      } catch (err) {
        if (controller.signal.aborted) return undefined;
        setGeometryError(errorText(err));
        setGeometryStatus('error');
        return undefined;
      } finally {
        ownerSignal?.removeEventListener('abort', abortOwner);
        if (geometryTask.current?.controller === controller) {
          geometryTask.current = null;
          if (controller.signal.aborted && scopeRef.current === storageKey) setGeometryStatus('idle');
        }
      }
    })();
    geometryTask.current = { scope: geometryScope, controller, promise };
    return promise;
  }

  function checkGeometry() {
    if (running.current || geometryTask.current || repairing) return;
    void runGeometry(undefined, true);
  }

  function cancelGeometry() {
    if (running.current) return;
    const task = geometryTask.current;
    if (!task) return;
    geometryTask.current = null;
    task.controller.abort();
    setGeometryStatus('idle');
    setGeometryError('');
  }

  async function check(): Promise<CheckOutcome> {
    if (running.current || repairing) return { outcome: 'cancelled' };
    const controller = new AbortController();
    const finish = onStartReview();
    let renderAbort: AbortController | undefined;
    const abortRender = () => renderAbort?.abort();
    controller.signal.addEventListener('abort', abortRender, { once: true });
    running.current = { controller, finish };
    const before = report;
    setError('');
    setDone('');
    setStatus('checking');
    setStage(geometryApplicable ? 'inspect' : 'render');
    try {
      if (!Number.isInteger(totalFrames) || totalFrames < 1) throw new Error('当前动作没有可检查的帧');
      const actionName = Array.from(actionLabel.trim()).slice(0, 100).join('');
      if (!actionName) throw new Error('当前动作名称无效');
      let inspectionForReview: GeometryReport | undefined;
      if (geometryApplicable) {
        inspectionForReview = await runGeometry(controller.signal);
        if (controller.signal.aborted) return { outcome: 'cancelled' };
        setStage('render');
      }
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 640;
      renderAbort = new AbortController();
      const renderer = await openRenderer(canvas, renderAbort.signal);
      if (controller.signal.aborted) return { outcome: 'cancelled' };
      if (typeof renderer !== 'function') throw new Error('当前动作无法绘制检查图');
      let made: unknown;
      try {
        const emphasis = inspectionForReview
          ? geometryAnomalyFrames(inspectionForReview, actionKey, actionLabel, totalFrames)
          : [];
        made = await makeReviewBoard(canvas, renderer, totalFrames, actionLabel, design, controller.signal, emphasis);
      } finally {
        renderAbort.abort();
      }
      if (controller.signal.aborted) return { outcome: 'cancelled' };
      const boardRow = asRecord(made);
      if (!boardRow) throw new Error('抽帧结果无效');
      const picked = readFrames(boardRow.frames, totalFrames);
      if (!picked) throw new Error('抽帧编号无效：需为 1 到 12 个升序且不超过动作总帧数的帧号');
      const board = base64Image(boardRow.board, '网格抽帧图');
      const poses = readPoses(boardRow.poses, picked.length);
      let reference: string | undefined;
      if (design && boardRow.reference !== undefined) {
        reference = base64Image(boardRow.reference, '参考图');
      } else if (boardRow.reference !== undefined && typeof boardRow.reference !== 'string') {
        throw new Error('参考图数据无效');
      }
      const inspectionParam = geometryApplicable ? { src, key: actionKey } : undefined;
      const params: Record<string, unknown> = { action: actionName, frames: picked, fps, board };
      if (poses) params.poses = poses;
      if (reference) params.reference = reference;
      if (projectId) params.projectId = projectId;
      if (inspectionParam) params.inspection = inspectionParam;
      const encodedBytes = board.length + (reference?.length ?? 0)
        + new TextEncoder().encode(JSON.stringify({
          action: actionName, frames: picked, fps,
          ...(poses ? { poses } : {}),
          ...(projectId ? { projectId } : {}),
          ...(inspectionParam ? { inspection: inspectionParam } : {}),
        })).byteLength;
      if (encodedBytes > maxRequestBytes) {
        throw new Error('检查请求总大小不能超过 6 MiB，请减少抽帧数量或压缩图片。');
      }
      setStage('analyze');
      const reply = await rpc<unknown>('model.review.one', params, { signal: controller.signal });
      if (controller.signal.aborted || running.current?.controller !== controller) return { outcome: 'cancelled' };
      const parsed = parseReply(reply, picked, !!reference);
      const next: ReviewReport = {
        ...parsed,
        frames: picked,
        checkedAt: Date.now(),
        ...(inspectionForReview !== undefined ? { geometry: inspectionForReview } : {}),
      };
      setPrevious(before);
      setReport(next);
      setStored(storeReport(storageKey, next));
      setStatus('idle');
      setStage('');
      setDone('检查完成，结果如下。');
      return {
        outcome: 'ok',
        checks: next.checks,
        ...(next.geometry !== undefined ? { geometry: next.geometry } : {}),
      };
    } catch (err) {
      if (controller.signal.aborted || running.current?.controller !== controller) return { outcome: 'cancelled' };
      const message = errorText(err);
      setError(message);
      setStatus('error');
      setStage('');
      setDone('');
      return { outcome: 'error', error: message };
    } finally {
      renderAbort?.abort();
      controller.signal.removeEventListener('abort', abortRender);
      if (running.current?.controller === controller) {
        running.current = null;
        finish(true);
      }
    }
  }

  function cancel() {
    const active = running.current;
    if (!active) return;
    running.current = null;
    active.controller.abort();
    active.finish(true);
    setStatus('idle');
    setStage('');
    setError('');
    setDone('');
  }

  const checking = status === 'checking';
  const geometryChecking = geometryStatus === 'checking';
  const repairable = fps === 24 && /^[a-f0-9]{64}$/.test(src) && canInspectGeometry(fps, actionKey);
  const tabPanels = !!tabsId;
  const goReport = () => onPage?.('report');
  const goRepair = () => onPage?.('repair');
  const onWorkRef = useRef(onWork);
  onWorkRef.current = onWork;
  const currentWork: 'report' | 'repair' | null = repairing ? 'repair' : checking || geometryChecking ? 'report' : null;
  useEffect(() => {
    onWorkRef.current?.(currentWork);
  }, [currentWork]);
  useEffect(() => () => {
    onWorkRef.current?.(null);
  }, []);
  const hintId = uid + 'hint';
  const checkGroup = uid + 'checks';
  const compareGroup = uid + 'compare';
  const statusText = checking
    ? stage === 'inspect' ? '正在本机检查几何…'
      : stage === 'analyze' ? 'MiniMax-M4 正在检查动作…' : '正在抽取多角度帧图…'
    : done;
  const referenceNote = design ? '附设计图参考' : '不附设计图（保真度无法确定）';
  const billing = geometryApplicable
    ? '本机先做 120Hz 几何体检，再发送最多 12 张多角度关键帧给 M4 视觉复核（不上传原始 GLB，' + referenceNote + '）。'
    : '发送最多 12 张多角度关键帧给 M4 视觉复核（不上传原始 GLB，' + referenceNote + '）。';

  const content = <>
    <div className="motionReviewHead motionPanelHead">
      <h3 id={uid + 'title'}>M4 动作检查 · {actionLabel}</h3>
      {report && <small>
        {report.model} · {formatTime(report.checkedAt)}
        {report.tokens !== undefined ? ' · ' + report.tokens + ' tokens' : ''}
      </small>}
    </div>
    <div className="motionToolbar">
      <div className="motionToolbarGroup">
        <button type="button" className="assetPick" disabled={checking || repairing} aria-describedby={hintId}
          onClick={() => void check()}>
          {report ? '重新检查' : 'M4 检查动作'}
        </button>
        {checking && <button type="button" onClick={cancel}>取消检查</button>}
      </div>
      <div className="motionToolbarGroup motionToolbarEnd">
        {report && <button type="button" className="motionDownload"
          onClick={() => downloadReport(report, actionLabel, actionKey, fps, geometry)}>下载报告</button>}
        {report && tabPanels && <button type="button" className="assetPick" onClick={goRepair}>前往修复</button>}
      </div>
    </div>
    <p id={hintId} className="motionBilling">{billing}</p>
    <p className="motionStatus" role="status" aria-live="polite">
      {statusText && <>{checking && <progress aria-label={statusText}/>}{statusText}</>}
    </p>
    {error && <div className="motionProblem" role="alert">
      <p>检查失败：{error}</p>
      <button type="button" disabled={checking || repairing} onClick={() => void check()}>重试</button>
    </div>}
    {geometryApplicable && <GeometryCheck
      report={geometry}
      checking={geometryChecking}
      error={geometryError}
      locked={checking || repairing}
      frames={totalFrames}
      actionKey={actionKey}
      actionLabel={actionLabel}
      onCheck={checkGeometry}
      onCancel={cancelGeometry}
      onLocate={onLocate}
    />}
    {report && <div className="motionReport">
      <div className="motionReportHead">
        <h4>检查结果</h4>
        <small>抽帧 F{report.frames.join('、F')} · {stored ? '已保存在本机（不含图片），按模型、动作、设计图与服装隔离。' : '未能保存在本机，仅本次可见（不含图片）。'}</small>
      </div>
      <p className="motionCoverage">{coverageText(report, geometryApplicable)}</p>
      <ul className="motionChecks">
        {report.checks.map(item => {
          const old = previous?.checks.find(check => check.kind === item.kind);
          const changed = old ? old.status !== item.status : false;
          const moved = old ? old.frame !== item.frame || old.angle !== item.angle : false;
          const evidence = <>
            <p><span>证据</span><span>{item.evidence || '（无）'}</span></p>
            <p><span>建议</span><span>{item.fix || '（无）'}</span></p>
          </>;
          const compare = old ? <div className="motionCompare">
            <h5>与上次检查对照</h5>
            <ul>
              <li className={changed ? 'motionChanged' : ''}>
                <span>
                  <strong>{item.kind}</strong>：上次 {statusLabels[old.status]}（F{old.frame} · {old.angle}°）
                  → 本次 {statusLabels[item.status]}（F{item.frame} · {item.angle}°）
                  {changed ? '' : '，状态相同'}{moved ? '，定位帧或角度已变化' : ''}
                </span>
                <span className="motionOldEvidence">上次证据：{old.evidence || '（无）'}</span>
              </li>
            </ul>
          </div> : null;
          return <li key={item.kind} className={'motionCheck motion-' + item.status}>
            <div className="motionCheckHead">
              <strong>{item.kind}</strong>
              <span className="motionBadge">{statusLabels[item.status]}</span>
              <button type="button" className="motionLocate" disabled={checking}
                aria-label={'定位到' + item.kind + '的 F' + item.frame + ' · ' + item.angle + '°'}
                onClick={() => onLocate(item.frame, item.angle)}>
                定位 F{item.frame} · {item.angle}°
              </button>
            </div>
            {wideLayout ? <>
              {evidence}
              {compare && <details className="motionCompareGroup" name={compareGroup}
                data-exclusive={compareGroup} onToggle={closeExclusiveDetails}>
                <summary aria-label={'查看' + item.kind + '的上次检查对比'}>上次检查对比</summary>
                {compare}
              </details>}
            </> : <details className="motionCheckDetail" name={checkGroup}
              data-exclusive={checkGroup} onToggle={closeExclusiveDetails}>
              <summary aria-label={'查看' + item.kind + '的证据与建议' + (old ? '及上次检查对照' : '')}>
                证据与建议{old ? ' · 含上次检查对照' : ''}
              </summary>
              {evidence}
              {compare}
            </details>}
          </li>;
        })}
      </ul>
      <small className="motionCaveat">仅依据上述抽帧的多角度画面判断，其他帧或角度仍可能存在问题。</small>
    </div>}
  </>;

  const repairFallback = <div className="motionRepairEmpty">
    <h3>自动修复</h3>
    <p>当前模型或动作暂不支持自动修复。自动修复仅支持 24fps 原始模型的可检查动作（如走路、下蹲、说话、抬手、递物等）；M4 动作检查与本机几何检查不受影响。</p>
    <button type="button" className="assetPick" onClick={goReport}>返回检查报告</button>
  </div>;

  if (!tabPanels) return <section className="motionReview" aria-labelledby={uid + 'title'}>
    {content}
    {repairable && <RepairPanel
      key={storageKey}
      src={src}
      actionKey={actionKey}
      actionLabel={actionLabel}
      design={design}
      projectId={projectId}
      checks={report?.checks}
      geometry={geometry ?? report?.geometry}
      locked={checking || geometryChecking}
      checking={checking}
      checkStatus={checking ? statusText : ''}
      onInitialCheck={check}
      onCancelCheck={cancel}
      onBusyChange={busy => setRepairing(busy)}
    />}
  </section>;

  return <>
    <section className="motionPanel motionReportPanel" role="tabpanel"
      id={tabsId + '-panel-report'} aria-labelledby={tabsId + '-tab-report'} hidden={page !== 'report'}>
      {content}
    </section>
    <section className="motionPanel motionRepairPanel" role="tabpanel"
      id={tabsId + '-panel-repair'} aria-labelledby={tabsId + '-tab-repair'} hidden={page !== 'repair'}>
      {repairable ? <RepairPanel
        key={storageKey}
        src={src}
        actionKey={actionKey}
        actionLabel={actionLabel}
        design={design}
        projectId={projectId}
        checks={report?.checks}
        geometry={geometry ?? report?.geometry}
        locked={checking || geometryChecking}
        checking={checking}
        checkStatus={checking ? statusText : ''}
        onInitialCheck={check}
        onCancelCheck={cancel}
        visible={page === 'repair'}
        onCheckPage={goReport}
        onBusyChange={busy => setRepairing(busy)}
      /> : repairFallback}
    </section>
  </>;
}
