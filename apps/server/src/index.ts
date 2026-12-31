import type { Stats } from 'node:fs';
import { createReadStream } from 'node:fs';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { ProjectStore } from './store.js';
import { createRoutes, isAllowedHost, isAllowedOrigin, sendText } from './routes.js';
import { serveMedia } from './assets.js';
import { parseByteRange } from './media-files.js';
import { importMedia } from './media-import.js';
import { serveModel } from './model-files.js';
import { serveLive } from './model-live.js';
import { createDirector, type DirectorKind } from './director.js';
import { closeLive } from './animation/live.js';
import { createLibrary } from './library.js';
import { createModels } from './models.js';
import { createAudioLibrary } from './audio-library.js';
import { serveAssetPackHttp } from './asset-pack.js';
import { isolateMinimaxEnvironment } from './provider-settings.js';
import { createMcpAccess, type McpAccess } from './mcp-access.js';
import { isMcpHttpPath, serveMcpHttp } from './mcp-http.js';

const EXPORT_RE = /^\/exports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.mp4$/;
const DIRECTOR_RE = /^\/models\/director\/(still|clip|suggest)$/;
const MCP_DISCOVERY_LINK = '</llms.txt>; rel="describedby"; type="text/plain"; title="VMaker MCP (stdio)"';
const DOC_DIR = path.resolve(fileURLToPath(new URL('../../../doc/', import.meta.url)));
const director = createDirector();
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

function resolveHome(): string {
  const raw = process.env.VMAKER_V5_HOME?.trim();
  return raw ? path.resolve(raw) : path.join(os.homedir(), '.vmaker', 'v5');
}

function resolvePort(): number {
  const raw = process.env.VMAKER_V5_PORT?.trim();
  if (!raw) return 5288;
  if (!/^\d+$/.test(raw)) throw new Error(`VMAKER_V5_PORT 不是有效端口：${raw}`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`VMAKER_V5_PORT 超出范围：${raw}`);
  }
  return port;
}

