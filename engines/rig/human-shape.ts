// 通用人形拟合前的轮廓核对：只按顶点在各高度的横向分布判断，不按名称、顶点数或哈希特判。
// 只拒绝缺少人体截面、上下等宽或外形过于规整的几何；不要求腿缝，兼容裙摆、大头卡通与各种站姿。
const SLICES = 20;
const WIDE_RATIO = 0.04;
const MIN_WIDE = 15;
const UNIFORM_RATIO = 0.22;
const SMOOTH_STEP = 0.28;
const BULGE_TOL = 0.06;
const CENTRAL_MIN = 5;
const CENTRAL_MAX = 14;

/** 返回拒绝原因；几何正常或应交由 fitBiped 自行校验的退化输入返回 null。 */
export function nonHumanReason(position: Float32Array): string | null {
  if (!(position instanceof Float32Array) || position.length < 3 || position.length % 3 !== 0) return null;
  let minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < position.length; i += 3) {
    const x = position[i], y = position[i + 1], z = position[i + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const height = maxY - minY;
  if (!(height > 0)) return null;

  const low = new Float64Array(SLICES).fill(Infinity);
  const high = new Float64Array(SLICES).fill(-Infinity);
  for (let i = 0; i < position.length; i += 3) {
    const layer = Math.min(SLICES - 1, Math.floor((position[i + 1] - minY) / height * SLICES));
    const x = position[i];
    if (x < low[layer]) low[layer] = x;
    if (x > high[layer]) high[layer] = x;
  }
  const widths = new Float64Array(SLICES);
  let maxWidth = 0, minWidth = Infinity;
  for (let l = 0; l < SLICES; l++) {
    const width = high[l] >= low[l] ? high[l] - low[l] : 0;
    widths[l] = width;
    if (width > maxWidth) maxWidth = width;
    if (width < minWidth) minWidth = width;
  }
  if (!(maxWidth > 0)) return '模型没有可辨识的横向轮廓，请换一张完整直立人形图或模型后重试。';

  let covered = 0;
  for (let l = 0; l < SLICES; l++) if (widths[l] > WIDE_RATIO * height) covered++;
  if (covered < MIN_WIDE) {
    return '模型多数高度缺少完整的横向截面，轮廓不像全身人形（可能是瓶罐、剃须刀片或碎片）。请换一张人物完整入镜、四肢清晰的全身图或模型后重试。';
  }
  if (maxWidth - minWidth < UNIFORM_RATIO * maxWidth) {
    return '模型上下宽度几乎不变，像方盒或圆柱，缺少头颈、肩臂与腰腿的轮廓变化。请换一张完整直立人形图或模型后重试。';
  }

  let step = 0;
  for (let l = 1; l < SLICES; l++) {
    const diff = Math.abs(widths[l] - widths[l - 1]);
    if (diff > step) step = diff;
  }
  const tol = BULGE_TOL * maxWidth;
  if (step > SMOOTH_STEP * maxWidth) return null;

  let nondec = true, noninc = true, peakSoFar = -Infinity, lowSoFar = Infinity;
  for (let l = 0; l < SLICES; l++) {
    const w = widths[l];
    if (w < peakSoFar - tol) nondec = false;
    if (w > lowSoFar + tol) noninc = false;
    if (w > peakSoFar) peakSoFar = w;
    if (w < lowSoFar) lowSoFar = w;
  }
  let peak = CENTRAL_MIN;
  for (let l = CENTRAL_MIN; l <= CENTRAL_MAX; l++) if (widths[l] > widths[peak]) peak = l;
  let bulge = widths[peak] >= 0.94 * maxWidth;
  if (bulge) {
    let top = -Infinity;
    for (let l = 0; l <= peak; l++) {
      if (widths[l] < top - tol) { bulge = false; break; }
      if (widths[l] > top) top = widths[l];
    }
  }
  if (bulge) {
    let bottom = Infinity;
    for (let l = peak; l < SLICES; l++) {
      if (widths[l] > bottom + tol) { bulge = false; break; }
      if (widths[l] < bottom) bottom = widths[l];
    }
  }
  if (nondec || noninc || bulge) {
    return '模型外轮廓过于平滑规整，接近球体、椭球、圆柱或锥体，缺少头颈、肩臂与腰腿的起伏。请换一张完整直立人形图或模型后重试。';
  }
  return null;
}
