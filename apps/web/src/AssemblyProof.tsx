import { useEffect, useRef, useState } from 'react';
import type { ModelPart, ModelSpec, Vec3 } from '@vmaker/shared';
import { errorText } from './projectUtils';

/** 核对板固定版式：横版白底 6 列 × 5 行，共 30 格。 */
export const PROOF_COLS = 6;
export const PROOF_ROWS = 5;
export const PROOF_WIDTH = 3600;
export const PROOF_HEIGHT = 2250;
export const PROOF_CELL_W = 600;
export const PROOF_CELL_H = 450;
export const PROOF_MODEL_CELL_COUNT = 18;

const MODEL_RENDER_SIZE = 820;
const LABEL_HEIGHT = 42;
const CELL_PAD = 12;
const LABEL_FONT = '"Noto Sans SC","Source Han Sans SC","PingFang SC","Microsoft YaHei",sans-serif';

export type ModelNodeInfo = { node: number; name: string; mesh: boolean; parent?: number };
export type SkinTint = { key: 'red' | 'green' | 'blue'; label: string; color: string };

/** 换肤只改外壳颜色，不改变几何与部件结构；三原色各配右上、左下两视角。 */
export const SKIN_TINTS: readonly SkinTint[] = [
  { key: 'red', label: '红', color: '#e03131' },
  { key: 'green', label: '绿', color: '#2f9e44' },
  { key: 'blue', label: '蓝', color: '#1c7ed6' },
];

const OBLIQUE_PITCH = 35;

const DEG = Math.PI / 180;
const round4 = (value: number) => Math.round(value * 1e4) / 1e4;

/**
 * previewModel 按 YXZ 欧拉施加旋转；把 XYZ（x=俯角, y=偏航, z=0）等价转换到 YXZ。
 * 目标旋转矩阵 R = Rx(x)·Ry(y) 分解为 Ry(ry)·Rx(rx)·Rz(rz)：
 * sin(rx)=sin(x)cos(y)，tan(ry)=sin(y)/(cos(x)cos(y))，tan(rz)=sin(x)sin(y)/cos(x)。
 */
export function xyzToYxz(xDeg: number, yDeg: number): Vec3 {
  const a = xDeg * DEG;
  const b = yDeg * DEG;
  const sinA = Math.sin(a);
  const cosA = Math.cos(a);
  const sinB = Math.sin(b);
  const cosB = Math.cos(b);
  const rx = Math.asin(Math.max(-1, Math.min(1, sinA * cosB)));
  const ry = Math.atan2(sinB, cosA * cosB);
  const rz = Math.atan2(sinA * sinB, cosA);
  return [round4(rx / DEG), round4(ry / DEG), round4(rz / DEG)];
}

const RIGHT_FRONT_UP = xyzToYxz(OBLIQUE_PITCH, -45);
const LEFT_BACK_DOWN = xyzToYxz(-OBLIQUE_PITCH, 135);

type ProofCellBase = { id: string; row: number; col: number; label: string };
export type ProofModelCell = ProofCellBase & { kind: 'model'; rotation: Vec3; skin?: SkinTint };
export type ProofSourceCell = ProofCellBase & { kind: 'source'; sourceRow: number; sourceCol: number };
export type ProofCell = ProofModelCell | ProofSourceCell;

const ORTHO_VIEWS: ReadonlyArray<readonly [string, Vec3]> = [
  ['正面', [0, 0, 0]],
  ['左侧·车头朝右', [0, 90, 0]],
  ['背面', [0, 180, 0]],
  ['右侧·车头朝左', [0, -90, 0]],
  ['顶视', [90, 0, 0]],
  ['底视', [-90, 0, 0]],
];

const OBLIQUE_VIEWS: ReadonlyArray<readonly [string, Vec3]> = [
  ['右前上', RIGHT_FRONT_UP],
  ['左后下', LEFT_BACK_DOWN],
  ['右中上', xyzToYxz(OBLIQUE_PITCH, -90)],
  ['左中下', xyzToYxz(-OBLIQUE_PITCH, 90)],
  ['中前上', xyzToYxz(OBLIQUE_PITCH, 0)],
  ['中后下', xyzToYxz(-OBLIQUE_PITCH, 180)],
];

const ASSEMBLY_LABELS = ['原位拆盖俯视', '整机爆炸', '大部件装配', '承载底架', '外壳内侧', '接口紧固特写'];
const MECHANICAL_LABELS = ['纵剖·左看车头朝右', '横剖·从前看', '驱动与接地', '工作机构正面', '传动轴特写', '关键运动件特写'];

