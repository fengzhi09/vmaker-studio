import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { FPS, McodeMusicRequestSchema, type SoundAsset } from '@vmaker/shared';
import { generateMusic, getMusicStatus } from './ai-provider.js';
import { generateMcodeMusic, getMcodeMusicStatus } from './mcode-music.js';
import { generateHttpMusic } from './music-http.js';
import { AI_ROLES, loadRouteConfig } from './provider-targets.js';
import { measureAudio, type UsageContext } from './usage.js';
import { clipChecksum, commitTempFile, isMp3, runProcess, withMediaWorkspace } from './media-files.js';

const Request = z.object({
  prompt: z.string().trim().min(1).max(1900),
  kind: z.enum(['music', 'effect']),
  lyrics: customText('歌词', 1, 3500).optional(),
}).strict().refine(v => v.kind === 'music' || v.lyrics === undefined, '音效不支持歌词');
const McodeStatus = McodeMusicRequestSchema.pick({ provider: true });
export const SAMPLE_RATE = 48000;
export const SOUND_CHANNELS = 2;
const maxSeconds = 600;

function customText(label: string, min: number, max: number) {
  const message = `${label}需为 ${min} 至 ${max} 字`;
  return z.string({ message }).trim().refine(text => {
    const length = Array.from(text).length;
    return length >= min && length <= max;
  }, message).refine(text => !/[\0\p{Cs}]/u.test(text), `${label}包含无效字符`);
}

const DURATION_MESSAGE = '音乐时长需为 1 至 600 秒的整数';

const CustomMusicRequest = z.object({
  provider: z.enum(['ace-step', 'minimax-compatible'], { message: '请选择音乐渠道' }),
  kind: z.enum(['music'], { message: '自定义音乐只支持生成音乐' }),
  revision: z.number({ message: '设置修订号无效' }).int().min(0).safe(),
  prompt: customText('音乐描述', 1, 1900),
  lyrics: customText('歌词', 1, 3500).optional(),
  durationSeconds: z.number({ message: DURATION_MESSAGE }).int(DURATION_MESSAGE).min(1, DURATION_MESSAGE).max(600, DURATION_MESSAGE).optional(),
}).strict('自定义音乐请求含有不支持的参数');

const CustomStatus = z.object({ provider: z.enum(['ace-step', 'minimax-compatible']) }).strict();

function customLabel(provider: 'ace-step' | 'minimax-compatible', model: string) {
  if (provider === 'ace-step') return `ace-step:${model || 'default'}`;
  return `minimax-compatible:${model}`;
}

export async function dispatchMusic(
  method: string, params: Record<string, unknown>, root: string, signal: AbortSignal, context?: UsageContext,
) {
  signal.throwIfAborted();
  const config = await loadRouteConfig(root);
  const music = config.music;
  const allMcode = AI_ROLES.every(role => config.routes[role] === 'mcode');
  const routesLocal = AI_ROLES.every(role => config.routes[role] === 'local');
  const localMusic = music.provider === 'ace-step' || music.provider === 'minimax-compatible';
  const allLocal = routesLocal && localMusic;
  const localMcode = routesLocal && music.provider === 'mcode';
  const fullMcode = allMcode && music.provider === 'mcode';
  if (method === 'media.music.status') {
    if (params.provider === undefined) {
      if (allLocal || localMcode) throw new Error('全本地模式不调用云端音乐服务，请明确选择已保存的本地音乐渠道');
      if (fullMcode) return getMcodeMusicStatus();
      return getMusicStatus(root);
    }
    if (params.provider === 'ace-step' || params.provider === 'minimax-compatible') {
      if (!CustomStatus.safeParse(params).success) throw new Error('音乐服务参数无效');
      const provider = params.provider;
      const profile = music.profiles[provider];
      if (!profile) throw new Error('尚未配置该音乐渠道，请先在音乐设置中保存');
      return { music: customLabel(provider, profile.model) };
    }
    if (params.provider === 'mcode' && allLocal) {
      throw new Error('全本地模式不调用云端音乐服务，请明确选择已保存的本地音乐渠道');
    }
    if (!McodeStatus.safeParse(params).success) throw new Error('音乐服务参数无效');
    return getMcodeMusicStatus();
  }
  if (method === 'media.music.generate' && (params.provider === 'ace-step' || params.provider === 'minimax-compatible')) {
    const request = CustomMusicRequest.safeParse(params);
    if (!request.success) throw new Error(request.error.issues[0]?.message ?? '自定义音乐请求参数无效');
    const { provider, revision, prompt, lyrics, durationSeconds } = request.data;
    if (provider !== 'ace-step' && durationSeconds !== undefined) throw new Error('仅 ACE-Step 支持指定音乐时长');
    if (music.revision !== revision) throw new Error('音乐设置已更新，请刷新后重试');
    const profile = music.profiles[provider];
    if (!profile) throw new Error('尚未配置该音乐渠道，请先在音乐设置中保存');
    const model = profile.model;
    const label = customLabel(provider, model);
    return measureAudio(root, context, 'music', signal, start => withMediaWorkspace(root, async (dir, work) => {
      const bytes = await generateHttpMusic(
        { provider, url: profile.url, model, ...(profile.apiKey ? { apiKey: profile.apiKey } : {}) },
        { prompt, ...(lyrics !== undefined ? { lyrics } : {}), ...(durationSeconds !== undefined ? { durationSeconds } : {}) },
        signal,
        () => start(label),
      );
      return storeCustomMusic(dir, work, bytes, label, signal);
    }));
  }
  if (method === 'media.music.generate' && params.provider === 'mcode') {
    if (allLocal) throw new Error('全本地模式不调用云端音乐请求，请使用已保存的本地音乐服务');
    const request = McodeMusicRequestSchema.safeParse(params);
    if (!request.success) throw new Error(request.error.issues[0].message);
    const { provider, kind, ...input } = request.data;
    const model = 'mcode-music';
    return measureAudio(root, context, 'music', signal, start => withMediaWorkspace(root, async (dir, work) => {
      const bytes = await generateMcodeMusic(input, work, signal, () => start(model));
      return storeMusic(dir, work, bytes, model, signal);
    }));
  }
  const request = Request.safeParse(params).data;
  if (method !== 'media.music.generate' || !request) throw new Error('请选择音乐或音效，描述限 1 至 1900 字');
  if (allLocal || localMcode) throw new Error('全本地模式不调用云端音乐请求，请使用已保存的本地音乐服务');
  if (fullMcode) {
    throw new Error(request.kind === 'effect'
      ? 'MCODE 模式不支持音效生成，不能改用云端接口'
      : 'MCODE 模式音乐请使用 MCODE 渠道，不能改用云端接口');
  }
  return measureAudio(root, context, 'music', signal, async start => {
    const { bytes, model } = await generateMusic(request.prompt, request.kind, signal, start, root, request.lyrics);
    return withMediaWorkspace(root, (dir, work) => storeMusic(dir, work, bytes, model, signal));
  });
}

