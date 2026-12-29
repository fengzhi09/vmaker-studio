import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

export type LocalTarget = {
  url: string;
  model: string;
  apiKey?: string;
  voice?: string;
  /** 可选，用于有界缩短单次请求超时（毫秒）。 */
  timeoutMs?: number;
};

type Capability = 'chat' | 'image' | 'voice';

const LABEL: Record<Capability, string> = {
  chat: '本地文本服务',
  image: '本地生图服务',
  voice: '本地语音服务',
};

const MAX_URL_LENGTH = 2048;
const MAX_PATH_LENGTH = 1024;
const MAX_API_KEY_LENGTH = 2048;
const MAX_MODEL_LENGTH = 96;
const MAX_SYSTEM_CHARS = 200_000;
const MAX_ANSWER_CHARS = 100_000;
const MAX_IMAGE_PROMPT_CHARS = 1500;
const MAX_VOICE_TEXT_CHARS = 5000;
const MAX_VOICE_ID_CHARS = 100;
const MAX_CHAT_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_EDIT_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_EDIT_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_EDIT_IMAGES = 16;
const MAX_CHAT_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_RESPONSE_BYTES = 25_000_000;
const MAX_VOICE_RESPONSE_BYTES = 25_000_000;
const MAX_IMAGE_BYTES = 20_000_000;
const MAX_ERROR_BYTES = 4096;
const DEFAULT_VOICE = 'male-qn-qingse';
const OMNIVOICE_MODEL = 'omnivoice';
const OMNIVOICE_DEFAULT_VOICE = 'zh-m-youth-1';
const OMNIVOICE_SEED = 42;
const MAX_VOICE_DURATION_SECONDS = 600;

const CHAT_TIMEOUT_MS = 600_000;
const CHAT_TOOL_TIMEOUT_MS = 300_000;
const IMAGE_TIMEOUT_MS = 600_000;
const VOICE_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;

const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,95}$/;
const KEY_LIKE_MODEL_RE = /^(?:sk|ak|pk|key|api)[-_]/i;
const TOOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const SIZE_RE = /^([1-9]\d{0,4})x([1-9]\d{0,4})$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_OR_SPACE_RE = /[\u0000-\u0020\u007f]/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ANSWER_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

const charLen = (value: string): number => Array.from(value).length;

class ResponseTooLargeError extends Error {}

function invalidUrl(label: string): Error {
  return new Error(`${label}地址无效，仅支持不含凭据、查询串和片段的 HTTP 或 HTTPS 地址`);
}

/** 返回保留反代子路径并以 /v1 结尾的 OpenAI 兼容接口根。 */
function resolveApiBase(raw: unknown, label: string): string {
  if (typeof raw !== 'string') throw invalidUrl(label);
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_OR_SPACE_RE.test(trimmed)) throw invalidUrl(label);
  if (trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\\')) throw invalidUrl(label);
  if (!/^https?:\/\//i.test(trimmed)) throw invalidUrl(label);
  const authority = /^https?:\/\/([^/?#]*)/i.exec(trimmed)?.[1] ?? '';
  if (!authority || authority.includes('@')) throw invalidUrl(label);
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalidUrl(label);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname
    || url.username || url.password || url.search || url.hash) {
    throw invalidUrl(label);
  }
  if (url.pathname.length > MAX_PATH_LENGTH) throw invalidUrl(label);
  let path = url.pathname.replace(/\/+$/, '');
  for (const suffix of ['/chat/completions', '/images/generations', '/images/edits', '/audio/speech']) {
    if (path.endsWith(suffix)) {
      path = path.slice(0, -suffix.length);
      break;
    }
  }
  if (!path.endsWith('/v1')) path = `${path}/v1`;
  return `${url.origin}${path}`;
}

function readApiKey(raw: unknown, label: string): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new Error(`${label}密钥无效`);
  const key = raw.trim();
  if (key.length > MAX_API_KEY_LENGTH || CONTROL_RE.test(key)) throw new Error(`${label}密钥无效`);
  return key;
}

function resolveModel(target: LocalTarget, requested: unknown, label: string, apiKey: string): string {
  const configured = typeof target.model === 'string' ? target.model.trim() : '';
  const fallback = typeof requested === 'string' ? requested.trim() : '';
  const model = configured || fallback;
  if (!model) throw new Error(`${label}模型未配置`);
  if (charLen(model) > MAX_MODEL_LENGTH || !MODEL_NAME_RE.test(model)
    || KEY_LIKE_MODEL_RE.test(model) || /Bearer/i.test(model)
    || (apiKey && model.includes(apiKey))) {
    throw new Error(`${label}模型名无效，不能填写疑似密钥`);
  }
  return model;
}

function resolveTimeout(target: LocalTarget, fallbackMs: number): number {
  const custom = target.timeoutMs;
  if (custom === undefined) return fallbackMs;
  if (typeof custom !== 'number' || !Number.isFinite(custom) || custom < 1 || custom > MAX_TIMEOUT_MS) {
    throw new Error('本地服务超时设置无效');
  }
  return Math.max(1, Math.floor(custom));
}

function sanitize(text: string, secret: string): string {
  let out = secret ? text.split(secret).join('***') : text;
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b(?:sk|ak|pk)-[A-Za-z0-9._-]{4,}/gi, '***')
    .replace(/\beyJ[A-Za-z0-9._-]{10,}/g, '***')
    .replace(/[\u0000-\u001f\u007f]/g, ' ');
  return out.slice(0, 200).replace(/\s+/g, ' ').trim();
}

