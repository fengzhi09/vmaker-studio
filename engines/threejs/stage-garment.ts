// 单张定妆图服饰花纹迁移：在真实蒙皮几何上写入顶点颜色，保留原布料贴图层次、法线褶皱、脸部与骨骼拾取。
// 纯数学/图像分区函数不依赖 DOM，可在 Node 单测；浏览器入口 applyPortraitGarmentDetail 仅在网页渲染器内调用。

export type RGB = [number, number, number];

export type PortraitBBox = { x0: number; y0: number; x1: number; y1: number };
export type PortraitRun = [number, number];
export type PortraitCluster = {
  id: number;
  color: RGB;
  lab: RGB;
  count: number;
};
export type PortraitSegment = {
  cluster: number;
  y0: number;
  y1: number;
  count: number;
  f0: number;
  f1: number;
};
export type PortraitAnalysis = {
  width: number;
  height: number;
  mask: Uint8Array;
  bbox: PortraitBBox;
  runsByRow: PortraitRun[][];
  clusters: PortraitCluster[];
  segments: PortraitSegment[];
};

export type GarmentOptions = {
  animations?: Array<{
    name?: string;
    duration?: number;
    tracks?: Array<{
      name?: string;
      times?: ArrayLike<number>;
      values?: ArrayLike<number>;
      getValueSize?: () => number;
    }>;
  }>;
  poseTime?: number;
  maxImageSize?: number;
  clusterCount?: number;
  debug?: boolean;
};

