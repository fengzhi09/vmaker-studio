import { z } from 'zod';
import type { Shot, Style } from './index';
import { cinemaLimits } from './cinema';
import { looksLikeMvProductionDraft, parseMvDraft, readMvSource, type MvSource } from './mv-source';

export { looksLikeMvProductionDraft, readMvSource };
export type { MvSource, MvSourceLine } from './mv-source';

const FPS = 30;
const MIN_SHOT_FRAMES = 30;
const MAX_SHOT_FRAMES = 1800;
const MAX_SHOTS = 300;
const MAX_DIRECTION_CHARS = 1000;
const STYLES: readonly Style[] = ['mint', 'paper', 'night'];

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const charLen = (text: string): number => Array.from(text).length;

export const StoryboardKindSchema = z.enum(['mv', 'product', 'drama', 'general'], {
  message: '分镜类型需为 mv、product、drama 或 general',
});
export type StoryboardKind = z.infer<typeof StoryboardKindSchema>;

export const StoryboardRequestSchema = z.object({
  kind: StoryboardKindSchema,
  raw: z.string({ message: '原稿需为文本' }).superRefine((raw, ctx) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '原稿不能为空' });
      return;
    }
    if (LONE_SURROGATE_RE.test(raw)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '原稿包含非法字符' });
    }
  }),
  trackFrames: z.number({ message: '曲目总帧数需为数字' })
    .int('曲目总帧数需为整数')
    .finite('曲目总帧数需为有限数字')
    .min(MIN_SHOT_FRAMES, '曲目总帧数至少为 30 帧（1 秒）')
    .max(MAX_SHOTS * MAX_SHOT_FRAMES, `曲目总帧数最多为 ${MAX_SHOTS * MAX_SHOT_FRAMES} 帧`)
    .optional(),
  style: z.string({ message: '风格需为文本' })
    .max(1000, '风格说明最多 1000 字')
    .optional(),
}).strict('分镜请求包含不支持的字段');

export type StoryboardRequest = {
  kind: StoryboardKind;
  raw: string;
  trackFrames?: number;
  style?: string;
};

const SPEAKER_BLACKLIST = new Set([
  '景', '人', '词', '曲', '场景', '画面', '人物', '动作', '表演', '歌词', '唱词',
  '编曲', '音乐', '曲风', '旋律', '配乐', '主歌', '副歌', '桥段', '前奏', '间奏',
  '尾声', '尾奏', '说唱', 'verse', 'chorus', 'bridge', 'intro', 'outro', 'prechorus',
  'postchorus', 'interlude', 'hook', 'refrain', '制作说明', '说明', '备注', '标题',
  '歌名', '歌手', '演唱', '作词', '作曲', '制作人', '制作',
].map((item) => item.toLowerCase()));

function speakerIssue(raw: string): string | null {
  const name = raw.trim();
  if (charLen(name) < 1 || charLen(name) > 12) return '说话人需为 1-12 字真实人名';
  if (LONE_SURROGATE_RE.test(name)) return '说话人包含非法字符';
  if (!/^[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*$/u.test(name)) {
    return '说话人需为 1-12 字无标点的真实人名，不能填写制作说明';
  }
  if (/^\d+$/.test(name)) return '说话人需为真实人名，不能填写数字';
  const key = name.toLowerCase().replace(/\s+/g, '');
  if (SPEAKER_BLACKLIST.has(key) || /^(?:场景|第[一二三四五六七八九十\d]+场|scene)\s*\d*$/i.test(name)) {
    return '说话人不能填写景/人/词/曲、场次或制作说明';
  }
  return null;
}

function textField(label: string, min: number, max: number) {
  return z.string({ message: `${label}需为 ${min}-${max} 字` })
    .superRefine((value, ctx) => {
      const trimmed = value.trim();
      if (charLen(trimmed) < min || charLen(trimmed) > max) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label}需为 ${min}-${max} 字` });
      }
      if (LONE_SURROGATE_RE.test(trimmed)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label}包含非法字符` });
      }
    })
    .transform((value) => value.trim());
}

const StoryboardShotPlanSchema = z.object({
  chapter: textField('章节', 1, 32),
  seconds: z.number({ message: '时长需为 1-60 秒的数字' })
    .finite('时长需为有限数字')
    .min(1, '时长需在 1-60 秒之间')
    .max(60, '时长需在 1-60 秒之间'),
  direction: textField('画面说明', 1, 1000),
  scene: textField('场景', 1, 160).optional(),
  speaker: z.string({ message: '说话人需为 1-12 字真实人名' })
    .superRefine((value, ctx) => {
      const problem = speakerIssue(value);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    })
    .transform((value) => value.trim())
    .optional(),
  lyricIds: z.array(
    z.number({ message: '歌词编号需为整数' })
      .int('歌词编号需为整数')
      .min(1, '歌词编号需从 1 开始'),
  ).optional(),
  caption: textField('字幕', 1, 64).optional(),
}).strict('分镜镜头包含不支持的字段');