function errorMessage(body: string, secret: string): string {
  let raw = body;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const error = record.error;
      if (typeof error === 'string') raw = error;
      else if (error && typeof error === 'object' && typeof (error as Record<string, unknown>).message === 'string') {
        raw = String((error as Record<string, unknown>).message);
      } else if (typeof record.message === 'string') raw = record.message;
    }
  } catch {
    // 非 JSON 错误正文按原文脱敏。
  }
  return sanitize(raw, secret);
}

function envelopeError(json: unknown, label: string, secret: string, okField: string): Error | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const record = json as Record<string, unknown>;
  if (okField in record || !record.error) return null;
  const error = record.error;
  const message = typeof error === 'string'
    ? error
    : error && typeof error === 'object' && typeof (error as Record<string, unknown>).message === 'string'
      ? String((error as Record<string, unknown>).message)
      : '';
  const detail = sanitize(message, secret);
  return new Error(`${label}失败${detail ? `：${detail}` : ''}`);
}

function httpError(status: number, label: string, detail: string): Error {
  if (status === 401 || status === 403) return new Error(`${label}密钥无效或无权访问（HTTP ${status}）`);
  if (status === 429) return new Error(`${label}额度不足或触发限流（HTTP ${status}），请稍后再试`);
  if (status >= 500) return new Error(`${label}服务暂时不可用（HTTP ${status}），未自动重试`);
  return new Error(`${label}请求失败（HTTP ${status}）${detail ? `：${detail}` : ''}`);
}

function authHeaders(apiKey: string, contentType?: string, accept = 'application/json'): Record<string, string> {
  const headers: Record<string, string> = { accept };
  if (contentType) headers['content-type'] = contentType;
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

function errorText(error: unknown, depth = 0): string {
  if (!error || depth > 3) return '';
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    return `${error.message} ${errorText(cause, depth + 1)}`;
  }
  return typeof error === 'string' ? error : '';
}

