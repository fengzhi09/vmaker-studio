import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DirectorKind } from './director.js';
import { importMedia } from './media-import.js';
import type { McpAccess } from './mcp-access.js';
import { isAllowedHost, isAllowedOrigin } from './routes.js';

type McpRoute =
  | { type: 'import'; target: '/media/import' | '/models/import' }
  | { type: 'director'; target: '/models/director/still' | '/models/director/clip'; kind: DirectorKind };

const ROUTES: Readonly<Record<string, McpRoute>> = {
  '/mcp/media/import': { type: 'import', target: '/media/import' },
  '/mcp/models/import': { type: 'import', target: '/models/import' },
  '/mcp/models/director/still': { type: 'director', target: '/models/director/still', kind: 'still' },
  '/mcp/models/director/clip': { type: 'director', target: '/models/director/clip', kind: 'clip' },
};

export interface McpHttpOptions {
  port: number;
  root: string;
  access: Pick<McpAccess, 'verify'>;
  director: {
    serve(req: IncomingMessage, res: ServerResponse, root: string, kind: DirectorKind, allowed: boolean): Promise<void>;
  };
  importMedia?: typeof importMedia;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload) + '\n', 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', body.length);
  res.end(body);
}

function reject(req: IncomingMessage, res: ServerResponse, status: number, error: string): void {
  if (!req.complete && !req.destroyed) {
    res.setHeader('Connection', 'close');
    req.resume();
  }
  sendJson(res, status, { error });
}

function bearerToken(req: IncomingMessage): string | undefined {
  let authCount = 0;
  if (Array.isArray(req.rawHeaders)) {
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]?.toLowerCase() === 'authorization') authCount++;
    }
  }
  if (authCount > 1) return undefined;
  const raw = req.headers.authorization;
  if (typeof raw !== 'string') return undefined;
  const match = /^Bearer ([^\s]+)$/i.exec(raw.trim());
  return match?.[1];
}

async function tokenAllowed(access: Pick<McpAccess, 'verify'>, token: string | undefined): Promise<boolean> {
  if (token === undefined) return false;
  try {
    return (await access.verify(token)) === true;
  } catch {
    return false;
  }
}

function forwardedRequest(req: IncomingMessage, target: string, defaultOrigin: string): IncomingMessage {
  const headers = { ...req.headers };
  if (headers.origin === undefined) headers.origin = defaultOrigin;
  if (headers['sec-fetch-site'] === undefined) headers['sec-fetch-site'] = 'same-origin';
  return new Proxy(req, {
    get(object, property) {
      if (property === 'url') return target;
      if (property === 'headers') return headers;
      const value = Reflect.get(object, property, object);
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}

export function isMcpHttpPath(url: string | undefined): boolean {
  return url === '/mcp' || (typeof url === 'string' && url.startsWith('/mcp/'));
}

export async function serveMcpHttp(
  req: IncomingMessage,
  res: ServerResponse,
  options: McpHttpOptions,
): Promise<void> {
  const key = req.url ?? '';
  const route = Object.prototype.hasOwnProperty.call(ROUTES, key) ? ROUTES[key] : undefined;
  if (!route) {
    reject(req, res, 404, 'Not Found');
    return;
  }
  if (!isAllowedHost(req.headers.host, options.port) || !isAllowedOrigin(req.headers.origin, options.port)) {
    reject(req, res, 403, 'Forbidden');
    return;
  }
  const token = bearerToken(req);
  const authorized = await tokenAllowed(options.access, token);
  if (!authorized) {
    reject(req, res, 401, '未授权');
    return;
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    reject(req, res, 405, 'Method Not Allowed');
    return;
  }
  const defaultOrigin = new URL('http://' + req.headers.host).origin;
  const forwarded = forwardedRequest(req, route.target, defaultOrigin);
  if (route.type === 'import') {
    await (options.importMedia ?? importMedia)(forwarded, res, options.root, true);
    return;
  }
  await options.director.serve(forwarded, res, options.root, route.kind, true);
}
