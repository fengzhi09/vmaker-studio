import { z } from 'zod';
import { SoundClipSchema, type SoundClip } from './sound';
export * from './sound';
export * from './providers';
export * from './mcp-token';
import { CinemaSchema, type Cinema } from './cinema';
export * from './cinema';
export * from './library';
export * from './detail';
export * from './character-parts';
import { LiveAnimationSchema, MAX_MODELS_PER_SHOT, ModelClipSchema, type ModelClip } from './model';
export * from './model';
export * from './asset-pack';
export * from './ada-scene-graph';
export * from './workflow-modes';
export * from './storyboard';
export * from './tripo';
export * from './objects';
import { MotionSchema, type Motion } from './motion';
import { effectFields } from './typography';
export * from './motion';
export * from './typography';
export * from './project-media';
export * from './model-rerender';
export * from './reconstruction';
export * from './assembly';
export * from './industrial-audit';
export * from './density-grade';
export * from './density-grade-schema';

export const FPS = 30;

export type Style = 'paper' | 'night' | 'mint';

export type ImageAsset = { id: string; prompt: string; model: string };

export type AnimationAsset = z.infer<typeof AnimationAssetSchema>;
export type ShotForm = z.infer<typeof ShotFormSchema>;

export type VoiceAsset = {
  id: string;
  text: string;
  voice: string;
  speed: number;
  frames: number;
  model: string;
};

export type Scene = z.infer<typeof SceneSchema>;
export type TextFont = z.infer<typeof TextFontSchema>;
export type TextStyle = z.infer<typeof TextStyleSchema>;
export type TextLayer = z.infer<typeof TextLayerSchema>;
export type ShotText = z.infer<typeof ShotTextSchema>;

export type SeriesKind = z.infer<typeof SeriesKindSchema>;
export type SeriesMeta = z.infer<typeof SeriesMetaSchema>;

export type Shot = {
  id: string;
  frames: number;
  art: 'type' | 'paper0' | 'paper1' | 'paper2';
  form?: ShotForm;
  direction?: string;
  speaker?: string;
  draft: { title: string; caption: string };
  choices: Scene[];
  selected: number;
  placed: Scene;
  voice?: VoiceAsset;
  text?: ShotText;
  motion?: Motion;
  models3d?: ModelClip[];
  cinema?: Cinema;
};

export type VoiceState = 'none' | 'stale' | 'short' | 'ready';

export type Project = {
  id: string;
  name: string;
  revision: number;
  series?: SeriesMeta;
  shots: Shot[];
  sounds?: SoundClip[];
};

const STYLES = ['mint', 'paper', 'night'] as const;
export const StyleSchema = z.enum(['paper', 'night', 'mint']);
export const ShotFormSchema = z.enum(['template', 'image', 'animation', 'video']);
const ACCENT_RE = /^#[0-9a-fA-F]{6}$/;
const MEDIA_ID_RE = /^[0-9a-f]{64}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const VOICE_ID_RE = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff ._()-]{0,99}$/;
const MODEL_MSG = '模型名需为 1-100 位字母数字或 ._:-/';
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const charLen = (text: string): number => Array.from(text).length;
const hasLoneSurrogate = (text: string): boolean => LONE_SURROGATE_RE.test(text);
const noLoneSurrogate = (value: string) => !hasLoneSurrogate(value);

const TextFontSchema = z.enum(['sans', 'serif', 'kai', 'hei']);
const TextStyleSchema = z.object({
  font: TextFontSchema.optional(),
  size: z.number().int().min(12).max(144).optional(),
  color: z.string().regex(ACCENT_RE, '文字颜色需为 #rrggbb').optional(),
  ...effectFields,
}).strict().refine(style => (style.start ?? 0) < (style.end ?? 1800), '文字出点须晚于入点');

const percent = z.number().min(0).max(100);
const TextLayerSchema = z.object({
  id: z.string().uuid(),
  text: z.string()
    .refine((s) => s.trim().length > 0 && charLen(s) <= 100, '文字需为 1-100 字，不能全为空白')
    .refine(noLoneSurrogate, '包含孤立代理字符'),
  x: percent,
  y: percent,
  style: TextStyleSchema.optional(),
}).strict();