function resolveHost(): string {
  const raw = process.env.VMAKER_V5_HOST?.trim();
  if (!raw) return '127.0.0.1';
  if (raw === '127.0.0.1' || raw === '0.0.0.0' || raw === '::1' || raw === 'localhost') return raw;
  throw new Error(`VMAKER_V5_HOST 仅允许 127.0.0.1、0.0.0.0、localhost 或 ::1：${raw}`);
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function serveExport(req: IncomingMessage, res: ServerResponse, exportsDir: string, id: string): Promise<void> {
  const fileName = `${id}.mp4`;
  const filePath = path.join(exportsDir, fileName);
  let info: Stats;
  try {
    info = await stat(filePath);
  } catch (err) {
    if (isMissing(err)) {
      sendText(res, 404, 'Not Found');
    } else {
      console.error('导出文件状态读取失败', err);
      sendText(res, 500, 'Internal Server Error');
    }
    return;
  }
  if (!info.isFile()) {
    sendText(res, 404, 'Not Found');
    return;
  }
  const range = parseByteRange(req.headers.range, info.size);
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  if (range === 'unsatisfiable') {
    res.statusCode = 416;
    res.setHeader('Content-Range', `bytes */${info.size}`);
    res.setHeader('Content-Length', 0);
    res.end();
    return;
  }
  if (range) {
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${info.size}`);
    res.setHeader('Content-Length', range.end - range.start + 1);
  } else {
    res.statusCode = 200;
    res.setHeader('Content-Length', info.size);
  }
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  try {
    await pipeline(createReadStream(filePath, range ?? undefined), res);
  } catch (err) {
    if (!res.writableEnded) res.destroy();
    if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.error('导出文件发送失败', err);
    }
  }
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, distDir: string, decodedPath: string): Promise<void> {
  const segments = decodedPath.split('/').filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '.' || segment === '..' || segment.startsWith('.'))) {
    sendText(res, 403, 'Forbidden');
    return;
  }
  if (segments.length === 0) segments.push('index.html');
  const candidate = path.resolve(distDir, ...segments);
  if (candidate !== distDir && !candidate.startsWith(distDir + path.sep)) {
    sendText(res, 403, 'Forbidden');
    return;
  }
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = await realpath(distDir);
  } catch {
    sendText(res, 404, 'Not Found');
    return;
  }
  try {
    realFile = await realpath(candidate);
  } catch (err) {
    if (isMissing(err)) {
      sendText(res, 404, 'Not Found');
    } else {
      console.error('静态资源路径读取失败', err);
      sendText(res, 500, 'Internal Server Error');
    }
    return;
  }
  if (!realFile.startsWith(realRoot + path.sep) || (distDir === DOC_DIR && realFile !== candidate)) {
    sendText(res, 403, 'Forbidden');
    return;
  }
  let info: Stats;
  try {
    info = await stat(realFile);
  } catch (err) {
    if (isMissing(err)) {
      sendText(res, 404, 'Not Found');
    } else {
      console.error('静态资源状态读取失败', err);
      sendText(res, 500, 'Internal Server Error');
    }
    return;
  }
  if (!info.isFile()) {
    sendText(res, 404, 'Not Found');
    return;
  }
  const ext = path.extname(realFile).toLowerCase();
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME[ext] ?? 'application/octet-stream');
  res.setHeader('Content-Length', info.size);
  res.setHeader('Cache-Control', 'no-cache');
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  try {
    await pipeline(createReadStream(realFile), res);
  } catch (err) {
    if (!res.writableEnded) res.destroy();
    if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.error('静态资源发送失败', err);
    }
  }
}

async function handleHttp(
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
  distDir: string,
  exportsDir: string,
  mcpAccess: McpAccess,
): Promise<void> {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.url === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    const body = Buffer.from('{"ok":true}\n', 'utf8');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', body.length);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Link', MCP_DISCOVERY_LINK);
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  if (isMcpHttpPath(req.url)) {
    await serveMcpHttp(req, res, {
      port,
      root: path.dirname(exportsDir),
      access: mcpAccess,
      director,
    });
    return;
  }
  const allowed = isAllowedHost(req.headers.host, port) && isAllowedOrigin(req.headers.origin, port);
  if (req.url === '/media/import' || req.url === '/models/import') {
    await importMedia(req, res, path.dirname(exportsDir), allowed);
    return;
  }
  if (req.url === '/assets/export' || req.url === '/assets/import') {
    const mediaRoot = path.dirname(exportsDir);
    await serveAssetPackHttp(
      req,
      res,
      {
        mediaRoot,
        library: createLibrary(mediaRoot),
        models: createModels(mediaRoot),
        audioLibrary: createAudioLibrary(mediaRoot),
      },
      allowed,
    );
    return;
  }
  const directorPath = DIRECTOR_RE.exec(req.url ?? '');
  if (directorPath) {
    await director.serve(req, res, path.dirname(exportsDir), directorPath[1] as DirectorKind, allowed);
    return;
  }
  if (!allowed) {
    sendText(res, 403, 'Forbidden');
    return;
  }
  if (req.url === '/models/live') {
    await serveLive(req, res, path.dirname(exportsDir));
    return;
  }
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    sendText(res, 405, 'Method Not Allowed');
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
  } catch {
    sendText(res, 400, 'Bad Request');
    return;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    sendText(res, 400, 'Bad Request');
    return;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    sendText(res, 400, 'Bad Request');
    return;
  }
  if (decoded === '/' || decoded === '/index.html') res.setHeader('Link', MCP_DISCOVERY_LINK);
  if (decoded === '/llms.txt') {
    await serveStatic(req, res, DOC_DIR, '/llms.txt');
    return;
  }
  const exportMatch = EXPORT_RE.exec(decoded);
  if (exportMatch) {
    const exportId = exportMatch[1];
    if (exportId !== undefined) await serveExport(req, res, exportsDir, exportId);
    else sendText(res, 404, 'Not Found');
    return;
  }
  if (decoded === '/exports' || decoded.startsWith('/exports/')) {
    sendText(res, 404, 'Not Found');
    return;
  }
  if (decoded === '/media' || decoded.startsWith('/media/')) {
    await serveMedia(req, res, path.dirname(exportsDir), decoded);
    return;
  }
  if (decoded.startsWith('/models/')) {
    await serveModel(res, path.dirname(exportsDir), decoded);
    return;
  }
  await serveStatic(req, res, distDir, decoded);
}

async function main(): Promise<void> {
  isolateMinimaxEnvironment();
  const port = resolvePort();
  const host = resolveHost();
  const home = resolveHome();
  const exportsDir = path.join(home, 'exports');
  const distDir = path.resolve(fileURLToPath(new URL('../../web/dist/', import.meta.url)));
  await mkdir(exportsDir, { recursive: true });
  const store = new ProjectStore(home);
  const routes = createRoutes({ store, port, exportsDir });
  const mcpAccess = createMcpAccess(path.dirname(exportsDir));
  const server = createServer((req, res) => {
    void handleHttp(req, res, port, distDir, exportsDir, mcpAccess).catch((err) => {
      console.error('HTTP 请求处理失败', err);
      if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
      else res.destroy();
    });
  });
  server.on('upgrade', (req, socket, head) => routes.handleUpgrade(req, socket, head));
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::1' ? '[::1]' : host;
  const baseUrl = `http://${displayHost}:${port}`;
  console.log(`vmaker v5 服务已启动：${baseUrl}（监听 ${host}，数据目录 ${home}）`);
  console.log(`VMaker MCP (stdio) · ${baseUrl}/llms.txt · 设置 → MCP（可选，未自动授权）`);
  server.on('error', (err) => console.error('vmaker v5 服务错误', err));
  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(`收到 ${signal}，正在关闭 vmaker v5 服务`);
    routes.dispose();
    void closeLive().catch(err => console.error('实时场景关闭失败', err));
    server.close(() => {
      process.exitCode = 0;
    });
    setTimeout(() => {
      server.closeAllConnections();
      process.exit(0);
    }, 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('vmaker v5 服务启动失败', err);
  process.exitCode = 1;
});
