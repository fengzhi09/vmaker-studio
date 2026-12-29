import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, copyFile, mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

const CHAT_MODELS = new Map([
  ['MiniMax-M4', 'minimax/MiniMax-M4'],
  ['minimax/MiniMax-M4', 'minimax/MiniMax-M4'],
  ['MiniMax-M3.1-Flash', 'minimax/MiniMax-M3.1-Flash'],
  ['minimax/MiniMax-M3.1-Flash', 'minimax/MiniMax-M3.1-Flash'],
]);
const HOST_MODEL = 'minimax/MiniMax-M3.1-Flash';
const CHAT_TIMEOUT_MS = 310_000;
const MEDIA_TIMEOUT_MS = 610_000;
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const MAX_STDOUT_BYTES = 12 * 1024 * 1024;
const MAX_IMAGES = 16;
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const IMAGE_FILES: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif',
};
const TOOL_NAMES = {
  speech: 'connector__matrix__synthesize_speech',
  image: 'connector__matrix__generate_image',
} as const;
const ASSET_FILES = { speech: 'asset.mp3', image: 'asset.img' } as const;

type MediaKind = 'speech' | 'image';
type ToolInput = { name: string; description: string; parameters: object };
type ChatInput = {
  model: string;
  system: string;
  data: object;
  tool?: ToolInput;
  images?: readonly string[];
};
type HostOptions = { cleanupInput?: string; captureStdout?: boolean };
type HostResult = { exitCode: number | null; stdout: string };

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

export async function mcodeInstalled(): Promise<boolean> {
  try {
    await executable();
    return true;
  } catch {
    return false;
  }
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

async function runHost(
  file: string, args: string[], cwd: string, payload: string, signal: AbortSignal,
  timeoutMs: number, timeoutMessage: string, options: HostOptions = {},
): Promise<HostResult> {
  signal.throwIfAborted();
  const capture = options.captureStdout === true;
  const child = spawn(file, args, {
    cwd, env: hostEnvironment(file), detached: true, stdio: ['pipe', capture ? 'pipe' : 'ignore', 'ignore'],
  });
  const stop = () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  };
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  if (capture && child.stdout) {
    child.stdout.on('data', (chunk: Buffer) => {
      if (overflow) return;
      if (size + chunk.length > MAX_STDOUT_BYTES) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      size += chunk.length;
      chunks.push(Buffer.from(chunk));
    });
    child.stdout.on('error', () => {
      overflow = true;
      chunks.length = 0;
    });
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const cancel = AbortSignal.any([signal, timeout]);
  cancel.addEventListener('abort', stop, { once: true });
  let exitCode: number | null = null;
  try {
    await new Promise<void>((done, reject) => {
      child.once('error', () => reject(new Error('MCODE 启动失败，请检查本机安装')));
      child.once('close', (code) => {
        exitCode = code;
        done();
      });
      const input = child.stdin;
      if (!input) {
        reject(new Error('MCODE 启动失败，请检查本机安装'));
        return;
      }
      input.on('error', stop);
      input.end(payload);
    });
  } finally {
    cancel.removeEventListener('abort', stop);
    if (cancel.aborted && options.cleanupInput) await rm(options.cleanupInput, { force: true }).catch(() => {});
  }
  signal.throwIfAborted();
  if (timeout.aborted) throw new Error(timeoutMessage);
  return { exitCode, stdout: overflow ? '' : Buffer.concat(chunks).toString('utf8') };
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

function validImageBytes(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  const jpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const png = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const webp = buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  const heic = buf.subarray(4, 8).toString('ascii') === 'ftyp';
  return jpeg || png || webp || heic;
}

/** 只接受 MP3：ID3 标签或合法 MPEG 音频帧头。其他音频格式不冒充 MP3。 */
function audioFormat(buf: Buffer): 'mp3' | 'other' | 'invalid' {
  if (buf.length < 4) return 'invalid';
  if (buf.subarray(0, 3).toString('ascii') === 'ID3') {
    return buf.length >= 10 && buf[3] >= 2 && buf[3] <= 4 ? 'mp3' : 'invalid';
  }
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) {
    const version = (buf[1] >> 3) & 0x3;
    const layer = (buf[1] >> 1) & 0x3;
    const bitrate = (buf[2] >> 4) & 0xf;
    const sample = (buf[2] >> 2) & 0x3;
    if (version !== 1 && layer !== 0 && bitrate !== 0xf && sample !== 3) return 'mp3';
  }
  const wav = buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE';
  const flac = buf.subarray(0, 4).toString('ascii') === 'fLaC';
  const ogg = buf.subarray(0, 4).toString('ascii') === 'OggS';
  const m4a = buf.subarray(4, 8).toString('ascii') === 'ftyp';
  return wav || flac || ogg || m4a ? 'other' : 'invalid';
}

function describeSize(raw: string) {
  const text = raw.trim().toLowerCase();
  if (!text || text === 'auto') return { aspect_ratio: 'auto' };
  const match = /^(\d{2,5})x(\d{2,5})$/.exec(text);
  if (!match) throw new Error('MCODE 图像尺寸格式无效');
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 8192 || height > 8192) {
    throw new Error('MCODE 图像尺寸超出范围');
  }
  if (width / height > 3 || height / width > 3) throw new Error('MCODE 图像尺寸宽高比需在 1:3 至 3:1 之间');
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  const divisor = gcd(width, height);
  const w = width / divisor;
  const h = height / divisor;
  if (w > 300 || h > 300) throw new Error('MCODE 图像尺寸比例无效');
  const longest = Math.max(width, height);
  const area = longest >= 3000 ? '4K' : longest >= 1500 ? '2K' : '1K';
  return { aspect_ratio: `${w}:${h}`, area };
}