export const StoryboardPlanSchema = z.object({
  shots: z.array(StoryboardShotPlanSchema, { message: '分镜镜头列表格式无效' })
    .min(1, '分镜方案至少需要 1 个镜头')
    .max(MAX_SHOTS, `分镜方案最多 ${MAX_SHOTS} 个镜头`),
}).strict('分镜方案包含不支持的字段');

export type StoryboardPlan = z.infer<typeof StoryboardPlanSchema>;
export type StoryboardPlanShot = z.infer<typeof StoryboardShotPlanSchema>;

function formatZodError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return '格式无效';
  const path = issue.path;
  let where = '';
  if (path[0] === 'shots' && typeof path[1] === 'number') {
    where = `第 ${path[1] + 1} 镜`;
    if (path.length > 2) where += `（${String(path[2])}）`;
  } else if (path.length > 0) {
    where = String(path[0]);
  }
  return `${where ? where + '：' : ''}${issue.message}`;
}

function parseRequest(raw: unknown): StoryboardRequest {
  const parsed = StoryboardRequestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`分镜请求无效：${formatZodError(parsed.error)}`);
  return parsed.data;
}

/**
 * 加权分配精确总帧数：每镜 30..1800 帧，总和严格等于 targetFrames，尽量保持相对时长。
 * 无法在物理边界内对齐时抛出可操作中文错误。
 */
export function fitShotFrames(weights: number[], targetFrames: number): number[] {
  if (!Array.isArray(weights) || weights.length === 0) {
    throw new Error('镜头权重列表不能为空');
  }
  if (typeof targetFrames !== 'number' || !Number.isFinite(targetFrames) || !Number.isInteger(targetFrames)) {
    throw new Error('目标总帧数需为整数');
  }
  const count = weights.length;
  for (let i = 0; i < count; i++) {
    const weight = weights[i];
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) {
      throw new Error(`第 ${i + 1} 个镜头权重需为大于 0 的有限数字`);
    }
  }
  const minTotal = count * MIN_SHOT_FRAMES;
  const maxTotal = count * MAX_SHOT_FRAMES;
  if (targetFrames < minTotal || targetFrames > maxTotal) {
    throw new Error(
      `目标总帧数 ${targetFrames} 无法与 ${count} 个镜头的时长对齐：每镜需在 ${MIN_SHOT_FRAMES}-${MAX_SHOT_FRAMES} 帧之间，总计需在 ${minTotal}-${maxTotal} 帧之间`,
    );
  }
  if (targetFrames === minTotal) return weights.map(() => MIN_SHOT_FRAMES);
  if (targetFrames === maxTotal) return weights.map(() => MAX_SHOT_FRAMES);

  const sumAt = (lambda: number) => {
    let sum = 0;
    for (let i = 0; i < count; i++) {
      const value = lambda * weights[i]!;
      sum += value < MIN_SHOT_FRAMES ? MIN_SHOT_FRAMES : value > MAX_SHOT_FRAMES ? MAX_SHOT_FRAMES : value;
    }
    return sum;
  };
  let low = 0;
  let high = 1;
  let guard = 0;
  while (sumAt(high) < targetFrames && guard < 240) {
    high *= 2;
    guard += 1;
  }
  for (let iteration = 0; iteration < 120; iteration++) {
    const mid = (low + high) / 2;
    if (sumAt(mid) < targetFrames) low = mid;
    else high = mid;
  }
  const lambda = (low + high) / 2;
  const alloc = weights.map((weight) => Math.min(MAX_SHOT_FRAMES, Math.max(MIN_SHOT_FRAMES, lambda * weight)));
  const floors = alloc.map((value) => Math.min(MAX_SHOT_FRAMES, Math.max(MIN_SHOT_FRAMES, Math.floor(value + 1e-9))));
  const currentTotal = floors.reduce((sum, value) => sum + value, 0);
  let diff = targetFrames - currentTotal;

  if (diff > 0) {
    const order = floors.map((_, index) => index).sort((a, b) => {
      const fa = alloc[a]! - floors[a]!;
      const fb = alloc[b]! - floors[b]!;
      if (Math.abs(fb - fa) > 1e-12) return fb - fa;
      return weights[b]! - weights[a]! || a - b;
    });
    let cursor = 0;
    let stepGuard = 0;
    while (diff > 0) {
      const index = order[cursor % count]!;
      if (floors[index]! < MAX_SHOT_FRAMES) {
        floors[index] = floors[index]! + 1;
        diff -= 1;
      }
      cursor += 1;
      stepGuard += 1;
      if (stepGuard > count * 2000) throw new Error('镜头帧时长无法精确对齐到目标总帧数');
    }
  } else if (diff < 0) {
    const order = floors.map((_, index) => index).sort((a, b) => {
      const fa = alloc[a]! - floors[a]!;
      const fb = alloc[b]! - floors[b]!;
      if (Math.abs(fa - fb) > 1e-12) return fa - fb;
      return weights[a]! - weights[b]! || a - b;
    });
    let cursor = 0;
    let stepGuard = 0;
    let need = -diff;
    while (need > 0) {
      const index = order[cursor % count]!;
      if (floors[index]! > MIN_SHOT_FRAMES) {
        floors[index] = floors[index]! - 1;
        need -= 1;
      }
      cursor += 1;
      stepGuard += 1;
      if (stepGuard > count * 2000) throw new Error('镜头帧时长无法精确对齐到目标总帧数');
    }
  }
  if (floors.reduce((sum, value) => sum + value, 0) !== targetFrames) {
    throw new Error('镜头帧时长无法精确对齐到目标总帧数');
  }
  return floors;
}

