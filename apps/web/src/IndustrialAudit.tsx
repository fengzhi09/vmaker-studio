import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  DENSITY_BANDS,
  IndustrialAuditRequestSchema,
  IndustrialAuditResultSchema,
  gradeDensity,
  type DensityGuide,
  type IndustrialAuditResult,
} from '@vmaker/shared';
import { InfoHint } from './InfoHint';
import { errorText } from './projectUtils';
import { rpc } from './rpc';
import './IndustrialAudit.css';

export type IndustrialAuditContext = 'saved' | 'static' | 'assembly';

export type IndustrialAuditProps = {
  sheet?: string;
  src?: string;
  heightM?: number;
  context: IndustrialAuditContext;
  disabled?: boolean;
};

const CONTEXT_LABELS: Record<IndustrialAuditContext, string> = {
  saved: '已保存模型',
  static: '静态候选',
  assembly: '机械候选',
};

type AuditState =
  | { phase: 'idle' }
  | { phase: 'loading'; key: string }
  | { phase: 'ready'; key: string; result: IndustrialAuditResult }
  | { phase: 'error'; key: string; message: string };

type RequestState =
  | { ok: true; request: { sheet: string; src: string; heightM: number } }
  | { ok: false; reason: string };

function formatCount(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatPercent(value: number): string {
  return (value * 100).toFixed(1) + '%';
}

function formatRatio(value: number): string {
  return value.toFixed(2);
}

function formatMeters(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return String(rounded);
}

function formatHeightError(mm: number): string {
  const rounded = Math.round(mm * 10) / 10;
  if (Math.abs(rounded) < 0.05) return '0.0 毫米';
  return (rounded > 0 ? '+' : '−') + Math.abs(rounded).toFixed(1) + ' 毫米';
}

function formatMm(meters: number): string {
  const mm = meters * 1000;
  const rounded = Math.round(mm * 10) / 10;
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 整机尺寸按 长(Z) × 宽(X) × 高(Y) 顺序，单位毫米。 */
function formatAuditSizeMm(sizeM: readonly [number, number, number]): string {
  return '长 ' + formatMm(sizeM[2]) + ' × 宽 ' + formatMm(sizeM[0]) + ' × 高 ' + formatMm(sizeM[1]) + ' 毫米';
}

function formatDepartmentSizeMm(sizeM: readonly [number, number, number]): string {
  return '长 ' + formatMm(sizeM[2]) + ' × 宽 ' + formatMm(sizeM[0]) + ' × 高 ' + formatMm(sizeM[1]) + ' 毫米';
}

function formatDensityFactor(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : '—';
}

const REGION_LABELS: Record<string, string> = {
  upper: '上部', base: '底座', wheel: '轮组', brush: '刷组', other: '其他',
};
const SHAPE_LABELS: Record<string, string> = {
  box: '方盒', sphere: '球体', cylinder: '圆柱', cone: '锥体', torus: '环体',
  rounded_box: '圆角盒', lathe: '车削体', extrude: '拉伸体', tube: '管体',
};
const STYLE_LABELS: Record<string, string> = { cartoon: '卡通版', industrial: '工业版', realistic: '真人版' };
const SHELL_LABELS: Record<string, string> = {
  plastic: '工程塑料', paint: '金属烤漆', brushed_metal: '拉丝金属', rubber: '橡胶', ceramic: '陶瓷', wood: '木材',
};
const FORM_LABELS: Record<string, string> = {
  rounded: '圆角', sheet: '薄板', box: '方体', cylinder: '圆柱', slender: '细长', compound: '复合曲面',
};
const DETAIL_LABELS: Record<string, string> = { low: '低', medium: '一般', high: '高', ultra: '超高' };

function labelOf(map: Record<string, string>, key: string | undefined, fallback = '未知'): string {
  if (!key) return fallback;
  return map[key] ?? key;
}

function formatGuideRatio(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return String(Math.round(value * 1000) / 1000);
}

/** 复核记录中的分档明细：保留全部部件建议与逐项因子、生成记录 F/P 实际值。 */
function buildDensityRecord(guide: DensityGuide) {
  const design = guide.design;
  const profile = design.profile;
  const detail = profile?.detail;
  const target = profile && detail ? profile.ratios[detail] : undefined;
  const items = guide.items.map(item => {
    const grade = gradeDensity(item.input, design);
    const pixels = item.pixels;
    const ratio = pixels > 0 ? item.triangles / pixels : null;
    const band = DENSITY_BANDS.find(entry => grade.reference >= entry.min && grade.reference < entry.max)
      ?? DENSITY_BANDS[DENSITY_BANDS.length - 1]!;
    return {
      name: item.name,
      instances: item.instances,
      region: item.input.region,
      shape: item.input.shape,
      sizeM: item.input.sizeM,
      sizeText: formatDepartmentSizeMm(item.input.sizeM),
      form: grade.form,
      grade: {
        shapeBase: grade.shapeBase,
        materialFactor: grade.materialFactor,
        glossFactor: grade.glossFactor,
        colorFactor: grade.colorFactor,
        detailFactor: grade.detailFactor,
        styleFactor: grade.styleFactor,
        reference: grade.reference,
        band: grade.band,
        bandLabel: band.label,
      },
      generatedTriangles: item.triangles,
      nativePixels: pixels,
      ratio,
      ratioText: ratio === null ? '无正面像素' : ratio.toFixed(2),
      note: '部件数值为生成记录，整机尺寸与面素比为 GLB 实测；不能据此判定制造合格。',
    };
  });
  return {
    guideVersion: guide.version,
    combination: {
      style: design.style,
      shell: design.shell,
      form: design.form,
      gloss: design.gloss,
      color: design.color,
      styleLabel: profile?.styleLabel,
      materialLabel: profile?.materialLabel,
      formLabel: profile?.formLabel,
      detail,
      ratios: profile?.ratios ?? null,
      target: target ?? null,
    },
    items,
  };
}

function auditRecordFilename(result: IndustrialAuditResult, context: IndustrialAuditContext): string {
  return 'industrial-audit-' + context + '-' + result.src.slice(0, 8) + '.json';
}

/** 本机导出的复核记录：保留服务端响应、说明、输入 ID、采样基准与人工待查项；不发起远程请求，不自动采用。 */
function buildAuditRecord(result: IndustrialAuditResult, context: IndustrialAuditContext) {
  const density = result.densityGuide ? buildDensityRecord(result.densityGuide) : undefined;
  return {
    record: 'vmaker.industrial-audit-record.v1',
    description: '本记录只对照所给结构设计稿与模型两份文件，供人工复核；不代表制造合格，不推断转向，不自动采用模型。已保存模型若换过图片仅作对照，不能说明模型来自该图。',
    context: CONTEXT_LABELS[context],
    input: { sheet: result.sheet, src: result.src, heightM: result.heightM },
    samplingBaseline: {
      rotorGap: '按每个转子局部 Y 轴每 1° 旋转采样一次，间距对照整个静态网格的最低 Y 平面（模型静止姿态最低点，含轮胎）',
      staticWithoutRotors: '无转子的静态产品转子列表为空数组；转子间距以静态网格最低平面为基准',
      direction: '静态图不推断转向；轴芯件不一定应接地',
    },
    manualChecks: [
      '量测范围只覆盖结构设计稿原图主体像素、最终网格有效三角面、外形包围盒尺寸与正面/左侧/背面三向剪影，不含右侧、底面与遮挡内部。',
      '在编辑台旋转模型，逐角度对照原图检查外形、朝向、遮挡、部件与接地；如报出转子，核对转轴位置、旋转时与整机最低平面的间距以及轴芯件是否应接地，不推断转向。',
      '结果不等于制造合格，面素比、外形、轮廓或转子间距都不能代替人工检查；未经人工复核不得宣称合格。',
      '发现偏差时回到结构稿重新求解，或恢复采用前/旧模型并重新保存，保留原稿与模型后再复查。',
      '若为已保存模型且中途换过图片，本次仅作两份文件对照，不能说明原始来源。',
    ],
    ...(density ? { density } : {}),
    response: result,
  };
}

export function IndustrialAudit({
  sheet,
  src,
  heightM,
  context,
  disabled = false,
}: IndustrialAuditProps) {
  const uid = useId();
  const [state, setState] = useState<AuditState>({ phase: 'idle' });
  const [stopped, setStopped] = useState('');
  const [download, setDownload] = useState<{ url: string; name: string } | null>(null);
  const [selectedPart, setSelectedPart] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const heightValid = typeof heightM === 'number' && Number.isFinite(heightM);
  const requestState = useMemo<RequestState>(() => {
    if (!sheet || !src) return { ok: false, reason: '缺少原图或模型，暂不能复核。' };
    if (!heightValid) return { ok: false, reason: '高度需在 0.05–5 米之间。' };
    const parsed = IndustrialAuditRequestSchema.safeParse({ sheet, src, heightM });
    if (!parsed.success) {
      return { ok: false, reason: parsed.error.issues[0]?.message || '复核输入无效，请检查图片、模型与高度。' };
    }
    return { ok: true, request: parsed.data };
  }, [sheet, src, heightM, heightValid]);
  const requestKey = requestState.ok
    ? requestState.request.sheet + '|' + requestState.request.src + '|' + requestState.request.heightM
    : 'invalid|' + (sheet ?? '') + '|' + (src ?? '') + '|' + (heightValid ? String(heightM) : '');
  const keyRef = useRef(requestKey);
  keyRef.current = requestKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  // 图片、模型或高度变更：中止在途请求并清除旧结果，避免残留过期响应。
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStopped('');
    setState(previous => (previous.phase === 'idle' ? previous : { phase: 'idle' }));
  }, [requestKey]);

  async function run() {
    if (disabled || !requestState.ok) return;
    const request = requestState.request;
    const startKey = requestKey;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setStopped('');
    setState({ phase: 'loading', key: startKey });
    try {
      const raw = await rpc<unknown>('model.industrial.audit', request, { signal: controller.signal });
      if (controller.signal.aborted || !mountedRef.current || keyRef.current !== startKey) return;
      const parsed = IndustrialAuditResultSchema.safeParse(raw);
      if (!parsed.success) throw new Error('复核结果格式无效');
      const result = parsed.data;
      if (result.sheet !== request.sheet || result.src !== request.src || result.heightM !== request.heightM) {
        throw new Error('复核结果与当前图片、模型或高度不一致，请重试。');
      }
      setState({ phase: 'ready', key: startKey, result });
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current || keyRef.current !== startKey) return;
      setState({ phase: 'error', key: startKey, message: errorText(err) });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }

  function stop() {
    const controller = abortRef.current;
    if (!controller) return;
    const startKey = requestKey;
    abortRef.current = null;
    controller.abort();
    if (!mountedRef.current || keyRef.current !== startKey) return;
    setState({ phase: 'idle' });
    setStopped('已停止复核，未改动模型或图片。');
  }

  const activeLoading = state.phase === 'loading' && state.key === requestKey;
  const activeError = state.phase === 'error' && state.key === requestKey ? state.message : '';
  const activeReady = state.phase === 'ready' && state.key === requestKey ? state.result : undefined;
  const densityGuide = activeReady?.densityGuide;
  const densityItems = useMemo(() => densityGuide
    ? densityGuide.items.map(item => {
      const grade = gradeDensity(item.input, densityGuide.design);
      const pixels = item.pixels;
      const ratio = pixels > 0 ? item.triangles / pixels : null;
      const band = DENSITY_BANDS.find(entry => grade.reference >= entry.min && grade.reference < entry.max)
        ?? DENSITY_BANDS[DENSITY_BANDS.length - 1]!;
      return { item, grade, band, ratio };
    })
    : [], [densityGuide]);
  const safeSelectedPart = densityItems.length > 0 ? Math.min(selectedPart, densityItems.length - 1) : 0;
  const selectedDensity = densityItems[safeSelectedPart];
  const densityProfile = densityGuide?.design.profile;
  const densityDetail = densityProfile?.detail;
  const densityTarget = densityProfile && densityDetail ? densityProfile.ratios[densityDetail] : undefined;

  useEffect(() => {
    setSelectedPart(0);
  }, [densityGuide]);

  useEffect(() => {
    if (!activeReady) {
      setDownload(null);
      return;
    }
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
    const record = buildAuditRecord(activeReady, context);
    const url = URL.createObjectURL(new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' }));
    setDownload({ url, name: auditRecordFilename(activeReady, context) });
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [activeReady, context]);

  return <section className="indAudit" aria-label={'3D 资产复核（' + CONTEXT_LABELS[context] + '）'}>
    <div className="indAuditBar">
      <span className="indAuditContext">复核对象：{CONTEXT_LABELS[context]}</span>
      {activeLoading && <button type="button" className="minor indAuditButton" onClick={stop}>停止复核</button>}
      {activeLoading && <span role="status" className="indAuditStatus">正在对照原图与模型…</span>}
      {!activeLoading && !activeError && !activeReady && <button
        type="button"
        className="minor indAuditButton"
        disabled={disabled || !requestState.ok}
        onClick={() => { void run(); }}
      >复核 3D 资产</button>}
      {!requestState.ok && !activeLoading && <span className="indAuditHint">{requestState.reason}</span>}
      {stopped && !activeLoading && <span role="status" className="indAuditNotice">{stopped}</span>}
    </div>

    {activeError && <div className="indAuditErrorRow" role="alert">
      <span className="indAuditError">复核失败：{activeError}</span>
      <button type="button" className="minor indAuditButton" disabled={disabled}
        onClick={() => { void run(); }}>重试复核</button>
    </div>}

    {activeReady && <div className="indAuditResult" role="status">
      <div className="indAuditHead">
        <strong>复核结果</strong>
        <InfoHint label="复核范围与人工检查说明">
          <div className="indAuditHint" id={uid + 'auditHint'}>
            <p><strong>量测范围</strong>：仅对照本次的结构设计稿与模型这两份文件。原图主体像素 {formatCount(activeReady.subjectPixels)}，模型有效面 {formatCount(activeReady.validTriangles)}、退化面 {formatCount(activeReady.degenerateTriangles)}；面素比 = 有效面 ÷ 原图主体像素。实测外形 宽 {formatMeters(activeReady.sizeM[0])} × 高 {formatMeters(activeReady.sizeM[1])} × 深 {formatMeters(activeReady.sizeM[2])} 米；高度偏差为实测高减设计高的毫米数。</p>
            <p>三视轮廓是正面、左侧、背面三个方向正交剪影的重合百分比，只覆盖这三个方向，不含右侧、底面和遮挡内部；面素比、外形、轮廓与转子间距都不能代替人工检查，结果不等于制造合格。</p>
            <p><strong>转子间距</strong>：无转子的静态产品这里为空。每个转子按局部 Y 轴每 1° 旋转采样一次，间距对照整个静态网格的最低平面（模型静止姿态最低点，含轮胎）；轴芯件不一定应接地。静态图不推断转向，本结果也不推断转向。{activeReady.rotors.length > 0 ? '本次转子：' + activeReady.rotors.map(rotor => rotor.name + '（轴线 ' + rotor.axis.map(value => formatMeters(value)).join(', ') + '，间距 ' + formatHeightError(rotor.minGapMm) + ' 至 ' + formatHeightError(rotor.maxGapMm) + '）').join('；') + '。' : ''}</p>
            <p>已保存模型若更换过图片，复核只是在对照当前图片与当前模型这两份文件，不能说明模型来自该图。</p>
            <p><strong>人工复核与回退</strong>：请在编辑台旋转模型，逐角度对照原图检查外形、朝向、遮挡、部件与接地；如发现偏差，回到结构稿重新求解，或恢复采用前/旧模型并重新保存，保留原稿与模型后再复查。复核只在本机读取并下载记录，不会自动采用模型或替换图片。</p>
            {activeReady.warnings.length > 0 && <div>
              <strong>本次警告（{activeReady.warnings.length}）</strong>
              <ul>{activeReady.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
            </div>}
          </div>
        </InfoHint>
        {download && <a className="indAuditDownload" href={download.url} download={download.name}>下载复核记录</a>}
      </div>
      <dl className="indAuditGrid">
        <div><dt>面素比（F/P）</dt><dd>{formatRatio(activeReady.ratio)}</dd></div>
        <div><dt>有效面</dt><dd>{formatCount(activeReady.validTriangles)}</dd></div>
        <div><dt>整机长宽高</dt><dd>{formatAuditSizeMm(activeReady.sizeM)}</dd></div>
        <div><dt>实测高度</dt><dd>{formatMeters(activeReady.sizeM[1])} 米（偏差 {formatHeightError(activeReady.heightErrorMm)}）</dd></div>
        <div><dt>三视轮廓</dt><dd>正面 {formatPercent(activeReady.iou.front)} · 左侧 {formatPercent(activeReady.iou.left)} · 背面 {formatPercent(activeReady.iou.back)}</dd></div>
        <div><dt>转子</dt><dd>{activeReady.rotors.length} 个</dd></div>
        <div><dt>警告</dt><dd>{activeReady.warnings.length} 条</dd></div>
      </dl>
      {densityGuide && densityItems.length > 0 && <details className="indAuditDensity">
        <summary>部件面素比分档</summary>
        <div className="indAuditDensityBody">
          <p className="indAuditDensityMeta">
            记录版本 {densityGuide.version}
            {densityProfile
              ? ' · 组合 ' + densityProfile.styleLabel + ' · ' + densityProfile.materialLabel + ' · ' + densityProfile.formLabel
              : ' · 组合 ' + [
                labelOf(STYLE_LABELS, densityGuide.design.style),
                labelOf(SHELL_LABELS, densityGuide.design.shell),
                labelOf(FORM_LABELS, densityGuide.design.form),
              ].join(' / ')}
          </p>
          <p className="indAuditDensityMeta">
            {densityProfile
              ? '整机四档参考（非局部建议）：低 ' + formatGuideRatio(densityProfile.ratios.low)
                + ' · 一般 ' + formatGuideRatio(densityProfile.ratios.medium)
                + ' · 高 ' + formatGuideRatio(densityProfile.ratios.high)
                + ' · 超高 ' + formatGuideRatio(densityProfile.ratios.ultra)
                + (densityDetail ? '（当前档 ' + labelOf(DETAIL_LABELS, densityDetail) + ' 目标 ' + formatGuideRatio(densityTarget ?? 0) + '）' : '')
              : '该记录未含服务端选型快照，仅显示局部 F/P 建议值。'}
          </p>
          <p className="indAuditDensityMeta">
            整机四档用于全局预算，下方为按部件因子计算的局部 F/P 建议，两者分开查看。部件为生成记录，整机尺寸与面素比为 GLB 实测；仅用于人工对照，不能判定制造合格。
          </p>
          <label className="indAuditDensitySelect" htmlFor={uid + 'densityPart'}>查看部件
            <select id={uid + 'densityPart'} value={safeSelectedPart}
              onChange={event => setSelectedPart(Number(event.target.value))}>
              {densityItems.map((entry, index) => <option key={entry.item.name + index} value={index}>
                {entry.item.name}
              </option>)}
            </select>
          </label>
          {selectedDensity && <dl className="indAuditDensityGrid">
            <div><dt>部件长宽高</dt><dd>{formatDepartmentSizeMm(selectedDensity.item.input.sizeM)}</dd></div>
            <div><dt>体形与材质</dt><dd>{selectedDensity.grade.form}
              {selectedDensity.item.input.region === 'upper' || selectedDensity.item.input.region === 'base'
                ? ' · ' + (densityProfile ? densityProfile.materialLabel : labelOf(SHELL_LABELS, densityGuide.design.shell))
                : ' · 工程塑料（非外壳，不套用外壳材质）'}
              {' · ' + (densityProfile ? densityProfile.styleLabel : labelOf(STYLE_LABELS, densityGuide.design.style))}</dd></div>
            <div><dt>加面因子</dt><dd>
              体形 {formatDensityFactor(selectedDensity.grade.shapeBase)}
              {' · '}材质 {formatDensityFactor(selectedDensity.grade.materialFactor)}
              {' · '}光泽 {formatDensityFactor(selectedDensity.grade.glossFactor)}
              {' · '}颜色 {formatDensityFactor(selectedDensity.grade.colorFactor)}
              {' · '}细节 {formatDensityFactor(selectedDensity.grade.detailFactor)}
              {' · '}风格 {formatDensityFactor(selectedDensity.grade.styleFactor)}
            </dd></div>
            <div><dt>局部 F/P 建议</dt><dd>{formatDensityFactor(selectedDensity.grade.reference)}（{selectedDensity.band.label}）</dd></div>
            <div><dt>生成记录 F</dt><dd>{formatCount(selectedDensity.item.triangles)} 面（{selectedDensity.item.instances} 实例）</dd></div>
            <div><dt>原生 P</dt><dd>{formatCount(selectedDensity.item.pixels)} 像素</dd></div>
            <div><dt>局部 F/P 实际值</dt><dd>{selectedDensity.ratio === null
              ? '无正面像素'
              : formatDensityFactor(selectedDensity.ratio)}</dd></div>
            <div><dt>分区</dt><dd>{labelOf(REGION_LABELS, selectedDensity.item.input.region)} · 形状 {labelOf(SHAPE_LABELS, selectedDensity.item.input.shape)}</dd></div>
          </dl>}
        </div>
      </details>}
      <p className="indAuditNote">仅供人工复核对照，不代表制造合格，不自动采用。</p>
    </div>}
  </section>;
}
