import type { IncomingMessage, ServerResponse } from 'node:http';
import { LiveAnimationSchema } from '@vmaker/shared';
import { z } from 'zod';
import { renderLive, type LiveJob } from './animation/live.js';
import { liveJob } from './model-replace.js';
import { StoreError } from './store.js';

const request = z.object({
  source: z.string().regex(/^[a-f0-9]{64}$/), live: LiveAnimationSchema,
  frame: z.number().int().min(0).max(899), pass: z.enum(['preview', 'color', 'mask']),
}).strict();

let scene: { key: string; job: Promise<LiveJob> } | undefined;

// 同一模型快照连续播放时复用已校验的 GLB 节点名。换镜或修改任一部件都重新校验。
export async function liveImage(root: string, input: unknown, signal: AbortSignal) {
  const parsed = request.safeParse(input);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '镜头、场景或帧号无效。');
  const { source, live, frame, pass } = parsed.data;
  signal.throwIfAborted();
  const key = JSON.stringify([root, source, live]);
  if (scene?.key !== key) scene = { key, job: liveJob(root, source, live) };
  const current = scene;
  const job = await current.job.catch(err => {
    if (scene === current) scene = undefined;
    throw err;
  });
  if (frame >= job.frames) throw new StoreError('BAD_REQUEST', '帧号超出当前镜头。');
  const data = await renderLive(root, job, frame, pass, signal);
  return { data, type: pass === 'mask' ? 'image/png' : 'image/jpeg' };
}

const MAX_BODY = 64 * 1024;
let pending = 0;

export async function serveLive(req: IncomingMessage, res: ServerResponse, root: string) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
  if (req.headers.origin !== new URL('http://' + req.headers.host).origin ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) return res.writeHead(403).end();
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return res.writeHead(415).end();
  if (Number(req.headers['content-length']) > MAX_BODY) return res.writeHead(413).end();
  if (pending >= 12) return res.writeHead(429).end();
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  pending++;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const bytes of req.iterator({ destroyOnReturn: false })) {
      size += bytes.length;
      if (size > MAX_BODY) return res.writeHead(413).end();
      chunks.push(bytes);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const { data, type } = await liveImage(root, input, controller.signal);
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length }).end(data);
  } catch (error) {
    if (controller.signal.aborted) return;
    if (error instanceof SyntaxError) return res.writeHead(400).end();
    if (error instanceof StoreError) return res.writeHead(error.code === 'SOURCE_UNAVAILABLE' ? 404 : 400).end();
    console.error('实时场景渲染失败', error);
    res.writeHead(500).end();
  } finally {
    pending--;
  }
}