export type GarmentResult = {
  applied: boolean;
  meshes: number;
  vertices: number;
  segments: number;
  reason?: string;
  debug?: unknown;
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const FINITE_MIN = 1e-6;

export function srgbToLinear(c: number): number {
  const x = clamp(c / 255, 0, 1);
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

export function linearToSrgb(x: number): number {
  const c = clamp(x, 0, 1);
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return clamp(Math.round(s * 255), 0, 255);
}

export function rgbToLab(r: number, g: number, b: number): RGB {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const x = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
  const y = 0.2126729 * lr + 0.7151522 * lg + 0.072175 * lb;
  const z = (0.0193339 * lr + 0.119192 * lg + 0.9503041 * lb) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function intervalGap(a0: number, a1: number, b0: number, b1: number): number {
  if (b1 < a0) return a0 - b1;
  if (a1 < b0) return b0 - a1;
  return 0;
}

const NON_CLOTH = /skin|hair|face|eye|eyeliner|brow|lash|mucosa|teeth|tooth|tongue|mouth|lip|nail|concha|enamel|interior|ivory|eyeball|iris|pupil|blood/i;
const CLOTH = /fabric|cloth|textile|weave|twill|denim|cotton|knit|wool|suede|silk|satin|nylon|polyester|linen|canvas|leather|jacket|coat|shirt|sleeve|trouser|pant|skirt|dress|uniform|vest|hoodie|sweater|overall|apron|robe|gown|suit|short|jeans|garment|clothing|bind|trim|lining|pip|patch|pocket|衣|裤|裙|袖|衫/i;
const NON_CLOTH_NAME = /shoe|slipper|boot|heel|sole|foot|feet|sock|glove|hat|cap|helmet|belt|bag|accessor|hair|head|face|hand|finger|eye|mouth|tooth|teeth|tongue/i;
const ARM_BONE = /(arm|hand|wrist|clavicle|shoulder|upper|fore|sleeve)/i;
const LEG_BONE = /(leg|thigh|shin|calf|foot|toe|knee)/i;

export function isArmBoneName(name: string | undefined): boolean {
  if (!name) return false;
  return ARM_BONE.test(name) && !LEG_BONE.test(name);
}

function stripMeshSuffix(name: string): string {
  return name.replace(/_\d+$/, '');
}

export function isGarmentMesh(meshName: string | undefined, materialName: string | undefined): boolean {
  const mesh = stripMeshSuffix(meshName ?? '');
  const mat = materialName ?? '';
  if (NON_CLOTH.test(mat) || NON_CLOTH.test(mesh)) return false;
  if (NON_CLOTH_NAME.test(mesh) || NON_CLOTH_NAME.test(mat)) return false;
  return CLOTH.test(mat) || CLOTH.test(mesh);
}

export function segmentForeground(
  width: number,
  height: number,
  rgba: Uint8ClampedArray | Uint8Array,
  backgroundTolerance?: number,
): { mask: Uint8Array; bbox: PortraitBBox } {
  const n = width * height;
  const mask = new Uint8Array(n);
  if (width < 4 || height < 4 || rgba.length < n * 4) return { mask, bbox: { x0: 0, y0: 0, x1: -1, y1: -1 } };

  const cornerMedian = (cx: number, cy: number): RGB => {
    const rs: number[] = [], gs: number[] = [], bs: number[] = [];
    for (let dy = 0; dy < 8; dy += 1) {
      for (let dx = 0; dx < 8; dx += 1) {
        const x = clamp(cx + dx, 0, width - 1);
        const y = clamp(cy + dy, 0, height - 1);
        const p = (y * width + x) * 4;
        rs.push(rgba[p]!); gs.push(rgba[p + 1]!); bs.push(rgba[p + 2]!);
      }
    }
    const med = (a: number[]) => { a.sort((u, v) => u - v); return a[a.length >> 1]!; };
    return [med(rs), med(gs), med(bs)];
  };
  const tl = cornerMedian(0, 0);
  const tr = cornerMedian(width - 8, 0);
  const bl = cornerMedian(0, height - 8);
  const br = cornerMedian(width - 8, height - 8);
  const bgAt = (x: number, y: number): RGB => {
    const u = x / (width - 1);
    const v = y / (height - 1);
    return [
      (1 - u) * (1 - v) * tl[0] + u * (1 - v) * tr[0] + (1 - u) * v * bl[0] + u * v * br[0],
      (1 - u) * (1 - v) * tl[1] + u * (1 - v) * tr[1] + (1 - u) * v * bl[1] + u * v * br[1],
      (1 - u) * (1 - v) * tl[2] + u * (1 - v) * tr[2] + (1 - u) * v * bl[2] + u * v * br[2],
    ];
  };
  // 乘法背景模型：允许背景被阴影压暗或高光提亮，同时用色度残差拒绝人物/衣物从边缘泄漏。
  const bgResidual = (p: number, x: number, y: number): { residual: number; alpha: number } => {
    const bg = bgAt(x, y);
    const pr = rgba[p]!, pg = rgba[p + 1]!, pb = rgba[p + 2]!;
    const den = bg[0] * bg[0] + bg[1] * bg[1] + bg[2] * bg[2];
    if (den < 1) return { residual: Math.hypot(pr, pg, pb), alpha: 0 };
    const alpha = (pr * bg[0] + pg * bg[1] + pb * bg[2]) / den;
    const a = clamp(alpha, 0, 1.6);
    const residual = Math.hypot(pr - a * bg[0], pg - a * bg[1], pb - a * bg[2]);
    return { residual, alpha };
  };
  let borderDev = 0;
  let borderCount = 0;
  const sampleBorder = (x: number, y: number) => {
    const p = (y * width + x) * 4;
    const { residual, alpha } = bgResidual(p, x, y);
    borderDev += alpha < 0.35 ? 255 : residual;
    borderCount += 1;
  };
  for (let x = 0; x < width; x += Math.max(1, Math.floor(width / 128))) { sampleBorder(x, 0); sampleBorder(x, height - 1); }
  for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 128))) { sampleBorder(0, y); sampleBorder(width - 1, y); }
  borderDev = borderCount ? borderDev / borderCount : 0;
  const tol = backgroundTolerance ?? Math.max(22, Math.min(56, borderDev * 3 + 16));
  const isBgCandidate = (p: number, x: number, y: number): boolean => {
    const { residual, alpha } = bgResidual(p, x, y);
    return alpha >= 0.35 && residual <= tol;
  };

  const bg = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qh = 0, qt = 0;
  const pushBg = (x: number, y: number) => {
    const i = y * width + x;
    if (bg[i]) return;
    if (!isBgCandidate(i * 4, x, y)) return;
    bg[i] = 1;
    queue[qt++] = i;
  };
  for (let x = 0; x < width; x += 1) { pushBg(x, 0); pushBg(x, height - 1); }
  for (let y = 0; y < height; y += 1) { pushBg(0, y); pushBg(width - 1, y); }
  while (qh < qt) {
    const i = queue[qh++]!;
    const x = i % width;
    const y = (i / width) | 0;
    if (x > 0) pushBg(x - 1, y);
    if (x < width - 1) pushBg(x + 1, y);
    if (y > 0) pushBg(x, y - 1);
    if (y < height - 1) pushBg(x, y + 1);
  }

  // 仅保留最大的前景连通域，去掉零散噪点/压缩块。
  const labels = new Int32Array(n);
  const compQueue = new Int32Array(n);
  let bestLabel = 0, bestSize = 0, label = 0;
  for (let i = 0; i < n; i += 1) {
    if (bg[i] || labels[i]) continue;
    label += 1;
    let cq = 0;
    compQueue[cq++] = i;
    labels[i] = label;
    let size = 0;
    for (let ch = 0; ch < cq; ch += 1) {
      const cur = compQueue[ch]!;
      size += 1;
      const x = cur % width;
      const y = (cur / width) | 0;
      if (x > 0) { const j = cur - 1; if (!bg[j] && !labels[j]) { labels[j] = label; compQueue[cq++] = j; } }
      if (x < width - 1) { const j = cur + 1; if (!bg[j] && !labels[j]) { labels[j] = label; compQueue[cq++] = j; } }
      if (y > 0) { const j = cur - width; if (!bg[j] && !labels[j]) { labels[j] = label; compQueue[cq++] = j; } }
      if (y < height - 1) { const j = cur + width; if (!bg[j] && !labels[j]) { labels[j] = label; compQueue[cq++] = j; } }
    }
    if (size > bestSize) { bestSize = size; bestLabel = label; }
  }
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  if (bestLabel > 0) {
    for (let i = 0; i < n; i += 1) {
      if (labels[i] !== bestLabel) continue;
      mask[i] = 1;
      const x = i % width;
      const y = (i / width) | 0;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < x0 || y1 < y0) return { mask, bbox: { x0: 0, y0: 0, x1: -1, y1: -1 } };
  return { mask, bbox: { x0, y0, x1, y1 } };
}

export function computeRowRuns(
  mask: Uint8Array,
  width: number,
  height: number,
  bbox: PortraitBBox,
  mergeGap = 2,
): PortraitRun[][] {
  const runsByRow: PortraitRun[][] = new Array(height);
  for (let y = 0; y < height; y += 1) runsByRow[y] = [];
  if (bbox.x1 < bbox.x0 || bbox.y1 < bbox.y0) return runsByRow;
  for (let y = Math.max(0, bbox.y0); y <= Math.min(height - 1, bbox.y1); y += 1) {
    const row: PortraitRun[] = [];
    let start = -1;
    for (let x = Math.max(0, bbox.x0); x <= Math.min(width - 1, bbox.x1) + 1; x += 1) {
      const on = x < width && mask[y * width + x] === 1;
      if (on && start < 0) start = x;
      if (!on && start >= 0) {
        const end = x - 1;
        const prev = row[row.length - 1];
        if (prev && start - prev[1] - 1 <= mergeGap) prev[1] = end;
        else row.push([start, end]);
        start = -1;
      }
    }
    runsByRow[y] = row;
  }
  return runsByRow;
}

export function analyzePortrait(
  width: number,
  height: number,
  rgba: Uint8ClampedArray | Uint8Array,
  options: { clusterCount?: number } = {},
): PortraitAnalysis {
  const { mask, bbox } = segmentForeground(width, height, rgba);
  const runsByRow = computeRowRuns(mask, width, height, bbox);
  const empty: PortraitAnalysis = { width, height, mask, bbox, runsByRow, clusters: [], segments: [] };
  if (bbox.x1 < bbox.x0 || bbox.y1 < bbox.y0) return empty;
  const figH = Math.max(1, bbox.y1 - bbox.y0 + 1);
  const figW = Math.max(1, bbox.x1 - bbox.x0 + 1);
  if (figH < 24 || figW < 8) return empty;

  let fgCount = 0;
  for (let y = bbox.y0; y <= bbox.y1; y += 1) {
    const row = y * width;
    for (let x = bbox.x0; x <= bbox.x1; x += 1) if (mask[row + x]) fgCount += 1;
  }
  if (fgCount < 64) return empty;
  const px = new Int32Array(fgCount);
  const py = new Int32Array(fgCount);
  const labs = new Float32Array(fgCount * 3);
  let w = 0;
  for (let y = bbox.y0; y <= bbox.y1; y += 1) {
    const row = y * width;
    for (let x = bbox.x0; x <= bbox.x1; x += 1) {
      if (!mask[row + x]) continue;
      const p = (row + x) * 4;
      px[w] = x;
      py[w] = y;
      const lab = rgbToLab(rgba[p]!, rgba[p + 1]!, rgba[p + 2]!);
      labs[w * 3] = lab[0]; labs[w * 3 + 1] = lab[1]; labs[w * 3 + 2] = lab[2];
      w += 1;
    }
  }

  const k = clamp(Math.round(options.clusterCount ?? 6), 2, 10);
  const stride = Math.max(1, Math.floor(fgCount / 30000));
  const sampleIdx: number[] = [];
  for (let i = 0; i < fgCount; i += stride) sampleIdx.push(i);
  const centers: RGB[] = [];
  const mean: RGB = [0, 0, 0];
  for (const i of sampleIdx) { mean[0] += labs[i * 3]!; mean[1] += labs[i * 3 + 1]!; mean[2] += labs[i * 3 + 2]!; }
  mean[0] /= sampleIdx.length; mean[1] /= sampleIdx.length; mean[2] /= sampleIdx.length;
  centers.push([...mean] as RGB);
  for (let c = 1; c < k; c += 1) {
    let bestD = -1;
    let best: RGB = [...mean] as RGB;
    for (const i of sampleIdx) {
      const L = labs[i * 3]!, A = labs[i * 3 + 1]!, B = labs[i * 3 + 2]!;
      let minD = Infinity;
      for (const cc of centers) {
        const d = (L - cc[0]) ** 2 + (A - cc[1]) ** 2 + (B - cc[2]) ** 2;
        if (d < minD) minD = d;
      }
      if (minD > bestD) { bestD = minD; best = [L, A, B]; }
    }
    centers.push(best);
  }
  const maxIter = 12;
  for (let it = 0; it < maxIter; it += 1) {
    const sums: number[][] = centers.map(() => [0, 0, 0, 0]);
    for (const i of sampleIdx) {
      const L = labs[i * 3]!, A = labs[i * 3 + 1]!, B = labs[i * 3 + 2]!;
      let bi = 0, bd = Infinity;
      for (let c = 0; c < centers.length; c += 1) {
        const cc = centers[c]!;
        const d = (L - cc[0]) ** 2 + (A - cc[1]) ** 2 + (B - cc[2]) ** 2;
        if (d < bd) { bd = d; bi = c; }
      }
      const s = sums[bi]!;
      s[0] += L; s[1] += A; s[2] += B; s[3] += 1;
    }
    for (let c = 0; c < centers.length; c += 1) {
      const s = sums[c]!;
      if (s[3]! > 0) centers[c] = [s[0]! / s[3]!, s[1]! / s[3]!, s[2]! / s[3]!];
    }
  }
  // 全量像素归类并统计数据。
  const assign = new Int32Array(fgCount);
  const acc = centers.map(() => ({ n: 0, sr: 0, sg: 0, sb: 0, L: 0, A: 0, B: 0 }));
  for (let i = 0; i < fgCount; i += 1) {
    const L = labs[i * 3]!, A = labs[i * 3 + 1]!, B = labs[i * 3 + 2]!;
    let bi = 0, bd = Infinity;
    for (let c = 0; c < centers.length; c += 1) {
      const cc = centers[c]!;
      const d = (L - cc[0]) ** 2 + (A - cc[1]) ** 2 + (B - cc[2]) ** 2;
      if (d < bd) { bd = d; bi = c; }
    }
    assign[i] = bi;
    const a = acc[bi]!;
    const p = (py[i]! * width + px[i]!) * 4;
    a.n += 1; a.sr += rgba[p]!; a.sg += rgba[p + 1]!; a.sb += rgba[p + 2]!;
    a.L += L; a.A += A; a.B += B;
  }
  const minCount = Math.max(80, Math.floor(fgCount * 0.002));
  const oldToNew = new Int32Array(centers.length).fill(-1);
  const clusters: PortraitCluster[] = [];
  for (let c = 0; c < centers.length; c += 1) {
    const a = acc[c]!;
    if (a.n < minCount) continue;
    oldToNew[c] = clusters.length;
    const color: RGB = [Math.round(a.sr / a.n), Math.round(a.sg / a.n), Math.round(a.sb / a.n)];
    clusters.push({ id: clusters.length, color, lab: rgbToLab(color[0], color[1], color[2]), count: a.n });
  }
  const segments: PortraitSegment[] = [];
  for (const cl of clusters) {
    const rows = new Int32Array(figH);
    let total = 0;
    for (let i = 0; i < fgCount; i += 1) {
      if (oldToNew[assign[i]!] !== cl.id) continue;
      rows[py[i]! - bbox.y0] += 1;
      total += 1;
    }
    let maxRow = 0;
    for (let r = 0; r < figH; r += 1) if (rows[r]! > maxRow) maxRow = rows[r]!;
    const threshold = Math.max(2, maxRow * 0.05);
    const raw: Array<[number, number]> = [];
    let start = -1;
    for (let r = 0; r <= figH; r += 1) {
      const active = r < figH && rows[r]! >= threshold;
      if (active && start < 0) start = r;
      if (!active && start >= 0) {
        raw.push([start, r - 1]);
        start = -1;
      }
    }
    const merged: Array<[number, number]> = [];
    const mergeGapRows = Math.max(1, Math.floor(figH * 0.006));
    for (const seg of raw) {
      const prev = merged[merged.length - 1];
      if (prev && seg[0] - prev[1] <= mergeGapRows) prev[1] = seg[1];
      else merged.push([seg[0], seg[1]]);
    }
    for (const [r0, r1] of merged) {
      let count = 0;
      for (let r = r0; r <= r1; r += 1) count += rows[r]!;
      if (r1 - r0 < 2 || count < Math.max(30, total * 0.002)) continue;
      segments.push({
        cluster: cl.id,
        y0: bbox.y0 + r0,
        y1: bbox.y0 + r1,
        count,
        f0: r0 / figH,
        f1: (r1 + 1) / figH,
      });
    }
  }
  return { width, height, mask, bbox, runsByRow, clusters, segments };
}

export function chooseClusterSegment(
  analysis: Pick<PortraitAnalysis, 'clusters' | 'segments'>,
  baseSrgb: RGB,
  meshF0: number,
  meshF1: number,
  verticalWeight = 90,
): PortraitSegment | undefined {
  const lab = rgbToLab(baseSrgb[0], baseSrgb[1], baseSrgb[2]);
  let best: PortraitSegment | undefined;
  let bestCost = Infinity;
  for (const seg of analysis.segments) {
    const cl = analysis.clusters[seg.cluster];
    if (!cl) continue;
    const de = Math.hypot(lab[0] - cl.lab[0], lab[1] - cl.lab[1], lab[2] - cl.lab[2]);
    const gap = intervalGap(meshF0, meshF1, seg.f0, seg.f1);
    const cost = de + verticalWeight * gap;
    if (cost < bestCost) { bestCost = cost; best = seg; }
  }
  return best;
}

export function sampleForegroundColor(
  rgba: Uint8ClampedArray | Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  fx: number,
  fy: number,
  searchRadius = 12,
): RGB | null {
  if (width < 1 || height < 1) return null;
  const bilinearAt = (cx: number, cy: number): RGB | null => {
    const x0 = clamp(Math.floor(cx), 0, width - 1);
    const y0 = clamp(Math.floor(cy), 0, height - 1);
    const x1 = Math.min(x0 + 1, width - 1);
    const y1 = Math.min(y0 + 1, height - 1);
    const wx = clamp(cx - x0, 0, 1);
    const wy = clamp(cy - y0, 0, 1);
    const pts: Array<[number, number, number]> = [
      [x0, y0, (1 - wx) * (1 - wy)],
      [x1, y0, wx * (1 - wy)],
      [x0, y1, (1 - wx) * wy],
      [x1, y1, wx * wy],
    ];
    let r = 0, g = 0, b = 0, wsum = 0;
    for (const [x, y, wt] of pts) {
      if (wt <= 0 || !mask[y * width + x]) continue;
      const p = (y * width + x) * 4;
      r += rgba[p]! * wt; g += rgba[p + 1]! * wt; b += rgba[p + 2]! * wt;
      wsum += wt;
    }
    if (wsum <= 1e-6) return null;
    return [r / wsum, g / wsum, b / wsum];
  };
  const cx = clamp(fx, 0, width - 1);
  const cy = clamp(fy, 0, height - 1);
  const hit = bilinearAt(cx, cy);
  if (hit) return hit;
  const ix = Math.round(cx);
  const iy = Math.round(cy);
  for (let r = 1; r <= searchRadius; r += 1) {
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = ix + dx;
        const y = iy + dy;
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        if (!mask[y * width + x]) continue;
        const p = (y * width + x) * 4;
        return [rgba[p]!, rgba[p + 1]!, rgba[p + 2]!];
      }
    }
  }
  return null;
}