export const ShotTextSchema = z.object({
  title: TextStyleSchema.optional(),
  caption: TextStyleSchema.optional(),
  layers: z.array(TextLayerSchema).max(12, '每个镜头最多添加 12 层文字')
    .refine((layers) => new Set(layers.map((layer) => layer.id.toLowerCase())).size === layers.length, '文字层 id 重复')
    .optional(),
}).strict();

export const ImageAssetSchema = z.object({
  id: z.string().regex(MEDIA_ID_RE, '图片 id 需为 64 位小写十六进制'),
  prompt: z
    .string()
    .refine((s) => s.trim().length > 0 && charLen(s) >= 1 && charLen(s) <= 1500, '图片提示词需为 1-1500 字')
    .refine(noLoneSurrogate, '包含孤立代理字符'),
  model: z.string().regex(MODEL_RE, MODEL_MSG),
});

export const AnimationAssetSchema = z.object({
  id: z.string().regex(MEDIA_ID_RE, '视频 id 需为 64 位小写十六进制'),
  live: LiveAnimationSchema.optional(),
  frames: z.number().int().min(1).max(1800),
  model: z.enum(['MiniMax-M4', 'MiniMax-Hailuo-2.3', 'MiniMax-H3-Video', 'local']),
  prompt: z.string()
    .refine((s) => s.trim().length > 0 && charLen(s) <= 1500, '动画提示词需为 1-1500 字')
    .refine(noLoneSurrogate, '包含孤立代理字符'),
});

export const VoiceAssetSchema = z.object({
  id: z.string().regex(MEDIA_ID_RE, '配音 id 需为 64 位小写十六进制'),
  text: z
    .string()
    .refine((s) => s.trim().length > 0 && charLen(s) >= 1 && charLen(s) <= 64, '配音文本需为 1-64 字')
    .refine(noLoneSurrogate, '包含孤立代理字符'),
  voice: z
    .string()
    .regex(VOICE_ID_RE, '音色 id 需为 1-100 位有效字符，且首尾不能为空白')
    .refine((s) => s === s.trim(), '音色 id 首尾不能为空白'),
  speed: z.number().finite('语速需为有限数字').min(0.5, '语速需在 0.5-2 之间').max(2, '语速需在 0.5-2 之间'),
  frames: z.number().int('配音帧数需为整数').min(1, '配音帧数需在 1-1800 之间').max(1800, '配音帧数需在 1-1800 之间'),
  model: z.string().regex(MODEL_RE, MODEL_MSG),
});

export const SceneSchema = z.object({
  title: z.string().refine((s) => charLen(s) >= 1 && charLen(s) <= 32, '标题需为 1-32 字').refine(noLoneSurrogate, '包含孤立代理字符'),
  caption: z.string().refine((s) => charLen(s) >= 1 && charLen(s) <= 64, '正文需为 1-64 字').refine(noLoneSurrogate, '包含孤立代理字符'),
  style: StyleSchema,
  accent: z.union([z.literal(''), z.string().regex(ACCENT_RE)]),
  image: ImageAssetSchema.optional(),
  animation: AnimationAssetSchema.optional(),
}).refine((scene) => !(scene.image && scene.animation), '同一候选只能使用图片或视频中的一种');

const DraftSchema = z.object({
  title: z.string().refine((s) => charLen(s) <= 32, '标题最多 32 字').refine(noLoneSurrogate, '包含孤立代理字符'),
  caption: z.string().refine((s) => charLen(s) <= 64, '正文最多 64 字').refine(noLoneSurrogate, '包含孤立代理字符'),
});

export const SeriesKindSchema = z.enum(['drama', 'mv', 'product']);

export const WorkspaceContainerSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim()
    .refine((s) => charLen(s) >= 1 && charLen(s) <= 40, '项目名称需为 1-40 字')
    .refine(noLoneSurrogate, '包含孤立代理字符'),
  description: z.string().trim()
    .refine((s) => charLen(s) <= 160, '项目简介最多 160 字')
    .refine(noLoneSurrogate, '包含孤立代理字符')
    .optional(),
  createdAt: z.string().max(40).optional(),
}).strict();
export type WorkspaceContainer = z.infer<typeof WorkspaceContainerSchema>;

