import type { CharacterDesign } from '@vmaker/shared';
import { characterActions, type ModelActionOption } from '../model-actions';
import {
  CROUCH_ANKLE_LIMIT_CM,
  canInspectGeometry,
  contactTargetOf,
  geometryAnomalyFrames,
  geometryCoverage,
  isCrouchAction,
  parseGeometryReport,
  type ContactTarget,
  type GeometryReport,
} from './geometryCheck';
import { makeReviewBoard, type ReviewBoard, type ReviewRender } from './reviewBoard';
import { rpc } from './rpc';

export type CheckKind = '穿模' | '动作' | '协调' | '保真度';
export type CheckStatus = 'issue' | 'uncertain' | 'clear';

export type Check = {
  kind: CheckKind;
  status: CheckStatus;
  frame: number;
  angle: 0 | 90;
  evidence: string;
  fix: string;
};

export type ModelReviewResult = {
  model: 'MiniMax-M4';
  requestId?: string;
  tokens?: number;
  checks: Check[];
  inspection?: GeometryReport;
};

export type Patch = {
  refit?: boolean;
  liftCm?: number;
  armOutDeg?: number;
  swing?: number;
  curl?: number;
  leanDeg?: number;
  smooth?: number;
  hair?: string;
  shoes?: string;
};

export type Version = {
  id: string;
  runId: string;
  round: number;
  limit: number;
  baseSrc: string;
  parentSrc: string;
  src: string;
  key: string;
  action: string;
  createdAt: number;
  summary: string;
  patch: Patch;
  requestId?: string;
  tokens?: number;
  before: Check[];
  review?: ModelReviewResult;
};

export type RepairInput = {
  src: string;
  key: string;
  action: string;
  projectId?: string;
  design?: CharacterDesign;
  checks: Check[];
  geometry?: GeometryReport;
  limit: number;
};

export type RepairEvent = {
  phase: 'repair' | 'review' | 'done';
  round: number;
  version?: Version;
};

export type GeometryDefectKind = 'contact' | 'sole' | 'crouch-foot' | 'opposition';
export type GeometryDefect = { kind: GeometryDefectKind; severity: number };

export type RoundEvaluation = {
  issues: CheckKind[];
  uncertain: CheckKind[];
  defects: GeometryDefect[];
  measured: GeometryDefectKind[];
  geometryKnown: boolean;
  checkScore: number;
  contactTarget?: ContactTarget;
  uncovered: string[];
};

type RepairDraw = ((seconds: number, angle: number, measure?: boolean) => void | number[]) & {
  actions?: ModelActionOption[];
};

export type RepairRuntime = {
  rpc: <T = unknown>(method: string, params: object, opts?: { signal?: AbortSignal }) => Promise<T>;
  openCharacter: (canvas: HTMLCanvasElement, src: string, signal: AbortSignal) => Promise<RepairDraw>;
  makeReviewBoard: typeof makeReviewBoard;
  createCanvas: () => HTMLCanvasElement;
  now: () => number;
  uuid: () => string;
};

type BuildDesign = {
  sheet: string;
  look: 1 | 2 | 3 | 4;
  style: 'robe' | 'casual';
  layout?: 'atlas126' | 'legacy108';
  outfit?: number;
};

