import path from 'node:path';
import { rename, rm } from 'node:fs/promises';
import { z } from 'zod';
import { filmChat } from './ai-provider.js';
import { atomicSave, type Production, type Script } from './film.js';
import { runProcess, sha256Hex } from './media-files.js';
import { mixScore } from './film-audio.js';

const tracks = ['dawn', 'memory', 'play', 'suspense'] as const;
const transitions = ['cut', 'fade', 'white'] as const;
const effects = ['none', 'water', 'wood', 'chime', 'breeze'] as const;

const Cut = z.object({
  video: z.string(), audio: z.string(), trim: z.number().int().min(0).max(8),
  lead: z.number().int().min(60).max(360), gain: z.number().min(-3).max(3),
  transition: z.enum(transitions), effect: z.enum(effects), cue: z.number().min(0).max(1),
}).strict();
const Edit = z.object({
  score: z.enum(tracks), music: z.number().min(-27).max(-14),
  cuts: z.array(Cut).min(1).max(16),
}).strict();
export type Edit = z.infer<typeof Edit>;
export type Segment = Edit['cuts'][number] & { index: number; start: number; frames: number };

function composeTool(count: number) {
  const ids = Array.from({ length: count }, (_, i) => i + 1);
  const properties = {
    video: { type: 'string', enum: ids.map(i => 'v' + i) },
    audio: { type: 'string', enum: ids.map(i => 'a' + i) },
    trim: { type: 'integer', minimum: 0, maximum: 8, description: '从视频起点剪去的帧数' },
    lead: { type: 'integer', minimum: 60, maximum: 360, description: '剪切后旁白相对画面入点，单位毫秒' },
    gain: { type: 'number', minimum: -3, maximum: 3, description: '本段旁白增益，单位 dB' },
    transition: { type: 'string', enum: transitions, description: '与前一段衔接，硬切、淡入黑场或淡入白场' },
    effect: { type: 'string', enum: effects, description: '本段音效，可选静音、水花、木敲击、风铃或风声' },
    cue: { type: 'number', minimum: 0, maximum: 1, description: '音效起点占本段的比例' },
  };
  return {
    name: 'compose_film',
    description: '按 cuts 顺序剪接所列视频，布置同期旁白、分句字幕、配乐和音效，导出一部 1080p 有声短片。',
    parameters: {
      type: 'object', required: ['score', 'music', 'cuts'], additionalProperties: false,
      properties: {
        score: { type: 'string', enum: tracks, description: '配乐风格依次为温暖、怀旧、轻快、悬念' },
        music: { type: 'number', minimum: -27, maximum: -14, description: '配乐增益，单位 dB' },
        cuts: {
          type: 'array', minItems: count, maxItems: count,
          items: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
        },
      },
    },
  };
}

const agentPrompt = `你是这部影片的剪辑师和混音师。现在资源已实拍渲染完毕。严格根据素材清单和导演意图进行剪辑。你必须且只能调用一次 compose_film 工具，直接给出完整剪辑指令，不要回复文字。
使用清单中全部音视频各一次，必须画音同步，v1 搭配 a1，依次类推。按最终放映顺序列 cuts，保护叙事连续性。视频与音频时长均为秒，帧率 30。每段按动作、视线、景别和旁白节奏决定剪去的开头帧数、语音入点、增益和转场。优先硬切，仅在时间跳跃或情绪转折使用淡场。选择贯穿全片的配乐与音量，让人声始终清晰。在画面有声源或情绪落点时恰当点缀音效，自行决定 cue。不要加入素材以外的资源。`;

