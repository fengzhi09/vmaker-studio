import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  PROP_RECONSTRUCTION_ENGINES,
  PropReconstructionRequestSchema,
  PropReconstructionResultSchema,
  PropReconstructionStatusSchema,
  type DetailLevel,
  type PropReconstructionEngine,
  type PropReconstructionResult,
  type PropReconstructionStatus,
  type PropReconstructionViews,
  type AssemblyFitResult,
  type DensityDesignSelection,
} from '@vmaker/shared';
import { AssemblyFit } from './AssemblyFit';
import { IndustrialAudit } from './IndustrialAudit';
import { InfoHint } from './InfoHint';
import { Preview } from './ModelGlb';
import { errorText } from './projectUtils';
import { rpc } from './rpc';
import { PROP_STRUCTURE_SHEET_LAYOUT_COPY } from './propStructureSheetLayout';
import './PropReconstruction.css';

const ENGINE_LABELS: Record<PropReconstructionEngine, string> = {
  'pixal3d-mv': 'Pixal3D MV',
  'hunyuan3d-2mv': '混元 3D 2mv',
  'visual-hull': '轮廓求交（visual-hull）',
};
const DETAIL_LABELS: Record<DetailLevel, string> = { low: '低', medium: '中', high: '高', ultra: '超高' };
const GENERIC_WARNING_PREFIXES = [
  '视觉壳由三视图剪影交集求得',
  '结果为静态网格；面数或文件可读不等于三视图还原通过',
  'IoU 仅基于正面/左侧/背面正交剪影回投',
];
const ENGINE_ORDER = PROP_RECONSTRUCTION_ENGINES;

type ChosenSheet = { kind: 'sheet'; sheet: string };

type Candidate = {
  result: PropReconstructionResult;
  sheet: string;
  detail: DetailLevel;
  signature: string;
};

/** 采用快照：记录采用前的模型与静态重建结果，静态/机械两条路线各自切换时按栈恢复，不串资产。 */
type ModelSnapshot = { src: string | undefined; result: PropReconstructionResult | undefined };
type AdoptionEntry = { kind: 'static' | 'assembly'; src: string; snapshot: ModelSnapshot };

type StatusState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ready'; data: PropReconstructionStatus }
  | { phase: 'error'; message: string };

export type PropReconstructionProps = {
  heightM: string;
  detail: DetailLevel;
  /** 上方已确认的单张 30 格结构设计稿；唯一输入来源。 */
  existingImageId?: string;
  existingIsKnownSheet: boolean;
  /** 旧资产可能带旧分图 views：保留可读，但绝不作为新求解输入。 */
  initialViews?: PropReconstructionViews;
  modelSrc?: string;
  /** 当前已保存的静态重建结果（与 modelSrc 对应）；采用/恢复时作为快照参与，避免串资产。 */
  modelResult?: PropReconstructionResult;
  series?: string;
  propName?: string;
  /** 仅转交机械装配的从设计稿新建分支；旧调用不传时保持原行为。 */
  densityDesign?: DensityDesignSelection;
  disabled?: boolean;
  uploadImage?: (file: File, signal: AbortSignal) => Promise<{ id: string }>;
  onModelSrcChange: (src: string | undefined) => void;
  onViewsChange?: (views: PropReconstructionViews | undefined) => void;
  onResultChange?: (result: PropReconstructionResult | undefined) => void;
  onBusyChange?: (busy: boolean) => void;
};

function parseHeight(raw: string): { ok: true; value: number } | { ok: false } {
  const clean = raw.trim();
  if (!clean) return { ok: false };
  const value = Number(clean);
  if (!Number.isFinite(value) || value < 0.05 || value > 5) return { ok: false };
  return { ok: true, value };
}