const KINDS: readonly CheckKind[] = ['穿模', '动作', '协调', '保真度'];
const STATUSES: readonly CheckStatus[] = ['issue', 'uncertain', 'clear'];
const PATCH_FIELDS = new Set(['refit', 'liftCm', 'armOutDeg', 'swing', 'curl', 'leanDeg', 'smooth', 'hair', 'shoes']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CLIP_KEY_RE = /^clip:(0|[1-9]\d*)$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_FRAMES = 12;
export const GAIT_OPPOSITION_LIMIT = 0.5;
const fallbackActions: readonly ModelActionOption[] = characterActions;
const DEFECT_LABELS: Record<GeometryDefectKind, string> = {
  contact: '手部与裤腿穿模',
  sole: '鞋底穿地',
  'crouch-foot': '下蹲脚踝位移超限',
  opposition: '摆臂对侧配合异常',
};

function defectLabel(kind: GeometryDefectKind, contactTarget?: ContactTarget): string {
  if (kind === 'contact' && contactTarget === 'skirt') return '手部与裙摆穿模';
  return DEFECT_LABELS[kind];
}

function abortError(): Error {
  const error = new Error('修复循环已取消');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) throw abortError();
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  const text = String(error ?? '').trim();
  return text || '未知错误';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function hasOwn(row: Record<string, unknown>, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(row, field) && row[field] !== undefined;
}

function randomUuid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

const defaultRuntime: RepairRuntime = {
  rpc: <T = unknown>(method: string, params: object, opts?: { signal?: AbortSignal }) => rpc<T>(method, params, opts),
  openCharacter: (canvas, src, signal) => window.openCharacter(canvas, src, signal),
  makeReviewBoard,
  createCanvas: () => document.createElement('canvas'),
  now: () => Date.now(),
  uuid: randomUuid,
};

function truncateAction(action: string): string {
  return Array.from(action.trim()).slice(0, 100).join('');
}

function parseCheckList(
  value: unknown,
  source: string,
  options: { requireAll?: boolean; allowed?: ReadonlySet<number> } = {},
): Check[] {
  if (!Array.isArray(value)) throw new Error(source + '缺少检查项');
  const byKind = new Map<CheckKind, Check>();
  for (const item of value) {
    const row = asRecord(item);
    if (!row) throw new Error(source + '包含无效检查项');
    const kind = row.kind;
    if (typeof kind !== 'string' || !KINDS.includes(kind as CheckKind) || byKind.has(kind as CheckKind)) {
      throw new Error(source + '的检查项缺失或重复');
    }
    const status = row.status;
    if (typeof status !== 'string' || !STATUSES.includes(status as CheckStatus)) {
      throw new Error(source + '的状态无效');
    }
    const frame = row.frame;
    if (typeof frame !== 'number' || !Number.isInteger(frame) || frame < 1) {
      throw new Error(source + '的帧号无效');
    }
    if (options.allowed && !options.allowed.has(frame)) {
      throw new Error(source + '返回了未抽样的帧号');
    }
    const angle = row.angle;
    if (angle !== 0 && angle !== 90) throw new Error(source + '的角度无效');
    if (typeof row.evidence !== 'string' || typeof row.fix !== 'string') {
      throw new Error(source + '的证据或建议无效');
    }
    byKind.set(kind as CheckKind, {
      kind: kind as CheckKind,
      status: status as CheckStatus,
      frame,
      angle,
      evidence: row.evidence,
      fix: row.fix,
    });
  }
  if (options.requireAll && byKind.size !== KINDS.length) {
    throw new Error(source + '未包含全部四项检查');
  }
  return KINDS.flatMap(kind => {
    const check = byKind.get(kind);
    return check ? [check] : [];
  });
}

function forceFidelity(checks: Check[]) {
  const fidelity = checks.find(item => item.kind === '保真度');
  if (!fidelity || fidelity.status === 'uncertain') return;
  fidelity.status = 'uncertain';
  fidelity.evidence = '未发送人物设计图参考，无法判断保真度。';
  fidelity.fix = '如需检查保真度，请从带设计图的人物预览发起检查，或人工对照设计图。';
}

function parseModelReview(
  raw: unknown,
  source: string,
  options: { allowed?: ReadonlySet<number>; hasReference?: boolean } = {},
): ModelReviewResult {
  const row = asRecord(raw);
  if (!row || row.model !== 'MiniMax-M4') throw new Error(source + '不是有效的 MiniMax-M4 检查结果');
  const checks = parseCheckList(row.checks, source, {
    requireAll: true,
    ...(options.allowed ? { allowed: options.allowed } : {}),
  });
  if (options.hasReference === false) forceFidelity(checks);
  const result: ModelReviewResult = { model: 'MiniMax-M4', checks };
  if (row.requestId !== undefined) {
    if (typeof row.requestId !== 'string') throw new Error(source + '的请求编号无效');
    result.requestId = row.requestId;
  }
  if (row.tokens !== undefined) {
    if (typeof row.tokens !== 'number' || !Number.isFinite(row.tokens) || row.tokens < 0) {
      throw new Error(source + '的用量无效');
    }
    result.tokens = row.tokens;
  }
  if (row.inspection !== undefined) {
    try {
      result.inspection = parseGeometryReport(row.inspection);
    } catch (error) {
      throw new Error(source + '的本机几何结果无效：' + errorMessage(error));
    }
  }
  return result;
}

function numberField(
  row: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
  source: string,
): number | undefined {
  if (!hasOwn(row, field)) return undefined;
  const value = row[field];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(source + '的 ' + field + ' 超出允许范围');
  }
  return value;
}

