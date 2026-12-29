import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AssemblyFitRequestSchema,
  AssemblyFitResultSchema,
  DensityDesignSelectionSchema,
  ModelLibrarySchema,
  type AssemblyFitResult,
  type DensityDesignSelection,
  type DetailLevel,
  type ModelPart,
  type ModelSpec,
  type PropReconstructionViews,
} from '@vmaker/shared';
import {
  DENSITY_LOCAL_MAX,
  DENSITY_REGION_LABELS,
  DENSITY_TARGET,
  buildDensityPlan,
  formatDensityCount,
  formatDensityHeadline,
  formatDensityRatio,
  formatDensityTarget,
  loadDensityReport,
  normalizeDensityTarget,
  type DensityPlan,
  type DensityReport,
} from './assemblyDensity';
import { AssemblyPreview, hasInternalStructure } from './AssemblyPreview';
import { AssemblyProof } from './AssemblyProof';
import { IndustrialAudit } from './IndustrialAudit';
import { InfoHint } from './InfoHint';
import { Preview } from './ModelGlb';
import { errorText } from './projectUtils';
import { rpc } from './rpc';
import { PROP_STRUCTURE_SHEET_LAYOUT_COPY } from './propStructureSheetLayout';
import {
  assemblyFitModeLabel,
  assemblyFitModeTag,
  assemblyFitRequestFields,
  autoMatchPriorModelId,
  formatGapMm,
  formatGroupKind,
  formatMeters,
  formatReportResidual,
  formatReportSize,
  formatSource,
  parseAssemblyHeight,
  priorModelsForSeries,
  priorOptionLabel,
  priorRequestSpec,
  safeFileStem,
  viewsKeyOf,
  type AssemblyFitMode,
  type AssemblyFitRequestFields,
  type PriorModelAsset,
} from './AssemblyFitModel';
import './AssemblyFit.css';

const DETAIL_LABELS: Record<DetailLevel, string> = { low: '低', medium: '中', high: '高', ultra: '超高' };
const HIGH_RISK_WARNING_PATTERN = /【警告】|警告|碰撞|穿插|穿模|重叠|干涉|冲突|异常|超出|超过|越界|不一致|失败|错误|缺失|危险|断裂/;
const ASSUMPTION_WARNING_PATTERN = /【假设】|假设|对称|补足|推定|估算|遮挡|未观测|不可见|非观测|比例/;
const DISCLAIMER_WARNING_PATTERN = /beforePx\/afterPx|像素 RMS|旋向未知|不推断旋向/;

function cleanWarningText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function warningMergeKey(text: string): string {
  return text.replace(/^【[^】]+】\s*/, '').replace(/[。；;，,\s]+$/g, '');
}

/** 合并重复项，保留更长或互补的详情。 */
function mergeWarnings(warnings: readonly string[]): string[] {
  const merged: string[] = [];
  const byKey = new Map<string, number>();
  for (const raw of warnings) {
    const text = cleanWarningText(raw);
    if (!text) continue;
    const key = warningMergeKey(text);
    const index = byKey.get(key);
    if (index === undefined) {
      byKey.set(key, merged.length);
      merged.push(text);
      continue;
    }
    const existing = merged[index]!;
    if (existing.includes(text)) continue;
    if (text.includes(existing)) merged[index] = text;
    else merged[index] = existing + '；' + text;
  }
  return merged;
}

/** 从 warnings 中挑出首屏必须看见的少量信息：真风险优先，无高危时给出两条简洁的假设与旋向说明。 */
function summarizeViewWarnings(warnings: readonly string[]): string[] {
  const merged = mergeWarnings(warnings);
  const risks = merged.filter(warning => HIGH_RISK_WARNING_PATTERN.test(warning)).slice(0, 2);
  if (risks.length > 0) return risks;
  const assumptions = merged.filter(warning =>
    ASSUMPTION_WARNING_PATTERN.test(warning) && !DISCLAIMER_WARNING_PATTERN.test(warning),
  );
  const assumption = assumptions.find(warning => /对侧|另一侧|对称|补足|未观测|遮挡/.test(warning))
    ?? assumptions[0]
    ?? '未观测的对侧按左右对称假设补足。';
  return [assumption, '静态图不能确定旋向，旋转轴仅表示轴线。'];
}

type ModelsState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ready'; assets: PriorModelAsset[] }
  | { phase: 'error'; message: string };

