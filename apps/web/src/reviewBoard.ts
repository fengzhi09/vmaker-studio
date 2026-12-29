import type { CharacterDesign } from '@vmaker/shared';
import { normalizeOutfit, type PanoramaLayout } from './characterDesign';
import { groupsFor, type Group, type Rect } from './AtlasPreview';

export type ReviewCell = { frame: number; angle: 0 | 90; row: number; col: number };
export type ReferenceSection = { title: string; rect: Rect };
export type ReviewBoard = { frames: number[]; board: string; reference?: string; poses?: number[][] };
export type ReviewRender = (index: number, angle: number) => void | number[] | Promise<void>;

export const REVIEW_COLUMNS = 4;
const MAX_SAMPLES = 12;
const CELL_WIDTH = 400;
const CELL_HEIGHT = 320;
const HEADER_HEIGHT = 30;
const CELL_PAD = 6;
const BOARD_BG = '#0a0f15';
const CELL_BG = '#111a24';
const IMAGE_BG = '#090d12';
const JPEG_PREFIX = 'data:image/jpeg;base64,';
const MAX_REQUEST_CHARS = 6 * 1024 * 1024;
const REQUEST_OVERHEAD = 4096;
const BOARD_MAX_CHARS = 3.5 * 1024 * 1024;
const REFERENCE_MAX_CHARS = 1.5 * 1024 * 1024;
const CLOSEUP_WIDTH = 1600;
const CLOSEUP_HEIGHT = 1280;
const HAND_CROP_RATIO = .36;
const CLOSEUP_ROWS = 2;

export type ReviewHandPoint = { x: number; y: number };
export type ReviewHandMark = {
  width: number;
  height: number;
  left: ReviewHandPoint | null;
  right: ReviewHandPoint | null;
  near: 'left' | 'right';
};
declare global {
  interface Window {
    reviewHands?: (canvas: HTMLCanvasElement) => ReviewHandMark | undefined;
  }
}
export type HandPlanCell = {
  frame: number;
  angle: 0 | 90;
  side: 'L' | 'R' | 'near';
  row: 0 | 1;
  col: number;
};

// 基本款 7 × 3 设计图：与建模源码 textile.py、character-guides.ts 的取样区一致。
const BASIC_SHEET_WIDTH = 5120;
const BASIC_SHEET_HEIGHT = 3328;
const BASIC_PANEL_Y = 132 / BASIC_SHEET_HEIGHT;
const BASIC_PANEL_H = 1060 / BASIC_SHEET_HEIGHT;
const BASIC_FACE: Rect = {
  x: 4400 / BASIC_SHEET_WIDTH, y: 1392 / BASIC_SHEET_HEIGHT,
  w: 704 / BASIC_SHEET_WIDTH, h: 812 / BASIC_SHEET_HEIGHT,
};
// textile.py 的 look 1…4 对应第 2、4、5、6 列（0 起），即三视图背面与递物、跑步、蹲身格。
const BASIC_OUTFIT_COLUMNS = [2, 4, 5, 6] as const;

function abortError() {
  const error = new Error('审查采样已取消');
  error.name = 'AbortError';
  return error;
}

function abortIf(signal: AbortSignal) {
  if (signal.aborted) throw abortError();
}

function yieldTask() {
  return new Promise<void>(resolve => setTimeout(resolve, 0));
}

function sortedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedValue);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = sortedValue(record[key]);
    return sorted;
  }
  return value;
}

