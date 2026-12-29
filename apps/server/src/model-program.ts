import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  AssetId,
  DetailLevelSchema,
  MAX_MODEL_PARTS,
  ModelPartSchema,
  ModelReviewGatesSchema,
  ModelSpecSchema,
  auditModelSceneGraph,
  evaluateAdaReview,
  modelMaterials,
  modelRoles,
  type ModelSpec,
} from '@vmaker/shared';
import {
  ADA_FIVE_GATES_TOOL_SCHEMA,
  buildAdaModelGuidance,
  buildAdaModelReviewGuidance,
} from './ada-3d.js';
import { getClipTarget, filmChat } from './ai-provider.js';
import { auditMasterSpec, masterProfileFor } from './model-master.js';
import { modelCheckpointKey, readModelCheckpoint, writeModelCheckpoint } from './model-checkpoint.js';
import { MAX_IMAGE_BYTES, ensureMediaDir, sha256Hex, sniffImage } from './media-files.js';
import { modelNodes } from './model-files.js';
import { attachReferenceDetails } from './model-reference-detail.js';
import { StoreError } from './store.js';
import { renderModelReviewSheet } from './three-stage.js';

const request = z.object({
  projectId: AssetId,
  prompt: z.string().trim().min(1).max(1500).regex(/^[^\p{Cs}\u0000]+$/u),
  spec: ModelSpecSchema.optional(),
  review: z.boolean().optional(),
  referenceImageId: z.string().regex(/^[a-f0-9]{64}$/, '参考图编号无效').optional(),
  detail: DetailLevelSchema.optional(),
  subject: z.enum(['scene', 'prop', 'person']).optional(),
}).strict();

async function readVerifiedReference(root: string, id: string, signal: AbortSignal): Promise<Buffer> {
  const dir = await ensureMediaDir(root);
  let handle;
  try {
    handle = await open(join(dir, `${id}.jpg`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size < 4 || info.size > MAX_IMAGE_BYTES) {
      throw new StoreError('BAD_REQUEST', '参考图文件无效或超出大小限制。');
    }
    const bytes = await handle.readFile({ signal });
    if (bytes.length !== info.size || sha256Hex(bytes) !== id || sniffImage(bytes) !== 'jpeg') {
      throw new StoreError('BAD_REQUEST', '参考图校验失败，请重新选择参考图。');
    }
    return bytes;
  } catch (err) {
    if (err instanceof StoreError) throw err;
    throw new StoreError('BAD_REQUEST', '找不到对应的参考图文件，请先生成或导入参考图。');
  } finally {
    await handle?.close();
  }
}

const vector = (minimum: number, maximum: number) => ({
  type: 'array', minItems: 3, maxItems: 3, items: { type: 'number', minimum, maximum },
});
const pose = { position: vector(-30, 30), rotation: vector(-360, 360), size: vector(.01, 30) };
const color = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' };
const fraction = { type: 'number', minimum: 0, maximum: 1 };
const transform = { ...pose, tint: color };

function tool(catalog: { node: number }[]) {
  const base = {
    type: 'object', additionalProperties: false, properties: {
      ...transform, nodes: {
        type: 'array', maxItems: 32, items: {
          type: 'object', additionalProperties: false, required: ['node'],
          properties: { node: { type: 'integer', enum: catalog.map(o => o.node) }, hidden: { type: 'boolean' }, ...transform },
        },
      },
    },
  };
  const parts = {
    type: 'array', minItems: catalog.length ? 0 : 1, maxItems: MAX_MODEL_PARTS, items: {
      type: 'object', additionalProperties: false, required: ['name', 'shape', 'color', 'position', 'rotation', 'size'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 32 },
        group: { type: 'string', minLength: 1, maxLength: 32 },
        shape: { type: 'string', enum: ModelPartSchema.shape.shape.options },
        color,
        ...pose,
        metalness: fraction,
        roughness: fraction,
        emissive: color,
        emissiveIntensity: { type: 'number', minimum: 0, maximum: 10 },
        material: { type: 'string', enum: [...modelMaterials] },
        role: { type: 'string', enum: [...modelRoles] },
        bevel: { type: 'number', minimum: 0, maximum: 0.5 },
        profile: { type: 'array', minItems: 3, maxItems: 48, items: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number', minimum: -30, maximum: 30 } } },
        path: { type: 'array', minItems: 2, maxItems: 32, items: vector(-30, 30) },
        tubeRadius: { type: 'number', minimum: 0.002, maximum: 2 },
        polarCount: { type: 'integer', minimum: 2, maximum: 48 },
        polarRadius: { type: 'number', minimum: 0, maximum: 10 },
        polarTilt: { type: 'number', minimum: -90, maximum: 90 },
        refBox: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'number', minimum: 0, maximum: 1 } },
      },
    },
  };
  return {
    name: 'build_model', description: '建立或修改三维造型或场景，返回完整的声明式建模参数。',
    parameters: {
      type: 'object', additionalProperties: false,
      required: catalog.length ? ['parts', 'base'] : ['parts'], properties: catalog.length ? { base, parts } : { parts },
    },
  };
}