function parsePatch(raw: unknown, key: string, source: string): Patch {
  const row = asRecord(raw);
  if (!row) throw new Error(source + '的修复补丁无效');
  for (const field of Object.keys(row)) {
    if (!PATCH_FIELDS.has(field)) throw new Error(source + '包含未知修复字段：' + field);
  }
  const patch: Patch = {};
  if (hasOwn(row, 'refit')) {
    if (typeof row.refit !== 'boolean') throw new Error(source + '的 refit 无效');
    if (row.refit && !CLIP_KEY_RE.test(key)) throw new Error(source + '的 refit 仅支持 clip:N 动作');
    patch.refit = row.refit;
  }
  const liftCm = numberField(row, 'liftCm', -1, 4, source);
  if (liftCm !== undefined) patch.liftCm = liftCm;
  const armOutDeg = numberField(row, 'armOutDeg', -3, 12, source);
  if (armOutDeg !== undefined) patch.armOutDeg = armOutDeg;
  const swing = numberField(row, 'swing', 0.8, 1.25, source);
  if (swing !== undefined) patch.swing = swing;
  const curl = numberField(row, 'curl', -0.2, 0.25, source);
  if (curl !== undefined) patch.curl = curl;
  const leanDeg = numberField(row, 'leanDeg', -6, 8, source);
  if (leanDeg !== undefined) patch.leanDeg = leanDeg;
  const smooth = numberField(row, 'smooth', 0, 0.65, source);
  if (smooth !== undefined) patch.smooth = smooth;
  for (const field of ['hair', 'shoes'] as const) {
    if (!hasOwn(row, field)) continue;
    const value = row[field];
    if (typeof value !== 'string' || !COLOR_RE.test(value)) throw new Error(source + '的 ' + field + ' 色号无效');
    patch[field] = value;
  }
  if (Object.keys(patch).length === 0) throw new Error(source + '的修复补丁为空');
  return patch;
}

function stringField(row: Record<string, unknown>, field: string, source: string): string {
  const value = row[field];
  if (typeof value !== 'string' || !value.trim()) throw new Error(source + '的 ' + field + ' 无效');
  return value;
}

function parseVersion(raw: unknown, source: string): Version {
  const row = asRecord(raw);
  if (!row) throw new Error(source + '无效');
  const id = stringField(row, 'id', source);
  if (!UUID_RE.test(id)) throw new Error(source + '的 id 无效');
  const runId = stringField(row, 'runId', source);
  if (!UUID_RE.test(runId)) throw new Error(source + '的 runId 无效');
  const round = row.round;
  if (typeof round !== 'number' || !Number.isInteger(round) || round < 1 || round > 5) {
    throw new Error(source + '的 round 超出范围');
  }
  const limit = row.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 5) {
    throw new Error(source + '的 limit 超出范围');
  }
  if (round > limit) throw new Error(source + '的 round 超过 limit');
  const baseSrc = stringField(row, 'baseSrc', source);
  const parentSrc = stringField(row, 'parentSrc', source);
  const src = stringField(row, 'src', source);
  const key = stringField(row, 'key', source);
  const action = stringField(row, 'action', source);
  const actionLength = Array.from(action.trim()).length;
  if (actionLength < 1 || actionLength > 100) throw new Error(source + '的 action 无效');
  const summary = row.summary;
  if (typeof summary !== 'string') throw new Error(source + '的 summary 无效');
  const createdAt = row.createdAt;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt < 0) {
    throw new Error(source + '的 createdAt 无效');
  }
  const patch = parsePatch(row.patch, key, source);
  const before = parseCheckList(row.before, source + '的修复前检查', {});
  let requestId: string | undefined;
  if (row.requestId !== undefined) {
    if (typeof row.requestId !== 'string') throw new Error(source + '的 requestId 无效');
    requestId = row.requestId;
  }
  let tokens: number | undefined;
  if (row.tokens !== undefined) {
    if (typeof row.tokens !== 'number' || !Number.isFinite(row.tokens) || row.tokens < 0) {
      throw new Error(source + '的 tokens 无效');
    }
    tokens = row.tokens;
  }
  let review: ModelReviewResult | undefined;
  if (row.review !== undefined) review = parseModelReview(row.review, source + '的复验结果');
  return {
    id,
    runId,
    round,
    limit,
    baseSrc,
    parentSrc,
    src,
    key,
    action,
    createdAt,
    summary,
    patch,
    ...(requestId !== undefined ? { requestId } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    before,
    ...(review !== undefined ? { review } : {}),
  };
}