// ---------- 浏览器内执行部分 ----------

type AnyMat = {
  name?: string;
  color?: { r: number; g: number; b: number; setRGB?: (r: number, g: number, b: number) => unknown; set?: (v: unknown) => unknown };
  map?: AnyTexture | null;
  vertexColors?: boolean;
  needsUpdate?: boolean;
  clone?: () => AnyMat;
};
type AnyTexture = {
  image?: {
    width?: number;
    height?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    videoWidth?: number;
    videoHeight?: number;
  };
  flipY?: boolean;
};
type AnyAttr = {
  count: number;
  itemSize: number;
  array?: ArrayLike<number>;
  getX?: (i: number) => number;
  getY?: (i: number) => number;
  getZ?: (i: number) => number;
  getW?: (i: number) => number;
};
type AnyGeometry = {
  attributes: Record<string, AnyAttr | undefined>;
  clone?: () => AnyGeometry;
  setAttribute?: (name: string, attr: unknown) => void;
};
type AnyBone = { name?: string; matrixWorld?: { elements: ArrayLike<number> } };
type AnyMesh = {
  isMesh?: boolean;
  isSkinnedMesh?: boolean;
  name?: string;
  geometry: AnyGeometry;
  material?: AnyMat | AnyMat[];
  skeleton?: { bones?: AnyBone[] } | null;
  matrixWorld?: { elements: ArrayLike<number> };
  bindMatrix?: { elements: ArrayLike<number> };
  bindMatrixInverse?: { elements: ArrayLike<number> };
  applyBoneTransform?: (index: number, target: unknown) => unknown;
  updateMatrixWorld?: (force?: boolean) => void;
  traverse?: (cb: (obj: AnyNode) => void) => void;
};
type AnyNode = AnyMesh & {
  name?: string;
  children?: AnyNode[];
  parent?: AnyNode | null;
  position?: { x: number; y: number; z: number; set?: (x: number, y: number, z: number) => unknown };
  quaternion?: { x: number; y: number; z: number; w: number; set?: (x: number, y: number, z: number, w: number) => unknown };
  scale?: { x: number; y: number; z: number; set?: (x: number, y: number, z: number) => unknown };
};
type PlainVec = {
  x: number; y: number; z: number; isVector4: false;
  set: (x: number, y: number, z: number) => PlainVec;
  addScaledVector: (v: { x: number; y: number; z: number }, s: number) => PlainVec;
  applyMatrix4: (m: { elements: ArrayLike<number> }) => PlainVec;
};