export const WorkspaceListSchema = z.object({
  revision: z.number().int().nonnegative().safe(),
  items: z.array(WorkspaceContainerSchema),
}).strict().refine(({ items }) => new Set(items.map((i) => i.id)).size === items.length, '项目编号重复');
export type WorkspaceList = z.infer<typeof WorkspaceListSchema>;

export const SeriesMetaSchema = z.object({
  name: z.string().trim()
    .refine((s) => charLen(s) >= 1 && charLen(s) <= 40, '系列名需为 1-40 字')
    .refine(noLoneSurrogate, '包含孤立代理字符'),
  kind: SeriesKindSchema.optional(),
  season: z.number().int().min(1, '分组序号需为正整数').max(99, '分组序号最多 99'),
  episode: z.number().int().min(1, '条目序号需为正整数').max(999, '条目序号最多 999'),
}).strict();

export function seriesKindOf(series?: SeriesMeta): SeriesKind {
  return series?.kind ?? 'drama';
}

export function formatSeriesCode(series?: SeriesMeta): string {
  if (!series) return '';
  const ep = String(series.episode).padStart(2, '0');
  const kind = seriesKindOf(series);
  if (kind === 'mv') return `MV ${ep}`;
  if (kind === 'product') return `广告 ${ep}`;
  return `S${String(series.season).padStart(2, '0')}E${ep}`;
}

export function summarizeProjectKinds(items: ReadonlyArray<{ series?: SeriesMeta }>): {
  total: number;
  product: number;
  mv: number;
  drama: number;
  kinds: SeriesKind[];
  text: string;
} {
  let product = 0;
  let mv = 0;
  let drama = 0;
  for (const item of items) {
    const kind = seriesKindOf(item.series);
    if (kind === 'product') product += 1;
    else if (kind === 'mv') mv += 1;
    else drama += 1;
  }
  const parts: string[] = [];
  const kinds: SeriesKind[] = [];
  if (product > 0) { parts.push(`${product} 条广告`); kinds.push('product'); }
  if (mv > 0) { parts.push(`${mv} 首 MV`); kinds.push('mv'); }
  if (drama > 0) { parts.push(`${drama} 集短剧`); kinds.push('drama'); }
  return {
    total: items.length,
    product,
    mv,
    drama,
    kinds,
    text: parts.join(' · ') || `${items.length} 条视频`,
  };
}

export function seriesKindLabels(kind: SeriesKind): {
  groupBadge: string;
  shortLabel: string;
  unitLabel: string;
  addLabel: (next: SeriesMeta) => string;
  route: 'mv' | 'product' | 'custom';
} {
  if (kind === 'mv') {
    return {
      groupBadge: 'MV',
      shortLabel: '音乐 MV',
      unitLabel: '首 MV',
      addLabel: (next) => `+ 新增 MV ${String(next.episode).padStart(2, '0')}`,
      route: 'mv',
    };
  }
  if (kind === 'product') {
    return {
      groupBadge: '广告',
      shortLabel: '产品广告',
      unitLabel: '条广告',
      addLabel: (next) => `+ 新增广告 ${String(next.episode).padStart(2, '0')}`,
      route: 'product',
    };
  }
  return {
    groupBadge: '短剧',
    shortLabel: '剧集 / 短片',
    unitLabel: '集',
    addLabel: (next) => `+ 新增 S${String(next.season).padStart(2, '0')}E${String(next.episode).padStart(2, '0')}`,
    route: 'custom',
  };
}