function abortError(external: AbortSignal, timeoutSignal: AbortSignal, timeoutMs: number, label: string): Error | null {
  if (external.aborted) return new Error('操作已取消');
  if (timeoutSignal.aborted) {
    const amount = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} 秒` : `${Math.max(1, Math.floor(timeoutMs))} 毫秒`;
    return new Error(`${label}超时（超过 ${amount}），未自动重试`);
  }
  return null;
}

async function fetchWithTimeout(url: string, init: RequestInit, signal: AbortSignal, timeoutMs: number, label: string) {
  if (signal.aborted) throw new Error('操作已取消');
  const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)));
  const combined = AbortSignal.any([signal, timeoutSignal]);
  try {
    const res = await fetch(url, { ...init, redirect: 'error', signal: combined });
    return { res, timeoutSignal, timeoutMs };
  } catch (error) {
    const aborted = abortError(signal, timeoutSignal, timeoutMs, label);
    if (aborted) throw aborted;
    if (/redirect/i.test(errorText(error))) throw new Error(`${label}返回了重定向，已拒绝访问`);
    throw new Error(`${label}连接失败，请检查服务地址或网络（未自动重试）`);
  }
}

async function readBody(
  res: Response, signal: AbortSignal, timeoutSignal: AbortSignal, timeoutMs: number, maxBytes: number, label: string,
): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (res.headers.has('content-length') && Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new ResponseTooLargeError(`${label}响应过大，已拒绝解析`);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError(`${label}响应过大，已拒绝解析`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ResponseTooLargeError) throw error;
    const aborted = abortError(signal, timeoutSignal, timeoutMs, label);
    if (aborted) throw aborted;
    throw new Error(`读取${label}响应失败，网络可能中断（未自动重试）`);
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function readErrorDetail(
  res: Response, signal: AbortSignal, timeoutSignal: AbortSignal, timeoutMs: number, label: string, secret: string,
): Promise<string> {
  try {
    const bytes = await readBody(res, signal, timeoutSignal, timeoutMs, MAX_ERROR_BYTES, label);
    return errorMessage(bytes.toString('utf8'), secret);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return '';
    throw error;
  }
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`${label}返回了无法解析的响应`);
  }
}

function checkAnswer(raw: string, label: string, apiKey: string): string {
  const answer = raw.trim();
  if (!answer || charLen(answer) > MAX_ANSWER_CHARS || LONE_SURROGATE_RE.test(answer)
    || ANSWER_CONTROL_RE.test(answer) || (apiKey.length >= 8 && answer.includes(apiKey))) {
    throw new Error(`${label}未给出可用结果`);
  }
  return answer;
}

function validImageBytes(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  const jpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const png = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const webp = buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  return jpeg || png || webp;
}

function decodeImageB64(raw: string, label: string): Buffer {
  const b64 = raw.replace(/\s+/g, '');
  if (!b64 || !BASE64_RE.test(b64) || b64.length % 4 === 1) {
    throw new Error(`${label}返回的图片数据不是合法 base64`);
  }
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES || !validImageBytes(bytes)) {
    throw new Error(`${label}返回的内容不是有效图片`);
  }
  return bytes;
}

function parseImageResponse(text: string, label: string, secret: string): Buffer {
  const json = parseJson(text, label);
  const envelope = envelopeError(json, label, secret, 'data');
  if (envelope) throw envelope;
  const parsed = ImageResponseSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${label}返回结构不符合约定`);
  const first = parsed.data.data[0];
  if (first.error) {
    const code = first.error.code ? `（${sanitize(String(first.error.code), secret)}）` : '';
    const message = sanitize(first.error.message ?? '上游未给原因', secret);
    throw new Error(`${label}生图失败${code}：${message}`);
  }
  if (typeof first.b64_json === 'string' && first.b64_json.trim()) {
    return decodeImageB64(first.b64_json, label);
  }
  if (typeof first.url === 'string' && first.url) {
    // 本地服务返回的地址不受信任，禁止下载外链。
    throw new Error(`${label}返回了外链图片地址，已拒绝下载`);
  }
  throw new Error(`${label}响应缺少 b64_json`);
}

function validateSize(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('图片尺寸格式无效');
  const size = raw.trim();
  const match = SIZE_RE.exec(size);
  if (!match) throw new Error('图片尺寸格式无效，需为 宽x高（如 1024x1024）');
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width > 16384 || height > 16384) throw new Error('图片尺寸过大');
  return size;
}

const ChatResponseSchema = z.object({
  choices: z.array(z.object({
    finish_reason: z.string().nullish(),
    message: z.object({
      content: z.string().nullish(),
      tool_calls: z.array(z.object({
        function: z.object({
          name: z.string().nullish(),
          arguments: z.string().nullish(),
        }).passthrough().optional(),
      }).passthrough()).nullish(),
      function_call: z.object({
        name: z.string().nullish(),
        arguments: z.string().nullish(),
      }).passthrough().nullish(),
    }).passthrough(),
  }).passthrough()).length(1),
}).passthrough();

