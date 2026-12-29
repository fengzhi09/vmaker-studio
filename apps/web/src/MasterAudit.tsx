import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { LibraryAsset } from '@vmaker/shared';
import {
  AUDIT_STATUS_LABELS, DETAIL_LABELS, MAX_AUDIT_GLB_BYTES, assetReferenceImage, auditModelUrl,
  extractAssetMasterAudits, formatBytes, formatInteger, formatLength, formatMeters, formatNumberSmart,
  formatPercentRatio, loadGlbAudit, masterAuditGaps, normalizeLevel, normalizeMasterAudit,
  profileSummary, profileTableRows, vertexBandText,
  type GlbAudit,
} from './masterAudit';
import { errorText } from './projectUtils';
import { ProjectionAudit } from './ProjectionAudit';

type LoadState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ready'; glb: GlbAudit }
  | { phase: 'error'; message: string };

const PART_PREVIEW = 6;
const GEOMETRY_PREVIEW = 8;
const RECORDED_PART_PREVIEW = 10;

function TargetThresholds({ targetLevel }: { targetLevel?: 'low' | 'medium' | 'high' | 'ultra' }) {
  const rows = useMemo(() => profileTableRows(), []);
  if (!targetLevel) {
    return <div className="masterAuditBlock">
      <h5>ADR-006 目标门槛</h5>
      <p className="masterAuditNote">资产未设置目标档位；以下为四档门槛，本资产档位未评定。</p>
      <ul className="masterAuditTiersList">
        {rows.map(row => <li key={row.level}>
          <strong>{row.label}档</strong>
          <span>曲面/硬表面 {row.surface}</span>
          <span>场景凹凸 {row.scene}</span>
          <span>写实人物 {row.character}</span>
        </li>)}
      </ul>
    </div>;
  }
  const summary = profileSummary(targetLevel);
  return <div className="masterAuditBlock">
    <h5>ADR-006 目标门槛 · {DETAIL_LABELS[targetLevel]}档</h5>
    <p className="masterAuditNote">D 是单个设计部件应用实际尺寸后的本地包围盒对角线。以下是目标要求，不是本资产实测结果。</p>
    <ul className="masterAuditTargets">
      <li><span>曲面 / 硬表面</span><strong>{summary.surface}</strong></li>
      <li><span>场景</span><strong>{summary.scene}</strong></li>
      <li><span>写实人物</span><strong>{summary.character}</strong></li>
    </ul>
    <details className="masterAuditTiers">
      <summary>查看四档门槛对照</summary>
      <ul className="masterAuditTiersList">
        {rows.map(row => <li key={row.level} className={row.level === targetLevel ? 'isTarget' : ''}>
          <strong>{row.label}档{row.level === targetLevel ? '（目标）' : ''}</strong>
          <span>曲面/硬表面 {row.surface}</span>
          <span>场景凹凸 {row.scene}</span>
          <span>写实人物 {row.character}</span>
        </li>)}
      </ul>
    </details>
  </div>;
}