function parseRepairResponse(raw: unknown): { version: Version } | { stopped: string } {
  const row = asRecord(raw);
  if (!row) throw new Error('修复服务返回了无效结果。');
  const hasStopped = hasOwn(row, 'stopped');
  const hasVersion = hasOwn(row, 'version');
  if (hasStopped && hasVersion) throw new Error('修复服务返回了同时包含版本与停止原因的结果。');
  if (hasStopped) {
    if (typeof row.stopped !== 'string') throw new Error('修复服务返回的停止原因无效。');
    if (!row.stopped.trim()) throw new Error('修复服务返回的停止原因为空。');
    return { stopped: row.stopped };
  }
  if (hasVersion) return { version: parseVersion(row.version, '修复服务返回的版本') };
  throw new Error('修复服务返回了空结果。');
}

function buildDesignParam(design: CharacterDesign | undefined): BuildDesign | undefined {
  if (design === undefined) return undefined;
  const row = asRecord(design);
  if (!row) throw new Error('人物设计参数无效。');
  if (typeof row.sheet !== 'string' || !row.sheet.trim()) throw new Error('人物设计图编号无效。');
  const look = row.look;
  if (look !== 1 && look !== 2 && look !== 3 && look !== 4) throw new Error('人物设计造型编号无效。');
  const style = row.style;
  if (style !== 'robe' && style !== 'casual') throw new Error('人物设计风格无效。');
  const result: BuildDesign = { sheet: row.sheet, look, style };
  if (row.layout !== undefined) {
    if (row.layout !== 'atlas126' && row.layout !== 'legacy108') throw new Error('人物全景布局无效。');
    result.layout = row.layout;
  }
  if (row.outfit !== undefined) {
    if (typeof row.outfit !== 'number' || !Number.isInteger(row.outfit) || row.outfit < 0 || row.outfit > 12) {
      throw new Error('人物服装编号无效。');
    }
    result.outfit = row.outfit;
  }
  return result;
}

function isGaitAction(key: string, action: string): boolean {
  return key === 'walk' || key === 'run' || /跑|走|run|walk|jog/i.test(action);
}

export function geometryDefects(geometry: GeometryReport | undefined, key: string, action: string): GeometryDefect[] {
  if (!geometry || !geometry.supported) return [];
  const defects: GeometryDefect[] = [];
  if (geometry.contact && geometry.contact.count > 0) {
    defects.push({ kind: 'contact', severity: geometry.contact.count });
  }
  if (geometry.sole && geometry.sole.minCm < 0) {
    defects.push({ kind: 'sole', severity: -geometry.sole.minCm });
  }
  if (isCrouchAction(key, action) && geometry.ankle && geometry.ankle.rangeCm > CROUCH_ANKLE_LIMIT_CM) {
    defects.push({ kind: 'crouch-foot', severity: geometry.ankle.rangeCm - CROUCH_ANKLE_LIMIT_CM });
  }
  if (isGaitAction(key, action) && geometry.opposition !== undefined && geometry.opposition > GAIT_OPPOSITION_LIMIT) {
    defects.push({ kind: 'opposition', severity: geometry.opposition - GAIT_OPPOSITION_LIMIT });
  }
  return defects;
}

