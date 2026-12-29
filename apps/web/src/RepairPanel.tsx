import { useEffect, useId, useRef, useState, type SyntheticEvent } from 'react';
import type { CharacterDesign } from '@vmaker/shared';
import { saveCharacterModel } from './characterDesign';
import {
  contactCoverageText, contactGarment, contactTargetOf, formatMeasure, type GeometryReport,
} from './geometryCheck';
import { errorText } from './projectUtils';
import {
  listRepairs, reviewVersion, runRepairLoop,
  type Check, type RepairEvent, type Version,
} from './repairLoop';
import './RepairPanel.css';

type PreviewAction = { key: string; label: string; duration: number };
type CharacterDraw = ((seconds: number, angle: number, measure?: boolean) => void | number[]) & {
  actions?: PreviewAction[];
};

type InitialCheckResult =
  | { outcome: 'ok'; checks: Check[]; geometry?: GeometryReport }
  | { outcome: 'error'; error: string }
  | { outcome: 'cancelled' };

type RepairPanelProps = {
  src: string;
  actionKey: string;
  actionLabel: string;
  design?: CharacterDesign;
  projectId?: string;
  checks?: Check[];
  geometry?: GeometryReport;
  locked: boolean;
  checking?: boolean;
  checkStatus?: string;
  onInitialCheck?: () => Promise<InitialCheckResult>;
  onCancelCheck?: () => void;
  onBusyChange: (busy: boolean) => void;
  visible?: boolean;
  onCheckPage?: () => void;
};

const statusLabels: Record<Check['status'], string> = {
  issue: '有问题',
  uncertain: '无法确定',
  clear: '未发现明显问题',
};
const roundOptions = [1, 2, 3, 4, 5] as const;
const fps = 24;

function formatTime(value: number): string {
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (part: number) => String(part).padStart(2, '0');
    return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' '
      + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
  } catch {
    return '';
  }
}

function signed(value: number, unit = ''): string {
  return (value > 0 ? '+' : '') + formatMeasure(value, 2) + unit;
}

function patchText(patch: Version['patch']): string {
  const parts: string[] = [];
  if (patch.refit) parts.push('按设计图重新拟合');
  if (patch.liftCm !== undefined) parts.push('垂直偏移 ' + signed(patch.liftCm, 'cm'));
  if (patch.armOutDeg !== undefined) parts.push('双臂外展 ' + signed(patch.armOutDeg, '°'));
  if (patch.swing !== undefined) parts.push('摆臂系数 ' + formatMeasure(patch.swing, 2));
  if (patch.curl !== undefined) parts.push('屈指增量 ' + signed(patch.curl));
  if (patch.leanDeg !== undefined) parts.push('躯干前倾 ' + signed(patch.leanDeg, '°'));
  if (patch.smooth !== undefined) parts.push('平滑权重 ' + formatMeasure(patch.smooth, 2));
  if (patch.hair) parts.push('发色 ' + patch.hair);
  if (patch.shoes) parts.push('鞋色 ' + patch.shoes);
  return parts.join('，');
}

function reviewStatus(checks: Check[]): Check['status'] {
  if (checks.some(item => item.status === 'issue')) return 'issue';
  if (checks.some(item => item.status === 'uncertain')) return 'uncertain';
  return 'clear';
}

function reviewLabel(checks: Check[]): string {
  const status = reviewStatus(checks);
  return status === 'issue' ? '仍有问题' : status === 'uncertain' ? '仍有无法确定项' : '未发现明显问题';
}

function reviewConclusion(checks: Check[]): string {
  const issue = checks.filter(item => item.status === 'issue');
  const uncertain = checks.filter(item => item.status === 'uncertain');
  if (!issue.length && !uncertain.length) return '未发现明显问题（仅就本次抽样画面与测量，不代表所有帧）。';
  const parts: string[] = [];
  if (issue.length) parts.push('仍有问题：' + issue.map(item => item.kind).join('、'));
  if (uncertain.length) parts.push('无法确定：' + uncertain.map(item => item.kind).join('、'));
  return parts.join('；') + '。';
}

function statusBadgeClass(checks?: Check[]): string {
  if (!checks) return 'repairBadge repairBadgePending';
  const status = reviewStatus(checks);
  return 'repairBadge repairBadge' + status[0].toUpperCase() + status.slice(1);
}

function mergeVersions(first: Version[], second: Version[]): Version[] {
  const map = new Map<string, Version>();
  for (const item of first) map.set(item.id, item);
  for (const item of second) {
    const previous = map.get(item.id);
    map.set(item.id, previous?.review && !item.review
      ? { ...item, review: previous.review }
      : item);
  }
  return [...map.values()].sort((a, b) => a.round - b.round || a.createdAt - b.createdAt);
}

type StoredRecommendation = { src: string; runId?: string; versionId?: string };
const recommendationPrefix = 'vmaker.modelRepair.recommend.v1:';

function recommendationKey(src: string, actionKey: string): string {
  return recommendationPrefix + JSON.stringify([src, actionKey]);
}