function sourceSummary(sources: string[]): string {
  const counts = new Map<string, number>();
  for (const source of sources) {
    const base = source.split(' · ')[0]!.trim() || source;
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return [...counts.entries()].slice(0, 3).map(([base, count]) => count > 1 ? base + '（' + count + '）' : base).join('、');
}

function measuredBandText(value?: string): string | undefined {
  if (!value) return undefined;
  const level = normalizeLevel(value);
  return level ? DETAIL_LABELS[level] + '档' : value;
}

function ReadyContent({ asset, glb, modelSrc, showAllParts, setShowAllParts, showAllAuditParts, setShowAllAuditParts }: {
  asset: LibraryAsset;
  glb: GlbAudit;
  modelSrc: string;
  showAllParts: boolean;
  setShowAllParts: (update: (value: boolean) => boolean) => void;
  showAllAuditParts: boolean;
  setShowAllAuditParts: (update: (value: boolean) => boolean) => void;
}) {
  const assetAudits = useMemo(() => extractAssetMasterAudits(asset), [asset]);
  const audit = useMemo(
    () => normalizeMasterAudit(
      [...assetAudits.values, ...glb.audits],
      [...assetAudits.sources, ...glb.auditSources],
      [...assetAudits.labels, ...glb.auditLabels],
    ),
    [assetAudits, glb.audits, glb.auditSources, glb.auditLabels],
  );
  const reference = assetReferenceImage(asset);
  const gaps = useMemo(
    () => masterAuditGaps({ asset, audit, glb, hasReference: !!reference }),
    [asset, audit, glb, reference],
  );
  const missing = useMemo(() => {
    const list: string[] = [];
    for (const line of [...audit.missing, ...gaps]) if (line && !list.includes(line)) list.push(line);
    return list;
  }, [audit.missing, gaps]);

  const assetLevel = asset.kind === 'action' ? undefined : asset.detail;
  const targetLevel = audit.targetLevel ?? assetLevel;
  const targetSource = audit.targetLevel ? '验收记录目标' : assetLevel ? '生成参数' : '';
  const actualText = audit.actualText;
  const statusLabel = audit.present ? AUDIT_STATUS_LABELS[audit.status] : '未评定';
  const statusNote = !audit.present
    ? '未找到母版验收记录；GLB 导出统计不能代替验收结论。'
    : audit.status === 'pass'
      ? '按已提供记录通过；设计未核验项仍单列，不视作实物尺寸已验证。'
      : audit.status === 'fail'
        ? '验收记录中存在未达标项，需修正后重新验收。'
        : audit.status === 'missing-basis'
          ? '缺少设计基准或可验证依据，未签发通过结论。'
          : audit.status === 'unverified'
            ? '存在缺证或未核验项，未签发整体通过结论。'
            : audit.status === 'limited'
              ? '部分验收项受限，不视作达标。'
              : '验收记录未给出明确总评，保持未评定。';
  const visibleParts = showAllParts ? glb.parts : glb.parts.slice(0, PART_PREVIEW);
  const hasPartSize = glb.parts.some(part => !!part.sizeM);
  const recordedParts = audit.partRecords.slice(0, RECORDED_PART_PREVIEW);
  const geometry = audit.geometry;
  const geometryParts = geometry
    ? (showAllAuditParts ? geometry.parts : geometry.parts.slice(0, GEOMETRY_PREVIEW))
    : [];

  return <>
    <div className={'masterAuditVerdict is-' + (audit.present ? audit.status : 'unrated')}>
      <div className="masterAuditVerdictLine"><span>验收结论</span><strong>{statusLabel}</strong></div>
      <p>{statusNote}</p>
      {audit.statusDetail && <p className="masterAuditRecordNote">记录说明：{audit.statusDetail}</p>}
    </div>

    <dl className="masterAuditFacts">
      <div>
        <dt>目标档位</dt>
        <dd>{targetLevel ? DETAIL_LABELS[targetLevel] + (targetSource ? '（' + targetSource + '）' : '') : '未设置'}</dd>
      </div>
      <div>
        <dt>实测档位</dt>
        <dd>{actualText || '未提供'}</dd>
      </div>
      <div>
        <dt>验收记录</dt>
        <dd>{audit.present ? (audit.sources.length ? sourceSummary(audit.sources) : '已找到记录') : '未找到'}</dd>
      </div>
    </dl>

    <TargetThresholds targetLevel={targetLevel} />

    {geometry && <div className="masterAuditBlock masterAuditGeometry">
      <h5>几何验收部件（{formatInteger(geometry.total)}）</h5>
      <dl className="masterAuditStats">
        <div><dt>验收部件</dt><dd>{formatInteger(geometry.total)}</dd></div>
        <div><dt>几何通过</dt><dd>{formatInteger(geometry.passed)}</dd></div>
        <div><dt>未达标</dt><dd>{formatInteger(geometry.notMet)}</dd></div>
        {geometry.maxSurfaceErrorM !== undefined && <div><dt>最大表面误差</dt><dd>{formatLength(geometry.maxSurfaceErrorM)}</dd></div>}
        {geometry.worstChordUtilization !== undefined && <div><dt>最坏弦高占用</dt><dd>{formatPercentRatio(geometry.worstChordUtilization)}</dd></div>}
      </dl>
      {geometry.parts.length > 0
        ? <>
          <ul className="masterAuditChecks masterAuditGeometryParts" aria-label="验收部件明细">
            {geometryParts.map((part, index) => <li key={part.name + ':' + index} className={'masterAuditCheck is-' + part.status}>
              <div className="masterAuditCheckHead">
                <strong>{part.name}</strong>
                <span className="masterAuditBadge">{AUDIT_STATUS_LABELS[part.status]}</span>
              </div>
              <p className="masterAuditCheckValues">
                {part.maxSurfaceErrorM !== undefined && part.chordLimitM !== undefined
                  ? '表面误差 ' + formatLength(part.maxSurfaceErrorM)
                    + ' / 弦高上限 ' + formatLength(part.chordLimitM)
                    + (part.chordLimitM > 0 ? '（占用 ' + formatPercentRatio(part.maxSurfaceErrorM / part.chordLimitM) + '）' : '')
                  : part.maxSurfaceErrorM !== undefined
                    ? '表面误差 ' + formatLength(part.maxSurfaceErrorM)
                    : '表面误差未记录'}
                {part.maxTurnAngleDeg !== undefined
                  ? ' · 最大转角 ' + formatNumberSmart(part.maxTurnAngleDeg) + '°'
                    + (part.angleLimitDeg !== undefined ? ' / 上限 ' + formatNumberSmart(part.angleLimitDeg) + '°' : '')
                  : ''}
              </p>
              {part.failures.map((line, i) => <p className="masterAuditNote" key={i}>{line}</p>)}
            </li>)}
          </ul>
          {geometry.parts.length > GEOMETRY_PREVIEW && <button type="button" className="masterAuditMore"
            onClick={() => setShowAllAuditParts(value => !value)}>
            {showAllAuditParts ? '收起验收部件' : '显示全部 ' + geometry.parts.length + ' 个验收部件'}
          </button>}
        </>
        : <p className="masterAuditNote">验收记录未列出部件明细。</p>}
      <p className="masterAuditNote">弦高上限 = 单个设计部件包围盒对角线 D ÷ 弦高比。此处只核验参数曲面离散误差，不代表轮廓、比例、材质分区或实物尺寸已验证。</p>
    </div>}

    {audit.regions.length > 0 && <div className="masterAuditBlock masterAuditRegions">
      <h5>人物分区源顶点</h5>
      <ul className="masterAuditChecks" aria-label="人物分区源顶点">
        {audit.regions.map(region => <li key={region.region} className={'masterAuditCheck is-' + region.status}>
          <div className="masterAuditCheckHead">
            <strong>{region.label}</strong>
            <span className="masterAuditBadge">{AUDIT_STATUS_LABELS[region.status]}</span>
          </div>
          <p className="masterAuditCheckValues">
            {region.verticesRecorded ? '源顶点 ' + formatInteger(region.vertices) + ' 个' : '源顶点未记录'}
            {' · 目标 ' + vertexBandText(region.min, region.max)}
            {region.measuredBand ? ' · 实测分区 ' + measuredBandText(region.measuredBand) : ''}
          </p>
          {region.exportedPositions !== undefined && <p className="masterAuditNote">
            GLB 导出位置记录 {formatInteger(region.exportedPositions)}（仅导出统计，不计作源顶点）
          </p>}
          {region.reasons.map((line, i) => <p className="masterAuditNote" key={i}>{line}</p>)}
        </li>)}
      </ul>
      <p className="masterAuditNote">头部、身体、服装分别按源拓扑顶点计数，不含 UV、法线或材质拆分复制顶点；毛发独立检查，不计入三分区。</p>
    </div>}

    {audit.checks.length > 0 && <div className="masterAuditBlock">
      <h5>验收记录明细（{audit.checks.length}）</h5>
      <ul className="masterAuditChecks">
        {audit.checks.map((check, index) => <li key={index} className={'masterAuditCheck is-' + check.status}>
          <div className="masterAuditCheckHead">
            <strong>{check.label}</strong>
            <span className="masterAuditBadge">{AUDIT_STATUS_LABELS[check.status]}</span>
          </div>
          {(check.target || check.actual) && <p className="masterAuditCheckValues">
            {check.target ? '目标 ' + check.target : ''}
            {check.target && check.actual ? ' · ' : ''}
            {check.actual ? '实测/记录 ' + check.actual : ''}
          </p>}
          {check.note && <p className="masterAuditNote">{check.note}</p>}
        </li>)}
      </ul>
    </div>}

    {recordedParts.length > 0 && <div className="masterAuditBlock">
      <h5>母版记录部件（{audit.partRecords.length}）</h5>
      <ul className="masterAuditRecordedParts">
        {recordedParts.map((part, index) => <li key={part.name + ':' + index}>
          <strong>{part.name}</strong>
          {part.lines.length > 0 && <span>{part.lines.join(' · ')}</span>}
        </li>)}
      </ul>
      {audit.partRecords.length > recordedParts.length && <p className="masterAuditNote">另有 {audit.partRecords.length - recordedParts.length} 个记录部件未在此展开。</p>}
    </div>}

    {audit.evidence.length > 0 && <div className="masterAuditBlock">
      <h5>验收证据</h5>
      <ul className="masterAuditList">
        {audit.evidence.map((line, index) => <li key={index}>{line}</li>)}
      </ul>
    </div>}

    <div className="masterAuditBlock masterAuditMissing">
      <h5>缺项与未核验（{missing.length}）</h5>
      {missing.length > 0
        ? <ul className="masterAuditList">
          {missing.map((line, index) => <li key={index}>{line}</li>)}
        </ul>
        : <p className="masterAuditNote">验收记录未列出缺项；未测项仍不视作达标。</p>}
    </div>

    <div className="masterAuditBlock masterAuditReference">
      <h5>参考图</h5>
      {reference
        ? <figure>
          <img src={reference.src} alt={asset.name + ' ' + reference.label} loading="lazy" width={320} height={180} />
          <figcaption>{reference.label} · 用于比对轮廓、部件位置与比例</figcaption>
        </figure>
        : <p className="masterAuditNote">未绑定参考图（已列入缺项）。</p>}
    </div>

    <div className="masterAuditBlock masterAuditGlb">
      <h5>本地 GLB 导出统计</h5>
      <p className="masterAuditNote">
        只读解析本地同源模型（{formatBytes(glb.bytes)}，摘要 {modelSrc.slice(0, 12)}…）；不调用 AI、不上传。
        读取节点附加与资产附加的验收记录及 GLB 导出统计；以下统计不是源拓扑，不代表设计曲面达标；位置记录为 POSITION 访问器计数，不能当作源顶点数。
      </p>
      <dl className="masterAuditStats">
        <div><dt>部件</dt><dd>{formatInteger(glb.parts.length)}</dd></div>
        <div><dt>三角面</dt><dd>{formatInteger(glb.triangles)}</dd></div>
        <div><dt>位置记录</dt><dd>{formatInteger(glb.positionRecords)}</dd></div>
        {glb.dimensionsReliable && glb.sizeM && <div><dt>整体尺寸</dt><dd>{formatMeters(glb.sizeM)}</dd></div>}
      </dl>
      {glb.nonTrianglePrimitives > 0 && <p className="masterAuditNote">含 {glb.nonTrianglePrimitives} 个非三角图元，未计入三角面数。</p>}
      {(glb.materialCount > 0 || glb.animationCount > 0 || glb.skinCount > 0) && <p className="masterAuditNote">
        材质 {glb.materialCount} · 动画 {glb.animationCount} · 蒙皮 {glb.skinCount}
      </p>}
      {!glb.dimensionsReliable && <p className="masterAuditNote">
        尺寸未核实：{glb.dimensionNote ?? '无法可靠换算'}；不显示估算尺寸。
      </p>}
      {glb.parts.length > 0
        ? <>
          <ul className="masterAuditParts" aria-label="GLB 部件列表">
            {visibleParts.map((part, index) => <li key={part.name + ':' + index}>
              <strong>{part.name}</strong>
              <span>三角面 {formatInteger(part.triangles)} · 位置记录 {formatInteger(part.positionRecords)}</span>
              {part.sizeM
                ? <span>尺寸 {formatMeters(part.sizeM)}</span>
                : hasPartSize ? <span className="masterAuditMuted">尺寸未核实</span> : null}
            </li>)}
          </ul>
          {glb.parts.length > PART_PREVIEW && <button type="button" className="masterAuditMore"
            onClick={() => setShowAllParts(value => !value)}>
            {showAllParts ? '收起部件列表' : '显示全部 ' + glb.parts.length + ' 个部件'}
          </button>}
        </>
        : <p className="masterAuditNote">未读到网格部件。</p>}
    </div>

    <ProjectionAudit asset={asset} modelSrc={modelSrc} />
  </>;
}

export function MasterAudit({ asset }: { asset: LibraryAsset }) {
  const uid = useId();
  const panelId = uid + 'panel';
  const titleId = uid + 'title';
  const modelSrc = asset.kind === 'action' ? undefined : asset.modelSrc;
  const url = auditModelUrl(modelSrc);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<LoadState>({ phase: 'idle' });
  const [showAllParts, setShowAllParts] = useState(false);
  const [showAllAuditParts, setShowAllAuditParts] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setOpen(false);
    setState({ phase: 'idle' });
    setShowAllParts(false);
    setShowAllAuditParts(false);
  }, [modelSrc]);

  useEffect(() => () => { abortRef.current?.abort(); abortRef.current = null; }, []);

  if (!url || !modelSrc) return null;

  const startLoad = () => {
    if (state.phase === 'loading' || state.phase === 'ready') return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setState({ phase: 'loading' });
    loadGlbAudit(modelSrc, controller.signal).then(glb => {
      if (controller.signal.aborted) return;
      if (abortRef.current === controller) abortRef.current = null;
      setState({ phase: 'ready', glb });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (abortRef.current === controller) abortRef.current = null;
      setState({ phase: 'error', message: errorText(error) });
    });
  };

  const closePanel = (restoreFocus: boolean) => {
    if (state.phase === 'loading') {
      abortRef.current?.abort();
      abortRef.current = null;
      setState({ phase: 'idle' });
    }
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  const togglePanel = () => {
    if (open) {
      closePanel(true);
      return;
    }
    setOpen(true);
    if (state.phase === 'idle' || state.phase === 'error') startLoad();
  };

  return <div className="masterAudit">
    <button ref={triggerRef} type="button" className="masterAuditToggle"
      aria-expanded={open} aria-controls={panelId}
      title="本机只读解析已生成的 GLB，不调用 AI、不上传；点击后才读取本地模型"
      onClick={togglePanel}>
      母版验收{open ? '（收起）' : ''}
    </button>
    {open && <div id={panelId} className="masterAuditPanel" role="region" aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closePanel(true);
        }
      }}>
      <div className="masterAuditHead">
        <h4 id={titleId}>母版验收 · {asset.name}</h4>
        <button type="button" className="masterAuditClose" aria-label="关闭母版验收" onClick={() => closePanel(true)}>关闭</button>
      </div>
      {state.phase === 'loading' && <div className="masterAuditLoading" role="status" aria-live="polite">
        <progress aria-label="正在读取本地模型" />
        <p>正在读取本地同源模型并核算导出几何…不调用 AI、不上传；上限 {formatBytes(MAX_AUDIT_GLB_BYTES)}。</p>
      </div>}
      {state.phase === 'error' && <div className="masterAuditError" role="alert">
        <p>读取模型失败：{state.message}</p>
        <div className="masterAuditActions">
          <button type="button" className="masterAuditRetry" onClick={startLoad}>重试</button>
          <button type="button" className="masterAuditClose" onClick={() => closePanel(true)}>关闭</button>
        </div>
      </div>}
      {state.phase === 'ready' && <ReadyContent asset={asset} glb={state.glb} modelSrc={modelSrc}
        showAllParts={showAllParts} setShowAllParts={setShowAllParts}
        showAllAuditParts={showAllAuditParts} setShowAllAuditParts={setShowAllAuditParts} />}
    </div>}
  </div>;
}