const ImageResponseSchema = z.object({
  data: z.array(z.object({
    b64_json: z.string().nullish(),
    url: z.string().nullish(),
    error: z.object({
      code: z.string().nullish(),
      message: z.string().nullish(),
    }).passthrough().nullish(),
  }).passthrough()).min(1),
}).passthrough();

type LocalChatInput = {
  model: string;
  system: string;
  data: object;
  tool?: { name: string; description: string; parameters: object };
  images?: readonly string[];
};

type LocalImageInput = {
  prompt: string;
  size: string;
  images: readonly { mime: string; bytes: Buffer }[];
};

type LocalVoiceInput = { text: string; voice: string; speed: number };

export async function localChat(
  target: LocalTarget, input: LocalChatInput, signal: AbortSignal,
): Promise<{ answer: string; usage?: unknown }> {
  const label = LABEL.chat;
  if (!target || typeof target !== 'object') throw new Error(`${label}配置无效`);
  const base = resolveApiBase(target.url, label);
  const apiKey = readApiKey(target.apiKey, label);
  if (!input || typeof input !== 'object') throw new Error('本地文本请求参数无效');
  const model = resolveModel(target, input.model, label, apiKey);

  const system = input.system;
  if (typeof system !== 'string' || charLen(system) > MAX_SYSTEM_CHARS
    || LONE_SURROGATE_RE.test(system) || system.includes('\u0000')) {
    throw new Error('系统提示词格式无效或过长');
  }
  if (!input.data || typeof input.data !== 'object' || Array.isArray(input.data)) {
    throw new Error('本地文本输入数据需为可序列化的 JSON 对象');
  }
  let dataJson: string;
  try {
    const serialized = JSON.stringify(input.data);
    if (typeof serialized !== 'string') throw new Error();
    dataJson = serialized;
  } catch {
    throw new Error('本地文本输入数据需为可序列化的 JSON 对象');
  }

  let toolPayload: { type: 'function'; function: { name: string; description: string; parameters: object } } | undefined;
  if (input.tool !== undefined) {
    const tool = input.tool;
    if (!tool || typeof tool !== 'object') throw new Error('本地工具定义无效');
    if (typeof tool.name !== 'string' || !TOOL_NAME_RE.test(tool.name)) throw new Error('本地工具名称无效');
    if (typeof tool.description !== 'string' || charLen(tool.description) > 4000 || LONE_SURROGATE_RE.test(tool.description)) {
      throw new Error('本地工具描述无效');
    }
    if (!tool.parameters || typeof tool.parameters !== 'object' || Array.isArray(tool.parameters)) {
      throw new Error('本地工具参数定义无效');
    }
    try {
      JSON.stringify(tool.parameters);
    } catch {
      throw new Error('本地工具参数定义无效');
    }
    toolPayload = {
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    };
  }

  const images = input.images ?? [];
  if (!Array.isArray(images)) throw new Error('图片数据格式无效');
  for (const image of images) {
    if (typeof image !== 'string' || !BASE64_RE.test(image)) {
      throw new Error('图片数据需为不含前缀的 JPEG base64');
    }
  }
  const userContent = images.length
    ? [
        { type: 'text', text: dataJson },
        ...images.map((image) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}` } })),
      ]
    : dataJson;
  const payload: Record<string, unknown> = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: userContent },
    ],
    ...(toolPayload && { tools: [toolPayload] }),
  };
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body, 'utf8') > MAX_CHAT_REQUEST_BYTES) {
    throw new Error('本地文本请求过大，已拒绝发送');
  }

  const timeout = resolveTimeout(target, toolPayload ? CHAT_TOOL_TIMEOUT_MS : CHAT_TIMEOUT_MS);
  const { res, timeoutSignal, timeoutMs } = await fetchWithTimeout(
    `${base}/chat/completions`,
    { method: 'POST', headers: authHeaders(apiKey, 'application/json'), body },
    signal,
    timeout,
    label,
  );
  if (!res.ok) {
    const detail = await readErrorDetail(res, signal, timeoutSignal, timeoutMs, label, apiKey);
    throw httpError(res.status, label, detail);
  }
  const rawBody = await readBody(res, signal, timeoutSignal, timeoutMs, MAX_CHAT_RESPONSE_BYTES, label);
  const json = parseJson(rawBody.toString('utf8'), label);
  const envelope = envelopeError(json, label, apiKey, 'choices');
  if (envelope) throw envelope;
  const parsed = ChatResponseSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${label}返回结构不符合约定`);
  const choice = parsed.data.choices[0];
  if (choice.finish_reason === 'length') {
    throw new Error(`${label}输出超出长度限制，未自动重试`);
  }
  const message = choice.message;
  let answer: string;
  if (toolPayload) {
    const calls = message.tool_calls ?? [];
    let args: string | undefined;
    if (calls.length > 0) {
      const call = calls[0];
      if (calls.length !== 1 || call?.function?.name !== toolPayload.function.name
        || typeof call?.function?.arguments !== 'string') {
        throw new Error(`${label}未按要求返回 ${toolPayload.function.name} 工具调用`);
      }
      args = call.function.arguments;
    } else if (message.function_call) {
      if (message.function_call.name !== toolPayload.function.name
        || typeof message.function_call.arguments !== 'string') {
        throw new Error(`${label}未按要求返回 ${toolPayload.function.name} 工具调用`);
      }
      args = message.function_call.arguments;
    } else {
      throw new Error(`${label}未按要求返回 ${toolPayload.function.name} 工具调用`);
    }
    answer = checkAnswer(args, label, apiKey);
  } else {
    if (typeof message.content !== 'string') throw new Error(`${label}返回结构不符合约定`);
    answer = checkAnswer(message.content, label, apiKey);
  }

  const rawUsage = (json as Record<string, unknown>).usage;
  if (rawUsage !== undefined && rawUsage !== null) {
    if (typeof rawUsage !== 'object' || Array.isArray(rawUsage)) {
      throw new Error(`${label}返回的 usage 格式无效`);
    }
    return { answer, usage: rawUsage };
  }
  return { answer };
}

