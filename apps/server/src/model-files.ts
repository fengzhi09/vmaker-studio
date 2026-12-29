import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { MAX_MODEL_BYTES, type ModelSpec } from '@vmaker/shared';
import { commitTempFile, removeFileQuietly, sha256Hex, writeTempBinary } from './media-files.js';
import { validateGlb } from './model-glb.js';
import { StoreError } from './store.js';

export async function readBounded(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!st.isFile() || !st.size || st.size > limit) throw new Error('文件类型或大小无效。');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function directory(root: string, name: 'model-picks' | 'models') {
  const dir = join(root, name);
  if (!(await lstat(dir)).isDirectory()) throw new Error('模型目录无效。');
  return dir;
}

async function loadModel(root: string, src: string) {
  try {
    if (!/^[a-f0-9]{64}$/.test(src)) throw new Error('模型编号无效。');
    const path = join(await directory(root, 'models'), src + '.glb');
    const data = await readBounded(path, MAX_MODEL_BYTES);
    if (sha256Hex(data) !== src) throw new Error('模型校验失败。');
    return { data, nodes: validateGlb(data) };
  } catch {
    throw new StoreError('MODEL_UNAVAILABLE', '原模型不存在或已损坏，请重新导入 GLB 文件。');
  }
}

export async function readModel(root: string, src: string): Promise<Buffer> {
  return (await loadModel(root, src)).data;
}

export async function modelNodes(root: string, base: NonNullable<ModelSpec['base']>) {
  const { nodes } = await loadModel(root, base.src);
  if (base.nodes?.some(item => item.node >= nodes.length)) throw new StoreError('BAD_REQUEST', '所选部件不在原模型中。');
  return nodes;
}

export async function saveModel(root: string, data: Buffer, signal: AbortSignal) {
  validateGlb(data);
  const src = sha256Hex(data);
  await mkdir(join(root, 'models'), { recursive: true });
  const dir = await directory(root, 'models');
  const temp = await writeTempBinary(dir, 'glb', data);
  try {
    await commitTempFile(temp, dir, src + '.glb', signal);
    return { src };
  } catch (err) {
    await removeFileQuietly(temp);
    throw err;
  }
}

export async function serveModel(res: ServerResponse, root: string, path: string) {
  const model = /^\/models\/([0-9a-f]{64})\.glb$/.exec(path);
  const pick = /^\/models\/picks\/([0-9a-f]{64}\.(json|png))$/.exec(path);
  const json = pick?.[2] === 'json';
  res.setHeader('Cache-Control', model ? 'private, max-age=31536000, immutable' : 'no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Type', model ? 'model/gltf-binary' : json ? 'application/json' : 'image/png');
  try {
    if (model) res.end(await readModel(root, model[1]));
    else if (pick) {
      const file = join(await directory(root, 'model-picks'), pick[1]);
      res.end(await readBounded(file, json ? 64 * 1024 : 32 * 1024 * 1024));
    } else res.writeHead(404).end();
  } catch (err) {
    if (json && (err as NodeJS.ErrnoException).code === 'ENOENT') res.end('null');
    else res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
  }
}