async function describe(root: string, spec?: ModelSpec) {
  if (!spec?.base) return { current: spec, catalog: [] };
  const nodes = await modelNodes(root, spec.base);
  const { src, ...base } = spec.base;
  const edited = new Set(base.nodes?.map(o => o.node));
  const catalog = nodes.flatMap(({ name }, node) => {
    if (node >= 512 && !edited.has(node)) return [];
    const label = Array.from(name ?? '').slice(0, 48).join('').replace(/[\p{Cs}\p{Cc}<>]/gu, ' ');
    return [{ node, name: label }];
  });
  return { current: { base, parts: spec.parts }, catalog };
}

/** 确定性三维场景图体检（复用 @vmaker/shared 的 GPT-Ada 场景图体检器）。 */
export const auditModelSpec = auditModelSceneGraph;

const reviewGuidance = buildAdaModelReviewGuidance();

function reviewTool() {
  const partSchema = tool([]).parameters.properties.parts;
  return {
    name: 'review_model',
    description: '基于四视角实拍图按五闸门审查三维模型并打分，任一闸门不达标时输出修正后的完整 parts。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['approved', 'issues', 'score', 'gates'],
      properties: {
        approved: { type: 'boolean' },
        score: { type: 'number', minimum: 1, maximum: 10 },
        gates: ADA_FIVE_GATES_TOOL_SCHEMA,
        comment: { type: 'string', maxLength: 200 },
        suggestedTags: { type: 'array', maxItems: 6, items: { type: 'string', minLength: 1, maxLength: 20 } },
        issues: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 200 } },
        fixed: {
          type: 'object',
          additionalProperties: false,
          required: ['parts'],
          properties: { parts: partSchema },
        },
      },
    },
  };
}

const HEX6 = /^#[0-9a-fA-F]{6}$/;
const SHAPE_ALIASES: Record<string, string> = {
  cube: 'box', plane: 'box', block: 'box', cuboid: 'box',
  ball: 'sphere', ellipsoid: 'sphere',
  cyl: 'cylinder', rod: 'cylinder',
  roundedbox: 'rounded_box', round_box: 'rounded_box', roundbox: 'rounded_box', 'rounded-box': 'rounded_box',
  revolve: 'lathe', spin: 'lathe',
  extrusion: 'extrude', extruded: 'extrude', prism: 'extrude',
  pipe: 'tube', curve: 'tube', hose: 'tube',
};
const MATERIAL_ALIASES: Record<string, string> = {
  steel: 'cnc_steel', chrome: 'cnc_steel', stainless: 'cnc_steel', cnc: 'cnc_steel',
  titanium: 'anodized_metal', aluminum: 'anodized_metal', aluminium: 'anodized_metal', metal_brushed: 'anodized_metal', anodized: 'anodized_metal',
  matte: 'matte_elastomer',
  gold: 'champagne_gold', brass: 'champagne_gold',
  rubber: 'matte_elastomer', plastic: 'matte_elastomer', silicone: 'matte_elastomer', abs: 'matte_elastomer',
  lens: 'optical_glass', glass_optical: 'optical_glass', crystal: 'optical_glass',
  ceramic: 'piano_lacquer', lacquer: 'piano_lacquer',
  cloth: 'fabric', textile: 'fabric', curtain: 'fabric', silk: 'fabric',
  oak: 'wood', walnut: 'wood', timber: 'wood',
  concrete: 'default', plaster: 'default', stone: 'default', paint: 'default',
  mirror: 'glass', window: 'glass', wet_stone: 'cobble', stone_pavement: 'cobble',
};
const ROLE_ALIASES: Record<string, string> = {
  screen: 'video_screen', video: 'video_screen', display: 'video_screen', tv: 'video_screen',
  image: 'image_panel', panel: 'image_panel', picture: 'image_panel', poster: 'image_panel',
  rotating: 'rotor', spin: 'rotor', blade: 'rotor', wheel: 'rotor',
  lamp: 'light', lamp_light: 'light', led: 'light',
};
const PART_KEYS = new Set([
  'name', 'group', 'shape', 'color', 'position', 'size', 'rotation', 'metalness', 'roughness',
  'emissive', 'emissiveIntensity', 'material', 'role', 'bevel', 'profile', 'path', 'tubeRadius',
  'polarCount', 'polarRadius', 'polarTilt', 'refBox',
]);

