import type { UrlMusicProvider } from '@vmaker/shared';

const ACE_STEP_LABEL = 'ACE-Step 音乐';
const MINIMAX_LABEL = 'MiniMax 兼容音乐';
const AUDIO_LABEL = 'ACE-Step 音频下载';
const MINIMAX_DEFAULT_MODEL = 'music-2.6';
const MAX_URL_LENGTH = 2048;
const MAX_AUDIO_URL_LENGTH = 8192;
const MAX_TASK_ID_LENGTH = 256;
const MAX_JSON_BYTES = 25_000_000;
const MAX_AUDIO_BYTES = 25_000_000;
const MAX_ERROR_BYTES = 4096;
const ACE_STEP_TIMEOUT_MS = 600_000;
const ACE_STEP_REQUEST_TIMEOUT_MS = 120_000;
const ACE_STEP_POLL_INTERVAL_MS = 1000;
const MINIMAX_REQUEST_TIMEOUT_MS = 600_000;
const AUDIO_TAIL = '/v1/audio';
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const KEY_LIKE_MODEL_RE = /^(sk|ak|pk)-/i;
const INVALID_TEXT_RE = /[\0\p{Cs}]/u;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

class ResponseTooLargeError extends Error {}

function invalidUrlError(): Error {
  return new Error('音乐服务地址无效，仅支持不含凭据、查询串和片段的 HTTP 或 HTTPS 地址');
}

/** 返回保留反向代理子路径的服务根地址，便于后续稳定拼接固定接口路径。 */
export function normalizeMusicUrl(provider: UrlMusicProvider, raw: string): string {
  if (provider !== 'ace-step' && provider !== 'minimax-compatible') throw new Error('自定义音乐渠道无效');
  if (typeof raw !== 'string') throw invalidUrlError();
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) throw invalidUrlError();
  if (trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\\')) throw invalidUrlError();
  if (!/^https?:\/\//i.test(trimmed)) throw invalidUrlError();
  const authority = /^https?:\/\/([^/?#]*)/i.exec(trimmed)?.[1] ?? '';
  if (!authority || authority.includes('@')) throw invalidUrlError();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalidUrlError();
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname
    || url.username || url.password || url.search || url.hash) {
    throw invalidUrlError();
  }

  let path = url.pathname.replace(/\/+$/, '');
  if (provider === 'ace-step') {
    if (path.endsWith('/release_task')) path = path.slice(0, -'/release_task'.length);
  } else {
    if (path.endsWith('/v1/music_generation')) path = path.slice(0, -'/v1/music_generation'.length);
    if (path === '/v1') path = '';
    else if (path.endsWith('/v1')) path = path.slice(0, -'/v1'.length);
  }
  if (!path || path === '/') return url.origin;
  return `${url.origin}${path}`;
}

function charLength(value: string): number {
  return Array.from(value).length;
}

const HAN_RE = /\p{Script=Han}/u;
const MIN_DURATION_SECONDS = 1;
const MAX_DURATION_SECONDS = 600;

function validateDuration(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_DURATION_SECONDS || raw > MAX_DURATION_SECONDS) {
    throw new Error(`音乐时长需为 ${MIN_DURATION_SECONDS} 至 ${MAX_DURATION_SECONDS} 秒的整数`);
  }
  return raw;
}

function validateInput(input: { prompt: string; lyrics?: string; durationSeconds?: number }) {
  if (!input || typeof input !== 'object' || typeof input.prompt !== 'string') {
    throw new Error('音乐描述需为 1 至 1900 字');
  }
  const prompt = input.prompt.trim();
  if (charLength(prompt) < 1 || charLength(prompt) > 1900) throw new Error('音乐描述需为 1 至 1900 字');
  if (INVALID_TEXT_RE.test(prompt)) throw new Error('音乐描述包含无效字符');
  const durationSeconds = validateDuration(input.durationSeconds);
  if (input.lyrics === undefined) {
    return durationSeconds === undefined ? { prompt } : { prompt, durationSeconds };
  }
  if (typeof input.lyrics !== 'string') throw new Error('歌词需为 1 至 3500 字');
  const lyrics = input.lyrics.trim();
  if (charLength(lyrics) < 1 || charLength(lyrics) > 3500) throw new Error('歌词需为 1 至 3500 字');
  if (INVALID_TEXT_RE.test(lyrics)) throw new Error('歌词包含无效字符');
  return durationSeconds === undefined ? { prompt, lyrics } : { prompt, lyrics, durationSeconds };
}

function resolveModel(provider: UrlMusicProvider, raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('模型名无效');
  let model = raw.trim();
  if (!model) {
    if (provider === 'minimax-compatible') model = MINIMAX_DEFAULT_MODEL;
    else return '';
  }
  if (!MODEL_NAME_RE.test(model)) throw new Error('模型名需为 1 至 96 位字母、数字或 _.:-');
  if (KEY_LIKE_MODEL_RE.test(model)) throw new Error('模型名不能填写疑似密钥');
  return model;
}

function readApiKey(raw: unknown): string {
  if (raw === undefined) return '';
  if (typeof raw !== 'string') throw new Error('音乐服务密钥无效');
  const apiKey = raw.trim();
  if (apiKey.length > 2048) throw new Error('音乐服务密钥过长');
  if (CONTROL_CHAR_RE.test(apiKey)) throw new Error('音乐服务密钥无效');
  return apiKey;
}

function jsonHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

function audioHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { accept: '*/*' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

function sanitize(text: string, secret: string): string {
  let out = secret ? text.split(secret).join('***') : text;
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\b(?:sk|ak|pk)-[A-Za-z0-9._-]{4,}/gi, '***')
    .replace(/\beyJ[A-Za-z0-9._-]{10,}/g, '***');
  return out.slice(0, 200).replace(/\s+/g, ' ').trim();
}

function timeoutError(label: string, timeoutMs: number): Error {
  return new Error(`${label}超时（超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒），未自动重试`);
}

function abortError(signal: AbortSignal, timeoutSignal: AbortSignal, timeoutMs: number, label: string): Error | null {
  if (signal.aborted) return new Error('操作已取消');
  if (timeoutSignal.aborted) return timeoutError(label, timeoutMs);
  return null;
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return '';
  const cause = (error as Error & { cause?: unknown }).cause;
  return `${error.message} ${cause instanceof Error ? cause.message : ''}`;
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
    if (errorText(error).toLowerCase().includes('redirect')) {
      throw new Error(`${label}返回了重定向，已拒绝访问`);
    }
    throw new Error(`${label}连接失败，请检查服务地址或网络（未自动重试）`);
  }
}