export const ShotSchema = z
  .object({
    id: z.string().uuid(),
    frames: z.number().int().min(30).max(1800),
    art: z.enum(['type', 'paper0', 'paper1', 'paper2']),
    form: ShotFormSchema.optional(),
    direction: z.string().refine((s) => charLen(s) <= 1000, '分镜说明最多 1000 字').refine(noLoneSurrogate, '包含孤立代理字符').optional(),
    speaker: z.string().trim()
      .refine((s) => charLen(s) >= 1 && charLen(s) <= 24, '说话人需为 1-24 字')
      .refine(noLoneSurrogate, '包含孤立代理字符').optional(),
    draft: DraftSchema,
    choices: z.array(SceneSchema).min(1).max(3),
    selected: z.number().int().min(0),
    placed: SceneSchema,
    voice: VoiceAssetSchema.optional(),
    text: ShotTextSchema.optional(),
    motion: MotionSchema.optional(),
    models3d: z.array(ModelClipSchema).max(MAX_MODELS_PER_SHOT)
      .refine(a => new Set(a.map(c => c.id)).size === a.length, '3D 物体编号重复').optional(),
    cinema: CinemaSchema.optional(),
  })
  .superRefine((shot, ctx) => {
    if (shot.models3d?.some(c => c.end > shot.frames)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['models3d'], message: '3D 物体超出镜头范围' });
    }
    const motion = shot.motion;
    const trim = motion?.trim;
    const video = shot.placed.animation;
    if (video && trim?.src === video.id && trim.end > video.frames) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['motion', 'trim'], message: '出点超出源视频范围' });
    }
    const tracks = [motion?.main, ...motion?.layers ?? []];
    if (tracks.some(t => t?.keys?.some(k => k.frame >= shot.frames)) ||
        motion?.layers?.some(layer => layer.end > shot.frames)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['motion'], message: '叠加画面或关键帧超出镜头范围' });
    }
    if (shot.selected >= shot.choices.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['selected'],
        message: 'selected 超出候选范围',
      });
    }
  });

export const ProjectSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().refine((s) => charLen(s) >= 1 && charLen(s) <= 60, '项目名需为 1-60 字').refine(noLoneSurrogate, '包含孤立代理字符'),
    revision: z.number().int().min(0),
    series: SeriesMetaSchema.optional(),
    shots: z.array(ShotSchema).min(1).max(300),
    sounds: z.array(SoundClipSchema).max(64)
      .refine(sounds => new Set(sounds.map(s => s.id.toLowerCase())).size === sounds.length, '音频编号重复').optional(),
  })
  .superRefine((project, ctx) => {
    const seen = new Set<string>();
    project.shots.forEach((shot, i) => {
      if (seen.has(shot.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['shots', i, 'id'], message: '镜头 id 重复' });
      }
      seen.add(shot.id);
    });
  });

const MIN_FRAMES = 3 * FPS;
const MAX_FRAMES = 60 * FPS;
const MAX_CAPTION = 64;
const MAX_TITLE = 32;
const MAX_NAME = 60;
const MAX_SHOTS = 300;
const CHARS_PER_SECOND = 5;
const SENTENCE_END = '。！？!?；;…';
const CLAUSE_END = '，,、：:';
const CN_NUMBERS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

function actTitle(index: number): string {
  const n = index + 1;
  return `第${n <= 10 ? CN_NUMBERS[n - 1] : n}幕`;
}

function estimateFrames(text: string): number {
  const count = charLen(text.replace(/\s+/g, ''));
  const raw = Math.round((count / CHARS_PER_SECOND) * FPS);
  return Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, raw));
}

function splitByDelimiters(text: string, delimiters: string): string[] {
  const out: string[] = [];
  let buf = '';
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    buf += ch;
    if (delimiters.includes(ch)) {
      while (i + 1 < chars.length && (delimiters.includes(chars[i + 1]) || '”’」』）)'.includes(chars[i + 1]))) {
        i++;
        buf += chars[i];
      }
      out.push(buf);
      buf = '';
    }
  }
  if (buf) out.push(buf);
  return out;
}

function hardSplit(text: string, size: number): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out;
}

function packParts(parts: string[], limit: number): string[] {
  const out: string[] = [];
  let buf = '';
  for (const part of parts) {
    const len = charLen(part);
    if (len > limit) {
      if (buf) {
        out.push(buf);
        buf = '';
      }
      const sub = splitByDelimiters(part, CLAUSE_END);
      if (sub.length > 1) {
        out.push(...packParts(sub, limit));
      } else {
        out.push(...hardSplit(part, limit));
      }
      continue;
    }
    if (charLen(buf) + len > limit) {
      out.push(buf);
      buf = part;
    } else {
      buf += part;
    }
  }
  if (buf) out.push(buf);
  return out;
}

function splitClauses(sentence: string): string[] {
  if (charLen(sentence) <= MAX_CAPTION) return [sentence];
  const clauses = splitByDelimiters(sentence, CLAUSE_END);
  if (clauses.length > 1) return packParts(clauses, MAX_CAPTION);
  return hardSplit(sentence, MAX_CAPTION);
}

function buildScene(title: string, caption: string, style: Style): Scene {
  return { title, caption, style, accent: '' };
}