/**
 * 参考图建模时在同一 M4 视觉请求中追加的紧凑要求：只让模型给可见部件的估算区域框，
 * 不允许模型编造像素总数或清晰度数值；真实细节由服务端对原图本地测量。
 */
const REF_BOX_GUIDANCE = '\n【参考图部件估算框】参考图中每个清晰可见的部件在对应 part 增加 refBox:[x0,y0,x1,y1]，表示该部件在参考图中的估算区域（归一化 0–1，左上到右下）；被遮挡或无法分辨的部件省略 refBox。只填估算框，不要填写像素总数、清晰度或精度数字。';

function finiteNumber(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseVector(value: unknown, size: 2 | 3): number[] | undefined {
  let raw: unknown = value;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    if (size === 3) raw = [o.x, o.y, o.z];
    else raw = [o.x ?? o.r ?? o[0], o.y ?? o[1]];
  }
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return undefined; }
  }
  if (!Array.isArray(raw) || raw.length < size) return undefined;
  const out: number[] = [];
  for (let i = 0; i < size; i += 1) {
    const n = finiteNumber(raw[i]);
    if (n === undefined) return undefined;
    out.push(n);
  }
  return out;
}

function normalizeColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let s = value.trim().toLowerCase();
  if (/^#?[0-9a-f]{3}$/.test(s)) {
    const hex = s.replace(/^#/, '');
    s = `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  } else if (/^[0-9a-f]{6}$/.test(s)) {
    s = `#${s}`;
  }
  return HEX6.test(s) ? s : undefined;
}