function readRecommendation(src: string, actionKey: string): StoredRecommendation | undefined {
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(recommendationKey(src, actionKey));
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const row = parsed as Record<string, unknown>;
    if (typeof row.src !== 'string' || !row.src) return;
    if (row.runId !== undefined && typeof row.runId !== 'string') return;
    if (row.versionId !== undefined && typeof row.versionId !== 'string') return;
    return {
      src: row.src,
      ...(typeof row.runId === 'string' ? { runId: row.runId } : {}),
      ...(typeof row.versionId === 'string' ? { versionId: row.versionId } : {}),
    };
  } catch {
    return;
  }
}

function writeRecommendation(src: string, actionKey: string, record: StoredRecommendation) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(recommendationKey(src, actionKey), JSON.stringify(record));
  } catch {
    // 本地存储不可用时仅在本次会话保留推荐版。
  }
}

function matchesRecommendation(record: StoredRecommendation, baseSrc: string, versions: Version[]): boolean {
  if (record.versionId === undefined && record.src === baseSrc && record.runId === undefined) return true;
  return versions.some(item => item.src === record.src
    && (record.versionId === undefined || item.id === record.versionId)
    && (record.runId === undefined || item.runId === record.runId));
}

function savedModelName(version: Version): string {
  const summary = Array.from(version.summary.trim().replace(/\s+/g, ' ')).slice(0, 24).join('');
  return '动作修复 · ' + (summary || version.src.slice(0, 8));
}

function versionOptionLabel(version: Version, recommended: boolean): string {
  const parts = ['第 ' + version.round + ' 轮'];
  const time = formatTime(version.createdAt);
  if (time) parts.push(time);
  if (recommended) parts.push('推荐');
  parts.push(version.review ? reviewLabel(version.review.checks) : '待复验');
  return parts.join(' · ');
}

function SaveVersionButton({ version }: { version: Version }) {
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState('');
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => {
    const request = active.current;
    active.current = null;
    request?.abort();
  }, []);
  async function store() {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    setBusy(true);
    setError('');
    setSaved('');
    try {
      const name = await saveCharacterModel(savedModelName(version), version.src, request.signal);
      if (!request.signal.aborted && active.current === request) setSaved(name);
    } catch (err) {
      if (!request.signal.aborted && active.current === request) setError(errorText(err));
    } finally {
      if (active.current === request) {
        active.current = null;
        setBusy(false);
      }
    }
  }
  function cancel() {
    const request = active.current;
    if (!request) return;
    active.current = null;
    request.abort();
    setBusy(false);
  }
  return <>
    <button type="button" className="motionDownload" disabled={busy} onClick={() => void store()}>
      {busy ? '正在存入…' : '存入 3D 模型库'}
    </button>
    {busy && <button type="button" onClick={cancel}>取消存入</button>}
    {error && <span className="repairSaveState repairProblem" role="alert">存入失败：{error}</span>}
    {saved && <span className="repairSaveState" role="status">已存为「{saved}」</span>}
  </>;
}

function EvidenceList({ checks }: { checks: Check[] }) {
  return <ul className="repairEvidence">
    {checks.map((item, index) => <li key={item.kind + '-' + index}>
      <strong>{item.kind}</strong>
      <span className={'repairCheck repair-' + item.status}>{statusLabels[item.status]}</span>
      <small>F{item.frame} · {item.angle}°</small>
      <span>{item.evidence || '（无证据）'}</span>
      {item.fix && <span className="repairFix">建议：{item.fix}</span>}
    </li>)}
  </ul>;
}

function geometryBrief(report: GeometryReport): string {
  if (!report.supported) return '本机几何未覆盖：' + (report.reason.trim() || '当前模型或动作不支持');
  const missing: string[] = [];
  if (report.contact === undefined) missing.push('手部与衣物相交');
  if (report.sole === undefined) missing.push('鞋底与双脚腾空');
  if (report.ankle === undefined) missing.push('踝前后范围');
  return contactCoverageText(report)
    + (missing.length ? '；未检测：' + missing.join('、') + '（不等于通过）' : '');
}