/** 对动作计划、服装造型等内容生成短版本指纹，不把大纹理写入存储键。 */
export function contentRevision(...values: unknown[]): string {
  let text: string;
  try {
    text = JSON.stringify(sortedValue(values)) ?? '';
  } catch {
    text = String(values);
  }
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** 只有全部 0° 抽帧都返回 9 个有限数字时才附带骨骼姿态。 */
export function collectReviewPoses(values: readonly unknown[]): number[][] | undefined {
  if (!values.length) return;
  const poses: number[][] = [];
  for (const value of values) {
    if (!Array.isArray(value) || value.length !== 9) return;
    const row: number[] = [];
    for (const item of value) {
      if (typeof item !== 'number' || !Number.isFinite(item)) return;
      row.push(item);
    }
    poses.push(row);
  }
  return poses;
}

// 1 起帧号，含首尾；短于 12 帧全部取。步态动作错开等距间隔，另取一组相邻帧检查连续性。
// emphasis 为明确异常帧：在不突破 12 帧上限的前提下优先纳入异常帧及其前后相邻帧。
export function pickReviewFrames(count: number, label = '', emphasis: readonly number[] = []): number[] {
  if (!Number.isInteger(count) || count <= 0) throw new Error('帧数必须是正整数。');
  if (count <= MAX_SAMPLES) return Array.from({ length: count }, (_, index) => index + 1);
  const last = count - 1;
  const step = last / 10;
  const loop = /跑|奔跑|慢跑|疾跑|行走|走路|骑|run|jog|sprint|walk|ride/i.test(label);
  const fractions = [0, 0.17, -0.11, 0.09, -0.19, 0.13, -0.07, 0.21, -0.15, 0.05, 0];
  let indices = Array.from({ length: 11 }, (_, i) => {
    const base = i * step;
    const shifted = loop && step >= 6 && i > 0 && i < 10 ? base + fractions[i] * step : base;
    return Math.min(last, Math.max(0, Math.round(shifted)));
  });
  indices[0] = 0;
  indices[10] = last;
  let increasing = true;
  for (let i = 1; i < indices.length; i++) {
    if (indices[i] <= indices[i - 1]) { increasing = false; break; }
  }
  if (!increasing) indices = Array.from({ length: 11 }, (_, i) => Math.round(i * last / 10));
  const chosen = new Set(indices.map(index => index + 1));
  const middle = indices[5] + 1;
  for (const frame of [middle - 1, middle + 1]) {
    if (frame >= 1 && frame <= count && !chosen.has(frame)) { chosen.add(frame); break; }
  }
  for (let offset = 1; offset < count && chosen.size < MAX_SAMPLES; offset++) {
    for (const frame of [middle - offset, middle + offset]) {
      if (frame >= 1 && frame <= count && !chosen.has(frame)) {
        chosen.add(frame);
        if (chosen.size === MAX_SAMPLES) break;
      }
    }
  }
  const base = [...chosen].sort((a, b) => a - b);
  const targets = [...new Set(emphasis
    .filter(frame => Number.isInteger(frame) && frame >= 1 && frame <= count))]
    .sort((a, b) => a - b)
    .slice(0, MAX_SAMPLES);
  if (!targets.length) return base;
  const picked = new Set<number>(targets);
  const add = (frame: number) => {
    if (frame >= 1 && frame <= count && picked.size < MAX_SAMPLES) picked.add(frame);
  };
  for (const frame of targets) {
    add(frame - 1);
    add(frame + 1);
  }
  add(1);
  add(count);
  for (const frame of base) add(frame);
  for (let offset = 1; picked.size < MAX_SAMPLES && offset < count; offset++) {
    for (const anchor of targets) {
      add(anchor - offset);
      add(anchor + offset);
    }
    add(1 + offset);
    add(count - offset);
  }
  return [...picked].sort((a, b) => a - b);
}

export function reviewPlacements(frames: number[]) {
  const cells: ReviewCell[] = [];
  frames.forEach((frame, index) => {
    cells.push({ frame, angle: 0, row: Math.floor(index / REVIEW_COLUMNS), col: index % REVIEW_COLUMNS });
  });
  frames.forEach((frame, index) => {
    const position = frames.length + index;
    cells.push({ frame, angle: 90, row: Math.floor(position / REVIEW_COLUMNS), col: position % REVIEW_COLUMNS });
  });
  return { columns: REVIEW_COLUMNS, rows: Math.ceil(cells.length / REVIEW_COLUMNS), cells };
}

// 从已采样帧中取开头、中间两个和后段四个不同代表时刻。
export function pickHandMoments(frames: readonly number[]): number[] {
  const unique = [...new Set(frames)];
  if (unique.length <= 4) return unique;
  const last = unique.length - 1;
  const indices = [0, Math.round(last / 3), Math.round(last * 2 / 3), last];
  return [...new Set(indices)].map(index => unique[index]);
}

// 上行 0° 双手交替取单侧，下行 90° 取靠镜头手；每列是一个真实帧号。
export function handCloseupPlan(frames: readonly number[]): HandPlanCell[] {
  const moments = pickHandMoments(frames);
  const front: HandPlanCell[] = moments.map((frame, col) => ({
    frame, angle: 0, side: col % 2 === 0 ? 'L' : 'R', row: 0, col,
  }));
  const side: HandPlanCell[] = moments.map((frame, col) => ({
    frame, angle: 90, side: 'near', row: 1, col,
  }));
  return [...front, ...side];
}

export function handCloseupLabel(frame: number, angle: 0 | 90, side: 'L' | 'R'): string {
  return '手部 ' + side + (angle === 90 ? ' 靠镜头' : '') + ' · ' + angle + '° · F' + frame;
}

export function handCropSize(width: number, height: number): number {
  return Math.max(1, Math.round(Math.min(width, height) * HAND_CROP_RATIO));
}

// 以手腕为中心裁切正方形局部；手腕超出画面或坐标无效时不生成，靠近边缘时保留居中裁切框并裁掉越界部分。
export function handCropBox(point: ReviewHandPoint, width: number, height: number, size: number): { x: number; y: number; size: number } | undefined {
  if (![point.x, point.y, width, height, size].every(Number.isFinite)) return;
  if (width <= 0 || height <= 0 || size <= 0) return;
  if (point.x < 0 || point.x > width || point.y < 0 || point.y > height) return;
  return { x: Math.round(point.x - size / 2), y: Math.round(point.y - size / 2), size };
}

function cleanGroupLabel(label: string) {
  return label.replace(/（[^）]*）/g, '').trim();
}

const baseGroupIds = new Set(['a-r1-turn', 'a-r1-face', 'l-r1-turn', 'l-r1-face']);

export function matchActionGroup(label: string, layout?: PanoramaLayout): Group | undefined {
  if (!layout) return undefined;
  const text = label.trim().toLowerCase();
  if (!text) return undefined;
  const groups = groupsFor(layout).filter(group => !baseGroupIds.has(group.id) && !/-outfit-/.test(group.id));
  const aliases: [RegExp, string[]][] = [
    [/下蹲|蹲|squat|crouch/i, ['下蹲']],
    [/递物|递|offer|hand.?over/i, ['递物']],
    [/抱书|慢跑|jog/i, ['抱书慢跑']],
    [/疾跑|冲刺|sprint/i, ['疾跑']],
    [/跑步|奔跑|跑|run/i, ['疾跑', '抱书慢跑']],
    [/抬手|举手|挥手|招呼|raise|wave/i, ['手臂动作']],
    [/书架|shelf/i, ['书架取物']],
    [/桌面|桌子|table/i, ['桌面取物']],
    [/坐地|ground/i, ['坐地']],
    [/侧面坐|坐姿.*侧|sit.?side/i, ['侧面坐姿']],
    [/坐姿|坐|sit/i, ['正面坐姿', '侧面坐姿']],
    [/撑臂|撑|prop/i, ['撑臂']],
    [/转腰|扭腰|twist/i, ['转腰']],
    [/起身|站起|rise/i, ['起身']],
    [/理衣|整理衣|cloth/i, ['理衣']],
    [/转身|turn/i, ['转身']],
    [/手势|gesture/i, ['手势']],
    [/手臂|arm/i, ['手臂动作']],
  ];
  for (const [pattern, targets] of aliases) {
    if (!pattern.test(text)) continue;
    for (const target of targets) {
      const found = groups.find(group => cleanGroupLabel(group.label).includes(target));
      if (found) return found;
    }
  }
  return groups.find(group => {
    const base = cleanGroupLabel(group.label).toLowerCase();
    return !!base && (text.includes(base) || base.includes(text));
  });
}

function basicPanel(column: number): Rect {
  return { x: column / 7, y: BASIC_PANEL_Y, w: 1 / 7, h: BASIC_PANEL_H };
}

function matchBasicAction(label: string): { column: number; name: string } | undefined {
  const text = label.trim().toLowerCase();
  if (!text) return undefined;
  const aliases: [RegExp, number, string][] = [
    [/下蹲|蹲|squat|crouch/i, 6, '蹲身'],
    [/递物|递|offer|hand.?over/i, 4, '递物'],
    [/跑步|奔跑|跑|慢跑|疾跑|sprint|jog|run/i, 5, '跑步'],
    [/抬手|举手|挥手|招呼|raise|wave/i, 3, '抬手'],
  ];
  for (const [pattern, column, name] of aliases) {
    if (pattern.test(text)) return { column, name };
  }
  return undefined;
}

function sameRect(a: Rect, b: Rect) {
  return Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6
    && Math.abs(a.w - b.w) < 1e-6 && Math.abs(a.h - b.h) < 1e-6;
}

export function reviewReferenceSections(design: CharacterDesign, label: string): ReferenceSection[] {
  const layout: PanoramaLayout | undefined = design.layout === 'atlas126' || design.layout === 'legacy108'
    ? design.layout : undefined;
  const sections: ReferenceSection[] = [];
  if (!layout) {
    sections.push({ title: '正侧背', rect: { x: 0, y: BASIC_PANEL_Y, w: 3 / 7, h: BASIC_PANEL_H } });
    sections.push({ title: '人脸', rect: { ...BASIC_FACE } });
    const look = design.look >= 1 && design.look <= 4 ? design.look : 1;
    if (look > 1) sections.push({ title: '当前服装', rect: basicPanel(BASIC_OUTFIT_COLUMNS[look - 1]) });
    const action = matchBasicAction(label);
    if (action) sections.push({ title: '动作组 · ' + action.name, rect: basicPanel(action.column) });
  } else {
    const groups = groupsFor(layout);
    const prefix = layout === 'atlas126' ? 'a' : 'l';
    const turn = groups.find(group => group.id === prefix + '-r1-turn');
    const face = groups.find(group => group.id === prefix + '-r1-face');
    if (turn) sections.push({ title: '正侧背', rect: turn.rect });
    if (face) sections.push({ title: '人脸', rect: face.rect });
    const outfit = normalizeOutfit(layout, design.outfit);
    if (outfit > 0) {
      const group = groups.find(item => item.id === prefix + '-outfit-' + outfit);
      if (group) sections.push({ title: '当前服装', rect: group.rect });
    }
    const action = matchActionGroup(label, layout);
    if (action) sections.push({ title: '动作组 · ' + cleanGroupLabel(action.label), rect: action.rect });
  }
  const unique: ReferenceSection[] = [];
  for (const section of sections) {
    const existing = unique.find(item => sameRect(item.rect, section.rect));
    if (existing) {
      if (!existing.title.includes(section.title)) existing.title += ' / ' + section.title;
    } else unique.push({ ...section, rect: { ...section.rect } });
  }
  return unique;
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let clipped = text;
  while (clipped.length > 1 && ctx.measureText(clipped + '…').width > maxWidth) clipped = clipped.slice(0, -1);
  return clipped + '…';
}

function encodeJpeg(canvas: HTMLCanvasElement, maxChars: number, kind: string, signal: AbortSignal) {
  abortIf(signal);
  let overflow = false;
  for (const quality of [.92, .86, .8, .74, .68, .62, .56, .5, .44, .38, .32, .26, .2]) {
    abortIf(signal);
    const url = canvas.toDataURL('image/jpeg', quality);
    if (!url.startsWith(JPEG_PREFIX)) continue;
    const encoded = url.slice(JPEG_PREFIX.length);
    if (!encoded) continue;
    if (encoded.length <= maxChars) return encoded;
    overflow = true;
  }
  throw new Error(overflow ? kind + '压缩后仍超过大小限制。' : kind + '无法编码为 JPEG。');
}

function canvasHasContent(probe: HTMLCanvasElement, ctx: CanvasRenderingContext2D, source: HTMLCanvasElement) {
  if (source.width <= 0 || source.height <= 0) return false;
  const scale = Math.min(1, 96 / Math.max(source.width, source.height));
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  if (probe.width !== width) probe.width = width;
  if (probe.height !== height) probe.height = height;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);
  const { data } = ctx.getImageData(0, 0, width, height);
  let opaque = 0;
  let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0, minA = 255, maxA = 0;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha <= 8) continue;
    opaque++;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    if (g < minG) minG = g;
    if (g > maxG) maxG = g;
    if (b < minB) minB = b;
    if (b > maxB) maxB = b;
    if (alpha < minA) minA = alpha;
    if (alpha > maxA) maxA = alpha;
  }
  if (!opaque) return false;
  return Math.max(maxR - minR, maxG - minG, maxB - minB, maxA - minA) > 2;
}

