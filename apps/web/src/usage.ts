import { z } from 'zod';
import type { Project, SoundClip } from '@vmaker/shared';

const count = z.number().int().nonnegative().safe();
const entry = z.object({
  id: z.string().uuid(),
  at: z.string().datetime({ offset: true }),
  stage: z.enum(['director', 'code', 'agent', 'assistant']),
  model: z.string().regex(/^[\w./:-]{1,180}$/).refine(name => !/^(sk|ak|pk)-/i.test(name)),
  status: z.enum(['ok', 'error', 'cancelled', 'unknown']),
  shot: count.positive().optional(),
  shotId: z.string().uuid().optional(),
  frames: count.positive().optional(),
  input: count.optional(),
  cached: count.optional(),
  output: count.optional(),
  total: count.optional(),
  elapsedMs: count.positive().optional(),
});
const imageEntry = entry.extend({ stage: z.literal('image'), imageInput: count.optional() });
export type UsageEntry = z.infer<typeof entry>;
export type ImageUsage = z.infer<typeof imageEntry>;
export const modelLabel = (model: string) => {
  if (model === 'mcode-music') return 'MCODE 连接器';
  if (model === 'mcode-speech') return 'MCODE 语音 · 版本由平台选择';
  if (model === 'mcode-image') return 'MCODE 生图 · 版本由平台选择';
  if (model.startsWith('mcode:')) {
    const name = model.slice('mcode:'.length);
    return 'MCODE 连接器 · ' + (name && name !== 'default' ? name : '版本由平台选择');
  }
  if (model === 'mcode' || model.startsWith('mcode-')) return 'MCODE 连接器 · 版本由平台选择';
  if (model.startsWith('local:')) {
    const name = model.slice('local:'.length);
    return '本地服务' + (name && name !== 'default' ? ' · ' + name : ' · 未指定模型');
  }
  if (model === 'local') return '本机导入';
  if (model.startsWith('ace-step:')) {
    const name = model.slice('ace-step:'.length);
    return 'ACE-Step 原生 · ' + (name && name !== 'default' ? name : '服务默认');
  }
  if (model.startsWith('minimax-compatible:')) {
    const name = model.slice('minimax-compatible:'.length);
    return '自定义服务' + (name ? ' · ' + name : '');
  }
  return model;
};
export const stages = { director: '分镜编导', code: '动画编程', agent: '导出剪辑', assistant: '编辑建议' };
export const statuses = { ok: '成功', error: '失败', cancelled: '取消', unknown: '状态未知' };
export const metrics = { input: '输入', cached: '缓存命中', output: '输出', total: '总量', speed: '输出 tok/s' };
export type Metric = keyof typeof metrics;
export const metricKeys = Object.keys(metrics) as Metric[];

export function parseUsage(raw: unknown) {
  const { entries, images } = z.object({ entries: z.array(entry), images: z.array(imageEntry).default([]) }).parse(raw);
  const ids = [...entries, ...images].map(e => e.id);
  if (new Set(ids).size !== ids.length) throw new Error('请求编号重复');
  const latest = (a: { at: string }, b: { at: string }) => Date.parse(b.at) - Date.parse(a.at);
  return { entries: entries.sort(latest), images: images.sort(latest) };
}

function tokens(e: UsageEntry | ImageUsage, key: Exclude<Metric, 'speed'>) {
  if (key === 'total' && e.total === undefined && e.input !== undefined && e.output !== undefined) {
    const total = e.input + e.output;
    if (Number.isSafeInteger(total)) return total;
  }
  return e[key];
}

export function measure(entries: (UsageEntry | ImageUsage)[], key: Metric) {
  let sum = 0, samples = 0, elapsed = 0;
  for (const e of entries) {
    if (key === 'speed') {
      if (e.output === undefined || e.elapsedMs === undefined) continue;
      sum += e.output;
      elapsed += e.elapsedMs;
    } else {
      const value = tokens(e, key);
      if (value === undefined) continue;
      sum += value;
    }
    samples++;
  }
  const value = !samples ? undefined : key === 'speed' ? sum * 1000 / elapsed : sum;
  return { value, samples, complete: samples > 0 && samples === entries.length };
}

export function groupUsage(entries: UsageEntry[], byStage: boolean) {
  const groups = new Map<string, UsageEntry[]>();
  for (const row of entries) {
    const label = modelLabel(row.model);
    const key = byStage ? stages[row.stage] + ' · ' + label : label;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return Array.from(groups, ([name, entries]) => ({ name, entries }));
}

type AudioKind = 'voice' | SoundClip['kind'];
type AudioRow = { kind: AudioKind; model: string; clips: number; characters: number; frames: number };

/** 按源文件计算用量，时间线截取、循环和重复引用不增加段数。 */
export function usedAudio(project: Project, countCharacters = (text: string) => Array.from(text).length) {
  const seen = new Set<string>();
  const groups = new Map<string, AudioRow>();
  function add(id: string, kind: AudioKind, model: string, frames: number, text = '') {
    if (seen.has(id)) return;
    seen.add(id);
    const key = kind + ':' + model;
    const row = groups.get(key) ?? { kind, model, clips: 0, characters: 0, frames: 0 };
    row.clips++;
    row.frames += frames;
    if (kind === 'voice') row.characters += countCharacters(text);
    groups.set(key, row);
  }
  for (const { voice } of project.shots) {
    if (voice) add(voice.id, 'voice', voice.model, voice.frames, voice.text);
  }
  for (const sound of project.sounds ?? []) {
    add(sound.src, sound.kind, sound.model, sound.sourceFrames);
  }
  return Array.from(groups.values());
}

export function usageContext(projectId: string, index?: number, shotId?: string) {
  return { usageContext: { projectId, ...(index !== undefined && { shot: index + 1 }), ...(shotId && { shotId }) } };
}

export type GenerationStart = { startedAt: number; before: Project };

/** 保留原片长。仅以本次新增的源文件和请求计算费用，不能按候选或音轨的数量重复计费。 */
export function generationUsage(
  project: Project, records: ReturnType<typeof parseUsage>, { before, startedAt }: GenerationStart,
) {
  if (before.id !== project.id) throw new Error('工程已切换，不能合并用量');
  const audio = new Set(before.sounds?.map(sound => sound.src));
  const pictures = new Set<string>();
  for (const shot of before.shots) {
    if (shot.voice) audio.add(shot.voice.id);
    for (const scene of [shot.placed, ...shot.choices]) {
      if (scene.image) pictures.add(scene.image.id);
    }
  }
  const onlyNew = (scene: Project['shots'][number]['placed']) =>
    scene.image && pictures.has(scene.image.id) ? { ...scene, image: undefined } : scene;
  const since = ({ at }: { at: string }) => Date.parse(at) >= startedAt;
  return {
    entries: records.entries.filter(since),
    images: records.images.filter(since),
    project: {
      ...project,
      shots: project.shots.map(shot => ({
        ...shot,
        voice: shot.voice && !audio.has(shot.voice.id) ? shot.voice : undefined,
        placed: onlyNew(shot.placed),
        choices: shot.choices.map(onlyNew),
      })),
      sounds: project.sounds?.filter(sound => !audio.has(sound.src)),
    },
  };
}