function makeVec(x = 0, y = 0, z = 0): PlainVec {
  const v: PlainVec = {
    x, y, z, isVector4: false,
    set(nx, ny, nz) { v.x = nx; v.y = ny; v.z = nz; return v; },
    addScaledVector(u, s) { v.x += u.x * s; v.y += u.y * s; v.z += u.z * s; return v; },
    applyMatrix4(m) {
      const e = m.elements;
      const { x: vx, y: vy, z: vz } = v;
      const wv = 1 / (e[3]! * vx + e[7]! * vy + e[11]! * vz + e[15]! || 1);
      v.x = (e[0]! * vx + e[4]! * vy + e[8]! * vz + e[12]!) * wv;
      v.y = (e[1]! * vx + e[5]! * vy + e[9]! * vz + e[13]!) * wv;
      v.z = (e[2]! * vx + e[6]! * vy + e[10]! * vz + e[14]!) * wv;
      return v;
    },
  };
  return v;
}

function attrValue(attr: AnyAttr | undefined, i: number, c: number): number {
  if (!attr) return 0;
  if (c === 0 && attr.getX) return attr.getX(i);
  if (c === 1 && attr.getY) return attr.getY(i);
  if (c === 2 && attr.getZ) return attr.getZ(i);
  if (c === 3 && attr.getW) return attr.getW(i);
  const arr = attr.array;
  return arr ? arr[i * attr.itemSize + c] ?? 0 : 0;
}

type AnimationTrack = NonNullable<NonNullable<GarmentOptions['animations']>[number]['tracks']>[number];