function drawCell(ctx: CanvasRenderingContext2D, source: HTMLCanvasElement, x: number, y: number, frame: number, angle: 0 | 90, title?: string) {
  ctx.fillStyle = CELL_BG;
  ctx.fillRect(x, y, CELL_WIDTH, CELL_HEIGHT);
  ctx.fillStyle = IMAGE_BG;
  ctx.fillRect(x, y + HEADER_HEIGHT, CELL_WIDTH, CELL_HEIGHT - HEADER_HEIGHT);
  const maxWidth = CELL_WIDTH - CELL_PAD * 2;
  const maxHeight = CELL_HEIGHT - HEADER_HEIGHT - CELL_PAD * 2;
  const scale = Math.min(maxWidth / source.width, maxHeight / source.height);
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  const left = x + Math.round((CELL_WIDTH - width) / 2);
  const top = y + HEADER_HEIGHT + Math.round((CELL_HEIGHT - HEADER_HEIGHT - height) / 2);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, left, top, width, height);
  ctx.fillStyle = CELL_BG;
  ctx.fillRect(x, y, CELL_WIDTH, HEADER_HEIGHT);
  ctx.font = '700 18px system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = angle === 0 ? '#b7ddff' : '#ffd596';
  ctx.fillText(fitText(ctx, title ?? 'F' + frame + ' · ' + angle + '°', CELL_WIDTH - 24), x + 12, y + HEADER_HEIGHT / 2 + 1);
  ctx.strokeStyle = '#263443';
  ctx.lineWidth = 1;
  ctx.strokeRect(x + .5, y + .5, CELL_WIDTH - 1, CELL_HEIGHT - 1);
}

