import type { ProjectionPartResult } from './projectionMetrics';

/**
 * 参考图像素与对应三维部件面素比（F ÷ P）的纯函数模块。
 *
 * - 区域在原始图像坐标计算，mask 中 1 为选中、0 为未选中。
 * - selectReferenceRegion 使用点击点颜色做 4 邻域连通填充，透明（alpha=0）不参与；
 *   颜色容差为 RGB 三个通道与点击颜色的最大绝对差（0..255）。
 * - polygonReferenceRegion 以原生像素中心 (px+0.5, py+0.5) 按偶奇规则判断多边形内部，
 *   扫描线区间采用半开区间 [左, 右)；传入 rgba 时同样剔除 alpha=0 透明像素。
 * - referenceRatio 按部件序号去重，累加整件 validTriangles（包含背面），
 *   不使用当前视角的 visibleFaces；像素为 0 或有效面为 0 时返回 null，不报假分。
 */

/** 单次区域选择与界面解码共用的最大像素数：16 MP（16 * 1024 * 1024），避免大图分配/遍历拖死页面。 */
export const REFERENCE_REGION_MAX_PIXELS = 16 * 1024 * 1024;

/** 多边形圈选允许的最大顶点数，避免高点数大图逐行扫描过慢。 */
export const REFERENCE_POLYGON_MAX_POINTS = 4096;

export type ReferenceRegionResult = {
  mask: Uint8Array;
  pixels: number;
};

export type ReferenceRatioResult = {
  faces: number;
  /** 面素比 = 有效三角面 F ÷ 原图原生像素 P（有效面 / 像素）。 */
  facesPerPixel: number | null;
  /** 次要换算：每面原图像素 P ÷ F。 */
  pixelsPerFace: number | null;
  /** 次要换算：每万原图像素有效面 F ÷ P × 10000。 */
  facesPer10k: number | null;
};

/** 面素比展示：至少 4 位小数，极小值保留至少 3 位有效数字，避免四舍五入后看不出差异。 */
export function formatFacesPerPixel(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const significantDigits = abs > 0 && abs < 1 ? 3 - Math.floor(Math.log10(abs)) : 4;
  const digits = Math.max(4, Math.min(12, significantDigits));
  const text = value.toFixed(digits);
  return /^-0(?:\.0+)?$/.test(text) ? text.slice(1) : text;
}

function allocateMask(width: number, height: number): Uint8Array | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  const total = width * height;
  if (!Number.isSafeInteger(total) || total > REFERENCE_REGION_MAX_PIXELS) {
    throw new Error('参考图区域超过本机内存上限 ' + REFERENCE_REGION_MAX_PIXELS + ' 像素（16 MP），未计算。');
  }
  return new Uint8Array(total);
}

/**
 * 从原始图像像素 (x, y) 出发，按颜色容差选取 4 邻域连通区域。
 * 透明像素（alpha=0）不入选；点击透明、空白或越界坐标时返回全零 mask。
 * 容差会被限制在 0..255；非有限值按 0 处理。
 */