export function timeline(raw: string, frames: number[]) {
  let data: unknown;
  try { data = JSON.parse(raw); } catch { throw new Error('剪辑工具参数不是有效 JSON'); }
  const parsed = Edit.safeParse(data);
  if (!parsed.success) throw new Error(`剪辑工具参数不合法，请检查 ${parsed.error.issues[0].path.join('.')}`);
  const edit = parsed.data;
  const used = new Set<number>();
  if (edit.cuts.length !== frames.length) throw new Error('剪辑指令没有使用全部素材');
  let total = 0;
  const cuts = edit.cuts.map(cut => {
    const index = frames.findIndex((_, i) => cut.video === `v${i + 1}`);
    if (index < 0 || used.has(index) || cut.audio !== `a${index + 1}`) {
      throw new Error('存在未知、重复或音画不匹配的剪辑素材');
    }
    used.add(index);
    const segment: Segment = { ...cut, index, start: total, frames: frames[index] - cut.trim };
    total += segment.frames;
    return segment;
  });
  return { edit, cuts, total };
}

function stamp(seconds: number) {
  const ticks = Math.round(seconds * 100);
  const pad = (x: number) => String(x).padStart(2, '0');
  return `0:${pad(Math.floor(ticks / 6000))}:${pad(Math.floor(ticks / 100) % 60)}.${pad(ticks % 100)}`;
}

function phrases(text: string) {
  const chars = Array.from(text.replace(/[{}\\\r\n]/gu, '').trim());
  const lines: string[] = [];
  while (chars.length > 16) {
    const middle = Math.ceil(chars.length / Math.ceil(chars.length / 16));
    const split = chars.slice(0, 16).map((_, i) => i + 1)
      .filter(i => i >= 6 && chars.length - i >= 5 && /[，。！？；、：…]/.test(chars[i - 1]))
      .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))[0] ?? middle;
    lines.push(chars.splice(0, split).join(''));
  }
  return [...lines, chars.join('')];
}

function captions(script: Script, cuts: Segment[], voices: Buffer[]) {
  const events: string[] = [];
  for (const cut of cuts) {
    const parts = phrases(script.shots[cut.index].narration);
    const start = cut.start / 30 + cut.lead / 1000;
    const duration = voices[cut.index].length / 96000;
    const count = parts.join('').length;
    let offset = 0;
    for (const part of parts) {
      const from = stamp(start + duration * offset / count);
      offset += part.length;
      const to = stamp(start + duration * offset / count);
      events.push(`Dialogue: 0,${from},${to},Main,,0,0,0,,${part}`);
    }
  }
  return `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,Noto Sans CJK SC,66,&H00F5FAFF,&H00000000,&H3014110F,&H70100E0D,-1,0,0,0,100,100,2,0,1,3,2,2,90,90,62,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`;
}

async function inspect(p: Production, filename: string, frames: number, withAudio: boolean) {
  const probe = await runProcess('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name,codec_type,width,height,nb_frames,duration,r_frame_rate',
    '-of', 'json', '-protocol_whitelist', 'file', '-f', 'mov', filename,
  ], { cwd: p.dir, signal: p.signal, label: '视频检查', timeoutMs: 20_000 });
  if (probe.exitCode !== 0 || probe.overflow) throw new Error(`无法读取视频 ${filename}`);
  const streams = z.object({
    streams: z.array(z.object({
      codec_type: z.string(), codec_name: z.string(), width: z.number().optional(), height: z.number().optional(),
      nb_frames: z.string().optional(), duration: z.string(), r_frame_rate: z.string(),
    })),
  }).parse(JSON.parse(probe.stdout.toString())).streams;
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.find(s => s.codec_type === 'audio');
  if (!video || video.codec_name !== 'h264' || video.width !== 1920 || video.height !== 1080
    || video.r_frame_rate !== '30/1' || Number(video.nb_frames) !== frames || Math.abs(Number(video.duration) - frames / 30) > 0.04) {
    throw new Error(`视频规格或时长不符，请检查 ${filename}`);
  }
  if (withAudio && (!audio || audio.codec_name !== 'aac' || Math.abs(Number(audio.duration) - frames / 30) > 0.05)) {
    throw new Error('输出影片缺少有效的同步声轨');
  }
  return Number(video.duration);
}

