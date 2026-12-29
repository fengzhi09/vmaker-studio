// 复制到单次任务目录，在 MCODE 宿主内运行。只通过私有文件交接结果。
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const maxBytes = 64 * 1024 * 1024;
const privateFile = { flag: 'wx', mode: 0o600 };
const execute = promisify(execFile);
const cancel = new AbortController();
const toolNames = { speech: 'connector__matrix__synthesize_speech', image: 'connector__matrix__generate_image' };
const allowedMimes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const refName = /^ref-\d{1,2}\.(jpg|png|webp|heic|heif)$/;

function receipt(stage, node_id, reason) {
  writeFileSync('.receipt', JSON.stringify({ stage, node_id, reason }), privateFile);
  renameSync('.receipt', 'receipt.json');
}

async function tool(args, timeout) {
  const { stdout } = await execute('mcode-tools', args, {
    encoding: 'utf8', signal: cancel.signal, timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

function* results(value, depth = 0) {
  if (!value || depth > 6) return;
  if (typeof value === 'string') {
    if (value.startsWith('https://')) yield { download_url: value };
    else if (/^\s*[\[{"]/.test(value)) {
      const parsed = JSON.parse(value, (key, item, context) =>
        key === 'node_id' && typeof item === 'number' ? context.source : item);
      yield* results(parsed, depth + 1);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) yield* results(item, depth + 1);
    return;
  }
  yield value;
  for (const key of ['data', 'result', 'result_json', 'content', 'text', 'output', 'structuredContent']) {
    yield* results(value[key], depth + 1);
  }
}

function* jsonValues(value, depth = 0) {
  if (value === null || value === undefined || depth > 6) return;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.startsWith('https://')) yield text;
    else if (/^\s*[\[{"]/.test(text)) {
      try { yield* jsonValues(JSON.parse(text), depth + 1); } catch {}
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) yield* jsonValues(item, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  yield value;
  for (const key of ['data', 'result', 'result_json', 'content', 'text', 'output', 'structuredContent']) {
    yield* jsonValues(value[key], depth + 1);
  }
}

function tempUrl(output) {
  for (const value of jsonValues(output)) {
    const raw = typeof value === 'string' ? value : value?.temp_url ?? value?.url;
    if (typeof raw !== 'string') continue;
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:' && !url.username && !url.password) return raw;
    } catch {}
  }
  return undefined;
}

function failure(text, fallback) {
  if (/timeout|timed.?out|超时/i.test(text)) return 'timeout';
  if (/quota|credit|balance|rate.limit|429|额度|配额|余额|次数上限|限流/i.test(text)) return 'quota';
  if (/unauth|forbidden|permission|access.denied|401|403|授权|权限|登录/i.test(text)) return 'auth';
  return fallback;
}

function nodeId(output) {
  for (const result of results(output)) {
    if (!result || typeof result !== 'object') continue;
    if (Array.isArray(result.success_items) && result.success_items.length === 1) {
      const id = result.success_items[0]?.node_id;
      if (typeof id === 'string' && /^[a-zA-Z0-9_][\w.:-]{0,511}$/.test(id)) return id;
    }
    if (typeof result.node_id === 'string' && /^[a-zA-Z0-9_][\w.:-]{0,511}$/.test(result.node_id)) return result.node_id;
  }
  return undefined;
}

async function generate(toolName, timeout) {
  let output = '';
  try {
    output = await tool(['connector', 'call', toolName, '--args-file', 'args.json'], timeout);
  } catch (error) {
    const text = [error.code, error.stderr, error.stdout, output].join(' ');
    receipt('submit', undefined, error.killed ? 'timeout' : failure(text, 'connector'));
    throw error;
  }
  const id = nodeId(output);
  if (id) return id;
  receipt('submit', undefined, failure(output, 'no_items'));
  throw new Error('MCODE 未返回唯一的媒体节点');
}

async function asset(nodeId) {
  const output = await tool(['get-asset-url', nodeId], 120_000);
  for (const result of results(output)) {
    if (!result || typeof result !== 'object') continue;
    if (result.node_id !== undefined && result.node_id !== nodeId) break;
    const value = result.download_url ?? result.url;
    if (typeof value !== 'string') continue;
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return { url, sha256: result.sha256 };
  }
  throw new Error('MCODE 未返回有效的媒体下载地址');
}

async function download({ url, sha256 }, destination) {
  const response = await fetch(url, {
    redirect: 'error', signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(120_000)]),
    headers: { 'accept-encoding': 'identity' },
  });
  const length = response.headers.get('content-length');
  if (response.status !== 200 || !response.body || Number(length) > maxBytes) {
    await response.body?.cancel();
    throw new Error('媒体下载失败');
  }
  let size = 0;
  const hash = createHash('sha256');
  await pipeline(response.body, async function* (source) {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('媒体文件过大');
      hash.update(chunk);
      yield chunk;
    }
  }, createWriteStream('asset.part', { flags: 'wx', mode: 0o600 }));
  if (!size || (length !== null && size !== Number(length)) || (sha256 && sha256 !== hash.digest('hex'))) {
    throw new Error('媒体文件不完整');
  }
  renameSync('asset.part', destination);
}

async function prepare(kind, request) {
  if (kind === 'speech') return { args: request.args, toolName: toolNames.speech, timeout: 300_000, destination: 'asset.mp3' };
  const base = request.args?.requests?.[0];
  if (!base) throw new Error('图像请求无效');
  const references = Array.isArray(request.references) ? request.references : [];
  const uploaded = [];
  for (const ref of references) {
    if (!ref || typeof ref.file !== 'string' || !refName.test(ref.file) || !allowedMimes.has(ref.mime)) {
      throw new Error('参考图无效');
    }
    const output = await tool(['upload-temp-url', ref.file, '--mime-type', ref.mime], 120_000);
    const url = tempUrl(output);
    if (!url) throw new Error('参考图上传失败');
    uploaded.push({ url, mime_type: ref.mime });
  }
  const args = { requests: [uploaded.length ? { ...base, reference_images: uploaded } : base] };
  return { args, toolName: toolNames.image, timeout: 480_000, destination: 'asset.img' };
}

// 宿主可能为终端另建进程组。若服务端撤销请求，即使此进程仍在，也要中断工具与下载。
const monitor = setInterval(() => {
  if (!existsSync('request.json')) cancel.abort();
}, 100);
try {
  // 即使宿主重复运行脚本，也不能重复提交计费请求。
  writeFileSync('submit.lock', '', privateFile);
  receipt('submit');
  const request = JSON.parse(readFileSync('request.json', 'utf8'));
  const kind = request?.kind === 'image' ? 'image' : request?.kind === 'speech' ? 'speech' : null;
  if (!kind) throw new Error('任务类型无效');
  const plan = await prepare(kind, request);
  writeFileSync('args.json', JSON.stringify(plan.args), privateFile);
  const id = await generate(plan.toolName, plan.timeout);
  receipt('url', id);
  const file = await asset(id);
  receipt('download', id);
  await download(file, plan.destination);
  receipt('done', id);
} catch {
  // 进程错误可能包含临时链接和连接器信息，只向宿主提供退出码。
  process.exitCode = 1;
} finally {
  clearInterval(monitor);
}