function normalizePart(raw: unknown, index: number): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const rawName = typeof src.name === 'string' ? src.name : typeof src.label === 'string' ? src.label : '';
  const name = rawName.replace(/[\p{Cs}\p{Cc}]/gu, ' ').trim();
  out.name = Array.from(name || `部件${index + 1}`).slice(0, 32).join('');
  if (typeof src.group === 'string' && src.group.trim()) {
    out.group = Array.from(src.group.replace(/[\p{Cs}\p{Cc}]/gu, ' ').trim()).slice(0, 32).join('');
  }
  if (Array.from(out.name as string).length < 1) out.name = `部件${index + 1}`;
  const rawShape = typeof src.shape === 'string' ? src.shape.trim().toLowerCase().replace(/\s+/g, '_') : '';
  const impl: readonly string[] = ModelPartSchema.shape.shape.options;
  const shape = impl.includes(rawShape) ? rawShape : SHAPE_ALIASES[rawShape] ?? 'box';
  out.shape = shape;
  out.color = normalizeColor(src.color) ?? '#8a94a0';
  const position = parseVector(src.position, 3);
  out.position = position ? position.map((n) => clamp(n, -30, 30)) : [0, 0, 0];
  const rotation = parseVector(src.rotation, 3);
  out.rotation = rotation ? rotation.map((n) => clamp(n, -360, 360)) : [0, 0, 0];
  let size = parseVector(src.size, 3);
  if (!size && typeof src.size === 'number') size = [src.size, src.size, src.size];
  if (!size && typeof src.size === 'string') {
    const single = finiteNumber(src.size);
    if (single !== undefined) size = [single, single, single];
  }
  out.size = size ? size.map((n) => clamp(Math.abs(n) || 1, 0.01, 30)) : [1, 1, 1];
  if (src.metalness !== undefined) {
    const n = finiteNumber(src.metalness);
    if (n !== undefined) out.metalness = clamp(n, 0, 1);
  }
  if (src.roughness !== undefined) {
    const n = finiteNumber(src.roughness);
    if (n !== undefined) out.roughness = clamp(n, 0, 1);
  }
  if (src.emissive !== undefined) {
    const c = normalizeColor(src.emissive);
    if (c) out.emissive = c;
  }
  if (src.emissiveIntensity !== undefined) {
    const n = finiteNumber(src.emissiveIntensity);
    if (n !== undefined) out.emissiveIntensity = clamp(n, 0, 10);
  }
  if (src.material !== undefined && typeof src.material === 'string') {
    const m = src.material.trim().toLowerCase();
    const listed = new Set<string>(modelMaterials);
    const resolved = listed.has(m) ? m : MATERIAL_ALIASES[m];
    if (resolved && resolved !== 'default') out.material = resolved;
    else if (resolved === 'default') out.material = 'default';
  }
  if (src.role !== undefined && typeof src.role === 'string') {
    const r = src.role.trim().toLowerCase();
    const listed = new Set<string>(modelRoles);
    const resolved = listed.has(r) ? r : ROLE_ALIASES[r];
    if (resolved && resolved !== 'default') out.role = resolved;
  }
  if (src.bevel !== undefined) {
    const n = finiteNumber(src.bevel);
    if (n !== undefined) out.bevel = clamp(n, 0, 0.5);
  }
  if (Array.isArray(src.profile)) {
    const points = src.profile.slice(0, 48).map((pt) => parseVector(pt, 2)).filter((pt): pt is number[] => Boolean(pt))
      .map(([a, b]) => [clamp(a!, -30, 30), clamp(b!, -30, 30)]);
    if (points.length >= 3) out.profile = points;
  }
  if (Array.isArray(src.path)) {
    const points = src.path.slice(0, 32).map((pt) => parseVector(pt, 3)).filter((pt): pt is number[] => Boolean(pt))
      .map(([a, b, c]) => [clamp(a!, -30, 30), clamp(b!, -30, 30), clamp(c!, -30, 30)]);
    if (points.length >= 2) out.path = points;
  }
  if (src.tubeRadius !== undefined) {
    const n = finiteNumber(src.tubeRadius);
    if (n !== undefined) out.tubeRadius = clamp(n, 0.002, 2);
  }
  if (src.polarCount !== undefined) {
    const n = finiteNumber(src.polarCount);
    if (n !== undefined && n >= 2) out.polarCount = clamp(Math.round(n), 2, 48);
  }
  if (src.polarRadius !== undefined) {
    const n = finiteNumber(src.polarRadius);
    if (n !== undefined) out.polarRadius = clamp(n, 0, 10);
  }
  if (src.polarTilt !== undefined) {
    const n = finiteNumber(src.polarTilt);
    if (n !== undefined) out.polarTilt = clamp(n, -90, 90);
  }
  if (src.refBox !== undefined) {
    let rawBox: unknown = src.refBox;
    if (typeof rawBox === 'string') {
      try { rawBox = JSON.parse(rawBox); } catch { rawBox = undefined; }
    }
    if (Array.isArray(rawBox) && rawBox.length >= 4) {
      const nums = rawBox.slice(0, 4).map(finiteNumber);
      if (nums.every((n): n is number => n !== undefined && n >= -0.05 && n <= 1.05)) {
        const [x0, y0, x1, y1] = nums as [number, number, number, number];
        const box = [clamp(x0, 0, 1), clamp(y0, 0, 1), clamp(x1, 0, 1), clamp(y1, 0, 1)]
          .map((v) => Math.round(v * 10_000) / 10_000) as [number, number, number, number];
        if (box[2] - box[0] >= 0.005 && box[3] - box[1] >= 0.005) out.refBox = box;
      }
    }
  }
  for (const key of Object.keys(out)) if (!PART_KEYS.has(key)) delete out[key];
  return out;
}