async function renderReference(image: ImageBitmap, sections: ReferenceSection[], signal: AbortSignal) {
  const margin = 18;
  const gap = 12;
  const header = 34;
  const maxWidth = 1200;
  const maxHeight = 520;
  const placed = sections.map(section => {
    const cropWidth = Math.max(1, section.rect.w * image.width);
    const cropHeight = Math.max(1, section.rect.h * image.height);
    const aspect = cropWidth / cropHeight;
    const width = Math.max(1, Math.min(maxWidth, Math.round(maxHeight * aspect)));
    const height = Math.max(1, Math.round(width / aspect));
    return { section, width, height };
  });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(...placed.map(item => item.width)) + margin * 2;
  canvas.height = margin * 2 + placed.reduce((sum, item) => sum + header + item.height, 0) + gap * (placed.length - 1);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建参考图画布。');
  ctx.fillStyle = '#111821';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  let y = margin;
  for (const item of placed) {
    abortIf(signal);
    const x = Math.round((canvas.width - item.width) / 2);
    ctx.fillStyle = '#182433';
    ctx.fillRect(x, y, item.width, header);
    ctx.font = '600 18px system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#e8f1fb';
    ctx.fillText(fitText(ctx, item.section.title, item.width - 16), x + 8, y + header / 2 + 1);
    y += header;
    const sx = Math.max(0, Math.min(image.width - 1, Math.round(item.section.rect.x * image.width)));
    const sy = Math.max(0, Math.min(image.height - 1, Math.round(item.section.rect.y * image.height)));
    const sw = Math.max(1, Math.min(image.width - sx, Math.round(item.section.rect.w * image.width)));
    const sh = Math.max(1, Math.min(image.height - sy, Math.round(item.section.rect.h * image.height)));
    ctx.drawImage(image, sx, sy, sw, sh, x, y, item.width, item.height);
    ctx.strokeStyle = '#2b3949';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + .5, y + .5, item.width - 1, item.height - 1);
    y += item.height + gap;
    await yieldTask();
  }
  abortIf(signal);
  return encodeJpeg(canvas, REFERENCE_MAX_CHARS, '参考图', signal);
}