/** 30 格版式定义：行 1/2/5 共 18 格由候选模型渲染，行 3/4 只引用原稿对应两行。 */
export const PROOF_CELLS: readonly ProofCell[] = [
  ...ORTHO_VIEWS.map(([name, rotation], col): ProofCell => ({
    id: 'ortho-' + col, row: 0, col, kind: 'model', label: name + ' · 模型渲染', rotation,
  })),
  ...OBLIQUE_VIEWS.map(([name, rotation], col): ProofCell => ({
    id: 'oblique-' + col, row: 1, col, kind: 'model', label: name + ' · 模型渲染', rotation,
  })),
  ...ASSEMBLY_LABELS.map((name, col): ProofCell => ({
    id: 'assembly-' + col, row: 2, col, kind: 'source', label: name + ' · H3原稿', sourceRow: 2, sourceCol: col,
  })),
  ...MECHANICAL_LABELS.map((name, col): ProofCell => ({
    id: 'mechanical-' + col, row: 3, col, kind: 'source', label: name + ' · H3原稿', sourceRow: 3, sourceCol: col,
  })),
  ...SKIN_TINTS.flatMap((tint, index): ProofCell[] => [
    {
      id: 'skin-' + tint.key + '-upper-right', row: 4, col: index * 2, kind: 'model',
      label: tint.label + '·右上 · 外壳换肤', rotation: RIGHT_FRONT_UP, skin: tint,
    },
    {
      id: 'skin-' + tint.key + '-lower-left', row: 4, col: index * 2 + 1, kind: 'model',
      label: tint.label + '·左下 · 外壳换肤', rotation: LEFT_BACK_DOWN, skin: tint,
    },
  ]),
];

export function proofCellRect(row: number, col: number) {
  return { x: col * PROOF_CELL_W, y: row * PROOF_CELL_H, w: PROOF_CELL_W, h: PROOF_CELL_H };
}

export type ContainRect = { scale: number; width: number; height: number; offsetX: number; offsetY: number };

/** 等比缩放并居中，保证图形完整落在目标区域内不被截断。 */
export function containRect(contentW: number, contentH: number, areaW: number, areaH: number): ContainRect {
  if (!(contentW > 0) || !(contentH > 0) || !(areaW > 0) || !(areaH > 0)) {
    return { scale: 0, width: 0, height: 0, offsetX: 0, offsetY: 0 };
  }
  const scale = Math.min(areaW / contentW, areaH / contentH);
  const width = contentW * scale;
  const height = contentH * scale;
  return { scale, width, height, offsetX: (areaW - width) / 2, offsetY: (areaH - height) / 2 };
}

export type AlphaBounds = { x: number; y: number; w: number; h: number };

/** 按 alpha 通道求非透明包围盒，用于裁掉预览画布四周透明留白。 */
export function alphaBounds(data: Uint8ClampedArray, width: number, height: number, threshold = 8): AlphaBounds | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      if (data[row + x * 4 + 3]! <= threshold) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/** 整机渲染只用真实候选 GLB，不拼接参数部件。 */
export function wholeModelSpec(src: string): ModelSpec {
  return { base: { src }, parts: [] };
}

/** 在 modelNodes 返回的节点中定位名为 upper_shell 的节点。 */
export function findUpperShellNode(nodes: readonly ModelNodeInfo[] | undefined): number | undefined {
  if (!nodes) return undefined;
  const matches = nodes.filter(node => {
    const name = node.name.trim().toLowerCase();
    return name === 'upper_shell' || name === 'upper shell' || name === 'upper-shell' || /^upper[_ -]?shell(?:[_\s-]|\d|$)/.test(name);
  });
  const hit = matches.find(node => node.mesh) ?? matches[0];
  if (!hit || !Number.isInteger(hit.node) || hit.node < 0 || hit.node > 4095) return undefined;
  return hit.node;
}

export function isUpperShellPart(part: Pick<ModelPart, 'name'>): boolean {
  return /upper[_\s-]?shell|上壳|上盖|外壳/i.test(part.name);
}

export type SkinTarget = 'node' | 'part' | 'none';
export type SkinnedSpec = { spec: ModelSpec; target: SkinTarget };

/**
 * 只改上壳颜色、不修改传入 spec：
 * 1. 优先在 base.nodes 注入 [{ node, tint }]；
 * 2. 找不到节点时复制 spec.parts 中的上壳改色；
 * 3. 都找不到则返回目标 none，绝不整车上色。
 */