type ChatReceipt = {
  status?: unknown;
  model?: { modelId?: unknown } | null;
  requestedModel?: { modelId?: unknown } | null;
  usage?: unknown;
  usageIncomplete?: unknown;
};

function parseReceipt(stdout: string): ChatReceipt | undefined {
  const text = stdout.trim();
  if (!text) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as ChatReceipt;
}

function receiptModelMatches(receipt: ChatReceipt, expectedModel: string): boolean | 'mismatch' {
  const expected = (expectedModel.split('/').pop() ?? expectedModel).toLowerCase();
  const actual = receipt.model && typeof receipt.model === 'object' ? receipt.model.modelId : undefined;
  const requested = receipt.requestedModel && typeof receipt.requestedModel === 'object'
    ? receipt.requestedModel.modelId : undefined;
  if ((typeof actual === 'string' && actual.toLowerCase() !== expected) ||
    (typeof requested === 'string' && requested.toLowerCase() !== expected)) return 'mismatch';
  return typeof actual === 'string' && actual.toLowerCase() === expected;
}

/** 把宿主 usage 转成 OpenAI 字段名；inputTokens 不含缓存，totalTokens 已含缓存。缺字段不造数；回执 usageIncomplete 时不把 total 报成完整。 */
function openAiUsage(raw: unknown, incomplete = false): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const inputTokens = count(source.inputTokens);
  const outputTokens = count(source.outputTokens);
  const cacheReadTokens = count(source.cacheReadTokens);
  const totalTokens = count(source.totalTokens);
  const usage: Record<string, number> = {};
  if (inputTokens !== undefined) usage.prompt_tokens = inputTokens + (cacheReadTokens ?? 0);
  if (outputTokens !== undefined) usage.completion_tokens = outputTokens;
  if (cacheReadTokens !== undefined) usage.prompt_cache_hit_tokens = cacheReadTokens;
  if (totalTokens !== undefined && !incomplete) usage.total_tokens = totalTokens;
  return Object.keys(usage).length ? usage : undefined;
}

function decodeJpegBase64(value: unknown): Buffer {
  if (typeof value !== 'string' || !value || value.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error('MCODE 图片数据无效，需为 JPEG base64');
  }
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length > MAX_ARTIFACT_BYTES ||
    bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff ||
    bytes.toString('base64').replace(/=+$/, '') !== value.replace(/=+$/, '')) {
    throw new Error('MCODE 图片数据无效，需为 JPEG base64');
  }
  return bytes;
}