export function evaluateState(
  checks: Check[],
  geometry: GeometryReport | undefined,
  key: string,
  action: string,
): RoundEvaluation {
  const issues: CheckKind[] = [];
  const uncertain: CheckKind[] = [];
  let checkScore = 0;
  for (const kind of KINDS) {
    const check = checks.find(item => item.kind === kind);
    if (!check) continue;
    if (check.status === 'issue') {
      issues.push(kind);
      checkScore += 2;
    } else if (check.status === 'uncertain') {
      uncertain.push(kind);
      checkScore += 1;
    }
  }
  const measured: GeometryDefectKind[] = [];
  if (geometry?.supported) {
    if (geometry.contact !== undefined) measured.push('contact');
    if (geometry.sole !== undefined) measured.push('sole');
    if (isCrouchAction(key, action) && geometry.ankle !== undefined) measured.push('crouch-foot');
    if (isGaitAction(key, action) && geometry.opposition !== undefined) measured.push('opposition');
  }
  const coverage = geometry?.supported ? geometryCoverage(geometry, key, action) : undefined;
  const contactTarget = geometry ? contactTargetOf(geometry) : undefined;
  return {
    issues,
    uncertain,
    defects: geometryDefects(geometry, key, action),
    measured,
    geometryKnown: geometry?.supported === true,
    checkScore,
    ...(contactTarget !== undefined ? { contactTarget } : {}),
    uncovered: coverage?.uncovered ?? [],
  };
}

export function needsRepair(state: RoundEvaluation): boolean {
  return state.issues.length > 0 || state.defects.length > 0;
}

function checkRank(state: RoundEvaluation, kind: CheckKind): number {
  if (state.issues.includes(kind)) return 2;
  if (state.uncertain.includes(kind)) return 1;
  return 0;
}

export function decideRound(before: RoundEvaluation, after: RoundEvaluation): { accept: boolean; reason: string } {
  const newIssues = after.issues.filter(kind => !before.issues.includes(kind));
  if (newIssues.length) return { accept: false, reason: '新增明确问题：' + newIssues.join('、') };
  if (before.geometryKnown && !after.geometryKnown) {
    return { accept: false, reason: '新版本未取得可用的本机几何复验，无法确认几何缺陷改善' };
  }
  const beforeDefects = new Map(before.defects.map(defect => [defect.kind, defect.severity]));
  const afterDefects = new Map(after.defects.map(defect => [defect.kind, defect.severity]));
  if (before.contactTarget !== undefined && after.contactTarget !== undefined
    && before.contactTarget !== after.contactTarget) {
    return { accept: false, reason: '几何测量对象变化，不能确认改善：手部与' + (after.contactTarget === 'skirt' ? '裙摆' : '裤腿') + '穿模' };
  }
  const newDefects = after.defects.filter(defect => !beforeDefects.has(defect.kind));
  if (newDefects.length) {
    return { accept: false, reason: '新增几何缺陷：' + newDefects.map(defect => defectLabel(defect.kind, after.contactTarget)).join('、') };
  }
  for (const old of before.defects) {
    const now = afterDefects.get(old.kind);
    if (now !== undefined && now > old.severity + 1e-9) {
      return { accept: false, reason: '几何缺陷加重：' + defectLabel(old.kind, before.contactTarget) };
    }
  }
  const measured = new Set(after.measured);
  let geometryImproved = false;
  for (const old of before.defects) {
    const now = afterDefects.get(old.kind);
    if (now === undefined) {
      if (!measured.has(old.kind)) {
        return { accept: false, reason: '几何测量缺失，不能确认改善：' + defectLabel(old.kind, before.contactTarget) };
      }
      geometryImproved = true;
    } else if (now < old.severity - 1e-9) {
      geometryImproved = true;
    }
  }
  if (geometryImproved) return { accept: true, reason: '可靠几何缺陷改善' };
  const geometryUnchanged = before.defects.length === after.defects.length
    && before.defects.every(old => afterDefects.get(old.kind) === old.severity);
  if (after.checkScore > before.checkScore) {
    const worsenedChecks = KINDS.filter(kind => checkRank(after, kind) > checkRank(before, kind));
    return {
      accept: false,
      reason: '检查结果退化' + (worsenedChecks.length ? '：' + worsenedChecks.join('、') + '变为无法确定' : ''),
    };
  }
  if (after.checkScore < before.checkScore) {
    return {
      accept: true,
      reason: geometryUnchanged
        ? '明确问题减少（仅 M4 评价变化，几何指标未改善，不宣称几何改善）'
        : '明确问题减少',
    };
  }
  return { accept: false, reason: '问题未改善' };
}