function normalizeBase(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  if (Object.keys(src).some((key) => !['src', 'tint', 'size', 'rotation', 'position', 'nodes'].includes(key))) return undefined;
  const base: Record<string, unknown> = {};
  if (src.tint !== undefined) {
    const c = normalizeColor(src.tint);
    if (!c) return undefined;
    base.tint = c;
  }
  if (src.size !== undefined) {
    const size = parseVector(src.size, 3);
    if (!size) return undefined;
    base.size = size;
  }
  if (src.rotation !== undefined) {
    const rotation = parseVector(src.rotation, 3);
    if (!rotation) return undefined;
    base.rotation = rotation;
  }
  if (src.position !== undefined) {
    const position = parseVector(src.position, 3);
    if (!position) return undefined;
    base.position = position;
  }
  if (src.nodes !== undefined) {
    if (!Array.isArray(src.nodes) || src.nodes.length > 32) return undefined;
    const rows: Record<string, unknown>[] = [];
    for (const item of src.nodes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
      const n = item as Record<string, unknown>;
      if (Object.keys(n).some((key) => !['node', 'hidden', 'tint', 'size', 'rotation', 'position', 'src'].includes(key))) return undefined;
      const node = finiteNumber(n.node);
      if (node === undefined) return undefined;
      const row: Record<string, unknown> = { node: Math.trunc(node) };
      if (n.hidden !== undefined) {
        if (typeof n.hidden !== 'boolean') return undefined;
        row.hidden = n.hidden;
      }
      if (n.tint !== undefined) {
        const tint = normalizeColor(n.tint);
        if (!tint) return undefined;
        row.tint = tint;
      }
      if (n.size !== undefined) {
        const sz = parseVector(n.size, 3);
        if (!sz) return undefined;
        row.size = sz;
      }
      if (n.rotation !== undefined) {
        const rot = parseVector(n.rotation, 3);
        if (!rot) return undefined;
        row.rotation = rot;
      }
      if (n.position !== undefined) {
        const pos = parseVector(n.position, 3);
        if (!pos) return undefined;
        row.position = pos;
      }
      rows.push(row);
    }
    base.nodes = rows;
  }
  return base;
}

function tryParseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function parseJsonLoose(text: string): unknown {
  const direct = tryParseJson(text);
  if (direct !== undefined) return direct;
  const cleaned = text.replace(/,\s*([}\]])/g, '$1');
  return cleaned === text ? undefined : tryParseJson(cleaned);
}

function stripCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /```[^\n]*\n([\s\S]*?)(?:```|$)/.exec(trimmed);
  return fenced?.[1] ? fenced[1].trim() : trimmed;
}

function balancedObjectFrom(text: string, start: number): string | undefined {
  if (start < 0 || text[start] !== '{') return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

/** 输出截断时抢救 parts 数组中已完整闭合的部件对象，减少自动制作手动重试。 */
function salvageTruncatedParts(text: string): unknown {
  const key = /"parts"\s*:\s*\[/.exec(text);
  if (!key) return undefined;
  const parts: unknown[] = [];
  let cursor = key.index + key[0].length;
  while (cursor < text.length && parts.length < MAX_MODEL_PARTS) {
    while (cursor < text.length && /[\s,]/.test(text[cursor]!)) cursor += 1;
    if (text[cursor] !== '{') break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = cursor; i < text.length; i += 1) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) break;
    const parsed = parseJsonLoose(text.slice(cursor, end + 1));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) break;
    parts.push(parsed);
    cursor = end + 1;
  }
  return parts.length > 0 ? { parts } : undefined;
}

function extractJsonValue(raw: string): unknown {
  const text = stripCodeFence(raw);
  const direct = parseJsonLoose(text);
  if (direct !== undefined) return direct;
  const start = text.indexOf('{');
  const balanced = balancedObjectFrom(text, start);
  if (balanced) {
    const parsed = parseJsonLoose(balanced);
    if (parsed !== undefined) return parsed;
  }
  return salvageTruncatedParts(text);
}

