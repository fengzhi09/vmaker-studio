import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  MAX_TRIPO_PROMPT, TripoBalanceSchema, TripoCreatedSchema, TripoRegionSchema,
  TripoTaskSchema, TripoTaskIdSchema, TripoTransportSchema, type TripoRegion, type TripoStatus,
} from '@vmaker/shared';
import { ensureMediaDir, MAX_IMAGE_BYTES, sha256Hex, sniffImage, withMediaWorkspace } from './media-files.js';
import { saveModel } from './model-files.js';
import { InvalidGlb } from './model-glb.js';
import { StoreError } from './store.js';
import { runTripo } from './tripo-transport.js';

const connection = z.object({ region: TripoRegionSchema, transport: TripoTransportSchema }).strict();
const prompt = z.string().trim().min(1).max(MAX_TRIPO_PROMPT).refine(text => !/[\0\ud800-\udfff]/u.test(text));
const imageId = z.string().regex(/^[0-9a-f]{64}$/);
const animationPreset = z.string().trim().regex(/^[a-zA-Z0-9_.:-]{1,64}$/);
const task = connection.extend({ taskId: TripoTaskIdSchema });
const request = z.discriminatedUnion('method', [
  z.object({ method: z.literal('tripo.status'), params: z.object({}).strict() }),
  z.object({ method: z.literal('tripo.balance'), params: connection }),
  z.object({ method: z.literal('tripo.create'), params: connection.extend({ prompt }) }),
  z.object({ method: z.literal('tripo.create.image'), params: connection.extend({ imageId, prompt: prompt.optional() }) }),
  z.object({ method: z.literal('tripo.rig'), params: task }),
  z.object({ method: z.literal('tripo.animate'), params: task.extend({ animation: animationPreset }) }),
  z.object({ method: z.literal('tripo.task'), params: task }),
  z.object({ method: z.literal('tripo.download'), params: task }),
]);