function kindLabel(kind: StoryboardKind): string {
  if (kind === 'product') return '广告';
  if (kind === 'drama') return '短剧';
  if (kind === 'general') return '通用视频';
  return 'MV';
}

function validateMvSemantics(request: StoryboardRequest, plan: StoryboardPlan, source: MvSource): void {
  const totalLyrics = source.lines.length;
  let expected = 1;
  const seen = new Set<number>();

  plan.shots.forEach((shot, index) => {
    const shotNo = index + 1;
    if (!shot.lyricIds) {
      throw new Error(`第 ${shotNo} 镜：MV 分镜必须填写歌词编号；无歌词、间奏或空镜请填写空列表 []`);
    }
    for (const id of shot.lyricIds) {
      if (id < 1 || id > totalLyrics) {
        const range = totalLyrics > 0 ? `编号 1-${totalLyrics}` : '当前没有可引用歌词，只能填写空数组 []';
        throw new Error(`第 ${shotNo} 镜：歌词编号 ${id} 超出范围（${range}）`);
      }
      if (seen.has(id)) throw new Error(`第 ${shotNo} 镜：歌词编号 ${id} 被重复引用`);
      if (id < expected || id > expected) {
        throw new Error(`第 ${shotNo} 镜：歌词需按原顺序完整覆盖，期望编号 ${expected}，实际为 ${id}`);
      }
      seen.add(id);
      expected += 1;
    }
    if (shot.lyricIds.length > 0) {
      const subtitle = shot.lyricIds.map((id) => source.lines[id - 1]!.text).join('\n');
      const length = charLen(subtitle);
      if (length > 64) {
        throw new Error(`第 ${shotNo} 镜：引用歌词合成为字幕共 ${length} 字（含换行，上限 64 字），请拆分镜头或调整歌词编号`);
      }
    } else if (!shot.caption) {
      throw new Error(`第 ${shotNo} 镜：无歌词、间奏或空镜必须填写 1-64 字非空字幕（可用章名或简短画面标签），不能留空`);
    }
  });

  if (expected <= totalLyrics) {
    throw new Error(`分镜未覆盖全部歌词：还缺少第 ${expected}-${totalLyrics} 条歌词（共 ${totalLyrics} 条）`);
  }
}

function validateTrackFrames(request: StoryboardRequest, shotCount: number): void {
  if (request.trackFrames === undefined) return;
  const minTotal = shotCount * MIN_SHOT_FRAMES;
  const maxTotal = shotCount * MAX_SHOT_FRAMES;
  if (request.trackFrames < minTotal || request.trackFrames > maxTotal) {
    throw new Error(
      `当前分镜共 ${shotCount} 镜，无法与曲目时长 ${(request.trackFrames / FPS).toFixed(2)} 秒（${request.trackFrames} 帧）对齐：每镜需在 1-60 秒之间，总计需在 ${minTotal}-${maxTotal} 帧之间`,
    );
  }
}