export async function localImage(target: LocalTarget, input: LocalImageInput, signal: AbortSignal): Promise<Buffer> {
  const label = LABEL.image;
  if (!target || typeof target !== 'object') throw new Error(`${label}配置无效`);
  const base = resolveApiBase(target.url, label);
  const apiKey = readApiKey(target.apiKey, label);
  const model = resolveModel(target, undefined, label, apiKey);
  if (!input || typeof input !== 'object') throw new Error('本地生图请求参数无效');

  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!prompt || charLen(prompt) > MAX_IMAGE_PROMPT_CHARS || LONE_SURROGATE_RE.test(prompt)
    || prompt.includes('\u0000')) {
    throw new Error('画面提示词需为 1-1500 字且不含非法字符');
  }
  const size = validateSize(input.size);
  if (!Array.isArray(input.images)) throw new Error('参考图列表格式无效');
  if (input.images.length > MAX_EDIT_IMAGES) throw new Error('参考图数量过多');
  const images = input.images.map((image, index) => {
    if (!image || typeof image !== 'object') throw new Error(`第 ${index + 1} 张参考图格式无效`);
    if (typeof image.mime !== 'string' || !ALLOWED_IMAGE_MIME.has(image.mime)) {
      throw new Error(`第 ${index + 1} 张参考图类型无效，仅支持 JPEG、PNG 或 WebP`);
    }
    if (!Buffer.isBuffer(image.bytes) || image.bytes.length === 0) {
      throw new Error(`第 ${index + 1} 张参考图内容为空`);
    }
    if (image.bytes.length > MAX_EDIT_IMAGE_BYTES) {
      throw new Error(`第 ${index + 1} 张参考图过大`);
    }
    return { mime: image.mime, bytes: image.bytes };
  });

  const timeout = resolveTimeout(target, IMAGE_TIMEOUT_MS);
  let url: string;
  let headers: Record<string, string>;
  let body: BodyInit;
  if (images.length === 0) {
    url = `${base}/images/generations`;
    headers = authHeaders(apiKey, 'application/json');
    body = JSON.stringify({ model, prompt, n: 1, size, response_format: 'b64_json' });
  } else {
    url = `${base}/images/edits`;
    const boundary = `----vmaker${randomBytes(16).toString('hex')}`;
    const parts: Buffer[] = [];
    const pushField = (name: string, value: string) => {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, 'utf8'));
    };
    pushField('model', model);
    pushField('prompt', prompt);
    pushField('size', size);
    pushField('n', '1');
    pushField('response_format', 'b64_json');
    const fieldName = images.length === 1 ? 'image' : 'image[]';
    images.forEach((image, index) => {
      const ext = image.mime === 'image/png' ? 'png' : image.mime === 'image/webp' ? 'webp' : 'jpg';
      parts.push(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="image-${index}.${ext}"\r\nContent-Type: ${image.mime}\r\n\r\n`,
        'utf8',
      ));
      parts.push(image.bytes);
      parts.push(Buffer.from('\r\n', 'utf8'));
    });
    parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
    const multipart = Buffer.concat(parts);
    if (multipart.length > MAX_IMAGE_EDIT_REQUEST_BYTES) {
      throw new Error('本地图片编辑请求过大，已拒绝发送');
    }
    const bytes = new Uint8Array(multipart.length);
    bytes.set(multipart);
    body = bytes;
    headers = authHeaders(apiKey, `multipart/form-data; boundary=${boundary}`);
  }

  const { res, timeoutSignal, timeoutMs } = await fetchWithTimeout(
    url,
    { method: 'POST', headers, body },
    signal,
    timeout,
    label,
  );
  if (!res.ok) {
    const detail = await readErrorDetail(res, signal, timeoutSignal, timeoutMs, label, apiKey);
    throw httpError(res.status, label, detail);
  }
  const rawBody = await readBody(res, signal, timeoutSignal, timeoutMs, MAX_IMAGE_RESPONSE_BYTES, label);
  return parseImageResponse(rawBody.toString('utf8'), label, apiKey);
}

function validVoice(raw: unknown, message: string): string {
  if (typeof raw !== 'string') throw new Error(message);
  const voice = raw.trim();
  if (!voice || charLen(voice) > MAX_VOICE_ID_CHARS || LONE_SURROGATE_RE.test(voice) || CONTROL_RE.test(voice)) {
    throw new Error(message);
  }
  return voice;
}

function resolveVoice(target: LocalTarget, inputVoice: unknown, isOmniVoice = false): string {
  let configured = '';
  if (target.voice !== undefined && target.voice !== null) {
    configured = validVoice(target.voice, '本地默认音色无效');
  }
  if (typeof inputVoice !== 'string') throw new Error('音色 id 需为 1-100 字');
  const requested = inputVoice.trim();
  if (requested && (charLen(requested) > MAX_VOICE_ID_CHARS || LONE_SURROGATE_RE.test(requested) || CONTROL_RE.test(requested))) {
    throw new Error('音色 id 需为 1-100 字');
  }
  let chosen = !requested || requested === DEFAULT_VOICE
    ? (configured || requested || DEFAULT_VOICE)
    : requested;
  if (isOmniVoice && chosen === DEFAULT_VOICE) {
    chosen = configured && configured !== DEFAULT_VOICE ? configured : OMNIVOICE_DEFAULT_VOICE;
  }
  return validVoice(chosen, '音色 id 需为 1-100 字');
}

function isMp3(bytes: Buffer): boolean {
  return bytes.length >= 3 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0));
}

function validWav(bytes: Buffer): boolean {
  return bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WAVE';
}

/** 解析 RIFF PCM 头得到时长；结构不完整或数据截断时返回 null。 */
function wavDurationSeconds(bytes: Buffer): number | null {
  if (!validWav(bytes)) return null;
  let offset = 12;
  let byteRate = 0;
  let dataSize = -1;
  while (offset + 8 <= bytes.length) {
    const id = bytes.subarray(offset, offset + 4).toString('ascii');
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.length) return null;
      const channels = bytes.readUInt16LE(body + 2);
      const sampleRate = bytes.readUInt32LE(body + 4);
      const rate = bytes.readUInt32LE(body + 8);
      const blockAlign = bytes.readUInt16LE(body + 12);
      const bits = bytes.readUInt16LE(body + 14);
      if (!channels || !sampleRate || !rate || !blockAlign || !bits
        || Math.floor(bits / 8) * channels !== blockAlign) return null;
      byteRate = rate;
    } else if (id === 'data') {
      const avail = bytes.length - body;
      if (size === 0xffffffff) {
        if (avail <= 0) return null;
        dataSize = avail;
        break;
      }
      if (size === 0 || size > avail) return null;
      dataSize = size;
      break;
    }
    const next = body + size + (size % 2);
    if (size > bytes.length - body || next <= offset) return null;
    offset = next;
  }
  if (!byteRate || dataSize <= 0) return null;
  return dataSize / byteRate;
}

/** OmniVoice 原生只接受 Chinese 或 English；预置音色按前缀判定，自定义音色按文本推断。 */
function omniVoiceLanguage(voice: string, text: string): 'Chinese' | 'English' {
  const lower = voice.toLowerCase();
  if (lower.startsWith('zh-')) return 'Chinese';
  if (lower.startsWith('en-')) return 'English';
  return /[\u3400-\u9fff]/u.test(text) ? 'Chinese' : 'English';
}

/** 通过 ffmpeg 将 WAV 转成 MP3；原生接口不支持 speed，因此在这里用 atempo 实现。 */
function convertWavToMp3(
  wav: Buffer, speed: number, signal: AbortSignal, timeout: number, label: string,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('操作已取消'));
      return;
    }
    const args = [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      '-f', 'wav', '-i', 'pipe:0', '-vn',
      '-t', String(MAX_VOICE_DURATION_SECONDS),
     ];
    if (speed !== 1) args.push('-filter:a', `atempo=${speed}`);
    args.push('-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3', 'pipe:1');

    let settled = false;
    let stdoutBytes = 0;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stderrBytes = 0;
    const child = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill('SIGKILL'); } catch { /* 已结束 */ }
      reject(error);
    };
    const amount = timeout >= 1000 ? `${Math.round(timeout / 1000)} 秒` : `${Math.max(1, Math.floor(timeout))} 毫秒`;
    const onAbort = () => fail(new Error('操作已取消'));
    const timer = setTimeout(() => {
      fail(new Error(`${label}音频转码超时（超过 ${amount}），未自动重试`));
    }, Math.max(1, Math.floor(timeout)));
    signal.addEventListener('abort', onAbort, { once: true });

    child.on('error', () => fail(new Error(`${label}音频转码失败：未找到可用的 ffmpeg`)));
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_VOICE_RESPONSE_BYTES) {
        fail(new Error(`${label}输出音频过大，已拒绝`));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_ERROR_BYTES) return;
      stderrBytes += chunk.length;
      stderr.push(chunk);
    });
    child.stdin.on('error', () => undefined);
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        const detail = sanitize(Buffer.concat(stderr).subarray(0, MAX_ERROR_BYTES).toString('utf8'), '');
        reject(new Error(`${label}音频转码失败${detail ? `：${detail}` : ''}`));
        return;
      }
      const out = Buffer.concat(stdout, stdoutBytes);
      if (!isMp3(out)) {
        reject(new Error(`${label}转码结果不是有效 MP3`));
        return;
      }
      resolve(out);
    });
    child.stdin.end(wav);
  });
}

async function omniVoiceSpeech(
  base: string, apiKey: string, model: string,
  text: string, voice: string, speed: number, timeout: number, signal: AbortSignal, label: string,
): Promise<Buffer> {
  const language = omniVoiceLanguage(voice, text);
  const body = JSON.stringify({
    model, input: text, voice, language, seed: OMNIVOICE_SEED, response_format: 'wav',
  });
  const { res, timeoutSignal, timeoutMs } = await fetchWithTimeout(
    `${base}/audio/speech`,
    { method: 'POST', headers: authHeaders(apiKey, 'application/json', '*/*'), body },
    signal,
    timeout,
    label,
  );
  if (!res.ok) {
    const detail = await readErrorDetail(res, signal, timeoutSignal, timeoutMs, label, apiKey);
    throw httpError(res.status, label, detail);
  }
  const bytes = await readBody(res, signal, timeoutSignal, timeoutMs, MAX_VOICE_RESPONSE_BYTES, label);
  if (!validWav(bytes)) {
    const contentType = res.headers.get('content-type') ?? '';
    const textBody = bytes.subarray(0, MAX_ERROR_BYTES).toString('utf8');
    if (/application\/json/i.test(contentType) || textBody.trimStart().startsWith('{')) {
      const detail = errorMessage(textBody, apiKey);
      throw new Error(`${label}失败${detail ? `：${detail}` : ''}`);
    }
    throw new Error(`${label}返回的内容不是有效 WAV`);
  }
  const duration = wavDurationSeconds(bytes);
  if (duration === null) throw new Error(`${label}返回的内容不是有效 WAV`);
  if (duration > MAX_VOICE_DURATION_SECONDS) {
    throw new Error(`${label}返回的音频超过 ${MAX_VOICE_DURATION_SECONDS} 秒上限，已拒绝`);
  }
  return convertWavToMp3(bytes, speed, signal, timeout, label);
}

export async function localVoice(target: LocalTarget, input: LocalVoiceInput, signal: AbortSignal): Promise<Buffer> {
  const label = LABEL.voice;
  if (!target || typeof target !== 'object') throw new Error(`${label}配置无效`);
  const base = resolveApiBase(target.url, label);
  const apiKey = readApiKey(target.apiKey, label);
  const model = resolveModel(target, undefined, label, apiKey);
  if (!input || typeof input !== 'object') throw new Error('本地语音请求参数无效');

  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text || charLen(text) > MAX_VOICE_TEXT_CHARS || LONE_SURROGATE_RE.test(text) || text.includes('\u0000')) {
    throw new Error('配音文本需为 1-5000 字且不含非法字符');
  }
  if (typeof input.speed !== 'number' || !Number.isFinite(input.speed) || input.speed < 0.5 || input.speed > 2) {
    throw new Error('语速需在 0.5 到 2 之间');
  }
  const isOmni = model.toLowerCase() === OMNIVOICE_MODEL;
  const timeout = resolveTimeout(target, VOICE_TIMEOUT_MS);
  if (isOmni) {
    const voice = resolveVoice(target, input.voice, true);
    return omniVoiceSpeech(base, apiKey, model, text, voice, input.speed, timeout, signal, label);
  }
  const voice = resolveVoice(target, input.voice);
  const body = JSON.stringify({ model, input: text, voice, speed: input.speed, response_format: 'mp3' });
  const { res, timeoutSignal, timeoutMs } = await fetchWithTimeout(
    `${base}/audio/speech`,
    { method: 'POST', headers: authHeaders(apiKey, 'application/json', '*/*'), body },
    signal,
    timeout,
    label,
  );
  if (!res.ok) {
    const detail = await readErrorDetail(res, signal, timeoutSignal, timeoutMs, label, apiKey);
    throw httpError(res.status, label, detail);
  }
  const bytes = await readBody(res, signal, timeoutSignal, timeoutMs, MAX_VOICE_RESPONSE_BYTES, label);
  if (!isMp3(bytes)) {
    const contentType = res.headers.get('content-type') ?? '';
    const textBody = bytes.subarray(0, MAX_ERROR_BYTES).toString('utf8');
    if (/application\/json/i.test(contentType) || textBody.trimStart().startsWith('{')) {
      const detail = errorMessage(textBody, apiKey);
      throw new Error(`${label}失败${detail ? `：${detail}` : ''}`);
    }
    throw new Error(`${label}返回的内容不是有效 MP3`);
  }
  return bytes;
}