function cleanReason(round: number, state: RoundEvaluation): string {
  const where = round > 0 ? '第 ' + round + ' 轮复验后' : '当前';
  if (!state.geometryKnown) {
    const prefix = where + '检查未发现明确问题，但本机几何测量不可用，无法确认几何缺陷是否已修复';
    return state.uncertain.length
      ? prefix + '；仍有无法确定项：' + state.uncertain.join('、') + '，不计为通过，已停止。'
      : prefix + '，已停止。';
  }
  const uncoveredText = state.uncovered.length
    ? '；本机几何未检测项：' + state.uncovered.join('、') + '，未检测不等于通过' : '';
  if (state.uncertain.length) {
    return where + '检查无明确问题且已测几何未超限' + uncoveredText
      + '；但仍有无法确定项：' + state.uncertain.join('、') + '，不计为通过，已停止。';
  }
  if (state.uncovered.length) {
    const base = round > 0
      ? where + '检查无明确问题且已测几何未超限，已测项问题已消除'
      : '当前检查无明确问题且已测几何未超限，无需修复';
    return base + uncoveredText + '，不计为通过，已停止。';
  }
  return round > 0
    ? where + '检查无明确问题且几何未超限，问题已消除。'
    : '当前检查无明确问题且几何未超限，无需修复。';
}

function readFrames(value: unknown, limit?: number): number[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_FRAMES) return undefined;
  const frames: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 1) return undefined;
    if (limit !== undefined && item > limit) return undefined;
    if (frames.length && item <= frames[frames.length - 1]) return undefined;
    frames.push(item);
  }
  return frames;
}

function readPoses(value: unknown, frameCount: number): number[][] | undefined {
  if (!Array.isArray(value) || value.length !== frameCount) return undefined;
  const poses: number[][] = [];
  for (const item of value) {
    if (!Array.isArray(item) || item.length !== 9) return undefined;
    const row: number[] = [];
    for (const number of item) {
      if (typeof number !== 'number' || !Number.isFinite(number)) return undefined;
      row.push(number);
    }
    poses.push(row);
  }
  return poses;
}

function base64Image(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0 || !BASE64_RE.test(value)) {
    throw new Error(label + '不是有效的纯 base64 JPEG 数据');
  }
  return value;
}

async function reviewPendingVersion(
  version: Version,
  design: CharacterDesign | undefined,
  projectId: string | undefined,
  signal: AbortSignal,
  runtime: RepairRuntime,
  geometry?: GeometryReport,
): Promise<Version> {
  throwIfAborted(signal);
  const actionName = truncateAction(version.action);
  if (!actionName) throw new Error('版本动作名称无效。');
  const designBuild = buildDesignParam(design);
  const canvas = runtime.createCanvas();
  canvas.width = 800;
  canvas.height = 640;
  const renderAbort = new AbortController();
  const onAbort = () => renderAbort.abort();
  if (signal.aborted) renderAbort.abort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    const draw = await runtime.openCharacter(canvas, version.src, renderAbort.signal);
    throwIfAborted(signal);
    if (typeof draw !== 'function') throw new Error('新版本模型无法绘制检查图。');
    const list: readonly ModelActionOption[] = Array.isArray(draw.actions) && draw.actions.length
      ? draw.actions
      : fallbackActions;
    const index = list.findIndex(item => item && item.key === version.key);
    if (index < 0) throw new Error('新版本动作中找不到对应动作。');
    let start = 0;
    for (let i = 0; i < index; i++) {
      const duration = list[i]?.duration;
      if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
        throw new Error('新版本动作时长无效。');
      }
      start += duration;
    }
    const duration = list[index]?.duration;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 || !Number.isFinite(start)) {
      throw new Error('新版本动作时长无效。');
    }
    const totalFrames = Math.max(1, Math.round(duration * 24));
    const renderer: ReviewRender = (frameIndex, angleDeg) => {
      if (signal.aborted || renderAbort.signal.aborted) throw abortError();
      return draw(start + frameIndex / 24, angleDeg, angleDeg === 0);
    };
    const emphasis = geometry ? geometryAnomalyFrames(geometry, version.key, actionName, totalFrames) : [];
    const made = await runtime.makeReviewBoard(
      canvas, renderer, totalFrames, actionName, designBuild, renderAbort.signal, emphasis,
    );
    throwIfAborted(signal);
    const row = asRecord(made);
    if (!row) throw new Error('抽帧结果无效');
    const picked = readFrames(row.frames, totalFrames);
    if (!picked) throw new Error('抽帧编号无效：需为 1 到 12 个升序且不超过动作总帧数的帧号');
    const board = base64Image(row.board, '网格抽帧图');
    const poses = readPoses(row.poses, picked.length);
    let reference: string | undefined;
    if (designBuild && row.reference !== undefined) reference = base64Image(row.reference, '参考图');
    else if (row.reference !== undefined && typeof row.reference !== 'string') throw new Error('参考图数据无效');
    const params: Record<string, unknown> = {
      action: actionName,
      frames: picked,
      fps: 24,
      ...(poses ? { poses } : {}),
      board,
      ...(reference !== undefined ? { reference } : {}),
      ...(projectId ? { projectId } : {}),
      inspection: { src: version.src, key: version.key },
      repairId: version.id,
    };
    const reply = await runtime.rpc<unknown>('model.review.one', params, { signal });
    throwIfAborted(signal);
    const review = parseModelReview(reply, 'MiniMax-M4 返回的检查结果', {
      allowed: new Set(picked),
      hasReference: reference !== undefined,
    });
    return { ...version, review };
  } finally {
    signal.removeEventListener('abort', onAbort);
    renderAbort.abort();
  }
}