function GeometryEvidence({ report }: { report?: GeometryReport }) {
  if (!report) return <p className="repairMuted">复验未取得本机几何测量，未检测不等于通过。</p>;
  if (!report.supported) {
    return <p className="repairMuted">复验本机几何未覆盖：{report.reason.trim() || '当前模型或动作不支持'}；未覆盖不等于通过。</p>;
  }
  const target = contactTargetOf(report);
  const garment = target ? contactGarment(target) : undefined;
  const rows: string[] = [];
  if (report.contact === undefined) {
    rows.push('手部与衣物相交（裤腿/裙摆）：未检测（未覆盖）');
  } else {
    const label = '手部穿' + garment;
    rows.push(report.contact.count > 0
      ? label + '：相交 ' + report.contact.count + ' 次采样'
        + (report.contact.frame !== undefined ? '，首个命中 F' + report.contact.frame : '')
        + '（仅覆盖手部皮肤与' + garment + '三角面）'
      : label + '：0 次采样相交（仅覆盖手部皮肤与' + garment + '三角面）');
  }
  if (report.sole) {
    rows.push('鞋底最低 ' + formatMeasure(report.sole.minCm) + ' cm（F' + report.sole.frame + '），双脚腾空最高 '
      + formatMeasure(report.sole.flightCm) + ' cm');
  } else {
    rows.push('鞋底最低与双脚腾空：未检测（未覆盖）');
  }
  if (report.ankle) {
    rows.push('踝前后范围 ' + formatMeasure(report.ankle.rangeCm) + ' cm（最大偏离 F' + report.ankle.frame + '）');
  } else {
    rows.push('踝前后范围：未检测（未覆盖）');
  }
  if (report.opposition !== undefined) {
    rows.push('摆臂相关 ' + formatMeasure(report.opposition, 2));
  } else {
    rows.push('摆臂相关：未提供（覆盖不足或方差不足）');
  }
  return <>
    <p className="repairMuted">{report.hz}Hz · {report.samples} 个采样 · 本机测量，不是 M4 结论；未检测项不计为通过。</p>
    <ul className="repairGeometryList">
      {rows.map(row => <li key={row}>{row}</li>)}
    </ul>
  </>;
}

