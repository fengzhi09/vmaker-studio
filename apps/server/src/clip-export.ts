import { z } from 'zod';
import { FPS, type Project } from '@vmaker/shared';
import { filmChat, type FilmTargets, type Receipt } from './ai-provider.js';

const tool = 'mix_clips';
const gains = { minimum: -6, maximum: 3 };
const level = z.object({
  shot: z.number().int().positive(),
  gainDb: z.number().finite().min(gains.minimum).max(gains.maximum),
}).strict();
const command = z.object({ levels: z.array(level).min(1).max(300) }).strict();
type Loudness = { rmsDb: number; peakDb: number };
export type ClipMix = {
  tool: typeof tool;
  model: string;
  receipt: Receipt;
  levels: Array<z.infer<typeof level>>;
};

export function measureVoice(pcm: Buffer): Loudness {
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i);
    peak = Math.max(peak, Math.abs(sample));
    sum += sample * sample;
  }
  const db = (value: number) => Math.ceil(Math.log10(Math.max(1, value) / 32767) * 200) / 10;
  return { rmsDb: db(Math.sqrt(sum / (pcm.length / 2))), peakDb: db(peak) };
}

export function parseLevels(raw: string, voiced: number[]) {
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error('AI 合成工具参数不是有效 JSON'); }
  const result = command.safeParse(data);
  if (!result.success) throw new Error('AI 合成工具指令无效，请核对镜头和音量范围');
  const { levels } = result.data;
  if (levels.length !== voiced.length || levels.some((item, i) => item.shot !== voiced[i])) {
    throw new Error('AI 合成指令与已配音镜头的数量或顺序不符，已停止导出');
  }
  return levels;
}

const prompt = `你是剪辑台的混音师。按用户确定的剪辑顺序和音画时长，调用一次 mix_clips 完成音画合成。
仅为有配音的镜头按原顺序逐一设置 gainDb。根据各段 RMS 与峰值（单位 dBFS）平衡邻近镜头的响度，保留短句和停顿的节奏。
增益范围为 -6 到 +3 dB，优先使人声均方根接近 -20 dBFS，增益后的峰值不超过 0 dBFS。
无配音段保持静音，不列入 levels。不要改变镜头、时长、音画对齐或顺序。只调用工具，不输出其他内容。`;

export async function planClipMix(
  project: Project, loudness: Map<number, Loudness>, target: FilmTargets['agent'], signal: AbortSignal,
): Promise<ClipMix> {
  const clips = project.shots.map(({ frames, placed, voice }, i) => ({
    shot: i + 1, frames, kind: placed.animation ? 'video' : placed.image ? 'image' : 'template',
    voiceFrames: voice?.frames ?? 0, ...loudness.get(i + 1),
  }));
  const voiced = [...loudness.keys()];
  let receipt: Receipt = {};
  const raw = await filmChat(target, signal, value => { receipt = value; }, prompt, { fps: FPS, clips }, {
    name: tool,
    description: '按固定时间线调整各段配音音量，合成 MP4。仅填写有配音的镜头。',
    parameters: {
      type: 'object', required: ['levels'], additionalProperties: false,
      properties: {
        levels: {
          type: 'array', minItems: voiced.length, maxItems: voiced.length,
          items: {
            type: 'object', required: ['shot', 'gainDb'], additionalProperties: false,
            properties: { shot: { type: 'integer', enum: voiced }, gainDb: { type: 'number', ...gains } },
          },
        },
      },
    },
  });
  const levels = parseLevels(raw, voiced).map(({ shot, gainDb }) => {
    // 峰值相加超过满刻度会导致削波。回执记录本机实际使用的增益。
    const peak = loudness.get(shot)!.peakDb;
    return { shot, gainDb: Math.min(gainDb, Math.max(0, -peak)) };
  });
  return { tool, model: target.modelId, receipt, levels };
}

export function applyGain(pcm: Buffer, gainDb: number): void {
  if (gainDb === 0) return;
  const multiplier = 10 ** (gainDb / 20);
  for (let i = 0; i < pcm.length; i += 2) {
    const value = Math.round(pcm.readInt16LE(i) * multiplier);
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i);
  }
}
