// 仅由 Tripo 子进程预加载。0.11.6 会替换 fetch、重试限流的 POST，且下载不设大小上限。
const proxy = await import(import.meta.resolve('tripo-cli/dist/core/proxy.js'));
if (await proxy.installProxyFromEnv()) {
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) delete process.env[name];
}

const request = globalThis.fetch;
const origin = process.env.TRIPO_REGION === 'cn' ? 'https://openapi.tripo3d.com' : 'https://openapi.tripo3d.ai';
const maxFile = 32 * 1024 * 1024;
let remaining = maxFile * 3;
let submitted = false;

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  const api = new Headers(init?.headers).has('authorization');
  if (url.protocol !== 'https:' || (api && url.origin !== origin)) process.exit(7);
  if (init?.method === 'POST') {
    if (submitted) process.exit(9);
    submitted = true;
  }

  const response = await request(input, { ...init, redirect: 'error' });
  if (api && (response.status === 401 || response.status === 403)) process.exit(3);
  if (response.status === 429) process.exit(9);
  if (!response.body) return response;
  const limit = api ? 1024 * 1024 : maxFile;
  const tooLarge = api ? 1 : 10;
  if (Number(response.headers.get('content-length')) > limit) process.exit(tooLarge);
  let bytes = 0;
  const body = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      remaining -= chunk.byteLength;
      if (bytes > limit || remaining < 0) process.exit(tooLarge);
      controller.enqueue(chunk);
    },
  }));
  const bounded = new Response(body, response);
  if (!api) return bounded;
  // CLI 在返回任务编号前会先写本地历史，拦住服务端意外回显的密钥。
  const text = await bounded.text();
  if (text.includes(process.env.TRIPO_API_KEY!)) process.exit(1);
  return new Response(text, response);
};