export function validateStoryboard(request: StoryboardRequest, rawPlan: unknown): StoryboardPlan {
  const req = parseRequest(request);
  const parsed = StoryboardPlanSchema.safeParse(rawPlan);
  if (!parsed.success) throw new Error(`分镜方案无效：${formatZodError(parsed.error)}`);
  const plan = parsed.data;

  if (req.kind === 'mv') {
    const source = readMvSource(req.raw);
    validateMvSemantics(req, plan, source);
  } else {
    plan.shots.forEach((shot, index) => {
      const shotNo = index + 1;
      if (shot.lyricIds !== undefined) {
        throw new Error(`第 ${shotNo} 镜：只有 MV 分镜填写歌词编号，非 MV 请把原文对白或短文案写入字幕`);
      }
      if (!shot.caption) {
        throw new Error(`第 ${shotNo} 镜：${kindLabel(req.kind)}分镜必须填写 1-64 字字幕（原文对白或短文案）`);
      }
    });
  }

  validateTrackFrames(req, plan.shots.length);
  return plan;
}

function scriptSceneLabel(shot: StoryboardPlanShot): string {
  let label = (shot.scene ?? shot.chapter).trim().replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ');
  label = label
    .replace(/^(?:场景\s*[一二三四五六七八九十\d]*|第\s*[一二三四五六七八九十百千\d]+\s*场|Scene\s*\d+)\s*[：:.、\-—]\s*/i, '')
    .trim();
  return label || shot.chapter;
}

function buildScriptText(plan: StoryboardPlan, shots: Shot[]): string {
  const lines: string[] = [];
  plan.shots.forEach((shot, index) => {
    lines.push(`场景${index + 1}：${scriptSceneLabel(shot)}`);
    const placeholder = `镜${index + 1}`;
    const speaker = shots[index]!.speaker?.trim();
    lines.push(speaker ? `${speaker}：${placeholder}` : placeholder);
  });
  return lines.join('\n');
}

export function buildStoryboard(
  request: StoryboardRequest,
  plan: StoryboardPlan,
): { shots: Shot[]; scriptText: string } {
  const req = parseRequest(request);
  const validPlan = validateStoryboard(req, plan);
  const source = req.kind === 'mv' ? readMvSource(req.raw) : null;
  const weights = validPlan.shots.map((shot) => shot.seconds);
  const frames = req.trackFrames !== undefined
    ? fitShotFrames(weights, req.trackFrames)
    : weights.map((seconds) => Math.min(MAX_SHOT_FRAMES, Math.max(MIN_SHOT_FRAMES, Math.round(seconds * FPS))));

  const shots: Shot[] = validPlan.shots.map((shot, index) => {
    const lyricIds = shot.lyricIds ?? [];
    const caption = req.kind === 'mv'
      ? (lyricIds.length > 0
        ? lyricIds.map((id) => source!.lines[id - 1]!.text).join('\n')
        : shot.caption!.trim())
      : shot.caption!.trim();
    const title = shot.chapter;
    const speaker = req.kind === 'mv'
      ? (shot.speaker ?? (lyricIds.length > 0 ? '主唱' : undefined))
      : shot.speaker;
    const sceneText = shot.scene?.replace(/\s+/g, ' ').trim();
    let direction = shot.direction;
    let cinema: NonNullable<Shot['cinema']> | undefined;
    if (sceneText) {
      const compact = (value: string) => value.replace(/\s+/g, '');
      if (!compact(direction).includes(compact(sceneText))) {
        const line = `场景：${sceneText}`;
        const remaining = MAX_DIRECTION_CHARS - charLen(direction) - 1;
        if (remaining >= charLen(line)) {
          direction = `${direction}\n${line}`;
        } else if (remaining > charLen('场景：')) {
          const extra = remaining - charLen('场景：');
          if (extra > 0) direction = `${direction}\n场景：${Array.from(sceneText).slice(0, extra).join('')}`;
        }
      }
      if (charLen(sceneText) <= cinemaLimits.scene && !/[\p{Cs}\p{Cc}]|<\/?think(?:ing)?\b/iu.test(sceneText)) {
        cinema = { scene: sceneText };
      }
    }
    const styleA = STYLES[index % STYLES.length]!;
    const styleB = STYLES[(index + 1) % STYLES.length]!;
    const choices = [styleA, styleB].map((style) => ({
      title,
      caption,
      style,
      accent: '' as '',
    }));
    return {
      id: crypto.randomUUID(),
      frames: frames[index]!,
      art: 'type',
      ...(speaker ? { speaker } : {}),
      direction,
      ...(cinema ? { cinema } : {}),
      draft: { title, caption },
      choices,
      selected: 0,
      placed: { ...choices[0]! },
    };
  });
  const scriptText = buildScriptText(validPlan, shots);
  return { shots, scriptText };
}