export function makeShot(text: string, index: number): Shot {
  if (!Number.isInteger(index) || index < 0) throw new Error('镜头序号必须是非负整数');
  if (typeof text !== 'string' || hasLoneSurrogate(text)) throw new Error('镜头正文包含非法字符');
  const body = text.trim();
  if (!body) throw new Error('镜头正文不能为空');
  if (charLen(body) > MAX_CAPTION) throw new Error(`镜头正文超过 ${MAX_CAPTION} 字，请先分镜`);
  const title = actTitle(index);
  if (charLen(title) > MAX_TITLE) throw new Error('标题超过 32 字');
  const styles: [Style, Style] = [STYLES[index % STYLES.length], STYLES[(index + 1) % STYLES.length]];
  const choices: Scene[] = styles.map((style) => buildScene(title, body, style));
  return {
    id: crypto.randomUUID(),
    frames: estimateFrames(body),
    art: 'type',
    draft: { title, caption: body },
    choices,
    selected: 0,
    placed: { ...choices[0] },
  };
}

function splitParagraphs(text: string): string[] {
  const bodies: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    for (const sentence of splitByDelimiters(trimmed, SENTENCE_END)) {
      bodies.push(...splitClauses(sentence));
    }
  }
  return bodies;
}

export function makeProject(name: string, text: string): Project {
  if (typeof name !== 'string' || hasLoneSurrogate(name)) throw new Error('项目名包含非法字符');
  const trimmedName = name.trim();
  if (charLen(trimmedName) < 1 || charLen(trimmedName) > MAX_NAME) throw new Error('项目名需为 1-60 字');
  if (typeof text !== 'string' || hasLoneSurrogate(text)) throw new Error('文稿包含非法字符');
  if (!text.trim()) throw new Error('文稿不能为空');
  const bodies = splitParagraphs(text);
  if (bodies.length === 0) throw new Error('文稿不能为空');
  if (bodies.length > MAX_SHOTS) {
    throw new Error(`文稿过长：最多生成 ${MAX_SHOTS} 个镜头，当前需要 ${bodies.length} 个`);
  }
  const project: Project = {
    id: crypto.randomUUID(),
    name: trimmedName,
    revision: 0,
    shots: bodies.map((body, i) => makeShot(body, i)),
  };
  return validateProject(project);
}

const SCENE_HEADING_RE = /^(?:(?:第\s*\d+\s*场|场景\s*\d*|Scene\s*\d+|INT\.?|EXT\.?|内景|外景)\s*[：:.\-—\s]\s*(.+)|【(?:场景|内景|外景)】\s*(.+))$/i;
const DIALOGUE_LINE_RE = /^([^\s：:（）()【】\[\]，,。！？!?]{1,12})(?:\s*[（(]([^）)]{1,40})[）)])?\s*[：:]\s*(.+)$/;

/** 判断文稿是否包含场景头或“角色：台词”剧本格式。 */
export function looksLikeDramaScript(text: string): boolean {
  let hits = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (SCENE_HEADING_RE.test(line) || DIALOGUE_LINE_RE.test(line)) {
      hits += 1;
      if (hits >= 1) return true;
    }
  }
  return false;
}