export function buildSkinnedSpec(
  spec: ModelSpec,
  src: string,
  nodes: readonly ModelNodeInfo[] | undefined,
  tint: string,
): SkinnedSpec {
  const node = findUpperShellNode(nodes);
  if (node !== undefined) {
    return { spec: { base: { src, nodes: [{ node, tint }] }, parts: [] }, target: 'node' };
  }
  const parts = spec.parts ?? [];
  let tinted = false;
  const cloned: ModelPart[] = parts.map(part => {
    if (isUpperShellPart(part)) {
      tinted = true;
      return { ...part, color: tint };
    }
    return { ...part };
  });
  if (!tinted) return { spec: wholeModelSpec(src), target: 'none' };
  // 回退用部件重建同一套几何：不叠加候选 GLB base，避免整机重复或被整车着色。
  const rest: ModelSpec = { ...spec };
  delete rest.base;
  return { spec: { ...rest, parts: cloned }, target: 'part' };
}

function readModelNodes(src: string): ModelNodeInfo[] | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const read = (window as Window & { modelNodes?: (value: string) => ModelNodeInfo[] | undefined }).modelNodes;
    return read?.(src);
  } catch {
    return undefined;
  }
}

function abortError(): Error {
  return new DOMException('已中止', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function loadSheetImage(sheet: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    if (typeof Image === 'undefined') {
      reject(new Error('当前环境不支持加载原稿图片。'));
      return;
    }
    const img = new Image();
    img.decoding = 'async';
    const onAbort = () => {
      cleanup();
      img.src = '';
      reject(abortError());
    };
    const cleanup = () => {
      img.onload = null;
      img.onerror = null;
      signal?.removeEventListener('abort', onAbort);
    };
    img.onload = () => { cleanup(); resolve(img); };
    img.onerror = () => { cleanup(); reject(new Error('原稿结构设计稿加载失败：/media/' + sheet + '.jpg')); };
    if (signal?.aborted) { reject(abortError()); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    img.src = '/media/' + sheet + '.jpg';
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, signal?: AbortSignal): Promise<Blob> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(abortError()));
    signal?.addEventListener('abort', onAbort, { once: true });
    canvas.toBlob(blob => {
      finish(() => {
        if (blob) resolve(blob);
        else reject(new Error('核对图 PNG 编码失败，请重试。'));
      });
    }, type);
  });
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 15_000);
}

export function proofFileName(sheet: string): string {
  const token = sheet.replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, 12) || 'sheet';
  return 'assembly-proof-30-' + token + '.png';
}

function drawLabel(ctx: CanvasRenderingContext2D, cell: ProofCell, x: number, y: number): void {
  const top = y + PROOF_CELL_H - LABEL_HEIGHT;
  ctx.save();
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(x + 1, top, PROOF_CELL_W - 2, LABEL_HEIGHT - 1);
  ctx.strokeStyle = '#d7dde5';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x + 1, top);
  ctx.lineTo(x + PROOF_CELL_W - 1, top);
  ctx.stroke();
  ctx.fillStyle = cell.kind === 'source' ? '#475569' : '#0f172a';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  let fontSize = 22;
  ctx.font = '600 ' + fontSize + 'px ' + LABEL_FONT;
  while (fontSize > 14 && ctx.measureText(cell.label).width > PROOF_CELL_W - 24) {
    fontSize -= 1;
    ctx.font = '600 ' + fontSize + 'px ' + LABEL_FONT;
  }
  ctx.fillText(cell.label, x + PROOF_CELL_W / 2, top + LABEL_HEIGHT / 2 + 1);
  ctx.restore();
}

function drawPlaceholder(ctx: CanvasRenderingContext2D, x: number, y: number, text: string): void {
  const area = contentArea(x, y);
  ctx.save();
  ctx.fillStyle = '#94a3b8';
  ctx.font = '500 20px ' + LABEL_FONT;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, area.x + area.w / 2, area.y + area.h / 2);
  ctx.restore();
}

function contentArea(x: number, y: number) {
  return {
    x: x + CELL_PAD,
    y: y + CELL_PAD,
    w: PROOF_CELL_W - CELL_PAD * 2,
    h: PROOF_CELL_H - LABEL_HEIGHT - CELL_PAD - 6,
  };
}

