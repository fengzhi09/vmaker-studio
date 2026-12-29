import type { CharacterDesign } from '@vmaker/shared';
import { runProcess, sniffImage } from './media-files.js';
import { StoreError } from './store.js';

export const MAX_REFERENCE_BYTES = 4 * 1024 * 1024;
const SHEET_INPUT = [
  '-protocol_whitelist', 'pipe', '-noautorotate', '-threads', '2', '-f', 'jpeg_pipe', '-i', 'pipe:0',
];
const PORTRAIT_SIZE = '704x812';
const PORTRAIT_PAD = 'color=0xe9e9e9';

function pngSize(input: Buffer) {
  if (input.length >= 24 && sniffImage(input) === 'png') return input.readUInt32BE(16) + 'x' + input.readUInt32BE(20);
}

// 每张参考图只取一帧，去掉来源元数据。失败时绝不能退回未裁剪的原图。
async function renderPng(size: string, source: string[], filters: string[], signal: AbortSignal, input?: Buffer) {
  const result = await runProcess('ffmpeg', [
    '-nostdin', '-v', 'error', '-filter_threads', '2', ...source,
    '-vf', filters.join(','), '-frames:v', '1', '-map_metadata', '-1',
    '-threads', '2', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
  ], { input, signal, maxStdout: MAX_REFERENCE_BYTES, timeoutMs: 15000, label: '制作人物参考图' });
  if (result.exitCode !== 0 || result.overflow || result.timedOut || result.stderr || pngSize(result.stdout) !== size) {
    throw new StoreError('SHEET_UNAVAILABLE', '人物参考图处理失败，请检查本机 FFmpeg。未发送请求，不计费。');
  }
  return result.stdout;
}

export function designGrid(input: Buffer, signal: AbortSignal) {
  if (pngSize(input) !== '2560x1664') {
    throw new StoreError('SHEET_UNAVAILABLE', '人物排版模板尺寸不符，未发送生成请求。');
  }
  // 原模板的竖线宽 2 像素，四个动作格的标题结束于 y=43，底部标签始于 y=603。
  const cells = [[1097, 1461], [1463, 1827], [1829, 2192], [2194, 2558]];
  const masks = cells.map(([left, end]) => `drawbox=${left}:44:${end - left}:559:c=0xf5f3ed:t=fill`);
  return renderPng('2560x1664', ['-f', 'png_pipe', '-i', 'pipe:0'], ['format=rgb24', ...masks], signal, input);
}

type Dimension = number | string;

function portraitFilters(left: Dimension, top: Dimension, width: Dimension, height: Dimension, aspect: number) {
  const wide = aspect > 704 / 812;
  const fittedWidth = wide ? 704 : Math.round(812 * aspect);
  const fittedHeight = wide ? Math.round(704 / aspect) : 812;
  const x = Math.floor((704 - fittedWidth) / 2);
  const y = Math.floor((812 - fittedHeight) / 2);
  return [
    'format=rgb24',
    `crop=${width}:${height}:${left}:${top}`,
    `scale=${fittedWidth}:${fittedHeight}`,
    `pad=w=704:h=812:x=${x}:y=${y}:${PORTRAIT_PAD}`,
  ];
}

function atlasPortrait() {
  // 18 × 7 等分，第 1 行第 4 格是 0° 正脸。四边内收 1% 避开格边和邻格渗出。
  const cellWidth = 5120 / 18;
  const cellHeight = 3328 / 7;
  const insetX = Math.ceil(cellWidth * 0.01);
  const insetY = Math.ceil(cellHeight * 0.01);
  const left = Math.ceil(cellWidth * 3) + insetX;
  const top = insetY;
  const width = Math.floor(cellWidth * 4) - insetX - left;
  const height = Math.floor(cellHeight) - insetY - top;
  return portraitFilters(left, top, width, height, width / height);
}

function legacyPortrait() {
  // 1152 × 864 的第 1 行第 4 格；5120 × 3328 与 4096 × 3072 都按整图尺寸等比换算裁切，保留原 4:3 比例。
  const [baseWidth, baseHeight] = [1152, 864];
  const cell = (1133 - 48) / 12;
  const leftBase = 48 + 3 * cell;
  const topBase = 74;
  const rightBase = 48 + 4 * cell;
  const bottomBase = 177;
  const scaleX = 5120 / baseWidth;
  const scaleY = 3328 / baseHeight;
  const sampleWidth = Math.floor(rightBase * scaleX) - Math.ceil(leftBase * scaleX);
  const sampleHeight = Math.floor(bottomBase * scaleY) - Math.ceil(topBase * scaleY);
  const left = `ceil(${leftBase}*iw/${baseWidth})`;
  const top = `ceil(${topBase}*ih/${baseHeight})`;
  const width = `floor(${rightBase}*iw/${baseWidth})-${left}`;
  const height = `floor(${bottomBase}*ih/${baseHeight})-${top}`;
  return portraitFilters(left, top, width, height, (sampleWidth / scaleX) / (sampleHeight / scaleY));
}

export function frontPortrait(sheet: Buffer, signal: AbortSignal, layout?: CharacterDesign['layout']) {
  // 默认 5120 × 3328 设计图的第二排第七格为闭口正脸，向内收边避开分隔线和角度标签。
  const filters = !layout
    ? ['crop=704:812:4400:1392']
    : layout === 'atlas126' ? atlasPortrait() : legacyPortrait();
  return renderPng(PORTRAIT_SIZE, SHEET_INPUT, filters, signal, sheet);
}

export function studyGrid(rows: 3 | 4 | 5, signal: AbortSignal) {
  // 按成图的 3/8 绘制，1920 和上区高度 960 都可整除所有行列数。
  const rules: string[] = [];
  const line = (x: number, y: number, w: number, h: number) =>
    rules.push(`drawbox=${x}:${y}:${w}:${h}:c=0xb8b2a8:t=fill`);
  for (let i = 1; i < 24; i++) line(i * 80 - 1, 0, 2, 960);
  for (let i = 1; i <= rows; i++) line(0, i * 960 / rows - 1, 1920, 2);
  for (let i = 1; i < rows; i++) line(i * 1920 / rows - 1, 960, 2, 288);
  return renderPng('1920x1248', ['-f', 'lavfi', '-i', 'color=0xf9f8f5:s=1920x1248'], ['format=rgb24', ...rules], signal);
}