function sampleTrack(track: AnimationTrack, time: number): number[] | undefined {
  const times = track.times;
  const values = track.values;
  if (!times || !values || !times.length) return undefined;
  const size = track.getValueSize ? track.getValueSize() : Math.max(1, Math.round(values.length / times.length));
  if (size <= 0) return undefined;
  const n = times.length;
  if (time <= times[0]!) {
    const out: number[] = [];
    for (let c = 0; c < size; c += 1) out.push(values[c] ?? 0);
    return out;
  }
  if (time >= times[n - 1]!) {
    const out: number[] = [];
    const base = (n - 1) * size;
    for (let c = 0; c < size; c += 1) out.push(values[base + c] ?? 0);
    return out;
  }
  let lo = 0, hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= time) lo = mid; else hi = mid;
  }
  const t0 = times[lo]!, t1 = times[hi]!;
  const a = t1 > t0 ? (time - t0) / (t1 - t0) : 0;
  const out: number[] = [];
  for (let c = 0; c < size; c += 1) {
    const v0 = values[lo * size + c] ?? 0;
    const v1 = values[hi * size + c] ?? 0;
    out.push(v0 + (v1 - v0) * a);
  }
  return out;
}

function poseAtIdle(node: AnyNode, animations: GarmentOptions['animations'], poseTime?: number): void {
  if (!animations || !animations.length || typeof node.traverse !== 'function') return;
  const packed = animations.find((a) => a?.name === 'Character' && Math.abs((a.duration ?? 0) - 18) < 0.5) ?? animations[0]!;
  if (!packed?.tracks?.length) return;
  const time = typeof poseTime === 'number' ? poseTime : packed.name === 'Character' ? 3.2 : 0;
  const byName = new Map<string, AnyNode[]>();
  node.traverse((o) => {
    if (!o?.name) return;
    const list = byName.get(o.name);
    if (list) list.push(o); else byName.set(o.name, [o]);
  });
  for (const track of packed.tracks) {
    const rawName = track?.name ?? '';
    const dot = rawName.lastIndexOf('.');
    if (dot <= 0) continue;
    const nodeName = rawName.slice(0, dot);
    const prop = rawName.slice(dot + 1);
    const targets = byName.get(nodeName);
    if (!targets) continue;
    const v = sampleTrack(track, time);
    if (!v) continue;
    for (const obj of targets) {
      if (prop === 'position' && obj.position && v.length >= 3) {
        if (obj.position.set) obj.position.set(v[0]!, v[1]!, v[2]!);
        else { obj.position.x = v[0]!; obj.position.y = v[1]!; obj.position.z = v[2]!; }
      } else if (prop === 'quaternion' && obj.quaternion && v.length >= 4) {
        const len = Math.hypot(v[0]!, v[1]!, v[2]!, v[3]!) || 1;
        if (obj.quaternion.set) obj.quaternion.set(v[0]! / len, v[1]! / len, v[2]! / len, v[3]! / len);
        else {
          obj.quaternion.x = v[0]! / len; obj.quaternion.y = v[1]! / len;
          obj.quaternion.z = v[2]! / len; obj.quaternion.w = v[3]! / len;
        }
      } else if (prop === 'scale' && obj.scale && v.length >= 3) {
        if (obj.scale.set) obj.scale.set(v[0]!, v[1]!, v[2]!);
        else { obj.scale.x = v[0]!; obj.scale.y = v[1]!; obj.scale.z = v[2]!; }
      }
    }
  }
  node.updateMatrixWorld?.(true);
}

type Snapshot = {
  obj: AnyNode;
  px: number; py: number; pz: number;
  qx: number; qy: number; qz: number; qw: number;
  sx: number; sy: number; sz: number;
};

function snapshotTransforms(node: AnyNode): Snapshot[] {
  const list: Snapshot[] = [];
  node.traverse?.((o) => {
    if (!o.position || !o.quaternion || !o.scale) return;
    list.push({
      obj: o,
      px: o.position.x, py: o.position.y, pz: o.position.z,
      qx: o.quaternion.x, qy: o.quaternion.y, qz: o.quaternion.z, qw: o.quaternion.w,
      sx: o.scale.x, sy: o.scale.y, sz: o.scale.z,
    });
  });
  return list;
}

function restoreTransforms(snaps: Snapshot[], node: AnyNode): void {
  for (const s of snaps) {
    const o = s.obj;
    if (o.position) {
      if (o.position.set) o.position.set(s.px, s.py, s.pz);
      else { o.position.x = s.px; o.position.y = s.py; o.position.z = s.pz; }
    }
    if (o.quaternion) {
      if (o.quaternion.set) o.quaternion.set(s.qx, s.qy, s.qz, s.qw);
      else { o.quaternion.x = s.qx; o.quaternion.y = s.qy; o.quaternion.z = s.qz; o.quaternion.w = s.qw; }
    }
    if (o.scale) {
      if (o.scale.set) o.scale.set(s.sx, s.sy, s.sz);
      else { o.scale.x = s.sx; o.scale.y = s.sy; o.scale.z = s.sz; }
    }
  }
  node.updateMatrixWorld?.(true);
}

type MeshPose = {
  mesh: AnyMesh;
  material: AnyMat;
  name: string;
  isGarment: boolean;
  positions: Float32Array;
  armScores?: Float32Array;
  skinned: boolean;
};

function poseMeshVertices(node: AnyNode, animations: GarmentOptions['animations'], poseTime?: number): MeshPose[] {
  const snaps = snapshotTransforms(node);
  poseAtIdle(node, animations, poseTime);
  const result: MeshPose[] = [];
  node.traverse?.((obj) => {
    if (!obj?.isMesh || !obj.geometry?.attributes) return;
    const mesh = obj as AnyMesh;
    const mat = Array.isArray(mesh.material) ? undefined : mesh.material;
    if (!mat) return;
    const geo = mesh.geometry;
    const pos = geo.attributes.position;
    if (!pos || pos.count < 3) return;
    const positions = new Float32Array(pos.count * 3);
    const armScores = new Float32Array(pos.count);
    const bones = mesh.skeleton?.bones ?? [];
    const boneIsArm = bones.map((b) => isArmBoneName(b?.name));
    const skinIndex = geo.attributes.skinIndex;
    const skinWeight = geo.attributes.skinWeight;
    const skinned = Boolean(mesh.isSkinnedMesh && mesh.applyBoneTransform && skinIndex && skinWeight && bones.length);
    const vec = makeVec();
    const mw = mesh.matrixWorld;
    for (let i = 0; i < pos.count; i += 1) {
      let x = attrValue(pos, i, 0);
      let y = attrValue(pos, i, 1);
      let z = attrValue(pos, i, 2);
      if (skinned) {
        vec.set(x, y, z);
        mesh.applyBoneTransform!(i, vec);
        if (mw) vec.applyMatrix4(mw);
        x = vec.x; y = vec.y; z = vec.z;
        let armW = 0;
        for (let c = 0; c < 4; c += 1) {
          const bi = attrValue(skinIndex, i, c);
          const wt = attrValue(skinWeight, i, c);
          if (wt > 0 && boneIsArm[bi]) armW += wt;
        }
        armScores[i] = armW;
      } else if (mw) {
        vec.set(x, y, z);
        vec.applyMatrix4(mw);
        x = vec.x; y = vec.y; z = vec.z;
      }
      positions[i * 3] = x;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = z;
    }
    result.push({
      mesh,
      material: mat,
      name: mesh.name ?? '',
      isGarment: isGarmentMesh(mesh.name, mat.name),
      positions,
      armScores: skinned ? armScores : undefined,
      skinned,
    });
  });
  restoreTransforms(snaps, node);
  return result;
}