/** 按短剧剧本格式解析：剥离场次头与说话人前缀，避免配音读出“场景1”或“角色名：”。 */
export function parseScriptProject(name: string, text: string, series?: SeriesMeta): Project {
  if (typeof name !== 'string' || hasLoneSurrogate(name)) throw new Error('项目名包含非法字符');
  const trimmedName = name.trim();
  if (charLen(trimmedName) < 1 || charLen(trimmedName) > MAX_NAME) throw new Error('项目名需为 1-60 字');
  if (typeof text !== 'string' || hasLoneSurrogate(text)) throw new Error('文稿包含非法字符');
  if (!text.trim()) throw new Error('文稿不能为空');

  type ParsedBeat = { title: string; caption: string; speaker?: string; direction?: string };
  const beats: ParsedBeat[] = [];
  let currentScene = '';

  const clipTitle = (raw: string, fallback: string) => {
    const clean = raw.trim();
    if (!clean) return fallback;
    return Array.from(clean).slice(0, MAX_TITLE).join('');
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sceneMatch = SCENE_HEADING_RE.exec(line);
    if (sceneMatch) {
      currentScene = (sceneMatch[1] ?? sceneMatch[2] ?? '').trim();
      continue;
    }
    const dialogMatch = DIALOGUE_LINE_RE.exec(line);
    if (dialogMatch) {
      const speaker = dialogMatch[1]!.trim();
      const stageNote = dialogMatch[2]?.trim();
      const speech = dialogMatch[3]!.trim();
      const parts: string[] = [];
      for (const sentence of splitByDelimiters(speech, SENTENCE_END)) {
        parts.push(...splitClauses(sentence));
      }
      const dirParts = [currentScene && `场景：${currentScene}`, `${speaker}${stageNote ? `（${stageNote}）` : ''}对白`, speech].filter(Boolean);
      const direction = Array.from(dirParts.join('。')).slice(0, 1000).join('');
      for (const part of parts) {
        const title = clipTitle(currentScene ? `${speaker} · ${currentScene}` : speaker, speaker);
        beats.push({ title, caption: part, speaker, direction });
      }
      continue;
    }
    // 普通动作描写 / 旁白
    const cleaned = line.replace(/^[（(](.+)[）)]$/, '$1').trim() || line;
    const parts: string[] = [];
    for (const sentence of splitByDelimiters(cleaned, SENTENCE_END)) {
      parts.push(...splitClauses(sentence));
    }
    const dirParts = [currentScene && `场景：${currentScene}`, cleaned].filter(Boolean);
    const direction = Array.from(dirParts.join('。')).slice(0, 1000).join('');
    for (const part of parts) {
      const title = clipTitle(currentScene || actTitle(beats.length), actTitle(beats.length));
      beats.push({ title, caption: part, direction });
    }
  }

  // 若整段都是场景标题没有对白/动作，回退按普通文本拆
  if (beats.length === 0) {
    const base = makeProject(trimmedName, text);
    return series ? validateProject({ ...base, series }) : base;
  }
  if (beats.length > MAX_SHOTS) {
    throw new Error(`文稿过长：最多生成 ${MAX_SHOTS} 个镜头，当前需要 ${beats.length} 个`);
  }
  const shots = beats.map((beat, i) => {
    const shot = makeShot(beat.caption, i);
    const title = beat.title;
    const choices = shot.choices.map((c) => ({ ...c, title }));
    return {
      ...shot,
      ...(beat.speaker ? { speaker: beat.speaker } : {}),
      ...(beat.direction ? { direction: beat.direction } : {}),
      draft: { title, caption: beat.caption },
      choices,
      placed: { ...choices[0] },
    };
  });
  return validateProject({
    id: crypto.randomUUID(),
    name: trimmedName,
    revision: 0,
    ...(series ? { series } : {}),
    shots,
  });
}

export type ScriptPrepScene = {
  key: string;
  name: string;
  brief: string;
  shotIndices: number[];
};

export type ScriptPrepCharacter = {
  name: string;
  brief: string;
  lineCount: number;
  shotIndices: number[];
};

export type ScriptPrepPlan = {
  scenes: ScriptPrepScene[];
  characters: ScriptPrepCharacter[];
  shotScenes: Array<string | undefined>;
  shotCharacters: string[][];
};