export type ProofBoardDeps = {
  readNodes?: (src: string) => ModelNodeInfo[] | undefined;
  renderModel?: (canvas: HTMLCanvasElement, spec: ModelSpec, rotation: Vec3) => Promise<void>;
  loadSource?: (sheet: string, signal?: AbortSignal) => Promise<HTMLImageElement>;
  createCanvas?: (width: number, height: number) => HTMLCanvasElement;
  onProgress?: (done: number, total: number, label: string) => void;
};

export type ProofBoardInput = { sheet: string; src: string; spec: ModelSpec; signal?: AbortSignal };

/**
 * 在内存 Canvas 上合成 3600×2250 白底 6×5 核对板：
 * 行 1 正交六面、行 2 六斜视、行 5 三色换肤（共 18 格）由 previewModel 渲染；
 * 行 3/4 只裁切 /media/<sheet>.jpg 原稿的第 3/4 行，不回写原图、不调用任何服务端推理。
 */
export async function buildProofBoard(input: ProofBoardInput, deps: ProofBoardDeps = {}): Promise<HTMLCanvasElement> {
  const sheet = input.sheet.trim();
  const src = input.src.trim();
  const signal = input.signal;
  if (!sheet) throw new Error('缺少结构设计稿：无法读取原稿第 3/4 行。');
  if (!src) throw new Error('缺少候选装配 GLB：无法渲染模型视角。');
  const readNodes = deps.readNodes ?? readModelNodes;
  const loadSource = deps.loadSource ?? loadSheetImage;
  const createCanvas = deps.createCanvas ?? ((width: number, height: number) => {
    if (typeof document === 'undefined') throw new Error('当前环境不支持 Canvas 合成。');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  });
  const renderModel = deps.renderModel ?? ((canvas: HTMLCanvasElement, spec: ModelSpec, rotation: Vec3) => {
    if (typeof window.previewModel !== 'function') throw new Error('三维预览引擎尚未就绪，请稍候重试。');
    return window.previewModel(canvas, spec, rotation);
  });

  throwIfAborted(signal);
  const source = await loadSource(sheet, signal);
  throwIfAborted(signal);
  if (!(source.naturalWidth > 0) || !(source.naturalHeight > 0)) throw new Error('原稿结构设计稿尺寸无效，无法裁切。');

  const board = createCanvas(PROOF_WIDTH, PROOF_HEIGHT);
  const ctx = board.getContext('2d');
  if (!ctx) throw new Error('无法创建 2D 绘图上下文。');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, PROOF_WIDTH, PROOF_HEIGHT);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const scratch = createCanvas(MODEL_RENDER_SIZE, MODEL_RENDER_SIZE);
  const whole = wholeModelSpec(src);
  let skins: Map<SkinTint['key'], SkinnedSpec> | null = null;
  const skinFor = (tint: SkinTint): SkinnedSpec => {
    if (!skins) {
      const nodes = readNodes(src);
      skins = new Map(SKIN_TINTS.map(item => [item.key, buildSkinnedSpec(input.spec, src, nodes, item.color)]));
    }
    return skins.get(tint.key)!;
  };

  let done = 0;
  for (const cell of PROOF_CELLS) {
    throwIfAborted(signal);
    const rect = proofCellRect(cell.row, cell.col);
    const area = contentArea(rect.x, rect.y);

    if (cell.kind === 'source') {
      const sw = source.naturalWidth / PROOF_COLS;
      const sh = source.naturalHeight / PROOF_ROWS;
      const sx = cell.sourceCol * sw;
      const sy = cell.sourceRow * sh;
      const fit = containRect(sw, sh, area.w - 8, area.h - 8);
      ctx.drawImage(
        source, sx, sy, sw, sh,
        area.x + 4 + fit.offsetX, area.y + 4 + fit.offsetY, fit.width, fit.height,
      );
    } else {
      ctx.fillStyle = '#dce4e7';
      ctx.fillRect(rect.x + 1, rect.y + 1, rect.w - 2, rect.h - 2);
      const skinned = cell.skin ? skinFor(cell.skin) : null;
      if (skinned && skinned.target === 'none') {
        drawPlaceholder(ctx, rect.x, rect.y, '未找到上壳部件，未换肤');
      } else {
        scratch.width = MODEL_RENDER_SIZE;
        scratch.height = MODEL_RENDER_SIZE;
        const renderSpec = skinned ? skinned.spec : whole;
        await renderModel(scratch, renderSpec, cell.rotation);
        throwIfAborted(signal);
        const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
        if (!scratchCtx) throw new Error('无法读取模型渲染画布。');
        const pixels = scratchCtx.getImageData(0, 0, MODEL_RENDER_SIZE, MODEL_RENDER_SIZE).data;
        const bounds = alphaBounds(pixels, MODEL_RENDER_SIZE, MODEL_RENDER_SIZE);
        if (!bounds) {
          drawPlaceholder(ctx, rect.x, rect.y, '模型无可见几何体');
        } else {
          const fit = containRect(bounds.w, bounds.h, area.w - 8, area.h - 8);
          ctx.drawImage(
            scratch, bounds.x, bounds.y, bounds.w, bounds.h,
            area.x + 4 + fit.offsetX, area.y + 4 + fit.offsetY, fit.width, fit.height,
          );
        }
      }
      done += 1;
      const shortLabel = cell.label.split(' · ')[0] ?? cell.label;
      deps.onProgress?.(done, PROOF_MODEL_CELL_COUNT, shortLabel);
    }

    drawLabel(ctx, cell, rect.x, rect.y);
    ctx.save();
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 2;
    ctx.strokeRect(rect.x + 1, rect.y + 1, rect.w - 2, rect.h - 2);
    ctx.restore();
  }
  throwIfAborted(signal);
  return board;
}