type BinExtent = { min: Float32Array; max: Float32Array };
type PoseProfile = {
  yMin: number;
  yMax: number;
  centerX: number;
  bins: number;
  all: BinExtent;
  torso: BinExtent;
  armL: BinExtent;
  armR: BinExtent;
  sideL: BinExtent;
  sideR: BinExtent;
};

function makeExtent(bins: number): BinExtent {
  const min = new Float32Array(bins);
  const max = new Float32Array(bins);
  min.fill(Infinity);
  max.fill(-Infinity);
  return { min, max };
}

function updateExtent(ext: BinExtent, bin: number, x: number): void {
  if (x < ext.min[bin]!) ext.min[bin] = x;
  if (x > ext.max[bin]!) ext.max[bin] = x;
}

function fillExtent(ext: BinExtent, fallbackMin: number, fallbackMax: number): void {
  const n = ext.min.length;
  let lastMin = fallbackMin, lastMax = fallbackMax;
  for (let i = 0; i < n; i += 1) {
    if (Number.isFinite(ext.min[i]!) && Number.isFinite(ext.max[i]!)) {
      lastMin = ext.min[i]!; lastMax = ext.max[i]!;
    } else {
      ext.min[i] = lastMin; ext.max[i] = lastMax;
    }
  }
  let nextMin = fallbackMin, nextMax = fallbackMax;
  for (let i = n - 1; i >= 0; i -= 1) {
    if (Number.isFinite(ext.min[i]!) && Number.isFinite(ext.max[i]!)) {
      nextMin = ext.min[i]!; nextMax = ext.max[i]!;
    } else {
      ext.min[i] = nextMin; ext.max[i] = nextMax;
    }
  }
}

function buildPoseProfile(meshes: MeshPose[]): PoseProfile | undefined {
  let yMin = Infinity, yMax = -Infinity, xMin = Infinity, xMax = -Infinity;
  for (const mp of meshes) {
    const p = mp.positions;
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i]!, y = p[i + 1]!;
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
      if (x < xMin) xMin = x;
      if (x > xMax) xMax = x;
    }
  }
  if (!Number.isFinite(yMin) || yMax - yMin < 1e-4) return undefined;
  const centerX = (xMin + xMax) / 2;
  const bins = 96;
  const profile: PoseProfile = {
    yMin, yMax, centerX, bins,
    all: makeExtent(bins), torso: makeExtent(bins),
    armL: makeExtent(bins), armR: makeExtent(bins),
    sideL: makeExtent(bins), sideR: makeExtent(bins),
  };
  const span = yMax - yMin;
  for (const mp of meshes) {
    const p = mp.positions;
    const arm = mp.armScores;
    for (let i = 0, v = 0; i < p.length; i += 3, v += 1) {
      const x = p[i]!, y = p[i + 1]!;
      const f = clamp((yMax - y) / span, 0, 0.999999);
      const bin = Math.floor(f * bins);
      updateExtent(profile.all, bin, x);
      const isArm = Boolean(arm && arm[v]! > 0.5);
      if (isArm) {
        if (x < centerX) updateExtent(profile.armL, bin, x);
        else updateExtent(profile.armR, bin, x);
      } else {
        updateExtent(profile.torso, bin, x);
        if (x < centerX) updateExtent(profile.sideL, bin, x);
        else updateExtent(profile.sideR, bin, x);
      }
    }
  }
  fillExtent(profile.all, xMin, xMax);
  fillExtent(profile.torso, xMin, xMax);
  fillExtent(profile.armL, xMin, centerX);
  fillExtent(profile.armR, centerX, xMax);
  fillExtent(profile.sideL, xMin, centerX);
  fillExtent(profile.sideR, centerX, xMax);
  return profile;
}

type TexturePixels = { width: number; height: number; data: Uint8ClampedArray; flipY: boolean };
const textureCache = new WeakMap<object, TexturePixels | null>();

function readTexturePixels(texture: AnyTexture | null | undefined): TexturePixels | null {
  if (!texture) return null;
  if (textureCache.has(texture as object)) return textureCache.get(texture as object) ?? null;
  let out: TexturePixels | null = null;
  try {
    const img = texture.image;
    const w0 = img?.width ?? img?.naturalWidth ?? img?.videoWidth ?? 0;
    const h0 = img?.height ?? img?.naturalHeight ?? img?.videoHeight ?? 0;
    if (typeof document !== 'undefined' && img && w0 > 0 && h0 > 0) {
      const scale = Math.min(1, 1024 / Math.max(w0, h0));
      const cw = Math.max(1, Math.round(w0 * scale));
      const ch = Math.max(1, Math.round(h0 * scale));
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(img as CanvasImageSource, 0, 0, cw, ch);
        const data = ctx.getImageData(0, 0, cw, ch).data;
        out = { width: cw, height: ch, data, flipY: texture.flipY !== false };
      }
    }
  } catch {
    out = null;
  }
  textureCache.set(texture as object, out);
  return out;
}

function textureLinearAt(pixels: TexturePixels, u: number, v: number): RGB {
  const uu = ((u % 1) + 1) % 1;
  const vv = ((v % 1) + 1) % 1;
  const x = clamp(Math.floor(uu * pixels.width), 0, pixels.width - 1);
  const row = pixels.flipY ? 1 - vv : vv;
  const y = clamp(Math.floor(row * pixels.height), 0, pixels.height - 1);
  const p = (y * pixels.width + x) * 4;
  return [srgbToLinear(pixels.data[p]!), srgbToLinear(pixels.data[p + 1]!), srgbToLinear(pixels.data[p + 2]!)];
}