function formatNumber(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatIou(value: number): string {
  return (value * 100).toFixed(1) + '%（' + value.toFixed(3) + '）';
}

/** 无条件泛化说明统一收在指标旁的 i 中；本次具体警告去重后直显。 */
function actionableWarnings(warnings: string[]): string[] {
  const seen = new Set<string>();
  const visible: string[] = [];
  for (const raw of warnings) {
    const text = raw.trim();
    if (!text || GENERIC_WARNING_PREFIXES.some(prefix => text.startsWith(prefix)) || seen.has(text)) continue;
    seen.add(text);
    visible.push(text);
  }
  return visible;
}

function CandidateOriginal({ sheet }: { sheet: string }) {
  return <img src={'/media/' + sheet + '.jpg'} alt="本次求解原图：结构设计稿（30 格）" />;
}

export function PropReconstruction({
  heightM,
  detail,
  existingImageId,
  existingIsKnownSheet,
  modelSrc,
  modelResult,
  series = '',
  propName = '',
  densityDesign,
  disabled = false,
  onModelSrcChange,
  onViewsChange,
  onResultChange,
  onBusyChange,
}: PropReconstructionProps) {
  const uid = useId();
  const knownSheet = !!existingImageId && existingIsKnownSheet;
  const [opened, setOpened] = useState(false);
  const [status, setStatus] = useState<StatusState>({ phase: 'idle' });
  const [engine, setEngine] = useState<'' | PropReconstructionEngine>('');
  const [reconstructing, setReconstructing] = useState(false);
  const [assemblyBusy, setAssemblyBusy] = useState(false);
  const [assemblyOpen, setAssemblyOpen] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [candidate, setCandidate] = useState<Candidate | undefined>();
  const [adoptions, setAdoptions] = useState<AdoptionEntry[]>([]);

  const statusAbort = useRef<AbortController | null>(null);
  const reconAbort = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const candidateRef = useRef<Candidate | undefined>();
  const adoptionsRef = useRef<AdoptionEntry[]>([]);
  const modelSrcRef = useRef(modelSrc);
  modelSrcRef.current = modelSrc;
  const callbacks = useRef({ onViewsChange, onResultChange, onModelSrcChange, onBusyChange });
  callbacks.current = { onViewsChange, onResultChange, onModelSrcChange, onBusyChange };

  const staticBusy = reconstructing;
  const busy = staticBusy || assemblyBusy;
  const height = parseHeight(heightM);
  const chosen: ChosenSheet | undefined = knownSheet && existingImageId
    ? { kind: 'sheet', sheet: existingImageId }
    : undefined;
  const chosenKeys = chosen ? chosen.sheet : 'none';
  const paramSignature = [engine, detail, heightM.trim(), chosenKeys].join('|');
  const paramSignatureRef = useRef(paramSignature);

  const liveCandidate = candidate && candidate.signature === paramSignature ? candidate : undefined;
  candidateRef.current = candidate;
  const candidateSpec = useMemo(
    () => liveCandidate ? { base: { src: liveCandidate.result.src }, parts: [] } : undefined,
    [liveCandidate?.result.src],
  );

  useEffect(() => () => {
    mounted.current = false;
    statusAbort.current?.abort();
    reconAbort.current?.abort();
    callbacks.current.onBusyChange?.(false);
  }, []);

  useEffect(() => {
    if (!disabled) return;
    statusAbort.current?.abort();
    reconAbort.current?.abort();
  }, [disabled]);

  // 外部改了当前模型（例如切回代码重建）时清空采用快照，避免旧采用状态与新模型串用。
  const lastModelSrcRef = useRef(modelSrc);
  useEffect(() => {
    if (lastModelSrcRef.current === modelSrc) return;
    lastModelSrcRef.current = modelSrc;
    const stack = adoptionsRef.current;
    const top = stack[stack.length - 1];
    if (top && top.src !== modelSrc) {
      adoptionsRef.current = [];
      setAdoptions([]);
    }
  }, [modelSrc]);

  useEffect(() => {
    callbacks.current.onBusyChange?.(busy);
  }, [busy]);

  // 只上报已确认的单张 30 格设计稿；旧资产的旧分图/旧单排来源不会被空值覆盖清除。
  const emittedSheetRef = useRef<string | undefined>();
  useEffect(() => {
    if (knownSheet && existingImageId) {
      emittedSheetRef.current = existingImageId;
      callbacks.current.onViewsChange?.({ sheet: existingImageId });
    } else if (emittedSheetRef.current) {
      emittedSheetRef.current = undefined;
      callbacks.current.onViewsChange?.(undefined);
    }
  }, [knownSheet, existingImageId]);

  useEffect(() => {
    if (paramSignatureRef.current === paramSignature) return;
    paramSignatureRef.current = paramSignature;
    if (reconAbort.current) reconAbort.current.abort();
    const invalidCandidate = candidateRef.current;
    if (invalidCandidate) {
      candidateRef.current = undefined;
      setCandidate(undefined);
      setNotice('参数已变更，请重新求解。');
    }
    const invalidSrc = invalidCandidate?.result.src;
    let stack = adoptionsRef.current;
    let changed = false;
    if (invalidSrc) {
      const sanitized = stack.map(entry => entry.snapshot.result?.src === invalidSrc
        ? { ...entry, snapshot: { ...entry.snapshot, result: undefined } }
        : entry);
      if (sanitized.some((entry, index) => entry !== stack[index])) {
        stack = sanitized;
        changed = true;
      }
    }
    const top = stack[stack.length - 1];
    if (invalidSrc && top && top.kind === 'static' && top.src === invalidSrc && top.src === modelSrcRef.current) {
      const snapshot = top.snapshot;
      const nextStack = stack.slice(0, -1);
      adoptionsRef.current = nextStack;
      setAdoptions(nextStack);
      callbacks.current.onModelSrcChange?.(snapshot.src);
      callbacks.current.onResultChange?.(snapshot.result);
      return;
    }
    if (changed) {
      adoptionsRef.current = stack;
      setAdoptions(stack);
    }
  }, [paramSignature]);

  async function checkStatus() {
    statusAbort.current?.abort();
    const controller = new AbortController();
    statusAbort.current = controller;
    setStatus({ phase: 'loading' });
    try {
      const raw = await rpc<unknown>('model.reconstruct.status', {}, { signal: controller.signal });
      if (controller.signal.aborted || !mounted.current) return;
      const parsed = PropReconstructionStatusSchema.safeParse(raw);
      if (!parsed.success) throw new Error('引擎状态格式无效');
      setStatus({ phase: 'ready', data: parsed.data });
    } catch (err) {
      if (controller.signal.aborted || !mounted.current) return;
      setStatus({ phase: 'error', message: errorText(err) });
    } finally {
      if (statusAbort.current === controller) statusAbort.current = null;
    }
  }

  function togglePanel(nextOpen: boolean) {
    setOpened(nextOpen);
    if (!nextOpen) {
      setAssemblyOpen(false);
      statusAbort.current?.abort();
      if (reconstructing) reconAbort.current?.abort();
      return;
    }
    void checkStatus();
  }

  function stopActive() {
    if (reconstructing) reconAbort.current?.abort();
  }

  function startBlockReason(): string {
    if (disabled) return '当前有其他操作，请稍候。';
    if (busy) return '正在执行本机操作…';
    if (status.phase === 'idle') return '请先检查本机引擎状态。';
    if (status.phase === 'loading') return '正在检查本机引擎…';
    if (status.phase === 'error') return '引擎状态读取失败，请重试。';
    if (!engine) return '请选择引擎。';
    const availability = status.data.engines[engine];
    if (!availability.available) return '所选引擎不可用。';
    if (!height.ok) return '高度需在 0.05–5 米之间。';
    if (!chosen) return existingImageId
      ? '当前参考图不是 30 格结构设计稿，请在上方重新生成或导入一张 30 格稿。'
      : '请先在上方生成或选择一张 30 格结构设计稿。';
    return '';
  }

  async function startReconstruction() {
    const reason = startBlockReason();
    if (reason) {
      setError(reason);
      return;
    }
    if (status.phase !== 'ready' || !engine || !height.ok || !chosen) return;
    const payload = PropReconstructionRequestSchema.safeParse({
      engine,
      detail,
      heightM: height.value,
      views: { sheet: chosen.sheet },
    });
    if (!payload.success) {
      setError(payload.error.issues[0]?.message || '参数无效');
      return;
    }
    const controller = new AbortController();
    reconAbort.current = controller;
    const signature = paramSignature;
    setError('');
    setNotice('');
    setCandidate(undefined);
    setReconstructing(true);
    try {
      const raw = await rpc<unknown>('model.reconstruct.one', payload.data, { signal: controller.signal });
      if (controller.signal.aborted || !mounted.current) return;
      const parsed = PropReconstructionResultSchema.safeParse(raw);
      if (!parsed.success) throw new Error('重建结果格式无效');
      if (parsed.data.engine !== engine) throw new Error('返回引擎与所选不一致');
      if (paramSignatureRef.current !== signature) return;
      setCandidate({ result: parsed.data, sheet: chosen.sheet, detail, signature });
      setNotice('求解完成；候选尚未保存，请核对设计稿与新模型。');
    } catch (err) {
      if (controller.signal.aborted) {
        if (mounted.current) setNotice('已停止本机重建，未改动原资产。');
        return;
      }
      if (mounted.current) setError('本机重建失败：' + errorText(err));
    } finally {
      if (reconAbort.current === controller) reconAbort.current = null;
      if (mounted.current) setReconstructing(false);
    }
  }

  function updateAdoptions(next: AdoptionEntry[]) {
    adoptionsRef.current = next;
    setAdoptions(next);
  }

  function adoptCandidate() {
    if (!liveCandidate || disabled || busy) return;
    const nextSrc = liveCandidate.result.src;
    if (modelSrc === nextSrc) return;
    updateAdoptions([...adoptionsRef.current, {
      kind: 'static', src: nextSrc, snapshot: { src: modelSrc, result: modelResult },
    }]);
    callbacks.current.onModelSrcChange?.(nextSrc);
    callbacks.current.onResultChange?.(liveCandidate.result);
  }

  function restoreModel() {
    popAdoption('static');
  }

  /** 采用装配模型时清掉静态结果元数据，避免旧静态 IoU 随装配模型写入；静态候选保留供显式切换。 */
  function adoptAssemblyModel(result: AssemblyFitResult) {
    if (disabled || busy) return;
    if (modelSrc === result.src) return;
    updateAdoptions([...adoptionsRef.current, {
      kind: 'assembly', src: result.src, snapshot: { src: modelSrc, result: modelResult },
    }]);
    callbacks.current.onResultChange?.(undefined);
    callbacks.current.onModelSrcChange?.(result.src);
  }

  function restoreAssemblyModel() {
    popAdoption('assembly');
  }

  function popAdoption(kind: AdoptionEntry['kind']) {
    if (disabled || busy) return;
    const stack = adoptionsRef.current;
    const top = stack[stack.length - 1];
    if (!top || top.kind !== kind || top.src !== modelSrc) return;
    const snapshot = top.snapshot;
    updateAdoptions(stack.slice(0, -1));
    callbacks.current.onModelSrcChange?.(snapshot.src);
    callbacks.current.onResultChange?.(snapshot.result);
  }

  const topAdoption = adoptions[adoptions.length - 1];
  const currentAdoption = topAdoption && topAdoption.src === modelSrc ? topAdoption : undefined;
  const adoptedKind = currentAdoption?.kind;
  const canRestoreAdoption = !!currentAdoption;
  const blockReason = startBlockReason();
  const canAdopt = !!liveCandidate && liveCandidate.result.src !== modelSrc;
  const adoptedCandidate = adoptedKind === 'static' && !!liveCandidate && liveCandidate.result.src === modelSrc;
  const selectedAvailability = status.phase === 'ready' && engine ? status.data.engines[engine] : undefined;
  const resultWarnings = liveCandidate ? actionableWarnings(liveCandidate.result.warnings) : [];
  const viewsFormatCopy = PROP_STRUCTURE_SHEET_LAYOUT_COPY + (assemblyOpen
    ? '同一张稿用于机械装配求解、静态重建与校正现有模型。'
    : '仅静态外形，不含动作；同一张稿也用于机械装配求解与校正现有模型。');

  return <details className="propRecon" onToggle={ev => togglePanel(ev.currentTarget.open)}>
    <summary>
      <span>结构稿建模</span>
      <span className="propReconTag">{modelSrc ? '已建 GLB' : '未建 GLB'}</span>
    </summary>
    <div className="propReconBody">
      {!assemblyOpen && <p className="propReconCopy">静态外形，不含动作：没有可靠轮系或传动结构证据时用下方静态建模；有可靠轮系与传动结构证据时展开「机械装配求解」按分件建模。</p>}
      {!opened ? null : <>
        <fieldset className="propReconViews">
          <legend>设计稿来源
            <InfoHint label="设计稿格式说明" id={uid + 'reconCopy'}>
              {viewsFormatCopy}
            </InfoHint>
          </legend>
          {knownSheet && existingImageId && <figure className="propReconSheet">
            <img src={'/media/' + existingImageId + '.jpg'} alt="结构设计稿（30 格）" />
            <figcaption><span className="propReconHint">图源：结构设计稿</span></figcaption>
          </figure>}
          {!knownSheet && <p className="propReconHint">
            {existingImageId
              ? '当前参考图不是 30 格结构设计稿，请在上方重新生成或导入一张 30 格稿。'
              : '无结构设计稿：请先在上方生成或选择一张 30 格结构设计稿。'}
          </p>}
        </fieldset>

        {staticBusy && <div className="propReconActions">
          <button type="button" className="minor" onClick={stopActive}>停止本机重建</button>
          <span className="propReconHint">正在从设计稿求解静态网格…</span>
        </div>}
        {error && <p role="alert" className="propReconError">{error}</p>}
        {notice && <p role="status" className="propReconNotice">{notice}</p>}

        <AssemblyFit
          series={series}
          propName={propName}
          heightM={heightM}
          detail={detail}
          views={chosen ? { sheet: chosen.sheet } : undefined}
          densityDesign={densityDesign}
          modelSrc={modelSrc}
          disabled={disabled || staticBusy}
          adoptedKind={adoptedKind}
          canRestore={canRestoreAdoption}
          onOpenChange={setAssemblyOpen}
          onAdopt={adoptAssemblyModel}
          onRestore={restoreAssemblyModel}
          onBusyChange={setAssemblyBusy}
        />

        {!assemblyOpen && <div className="propReconStatic">
        {modelSrc && chosen && !liveCandidate && <IndustrialAudit
          sheet={chosen.sheet}
          src={modelSrc}
          heightM={height.ok ? height.value : undefined}
          context="saved"
          disabled={disabled || busy}
        />}
        <div className="propReconControls">
          <div className="propReconField">
            <div className="propReconFieldHead">
              <label htmlFor={uid + 'engine'}>引擎</label>
              <InfoHint label="重建引擎说明">
                所有引擎均为本机静态网格求解，不自动绑定关节或轮子。轮廓求交（visual-hull）由结构设计稿剪影求交，速度最快；混元 3D 2mv 与 Pixal3D MV 使用本机权重或源码做多视图重建。可用性以当前本机检查结果为准。
              </InfoHint>
            </div>
            <select id={uid + 'engine'} name="reconEngine" value={engine}
              disabled={disabled || busy || status.phase !== 'ready'}
              onChange={ev => { setEngine(ev.target.value as '' | PropReconstructionEngine); setError(''); }}>
              <option value="">{status.phase === 'ready' ? '请选择引擎…' : status.phase === 'loading' ? '正在检查…' : '请选择引擎…'}</option>
              {status.phase === 'ready' && ENGINE_ORDER.map(id => {
                const available = status.data.engines[id].available;
                return <option key={id} value={id}>
                  {ENGINE_LABELS[id]} · {available ? '可用' : '不可用'}
                </option>;
              })}
            </select>
          </div>
        </div>
        {status.phase === 'loading' && <p className="propReconHint" role="status">正在检查本机引擎…</p>}
        {status.phase === 'error' && <div role="alert" className="propReconWarn">
          <span>引擎状态读取失败：{status.message}</span>
          <button type="button" className="minor" disabled={disabled || busy} onClick={() => void checkStatus()}>重新检查</button>
        </div>}
        {selectedAvailability && !selectedAvailability.available && <p role="status" className="propReconBad">
          不可用：{selectedAvailability.reason || '缺少本机依赖'}
        </p>}

        <div className="propReconActions">
          <button type="button" className="primary" disabled={!!blockReason}
            onClick={() => void startReconstruction()}>
            {reconstructing ? '本机求解中…' : '开始本机重建'}
          </button>
          {!staticBusy && <span className="propReconHint">{blockReason}</span>}
        </div>

        {liveCandidate && candidateSpec && <section className="propReconResult" aria-label="重建候选结果">
          <div className="propReconResultHead">
            <h4>候选结果（尚未保存）</h4>
            <span>{ENGINE_LABELS[liveCandidate.result.engine]} · {DETAIL_LABELS[liveCandidate.detail]}</span>
          </div>
          <div className="propReconCompare">
            <figure>
              <figcaption>本次原图</figcaption>
              <CandidateOriginal sheet={liveCandidate.sheet} />
            </figure>
            <figure>
              <figcaption>新 GLB 预览</figcaption>
              <Preview spec={candidateSpec} name="候选静态道具" />
              <a href={'/models/' + liveCandidate.result.src + '.glb'} download>下载新 GLB 核对</a>
            </figure>
          </div>
          <dl className="propReconMetrics">
            <div><dt><span className="propReconMetricHead">三角面
              <InfoHint label="三角面指标说明">三角面数只说明网格复杂度，不能凭面数认定还原通过。结果为静态网格；面数或文件可读不等于三视图还原通过，请结合 IoU 与人工复核，并对照原图与实际新 GLB 核对。</InfoHint>
            </span></dt><dd>{formatNumber(liveCandidate.result.triangles)} 面</dd></div>
            <div><dt><span className="propReconMetricHead">三向 IoU
              <InfoHint label="三向 IoU 指标说明">
                正面、左侧、背面正交剪影与输入原图的重叠度 IoU（1 为完全重合）；只覆盖这三个视角的轮廓，不含右侧、底面与遮挡内部，不构成全几何验证。
                {liveCandidate.result.engine === 'visual-hull' && ' 视觉壳由三视图剪影交集求得，凹面、遮挡与不可见细节会被高估或丢失。'}
              </InfoHint>
            </span></dt><dd>
              正面 {formatIou(liveCandidate.result.iou.front)} · 左侧 {formatIou(liveCandidate.result.iou.left)} · 背面 {formatIou(liveCandidate.result.iou.back)}
            </dd></div>
          </dl>
          <IndustrialAudit
            sheet={liveCandidate.sheet}
            src={liveCandidate.result.src}
            heightM={height.ok ? height.value : undefined}
            context="static"
            disabled={disabled}
          />
          {resultWarnings.length > 0 && <div className="propReconIssues">
            <strong>本次警告</strong>
            <ul className="propReconWarnings">{resultWarnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
          </div>}
          <p className="propReconStaticNote">
            <strong>静态模型，无自动运动绑定。</strong>
          </p>
          {adoptedCandidate ? <>
            <p role="status" className="propReconNotice">已采用该候选模型；点击底部「保存道具」后生效。</p>
            {canRestoreAdoption && <button type="button" className="minor" disabled={disabled || busy}
              onClick={restoreModel}>恢复采用前模型</button>}
          </> : <>
            <button type="button" className="primary" disabled={disabled || busy || !canAdopt}
              onClick={adoptCandidate}>
              采用为道具模型（保存后生效）
            </button>
          </>}
        </section>}
        </div>}
      </>}
    </div>
  </details>;
}
