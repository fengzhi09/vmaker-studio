import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { generateVoice } from './ai-provider.js';
import { atomicSave, type Production, type Script } from './film.js';
import { decodeMp3, framesFromSeconds, sha256Hex } from './media-files.js';

async function voice(p: Production, index: number, text: string): Promise<Buffer> {
  const { job, dir, signal } = p;
  const filename = `voice-${index}.mp3`;
  const filepath = path.join(dir, filename);
  const existing = job.voices[index];
  if (!existing) {
    await p.step(`配音 ${index + 1}/${job.script!.shots.length}`, job.models.tts, async (step, report) => {
      const { bytes } = await generateVoice(text, 'male-qn-qingse', 1, signal, { target: p.targets.tts, report });
      const sha256 = sha256Hex(bytes);
      await atomicSave(dir, filename, bytes);
      step.artifact = filename;
      step.sha256 = sha256;
      job.voices[index] = { sha256 };
      await p.save();
    });
  } else {
    const bytes = await readFile(filepath);
    if (existing.sha256 !== sha256Hex(bytes)) throw new Error(`第 ${index + 1} 段配音已损坏，请恢复原始文件`);
  }
  signal.throwIfAborted();
  let pcm: Buffer;
  try {
    pcm = await decodeMp3(filepath, signal);
  } catch {
    signal.throwIfAborted();
    if (!existing?.seconds) job.voices.splice(index, 1);
    throw new Error(`第 ${index + 1} 段配音无法解码，请检查本机 FFmpeg 后确认续做`);
  }
  const seconds = pcm.length / 96000;
  if (seconds < 0.5 || seconds > 15) {
    job.voices.splice(index, 1);
    throw new Error(`第 ${index + 1} 段配音时长异常`);
  }
  if (!existing?.seconds) {
    job.voices[index].seconds = seconds;
    const step = job.steps.slice().reverse().find(item => item.artifact === filename);
    if (step) step.detail = `${seconds.toFixed(2)} 秒 · male-qn-qingse`;
    await p.save();
  }
  return pcm;
}

export async function produce(p: Production, script: Script, program: string) {
  const { job, dir, signal } = p;
  const voices: Buffer[] = [];
  for (const [i, shot] of script.shots.entries()) voices.push(await voice(p, i, shot.narration));

  // 预留语音入点、收尾与可剪余量，即使每镜剪去 8 帧，总时长仍超过一分钟。
  const frames = voices.map(pcm => Math.max(
    Math.ceil(68 * 30 / voices.length), framesFromSeconds(pcm.length / 96000) + 26,
  ));
  const totalFrames = frames.reduce((a, b) => a + b, 0);
  if (totalFrames > 3950) throw new Error('配音总长超过了本机制片时长限制');
  const { renderClips, videoEngineName } = await import('./film-engine.js');
  await p.step('渲染三维动画', videoEngineName(), async step => {
    await renderClips({ program, dir, frames, signal, onProgress(done, total) {
      job.stage = `渲染三维动画 ${done}/${total}`;
    } });
    step.detail = `${frames.length} 段 · ${totalFrames} 帧`;
    step.artifact = `clip-0.mp4 … clip-${frames.length - 1}.mp4`;
  });
  const { editFilm } = await import('./film-edit.js');
  return editFilm(p, script, voices, frames);
}