type Candidate = {
  result: AssemblyFitResult;
  signature: string;
  /** 先验模型名或道具名；仅用于结果头部展示。 */
  priorName: string;
  detail: DetailLevel;
  mode: AssemblyFitMode;
};

type DensityReadoutState =
  | { requestKey: string; phase: 'loading' }
  | { requestKey: string; phase: 'ready'; report: DensityReport }
  | { requestKey: string; phase: 'error'; message: string };

/** 候选预览附近的密度读数：有新 densityHint 时按实际选型目标展示，失败不阻塞预览与采用。 */
function AssemblyDensityReadout({ src, parts, target: targetProp }: { src: string; parts: readonly ModelPart[]; target?: number }) {
  const target = normalizeDensityTarget(targetProp);
  const plan = useMemo<DensityPlan>(() => buildDensityPlan(parts), [parts]);
  const planKey = plan.status === 'ready' ? plan.key : plan.status;
  const requestKey = src + '|' + planKey + '|' + target;
  const [state, setState] = useState<DensityReadoutState>({ requestKey, phase: 'loading' });

  useEffect(() => {
    if (plan.status !== 'ready') return;
    const readyPlan = plan;
    const controller = new AbortController();
    let active = true;
    setState({ requestKey, phase: 'loading' });
    void loadDensityReport(src, readyPlan, controller.signal, { target })
      .then(report => {
        if (!active || controller.signal.aborted) return;
        setState({ requestKey, phase: 'ready', report });
      })
      .catch(err => {
        if (!active || controller.signal.aborted) return;
        setState({ requestKey, phase: 'error', message: errorText(err) });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [src, requestKey, target]);

  if (plan.status === 'none') return null;
  if (plan.status === 'invalid') {
    return <div className="assemblyDensity" role="status">
      <span className="assemblyDensityLine">面素比暂不可用：{plan.reason}</span>
    </div>;
  }
  const current: DensityReadoutState = state.requestKey === requestKey ? state : { requestKey, phase: 'loading' };
  if (current.phase === 'loading') {
    return <div className="assemblyDensity" role="status" aria-live="polite">
      <span className="assemblyDensityLine">面素比读取中…</span>
    </div>;
  }
  if (current.phase === 'error') {
    return <div className="assemblyDensity" role="status">
      <span className="assemblyDensityLine">面素比暂不可用：{current.message}</span>
    </div>;
  }

  const report = current.report;
  const headline = formatDensityHeadline(report);
  const ratioText = formatDensityRatio(report.ratio);
  const actualTarget = report.target;
  const targetText = formatDensityTarget(actualTarget);
  const targetCompare = report.ratio === null
    ? '无法计算目标差'
    : Math.abs(report.ratio - actualTarget) <= 1e-6
      ? '等于目标均值 ' + targetText
      : report.ratio > actualTarget
        ? '高于目标均值 ' + targetText
        : '低于目标均值 ' + targetText;
  const overLimit = report.regions.filter(item => item.ratio !== null && item.ratio > DENSITY_LOCAL_MAX);

  return <div className="assemblyDensity" role="status">
    <span className="assemblyDensityLine">{headline}</span>
    <InfoHint label="面素比说明">
      <div className="assemblyDensityHint">
        <p>
          面素比 = 候选 GLB 的实际有效三角面数 F ÷ 原生正视图主体前景像素 P。当前实测 {formatDensityCount(report.triangles)} 面 ÷ {formatDensityCount(report.subjectPixels)} 像素 = {ratioText}；目标均值 {targetText}，局部上限 {DENSITY_LOCAL_MAX}。
        </p>
        <p>分区实测（面 / 像素 / 面素比）：</p>
        <ul className="assemblyDensityRegions">
          {report.regions.map(item => <li key={item.region}>
            {DENSITY_REGION_LABELS[item.region]}（{item.region}）：{formatDensityCount(item.triangles)} 面 / {formatDensityCount(item.pixels)} 像素 / {formatDensityRatio(item.ratio)}
          </li>)}
        </ul>
        <p>
          超过披露：{overLimit.length > 0
            ? overLimit.map(item => DENSITY_REGION_LABELS[item.region] + '（' + item.region + '） ' + formatDensityRatio(item.ratio) + ' 超过局部上限 ' + DENSITY_LOCAL_MAX).join('；') + '（实际值如实列出）'
            : '各分区均未超过局部上限 ' + DENSITY_LOCAL_MAX}；整机实际面素比 {ratioText}，{targetCompare}。{report.extrasLimited ? ' GLB 根节点 faceDensity.limited 标记受限，实际值仍以本页实测为准。' : ''}
        </p>
        <p>
          像素估计原则：P 是原生正视图主体前景像素的估计值，按部件可见像素与分区归并，已计 polarCount 极性阵列实例且不重复计；F 是候选 GLB 展平节点实例后的非退化有效三角面数，按装配分组统计。达标不代表形似，不构成外观、比例或还原验收结论。
        </p>
      </div>
    </InfoHint>
  </div>;
}

export type AssemblyFitProps = {
  series?: string;
  propName?: string;
  heightM: string;
  detail: DetailLevel;
  /** 上方已确认的唯一一张 30 格结构设计稿。 */
  sheet?: string;
  /** 兼容旧调用点传入的 { sheet }；旧三张分图不再作为输入。 */
  views?: PropReconstructionViews;
  /** 仅从设计稿新建会随请求提交五个选型字段；校正已有模型不使用。 */
  densityDesign?: DensityDesignSelection;
  modelSrc?: string;
  disabled?: boolean;
  /** 当前道具模型是否来自本组件的装配候选采用；恢复由父级统一管理，避免静态/机械候选串资产。 */
  adoptedKind?: 'static' | 'assembly';
  canRestore?: boolean;
  onOpenChange?: (open: boolean) => void;
  onAdopt: (result: AssemblyFitResult) => void;
  onRestore: () => void;
  onBusyChange?: (busy: boolean) => void;
};

export function AssemblyFit({
  series,
  propName,
  heightM,
  detail,
  sheet: sheetProp,
  views,
  densityDesign,
  modelSrc,
  disabled = false,
  adoptedKind,
  canRestore = false,
  onOpenChange,
  onAdopt,
  onRestore,
  onBusyChange,
}: AssemblyFitProps) {
  const uid = useId();
  const [opened, setOpened] = useState(false);
  const [mode, setMode] = useState<AssemblyFitMode>('views');
  const [models, setModels] = useState<ModelsState>({ phase: 'idle' });
  const [priorId, setPriorId] = useState('');
  const [solving, setSolving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [candidate, setCandidate] = useState<Candidate | undefined>();
  const [downloadUrls, setDownloadUrls] = useState<{ params?: string; report?: string }>({});

  const mounted = useRef(true);
  const modelsAbort = useRef<AbortController | null>(null);
  const solveAbort = useRef<AbortController | null>(null);
  const autoKeyRef = useRef('');
  const autoSnapshotRef = useRef<PriorModelAsset[] | null>(null);
  const candidateRef = useRef<Candidate | undefined>();
  const callbacks = useRef({ onAdopt, onRestore, onBusyChange, onOpenChange });
  callbacks.current = { onAdopt, onRestore, onBusyChange, onOpenChange };

  const seriesClean = (series ?? '').trim();
  const propNameClean = (propName ?? '').trim();
  const height = parseAssemblyHeight(heightM);
  const sheet = (sheetProp ?? '').trim() || (views && 'sheet' in views ? views.sheet : '');
  const viewsKey = viewsKeyOf(sheet ? { sheet } : undefined);
  const priorOptions = useMemo<PriorModelAsset[]>(
    () => models.phase === 'ready' ? priorModelsForSeries(models.assets, seriesClean) : [],
    [models, seriesClean],
  );
  const prior = priorOptions.find(option => option.id === priorId);
  const priorSpec = prior ? priorRequestSpec(prior.spec) : undefined;
  const priorTag = useMemo(
    () => prior ? prior.id + '|' + JSON.stringify(prior.spec) : 'none',
    [prior],
  );
  const densityTag = densityDesign
    ? [densityDesign.style, densityDesign.shell, densityDesign.form, densityDesign.gloss, densityDesign.color].join(',')
    : 'none';
  const signature = [
    assemblyFitModeTag(mode, priorTag), viewsKey, heightM.trim(), detail, propNameClean, seriesClean,
    mode === 'views' ? densityTag : 'none',
  ].join('|');
  const signatureRef = useRef(signature);
  signatureRef.current = signature;
  candidateRef.current = candidate;

  const liveCandidate = candidate && candidate.signature === signature ? candidate : undefined;
  const liveResult = liveCandidate?.result;
  const report = liveResult?.report;
  const previewSpec = useMemo<ModelSpec | undefined>(
    () => liveResult ? { base: { src: liveResult.src }, parts: [] } : undefined,
    [liveResult?.src],
  );
  const previewHasInternal = useMemo<boolean>(
    () => !!liveResult && hasInternalStructure(liveResult),
    [liveResult],
  );
  const showPreviewModes = liveCandidate?.mode === 'views' && previewHasInternal;
  const hasDensityHint = useMemo<boolean>(
    () => !!liveResult && liveResult.spec.parts.some(part => part.densityHint !== undefined),
    [liveResult],
  );
  const showDensityReadout = hasDensityHint;
  const densityTarget = liveResult?.spec.densityDesign?.profile
    ? liveResult.spec.densityDesign.profile.ratios[liveResult.spec.densityDesign.profile.detail]
    : undefined;
  const adoptedLive = adoptedKind === 'assembly' && !!liveResult && modelSrc === liveResult.src;
  const stem = safeFileStem(propNameClean || prior?.name || 'prop');
  const paramsFileName = 'assembly-params-' + stem + '.json';
  const reportFileName = 'assembly-report-' + stem + '.json';

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      modelsAbort.current?.abort();
      solveAbort.current?.abort();
      callbacks.current.onBusyChange?.(false);
    };
  }, []);

  useEffect(() => {
    callbacks.current.onBusyChange?.(solving);
  }, [solving]);

  useEffect(() => {
    if (!disabled) return;
    solveAbort.current?.abort();
  }, [disabled]);

  // 只有校正已有模型才读取模型库；从设计稿新建不依赖模型列表或其加载结果。
  useEffect(() => {
    if (!opened || mode !== 'prior' || models.phase !== 'idle') return;
    void loadModels();
  }, [opened, mode, models.phase]);

  useEffect(() => {
    if (models.phase !== 'ready') return;
    if (autoSnapshotRef.current !== models.assets) {
      autoSnapshotRef.current = models.assets;
      autoKeyRef.current = '';
    }
    const key = seriesClean + '|' + propNameClean;
    if (autoKeyRef.current === key) return;
    autoKeyRef.current = key;
    setPriorId(previous => {
      if (previous && priorOptions.some(option => option.id === previous)) return previous;
      return autoMatchPriorModelId(priorOptions, propNameClean) ?? '';
    });
  }, [models, priorOptions, seriesClean, propNameClean]);

  const previousSignature = useRef(signature);
  useEffect(() => {
    if (previousSignature.current === signature) return;
    previousSignature.current = signature;
    setError('');
    solveAbort.current?.abort();
    const current = candidateRef.current;
    const wasAdopted = adoptedKind === 'assembly' && !!current && modelSrc === current.result.src;
    if (current) {
      candidateRef.current = undefined;
      setCandidate(undefined);
      setNotice('参数已变更，请重新求解。');
    }
    if (wasAdopted) callbacks.current.onRestore();
  }, [signature, adoptedKind, modelSrc]);

  useEffect(() => {
    if (!liveResult) {
      setDownloadUrls({});
      return;
    }
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
    const params = URL.createObjectURL(new Blob([JSON.stringify(liveResult.spec, null, 2)], { type: 'application/json' }));
    const reportUrl = URL.createObjectURL(new Blob([JSON.stringify(liveResult.report, null, 2)], { type: 'application/json' }));
    setDownloadUrls({ params, report: reportUrl });
    return () => {
      URL.revokeObjectURL(params);
      URL.revokeObjectURL(reportUrl);
    };
  }, [liveResult]);

  async function loadModels(force = false) {
    if (!force && modelsAbort.current) return;
    if (!force && models.phase === 'ready') return;
    if (!force && models.phase === 'loading') return;
    modelsAbort.current?.abort();
    const controller = new AbortController();
    modelsAbort.current = controller;
    setModels({ phase: 'loading' });
    try {
      const raw = await rpc<unknown>('model.list.all', {}, { signal: controller.signal });
      if (controller.signal.aborted || !mounted.current) return;
      const parsed = ModelLibrarySchema.safeParse(raw);
      if (!parsed.success) throw new Error('模型库数据格式无效');
      setModels({ phase: 'ready', assets: parsed.data.assets });
    } catch (err) {
      if (controller.signal.aborted || !mounted.current) return;
      setModels({ phase: 'error', message: errorText(err) });
    } finally {
      if (modelsAbort.current === controller) modelsAbort.current = null;
    }
  }

  function togglePanel(nextOpen: boolean) {
    setOpened(nextOpen);
    callbacks.current.onOpenChange?.(nextOpen);
    if (nextOpen) return;
    solveAbort.current?.abort();
    if (modelsAbort.current) {
      modelsAbort.current.abort();
      modelsAbort.current = null;
      setModels({ phase: 'idle' });
    }
  }

  function chooseMode(next: AssemblyFitMode) {
    setMode(next);
    setError('');
  }

  function cancelSolve() {
    solveAbort.current?.abort();
  }

  function validateBeforeSolve(): string {
    if (disabled) return '当前有其他操作，请稍候。';
    if (solving) return mode === 'views' ? '正在从设计稿建模…' : '正在求解装配…';
    if (!propNameClean) return '缺少道具名称：请先填写道具名称。';
    if (mode === 'views') {
      if (!sheet) return '缺少结构设计稿：请先生成或导入一张 30 格结构设计稿。';
      if (height === undefined) return '缺少有效高度：高度需在 0.05–5 米之间。';
      return '';
    }
    if (!seriesClean) return '当前道具未归属项目：请先填写所属剧目，才能匹配项目内已有可动参数模型（不跨项目）。';
    if (models.phase === 'idle') return '请重新展开本面板以读取项目内已有模型。';
    if (models.phase === 'loading') return '正在读取项目内已有模型，请稍候。';
    if (models.phase === 'error') return '模型列表读取失败，请先重试。';
    if (priorOptions.length === 0) return '当前项目「' + seriesClean + '」内没有已入库的含可动部件纯部件参数模型（不跨项目、不接受导入基模）。';
    if (!prior) return '请选择已有可动参数模型。';
    if (!sheet) return '缺少结构设计稿：请先生成或导入一张 30 格结构设计稿。';
    if (height === undefined) return '缺少有效高度：高度需在 0.05–5 米之间。';
    if (!priorSpec) return '所选模型不含可动部件或包含导入基模，无法用于装配求解。';
    return '';
  }

  async function startSolve() {
    if (disabled || solving) return;
    setError('');
    setNotice('');
    const reason = validateBeforeSolve();
    if (reason) {
      setError(reason);
      return;
    }
    if (!sheet || height === undefined) return;
    let fields: AssemblyFitRequestFields;
    let requestPayload: unknown;
    let requestLabel: string;
    if (mode === 'views') {
      fields = assemblyFitRequestFields({ mode: 'views', name: propNameClean, sheet, heightM: height, detail });
      requestPayload = fields;
      // 仅提交五个选择字段；显式剥离 profile，任何精细度都允许。
      if (densityDesign) {
        const selection = DensityDesignSelectionSchema.safeParse({
          style: densityDesign.style,
          shell: densityDesign.shell,
          form: densityDesign.form,
          gloss: densityDesign.gloss,
          color: densityDesign.color,
        });
        if (selection.success) requestPayload = { ...fields, densityDesign: selection.data };
      }
      requestLabel = propNameClean;
    } else {
      if (!prior || !priorSpec) return;
      fields = assemblyFitRequestFields({ mode: 'prior', name: propNameClean, sheet, heightM: height, detail, spec: priorSpec });
      requestPayload = fields;
      requestLabel = prior.name;
    }
    const payload = AssemblyFitRequestSchema.safeParse(requestPayload);
    if (!payload.success) {
      const detailText = payload.error.issues[0]?.message;
      setError((mode === 'views' ? '设计稿建模参数无效：' : '装配求解参数无效：') + (detailText || '请检查输入。'));
      return;
    }
    const controller = new AbortController();
    solveAbort.current = controller;
    const requestSignature = signature;
    const snapshot = { viewsKey, detail, mode, label: requestLabel };
    setSolving(true);
    setCandidate(undefined);
    try {
      const raw = await rpc<unknown>('model.assembly.fit', payload.data, { signal: controller.signal });
      if (controller.signal.aborted || !mounted.current) return;
      const parsed = AssemblyFitResultSchema.safeParse(raw);
      if (!parsed.success) throw new Error(mode === 'views' ? '设计稿建模结果格式无效' : '装配求解结果格式无效');
      if (signatureRef.current !== requestSignature) return;
      setCandidate({
        result: parsed.data,
        signature: requestSignature,
        priorName: snapshot.label,
        detail: snapshot.detail,
        mode: snapshot.mode,
      });
      setNotice(snapshot.mode === 'views'
        ? '从设计稿建模完成；候选尚未保存，请核对观测、假设与预览。'
        : '装配求解完成；候选尚未保存，请核对原模型与装配结果。');
    } catch (err) {
      if (controller.signal.aborted) {
        if (mounted.current) setNotice('已停止装配求解，未改动原模型。');
        return;
      }
      if (mounted.current) setError((mode === 'views' ? '设计稿建模失败：' : '装配求解失败：') + errorText(err));
    } finally {
      if (solveAbort.current === controller) {
        solveAbort.current = null;
        if (mounted.current) setSolving(false);
      }
    }
  }

  function adoptCandidate() {
    if (!liveCandidate || disabled || solving || adoptedLive) return;
    callbacks.current.onAdopt(liveCandidate.result);
  }

  function restoreModel() {
    if (disabled || solving || !canRestore) return;
    callbacks.current.onRestore();
    setNotice('已恢复采用前的道具模型；点击底部「保存道具」后生效。');
  }

  const missing: string[] = [];
  if (!propNameClean) missing.push('缺少道具名称：请先填写道具名称。');
  if (mode === 'views') {
    if (!sheet) missing.push('缺少结构设计稿：请先生成或导入一张 30 格结构设计稿。');
    if (height === undefined) missing.push('缺少有效高度：高度需在 0.05–5 米之间。');
  } else {
    if (!seriesClean) missing.push('当前道具未归属项目：请先填写所属剧目，才能匹配项目内已有可动参数模型（不跨项目）。');
    if (!sheet) missing.push('缺少结构设计稿：请先生成或导入一张 30 格结构设计稿。');
    if (height === undefined) missing.push('缺少有效高度：高度需在 0.05–5 米之间。');
    if (models.phase === 'ready' && seriesClean) {
      if (priorOptions.length === 0) {
        missing.push('当前项目「' + seriesClean + '」内没有已入库的含可动部件纯部件参数模型（不跨项目、不接受导入基模）。');
      } else if (!prior) {
        missing.push('缺少已有可动参数模型：请在下拉中选择当前项目模型。');
      }
    }
  }

  return <details className="assemblyFit" onToggle={ev => togglePanel(ev.currentTarget.open)}>
    <summary>
      <span className="assemblyFitTitle">机械装配求解</span>
      <span className="assemblyFitTag">可动参数</span>
    </summary>
    {!opened ? null : <div className="assemblyFitBody">
      <fieldset className="assemblyFitMode">
        <legend>
          装配来源
          <InfoHint label="机械装配求解说明">
            手动触发，不启动本机 3D 资产生成模型、不下载生成模型。
            「从设计稿新建」不需要先验模型、不跨项目，也不读取模型列表；两种来源都只使用同一张 {PROP_STRUCTURE_SHEET_LAYOUT_COPY}要求清晰可见的接地轮与米制高度。未观测的对侧按左右对称假设补足，遮挡的背面细节同样按对称推定；求解报告会区分实测观测与这些假设。
            「校正已有模型」需要当前项目内已入库的含可动部件纯部件参数模型（不含导入基模或脚本数据），只优化装配位置、轴向与接地；某轴或接地约束不足时沿用原模型参数，不改动原模型。
            静态图片不能确定旋向，求解不推断旋向，轴是轴线。beforePx/afterPx 仅是结构设计稿立面视图中已匹配约束的像素 RMS 残差，实际只看立面（正面/左侧/背面），不覆盖右侧、顶视、底视与内部视图；残差小 ≠ 全图正确，不能当作全图质量或还原通过。候选仅在明确点击采用并保存道具后生效，原模型与参数模型不会被静默改动。
          </InfoHint>
        </legend>
        <div className="assemblyFitModeOptions">
          <label className="assemblyFitModeOption" htmlFor={uid + 'assemblyModeViews'}>
            <input id={uid + 'assemblyModeViews'} type="radio" name={uid + 'assemblyMode'} value="views"
              checked={mode === 'views'} disabled={disabled}
              onChange={() => chooseMode('views')} />
            <span>{assemblyFitModeLabel('views')}</span>
          </label>
          <label className="assemblyFitModeOption" htmlFor={uid + 'assemblyModePrior'}>
            <input id={uid + 'assemblyModePrior'} type="radio" name={uid + 'assemblyMode'} value="prior"
              checked={mode === 'prior'} disabled={disabled}
              onChange={() => chooseMode('prior')} />
            <span>{assemblyFitModeLabel('prior')}</span>
          </label>
        </div>
      </fieldset>

      {mode === 'views'
        ? null
        : <>
          <div className="assemblyFitField">
            <div className="assemblyFitFieldHead">
              <label htmlFor={uid + 'assemblyPrior'}>已有可动参数模型（当前项目）</label>
              <InfoHint label="已有可动模型说明">
                仅列出当前项目（相同系列）内已入库、纯部件且包含可动部件（role=rotor）的参数模型；不跨项目，也不接受带导入基模或不含可动部件的模型。求解不会改动该模型的原参数。
              </InfoHint>
            </div>
            <select id={uid + 'assemblyPrior'} name="assemblyPriorModel" value={priorId}
              disabled={disabled || solving || models.phase !== 'ready'}
              aria-invalid={models.phase === 'ready' && seriesClean !== '' && priorOptions.length > 0 && !prior ? true : undefined}
              onChange={ev => { setPriorId(ev.target.value); setError(''); }}>
              <option value="">
                {models.phase === 'loading' ? '正在读取项目模型…'
                  : models.phase === 'ready'
                    ? (priorOptions.length > 0 ? '请选择模型…' : '当前项目暂无可动模型')
                    : '尚未读取项目模型'}
              </option>
              {priorOptions.map(option => <option key={option.id} value={option.id}>
                {priorOptionLabel(option)}
              </option>)}
            </select>
          </div>

          {models.phase === 'loading' && <p className="assemblyFitHint" role="status">正在读取当前项目已入库模型…</p>}
          {models.phase === 'error' && <div className="assemblyFitErrorRow" role="alert">
            <span>模型列表读取失败：{models.message}</span>
            <button type="button" className="minor" disabled={disabled || solving} onClick={() => void loadModels(true)}>重试</button>
          </div>}
        </>}

      {missing.length > 0 && <div className="assemblyFitMissing" role="status" aria-label="缺少的装配输入">
        <strong>还缺少：</strong>
        <ul>{missing.map((item, index) => <li key={index}>{item}</li>)}</ul>
      </div>}

      <div className="assemblyFitActions">
        <button type="button" className="primary" disabled={disabled || solving}
          onClick={() => void startSolve()}>
          {mode === 'views' ? (solving ? '建模中…' : '从设计稿建模') : (solving ? '求解中…' : '求解装配')}
        </button>
        {solving && <button type="button" className="minor" onClick={cancelSolve}>取消求解</button>}
        {solving && <span className="assemblyFitHint">{mode === 'views' ? '正在从设计稿提取截面与分件…' : '正在优化装配参数与接地…'}</span>}
      </div>
      {error && <p role="alert" className="assemblyFitError">{error}</p>}
      {notice && <p role="status" className="assemblyFitNotice">{notice}</p>}

      {adoptedLive && <div className="assemblyFitAdopted">
        <p role="status" className="assemblyFitNotice">已采用该装配模型；点击底部「保存道具」后生效。</p>
        {canRestore && <button type="button" className="minor"
          disabled={disabled || solving} onClick={restoreModel}>恢复采用前模型</button>}
      </div>}

      {liveCandidate && report && previewSpec && <section className="assemblyFitResult" aria-label="装配候选结果">
        <div className="assemblyFitResultHead">
          <h4>装配候选结果（尚未保存）</h4>
          <span>{liveCandidate.priorName}{liveCandidate.mode === 'views' ? ' · 从设计稿新建' : ''} · {DETAIL_LABELS[liveCandidate.detail]}</span>
        </div>
        <figure className="assemblyFitPreview">
          <figcaption>新装配 GLB 预览</figcaption>
          {showPreviewModes && liveResult
            ? <AssemblyPreview key={liveResult.src} src={liveResult.src} spec={previewSpec} />
            : <Preview spec={previewSpec} name="装配候选模型" />}
          {showDensityReadout && liveResult && <AssemblyDensityReadout
            key={liveResult.src}
            src={liveResult.src}
            parts={liveResult.spec.parts}
            {...(densityTarget !== undefined ? { target: densityTarget } : {})}
          />}
        </figure>
        <div className="assemblyFitDownloads">
          <a href={'/models/' + liveCandidate.result.src + '.glb'} download={'assembly-' + stem + '.glb'}>下载候选装配 GLB</a>
          <a href={downloadUrls.params ?? '#'} download={paramsFileName}>下载参数 JSON</a>
          <a href={downloadUrls.report ?? '#'} download={reportFileName}>下载求解报告 JSON</a>
          <AssemblyProof sheet={sheet} src={liveCandidate.result.src} spec={liveCandidate.result.spec} />
        </div>
        <dl className="assemblyFitMetrics">
          <div>
            <dt><span className="assemblyFitMetricHead">参数尺寸（估算）
              <InfoHint label="参数尺寸说明">
                报告里的外形尺寸（宽×高×深）是装配拟合参数的估算值；经 Three 后处理的最终网格尺寸可能不同，请以下载的 GLB 实际网格为准。
              </InfoHint>
            </span></dt>
            <dd>{formatReportSize(report)}</dd>
          </div>
          <div>
            <dt><span className="assemblyFitMetricHead">已匹配约束残差
              <InfoHint label="装配残差说明">
                beforePx/afterPx 是输入结构设计稿立面视图中已匹配约束的像素 RMS 残差（求解前/求解后），实际只看立面（正面/左侧/背面），不覆盖右侧、顶视、底视与内部视图，只覆盖已匹配的约束，不包含未匹配区域。残差小 ≠ 全图正确，不能当作全图质量或还原通过。
              </InfoHint>
            </span></dt>
            <dd>{formatReportResidual(report)}</dd>
          </div>
        </dl>
        <IndustrialAudit
          sheet={sheet}
          src={liveCandidate.result.src}
          heightM={height}
          context="assembly"
          disabled={disabled || solving}
        />
        <div className="assemblyFitGroups">
          <div className="assemblyFitGroupsHead">
            <strong>轮/刷部件与接地</strong>
            <InfoHint label="轮刷约束来源说明">
              每个运动部件是轮子或刷子；轴线只表示旋转轴，旋向未知；间隙正数离地、负数入地。来源为正面、左侧或背面时表示约束取自结构设计稿对应立面视图；来源为「沿用原模型」时表示该轴或接地约束不足，保留原模型参数。
            </InfoHint>
            <InfoHint label="参数间隙说明">
              参数间隙是装配拟合参数的估算值（gapMm 正数离地、负数入地）；经 Three 后处理的最终网格尺寸与间隙可能不同，请以下载的 GLB 实际网格为准。
            </InfoHint>
          </div>
          {report.groups.length === 0
            ? <p className="assemblyFitHint">求解报告未列出轮子或刷子部件。</p>
            : <ul className="assemblyFitGroupList">
              {report.groups.map((group, index) => <li key={index} className="assemblyFitGroup">
                <span className="assemblyFitGroupName">{group.name}</span>
                <span className="assemblyFitGroupMeta">
                  {formatGroupKind(group.kind)} · 轴线 {group.axis} · 来源 {formatSource(group.source)}
                </span>
                <span className="assemblyFitGroupMeta">
                  中心 ({group.centerM.map(formatMeters).join(', ')}) 米 · 半径 {formatMeters(group.radiusM)} 米 · 参数间隙 {formatGapMm(group.gapMm)}
                </span>
              </li>)}
            </ul>}
        </div>
        {report.warnings.length > 0 && (liveCandidate.mode === 'views'
          ? <div className="assemblyFitWarnings">
            <strong>关键风险</strong>
            <ul>{summarizeViewWarnings(report.warnings).map((warning, index) => <li key={index}>{warning}</li>)}</ul>
            <details className="assemblyFitWarningDetails">
              <summary>查看测量与假设（{report.warnings.length}）</summary>
              <ul>{report.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
            </details>
          </div>
          : <div className="assemblyFitWarnings">
            <strong>本次警告</strong>
            <ul>{report.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
          </div>)}
        {!adoptedLive && liveCandidate.result.src !== modelSrc
          ? <button type="button" className="primary" disabled={disabled || solving}
            onClick={adoptCandidate}>
            采用装配模型（保存道具后生效）
          </button>
          : liveCandidate.result.src === modelSrc && !adoptedLive
            ? <p role="status" className="assemblyFitNotice">当前道具模型已是该装配候选。</p>
            : null}
      </section>}
    </div>}
  </details>;
}
