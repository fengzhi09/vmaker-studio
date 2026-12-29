// 复制到单次任务目录，在 MCODE 宿主内运行。只通过私有文件交接结果。
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, renameSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const maxBytes = 64 * 1024 * 1024;
const privateFile = { flag: 'wx', mode: 0o600 };
const execute = promisify(execFile);
const cancel = new AbortController();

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

function failure(text, fallback) {
  if (/timeout|timed.?out|超时/i.test(text)) return 'timeout';
  if (/quota|credit|balance|rate.limit|429|额度|配额|余额|次数上限|限流/i.test(text)) return 'quota';
  if (/unauth|forbidden|permission|access.denied|401|403|授权|权限|登录/i.test(text)) return 'auth';
  if (/song.{0,80}(?:unavailable|not.?found|not.?available|not.?supported)|different song|歌曲.{0,40}(?:不可用|不存在|未找到|不支持)|换一首/i.test(text)) return 'song';
  return fallback;
}

async function generate() {
  let output = '';
  try {
    output = await tool(['connector', 'call', 'connector__matrix__batch_text_to_music', '--args-file', 'request.json'], 480_000);
    for (const result of results(output)) {
      const items = result.success_items;
      if (!Array.isArray(items) || items.length !== 1) continue;
      const id = items[0]?.node_id;
      if (typeof id === 'string' && /^[a-zA-Z0-9_][\w.:-]{0,511}$/.test(id)) return id;
    }
  } catch (error) {
    const text = [error.code, error.stderr, error.stdout, output].join(' ');
    receipt('submit', undefined, error.killed ? 'timeout' : failure(text, 'connector'));
    throw error;
  }
  receipt('submit', undefined, failure(output, 'no_items'));
  throw new Error('MCODE 未返回唯一的音乐节点');
}

async function asset(nodeId) {
  const output = await tool(['get-asset-url', nodeId], 120_000);
  for (const result of results(output)) {
    if (result.node_id !== undefined && result.node_id !== nodeId) break;
    const value = result.download_url ?? result.url;
    if (typeof value !== 'string') continue;
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return { url, sha256: result.sha256 };
  }
  throw new Error('MCODE 未返回有效的音乐下载地址');
}

async function download({ url, sha256 }) {
  const response = await fetch(url, {
    redirect: 'error', signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(120_000)]),
    headers: { 'accept-encoding': 'identity' },
  });
  const length = response.headers.get('content-length');
  if (response.status !== 200 || !response.body || Number(length) > maxBytes) {
    await response.body?.cancel();
    throw new Error('音乐下载失败');
  }
  let size = 0;
  const hash = createHash('sha256');
  await pipeline(response.body, async function* (source) {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('音乐文件过大');
      hash.update(chunk);
      yield chunk;
    }
  }, createWriteStream('asset.part', { flags: 'wx', mode: 0o600 }));
  if (!size || (length !== null && size !== Number(length)) || (sha256 && sha256 !== hash.digest('hex'))) {
    throw new Error('音乐文件不完整');
  }
  renameSync('asset.part', 'asset.mp3');
}

// 宿主可能为终端另建进程组。若服务端撤销请求，即使此进程仍在，也要中断工具与下载。
const monitor = setInterval(() => {
  if (!existsSync('request.json')) cancel.abort();
}, 100);
try {
  // 即使宿主重复运行脚本，也不能重复提交计费请求。
  writeFileSync('submit.lock', '', privateFile);
  receipt('submit');
  const id = await generate();
  receipt('url', id);
  const file = await asset(id);
  receipt('download', id);
  await download(file);
  receipt('done', id);
} catch {
  // 进程错误可能包含临时链接和连接器信息，只向宿主提供退出码。
  process.exitCode = 1;
} finally {
  clearInterval(monitor);
}