function textureAverageLinear(pixels: TexturePixels): RGB {
  const total = pixels.width * pixels.height;
  const step = Math.max(1, Math.floor(Math.sqrt(total / 4096)));
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = 0; y < pixels.height; y += step) {
    for (let x = 0; x < pixels.width; x += step) {
      const p = (y * pixels.width + x) * 4;
      if (pixels.data[p + 3] === 0) continue;
      r += srgbToLinear(pixels.data[p]!);
      g += srgbToLinear(pixels.data[p + 1]!);
      b += srgbToLinear(pixels.data[p + 2]!);
      n += 1;
    }
  }
  if (!n) return [1, 1, 1];
  return [r / n, g / n, b / n];
}

function materialBaseSrgb(mat: AnyMat): RGB {
  const cr = mat.color?.r ?? 1;
  const cg = mat.color?.g ?? 1;
  const cb = mat.color?.b ?? 1;
  const pix = readTexturePixels(mat.map);
  const avg = pix ? textureAverageLinear(pix) : [1, 1, 1] as RGB;
  return [
    linearToSrgb(cr * avg[0]),
    linearToSrgb(cg * avg[1]),
    linearToSrgb(cb * avg[2]),
  ];
}

async function loadPortraitPixels(dataUrl: string, maxSize: number): Promise<{ width: number; height: number; data: Uint8ClampedArray } | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
  const img = new Image();
  img.decoding = 'async';
  const loaded = new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('portrait load failed'));
  });
  img.src = dataUrl;
  try {
    await loaded;
    if (typeof img.decode === 'function') await img.decode().catch(() => undefined);
  } catch {
    return null;
  }
  const w0 = img.naturalWidth || img.width;
  const h0 = img.naturalHeight || img.height;
  if (!w0 || !h0) return null;
  const scale = Math.min(1, maxSize / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * scale));
  const h = Math.max(1, Math.round(h0 * scale));
  try {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    return { width: w, height: h, data };
  } catch {
    return null;
  }
}

function pickRowRuns(runsByRow: PortraitRun[][], row: number): PortraitRun[] {
  const h = runsByRow.length;
  const r0 = clamp(Math.round(row), 0, h - 1);
  if (runsByRow[r0]?.length) return runsByRow[r0]!;
  for (let d = 1; d <= 6; d += 1) {
    if (runsByRow[r0 - d]?.length) return runsByRow[r0 - d]!;
    if (runsByRow[r0 + d]?.length) return runsByRow[r0 + d]!;
  }
  return [];
}