/** 容错归一化模型输出：兼容字段别名、字符串数字、缺省 rotation、对象向量与多余字段，避免 M4 返回非规范字段导致整次建模失败。 */
export function normalizeModelOutput(output: unknown, opts: { hasBase: boolean }): Record<string, unknown> | undefined {
  let value = output;
  if (Array.isArray(value)) value = { parts: value };
  if (!value || typeof value !== 'object') return undefined;
  let obj = value as Record<string, unknown>;
  for (const key of ['spec', 'model', 'result', 'output', 'data']) {
    const inner = obj[key];
    if (!('parts' in obj) && !('base' in obj) && inner && typeof inner === 'object' && !Array.isArray(inner)) {
      obj = inner as Record<string, unknown>;
      break;
    }
  }
  const rawParts = obj.parts;
  let list: unknown[];
  if (Array.isArray(rawParts)) list = rawParts;
  else if (rawParts && typeof rawParts === 'object') {
    const vals = Object.values(rawParts as Record<string, unknown>);
    list = vals.every((v) => typeof v === 'string') ? vals : vals;
    if (!Array.isArray(list)) list = [];
  } else if (rawParts === undefined && opts.hasBase) list = [];
  else return undefined;
  if (list.length > 0 && list.every((item) => typeof item === 'string')) {
    // 模型偶尔把 parts 直接写成 JSON 字符串
    try {
      const parsed = JSON.parse(list.join(''));
      if (Array.isArray(parsed)) list = parsed;
      else return undefined;
    } catch { return undefined; }
  }
  const normalizedParts = list.slice(0, MAX_MODEL_PARTS).map((item, i) => normalizePart(item, i))
    .filter((item): item is Record<string, unknown> => Boolean(item));
  const seenParts = new Set<string>();
  const parts = normalizedParts.filter((part) => {
    const key = JSON.stringify(part);
    if (seenParts.has(key)) return false;
    seenParts.add(key);
    return true;
  });
  if (list.length > 0 && parts.length === 0) return undefined;
  const out: Record<string, unknown> = { parts };
  if (obj.base !== undefined) {
    const base = normalizeBase(obj.base);
    if (base === undefined) return undefined;
    out.base = base;
  }
  return out;
}