export async function reviewVersion(
  version: Version,
  design: CharacterDesign | undefined,
  projectId: string | undefined,
  signal: AbortSignal,
  runtime: RepairRuntime = defaultRuntime,
  geometry?: GeometryReport,
): Promise<Version> {
  throwIfAborted(signal);
  const parsed = parseVersion(version, '待复验版本');
  if (parsed.review !== undefined) throw new Error('该版本已有复验结果，仅支持复验待复验版本。');
  if (!canInspectGeometry(24, parsed.key)) {
    throw new Error('仅支持 24fps 原始模型且动作在几何检查范围内时复验版本。');
  }
  if (projectId !== undefined && typeof projectId !== 'string') throw new Error('项目编号无效。');
  return reviewPendingVersion(parsed, design, projectId ? projectId : undefined, signal, runtime, geometry);
}

export async function listRepairs(
  baseSrc: string,
  key: string,
  signal: AbortSignal,
  runtime: RepairRuntime = defaultRuntime,
): Promise<Version[]> {
  throwIfAborted(signal);
  if (typeof baseSrc !== 'string' || !baseSrc.trim() || typeof key !== 'string' || !key.trim()) {
    throw new Error('缺少模型或动作标识。');
  }
  const raw = await runtime.rpc<unknown>('model.repair.list', { baseSrc, key }, { signal });
  throwIfAborted(signal);
  const row = asRecord(raw);
  if (!row || !Array.isArray(row.versions)) throw new Error('修复版本列表格式无效。');
  return row.versions.map(item => parseVersion(item, '修复版本记录'));
}