async function readBody(
  res: Response, signal: AbortSignal, timeoutSignal: AbortSignal, timeoutMs: number, maxBytes: number, label: string,
): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (res.headers.has('content-length') && Number.isFinite(declared) && declared > maxBytes) {
    if (res.body) await res.body.cancel().catch(() => undefined);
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
        // 停止读取以释放连接；上限错误继续抛给调用方。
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

async function readText(
  res: Response, signal: AbortSignal, timeoutSignal: AbortSignal, timeoutMs: number, maxBytes: number, label: string,
): Promise<string> {
  return (await readBody(res, signal, timeoutSignal, timeoutMs, maxBytes, label)).toString('utf8');
}

async function readErrorDetail(
  res: Response, signal: AbortSignal, timeoutSignal: AbortSignal, timeoutMs: number, label: string,
): Promise<string> {
  try {
    return await readText(res, signal, timeoutSignal, timeoutMs, MAX_ERROR_BYTES, label);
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

function httpError(status: number, label: string, body: string, secret: string): Error {
  if (status === 401 || status === 403) return new Error(`${label}凭据无效或无权访问（HTTP ${status}）`);
  if (status === 429) return new Error(`${label}额度不足或触发限流（HTTP ${status}），请稍后再试`);
  if (status === 410) return new Error(`${label}当前不可用（HTTP 410），未自动重试`);
  if (status >= 500) return new Error(`${label}服务暂时不可用（HTTP ${status}），未自动重试`);
  const detail = sanitize(body, secret);
  return new Error(`${label}请求失败（HTTP ${status}）${detail ? `：${detail}` : ''}`);
}

function downloadHttpError(status: number, body: string, secret: string): Error {
  if (status === 401 || status === 403) return new Error(`${AUDIO_LABEL}凭据无效或无权访问（HTTP ${status}）`);
  if (status === 404 || status === 410) return new Error(`${AUDIO_LABEL}文件不存在或已过期（HTTP ${status}）`);
  if (status === 429) return new Error(`${AUDIO_LABEL}请求过于频繁（HTTP ${status}），请稍后再试`);
  if (status >= 500) return new Error(`${AUDIO_LABEL}服务暂时不可用（HTTP ${status}），未自动重试`);
  const detail = sanitize(body, secret);
  return new Error(`${AUDIO_LABEL}失败（HTTP ${status}）${detail ? `：${detail}` : ''}`);
}

async function postJson(
  url: string, payload: unknown, apiKey: string, signal: AbortSignal, timeoutMs: number, label: string,
): Promise<unknown> {
  const { res, timeoutSignal, timeoutMs: usedTimeout } = await fetchWithTimeout(url, {
    method: 'POST',
    headers: jsonHeaders(apiKey),
    body: JSON.stringify(payload),
  }, signal, timeoutMs, label);
  if (!res.ok) {
    const detail = await readErrorDetail(res, signal, timeoutSignal, usedTimeout, label);
    throw httpError(res.status, label, detail, apiKey);
  }
  const text = await readText(res, signal, timeoutSignal, usedTimeout, MAX_JSON_BYTES, label);
  return parseJson(text, label);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstMessage(json: Record<string, unknown>): string {
  for (const key of ['error', 'message', 'msg']) {
    const value = json[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (isRecord(value)) {
      const nested = value.message ?? value.msg ?? value.error;
      if (typeof nested === 'string' && nested.trim()) return nested.trim();
    }
  }
  return '';
}

function aceStepEnvelopeError(json: unknown, secret: string): Error | null {
  if (!isRecord(json)) return null;
  const code = json.code;
  if (typeof code === 'number' && code !== 0 && code !== 200) {
    const detail = sanitize(firstMessage(json), secret);
    return new Error(`ACE-Step 请求失败（错误码 ${code}）${detail ? `：${detail}` : ''}`);
  }
  if (json.error !== undefined && json.error !== null && json.error !== false && json.error !== '' && json.error !== 0) {
    const detail = sanitize(firstMessage(json), secret);
    return new Error(`ACE-Step 请求失败${detail ? `：${detail}` : ''}`);
  }
  return null;
}

function remainingAceTimeout(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('ACE-Step 音乐生成超时，未自动重试');
  return Math.min(ACE_STEP_REQUEST_TIMEOUT_MS, remaining);
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('操作已取消'));
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('操作已取消'));
    };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function submitAceStep(
  root: string, payload: Record<string, unknown>, apiKey: string, signal: AbortSignal, timeoutMs: number,
): Promise<string> {
  const json = await postJson(`${root}/release_task`, payload, apiKey, signal, timeoutMs, ACE_STEP_LABEL);
  const envelopeError = aceStepEnvelopeError(json, apiKey);
  if (envelopeError) throw envelopeError;
  if (!isRecord(json) || !isRecord(json.data) || typeof json.data.task_id !== 'string') {
    throw new Error('ACE-Step 未返回任务编号');
  }
  const taskId = json.data.task_id.trim();
  if (!taskId || taskId.length > MAX_TASK_ID_LENGTH || CONTROL_CHAR_RE.test(taskId)) {
    throw new Error('ACE-Step 未返回有效任务编号');
  }
  return taskId;
}

function pickAceTask(json: unknown, taskId: string): Record<string, unknown> {
  if (!isRecord(json) || !Array.isArray(json.data)) throw new Error('ACE-Step 查询结果与任务不匹配');
  const matches = json.data.filter((entry): entry is Record<string, unknown> => isRecord(entry) && entry.task_id === taskId);
  if (matches.length !== 1) throw new Error('ACE-Step 查询结果与任务不匹配');
  return matches[0];
}

function aceTaskFailure(item: Record<string, unknown>, secret: string): Error {
  const detail = sanitize(firstMessage(item), secret);
  const hint = detail || '请先检查 ACE-Step 服务日志和模型是否加载成功，再重试';
  return new Error(`ACE-Step 音乐生成失败，未自动重试：${hint}`);
}

function parseAceResultFile(raw: unknown): string {
  if (raw === undefined || raw === null) throw new Error('ACE-Step 未返回完整音乐结果');
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) throw new Error('ACE-Step 未返回完整音乐结果');
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('ACE-Step 未返回完整音乐结果');
    }
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) throw new Error('ACE-Step 未返回完整音乐结果');
  const entry = parsed[0];
  if (!isRecord(entry) || entry.status !== 1 || typeof entry.file !== 'string' || !entry.file.trim()) {
    throw new Error('ACE-Step 未返回完整音乐结果');
  }
  return entry.file.trim();
}