async function loadSheet(design: CharacterDesign, signal: AbortSignal) {
  abortIf(signal);
  const response = await fetch('/media/' + design.sheet + '.jpg', { signal, credentials: 'same-origin' });
  if (!response.ok) throw new Error('无法读取人物设计图，未生成审查参考图。');
  const blob = await response.blob();
  abortIf(signal);
  if (!blob.size) throw new Error('人物设计图为空，未生成审查参考图。');
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(blob);
  } catch {
    if (signal.aborted) throw abortError();
    throw new Error('无法解析人物设计图，未生成审查参考图。');
  }
  if (signal.aborted) {
    image.close();
    throw abortError();
  }
  return image;
}

type HandCrop = { canvas: HTMLCanvasElement; frame: number; angle: 0 | 90; row: number; col: number; label: string };

// 只对识别出骨架的 openCharacter 人物临时提高画布分辨率重绘真实帧，读取手腕像素裁出近景；任一步不可用则整体不追加。
async function drawHandCloseups(
  canvas: HTMLCanvasElement,
  render: ReviewRender,
  frames: readonly number[],
  probe: HTMLCanvasElement,
  probeCtx: CanvasRenderingContext2D,
  signal: AbortSignal,
): Promise<HandCrop[] | undefined> {
  const read = typeof window === 'undefined' ? undefined : window.reviewHands;
  if (typeof read !== 'function') return;
  const plan = handCloseupPlan(frames);
  if (!plan.length) return;
  const originalWidth = canvas.width;
  const originalHeight = canvas.height;
  const size = handCropSize(CLOSEUP_WIDTH, CLOSEUP_HEIGHT);
  const crops: HandCrop[] = [];
  try {
    canvas.width = CLOSEUP_WIDTH;
    canvas.height = CLOSEUP_HEIGHT;
    for (const cell of plan) {
      await yieldTask();
      abortIf(signal);
      await render(cell.frame - 1, cell.angle);
      abortIf(signal);
      const mark = read(canvas);
      if (!mark || mark.width !== CLOSEUP_WIDTH || mark.height !== CLOSEUP_HEIGHT) return;
      const side = cell.side === 'near' ? (mark.near === 'left' ? 'L' : 'R') : cell.side;
      const point = mark[side === 'L' ? 'left' : 'right'];
      if (!point) return;
      const box = handCropBox(point, CLOSEUP_WIDTH, CLOSEUP_HEIGHT, size);
      if (!box) return;
      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = size;
      cropCanvas.height = size;
      const cropCtx = cropCanvas.getContext('2d');
      if (!cropCtx) return;
      const sx = Math.max(0, box.x), sy = Math.max(0, box.y);
      const ex = Math.min(CLOSEUP_WIDTH, box.x + box.size), ey = Math.min(CLOSEUP_HEIGHT, box.y + box.size);
      if (ex <= sx || ey <= sy) return;
      cropCtx.drawImage(canvas, sx, sy, ex - sx, ey - sy, sx - box.x, sy - box.y, ex - sx, ey - sy);
      if (!canvasHasContent(probe, probeCtx, cropCanvas)) return;
      crops.push({
        canvas: cropCanvas, frame: cell.frame, angle: cell.angle, row: cell.row, col: cell.col,
        label: handCloseupLabel(cell.frame, cell.angle, side),
      });
    }
    return crops;
  } finally {
    canvas.width = originalWidth;
    canvas.height = originalHeight;
  }
}