export async function generateModel(params: unknown, root: string, signal: AbortSignal): Promise<ModelSpec> {
  const parsed = request.safeParse(params);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '请提供有效的工程、当前模型和 1 到 1500 字的建模要求。');
  const { projectId, prompt, spec, review, referenceImageId } = parsed.data;
  const detail = parsed.data.detail ?? 'medium';
  const subject = parsed.data.subject ?? 'prop';
  const referenceBytes = referenceImageId ? await readVerifiedReference(root, referenceImageId, signal) : undefined;
  const { current, catalog } = await describe(root, spec);
  const referenceAttached = Boolean(referenceBytes);
  const guidance = buildAdaModelGuidance({ detail, subject, referenceAttached })
    + (referenceAttached ? REF_BOX_GUIDANCE : '');
  const coder = await getClipTarget(root, 'code', { projectId });
  const checkpointKey = spec === undefined && parsed.data.review === false && referenceImageId !== undefined
    ? modelCheckpointKey({
        projectId,
        subject,
        prompt,
        referenceImageId,
        detail,
        method: coder.source ?? 'unknown',
        model: `${coder.modelId}|${coder.actualModel ?? ''}`,
      })
    : undefined;
  if (checkpointKey) {
    signal.throwIfAborted();
    let cached: ModelSpec | undefined;
    try {
      cached = await readModelCheckpoint(root, checkpointKey, signal);
    } catch (err) {
      if (signal.aborted) throw err;
    }
    if (cached) {
      signal.throwIfAborted();
      return cached;
    }
  }
  const designTask = referenceAttached
    ? {
        designBasis: 'reference_image_bound_to_initial_design_task',
        referenceRule: '参考图与用户文字共同构成首发设计依据：轮廓/识别点/比例/材质以参考图为准；参考图未见且任务未要求的结构不得编造，遮挡补全需标「推断」。',
        prompt, current, catalog, detail, subject, referenceAttached: true,
      }
    : { prompt, current, catalog, detail, subject };
  const raw = referenceBytes
    ? await filmChat(
        coder, signal, () => {}, guidance,
        designTask,
        undefined,
        [referenceBytes.toString('base64')],
      )
    : await filmChat(coder, signal, () => {}, guidance, designTask, tool(catalog));
  const invalid = new StoreError('INVALID_MODEL', '建模结果不符合规范或引用了未知部件，原模型未改变。请简化描述后再试。');
  const extracted = extractJsonValue(raw);
  if (extracted === undefined) throw invalid;
  const output = normalizeModelOutput(extracted, { hasBase: Boolean(spec?.base) });
  if (!output) throw invalid;
  if (spec?.base) {
    const rawBase = (extracted as { base?: unknown })?.base;
    if (!rawBase || typeof rawBase !== 'object' || Array.isArray(rawBase) || 'src' in rawBase) throw invalid;
    if (!output.base || typeof output.base !== 'object' || Array.isArray(output.base)) throw invalid;
    output.base = { ...(output.base as Record<string, unknown>), src: spec.base.src };
  } else if (output.base !== undefined) throw invalid;
  const result = ModelSpecSchema.safeParse(output);
  const ids = new Set(catalog.map(o => o.node));
  if (!result.success || result.data.base?.nodes?.some(item => !ids.has(item.node))) throw invalid;

  let best = result.data;
  const shouldReview = review ?? (!spec?.base && best.parts.length >= 4 && coder.modelId === 'MiniMax-M4');
  if (shouldReview && !spec?.base) {
    for (let round = 1; round <= 2; round += 1) {
      if (signal.aborted) break;
      try {
        const warnings = [...new Set([
          ...auditModelSceneGraph(best),
          ...auditMasterSpec(best, { detail, subject, referenceAttached }),
        ])];
        const sheet = await renderModelReviewSheet({ spec: best, signal });
        const reviewRaw = await filmChat(
          coder,
          signal,
          () => {},
          reviewGuidance,
          {
            round, prompt, geometryWarnings: warnings, currentSpec: best,
            detail, subject, referenceAttached, masterProfile: masterProfileFor(detail),
          },
          reviewTool(),
          [sheet.jpegBase64],
        );
        // 服务端实测 referenceDetail 不允许由模型输出；审查修正仅保留部件声明。
        const rawDecision = extractJsonValue(reviewRaw);
        const sanitizedDecision = (() => {
          if (!rawDecision || typeof rawDecision !== 'object' || Array.isArray(rawDecision)) return rawDecision;
          const obj = rawDecision as Record<string, unknown>;
          const fixed = obj.fixed;
          if (!fixed || typeof fixed !== 'object' || Array.isArray(fixed)) return rawDecision;
          const rawParts = (fixed as Record<string, unknown>).parts;
          if (!Array.isArray(rawParts)) return rawDecision;
          const parts = rawParts.map((part) => {
            if (!part || typeof part !== 'object' || Array.isArray(part)) return part;
            const { referenceDetail: _drop, ...rest } = part as Record<string, unknown>;
            return rest;
          });
          return { ...obj, fixed: { ...(fixed as Record<string, unknown>), parts } };
        })();
        const decision = z.object({
          approved: z.boolean(),
          score: z.number().min(1).max(10).optional(),
          gates: ModelReviewGatesSchema.optional(),
          comment: z.string().trim().max(300).optional(),
          suggestedTags: z.array(z.string().trim().min(1).max(24)).max(8).optional(),
          issues: z.array(z.string()).default([]),
          fixed: z.object({ parts: z.array(ModelPartSchema).min(1).max(MAX_MODEL_PARTS) }).strict().optional(),
        }).strict().safeParse(sanitizedDecision);
        if (!decision.success) break;
        const evaluated = evaluateAdaReview({
          approved: decision.data.approved && warnings.length === 0,
          score: decision.data.score,
          gates: decision.data.gates,
          comment: decision.data.comment,
          tags: decision.data.suggestedTags,
        });
        const reviewMeta = evaluated.review;
        if (reviewMeta.approved) {
          best = { ...best, review: reviewMeta };
          break;
        }
        if (decision.data.fixed) {
          // 审查修正输出常省略 refBox：按部件名保留原估算框，便于后续服务端像素测量。
          const priorRefBoxes = new Map(best.parts.filter((part) => part.refBox).map((part) => [part.name, part.refBox!]));
          const fixedParts = decision.data.fixed.parts.map((part) => {
            const { referenceDetail: _drop, ...rest } = part;
            const refBox = rest.refBox ?? priorRefBoxes.get(rest.name);
            return refBox ? { ...rest, refBox } : rest;
          });
          const checked = ModelSpecSchema.safeParse({ parts: fixedParts, review: reviewMeta });
          if (checked.success) best = checked.data;
        } else if (decision.data.approved) {
          best = { ...best, review: reviewMeta };
          break;
        }
      } catch {
        // 审查轮失败时保留当前已校验通过的模型，不阻断建模流程
        break;
      }
    }
  }
  // 仅在附带已校验参考图的新建模结果上，按估算框测量真实原图像素细节并写入可验证 referenceDetail。
  // 无映射、坏框、旧/无法解码夹具或超限图均原样返回，不阻断既有四档建模流程。
  if (referenceAttached && referenceImageId && !best.base) {
    best = await attachReferenceDetails(best, referenceBytes!, referenceImageId, signal);
    signal.throwIfAborted();
  }
  if (checkpointKey && !best.base) {
    signal.throwIfAborted();
    try {
      await writeModelCheckpoint(root, checkpointKey, best, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      // 断点写入失败不得破坏已完成的建模结果
    }
  }
  return best;
}
