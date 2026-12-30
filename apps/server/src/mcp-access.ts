import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  MCP_TOKEN_PREFIX,
  MCP_TOKEN_RE,
  McpTokenGeneratedSchema,
  McpTokenRevisionSchema,
  McpTokenStatusSchema,
  type McpTokenGenerated,
  type McpTokenStatus,
} from '@vmaker/shared';
import { StoreError } from './store.js';

const FILE_NAME = 'mcp-access.json';
const MAX_BYTES = 4096;
const SHA256_RE = /^[0-9a-f]{64}$/;

const StoredMcpAccessSchema = z.object({
  revision: z.number().int().nonnegative().safe(),
  sha256: z.string().regex(SHA256_RE).optional(),
}).strict();

type StoredMcpAccess = z.infer<typeof StoredMcpAccessSchema>;

const pending = new Map<string, Promise<void>>();

function queueFile<T>(file: string, run: () => Promise<T>): Promise<T> {
  const operation = (pending.get(file) ?? Promise.resolve()).then(run);
  const tail = operation.then(() => undefined, () => undefined);
  pending.set(file, tail);
  return operation.finally(() => {
    if (pending.get(file) === tail) pending.delete(file);
  });
}

function corruptError(): StoreError {
  return new StoreError('CORRUPT', 'MCP 令牌文件已损坏或权限不安全，请修复或移除后重试。');
}

function conflictError(): StoreError {
  return new StoreError('CONFLICT', 'MCP 令牌状态已更新，请刷新后重试。');
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readDocument(root: string): Promise<StoredMcpAccess | null> {
  try {
    const dirInfo = await lstat(root);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw corruptError();
  } catch (err) {
    if (err instanceof StoreError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw corruptError();
  }
  const file = join(root, FILE_NAME);
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw corruptError();
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_BYTES) throw corruptError();
    const text = await handle.readFile('utf8');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw corruptError();
    }
    const parsed = StoredMcpAccessSchema.safeParse(raw);
    if (!parsed.success) throw corruptError();
    return parsed.data;
  } catch (err) {
    if (err instanceof StoreError) throw err;
    throw corruptError();
  } finally {
    await handle.close().catch(() => {});
  }
}

async function writeDocument(root: string, doc: StoredMcpAccess): Promise<void> {
  try {
    await mkdir(root, { recursive: true });
  } catch {
    throw corruptError();
  }
  const dirInfo = await lstat(root).catch(() => { throw corruptError(); });
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw corruptError();
  const file = join(root, FILE_NAME);
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile()) throw corruptError();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      if (err instanceof StoreError) throw err;
      throw corruptError();
    }
  }
  const tmpPath = join(root, `.mcp-access-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    await handle.writeFile(JSON.stringify(doc, null, 2) + '\n', 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tmpPath, file);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    if (err instanceof StoreError) throw err;
    throw new StoreError('WRITE_FAILED', '保存 MCP 令牌状态失败，请稍后重试。');
  }
}

export interface McpAccess {
  status(params?: unknown): Promise<McpTokenStatus>;
  generate(params: unknown): Promise<McpTokenGenerated>;
  revoke(params: unknown): Promise<McpTokenStatus>;
  verify(token: unknown): Promise<boolean>;
}

/** 独立存储在工作台 mediaRoot 下的全局 MCP 访问令牌状态，仅存放令牌摘要（sha256）与 revision。 */
export function createMcpAccess(mediaRoot: string): McpAccess {
  const root = resolve(mediaRoot);
  const lockKey = join(root, FILE_NAME);

  return {
    async status(params: unknown = {}): Promise<McpTokenStatus> {
      if (!isRecord(params) || Object.keys(params).length !== 0) {
        throw new StoreError('BAD_REQUEST', '查询 MCP 令牌状态不需要参数。');
      }
      const doc = await readDocument(root);
      return McpTokenStatusSchema.parse({
        revision: doc?.revision ?? 0,
        configured: Boolean(doc?.sha256),
      });
    },

    async generate(params: unknown): Promise<McpTokenGenerated> {
      const parsed = McpTokenRevisionSchema.safeParse(params);
      if (!parsed.success) throw new StoreError('BAD_REQUEST', '令牌修订号无效。');
      return queueFile(lockKey, async () => {
        const doc = await readDocument(root);
        const revision = doc?.revision ?? 0;
        if (parsed.data.revision !== revision) throw conflictError();
        const token = `${MCP_TOKEN_PREFIX}${randomBytes(8).toString('hex')}`;
        const next: StoredMcpAccess = { revision: revision + 1, sha256: hashToken(token) };
        await writeDocument(root, next);
        return McpTokenGeneratedSchema.parse({
          revision: next.revision,
          configured: true,
          token,
        });
      });
    },

    async revoke(params: unknown): Promise<McpTokenStatus> {
      const parsed = McpTokenRevisionSchema.safeParse(params);
      if (!parsed.success) throw new StoreError('BAD_REQUEST', '令牌修订号无效。');
      return queueFile(lockKey, async () => {
        const doc = await readDocument(root);
        const revision = doc?.revision ?? 0;
        if (parsed.data.revision !== revision) throw conflictError();
        const next: StoredMcpAccess = { revision: revision + 1 };
        await writeDocument(root, next);
        return McpTokenStatusSchema.parse({ revision: next.revision, configured: false });
      });
    },

    async verify(token: unknown): Promise<boolean> {
      if (typeof token !== 'string' || !MCP_TOKEN_RE.test(token)) return false;
      let doc: StoredMcpAccess | null;
      try {
        doc = await readDocument(root);
      } catch {
        return false;
      }
      if (!doc?.sha256) return false;
      const expected = Buffer.from(doc.sha256, 'hex');
      const actual = Buffer.from(hashToken(token), 'hex');
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    },
  };
}

/** /mcp/ws 的显式本机允许清单；未列出的一律拒绝。 */
export const MCP_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  'mcp.ping',
  'project.list.all',
  'project.get.one',
  'project.import.check',
  'project.save.one',
  'project.delete.one',
  'demo.list.all',
  'demo.get.one',
  'workspace.list.all',
  'workspace.save.one',
  'workspace.delete.one',
  'library.list.all',
  'library.save.one',
  'library.delete.one',
  'model.list.all',
  'model.save.one',
  'model.delete.one',
  'model.inspect.one',
  'model.repair.list',
  'model.industrial.audit',
  'model.density.catalog',
  'model.density.lookup',
  'model.reconstruct.status',
  'model.reconstruct.one',
  'model.assembly.fit',
  'model.rig.one',
  'model.replace.one',
  'model.rerender.one',
  'parts.list.all',
  'parts.save.one',
  'parts.delete.one',
  'audio.list.all',
  'audio.save.one',
  'audio.delete.one',
  'assets.series.clone',
  'assets.series.export',
  'assets.series.import',
  'usage.overview',
  'usage.list',
  'scene.info',
  'scene.preview',
  'scene.render',
  'media.render.mp4',
  'media.render.cancel',
]);

export function isMcpMethodAllowed(method: string): boolean {
  return MCP_ALLOWED_METHODS.has(method);
}