function clipChapter(raw: string, order: number): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) return `第${order}段`;
  return charLen(trimmed) <= 32 ? trimmed : Array.from(trimmed).slice(0, 32).join('');
}

function estimateLyricSeconds(lyricChars: number, actionChars: number): number {
  const raw = Math.ceil(lyricChars / (lyricChars > 0 ? 4 : 1) + Math.min(30, actionChars) / 60);
  return Math.max(1, Math.min(60, raw || 1));
}

function estimateEmptySeconds(blockChars: number): number {
  return Math.max(2, Math.min(10, Math.ceil(blockChars / 12) || 2));
}

function manualDirection(
  block: { scene: string; action: string; music: string },
  chapter: string,
  order: number,
): string {
  const parts: string[] = [];
  if (block.scene) parts.push(`景：${block.scene}`);
  if (block.action) parts.push(`人：${block.action}`);
  if (block.music) parts.push(`曲：${block.music}`);
  const text = parts.length > 0
    ? parts.join('\n')
    : `舞台演绎「${chapter}」：围绕歌词情绪呈现主唱与氛围画面`;
  if (charLen(text) > 1000) {
    throw new Error(
      `第 ${order} 段「${chapter}」的景/人/曲说明共 ${charLen(text)} 字，超过单镜 1000 字上限；请精简原稿后再使用本地分镜（不会静默截断说明）`,
    );
  }
  return text;
}

/**
 * 本地手动分镜：按章节/段落合并多行歌词，不按标点拆镜；正文按每镜 64 字上限、优先按整行装入。
 * 结构化制作稿章节内的景/人/曲说明完整写入 direction，超长显式报错而不是静默截断。
 */
export function manualMvStoryboard(request: StoryboardRequest): StoryboardPlan {
  const req = parseRequest(request);
  if (req.kind !== 'mv') throw new Error('本地手动分镜仅适用于 MV 稿（kind 必须为 mv）');
  const draft = parseMvDraft(req.raw);
  const source = draft.source;
  const shots: StoryboardPlan['shots'] = [];
  let order = 0;

  for (const block of draft.blocks) {
    if (!block.hasContent) continue;
    if (!block.scene && !block.action && !block.music && block.lineIds.length === 0) continue;
    order += 1;
    const chapter = clipChapter(block.chapter, order);
    const direction = manualDirection(block, chapter, order);
    const scene = block.scene && charLen(block.scene) <= 160 && !LONE_SURROGATE_RE.test(block.scene)
      ? block.scene
      : undefined;
    const actionChars = charLen(block.action);

    if (block.lineIds.length === 0) {
      const caption = charLen(chapter) <= 64 ? chapter || '空镜' : Array.from(chapter).slice(0, 64).join('');
      shots.push({
        chapter,
        seconds: estimateEmptySeconds(charLen(block.scene) + actionChars + charLen(block.music)),
        direction,
        ...(scene ? { scene } : {}),
        lyricIds: [],
        caption,
      });
      continue;
    }

    const groups: number[][] = [];
    let current: number[] = [];
    for (const id of block.lineIds) {
      if (current.length === 0) {
        current = [id];
        continue;
      }
      const candidate = [...current, id];
      const totalChars = charLen(candidate.map((lineId) => source.lines[lineId - 1]!.text).join('\n'));
      if (totalChars <= 64) current = candidate;
      else {
        groups.push(current);
        current = [id];
      }
    }
    if (current.length > 0) groups.push(current);

    for (const ids of groups) {
      const lyricChars = ids.reduce((sum, id) => sum + charLen(source.lines[id - 1]!.text), 0);
      shots.push({
        chapter,
        seconds: estimateLyricSeconds(lyricChars, actionChars),
        direction,
        ...(scene ? { scene } : {}),
        lyricIds: ids,
      });
    }
  }

  if (shots.length === 0) {
    throw new Error('未找到可用的 MV 歌词或画面段落，请检查原稿是否包含歌词或景/人/曲说明');
  }
  if (shots.length > MAX_SHOTS) {
    throw new Error(`本地分镜共需要 ${shots.length} 个镜头，超过上限 ${MAX_SHOTS} 个，请精简原稿或按更多章节分段后重试`);
  }
  return validateStoryboard(req, { shots });
}
