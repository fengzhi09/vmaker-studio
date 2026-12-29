import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, copyFile, mkdir, open, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { isMp3, removeFileQuietly } from './media-files.js';

type MusicInput = { prompt: string; songName?: string; lyrics?: string };
const maxBytes = 64 * 1024 * 1024;
const instruction = [
  '用户已授权本次音乐生成。脚本通过 mcode-tools 调用一次 connector__matrix__batch_text_to_music，然后获取链接并下载音频。',
  '在当前目录只用一次终端工具，原样执行命令 node run.mjs，超时设为 590000 毫秒，前台等待完成。',
  '不要额外查看、修改文件或执行任何其他命令。无论成功、失败或超时都不得重复执行或自行调用连接器。',
  '执行后仅回复退出状态并结束。',
].join('\n');
const submissionErrors = new Map([
  ['song', 'MCODE 提示指定歌曲不可用，请换一首'],
  ['auth', 'MCODE 未获音乐生成权限，请检查登录状态和连接器授权'],
  ['quota', 'MCODE 音乐生成额度不足或已达调用上限'],
  ['timeout', 'MCODE 音乐生成等待超时'],
  ['no_items', 'MCODE 没有返回可下载的音乐'],
]);

async function executable() {
  const dirs = [join(process.env.HOME || homedir(), '.minimax-code', 'bin'), ...(process.env.PATH ?? '').split(delimiter)];
  for (const dir of new Set(dirs.filter(isAbsolute))) {
    const file = join(dir, 'mcode');
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return file;
    } catch {
      continue;
    }
  }
  throw new Error('未找到可执行的 MCODE，请检查本机安装和服务路径');
}

/** 状态查询只检查本机程序，不启动会话或生成音乐。 */
export async function getMcodeMusicStatus(): Promise<{ music: 'mcode-music' }> {
  await executable();
  return { music: 'mcode-music' };
}

function hostEnvironment(file: string) {
  const env: NodeJS.ProcessEnv = {
    HOME: process.env.HOME || homedir(),
    PATH: [dirname(file), dirname(process.execPath), process.env.PATH, '/usr/bin', '/bin'].filter(Boolean).join(delimiter),
  };
  for (const key of ['USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
    'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NODE_EXTRA_CA_CERTS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // 宿主与内嵌工具的本机通信不应经过下载代理。
  env.NO_PROXY = env.no_proxy = [process.env.no_proxy ?? process.env.NO_PROXY, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(',');
  env.NODE_USE_ENV_PROXY = process.env.NODE_USE_ENV_PROXY ?? '1';
  return env;
}

async function runHost(file: string, cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawn(file, [
    'exec', '--cwd', cwd, '--model', 'minimax/MiniMax-M3.1-Flash', '--advisor', 'off',
    '--timeout', '600s', '--max-steps', '5', '--input', '-',
  ], { cwd, env: hostEnvironment(file), detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const stop = () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  };
  const timeout = AbortSignal.timeout(610_000);
  const cancel = AbortSignal.any([signal, timeout]);
  cancel.addEventListener('abort', stop, { once: true });
  try {
    await new Promise<void>((done, reject) => {
      child.once('error', () => reject(new Error('MCODE 启动失败，请检查本机安装')));
      child.once('close', () => done());
      child.stdin.on('error', stop);
      child.stdin.end(instruction);
    });
  } finally {
    cancel.removeEventListener('abort', stop);
    if (cancel.aborted) await removeFileQuietly(join(cwd, 'request.json'));
  }
  signal.throwIfAborted();
  if (timeout.aborted) throw new Error('MCODE 音乐生成超时，未自动重试');
}

async function readArtifact(file: string, limit: number) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || !info.size || info.size > limit) throw new Error('MCODE 输出文件无效');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** 工作目录由调用方独占并清理。以脚本回执为准，避免宿主文本误报成功。 */
export async function generateMcodeMusic(
  input: MusicInput, work: string, signal: AbortSignal, onStart: () => void,
): Promise<Buffer> {
  signal.throwIfAborted();
  const file = await executable();
  const cwd = resolve(work, 'mcode');
  const requests = [{
    prompt: input.prompt, song_name: input.songName, lyrics: input.lyrics,
    format: 'mp3', sample_rate: 44100, bitrate: 256000,
  }];
  try {
    await mkdir(cwd, { mode: 0o700 });
    await writeFile(join(cwd, 'request.json'), JSON.stringify({ requests }), { mode: 0o600, flag: 'wx' });
    await copyFile(new URL('./mcode-music-run.mjs', import.meta.url), join(cwd, 'run.mjs'), constants.COPYFILE_EXCL);
  } catch {
    throw new Error('无法创建 MCODE 音乐工作目录，请检查目录权限和磁盘空间');
  }
  signal.throwIfAborted();
  onStart();
  await runHost(file, cwd, signal);
  const receipt = await readArtifact(join(cwd, 'receipt.json'), 4096)
    .then(raw => JSON.parse(raw.toString('utf8'))).catch(() => undefined);
  if (receipt?.stage === 'submit') {
    const message = submissionErrors.get(receipt.reason) ?? 'MCODE 音乐连接器调用失败';
    throw new Error(message + '。未自动重试');
  }
  if (receipt?.stage === 'url' || receipt?.stage === 'download') {
    throw new Error('MCODE 已生成音乐，但未能下载，请检查网络。未重新生成');
  }
  if (receipt?.stage !== 'done') throw new Error('MCODE 未完成音乐任务，请检查登录状态。未自动重试');
  const bytes = await readArtifact(join(cwd, 'asset.mp3'), maxBytes).catch(() => null);
  signal.throwIfAborted();
  if (!bytes || !isMp3(bytes)) throw new Error('MCODE 未返回有效的 MP3 文件');
  return bytes;
}