function videoFilter(cuts: Segment[]) {
  const filters = cuts.map((cut, i) => {
    const chain = [`trim=start_frame=${cut.trim}:end_frame=${cut.trim + cut.frames}`, 'setpts=PTS-STARTPTS'];
    const next = cuts[i + 1];
    if (cut.transition !== 'cut') chain.push(`fade=t=in:n=7:c=${cut.transition === 'white' ? 'white' : 'black'}`);
    if (!next || next.transition !== 'cut') {
      const n = next ? 7 : 12;
      chain.push(`fade=t=out:s=${cut.frames - n - 1}:n=${n}:c=${next?.transition === 'white' ? 'white' : 'black'}`);
    }
    return `[${i}:v]${chain.join(',')}[v${i}]`;
  });
  const inputs = cuts.map((_, i) => `[v${i}]`).join('');
  return [...filters, `${inputs}concat=n=${cuts.length}:v=1:a=0,ass=caption.ass[video]`].join(';');
}

export async function editFilm(p: Production, script: Script, voices: Buffer[], frames: number[]) {
  const { job, dir, signal } = p;
  if (!job.edit) {
    const resources = [];
    for (const [i, shot] of script.shots.entries()) {
      const seconds = await inspect(p, `clip-${i}.mp4`, frames[i], false);
      resources.push({ video: `v${i + 1}`, audio: `a${i + 1}`, videoSeconds: seconds, frames: frames[i],
        audioSeconds: voices[i].length / 96000, ...shot });
    }
    const inventory = { title: script.title, story: script.story, resources };
    await atomicSave(dir, 'resources.json', JSON.stringify(inventory, null, 2));
    await p.step('调度音画素材与剪辑工具', job.models.agent, async (step, report) => {
      const args = await filmChat(p.targets.agent, signal, report, agentPrompt, inventory, composeTool(frames.length));
      const { edit } = timeline(args, frames);
      job.edit = JSON.stringify(edit, null, 2);
      step.artifact = 'manifest.json#edit';
      step.sha256 = sha256Hex(Buffer.from(job.edit));
      step.detail = `compose_film · ${edit.cuts.length} 组音画 · ${edit.cuts.filter(c => c.effect !== 'none').length} 个音效`;
    });
  }
  const { edit, cuts, total } = timeline(job.edit!, frames);
  await p.step('执行剪辑、配乐与字幕合成', '本机 FFmpeg', async step => {
    await atomicSave(dir, 'caption.ass', captions(script, cuts, voices));
    const mix = await mixScore(edit, cuts, voices, total, signal);
    await atomicSave(dir, 'mix.pcm', mix);
    try {
      const inputs = cuts.flatMap(cut => ['-threads', '1', '-protocol_whitelist', 'file', '-f', 'mov', '-i', `clip-${cut.index}.mp4`]);
      const mux = await runProcess('ffmpeg', [
        '-y', '-nostdin', '-loglevel', 'error', ...inputs, '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'mix.pcm',
        '-filter_complex_threads', '3', '-filter_complex', videoFilter(cuts),
        '-map', '[video]', '-map', `${cuts.length}:a`, '-c:v', 'libx264', '-threads:v', '6', '-preset', 'veryfast',
        '-crf', '17', '-pix_fmt', 'yuv420p', '-r', '30', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', 'film.mp4',
      ], { cwd: dir, signal, label: '剪辑合成', timeoutMs: 600_000 });
      if (mux.timedOut) throw new Error('本机合成超过 10 分钟，已停止');
      if (mux.exitCode !== 0) throw new Error('合成失败，请检查 FFmpeg 的 libass、libx264、AAC 支持和磁盘空间');
      await inspect(p, 'film.mp4', total, true);
      signal.throwIfAborted();
      await rename(path.join(dir, 'film.mp4'), path.resolve(dir, '../../exports', job.id + '.mp4'));
      step.artifact = `exports/${job.id}.mp4`;
      step.detail = `1920 × 1080 · 30 fps · ${(total / 30).toFixed(2)} 秒 · AAC 立体声`;
    } finally {
      await rm(path.join(dir, 'mix.pcm'), { force: true });
    }
  });
  return total / 30;
}
