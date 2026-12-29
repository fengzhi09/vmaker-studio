import { useEffect, useId, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { formatInteger, formatNumberSmart } from './masterAudit';
import {
  formatFacesPer10kPixels,
  type ProjectionPartResult,
  type ProjectionViewId,
  type ProjectionViewResult,
} from './projectionMetrics';
import {
  formatFacesPerPixel,
  polygonReferenceRegion,
  REFERENCE_POLYGON_MAX_POINTS,
  REFERENCE_REGION_MAX_PIXELS,
  referenceRatio,
  selectReferenceRegion,
} from './referenceRatio';
import './ReferenceRatio.css';

const MAX_REFERENCE_MP = REFERENCE_REGION_MAX_PIXELS / (1024 * 1024);
const DISPLAY_MAX_DIMENSION = 1024;
const UNDO_LIMIT = 16;

type Point = { x: number; y: number };
type RegionOp =
  | { kind: 'color'; x: number; y: number; tolerance: number }
  | { kind: 'polygon'; points: Point[] };
type Selection = { mask: Uint8Array; pixels: number; op: RegionOp };
type DecodedReference = {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  source: CanvasImageSource;
  release: () => void;
};
type ImageState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ready'; image: DecodedReference }
  | { phase: 'error'; message: string };

function formatRatio(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const digits = Math.abs(value) >= 100 ? 1 : 2;
  const rounded = Number(value.toFixed(digits));
  return formatNumberSmart(Object.is(rounded, -0) ? 0 : rounded);
}

function loadImageElement(url: string, signal: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      img.onload = null;
      img.onerror = null;
      if (error) reject(error);
      else resolve(img);
    };
    const onAbort = () => finish(new DOMException('aborted', 'AbortError'));
    img.onload = () => finish();
    img.onerror = () => finish(new Error('参考图无法解码，可能不是有效图片。'));
    signal.addEventListener('abort', onAbort, { once: true });
    img.src = url;
  });
}

function readEncodedDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const be16 = (i: number) => (bytes[i]! << 8) | bytes[i + 1]!;
  const be32 = (i: number) => ((bytes[i]! << 24) | (bytes[i + 1]! << 16) | (bytes[i + 2]! << 8) | bytes[i + 3]!) >>> 0;
  const le16 = (i: number) => bytes[i]! | (bytes[i + 1]! << 8);
  const le24 = (i: number) => bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16);
  const ascii = (i: number, text: string) => {
    for (let k = 0; k < text.length; k++) if (bytes[i + k] !== text.charCodeAt(k)) return false;
    return true;
  };
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const width = be32(16);
    const height = be32(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 3 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue; }
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 1 >= bytes.length) break;
      const length = be16(offset);
      if (length < 2) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (offset + 6 >= bytes.length) break;
        const height = be16(offset + 3);
        const width = be16(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += length;
    }
    return null;
  }
  if (bytes.length >= 30 && ascii(0, 'RIFF') && ascii(8, 'WEBP')) {
    const kind = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (kind === 'VP8X') return { width: 1 + le24(24), height: 1 + le24(27) };
    if (kind === 'VP8 ') {
      const width = le16(26) & 0x3fff;
      const height = le16(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (kind === 'VP8L') {
      const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

function tooLargeReferenceError(width: number, height: number): Error {
  return new Error(
    '参考图 ' + width + ' × ' + height + '（' + formatInteger(width * height) + ' 像素）超过 ' + MAX_REFERENCE_MP + ' MP（'
    + formatInteger(REFERENCE_REGION_MAX_PIXELS) + ' 像素）原始像素解码上限，未解码。',
  );
}

function sameOriginUrl(response: Response, base: string | undefined): boolean {
  if (!base || !response.url) return true;
  try {
    return new URL(response.url, base).origin === base;
  } catch {
    return false;
  }
}

async function decodeReference(src: string, signal: AbortSignal): Promise<DecodedReference> {
  const base = typeof location !== 'undefined' ? location.origin : undefined;
  const response = await fetch(src, { method: 'GET', credentials: 'same-origin', cache: 'force-cache', signal });
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* 忽略取消流错误 */ }
    throw new Error('读取参考图失败（HTTP ' + response.status + '）。');
  }
  if (!sameOriginUrl(response, base)) throw new Error('参考图地址不是本地同源，已拒绝读取。');
  const blob = await response.blob();
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  const header = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  const declared = readEncodedDimensions(header);
  if (declared && declared.width * declared.height > REFERENCE_REGION_MAX_PIXELS) {
    throw tooLargeReferenceError(declared.width, declared.height);
  }
  let source: CanvasImageSource;
  let width = 0;
  let height = 0;
  let release: () => void = () => {};
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(blob);
    } catch {
      throw new Error('参考图无法解码，可能不是有效图片。');
    }
    width = bitmap.width;
    height = bitmap.height;
    source = bitmap;
    release = () => bitmap.close();
  } else {
    const url = URL.createObjectURL(blob);
    let img: HTMLImageElement;
    try {
      img = await loadImageElement(url, signal);
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    }
    width = img.naturalWidth;
    height = img.naturalHeight;
    source = img;
    release = () => URL.revokeObjectURL(url);
  }
  try {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
    if (!(width > 0 && height > 0)) throw new Error('参考图尺寸无效。');
    const total = width * height;
    if (total > REFERENCE_REGION_MAX_PIXELS) throw tooLargeReferenceError(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('无法创建参考图画布读取原始像素。');
    ctx.drawImage(source, 0, 0, width, height);
    const rgba = ctx.getImageData(0, 0, width, height).data;
    canvas.width = 0;
    canvas.height = 0;
    return { width, height, rgba, source, release };
  } catch (error) {
    release();
    throw error;
  }
}

function previewPartIds(view: ProjectionViewResult): Uint32Array | undefined {
  const raw = (view.preview as { partIds?: unknown }).partIds;
  const total = view.width * view.height;
  if (raw instanceof Uint32Array && raw.length === total) return raw;
  return undefined;
}

function partLabel(part: ProjectionPartResult, duplicateNames: Set<string>): string {
  return duplicateNames.has(part.name) ? part.name + ' #' + (part.index + 1) : part.name;
}

export function ReferenceRatio({
  reference,
  view,
  views,
  onSelectView,
}: {
  reference?: { src: string; label: string };
  view: ProjectionViewResult;
  views?: readonly ProjectionViewResult[];
  onSelectView?: (id: ProjectionViewId) => void;
}) {
  const uid = useId();
  const imageCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const modelCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const historyRef = useRef<RegionOp[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [imageState, setImageState] = useState<ImageState>({ phase: 'idle' });
  const [selection, setSelection] = useState<Selection | null>(null);
  const [historyCount, setHistoryCount] = useState(0);
  const [polygonPoints, setPolygonPoints] = useState<Point[]>([]);
  const [mode, setMode] = useState<'click' | 'polygon'>('click');
  const [tolerance, setTolerance] = useState(24);
  const [notice, setNotice] = useState('');
  const [selectedParts, setSelectedParts] = useState<number[]>([]);

  const partIds = useMemo(() => previewPartIds(view), [view]);
  const selectedSet = useMemo(() => new Set(selectedParts), [selectedParts]);
  const selectedPartResults = useMemo(
    () => view.parts.filter(part => selectedSet.has(part.index)),
    [view, selectedSet],
  );
  const ratio = useMemo(
    () => (selection && selectedPartResults.length > 0
      ? referenceRatio(selection.pixels, selectedPartResults)
      : null),
    [selection, selectedPartResults],
  );
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const part of view.parts) counts.set(part.name, (counts.get(part.name) ?? 0) + 1);
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name));
  }, [view]);

  useEffect(() => {
    historyRef.current = [];
    setSelection(null);
    setHistoryCount(0);
    setPolygonPoints([]);
    setMode('click');
    setNotice('');
    setSelectedParts([]);
  }, [reference?.src]);

  useEffect(() => {
    if (!reference) {
      setImageState({ phase: 'idle' });
      return;
    }
    const controller = new AbortController();
    let disposed = false;
    setImageState({ phase: 'loading' });
    decodeReference(reference.src, controller.signal).then(image => {
      if (disposed || controller.signal.aborted) {
        image.release();
        return;
      }
      setImageState({ phase: 'ready', image });
    }).catch(error => {
      if (disposed || controller.signal.aborted) return;
      setImageState({
        phase: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [reference?.src, attempt]);

  useEffect(() => {
    if (imageState.phase !== 'ready') return;
    const canvas = imageCanvasRef.current;
    if (!canvas) return;
    const { image } = imageState;
    const { width, height } = image;
    const scale = Math.min(1, DISPLAY_MAX_DIMENSION / Math.max(width, height));
    const cw = Math.max(1, Math.round(width * scale));
    const ch = Math.max(1, Math.round(height * scale));
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(image.source, 0, 0, width, height, 0, 0, cw, ch);
    const mask = selection?.mask;
    if (mask) {
      const frame = ctx.getImageData(0, 0, cw, ch);
      const data = frame.data;
      const resampled = width !== cw || height !== ch;
      for (let dy = 0; dy < ch; dy++) {
        const oy = resampled ? Math.min(height - 1, Math.floor(((dy + 0.5) * height) / ch)) : dy;
        const maskRow = oy * width;
        for (let dx = 0; dx < cw; dx++) {
          const ox = resampled ? Math.min(width - 1, Math.floor(((dx + 0.5) * width) / cw)) : dx;
          if (!mask[maskRow + ox]) continue;
          const o = (dy * cw + dx) * 4;
          data[o] = Math.round(data[o]! * 0.42 + 116 * 0.58);
          data[o + 1] = Math.round(data[o + 1]! * 0.42 + 232 * 0.58);
          data[o + 2] = Math.round(data[o + 2]! * 0.42 + 197 * 0.58);
          data[o + 3] = 255;
        }
      }
      ctx.putImageData(frame, 0, 0);
    }
    if (polygonPoints.length > 0) {
      ctx.save();
      ctx.strokeStyle = '#74e8c5';
      ctx.fillStyle = '#74e8c5';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      polygonPoints.forEach((point, index) => {
        const x = (point.x / width) * cw;
        const y = (point.y / height) * ch;
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      if (polygonPoints.length >= 3) ctx.closePath();
      ctx.stroke();
      for (const point of polygonPoints) {
        const x = (point.x / width) * cw;
        const y = (point.y / height) * ch;
        ctx.beginPath();
        ctx.arc(x, y, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }, [imageState, selection, polygonPoints]);

  useEffect(() => {
    const canvas = modelCanvasRef.current;
    if (!canvas) return;
    const { width, height } = view;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const pixels = new Uint8ClampedArray(view.preview.idRgba.length);
    pixels.set(view.preview.idRgba);
    if (partIds && selectedSet.size > 0) {
      const total = width * height;
      for (let i = 0; i < total; i++) {
        const id = partIds[i]!;
        if (!id || !selectedSet.has(id - 1)) continue;
        const o = i * 4;
        pixels[o] = Math.round(pixels[o]! * 0.35 + 116 * 0.65);
        pixels[o + 1] = Math.round(pixels[o + 1]! * 0.35 + 232 * 0.65);
        pixels[o + 2] = Math.round(pixels[o + 2]! * 0.35 + 197 * 0.65);
        pixels[o + 3] = 255;
      }
    }
    ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
  }, [view, partIds, selectedSet]);

  // 位图/对象 URL 随已解码状态释放：先于新状态绘制，避免旧画布引用已关闭位图。
  useEffect(() => {
    if (imageState.phase !== 'ready') return;
    const image = imageState.image;
    return () => { image.release(); };
  }, [imageState]);

  const computeRegion = (
    op: RegionOp,
    image: DecodedReference,
  ): { ok: true; region: { mask: Uint8Array; pixels: number } } | { ok: false; message: string } => {
    try {
      const region = op.kind === 'color'
        ? selectReferenceRegion(image.rgba, image.width, image.height, op.x, op.y, op.tolerance)
        : polygonReferenceRegion(image.width, image.height, op.points, image.rgba);
      return { ok: true, region };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  };

  const applyOp = (op: RegionOp, image: DecodedReference): boolean => {
    const outcome = computeRegion(op, image);
    if (!outcome.ok) {
      setSelection(null);
      setNotice(outcome.message);
      return false;
    }
    const region = outcome.region;
    if (region.pixels <= 0) {
      setSelection(null);
      setNotice(op.kind === 'color' ? '点击处透明或未形成可测区域，未计分。' : '多边形圈选未包含可测像素（透明像素不计），未计分。');
      return false;
    }
    const next = [...historyRef.current, op].slice(-UNDO_LIMIT);
    historyRef.current = next;
    setHistoryCount(next.length);
    setSelection({ mask: region.mask, pixels: region.pixels, op });
    setNotice('');
    return true;
  };

  const changeTolerance = (value: number) => {
    const nextTolerance = Math.max(0, Math.min(255, Math.round(value)));
    setTolerance(nextTolerance);
    if (imageState.phase !== 'ready' || !selection || selection.op.kind !== 'color') return;
    const op: RegionOp = { ...selection.op, tolerance: nextTolerance };
    const outcome = computeRegion(op, imageState.image);
    if (!outcome.ok) {
      setNotice(outcome.message);
      return;
    }
    const region = outcome.region;
    if (region.pixels <= 0) return;
    const history = historyRef.current;
    if (history.length > 0) {
      historyRef.current = [...history.slice(0, -1), op];
    }
    setSelection({ mask: region.mask, pixels: region.pixels, op });
    setNotice('');
  };

  const onImageClick = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    if (imageState.phase !== 'ready') return;
    const { image } = imageState;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const fx = ((event.clientX - rect.left) / rect.width) * image.width;
    const fy = ((event.clientY - rect.top) / rect.height) * image.height;
    if (!(fx >= 0 && fy >= 0 && fx < image.width && fy < image.height)) return;
    if (mode === 'polygon') {
      if (polygonPoints.length >= REFERENCE_POLYGON_MAX_POINTS) {
        setNotice('多边形顶点已达上限 ' + REFERENCE_POLYGON_MAX_POINTS + ' 个，请完成圈选或清空后重选。');
        return;
      }
      setPolygonPoints(points => [...points, { x: fx, y: fy }]);
      setNotice('');
      return;
    }
    applyOp({ kind: 'color', x: Math.floor(fx), y: Math.floor(fy), tolerance }, image);
  };

  const completePolygon = () => {
    if (imageState.phase !== 'ready' || polygonPoints.length < 3) return;
    const ok = applyOp({ kind: 'polygon', points: polygonPoints.map(point => ({ ...point })) }, imageState.image);
    setPolygonPoints([]);
    if (ok) setMode('click');
  };

  const undo = () => {
    if (polygonPoints.length > 0) {
      setPolygonPoints(points => points.slice(0, -1));
      return;
    }
    if (imageState.phase !== 'ready' || historyRef.current.length === 0) return;
    const history = historyRef.current.slice(0, -1);
    historyRef.current = history;
    setHistoryCount(history.length);
    const previous = history[history.length - 1];
    if (!previous) {
      setSelection(null);
      setNotice('');
      return;
    }
    const outcome = computeRegion(previous, imageState.image);
    if (!outcome.ok) {
      setSelection(null);
      setNotice(outcome.message);
      return;
    }
    const region = outcome.region;
    setSelection(region.pixels > 0 ? { mask: region.mask, pixels: region.pixels, op: previous } : null);
    setNotice('');
  };

  const clearSelection = () => {
    historyRef.current = [];
    setSelection(null);
    setHistoryCount(0);
    setPolygonPoints([]);
    setNotice('');
  };

  const onModelClick = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    if (!partIds) {
      setNotice('模型部件映射暂不可用，请用下方选择器指定部件。');
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.floor(((event.clientX - rect.left) / rect.width) * view.width);
    const y = Math.floor(((event.clientY - rect.top) / rect.height) * view.height);
    if (x < 0 || y < 0 || x >= view.width || y >= view.height) return;
    const id = partIds[y * view.width + x]!;
    if (!id) {
      setNotice('点击到模型背景，未选中部件。');
      return;
    }
    const partIndex = id - 1;
    if (!view.parts.some(part => part.index === partIndex)) return;
    setNotice('');
    togglePart(partIndex);
  };

  const togglePart = (partIndex: number) => {
    setSelectedParts(prev => (
      prev.includes(partIndex) ? prev.filter(index => index !== partIndex) : [...prev, partIndex]
    ));
  };

  const addPart = (raw: string) => {
    const index = Number(raw);
    if (!Number.isInteger(index) || !view.parts.some(part => part.index === index)) return;
    setNotice('');
    setSelectedParts(prev => (prev.includes(index) ? prev : [...prev, index]));
  };

  const removePart = (partIndex: number) => {
    setSelectedParts(prev => prev.filter(index => index !== partIndex));
  };

  const selectedPixels = selection?.pixels ?? 0;
  const canUndo = polygonPoints.length > 0 || historyCount > 0;
  const canClear = !!selection || polygonPoints.length > 0;
  const statusText = imageState.phase === 'ready'
    ? selection
      ? '已选 ' + formatInteger(selectedPixels) + ' 原生像素（原始 ' + imageState.image.width + ' × ' + imageState.image.height + ' px，未缩放）'
      : mode === 'polygon'
        ? '依次点击多边形顶点（' + polygonPoints.length + ' 点），至少 3 点后完成圈选（透明像素不计）。'
        : '点击原图选择颜色连通区；拖动容差重算当前区域。'
    : '';

  return <section className="refRatio" aria-label="参考图面素比">
    <div className="refRatioHead">
      <h5>参考图面素比</h5>
      <span className="refRatioNote">面素比 = 所选部件有效三角面 F ÷ 原图原生像素 P（手动配对，不是相似度评分）</span>
    </div>
    {views && views.length > 0 && <div className="projectionViews" role="tablist" aria-label="模型视角（切换原图对应的模型部件视图）">
      {views.map(item => <button key={item.id} type="button" role="tab"
        aria-selected={item.id === view.id}
        className={'projectionViewTab' + (item.id === view.id ? ' isActive' : '') + (item.visible ? '' : ' isInvisible')}
        onClick={() => onSelectView?.(item.id)}>
        <strong>{item.label}</strong>
        <span className="projectionViewRatio">{item.visible ? formatFacesPer10kPixels(item.facesPer10kPixels) + ' 面/万像素' : '该视角不可见'}</span>
        <span>可见面 {formatInteger(item.visibleFaces)} · 像素 {formatInteger(item.coveredPixels)}</span>
      </button>)}
    </div>}
    {!reference && <p className="refRatioEmpty">未绑定参考图：无法计算参考图面素比（不按 0 或满分处理）。</p>}
    {reference && <>
      <div className="refRatioStageGrid">
        <div className="refRatioPanel">
          <div className="refRatioPanelHead">
            <strong>{reference.label}</strong>
            <span>{imageState.phase === 'ready'
              ? '原始 ' + imageState.image.width + ' × ' + imageState.image.height + ' px'
              : '原始像素上限 ' + MAX_REFERENCE_MP + ' MP'}</span>
          </div>
          {imageState.phase === 'loading' && <p className="refRatioStatus" role="status">读取参考图原始像素（上限 {MAX_REFERENCE_MP} MP，仅本地同源）…</p>}
          {imageState.phase === 'error' && <div className="refRatioError" role="alert">
            <p>{imageState.message}</p>
            <button type="button" className="projectionSecondary" onClick={() => setAttempt(value => value + 1)}>重试读取参考图</button>
          </div>}
          {imageState.phase === 'ready' && <div className="refRatioCanvasBox">
            <canvas ref={imageCanvasRef} className="refRatioCanvas refRatioImageCanvas"
              onClick={onImageClick}
              aria-label={reference.label + '：点击选颜色连通区，或用多边形圈选（不计透明像素，坐标为原始像素）'} />
          </div>}
        </div>
        <div className="refRatioPanel">
          <div className="refRatioPanelHead">
            <strong>{view.label} 模型部件</strong>
            <span>{selectedPartResults.length > 0
              ? '已配对 ' + selectedPartResults.length + ' 个部件'
              : '未配对模型部件'}</span>
          </div>
          <div className="refRatioCanvasBox">
            <canvas ref={modelCanvasRef} className="refRatioCanvas refRatioModelCanvas"
              onClick={onModelClick}
              aria-label={view.label + ' 模型部件预览：点击选择或取消对应部件'} />
          </div>
        </div>
      </div>

      <div className="refRatioTools" role="group" aria-label="参考图选取">
        <div className="projectionSegmented" role="group" aria-label="参考图选取方式">
          <button type="button" aria-pressed={mode === 'click'} className={mode === 'click' ? 'isActive' : ''}
            onClick={() => { setMode('click'); setPolygonPoints([]); setNotice(''); }}>颜色连通</button>
          <button type="button" aria-pressed={mode === 'polygon'} className={mode === 'polygon' ? 'isActive' : ''}
            onClick={() => { setMode('polygon'); setPolygonPoints([]); setNotice(''); }}>多边形</button>
        </div>
        <label className="refRatioTolerance" htmlFor={uid + 'tol'}>容差
          <input id={uid + 'tol'} type="range" min={0} max={255} step={1} value={tolerance}
            aria-label="颜色容差 0 到 255" onChange={event => changeTolerance(Number(event.target.value))} />
          <span>{tolerance}</span>
        </label>
        {mode === 'polygon' && <button type="button" className="projectionSecondary"
          disabled={polygonPoints.length < 3} onClick={completePolygon}>
          完成圈选{polygonPoints.length > 0 ? '（' + polygonPoints.length + ' 点）' : ''}
        </button>}
        <button type="button" className="projectionSecondary" disabled={!canUndo} onClick={undo}>撤回</button>
        <button type="button" className="projectionSecondary" disabled={!canClear} onClick={clearSelection}>清空</button>
      </div>

      {statusText && <p className="refRatioStatus" role="status" aria-live="polite">{statusText}</p>}
      {notice && <p className="refRatioNotice" role="status" aria-live="polite">{notice}</p>}

      <div className="refRatioTools" role="group" aria-label="模型部件配对">
        <label className="refRatioSelectLabel" htmlFor={uid + 'part'}><span className="refRatioToolLabel">部件</span>
          <select id={uid + 'part'} className="refRatioSelect" value=""
            aria-label="选择、纠正或添加对应模型部件（可多选）"
            disabled={view.parts.length === 0}
            onChange={event => addPart(event.target.value)}>
            <option value="">添加 / 纠正部件…</option>
            {view.parts.map(part => <option key={part.index} value={String(part.index)}>
              {partLabel(part, duplicateNames)} · {formatInteger(part.validTriangles)} 面
            </option>)}
          </select>
        </label>
        <button type="button" className="projectionSecondary" disabled={selectedParts.length === 0}
          onClick={() => setSelectedParts([])}>清空配对</button>
      </div>
      {selectedPartResults.length > 0
        ? <ul className="refRatioPartList" aria-label="已配对模型部件">
          {selectedPartResults.map(part => <li key={part.index}>
            <span title={partLabel(part, duplicateNames) + ' · ' + formatInteger(part.validTriangles) + ' 有效三角面'}>{partLabel(part, duplicateNames)} · {formatInteger(part.validTriangles)} 有效三角面</span>
            <button type="button" onClick={() => removePart(part.index)}
              aria-label={'移除模型部件 ' + part.name}>移除</button>
          </li>)}
        </ul>
        : <p className="refRatioStatus">未配对模型部件：点击模型画布，或用「部件」选择器指定（支持多个分件）。</p>}

      <div className={'refRatioMetric' + (ratio && ratio.facesPerPixel !== null ? '' : ' isIdle')}>
        {!selection && <p className="refRatioPrompt">未选择参考图区域：点击原图颜色连通区，或用多边形圈选。</p>}
        {selection && selectedPartResults.length === 0 && <p className="refRatioPrompt">未配对模型部件：点击模型画布，或用「部件」选择器指定。</p>}
        {selection && selectedPartResults.length > 0 && ratio && (
          ratio.facesPerPixel !== null
            ? <>
              <div className="refRatioMain">
                <span>参考图面素比（F ÷ P）</span>
                <strong>{formatFacesPerPixel(ratio.facesPerPixel)} 有效面 / 原生像素</strong>
              </div>
              <div className="refRatioSub">
                <span>每面原图像素（P ÷ F）</span>
                <strong>{formatRatio(ratio.pixelsPerFace)} 原生像素 / 面</strong>
              </div>
              <div className="refRatioSub">
                <span>每万原图像素有效面</span>
                <strong>{formatRatio(ratio.facesPer10k)} 有效面 / 万原生像素</strong>
              </div>
              <p className="refRatioFormula">
                F {formatInteger(ratio.faces)} 有效三角面 ÷ P {formatInteger(selection.pixels)} 原生像素 = {formatFacesPerPixel(ratio.facesPerPixel)} 有效面/像素
              </p>
              <p className="refRatioStatus">
                参考图原始 {imageState.phase === 'ready' ? imageState.image.width + ' × ' + imageState.image.height + ' px' : '—'}；
                F 为所选部件去重有效三角面（含部件背面，不是模型渲染像素）；P 为原图所选区域的原生像素。
              </p>
            </>
            : <p className="refRatioPrompt">所选部件有效三角面为 0，无法计算（不按 0 或满分处理）。</p>
        )}
      </div>
      <p className="refRatioNote">面素比 = 有效面数 F ÷ 原图有效像素 P，数值越大代表同一像素上分配的有效面越多；本比值不修改母版验收结论。</p>
    </>}
  </section>;
}