/** 单张定妆图 → 真实蒙皮人物服饰顶点颜色。缺失/失败返回 applied:false，不改变人物。 */
export async function applyPortraitGarmentDetail(
  node: unknown,
  portraitDataUrl: string | undefined,
  options: GarmentOptions = {},
): Promise<GarmentResult> {
  const empty: GarmentResult = { applied: false, meshes: 0, vertices: 0, segments: 0 };
  if (!portraitDataUrl || typeof portraitDataUrl !== 'string' || !portraitDataUrl.startsWith('data:image/')) {
    return { ...empty, reason: 'missing-portrait' };
  }
  if (!node || typeof node !== 'object') return { ...empty, reason: 'no-node' };
  const root = node as AnyNode;
  const portrait = await loadPortraitPixels(portraitDataUrl, clamp(options.maxImageSize ?? 1536, 256, 4096));
  if (!portrait) return { ...empty, reason: 'portrait-load' };
  const analysis = analyzePortrait(portrait.width, portrait.height, portrait.data, { clusterCount: options.clusterCount });
  if (!analysis.clusters.length || !analysis.segments.length) return { ...empty, reason: 'portrait-analyze' };
  const debugLog: unknown[] = [];
  if (options.debug) {
    debugLog.push({
      clusters: analysis.clusters.map((c) => ({ id: c.id, color: c.color, count: c.count })),
      segments: analysis.segments.map((s) => ({ cluster: s.cluster, y0: s.y0, y1: s.y1, f0: s.f0, f1: s.f1, count: s.count })),
      bbox: analysis.bbox,
    });
  }

  const meshes = poseMeshVertices(root, options.animations, options.poseTime);
  const garments = meshes.filter((m) => m.isGarment);
  if (!garments.length) return { ...empty, reason: 'no-garment' };
  const profile = buildPoseProfile(meshes);
  if (!profile) return { ...empty, reason: 'no-pose' };
  const poseSpan = Math.max(FINITE_MIN, profile.yMax - profile.yMin);

  type MeshPlan = {
    pose: MeshPose;
    segment: PortraitSegment;
    segKey: string;
  };
  const plans: MeshPlan[] = [];
  const groups = new Map<string, { segment: PortraitSegment; yTop: number; yBottom: number }>();
  for (const pose of garments) {
    let mMinY = Infinity, mMaxY = -Infinity;
    for (let i = 1; i < pose.positions.length; i += 3) {
      const y = pose.positions[i]!;
      if (y < mMinY) mMinY = y;
      if (y > mMaxY) mMaxY = y;
    }
    if (!Number.isFinite(mMinY)) continue;
    const f0 = clamp((profile.yMax - mMaxY) / poseSpan, 0, 1);
    const f1 = clamp((profile.yMax - mMinY) / poseSpan, 0, 1);
    const baseSrgb = materialBaseSrgb(pose.material);
    const segment = chooseClusterSegment(analysis, baseSrgb, f0, f1);
    if (!segment) continue;
    const segKey = `${segment.cluster}:${segment.y0}:${segment.y1}`;
    plans.push({ pose, segment, segKey });
    if (options.debug) {
      debugLog.push({ mesh: pose.name, mat: pose.material.name, baseSrgb, f0: +f0.toFixed(3), f1: +f1.toFixed(3), cluster: segment.cluster, segY: [segment.y0, segment.y1], segF: [+segment.f0.toFixed(3), +segment.f1.toFixed(3)], armVerts: pose.armScores ? pose.armScores.reduce((n, w) => n + (w > 0.5 ? 1 : 0), 0) : 0 });
    }
    const group = groups.get(segKey);
    if (!group) groups.set(segKey, { segment, yTop: mMaxY, yBottom: mMinY });
    else {
      if (mMaxY > group.yTop) group.yTop = mMaxY;
      if (mMinY < group.yBottom) group.yBottom = mMinY;
    }
  }
  if (!plans.length) return { ...empty, reason: 'no-match' };

  const prepared: Array<{ mesh: AnyMesh; geometry: AnyGeometry; material: AnyMat; colors: Float32Array; sampled: number }> = [];
  for (let gi = 0; gi < plans.length; gi += 1) {
    const { pose, segment, segKey } = plans[gi]!;
    const group = groups.get(segKey)!;
    const geo = pose.mesh.geometry;
    const posAttr = geo.attributes.position!;
    const uvAttr = geo.attributes.uv;
    const count = posAttr.count;
    const mat = pose.material;
    const colors = new Float32Array(count * 3);
    colors.fill(1);
    const mc: RGB = [mat.color?.r ?? 1, mat.color?.g ?? 1, mat.color?.b ?? 1];
    const texPixels = readTexturePixels(mat.map);
    const texAvg = texPixels ? textureAverageLinear(texPixels) : ([1, 1, 1] as RGB);
    const groupSpan = Math.max(FINITE_MIN, group.yTop - group.yBottom);
    const figSpan = Math.max(FINITE_MIN, segment.y1 - segment.y0);
    let sampled = 0, sampleR = 0, sampleG = 0, sampleB = 0, brightSamples = 0, orangeSamples = 0;
    for (let i = 0; i < count; i += 1) {
      const x = pose.positions[i * 3]!;
      const y = pose.positions[i * 3 + 1]!;
      const f = clamp((profile.yMax - y) / poseSpan, 0, 0.999999);
      const bin = Math.floor(f * (profile.bins - 1));
      const rowF = clamp((group.yTop - y) / groupSpan, 0, 1);
      const rowY = segment.y0 + rowF * figSpan;
      const runs = pickRowRuns(analysis.runsByRow, rowY);
      if (!runs.length) continue;
      const side: -1 | 1 = x < profile.centerX ? -1 : 1;
      const armScore = pose.armScores ? pose.armScores[i]! : 0;
      const isArm = armScore > 0.5;
      let run: PortraitRun | undefined;
      let extent: BinExtent | undefined;
      if (isArm) {
        if (runs.length >= 2) {
          run = side < 0 ? runs[0]! : runs[runs.length - 1]!;
          extent = side < 0 ? profile.armL : profile.armR;
        } else {
          run = runs[0]!;
          extent = profile.all;
        }
      } else if (runs.length === 1) {
        run = runs[0]!;
        extent = profile.torso;
      } else {
        const cx = analysis.bbox.x0 + (analysis.bbox.x1 - analysis.bbox.x0) * 0.5;
        const central = runs.find((r) => cx >= r[0] - 2 && cx <= r[1] + 2);
        if (central) {
          run = central;
          extent = profile.torso;
        } else {
          run = side < 0 ? runs[0]! : runs[runs.length - 1]!;
          extent = side < 0 ? profile.sideL : profile.sideR;
        }
      }
      if (!run || !extent) continue;
      const eMin = extent.min[bin]!;
      const eMax = extent.max[bin]!;
      if (!Number.isFinite(eMin) || !Number.isFinite(eMax) || eMax - eMin < 1e-5) continue;
      const u = clamp((x - eMin) / (eMax - eMin), 0, 1);
      const imgX = run[0] + u * (run[1] - run[0]);
      const rgb = sampleForegroundColor(portrait.data, analysis.mask, portrait.width, portrait.height, imgX, rowY);
      if (!rgb) continue;
      sampleR += rgb[0]; sampleG += rgb[1]; sampleB += rgb[2];
      if (Math.max(rgb[0], rgb[1], rgb[2]) > 170) brightSamples += 1;
      if (rgb[0] > 150 && rgb[0] > rgb[2] * 1.5) orangeSamples += 1;
      const desired: RGB = [srgbToLinear(rgb[0]), srgbToLinear(rgb[1]), srgbToLinear(rgb[2])];
      let orig: RGB;
      if (uvAttr) {
        const uU = attrValue(uvAttr, i, 0);
        const uV = attrValue(uvAttr, i, 1);
        const tex = texPixels ? textureLinearAt(texPixels, uU, uV) : texAvg;
        orig = [tex[0] * mc[0], tex[1] * mc[1], tex[2] * mc[2]];
      } else {
        orig = [texAvg[0] * mc[0], texAvg[1] * mc[1], texAvg[2] * mc[2]];
      }
      colors[i * 3] = clamp(desired[0] / Math.max(orig[0], 0.006), 0, 64);
      colors[i * 3 + 1] = clamp(desired[1] / Math.max(orig[1], 0.006), 0, 64);
      colors[i * 3 + 2] = clamp(desired[2] / Math.max(orig[2], 0.006), 0, 64);
      sampled += 1;
    }
    if (options.debug) {
      debugLog.push({ sampled, meanSrgb: [Math.round(sampleR / Math.max(1, sampled)), Math.round(sampleG / Math.max(1, sampled)), Math.round(sampleB / Math.max(1, sampled))], brightSamples, orangeSamples, mesh: pose.name });
    }
    if (sampled === 0) continue;
    let newGeometry: AnyGeometry = geo;
    try {
      if (typeof geo.clone === 'function') newGeometry = geo.clone();
      const template = geo.attributes.normal ?? geo.attributes.position;
      if (!template || typeof template.constructor !== 'function' || typeof newGeometry.setAttribute !== 'function') continue;
      const AttrCtor = template.constructor as new (array: ArrayLike<number>, itemSize: number) => unknown;
      const colorAttr = new AttrCtor(colors, 3);
      newGeometry.setAttribute('color', colorAttr);
      if (!newGeometry.attributes.color) continue;
    } catch {
      continue;
    }
    let newMaterial: AnyMat = mat;
    try {
      if (typeof mat.clone === 'function') newMaterial = mat.clone();
      newMaterial.vertexColors = true;
      newMaterial.needsUpdate = true;
    } catch {
      continue;
    }
    prepared.push({ mesh: pose.mesh, geometry: newGeometry, material: newMaterial, colors, sampled });
  }
  if (!prepared.length) return { ...empty, reason: 'no-applied' };
  let vertices = 0;
  for (const item of prepared) {
    item.mesh.geometry = item.geometry;
    item.mesh.material = item.material;
    vertices += item.sampled;
  }
  return {
    applied: true,
    meshes: prepared.length,
    vertices,
    segments: new Set(plans.map((p) => p.segKey)).size,
    ...(options.debug ? { debug: debugLog } : {}),
  };
}
