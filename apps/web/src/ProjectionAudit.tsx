import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { LibraryAsset } from '@vmaker/shared';
import {
  assetReferenceImage,
  formatBytes,
  formatInteger,
  formatMeters,
  formatNumberSmart,
} from './masterAudit';
import {
  PROJECTION_MAX_GLB_BYTES,
  formatAspectRatio,
  formatFacesPer10kPixels,
  loadProjectionGlb,
  measureGlbProjection,
  type ProjectionMeasurement,
  type ProjectionViewId,
  type ProjectionWorkerRequest,
  type ProjectionWorkerResponse,
} from './projectionMetrics';
import { errorText } from './projectUtils';
import { ReferenceRatio } from './ReferenceRatio';
import './ProjectionAudit.css';

type ProjectionState =
  | { phase: 'idle' }
  | { phase: 'measuring'; stage: string }
  | { phase: 'ready'; result: ProjectionMeasurement; referenceAspect?: number; hasReference: boolean }
  | { phase: 'error'; message: string };

const KEY_PART_LIMIT = 8;
const INVISIBLE_NAME_LIMIT = 6;

function percentText(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return formatNumberSmart(Number((value * 100).toFixed(1))) + '%';
}

function loadImageAspect(src: string, signal: AbortSignal): Promise<number | undefined> {
  return new Promise(resolve => {
    const img = new Image();
    let settled = false;
    const finish = (value?: number) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      img.onload = null;
      img.onerror = null;
      resolve(value);
    };
    const onAbort = () => finish(undefined);
    img.onload = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      finish(w > 0 && h > 0 ? w / h : undefined);
    };
    img.onerror = () => finish(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    img.src = src;
  });
}