function invalidAudioUrlError(): Error {
  return new Error('ACE-Step 返回的音频地址无效或不在原服务范围内');
}

function resolveAceAudioUrl(root: string, rawFile: string): string {
  if (rawFile.length > MAX_AUDIO_URL_LENGTH || CONTROL_CHAR_RE.test(rawFile) || rawFile.includes('#')) {
    throw invalidAudioUrlError();
  }
  const authority = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/([^/?#]*)/.exec(rawFile)?.[1];
  if (authority?.includes('@')) throw invalidAudioUrlError();
  const base = new URL(root);
  const basePath = base.pathname.replace(/\/+$/, '');
  let candidate: URL;
  try {
    candidate = new URL(rawFile, `${root}/`);
  } catch {
    throw invalidAudioUrlError();
  }
  if ((candidate.protocol !== 'http:' && candidate.protocol !== 'https:')
    || candidate.origin !== base.origin || candidate.username || candidate.password || candidate.hash) {
    throw invalidAudioUrlError();
  }
  const prefixed = `${basePath}${AUDIO_TAIL}`;
  let pathname = candidate.pathname;
  if (pathname !== prefixed) {
    if (pathname === AUDIO_TAIL) pathname = prefixed;
    else throw invalidAudioUrlError();
  }
  const entries = Array.from(candidate.searchParams.entries());
  const only = entries[0];
  if (entries.length !== 1 || !only || only[0] !== 'path' || only[1].trim() === '') {
    throw invalidAudioUrlError();
  }
  return `${candidate.origin}${pathname}${candidate.search}`;
}

async function downloadAceAudio(
  root: string, rawFile: string, apiKey: string, signal: AbortSignal, timeoutMs: number,
): Promise<Buffer> {
  const url = resolveAceAudioUrl(root, rawFile);
  const { res, timeoutSignal, timeoutMs: usedTimeout } = await fetchWithTimeout(url, {
    method: 'GET',
    headers: audioHeaders(apiKey),
  }, signal, timeoutMs, AUDIO_LABEL);
  if (!res.ok) {
    const detail = await readErrorDetail(res, signal, timeoutSignal, usedTimeout, AUDIO_LABEL);
    throw downloadHttpError(res.status, detail, apiKey);
  }
  const bytes = await readBody(res, signal, timeoutSignal, usedTimeout, MAX_AUDIO_BYTES, AUDIO_LABEL);
  if (bytes.length === 0) throw new Error('ACE-Step 未返回音频数据');
  return bytes;
}

async function runAceStep(
  root: string, model: string, apiKey: string,
  input: { prompt: string; lyrics?: string; durationSeconds?: number },
  signal: AbortSignal, onStart: () => void,
): Promise<Buffer> {
  const deadline = Date.now() + ACE_STEP_TIMEOUT_MS;
  const payload: Record<string, unknown> = {
    prompt: input.prompt,
    lyrics: input.lyrics ?? '[Instrumental]',
    audio_format: 'mp3',
    batch_size: 1,
    ...(input.durationSeconds !== undefined ? { audio_duration: input.durationSeconds } : {}),
    ...(input.lyrics !== undefined && HAN_RE.test(input.lyrics) ? { vocal_language: 'zh' } : {}),
    ...(model ? { model } : {}),
    thinking: false,
  };
  const firstTimeout = remainingAceTimeout(deadline);
  onStart();
  const taskId = await submitAceStep(root, payload, apiKey, signal, firstTimeout);
  for (;;) {
    const pollTimeout = remainingAceTimeout(deadline);
    const json = await postJson(`${root}/query_result`, { task_id_list: [taskId] }, apiKey, signal, pollTimeout, ACE_STEP_LABEL);
    const envelopeError = aceStepEnvelopeError(json, apiKey);
    if (envelopeError) throw envelopeError;
    const item = pickAceTask(json, taskId);
    const status = item.status;
    if (status === 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('ACE-Step 音乐生成超时，未自动重试');
      await pause(Math.min(ACE_STEP_POLL_INTERVAL_MS, remaining), signal);
      if (Date.now() >= deadline) throw new Error('ACE-Step 音乐生成超时，未自动重试');
      continue;
    }
    if (status === 1) {
      const file = parseAceResultFile(item.result);
      return await downloadAceAudio(root, file, apiKey, signal, remainingAceTimeout(deadline));
    }
    if (status === 2) throw aceTaskFailure(item, apiKey);
    throw new Error('ACE-Step 返回了未知任务状态');
  }
}

function miniMaxBusinessError(code: number, rawMessage: unknown, secret: string): Error {
  if (code === 1004) return new Error('MiniMax 兼容音乐凭据无效（错误码 1004）');
  if (code === 1008) return new Error('MiniMax 兼容音乐额度或余额不足（错误码 1008）');
  if (code === 1002 || code === 1013 || code === 1039 || code === 2049) {
    return new Error(`MiniMax 兼容音乐额度不足或触发限流（错误码 ${code}）`);
  }
  const detail = sanitize(typeof rawMessage === 'string' ? rawMessage : '', secret);
  return new Error(`MiniMax 兼容音乐失败（错误码 ${code}）${detail ? `：${detail}` : ''}`);
}

function parseMiniMaxMusic(json: unknown, model: string, secret: string): Buffer {
  if (!isRecord(json)) throw new Error('MiniMax 兼容音乐返回结构不符合约定');
  const baseResp = json.base_resp;
  if (!isRecord(baseResp) || typeof baseResp.status_code !== 'number' || !Number.isInteger(baseResp.status_code)) {
    throw new Error('MiniMax 兼容音乐返回结构不符合约定');
  }
  if (baseResp.status_code !== 0) throw miniMaxBusinessError(baseResp.status_code, baseResp.status_msg, secret);
  const data = json.data;
  if (!isRecord(data) || data.status !== 2) throw new Error('MiniMax 兼容音乐未返回完整音乐');
  const audio = data.audio;
  if (typeof audio !== 'string' || audio.length === 0 || audio.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(audio)) {
    throw new Error('MiniMax 兼容音乐未返回完整音乐');
  }
  if (json.model !== undefined && json.model !== null) {
    if (typeof json.model !== 'string') throw new Error('MiniMax 兼容音乐返回结构不符合约定');
    const returned = json.model.trim();
    if (returned && returned.toLowerCase() !== model.toLowerCase()) {
      throw new Error('MiniMax 兼容音乐实际返回的模型与请求不符');
    }
  }
  const bytes = Buffer.from(audio, 'hex');
  if (bytes.length === 0) throw new Error('MiniMax 兼容音乐未返回完整音乐');
  if (bytes.length > MAX_AUDIO_BYTES) throw new Error('MiniMax 兼容音乐返回的音频过大，已拒绝解析');
  return bytes;
}

async function runMiniMax(
  root: string, model: string, apiKey: string, input: { prompt: string; lyrics?: string },
  signal: AbortSignal, onStart: () => void,
): Promise<Buffer> {
  const payload = {
    model,
    prompt: input.prompt,
    is_instrumental: input.lyrics === undefined,
    stream: false,
    output_format: 'hex',
    audio_setting: { sample_rate: 44100, bitrate: 128000, format: 'mp3' },
    ...(input.lyrics !== undefined ? { lyrics: input.lyrics } : {}),
  };
  onStart();
  const json = await postJson(
    `${root}/v1/music_generation`, payload, apiKey, signal, MINIMAX_REQUEST_TIMEOUT_MS, MINIMAX_LABEL,
  );
  return parseMiniMaxMusic(json, model, apiKey);
}

/** 通过自定义音乐服务生成音频字节；媒体格式校验、转码和落盘由调用方负责。 */
export async function generateHttpMusic(
  target: { provider: UrlMusicProvider; url: string; model: string; apiKey?: string },
  input: { prompt: string; lyrics?: string; durationSeconds?: number },
  signal: AbortSignal,
  onStart: () => void,
): Promise<Buffer> {
  if (!target || typeof target !== 'object') throw new Error('音乐服务参数无效');
  if (target.provider !== 'ace-step' && target.provider !== 'minimax-compatible') throw new Error('自定义音乐渠道无效');
  const root = normalizeMusicUrl(target.provider, target.url);
  const model = resolveModel(target.provider, target.model);
  const apiKey = readApiKey(target.apiKey);
  const cleanInput = validateInput(input);
  if (target.provider !== 'ace-step' && cleanInput.durationSeconds !== undefined) {
    throw new Error('仅 ACE-Step 支持指定音乐时长');
  }
  if (!signal || typeof signal.aborted !== 'boolean') throw new Error('操作已取消');
  if (signal.aborted) throw new Error('操作已取消');
  if (target.provider === 'ace-step') return runAceStep(root, model, apiKey, cleanInput, signal, onStart);
  return runMiniMax(root, model, apiKey, { prompt: cleanInput.prompt, ...(cleanInput.lyrics !== undefined ? { lyrics: cleanInput.lyrics } : {}) }, signal, onStart);
}