export function RepairPanel({
  src, actionKey, actionLabel, design, projectId, checks, geometry, locked,
  checking = false, checkStatus = '', onInitialCheck, onCancelCheck, onBusyChange,
  visible = true,
}: RepairPanelProps) {
  const uid = useId();
  const evidenceGroupName = uid + 'evidence';
  const [limit, setLimit] = useState(5);
  const [versions, setVersions] = useState<Version[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(true);
  const [listError, setListError] = useState('');
  const [listNonce, setListNonce] = useState(0);
  const [running, setRunning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [checkError, setCheckError] = useState('');
  const [activeRunId, setActiveRunId] = useState('');
  const [runEvent, setRunEvent] = useState<RepairEvent>();
  const [runError, setRunError] = useState('');
  const [stopped, setStopped] = useState<string>();
  const [recommendation, setRecommendation] = useState<StoredRecommendation | undefined>(
    () => readRecommendation(src, actionKey),
  );
  const [reviewingId, setReviewingId] = useState('');
  const [reviewErrorId, setReviewErrorId] = useState('');
  const [reviewError, setReviewError] = useState('');
  const [selectedVersionId, setSelectedVersionId] = useState('');
  const [previewOriginal, setPreviewOriginal] = useState(false);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [previewDraw, setPreviewDraw] = useState<CharacterDraw>();
  const [previewActionIndex, setPreviewActionIndex] = useState(-1);
  const [previewStart, setPreviewStart] = useState(0);
  const [previewFrames, setPreviewFrames] = useState(1);
  const [previewFrame, setPreviewFrame] = useState(0);
  const [previewAngle, setPreviewAngle] = useState<0 | 90>(0);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const previewCanvas = useRef<HTMLCanvasElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const runController = useRef<AbortController | null>(null);
  const reviewController = useRef<AbortController | null>(null);
  const scopeRef = useRef(src + '\n' + actionKey);
  const startingRef = useRef(false);
  const lifeRef = useRef(0);
  const seenVersions = useRef<Map<string, Version>>(new Map());
  const runVersions = useRef<Map<string, Version>>(new Map());

  const hasReport = checks !== undefined && checks.length > 0;
  const busy = running || starting || locked || reviewingId !== '';
  const recommendedSrc = recommendation?.src;
  const recommendationReady = recommendation !== undefined && matchesRecommendation(recommendation, src, versions);
  const isRecommended = (item: Version) => recommendationReady && recommendedSrc !== undefined
    && item.src === recommendedSrc
    && (recommendation?.versionId === undefined || item.id === recommendation.versionId);
  const bestVersion = recommendedSrc === undefined ? undefined
    : versions.find(item => item.src === recommendedSrc
      && (recommendation?.versionId === undefined || item.id === recommendation.versionId));
  const recommendedVersion = versions.find(isRecommended);
  const latestVersion = versions.reduce<Version | undefined>((latest, item) => {
    if (!latest) return item;
    if (item.createdAt !== latest.createdAt) return item.createdAt > latest.createdAt ? item : latest;
    return item.round >= latest.round ? item : latest;
  }, undefined);
  const activeBatchVersion = activeRunId === '' ? undefined : versions.reduce<Version | undefined>((latest, item) => {
    if (item.runId !== activeRunId) return latest;
    return !latest || item.round >= latest.round ? item : latest;
  }, undefined);
  const selectedVersion = versions.find(item => item.id === selectedVersionId)
    ?? recommendedVersion ?? activeBatchVersion ?? latestVersion;
  const selectedReview = selectedVersion?.review;
  const selectedIsBest = selectedVersion !== undefined && isRecommended(selectedVersion);
  const selectedReviewing = selectedVersion !== undefined && reviewingId === selectedVersion.id;
  const selectedPatch = selectedVersion ? patchText(selectedVersion.patch) : '';
  const previewTarget = selectedVersion === undefined ? undefined
    : previewOriginal ? src : selectedVersion.src;
  const shownFrame = Math.min(previewFrame, Math.max(0, previewFrames - 1));
  const reviewingVersion = versions.find(item => item.id === reviewingId);
  const reviewErrorVersion = versions.find(item => item.id === reviewErrorId);
  const recommendedText = recommendedSrc === undefined ? ''
    : recommendedSrc === src ? '原版（未修改）'
      : bestVersion ? '第 ' + bestVersion.round + ' 轮修复版（' + (bestVersion.review ? reviewLabel(bestVersion.review.checks) : '待复验') + '）'
        : recommendedSrc.slice(0, 12);

  useEffect(() => {
    const nextScope = src + '\n' + actionKey;
    if (scopeRef.current === nextScope) return;
    scopeRef.current = nextScope;
    lifeRef.current += 1;
    const hadWork = runController.current !== null || reviewController.current !== null || startingRef.current;
    const run = runController.current;
    runController.current = null;
    run?.abort();
    const review = reviewController.current;
    reviewController.current = null;
    review?.abort();
    startingRef.current = false;
    seenVersions.current.clear();
    runVersions.current.clear();
    setVersions([]);
    setStopped(undefined);
    setRecommendation(readRecommendation(src, actionKey));
    setRunError('');
    setCheckError('');
    setStarting(false);
    setActiveRunId('');
    setRunEvent(undefined);
    setReviewingId('');
    setReviewErrorId('');
    setReviewError('');
    setSelectedVersionId('');
    setPreviewOriginal(false);
    setPreviewNonce(0);
    setPreviewFrame(0);
    setPreviewAngle(0);
    setPreviewFrames(1);
    setPreviewLoading(false);
    setPreviewError('');
    setPreviewDraw(undefined);
    setPreviewActionIndex(-1);
    setRunning(false);
    if (hadWork) onBusyChange(false);
  }, [src, actionKey]);

  useEffect(() => () => {
    lifeRef.current += 1;
    const hadWork = runController.current !== null || reviewController.current !== null || startingRef.current;
    const run = runController.current;
    runController.current = null;
    run?.abort();
    const review = reviewController.current;
    reviewController.current = null;
    review?.abort();
    startingRef.current = false;
    if (hadWork) onBusyChange(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoadingVersions(true);
    setListError('');
    listRepairs(src, actionKey, controller.signal).then(list => {
      if (controller.signal.aborted) return;
      rememberVersions(list);
      setVersions(previous => mergeVersions(previous, list));
      setLoadingVersions(false);
    }).catch(err => {
      if (controller.signal.aborted) return;
      setListError(errorText(err));
      setLoadingVersions(false);
    });
    return () => controller.abort();
  }, [src, actionKey, listNonce]);

  useEffect(() => {
    setPreviewOriginal(false);
  }, [selectedVersion?.id]);

  useEffect(() => {
    const container = detailRef.current;
    if (!container) return;
    container.querySelectorAll<HTMLDetailsElement>('details.repairEvidenceGroup[open]').forEach(item => {
      item.open = false;
    });
  }, [selectedVersion?.id]);

  function handleEvidenceToggle(event: SyntheticEvent<HTMLDetailsElement>) {
    const current = event.currentTarget;
    if (!current.open) return;
    const container = detailRef.current;
    if (!container) return;
    container.querySelectorAll<HTMLDetailsElement>('details.repairEvidenceGroup[open]').forEach(item => {
      if (item !== current) item.open = false;
    });
  }

  function rememberVersions(list: Version[]) {
    for (const item of list) seenVersions.current.set(item.id, item);
  }

  async function syncList(signal: AbortSignal): Promise<Version[] | undefined> {
    try {
      const list = await listRepairs(src, actionKey, signal);
      return signal.aborted ? undefined : list;
    } catch {
      // 保留已经取得的逐轮版本，不因列表刷新失败丢弃。
      return;
    }
  }

  function makeRecommendation(bestSrc: string, list?: Version[]): StoredRecommendation {
    if (bestSrc === src) return { src: bestSrc };
    const found = [...runVersions.current.values()].find(item => item.src === bestSrc)
      ?? list?.filter(item => item.src === bestSrc).sort((a, b) => b.createdAt - a.createdAt)[0]
      ?? [...seenVersions.current.values()].find(item => item.src === bestSrc);
    return {
      src: bestSrc,
      ...(found ? { versionId: found.id, runId: found.runId } : {}),
    };
  }

  async function launchRepair(actionName: string, repairChecks: Check[], repairGeometry: GeometryReport | undefined) {
    if (runController.current || reviewController.current) return;
    const controller = new AbortController();
    runController.current = controller;
    setRunning(true);
    onBusyChange(true);
    runVersions.current.clear();
    setRunError('');
    setStopped(undefined);
    setRecommendation(undefined);
    setRunEvent(undefined);
    setSelectedVersionId('');
    setActiveRunId('');
    try {
      const result = await runRepairLoop({
        src, key: actionKey, action: actionName, projectId, design,
        checks: repairChecks, geometry: repairGeometry, limit,
      }, controller.signal, event => {
        if (controller.signal.aborted || runController.current !== controller) return;
        setRunEvent(event);
        if (event.version) {
          seenVersions.current.set(event.version.id, event.version);
          runVersions.current.set(event.version.id, event.version);
          setActiveRunId(event.version.runId);
          setVersions(previous => mergeVersions(previous, [event.version!]));
        }
      });
      if (controller.signal.aborted || runController.current !== controller) return;
      const list = await syncList(controller.signal);
      if (controller.signal.aborted || runController.current !== controller) return;
      if (list) {
        rememberVersions(list);
        setVersions(previous => mergeVersions(previous, list));
      }
      setStopped(result.reason || '已完成');
      if (result.bestSrc) {
        const record = makeRecommendation(result.bestSrc, list);
        setRecommendation(record);
        writeRecommendation(src, actionKey, record);
      } else {
        setRecommendation(undefined);
      }
      setSelectedVersionId('');
    } catch (err) {
      if (controller.signal.aborted || runController.current !== controller) return;
      const list = await syncList(controller.signal);
      if (controller.signal.aborted || runController.current !== controller) return;
      if (list) {
        rememberVersions(list);
        setVersions(previous => mergeVersions(previous, list));
      }
      setRunError(errorText(err));
    } finally {
      if (runController.current === controller) {
        runController.current = null;
        setRunning(false);
        setRunEvent(undefined);
        onBusyChange(false);
      }
    }
  }

  async function startRepair() {
    if (runController.current || reviewController.current || startingRef.current || locked) return;
    const actionName = Array.from(actionLabel.trim()).slice(0, 100).join('');
    if (!actionName) {
      setRunError('当前动作名称无效');
      return;
    }
    let repairChecks = checks;
    let repairGeometry = geometry;
    if (!hasReport) {
      if (!onInitialCheck) return;
      const scopeStart = scopeRef.current;
      const lifeStart = lifeRef.current;
      startingRef.current = true;
      setStarting(true);
      setCheckError('');
      setRunError('');
      setStopped(undefined);
      onBusyChange(true);
      let outcome: InitialCheckResult;
      try {
        outcome = await onInitialCheck();
      } catch (err) {
        outcome = { outcome: 'error', error: errorText(err) };
      }
      if (scopeRef.current !== scopeStart || lifeRef.current !== lifeStart) {
        startingRef.current = false;
        return;
      }
      startingRef.current = false;
      setStarting(false);
      if (outcome.outcome === 'error') {
        setCheckError(outcome.error || '未知错误');
        onBusyChange(false);
        return;
      }
      if (outcome.outcome !== 'ok') {
        onBusyChange(false);
        return;
      }
      if (!outcome.checks.length) {
        setCheckError('初检未返回检查结果');
        onBusyChange(false);
        return;
      }
      repairChecks = outcome.checks;
      repairGeometry = outcome.geometry ?? geometry;
    }
    if (!repairChecks || repairChecks.length === 0) {
      if (!hasReport) onBusyChange(false);
      return;
    }
    await launchRepair(actionName, repairChecks, repairGeometry);
  }

  function cancelInitialCheck() {
    if (!starting && !checking) return;
    onCancelCheck?.();
  }

  function cancelRun() {
    const controller = runController.current;
    if (!controller) return;
    runController.current = null;
    controller.abort();
    setRunning(false);
    setRunEvent(undefined);
    setStopped('已取消自动修复，已生成的版本保留。');
    onBusyChange(false);
  }

  async function retryReview(version: Version) {
    if (runController.current || reviewController.current || locked) return;
    const controller = new AbortController();
    reviewController.current = controller;
    setReviewingId(version.id);
    setReviewErrorId('');
    setReviewError('');
    onBusyChange(true);
    try {
      const updated = await reviewVersion(version, design, projectId, controller.signal, undefined, geometry);
      if (controller.signal.aborted || reviewController.current !== controller) return;
      setVersions(previous => mergeVersions(previous, [updated]));
    } catch (err) {
      if (controller.signal.aborted || reviewController.current !== controller) return;
      setReviewErrorId(version.id);
      setReviewError(errorText(err));
    } finally {
      if (reviewController.current === controller) {
        reviewController.current = null;
        setReviewingId('');
        onBusyChange(false);
      }
    }
  }

  function cancelReview() {
    const controller = reviewController.current;
    if (!controller) return;
    reviewController.current = null;
    controller.abort();
    setReviewingId('');
    onBusyChange(false);
  }

  function clearPreviewCanvas() {
    const canvas = previewCanvas.current;
    if (!canvas) return;
    try {
      canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    } catch {
      // 画布不可用时无需清理。
    }
  }

  useEffect(() => {
    if (!visible || !previewTarget) {
      setPreviewPlaying(false);
      setPreviewLoading(false);
      setPreviewError('');
      setPreviewDraw(undefined);
      setPreviewActionIndex(-1);
      return;
    }
    const canvas = previewCanvas.current;
    if (!canvas) return;
    const controller = new AbortController();
    setPreviewDraw(undefined);
    setPreviewError('');
    setPreviewLoading(true);
    setPreviewPlaying(false);
    setPreviewActionIndex(-1);
    (async () => {
      try {
        if (typeof window.openCharacter !== 'function') throw new Error('当前环境不支持模型预览');
        const opener = window.openCharacter as unknown as (
          targetCanvas: HTMLCanvasElement, modelSrc: string, signal: AbortSignal,
        ) => Promise<CharacterDraw>;
        const next = await opener(canvas, previewTarget, controller.signal);
        if (controller.signal.aborted) return;
        const actions = next.actions ?? [];
        const index = actions.findIndex(item => item.key === actionKey);
        if (index < 0) throw new Error('模型中未找到动作：' + actionLabel);
        const start = actions.slice(0, index).reduce((sum, item) => sum + item.duration, 0);
        const total = Math.max(1, Math.round(actions[index].duration * fps));
        setPreviewStart(start);
        setPreviewActionIndex(index);
        setPreviewFrames(total);
        setPreviewFrame(previous => Math.min(Math.max(0, previous), total - 1));
        setPreviewDraw(() => next);
        setPreviewLoading(false);
      } catch (err) {
        if (controller.signal.aborted) return;
        setPreviewDraw(undefined);
        clearPreviewCanvas();
        setPreviewError(errorText(err));
        setPreviewLoading(false);
      }
    })();
    return () => {
      controller.abort();
      clearPreviewCanvas();
    };
  }, [visible, previewTarget, previewNonce, actionKey, actionLabel]);

  useEffect(() => {
    if (!visible || !previewDraw || previewActionIndex < 0) return;
    try {
      previewDraw(previewStart + previewFrame / fps, previewAngle);
    } catch (err) {
      setPreviewError(errorText(err));
      setPreviewPlaying(false);
    }
  }, [visible, previewDraw, previewActionIndex, previewStart, previewFrame, previewAngle]);

  useEffect(() => {
    if (!visible || !previewPlaying || !previewDraw) return;
    let handle = 0;
    let last = performance.now();
    let current = previewFrame;
    const tick = (now: number) => {
      const elapsed = (now - last) / 1000;
      last = now;
      current += elapsed * fps;
      if (current >= previewFrames - 1) {
        setPreviewFrame(previewFrames - 1);
        setPreviewPlaying(false);
        return;
      }
      setPreviewFrame(Math.max(0, Math.floor(current)));
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [visible, previewPlaying, previewDraw, previewFrames]);

  function togglePreviewPlay() {
    if (!previewDraw) return;
    if (previewPlaying) {
      setPreviewPlaying(false);
      return;
    }
    if (previewFrame >= previewFrames - 1) setPreviewFrame(0);
    setPreviewPlaying(true);
  }

  const currentRound = runEvent?.round ?? 0;
  const progressLabel = '自动修复进度，第 ' + Math.max(1, currentRound) + ' 轮，最多 ' + limit + ' 轮';
  const progressValue = Math.min(Math.max(currentRound, 0), limit);
  const progressIndeterminate = progressValue >= limit;
  const statusText = running
    ? !runEvent ? '正在启动自动修复…'
      : runEvent.phase === 'review' ? '第 ' + runEvent.round + ' 轮：MiniMax-M4 正在复验修复版…'
        : runEvent.phase === 'done' ? '第 ' + runEvent.round + ' 轮完成。'
          : '第 ' + runEvent.round + ' 轮：MiniMax-M4 正在检查并生成修复版…'
    : '';
  const reviewStatusText = reviewingId === '' ? ''
    : reviewingVersion ? 'MiniMax-M4 正在复验第 ' + reviewingVersion.round + ' 轮版本…'
      : 'MiniMax-M4 正在复验所选版本…';
  const checkInProgress = starting || (checking && !running);
  const checkLiveText = checkInProgress
    ? (starting ? '初检：' : hasReport ? '检查：' : '初检：')
      + (checkStatus || (starting ? '正在准备初检…' : '正在检查动作…'))
    : '';
  const liveText = checkLiveText !== '' ? checkLiveText : running ? statusText : reviewStatusText;
  const outcomeText = stopped === undefined ? ''
    : recommendationReady && recommendedSrc !== undefined
      ? stopped.replace(/[。；;]+$/u, '') + '；推荐 ' + recommendedText + '。'
      : stopped || '已完成';
  const optionLabels = new Map<string, string>();
  const optionLabelCounts = new Map<string, number>();
  for (const version of versions) {
    const label = versionOptionLabel(version, isRecommended(version));
    optionLabels.set(version.id, label);
    optionLabelCounts.set(label, (optionLabelCounts.get(label) ?? 0) + 1);
  }
  for (const version of versions) {
    const label = optionLabels.get(version.id)!;
    if ((optionLabelCounts.get(label) ?? 0) > 1) {
      optionLabels.set(version.id, label + ' · ' + version.src.slice(0, 6));
    }
  }

  return <section className="repairPanel" aria-label="修复与复验">
    <div className="repairBar">
      <fieldset className="repairRounds">
        <legend>最多轮数</legend>
        {roundOptions.map(value => {
          const id = uid + 'round' + value;
          return <label key={value} htmlFor={id}>
            <input id={id} type="radio" name={uid + 'rounds'} value={value}
              checked={limit === value} disabled={busy} onChange={() => setLimit(value)}/>
            <span>{value}</span>
          </label>;
        })}
      </fieldset>
      {hasReport ? (
        <button type="button" className="assetPick repairStart" disabled={busy}
          aria-label="M4 自动修复并复验" aria-describedby={uid + 'note'} onClick={() => void startRepair()}>
          {running ? '正在自动修复…' : '开始自动修复'}
        </button>
      ) : (
        <button type="button" className="assetPick repairStart" disabled={busy || !onInitialCheck}
          aria-label="M4 检查并修复" aria-describedby={uid + 'note'} onClick={() => void startRepair()}>
          {starting ? '正在初检…' : 'M4 检查并修复'}
        </button>
      )}
      {running && <button type="button" className="repairCancel" onClick={cancelRun}>取消修复</button>}
      {!running && (starting || checking) && <button type="button" className="repairCancel" onClick={cancelInitialCheck}>取消检查</button>}
      <p id={uid + 'note'} className="repairNote">
        {hasReport ? '每轮最多 2 次 M4，按量计费。' : '初检 1 次，每轮最多 2 次 M4，按量计费。'}
      </p>
    </div>
    <div className="repairLive">
      {liveText && <p className="repairStatus" role="status" aria-live="polite">
        {running && <progress aria-label={progressLabel} value={progressIndeterminate ? undefined : progressValue} max={limit}/>}
        {checkInProgress && <progress aria-label={checkLiveText}/>}
        {liveText}
      </p>}
      {reviewingId !== '' && <button type="button" className="repairCancelReview" onClick={cancelReview}>取消复验</button>}
    </div>
    {outcomeText && <div className="repairOutcome" role="status" aria-live="polite">
      <p><strong>自动修复</strong><span>{outcomeText}</span></p>
    </div>}
    {!hasReport && checkError && <div className="repairProblem" role="alert">
      <p>初检失败：{checkError}。未开始自动修复。</p>
    </div>}
    {runError && <div className="repairProblem" role="alert">
      <p>自动修复失败：{runError}。已生成的版本仍保留。</p>
    </div>}
    {reviewErrorId !== '' && reviewError && <div className="repairProblem" role="alert">
      <p>复验失败{reviewErrorVersion ? '（第 ' + reviewErrorVersion.round + ' 轮）' : ''}：{reviewError}</p>
    </div>}
    <div className="repairVersionBar">
      <label htmlFor={uid + 'version'}>修复版本</label>
      <select id={uid + 'version'} name="repairVersion" value={selectedVersion?.id ?? ''} disabled={versions.length === 0}
        onChange={event => { setSelectedVersionId(event.target.value); setPreviewOriginal(false); }}>
        {versions.length === 0 && <option value="">{loadingVersions ? '正在读取…' : '暂无版本'}</option>}
        {versions.map(version => <option key={version.id} value={version.id}>
          {optionLabels.get(version.id)}
        </option>)}
      </select>
      <button type="button" className="minor repairRefresh" onClick={() => setListNonce(value => value + 1)}
        disabled={running || loadingVersions}>
        刷新列表
      </button>
    </div>
    {listError && <div className="repairProblem" role="alert">
      <p>读取修复版本失败：{listError}</p>
      <button type="button" onClick={() => setListNonce(value => value + 1)}>重试读取</button>
    </div>}
    {loadingVersions && versions.length === 0 && <p className="repairMuted" role="status" aria-live="polite">
      正在读取已保存的修复版本…
    </p>}
    {!loadingVersions && !listError && versions.length === 0 && <p className="repairEmpty">
      暂无修复版本。{hasReport ? '选择最多轮数后点击「开始自动修复」，生成的版本会在这里逐轮对照。' : '选择最多轮数后点击「M4 检查并修复」，生成的版本会在这里逐轮对照。'}
    </p>}
    {selectedVersion && <div className="repairMain">
      <div className="repairPreview">
        <div className="repairPreviewHead">
          <h5>动作对照</h5>
          <span className="repairPreviewName">
            {previewOriginal ? '原版' : '第 ' + selectedVersion.round + ' 轮修复版'}
          </span>
        </div>
        <canvas ref={previewCanvas} className="repairPreviewCanvas" width={480} height={384} role="img"
          aria-label={'动作预览 · ' + (previewOriginal ? '原版' : '第 ' + selectedVersion.round + ' 轮修复版') + ' · ' + actionLabel}/>
        {previewLoading && <p className="repairMuted" role="status" aria-live="polite">
          <progress aria-label="正在载入预览模型"/>正在载入预览模型…
        </p>}
        {previewError && <div className="repairProblem" role="alert">
          <p>预览失败：{previewError}</p>
          <button type="button" onClick={() => setPreviewNonce(value => value + 1)}>重新载入</button>
        </div>}
        <div className="repairPreviewControls">
          <button type="button" onClick={togglePreviewPlay} disabled={!previewDraw || previewLoading}>
            {previewPlaying ? '暂停' : '播放'}
          </button>
          <button type="button" onClick={() => { setPreviewPlaying(false); setPreviewFrame(0); }} disabled={!previewDraw || previewLoading}>
            回到开头
          </button>
          <button type="button" className="repairToggle" onClick={() => setPreviewOriginal(value => !value)}
            aria-pressed={previewOriginal}>
            {previewOriginal ? '返回修复版' : '查看原版'}
          </button>
        </div>
        <div className="repairPreviewRanges">
          <label htmlFor={uid + 'previewFrame'}>
            <span>预览帧 <strong>{shownFrame + 1} / {previewFrames}</strong></span>
            <input id={uid + 'previewFrame'} name="previewFrame" type="range" min={0} max={Math.max(0, previewFrames - 1)}
              value={shownFrame} disabled={!previewDraw || previewLoading}
              onChange={event => { setPreviewPlaying(false); setPreviewFrame(event.target.valueAsNumber); }}/>
          </label>
          <label className="repairAngle" htmlFor={uid + 'previewAngle'}>
            <span>视角</span>
            <select id={uid + 'previewAngle'} name="previewAngle" value={previewAngle} disabled={!previewDraw || previewLoading}
              onChange={event => setPreviewAngle(Number(event.target.value) === 90 ? 90 : 0)}>
              <option value={0}>正面 0°</option>
              <option value={90}>侧面 90°</option>
            </select>
          </label>
        </div>
      </div>
      <div className="repairDetail" ref={detailRef}>
        <div className="repairDetailHead">
          <h5>第 {selectedVersion.round} 轮修复版</h5>
          {selectedIsBest && <span className="repairBadge repairBadgeBest">推荐</span>}
          <span className={statusBadgeClass(selectedReview?.checks)}>
            {selectedReview ? reviewLabel(selectedReview.checks) : '待复验'}
          </span>
          <small>
            {formatTime(selectedVersion.createdAt)}{selectedVersion.tokens !== undefined ? ' · ' + selectedVersion.tokens + ' tokens' : ''}
          </small>
          <code title={selectedVersion.src}>{selectedVersion.src.slice(0, 8)}</code>
        </div>
        <p className="repairSummary">{selectedVersion.summary.trim() || selectedPatch || '（无摘要）'}</p>
        {selectedPatch && <p className="repairPatch">修复参数：{selectedPatch}</p>}
        {selectedReview ? <>
          <p className="repairVerdict">
            <strong>复验结论</strong> {reviewConclusion(selectedReview.checks)}
            {selectedReview.tokens !== undefined ? '（' + selectedReview.tokens + ' tokens）' : ''}
          </p>
          {selectedReview.inspection && <p className="repairGeometryBrief" role="status">
            本机几何：{geometryBrief(selectedReview.inspection)}
          </p>}
          <details className="repairEvidenceGroup" {...{ name: evidenceGroupName }} onToggle={handleEvidenceToggle}>
            <summary>复验后证据（{selectedReview.model}，{selectedReview.checks.length} 项）</summary>
            <EvidenceList checks={selectedReview.checks}/>
          </details>
          <details className="repairEvidenceGroup" {...{ name: evidenceGroupName }} onToggle={handleEvidenceToggle}>
            <summary>复验本机几何</summary>
            <GeometryEvidence report={selectedReview.inspection}/>
          </details>
          <details className="repairEvidenceGroup" {...{ name: evidenceGroupName }} onToggle={handleEvidenceToggle}>
            <summary>修复前证据（M4 检查，{selectedVersion.before.length} 项）</summary>
            {selectedVersion.before.length > 0
              ? <EvidenceList checks={selectedVersion.before}/>
              : <p className="repairMuted">无修复前检查证据。</p>}
          </details>
        </> : <>
          <p className="repairMuted">
            {selectedReviewing ? 'MiniMax-M4 正在复验此版…' : '此版本尚未复验，可点击「复验此版」仅复验这一版。'}
          </p>
          <details className="repairEvidenceGroup" {...{ name: evidenceGroupName }} onToggle={handleEvidenceToggle}>
            <summary>修复前证据（M4 检查，{selectedVersion.before.length} 项）</summary>
            {selectedVersion.before.length > 0
              ? <EvidenceList checks={selectedVersion.before}/>
              : <p className="repairMuted">无修复前检查证据。</p>}
          </details>
        </>}
        <div className="repairActions">
          <a className="repairDownload" href={'/models/' + selectedVersion.src + '.glb'}
            download={'vmaker-repaired-' + selectedVersion.src.slice(0, 8) + '.glb'}>下载 GLB</a>
          <SaveVersionButton key={selectedVersion.id} version={selectedVersion}/>
          {!selectedReview && <button type="button" className="motionDownload" disabled={busy || selectedReviewing}
            onClick={() => void retryReview(selectedVersion)}>
            {selectedReviewing ? '正在复验…' : '复验此版'}
          </button>}
        </div>
      </div>
    </div>}
  </section>;
}