export function ProjectionAudit({ asset, modelSrc }: { asset: LibraryAsset; modelSrc: string }) {
  const uid = useId();
  const panelId = uid + 'projection';
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<ProjectionState>({ phase: 'idle' });
  const [viewId, setViewId] = useState<ProjectionViewId>('front');
  const [previewMode, setPreviewMode] = useState<'id' | 'depth'>('id');
  const [showAllParts, setShowAllParts] = useState(false);
  const reference = useMemo(() => assetReferenceImage(asset), [asset]);

  const cancelWork = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    workerRef.current?.terminate();
    workerRef.current = null;
  };

  useEffect(() => {
    cancelWork();
    setOpen(false);
    setState({ phase: 'idle' });
    setViewId('front');
    setPreviewMode('id');
    setShowAllParts(false);
  }, [modelSrc]);

  useEffect(() => () => { cancelWork(); }, []);

  const startMeasure = async () => {
    if (state.phase === 'measuring') return;
    cancelWork();
    const controller = new AbortController();
    abortRef.current = controller;
    const isStale = () => controller.signal.aborted || abortRef.current !== controller;
    const fail = (message: string) => {
      if (isStale()) return;
      if (abortRef.current === controller) abortRef.current = null;
      workerRef.current?.terminate();
      workerRef.current = null;
      setState({ phase: 'error', message });
    };
    try {
      setState({ phase: 'measuring', stage: '读取参考图宽高比（仅同源本地参考图）…' });
      let referenceAspect: number | undefined;
      if (reference) referenceAspect = await loadImageAspect(reference.src, controller.signal);
      if (isStale()) return;
      setState({ phase: 'measuring', stage: '读取本地同源 GLB（不加载贴图、不调用 AI、不上传）…' });
      const bytes = await loadProjectionGlb(modelSrc, controller.signal);
      if (isStale()) return;
      const options = { aspect: referenceAspect ?? 1 };
      if (typeof Worker === 'undefined') {
        setState({ phase: 'measuring', stage: '本机 CPU 光栅化中…' });
        await new Promise(resolve => setTimeout(resolve, 0));
        if (isStale()) return;
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        const result = measureGlbProjection(buffer, options);
        if (isStale()) return;
        if (abortRef.current === controller) abortRef.current = null;
        setViewId('front');
        setShowAllParts(false);
        setState({ phase: 'ready', result, referenceAspect, hasReference: !!reference });
        return;
      }
      const worker = new Worker(new URL('./projectionWorker.ts', import.meta.url), { type: 'module' });
      workerRef.current = worker;
      setState({ phase: 'measuring', stage: 'CPU Worker 深度光栅化中（三个固定视角）…' });
      worker.onmessage = (event: MessageEvent<ProjectionWorkerResponse>) => {
        if (isStale() || workerRef.current !== worker) return;
        worker.terminate();
        workerRef.current = null;
        if (abortRef.current === controller) abortRef.current = null;
        const message = event.data;
        if (message.type === 'result') {
          setViewId('front');
          setShowAllParts(false);
          setState({ phase: 'ready', result: message.result, referenceAspect, hasReference: !!reference });
        } else {
          setState({ phase: 'error', message: message.message });
        }
      };
      worker.onerror = () => {
        if (workerRef.current !== worker) return;
        worker.terminate();
        workerRef.current = null;
        fail('CPU Worker 启动或运行失败；未改动验收结论，可重试。');
      };
      const payload = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      worker.postMessage({ type: 'measure', bytes: payload, options } satisfies ProjectionWorkerRequest, [payload]);
    } catch (error) {
      if (controller.signal.aborted || abortRef.current !== controller) return;
      if ((error as { name?: string }).name === 'AbortError') return;
      fail(errorText(error));
    }
  };

  const stopMeasuring = () => {
    cancelWork();
    setState({ phase: 'idle' });
  };

  const toggleOpen = () => {
    if (open) {
      if (state.phase === 'measuring') stopMeasuring();
      setOpen(false);
      return;
    }
    setOpen(true);
  };

  const result = state.phase === 'ready' ? state.result : undefined;
  const activeView = result ? (result.views.find(view => view.id === viewId) ?? result.views[0]) : undefined;

  useEffect(() => {
    if (state.phase !== 'ready') return;
    const view = state.result.views.find(item => item.id === viewId) ?? state.result.views[0];
    const canvas = canvasRef.current;
    if (!view || !canvas) return;
    canvas.width = view.width;
    canvas.height = view.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const source = previewMode === 'depth' ? view.preview.depthRgba : view.preview.idRgba;
    const pixels = new Uint8ClampedArray(source.length);
    pixels.set(source);
    ctx.putImageData(new ImageData(pixels, view.width, view.height), 0, 0);
  }, [state, viewId, previewMode]);

  if (!asset || !modelSrc) return null;

  const sortedVisibleParts = activeView
    ? [...activeView.parts]
      .filter(part => part.visible)
      .sort((a, b) => b.visibleFaces - a.visibleFaces || b.visiblePixels - a.visiblePixels || a.name.localeCompare(b.name))
    : [];
  const invisibleParts = activeView ? activeView.parts.filter(part => !part.visible) : [];
  const shownParts = showAllParts ? sortedVisibleParts : sortedVisibleParts.slice(0, KEY_PART_LIMIT);
  const invisibleNames = showAllParts
    ? invisibleParts.map(part => part.name)
    : invisibleParts.slice(0, INVISIBLE_NAME_LIMIT).map(part => part.name);
  const sizeNote = state.phase === 'ready'
    ? state.referenceAspect !== undefined
      ? '按参考图宽高比 ' + formatAspectRatio(state.referenceAspect) + ' 取整'
      : state.hasReference
        ? '参考图宽高比未能读取，按 1:1'
        : '未绑定参考图，按 1:1'
    : '';

  return <section className="projectionAudit">
    <button type="button" className="projectionToggle" aria-expanded={open} aria-controls={panelId}
      title="本地只读诊断：点击后才读取同源 GLB 与参考图，手动配对原图区域与模型部件计算参考图面素比（有效面 F ÷ 原图像素 P）；下方附带屏幕投影密度。不调用 AI、不上传、不自动计费"
      onClick={toggleOpen}>
      参考图面素比{open ? '（收起）' : ''}
    </button>
    {open && <div id={panelId} className="projectionPanel" role="region" aria-label="参考图面素比本地诊断">
      {state.phase === 'idle' && <div className="projectionIntro">
        <p>参考图面素比 = 配对模型部件去重有效三角面 F（含背面）÷ 参考图所选区域原生像素 P；另附每面原图像素 P ÷ F 与每万原图像素有效面换算。手动配对，不是相似度评分。</p>
        <p className="projectionNote">点击后才读取本地同源 GLB 与参考图（按原始像素解码，上限 16 MP）；同时提供屏幕投影密度诊断。不调用 AI、不上传、不自动计费，不改变母版验收结论。</p>
        <button type="button" className="projectionPrimary" onClick={startMeasure}>开始参考图面素比</button>
      </div>}
      {state.phase === 'measuring' && <div className="projectionLoading" role="status" aria-live="polite">
        <progress aria-label="正在本机测量参考图面素比" />
        <p>{state.stage}</p>
        <p className="projectionNote">读取上限 {formatBytes(PROJECTION_MAX_GLB_BYTES)}；仅在 CPU Worker 内计算，不阻塞界面；可随时取消。</p>
        <button type="button" className="projectionSecondary" onClick={stopMeasuring}>取消测量</button>
      </div>}
      {state.phase === 'error' && <div className="projectionError" role="alert">
        <p>测量失败：{state.message}</p>
        <p className="projectionNote">未降分辨率、未截断模型；未改动母版验收结论。</p>
        <div className="projectionActions">
          <button type="button" className="projectionPrimary" onClick={startMeasure}>重试参考图面素比</button>
        </div>
      </div>}
      {state.phase === 'ready' && result && activeView && <>
        <ReferenceRatio reference={reference} view={activeView} views={result.views}
          onSelectView={id => { setViewId(id); setShowAllParts(false); }} />

        <div className="projectionBlock">
          <h5>屏幕投影密度</h5>
          <p className="projectionNote">每万像素可见面数 = 深度光栅化后可见面 ÷ 覆盖像素 × 10000；与参考图面素比（F ÷ P）分别测量，不是模型面数。</p>
        </div>

        <div className={'projectionMetric' + (activeView.visible ? '' : ' isInvisible')}>
          <div className="projectionMetricHead">
            <span>屏幕投影密度 · {activeView.label} · 每万像素可见面数</span>
            <strong>{activeView.visible ? formatFacesPer10kPixels(activeView.facesPer10kPixels) + ' 面/万像素' : '该视角不可见'}</strong>
          </div>
          {activeView.visible
            ? <p>可见面 {formatInteger(activeView.visibleFaces)} 个 ÷ 覆盖像素 {formatInteger(activeView.coveredPixels)} × 10000 = {formatFacesPer10kPixels(activeView.facesPer10kPixels)} 面/万像素</p>
            : <p>可见面 0、有效像素 0：该视角不可见，不计算屏幕投影密度（不按 0 或满分处理）。</p>}
          <p className="projectionNote">
            {activeView.description} · 测量尺寸 {activeView.width} × {activeView.height} px · 像素覆盖 {percentText(activeView.coverage)}
            {' '}· 本视角零投影面积三角面 {formatInteger(activeView.zeroAreaInView)} 个（未计入可见面）
          </p>
        </div>

        <div className="projectionPreviewTools">
          <span className="projectionNote">预览模式</span>
          <div className="projectionSegmented" role="group" aria-label="预览模式">
            <button type="button" aria-pressed={previewMode === 'id'} className={previewMode === 'id' ? 'isActive' : ''}
              onClick={() => setPreviewMode('id')}>彩色部件 ID</button>
            <button type="button" aria-pressed={previewMode === 'depth'} className={previewMode === 'depth' ? 'isActive' : ''}
              onClick={() => setPreviewMode('depth')}>几何深度</button>
          </div>
        </div>
        <div className="projectionPreviewGrid">
          <figure>
            <canvas ref={canvasRef} width={activeView.width} height={activeView.height}
              aria-label={activeView.label + (previewMode === 'depth' ? '几何深度图' : '彩色部件 ID 图')} />
            <figcaption>{previewMode === 'depth' ? '几何深度（近亮远暗；空白透明为无覆盖）' : '彩色部件 ID（按部件着色、同部件按面微调明暗；空白为无覆盖）'}</figcaption>
          </figure>
        </div>

        <dl className="projectionFacts">
          <div><dt>测量尺寸</dt><dd>{result.width} × {result.height} px（最长边 {result.maxDimension} px；{sizeNote}）</dd></div>
          <div><dt>当前视角</dt><dd>{activeView.label} · {activeView.description}</dd></div>
          <div><dt>模型包围盒</dt><dd>{result.bounds ? formatMeters(result.bounds.size) + '（glTF 单位，约定为米；未验证实物尺寸）' : '无可测顶点'}</dd></div>
          <div><dt>网格</dt><dd>{formatInteger(result.summary.parts)} 个部件 · 有效三角面 {formatInteger(result.summary.validTriangles)} · 原始 {formatInteger(result.summary.rawTriangles)} · 位置记录 {formatInteger(result.summary.vertices)} · {formatBytes(result.summary.bytes)}</dd></div>
        </dl>

        <div className="projectionBlock">
          <h5>关键部件（按可见面数排序）</h5>
          <p className="projectionNote">部件屏幕投影密度 = 该部件可见面 ÷ 该部件自身可见像素 × 10000；另列该部件像素占本视角覆盖像素的比例。</p>
          {sortedVisibleParts.length > 0
            ? <>
              <ul className="projectionParts">
                {shownParts.map(part => <li key={part.index}>
                  <div className="projectionPartHead">
                    <strong>{part.name}</strong>
                    <span className="projectionPartRatio">{formatFacesPer10kPixels(part.facesPer10kPixels)} 面/万像素</span>
                  </div>
                  <span>可见面 {formatInteger(part.visibleFaces)} ÷ 可见像素 {formatInteger(part.visiblePixels)} × 10000 · 占本视角像素 {percentText(part.pixelShare)}</span>
                </li>)}
              </ul>
              {sortedVisibleParts.length > KEY_PART_LIMIT && <button type="button" className="projectionSecondary"
                onClick={() => setShowAllParts(value => !value)}>
                {showAllParts ? '收起可见部件列表' : '显示全部 ' + sortedVisibleParts.length + ' 个可见部件'}
              </button>}
            </>
            : <p className="projectionInvisible">该视角不可见：全部 {activeView.parts.length} 个部件可见面 0、有效像素 0，不计算屏幕投影密度。</p>}
          {sortedVisibleParts.length > 0 && invisibleParts.length > 0 && <p className="projectionInvisible">
            该视角不可见（可见面 0、有效像素 0）：{invisibleNames.join('、')}
            {!showAllParts && invisibleParts.length > INVISIBLE_NAME_LIMIT ? ' 等 ' + invisibleParts.length + ' 个部件' : ''}
          </p>}
          {sortedVisibleParts.length > 0 && invisibleParts.length > INVISIBLE_NAME_LIMIT && <button type="button" className="projectionSecondary"
            onClick={() => setShowAllParts(value => !value)}>
            {showAllParts ? '收起不可见部件名单' : '显示全部 ' + invisibleParts.length + ' 个不可见部件'}
          </button>}
        </div>

        {result.summary.notes.length > 0 && <div className="projectionBlock">
          <h5>解析说明</h5>
          <ul className="projectionLimits">
            {result.summary.notes.map((line, index) => <li key={index}>{line}</li>)}
          </ul>
        </div>}

        <div className="projectionBlock">
          <h5>限制与说明</h5>
          <ul className="projectionLimits">
            {result.limits.map((line, index) => <li key={index}>{line}</li>)}
          </ul>
        </div>

        <div className="projectionActions">
          <button type="button" className="projectionSecondary" onClick={startMeasure}>重新测量参考图面素比与屏幕投影密度</button>
        </div>
      </>}
    </div>}
  </section>;
}