async function readVerifiedMediaJpeg(root: string, id: string, signal: AbortSignal): Promise<Buffer> {
  const dir = await ensureMediaDir(root);
  let handle;
  try {
    handle = await open(join(dir, `${id}.jpg`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size < 4 || info.size > MAX_IMAGE_BYTES) {
      throw new StoreError('TRIPO_INPUT', '参考图文件无效或超出大小限制。');
    }
    const bytes = await handle.readFile({ signal });
    if (bytes.length !== info.size || sha256Hex(bytes) !== id || sniffImage(bytes) !== 'jpeg') {
      throw new StoreError('TRIPO_INPUT', '参考图校验失败，请重新生成或上传图片。');
    }
    return bytes;
  } catch (err) {
    if (err instanceof StoreError) throw err;
    throw new StoreError('TRIPO_INPUT', '找不到对应的场景或人物图片，请先保存图片。');
  } finally {
    await handle?.close();
  }
}

type ShellSettings = { apiKey?: string; proxy?: string; region?: TripoRegion };

// 只识别独立的字面量 export。禁止运行 shell、展开变量或从脚本继承其他环境。
function readExports(text: string): ShellSettings {
  const settings: ShellSettings = {};
  for (const line of text.split(/\r?\n/)) {
    const declaration = /^[ \t]*export[ \t]+(TRIPO_API_KEY|TRIPO_REGION|HTTPS_PROXY)=(.*)$/.exec(line);
    if (!declaration) continue;
    const literal = /^(["']?)([a-zA-Z0-9._~+/=:\[\]-]{1,1024})\1;?(?:[ \t]+#.*)?[ \t]*$/.exec(declaration[2])?.[2];
    if (declaration[1] === 'TRIPO_API_KEY') {
      settings.apiKey = literal;
    } else if (declaration[1] === 'TRIPO_REGION') {
      settings.region = TripoRegionSchema.safeParse(literal).data;
    } else {
      const port = literal?.match(/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/?$/i)?.[1];
      settings.proxy = port && Number(port) <= 65535 ? literal : undefined;
    }
  }
  return settings;
}

async function shellSettings(root: string): Promise<ShellSettings> {
  const home = homedir();
  // 自定义数据目录可能是隔离测试，不能带入宿主账号。
  if (resolve(root) !== resolve(home, '.vmaker', 'v5') || !process.getuid) return {};
  try {
    const file = await open(join(home, '.bashrc'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022) || info.size > 1024 * 1024) return {};
      const bytes = Buffer.alloc(info.size);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      return bytesRead === info.size ? readExports(bytes.toString('utf8')) : {};
    } finally {
      await file.close();
    }
  } catch {
    return {};
  }
}

const errors = new Map([
  ['TRIPO_AUTH', 'Tripo 拒绝授权，请核对 TRIPO_API_KEY 和所选站点。'],
  ['TRIPO_BALANCE', 'Tripo 账户积分不足，请检查余额。'],
  ['TRIPO_CONTENT', 'Tripo 拒绝了该内容，请修改模型描述。'],
  ['TRIPO_RATE_LIMIT', 'Tripo 请求过于频繁，请稍后再试。'],
  ['TRIPO_NOT_FOUND', '找不到 Tripo 任务，请核对任务编号、账号及站点。'],
  ['TRIPO_NETWORK', '无法连接 Tripo，请检查网络和代理设置。'],
  ['TRIPO_TIMEOUT', 'Tripo 请求超时。'],
  ['TRIPO_CANCELLED', 'Tripo 请求已取消。'],
  ['TRIPO_INVALID_GLB', '模型不可用，请检查任务是否完成，并确认输出为自包含、未压缩的 GLB。'],
  ['TRIPO_INPUT', '请检查 Tripo 任务编号或模型描述。'],
  ['TRIPO_PROTOCOL', '无法识别 Tripo 返回的结果。'],
  ['TRIPO_FAILED', 'Tripo 操作失败，请检查本机服务和数据目录权限。'],
]);

function publicError(error: unknown, create: boolean) {
  let code = (error as NodeJS.ErrnoException | null)?.code;
  if (error instanceof InvalidGlb) code = 'TRIPO_INVALID_GLB';
  if (error instanceof z.ZodError) code = 'TRIPO_PROTOCOL';
  if (!code || !errors.has(code)) code = 'TRIPO_FAILED';
  let message = errors.get(code)!;
  if (create && ['TRIPO_NETWORK', 'TRIPO_TIMEOUT', 'TRIPO_PROTOCOL', 'TRIPO_FAILED'].includes(code)) {
    message += '请先查看 Tripo 账号的任务记录，避免重复扣费。';
  }
  return new StoreError(code, message);
}

export async function dispatchTripo(
  method: string, params: Record<string, unknown>, root: string, signal: AbortSignal, run = runTripo,
) {
  signal.throwIfAborted();
  const parsed = request.safeParse({ method, params });
  if (!parsed.success) throw new StoreError('BAD_REQUEST', 'Tripo 参数无效，请检查站点、连接方式、模型描述或任务编号。');
  const input = parsed.data;
  const envKey = process.env.TRIPO_API_KEY?.trim();
  const envRegion = TripoRegionSchema.safeParse(process.env.TRIPO_REGION).data;
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const needSettings = !envKey || (input.method === 'tripo.status' ? !envRegion : !envProxy);
  const local = needSettings ? await shellSettings(root) : {};
  const key = envKey || local.apiKey;
  const apiKey = key && /^[a-zA-Z0-9._~+/=-]{1,1024}$/.test(key) ? key : undefined;
  if (input.method === 'tripo.status') {
    const region = envRegion ?? local.region ?? 'ov';
    return (apiKey
      ? { configured: true, region, source: envKey ? 'environment' : 'bashrc' }
      : { configured: false, region, source: 'none' }) satisfies TripoStatus;
  }
  if (!apiKey) throw new StoreError('TRIPO_UNCONFIGURED', '请在启动 vmaker 的环境中设置 TRIPO_API_KEY，或在 ~/.bashrc 中直接导出该变量。');
  const { region, transport } = input.params;
  const account = { region, transport, apiKey, proxy: envProxy ? undefined : local.proxy };
  try {
    return await withMediaWorkspace(root, async (_, work) => {
      async function invoke(operation: Parameters<typeof runTripo>[1]) {
        signal.throwIfAborted();
        const result = await run(account, operation, work, signal);
        signal.throwIfAborted();
        return result;
      }
      switch (input.method) {
        case 'tripo.balance':
          return TripoBalanceSchema.parse(await invoke({ kind: 'balance' }));
        case 'tripo.create': {
          const result = await invoke({ kind: 'create', prompt: input.params.prompt });
          return TripoCreatedSchema.refine(({ taskId }) => !taskId.includes(apiKey)).parse(result);
        }
        case 'tripo.create.image': {
          const bytes = await readVerifiedMediaJpeg(root, input.params.imageId, signal);
          const inputPath = join(work, 'input.jpg');
          await writeFile(inputPath, bytes, { mode: 0o600, flag: 'wx' });
          const result = await invoke({
            kind: 'create-image',
            imagePath: inputPath,
            ...(input.params.prompt ? { prompt: input.params.prompt } : {}),
          });
          return TripoCreatedSchema.refine(({ taskId }) => !taskId.includes(apiKey)).parse(result);
        }
        case 'tripo.rig': {
          const result = await invoke({ kind: 'rig', taskId: input.params.taskId });
          return TripoCreatedSchema.refine(({ taskId }) => !taskId.includes(apiKey)).parse(result);
        }
        case 'tripo.animate': {
          const result = await invoke({ kind: 'animate', taskId: input.params.taskId, animation: input.params.animation });
          return TripoCreatedSchema.refine(({ taskId }) => !taskId.includes(apiKey)).parse(result);
        }
        case 'tripo.task':
          return TripoTaskSchema.parse(await invoke({ kind: 'task', taskId: input.params.taskId }));
        case 'tripo.download': {
          const data = await invoke({ kind: 'download', taskId: input.params.taskId });
          if (!Buffer.isBuffer(data) || data.includes(apiKey)) throw new InvalidGlb();
          return saveModel(root, data, signal);
        }
      }
    });
  } catch (error) {
    signal.throwIfAborted();
    throw publicError(error, input.method === 'tripo.create' || input.method === 'tripo.create.image');
  }
}