function shortSceneKey(raw: string): string {
  const firstClause = raw.split(/[，,。；;（(]/)[0]?.trim() || raw.trim();
  return Array.from(firstClause).slice(0, 14).join('') || '未命名场景';
}

const VOCAL_CUE_RE = /^(?:低声|轻声|冷声|大声|小声|冷笑|苦笑|微笑|笑|叹气|沉默|哽咽|哭|怒|怒吼|咆哮|喃喃|自语|颤声|急促|缓缓|平静|淡淡|认真|惊讶|疑惑|点头|摇头|起身|转身|抬头|低头|停顿|画外音|旁白|OS|VO)$/i;
const VOICEOVER_SPEAKER_RE = /^(?:旁白|广告旁白|解说|画外音|解说员|旁白君|主持|主持人|播音|OS|VO|Narrator)$/i;

function isVocalOrBriefCue(note: string): boolean {
  const clean = note.trim();
  if (!clean) return true;
  if (VOCAL_CUE_RE.test(clean)) return true;
  return Array.from(clean).length <= 3 && !/[衣裙袍帽发眼镜鞋伞灯箱剑包]/.test(clean);
}

/** 通读整集剧本，自动提取去重后的场景清单与人物清单，并记录每项对应的镜头索引。 */
export function extractScriptPrep(text: string): ScriptPrepPlan {
  const scenesMap = new Map<string, ScriptPrepScene>();
  const charsMap = new Map<string, ScriptPrepCharacter>();
  const shotScenes: Array<string | undefined> = [];
  const shotCharacters: string[][] = [];
  let currentSceneKey: string | undefined;
  let currentSceneRaw = '';

  const ensureScene = (raw: string): ScriptPrepScene => {
    const name = shortSceneKey(raw);
    const existing = scenesMap.get(name);
    if (existing) {
      if (raw.length > existing.brief.length) existing.brief = Array.from(raw).slice(0, 500).join('');
      return existing;
    }
    const created: ScriptPrepScene = {
      key: name,
      name,
      brief: Array.from(raw.trim()).slice(0, 500).join(''),
      shotIndices: [],
    };
    scenesMap.set(name, created);
    return created;
  };

  const ensureChar = (rawName: string): ScriptPrepCharacter => {
    const name = Array.from(rawName.trim()).slice(0, 14).join('');
    const existing = charsMap.get(name);
    if (existing) return existing;
    const created: ScriptPrepCharacter = {
      name,
      brief: '影视写实角色，清晰五官与完整服饰细节。',
      lineCount: 0,
      shotIndices: [],
    };
    charsMap.set(name, created);
    return created;
  };

  const charNotes = new Map<string, string[]>();
  const appendCharNote = (name: string, note: string) => {
    const clean = note.trim();
    if (!clean || isVocalOrBriefCue(clean)) return;
    const arr = charNotes.get(name) ?? [];
    if (!arr.includes(clean) && arr.length < 3) arr.push(clean);
    charNotes.set(name, arr);
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sceneMatch = SCENE_HEADING_RE.exec(line);
    if (sceneMatch) {
      currentSceneRaw = (sceneMatch[1] ?? sceneMatch[2] ?? '').trim();
      if (currentSceneRaw) {
        currentSceneKey = ensureScene(currentSceneRaw).key;
      }
      continue;
    }
    const dialogMatch = DIALOGUE_LINE_RE.exec(line);
    if (dialogMatch) {
      const speakerName = dialogMatch[1]!.trim();
      const stageNote = dialogMatch[2]?.trim();
      const speech = dialogMatch[3]!.trim();
      const isVoiceover = VOICEOVER_SPEAKER_RE.test(speakerName);
      const char = isVoiceover ? undefined : ensureChar(speakerName);
      if (char && stageNote) appendCharNote(char.name, stageNote);
      const parts: string[] = [];
      for (const sentence of splitByDelimiters(speech, SENTENCE_END)) {
        parts.push(...splitClauses(sentence));
      }
      for (let i = 0; i < parts.length; i++) {
        const shotIdx = shotScenes.length;
        shotScenes.push(currentSceneKey);
        if (char) {
          shotCharacters.push([char.name]);
          char.lineCount += 1;
          if (!char.shotIndices.includes(shotIdx)) char.shotIndices.push(shotIdx);
        } else {
          shotCharacters.push([]);
        }
        if (currentSceneKey) {
          const sc = scenesMap.get(currentSceneKey);
          if (sc && !sc.shotIndices.includes(shotIdx)) sc.shotIndices.push(shotIdx);
        }
      }
      continue;
    }
    // 动作描写 / 环境描写行（不把人物动作污染进静态场景设定）
    const cleaned = line.replace(/^[（(](.+)[）)]$/, '$1').trim() || line;
    const parts: string[] = [];
    for (const sentence of splitByDelimiters(cleaned, SENTENCE_END)) {
      parts.push(...splitClauses(sentence));
    }
    for (let i = 0; i < parts.length; i++) {
      const shotIdx = shotScenes.length;
      shotScenes.push(currentSceneKey);
      shotCharacters.push([]);
      if (currentSceneKey) {
        const sc = scenesMap.get(currentSceneKey);
        if (sc && !sc.shotIndices.includes(shotIdx)) sc.shotIndices.push(shotIdx);
      }
    }
  }

  // 二次扫描动作描写：把提到已识别角色名字的动作行关联到该角色，并提炼外貌/道具线索（不重复拼接角色名）
  const allNames = [...charsMap.keys()];
  if (allNames.length > 0) {
    let idx = 0;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || SCENE_HEADING_RE.test(line)) continue;
      const dialogMatch = DIALOGUE_LINE_RE.exec(line);
      if (dialogMatch) {
        const speech = dialogMatch[3]!.trim();
        let count = 0;
        for (const sentence of splitByDelimiters(speech, SENTENCE_END)) count += splitClauses(sentence).length;
        idx += count;
        continue;
      }
      const cleaned = line.replace(/^[（(](.+)[）)]$/, '$1').trim() || line;
      let count = 0;
      for (const sentence of splitByDelimiters(cleaned, SENTENCE_END)) count += splitClauses(sentence).length;
      for (const name of allNames) {
        if (cleaned.includes(name)) {
          const stripped = cleaned.startsWith(name) ? cleaned.slice(name.length).replace(/^[，,、\s]+/, '') : cleaned;
          appendCharNote(name, stripped || cleaned);
          const char = charsMap.get(name)!;
          for (let k = idx; k < idx + count; k++) {
            if (shotCharacters[k] && !shotCharacters[k].includes(name)) shotCharacters[k].push(name);
            if (!char.shotIndices.includes(k)) char.shotIndices.push(k);
          }
        }
      }
      idx += count;
    }
  }

  for (const [name, notes] of charNotes.entries()) {
    const char = charsMap.get(name);
    if (char && notes.length > 0) {
      char.brief = Array.from(notes.join('；')).slice(0, 500).join('');
    }
  }

  return {
    scenes: [...scenesMap.values()],
    characters: [...charsMap.values()],
    shotScenes,
    shotCharacters,
  };
}