export function selectReferenceRegion(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  tolerance: number,
): ReferenceRegionResult {
  const mask = allocateMask(width, height);
  if (!mask) return { mask: new Uint8Array(0), pixels: 0 };
  const total = width * height;
  if (rgba.length < total * 4) {
    throw new Error('图像数据长度不足：需要 width × height × 4 个 RGBA 通道值。');
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { mask, pixels: 0 };
  const sx = Math.floor(x);
  const sy = Math.floor(y);
  if (sx < 0 || sy < 0 || sx >= width || sy >= height) return { mask, pixels: 0 };

  const tol = Number.isFinite(tolerance) ? Math.min(255, Math.max(0, tolerance)) : 0;
  const seed = sy * width + sx;
  const seedOffset = seed * 4;
  if (rgba[seedOffset + 3] === 0) return { mask, pixels: 0 };
  const r = rgba[seedOffset]!;
  const g = rgba[seedOffset + 1]!;
  const b = rgba[seedOffset + 2]!;

  const matches = (id: number): boolean => {
    const o = id * 4;
    if (rgba[o + 3] === 0) return false;
    return Math.abs(rgba[o]! - r) <= tol
      && Math.abs(rgba[o + 1]! - g) <= tol
      && Math.abs(rgba[o + 2]! - b) <= tol;
  };

  // mask 状态：0 未访问，1 选中（已入队），2 已判定不匹配（结束时清为 0）。
  // 队列按实际连通范围增长，避免 16 MP 图每次点击都预分配整幅 Int32Array。
  let queue = new Int32Array(Math.min(total, 1024));
  let head = 0;
  let tail = 0;
  const enqueue = (id: number) => {
    if (tail === queue.length) {
      if (head > 0) {
        queue.copyWithin(0, head, tail);
        tail -= head;
        head = 0;
      } else {
        const next = new Int32Array(Math.min(total, queue.length * 2));
        next.set(queue);
        queue = next;
      }
    }
    queue[tail++] = id;
  };
  mask[seed] = 1;
  enqueue(seed);
  let pixels = 1;

  while (head < tail) {
    const id = queue[head++]!;
    const col = id % width;
    const accept = (nid: number) => {
      if (mask[nid] !== 0) return;
      if (matches(nid)) {
        mask[nid] = 1;
        enqueue(nid);
        pixels += 1;
      } else {
        mask[nid] = 2;
      }
    };
    if (col > 0) accept(id - 1);
    if (col + 1 < width) accept(id + 1);
    if (id >= width) accept(id - width);
    if (id + width < total) accept(id + width);
  }

  for (let i = 0; i < total; i++) {
    if (mask[i] === 2) mask[i] = 0;
  }
  return { mask, pixels };
}

/**
 * 以原生像素中心判断多边形内部，生成覆盖 mask。
 * 少于 3 个点、超过顶点上限、共线/零面积或含非有限坐标时返回全零 mask 或抛出上限错误；
 * 越界部分裁剪到图像内；传入 rgba 时透明像素（alpha=0）与颜色连通一样不入选。
 */
export function polygonReferenceRegion(
  width: number,
  height: number,
  points: ReadonlyArray<{ x: number; y: number }>,
  rgba?: Uint8ClampedArray,
): ReferenceRegionResult {
  const mask = allocateMask(width, height);
  if (!mask) return { mask: new Uint8Array(0), pixels: 0 };
  if (!points || points.length < 3) return { mask, pixels: 0 };
  if (points.length > REFERENCE_POLYGON_MAX_POINTS) {
    throw new Error('多边形顶点超过上限 ' + REFERENCE_POLYGON_MAX_POINTS + ' 个，未计算。');
  }
  const total = width * height;
  if (rgba !== undefined && rgba.length < total * 4) {
    throw new Error('图像数据长度不足：需要 width × height × 4 个 RGBA 通道值。');
  }
  for (const point of points) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return { mask, pixels: 0 };
  }

  const xs: number[] = [];
  let pixels = 0;
  for (let py = 0; py < height; py++) {
    const cy = py + 0.5;
    xs.length = 0;
    for (let i = 0; i < points.length; i++) {
      const a = points[i]!;
      const b = points[(i + 1) % points.length]!;
      const ay = a.y;
      const by = b.y;
      if ((ay <= cy && cy < by) || (by <= cy && cy < ay)) {
        const t = (cy - ay) / (by - ay);
        xs.push(a.x + t * (b.x - a.x));
      }
    }
    if (xs.length < 2) continue;
    xs.sort((left, right) => left - right);
    const rowBase = py * width;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const left = xs[k]!;
      const right = xs[k + 1]!;
      if (!(right > left)) continue;
      const start = Math.max(0, Math.ceil(left - 0.5));
      const end = Math.min(width - 1, Math.ceil(right - 0.5) - 1);
      for (let px = start; px <= end; px++) {
        const id = rowBase + px;
        if (mask[id] !== 0) continue;
        if (rgba !== undefined && rgba[id * 4 + 3] === 0) continue;
        mask[id] = 1;
        pixels += 1;
      }
    }
  }
  return { mask, pixels };
}

/**
 * 计算参考图区域原生像素 P 与对应部件的面素比（F ÷ P）。
 * parts 中同一 index 只计一次，累加整件有效三角面数 validTriangles（含背面）。
 */
export function referenceRatio(
  pixels: number,
  parts: readonly ProjectionPartResult[],
): ReferenceRatioResult {
  const seen = new Set<number>();
  let faces = 0;
  for (const part of parts ?? []) {
    if (!part || !Number.isFinite(part.index) || seen.has(part.index)) continue;
    seen.add(part.index);
    const count = Number.isFinite(part.validTriangles) && part.validTriangles > 0
      ? Math.floor(part.validTriangles)
      : 0;
    faces += count;
  }
  if (!Number.isFinite(pixels) || pixels <= 0 || faces <= 0) {
    return { faces, facesPerPixel: null, pixelsPerFace: null, facesPer10k: null };
  }
  return {
    faces,
    facesPerPixel: faces / pixels,
    pixelsPerFace: pixels / faces,
    facesPer10k: (faces / pixels) * 10000,
  };
}