async function storeMusic(
  dir: string, work: string, bytes: Buffer, model: SoundAsset['model'], signal: AbortSignal,
) {
  if (!isMp3(bytes)) throw new Error('音乐响应不是有效的 MP3');
  const file = join(work, 'music.mp3');
  await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  return storeSound(dir, work, file, model, signal);
}

async function storeCustomMusic(
  dir: string, work: string, bytes: Buffer, model: SoundAsset['model'], signal: AbortSignal,
) {
  const format = audioFormat(bytes);
  if (!format) throw new Error('音乐响应不是有效的 MP3、WAV 或 FLAC');
  if (format === 'mp3') return storeMusic(dir, work, bytes, model, signal);
  const raw = join(work, `music-input.${format}`);
  await writeFile(raw, bytes, { flag: 'wx', mode: 0o600 });
  const file = join(work, 'music.mp3');
  await transcodeToMp3(format, raw, file, signal);
  return storeSound(dir, work, file, model, signal);
}

export function audioFormat(header: Buffer) {
  if (isMp3(header)) return 'mp3';
  if (header.toString('latin1', 0, 4) === 'fLaC') return 'flac';
  if (header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'WAVE') return 'wav';
}

async function audioTool(format: string, input: string, output: string[], signal: AbortSignal) {
  const result = await runProcess('ffmpeg', [
    '-nostdin', '-v', 'error', '-xerror', '-max_alloc', '134217728', '-max_streams', '16',
    '-protocol_whitelist', 'file', '-threads', '2', '-f', format, '-i', input,
    '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1', '-ar', String(SAMPLE_RATE),
    '-t', String(maxSeconds + 1), ...output,
  ], { signal, label: '音频处理', timeoutMs: 120_000 });
  if (result.timedOut) throw new Error('处理音频超时，请尝试较短的文件');
  if (result.exitCode !== 0) throw new Error('音频解码失败，请检查格式和文件完整性');
}

async function transcodeToMp3(format: string, input: string, output: string, signal: AbortSignal) {
  await audioTool(format, input, [
    '-af', 'aformat=channel_layouts=stereo|mono', '-c:a', 'libmp3lame', '-b:a', '192k', output,
  ], signal);
}

export async function importSound(dir: string, work: string, format: string, signal: AbortSignal) {
  const file = join(work, 'sound.mp3');
  await transcodeToMp3(format, join(work, 'input'), file, signal);
  return storeSound(dir, work, file, 'local', signal);
}

async function storeSound(
  dir: string, work: string, file: string, model: SoundAsset['model'], signal: AbortSignal,
): Promise<SoundAsset> {
  const sourceFrames = await decodeSound(file, join(work, 'sound.pcm'), signal);
  const src = await clipChecksum(file);
  if (!src) throw new Error('音频文件无效');
  await commitTempFile(file, dir, src + '.mp3', signal);
  return { src, sourceFrames, model };
}

export async function decodeSound(file: string, pcm: string, signal: AbortSignal) {
  // MP3 的单声道信号在 FC，复制到左右声道保留原增益。立体声直接保留 FL、FR。
  await audioTool('mp3', file, ['-af', 'pan=stereo|FL=FL+FC|FR=FR+FC', '-f', 's16le', pcm], signal);
  const bytesPerSample = SOUND_CHANNELS * Int16Array.BYTES_PER_ELEMENT;
  const samples = (await stat(pcm)).size / bytesPerSample;
  if (!Number.isInteger(samples)) throw new Error('音频解码结果不完整');
  const sourceFrames = Math.ceil(samples * FPS / SAMPLE_RATE);
  if (!sourceFrames || sourceFrames > maxSeconds * FPS) throw new Error('音频需非空且不超过 10 分钟');
  return sourceFrames;
}