export async function makeReviewBoard(
  canvas: HTMLCanvasElement,
  render: ReviewRender,
  count: number,
  label: string,
  design: CharacterDesign | undefined,
  signal: AbortSignal,
  emphasis: readonly number[] = [],
): Promise<ReviewBoard> {
  abortIf(signal);
  const action = label.trim();
  if (action.length < 1 || action.length > 100) throw new Error('动作名称应为 1 到 100 个字符。');
  if (!Number.isInteger(count) || count <= 0) throw new Error('帧数必须是正整数。');
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) throw new Error('没有可采样的模型画布。');
  const frames = pickReviewFrames(count, action, emphasis);
  const placement = reviewPlacements(frames);
  const board = document.createElement('canvas');
  board.width = REVIEW_COLUMNS * CELL_WIDTH;
  board.height = Math.max(1, placement.rows) * CELL_HEIGHT;
  const ctx = board.getContext('2d');
  if (!ctx) throw new Error('无法创建审查网格画布。');
  ctx.fillStyle = BOARD_BG;
  ctx.fillRect(0, 0, board.width, board.height);
  const probe = document.createElement('canvas');
  const probeCtx = probe.getContext('2d', { willReadFrequently: true });
  if (!probeCtx) throw new Error('无法读取模型画布像素。');
  const frontPoses: unknown[] = [];
  for (const cell of placement.cells) {
    await yieldTask();
    abortIf(signal);
    const measured = await render(cell.frame - 1, cell.angle);
    abortIf(signal);
    if (!canvasHasContent(probe, probeCtx, canvas)) {
      throw new Error('第 ' + cell.frame + ' 帧（' + cell.angle + '°）渲染结果为空白，已停止发送。');
    }
    drawCell(ctx, canvas, cell.col * CELL_WIDTH, cell.row * CELL_HEIGHT, cell.frame, cell.angle);
    if (cell.angle === 0) frontPoses.push(measured);
  }
  abortIf(signal);
  const poses = collectReviewPoses(frontPoses);
  const closeups = await drawHandCloseups(canvas, render, frames, probe, probeCtx, signal);
  let boardImage = board;
  if (closeups) {
    const combined = document.createElement('canvas');
    combined.width = board.width;
    combined.height = board.height + CLOSEUP_ROWS * CELL_HEIGHT;
    const combinedCtx = combined.getContext('2d');
    if (combinedCtx) {
      combinedCtx.fillStyle = BOARD_BG;
      combinedCtx.fillRect(0, 0, combined.width, combined.height);
      combinedCtx.drawImage(board, 0, 0);
      for (const crop of closeups) {
        drawCell(combinedCtx, crop.canvas, crop.col * CELL_WIDTH, board.height + crop.row * CELL_HEIGHT, crop.frame, crop.angle, crop.label);
      }
      boardImage = combined;
      for (const crop of closeups) crop.canvas.width = 0;
    }
  }
  const encodedBoard = encodeJpeg(boardImage, BOARD_MAX_CHARS, '审查网格图', signal);
  let reference: string | undefined;
  if (design) {
    const image = await loadSheet(design, signal);
    try {
      abortIf(signal);
      const sections = reviewReferenceSections(design, action);
      if (sections.length) reference = await renderReference(image, sections, signal);
    } finally {
      image.close();
    }
  }
  abortIf(signal);
  if (encodedBoard.length + (reference?.length ?? 0) + REQUEST_OVERHEAD > MAX_REQUEST_CHARS) {
    throw new Error('审查图片合计超过 6 MiB，请减少采样后重试。');
  }
  const result: ReviewBoard = { frames, board: encodedBoard };
  if (reference !== undefined) result.reference = reference;
  if (poses) result.poses = poses;
  return result;
}