export type AssemblyProofProps = { sheet: string; src: string; spec: ModelSpec };

type ProofState =
  | { phase: 'idle'; done: number; message: string }
  | { phase: 'running'; done: number; message: string }
  | { phase: 'done'; done: number; message: string }
  | { phase: 'error'; done: number; message: string };

/** 仅点击按钮后生成 30 格核对图 PNG；进度可见、可中止、失败可重试，不影响保存与候选模型。 */
export function AssemblyProof({ sheet, src, spec }: AssemblyProofProps) {
  const [state, setState] = useState<ProofState>({ phase: 'idle', done: 0, message: '' });
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const contentKey = sheet + '|' + src;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    const controller = abortRef.current;
    abortRef.current = null;
    controller?.abort();
    setState({ phase: 'idle', done: 0, message: '' });
  }, [contentKey]);

  const running = state.phase === 'running';

  function cancel() {
    abortRef.current?.abort();
  }

  async function startProof() {
    if (running) return;
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    setState({ phase: 'running', done: 0, message: '正在加载原稿结构设计稿…' });
    try {
      const board = await buildProofBoard(
        { sheet, src, spec, signal: controller.signal },
        {
          onProgress: (done, total, label) => {
            if (!mountedRef.current || controller.signal.aborted || abortRef.current !== controller) return;
            setState({
              phase: 'running', done,
              message: '正在渲染模型视角 ' + done + '/' + total + '（' + label + '）… 可随时中止',
            });
          },
        },
      );
      if (controller.signal.aborted || abortRef.current !== controller) return;
      if (mountedRef.current) {
        setState({ phase: 'running', done: PROOF_MODEL_CELL_COUNT, message: '正在编码 PNG（3600×2250）… 可随时中止' });
      }
      const blob = await canvasToBlob(board, 'image/png', controller.signal);
      if (controller.signal.aborted || abortRef.current !== controller) return;
      const filename = proofFileName(sheet);
      triggerDownload(blob, filename);
      abortRef.current = null;
      if (mountedRef.current) {
        setState({
          phase: 'done', done: PROOF_MODEL_CELL_COUNT,
          message: '已生成并下载 30 格核对图（3600×2250 PNG）：' + filename,
        });
      }
    } catch (err) {
      if (abortRef.current === controller) abortRef.current = null;
      if (!mountedRef.current) return;
      if (controller.signal.aborted) {
        setState({ phase: 'idle', done: 0, message: '已中止核对图生成，未改动原稿与模型，可重新点击下载。' });
        return;
      }
      setState({ phase: 'error', done: 0, message: '核对图生成失败：' + errorText(err) });
    }
  }

  return <span className="assemblyProof" style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 8px' }}>
    <button type="button" className="minor" disabled={running || !sheet.trim() || !src.trim()}
      onClick={() => void startProof()}>
      {running ? '正在生成核对图…' : '下载 30 格核对图'}
    </button>
    {running && <button type="button" className="minor" onClick={cancel}>中止</button>}
    {state.message && (state.phase === 'error'
      ? <span role="alert" className="assemblyFitError">{state.message}</span>
      : <span role="status" className="assemblyFitHint">{state.message}</span>)}
  </span>;
}