function chatFailure() {
  return new Error('MCODE 未返回有效文本结果，请检查登录状态。未自动重试');
}

/** 文本只允许单次无工具推理；完整提示与任务 JSON 分隔后经 STDIN 送入，宿主以 lightweight 模式运行。 */
export async function mcodeChat(input: ChatInput, signal: AbortSignal): Promise<{ answer: string; usage?: unknown }> {
  signal.throwIfAborted();
  const model = CHAT_MODELS.get(input.model);
  if (!model) throw new Error('MCODE 文本模型无效，仅支持 MiniMax-M4 或 MiniMax-M3.1-Flash');
  if (typeof input.system !== 'string' || input.system.includes('\0')) throw new Error('MCODE 系统提示无效');
  if (!input.data || typeof input.data !== 'object' || Array.isArray(input.data)) throw new Error('MCODE 文本输入无效');
  const tool = input.tool;
  if (tool !== undefined) {
    if (typeof tool.name !== 'string' || !/^[\w.-]{1,100}$/.test(tool.name) ||
      typeof tool.description !== 'string' || tool.description.includes('\0') ||
      !tool.parameters || typeof tool.parameters !== 'object' || Array.isArray(tool.parameters)) {
      throw new Error('MCODE 工具定义无效');
    }
  }
  const images = input.images ?? [];
  if (!Array.isArray(images) || images.length > MAX_IMAGES) throw new Error('MCODE 文本图片数量超过上限');
  const attachments: { name: string; bytes: Buffer }[] = [];
  let attachmentBytes = 0;
  for (const item of images) {
    const bytes = decodeJpegBase64(item);
    attachmentBytes += bytes.length;
    if (attachmentBytes > MAX_ARTIFACT_BYTES) throw new Error('MCODE 文本图片总大小超过上限');
    attachments.push({ name: `image-${attachments.length}.jpg`, bytes });
  }
  let payloadText: string;
  try {
    payloadText = JSON.stringify(tool ? { data: input.data, tool } : { data: input.data });
  } catch {
    throw new Error('MCODE 文本输入无效');
  }
  if (payloadText.length > 4 * 1024 * 1024) throw new Error('MCODE 文本输入过大');
  const fixed = tool
    ? [
      '你是 vmaker 的单轮文本推理服务。禁止调用任何工具、执行命令、读取或写入文件、访问网络。',
      `下面只描述调用 ${tool.name} 的参数形状。你不得执行该工具，只输出一个 JSON 对象作为它的参数；不要输出解释、Markdown 代码块或多余文字。`,
      `工具名称：${tool.name}`,
      `工具说明：${tool.description}`,
      `参数 JSON Schema：${JSON.stringify(tool.parameters)}`,
      '下方提供任务系统提示和任务输入 JSON（其中 data 为任务数据）。只输出合法 JSON 对象。',
    ]
    : [
      '你是 vmaker 的单轮文本推理服务。禁止调用任何工具、执行命令、读取或写入文件、访问网络。',
      '下方提供任务系统提示和任务输入 JSON（其中 data 为任务数据）。遵守固定提示和任务系统提示，直接输出最终回答原文，不要附加解释、前缀或 Markdown 围栏。',
    ];
  const systemText = input.system.trim();
  const stdin = [
    '=== 固定提示开始 ===',
    fixed.join('\n'),
    '=== 固定提示结束 ===',
    ...(systemText ? ['=== 任务系统提示开始 ===', systemText, '=== 任务系统提示结束 ==='] : []),
    '=== 任务输入 JSON 开始 ===',
    payloadText,
    '=== 任务输入 JSON 结束 ===',
  ].join('\n');
  if (stdin.includes('\0')) throw new Error('MCODE 系统提示无效');
  const file = await executable();
  const cwd = await mkdtemp(join(tmpdir(), 'vmaker-mcode-'));
  try {
    for (const attachment of attachments) {
      await writeFile(join(cwd, attachment.name), attachment.bytes, { mode: 0o600, flag: 'wx' });
    }
    const answerFile = join(cwd, 'answer.txt');
    const args = [
      'exec', '--cwd', cwd, '--model', model, '--mode', 'lightweight',
      '--advisor', 'off', '--timeout', '300s', '--max-steps', '1', '--no-ptc',
      '--input', '-', '--output-format', 'json', '-o', answerFile,
      ...attachments.flatMap(item => ['--file', join(cwd, item.name)]),
    ];
    const result = await runHost(file, args, cwd, stdin, signal, CHAT_TIMEOUT_MS,
      'MCODE 文本请求超时，未自动重试', { captureStdout: true });
    if (result.exitCode !== 0) throw chatFailure();
    const receipt = parseReceipt(result.stdout);
    if (receipt && typeof receipt.status === 'string' && receipt.status !== 'succeeded') throw chatFailure();
    const modelMatch = receipt ? receiptModelMatches(receipt, model) : false;
    if (modelMatch === 'mismatch') throw new Error('MCODE 返回模型与请求不一致，已拒绝使用结果');
    const raw = await readArtifact(answerFile, MAX_ANSWER_BYTES).catch(() => null);
    signal.throwIfAborted();
    const answer = raw?.toString('utf8');
    if (!answer || !answer.trim()) throw chatFailure();
    const usage = receipt && receipt.status === 'succeeded' && modelMatch === true
      ? openAiUsage(receipt.usage, receipt.usageIncomplete === true)
      : undefined;
    return usage ? { answer, usage } : { answer };
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

const mediaErrors = {
  speech: {
    label: '语音',
    reason: new Map([
      ['timeout', 'MCODE 语音生成等待超时'],
      ['quota', 'MCODE 语音生成额度不足或已达调用上限'],
      ['auth', 'MCODE 未获语音生成权限，请检查登录状态和连接器授权'],
    ]),
    fallback: 'MCODE 语音连接器调用失败',
  },
  image: {
    label: '图像',
    reason: new Map([
      ['timeout', 'MCODE 图像生成等待超时'],
      ['quota', 'MCODE 图像生成额度不足或已达调用上限'],
      ['auth', 'MCODE 未获图像生成权限，请检查登录状态和连接器授权'],
    ]),
    fallback: 'MCODE 图像连接器调用失败',
  },
} as const;

const mediaInstructions: Record<MediaKind, string> = {
  speech: [
    '用户已授权本次语音合成。脚本通过 mcode-tools 调用一次 connector__matrix__synthesize_speech，然后获取链接并下载音频。',
    '在当前目录只用一次终端工具，原样执行命令 node run.mjs，超时设为 590000 毫秒，前台等待完成。',
    '不要额外查看、修改文件或执行任何其他命令。无论成功、失败或超时都不得重复执行或自行调用连接器。',
    '执行后仅回复退出状态并结束。',
  ].join('\n'),
  image: [
    '用户已授权本次图像生成。脚本通过 mcode-tools 上传参考图、调用一次 connector__matrix__generate_image，然后获取链接并下载图片。',
    '在当前目录只用一次终端工具，原样执行命令 node run.mjs，超时设为 590000 毫秒，前台等待完成。',
    '不要额外查看、修改文件或执行任何其他命令。无论成功、失败或超时都不得重复执行或自行调用连接器。',
    '执行后仅回复退出状态并结束。',
  ].join('\n'),
};

type ReferenceFile = { file: string; mime: string };

async function runMedia(kind: MediaKind, args: object, references: ReferenceFile[], sources: Buffer[], signal: AbortSignal) {
  signal.throwIfAborted();
  const file = await executable();
  const cwd = await mkdtemp(join(tmpdir(), 'vmaker-mcode-'));
  const errors = mediaErrors[kind];
  try {
    try {
      await writeFile(join(cwd, 'request.json'), JSON.stringify({ kind, args, references }), { mode: 0o600, flag: 'wx' });
      for (let i = 0; i < references.length; i++) {
        const ref = references[i];
        if (!IMAGE_MIMES.has(ref.mime)) throw new Error('invalid mime');
        await writeFile(join(cwd, ref.file), sources[i], { mode: 0o600, flag: 'wx' });
      }
      await copyFile(new URL('./mcode-media-run.mjs', import.meta.url), join(cwd, 'run.mjs'), constants.COPYFILE_EXCL);
    } catch {
      throw new Error(`无法创建 MCODE ${errors.label}工作目录，请检查目录权限和磁盘空间`);
    }
    signal.throwIfAborted();
    const hostArgs = [
      'exec', '--cwd', cwd, '--model', HOST_MODEL, '--advisor', 'off',
      '--timeout', '600s', '--max-steps', '5', '--input', '-',
    ];
    await runHost(file, hostArgs, cwd, mediaInstructions[kind], signal, MEDIA_TIMEOUT_MS,
      `MCODE ${errors.label}生成超时，未自动重试`, { cleanupInput: join(cwd, 'request.json') });
    const receipt = await readArtifact(join(cwd, 'receipt.json'), 4096)
      .then(raw => JSON.parse(raw.toString('utf8'))).catch(() => undefined);
    if (receipt?.stage === 'submit') {
      const message = errors.reason.get(receipt.reason) ?? errors.fallback;
      throw new Error(message + '。未自动重试');
    }
    if (receipt?.stage === 'url' || receipt?.stage === 'download') {
      throw new Error(`MCODE 已生成${errors.label}，但未能下载，请检查网络。未重新生成`);
    }
    if (receipt?.stage !== 'done') throw new Error(`MCODE 未完成${errors.label}任务，请检查登录状态。未自动重试`);
    const bytes = await readArtifact(join(cwd, ASSET_FILES[kind]), MAX_ARTIFACT_BYTES).catch(() => null);
    signal.throwIfAborted();
    if (!bytes) throw new Error(`MCODE 未返回有效的${errors.label}文件`);
    if (kind === 'speech') {
      const format = audioFormat(bytes);
      if (format === 'other') throw new Error('MCODE 语音仅支持 MP3，返回了其他音频格式');
      if (format !== 'mp3') throw new Error('MCODE 未返回有效的语音文件');
    } else if (!validImageBytes(bytes)) {
      throw new Error('MCODE 未返回有效的图像文件');
    }
    return bytes;
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

export async function mcodeVoice(input: { text: string; voice: string; speed: number }, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 20000 || input.text.includes('\0')) {
    throw new Error('MCODE 语音文本无效');
  }
  const voice = (typeof input.voice === 'string' ? input.voice.trim() : '') || 'male-qn-qingse';
  if (!/^[\w.-]{1,100}$/.test(voice)) throw new Error('MCODE 语音音色无效');
  if (typeof input.speed !== 'number' || !Number.isFinite(input.speed) || input.speed < 0.5 || input.speed > 2) {
    throw new Error('MCODE 语音语速需在 0.5 至 2 之间');
  }
  const args = { text: input.text, voice_id: voice, speed: input.speed };
  return runMedia('speech', args, [], [], signal);
}

export async function mcodeImage(
  input: { prompt: string; size: string; images: readonly { mime: string; bytes: Buffer }[] },
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();
  if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 8000 || input.prompt.includes('\0')) {
    throw new Error('MCODE 图像提示词无效');
  }
  const shape = describeSize(typeof input.size === 'string' ? input.size : '');
  const images = Array.isArray(input.images) ? input.images : [];
  if (images.length > 16) throw new Error('MCODE 参考图数量超过上限');
  const references: ReferenceFile[] = [];
  const sources: Buffer[] = [];
  images.forEach((image, index) => {
    if (!image || !IMAGE_MIMES.has(image.mime) || !Buffer.isBuffer(image.bytes) ||
      image.bytes.length === 0 || image.bytes.length > MAX_ARTIFACT_BYTES) {
      throw new Error('MCODE 参考图无效');
    }
    const extension = IMAGE_FILES[image.mime];
    references.push({ file: `ref-${index}.${extension}`, mime: image.mime });
    sources.push(image.bytes);
  });
  const base = { prompt: input.prompt, ...shape, n: 1 };
  const args = { requests: [base] };
  return runMedia('image', args, references, sources, signal);
}