function validateProject(project: Project): Project {
  const parsed = ProjectSchema.safeParse(project);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`项目数据无效：${first?.path.join('.') || '未知字段'} ${first?.message || ''}`.trim());
  }
  return parsed.data;
}

export function makeDemo(): Project {
  const items: Array<{ title: string; caption: string; frames: number }> = [
    { title: '五天需要多少纸？', caption: '每天印 45 张，五天需要 225 张。', frames: 129 },
    { title: '200 张，够用吗？', caption: '装满 200 张，还差 25 张。', frames: 57 },
    { title: '换成 250 张呢？', caption: '换成 250 张，还剩 25 张。', frames: 78 },
  ];
  const shots: Shot[] = items.map((item, i) => {
    const styles: [Style, Style] = [STYLES[i % STYLES.length], STYLES[(i + 1) % STYLES.length]];
    const choices: Scene[] = styles.map((style) => buildScene(item.title, item.caption, style));
    const art = `paper${i}` as 'paper0' | 'paper1' | 'paper2';
    return {
      id: crypto.randomUUID(),
      frames: item.frames,
      art,
      draft: { title: item.title, caption: item.caption },
      choices,
      selected: 0,
      placed: { ...choices[0] },
    };
  });
  return validateProject({ id: crypto.randomUUID(), name: '五天要装多少纸？', revision: 0, shots });
}

export function voiceState(shot: Shot): VoiceState {
  const voice = shot.voice;
  if (!voice) return 'none';
  if (voice.text !== shot.placed.caption) return 'stale';
  if (voice.frames > shot.frames) return 'short';
  return 'ready';
}

export function totalFrames(shots: Shot[]): number {
  return shots.reduce((sum, shot) => sum + shot.frames, 0);
}

export function layout(shots: Shot[]): { start: number; end: number }[] {
  let cursor = 0;
  return shots.map((shot) => {
    const start = cursor;
    cursor += shot.frames;
    return { start, end: cursor };
  });
}

export function locate(shots: Shot[], frame: number): { index: number; local: number } {
  if (shots.length === 0) throw new Error('镜头列表不能为空');
  const total = totalFrames(shots);
  const target = Math.min(total - 1, Math.max(0, Math.floor(Number.isFinite(frame) ? frame : 0)));
  let cursor = 0;
  for (let i = 0; i < shots.length; i++) {
    const frames = shots[i].frames;
    if (target < cursor + frames) return { index: i, local: target - cursor };
    cursor += frames;
  }
  const last = shots.length - 1;
  return { index: last, local: shots[last].frames - 1 };
}