export async function runRepairLoop(
  input: RepairInput,
  signal: AbortSignal,
  notify: (ev: RepairEvent) => void,
  runtime: RepairRuntime = defaultRuntime,
): Promise<{ reason: string; bestSrc: string }> {
  throwIfAborted(signal);
  if (!input || typeof input !== 'object') throw new Error('缺少修复参数。');
  const limit = input.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 5) {
    throw new Error('修复轮次上限应为 1 到 5 的整数。');
  }
  if (typeof input.src !== 'string' || !input.src.trim()) throw new Error('缺少模型来源。');
  if (typeof input.key !== 'string' || !input.key.trim()) throw new Error('缺少动作标识。');
  if (typeof input.action !== 'string') throw new Error('动作名称无效。');
  const actionName = truncateAction(input.action);
  if (!actionName) throw new Error('动作名称无效。');
  if (!canInspectGeometry(24, input.key)) {
    throw new Error('仅支持 24fps 原始模型且动作在几何检查范围内时自动修复。');
  }
  if (input.projectId !== undefined && typeof input.projectId !== 'string') throw new Error('项目编号无效。');
  const projectId = input.projectId ? input.projectId : undefined;
  const designBuild = buildDesignParam(input.design);
  let initialChecks: Check[];
  try {
    initialChecks = parseCheckList(input.checks, '当前检查结果', {});
  } catch (error) {
    throw new Error('当前检查结果无效：' + errorMessage(error));
  }
  let initialGeometry: GeometryReport | undefined;
  if (input.geometry !== undefined) {
    try {
      initialGeometry = parseGeometryReport(input.geometry);
    } catch (error) {
      throw new Error('当前几何报告格式无效：' + errorMessage(error));
    }
  }
  const baseSrc = input.src;
  let bestSrc = input.src;
  let bestChecks = initialChecks;
  let bestGeometry = initialGeometry;
  let currentEval = evaluateState(bestChecks, bestGeometry, input.key, actionName);
  if (!needsRepair(currentEval)) return { reason: cleanReason(0, currentEval), bestSrc };
  const runId = runtime.uuid();
  if (!UUID_RE.test(runId)) throw new Error('无法生成修复运行编号。');
  for (let round = 1; round <= limit; round++) {
    throwIfAborted(signal);
    const params: Record<string, unknown> = {
      runId,
      round,
      limit,
      baseSrc,
      src: bestSrc,
      key: input.key,
      action: actionName,
      checks: bestChecks,
      ...(projectId ? { projectId } : {}),
      ...(designBuild ? { design: designBuild } : {}),
    };
    notify({ phase: 'repair', round });
    let version: Version;
    try {
      const raw = await runtime.rpc<unknown>('model.repair.one', params, { signal });
      throwIfAborted(signal);
      const response = parseRepairResponse(raw);
      if ('stopped' in response) {
        notify({ phase: 'done', round });
        return { reason: response.stopped, bestSrc };
      }
      version = response.version;
      if (version.runId !== runId) throw new Error('修复服务返回的版本运行编号与本次请求不一致。');
      if (version.baseSrc !== baseSrc) throw new Error('修复服务返回的版本起点模型与本次请求不一致。');
      if (version.parentSrc !== bestSrc) throw new Error('修复服务返回的版本输入模型与当前轮不一致。');
      if (version.round !== round) throw new Error('修复服务返回的版本轮次与当前轮不一致。');
      if (version.limit !== limit) throw new Error('修复服务返回的版本轮次上限与本次请求不一致。');
      if (version.key !== input.key) throw new Error('修复服务返回的版本动作标识与当前动作不一致。');
      if (version.action !== actionName) throw new Error('修复服务返回的版本动作名称与当前动作不一致。');
      if (version.review !== undefined) throw new Error('修复服务返回的新版本不应包含复验结果。');
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw abortError();
      notify({ phase: 'done', round });
      return { reason: '第 ' + round + ' 轮修复失败：' + errorMessage(error), bestSrc };
    }
    notify({ phase: 'review', round, version });
    let reviewed: Version;
    try {
      reviewed = await reviewVersion(version, input.design, projectId, signal, runtime, bestGeometry);
      throwIfAborted(signal);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw abortError();
      notify({ phase: 'done', round, version });
      return { reason: '第 ' + round + ' 轮复验失败：' + errorMessage(error), bestSrc };
    }
    const review = reviewed.review;
    if (review === undefined) {
      notify({ phase: 'done', round, version: reviewed });
      return { reason: '第 ' + round + ' 轮复验失败：复验未返回检查结果。', bestSrc };
    }
    notify({ phase: 'done', round, version: reviewed });
    const nextEval = evaluateState(review.checks, review.inspection, input.key, actionName);
    const verdict = decideRound(currentEval, nextEval);
    if (!verdict.accept) {
      return {
        reason: '第 ' + round + ' 轮未采用新版本：' + verdict.reason + '，已停止并保留当前最佳版本。',
        bestSrc,
      };
    }
    bestSrc = reviewed.src;
    bestChecks = review.checks;
    bestGeometry = review.inspection;
    currentEval = nextEval;
    if (!needsRepair(nextEval)) return { reason: cleanReason(round, nextEval), bestSrc };
    if (round === limit) {
      return { reason: '已达到最多 ' + limit + ' 轮限制，保留当前最佳版本。', bestSrc };
    }
  }
  return { reason: '已达到最多 ' + limit + ' 轮限制，保留当前最佳版本。', bestSrc };
}
