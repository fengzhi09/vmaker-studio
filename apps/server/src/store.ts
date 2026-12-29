import { lstat, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { constants, type Dirent } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ProjectSchema, voiceState, type Project, type SeriesMeta } from '@vmaker/shared';

export type ProjectSummary = Pick<Project, 'id' | 'name' | 'revision'>;
export type DetailedProjectSummary = ProjectSummary & {
  series?: SeriesMeta;
  shotCount: number;
  voicedCount: number;
  updatedAt: string;
};

export class StoreError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'StoreError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i;

function formatIssues(issues: { path: PropertyKey[]; message: string }[]): string {
  return issues
    .map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

function parseStored(raw: string, expectedId: string): Project {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new StoreError('CORRUPT', `项目文件已损坏，无法解析 JSON：${expectedId}`);
  }
  const result = ProjectSchema.safeParse(data);
  if (!result.success) {
    throw new StoreError('CORRUPT', `项目文件已损坏，数据校验失败：${expectedId}（${formatIssues(result.error.issues)}）`);
  }
  if (result.data.id !== expectedId) {
    throw new StoreError('CORRUPT', `项目文件已损坏，内容 id 与文件名不一致：${expectedId}`);
  }
  return result.data;
}

export class ProjectStore {
  private readonly projectsDir: string;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(root: string) {
    this.projectsDir = resolve(root, 'projects');
  }

  private filePath(id: string): string {
    if (typeof id !== 'string' || !UUID_RE.test(id)) {
      throw new StoreError('INVALID_ID', `项目 ID 不是合法 UUID：${String(id)}`);
    }
    const file = resolve(this.projectsDir, `${id}.json`);
    if (!file.startsWith(this.projectsDir + '/')) {
      throw new StoreError('INVALID_ID', `项目 ID 越界：${id}`);
    }
    return file;
  }

  async list(onUnavailable?: (id: string) => void): Promise<ProjectSummary[]> {
    const detailed = await this.listDetailed(onUnavailable);
    return detailed.map(({ id, name, revision }) => ({ id, name, revision }));
  }

  async listDetailed(onUnavailable?: (id: string) => void): Promise<DetailedProjectSummary[]> {
    let entries: Dirent[];
    try {
      if (!(await lstat(this.projectsDir)).isDirectory()) throw new StoreError('CORRUPT', '工程目录无效。');
      entries = await readdir(this.projectsDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const items: { summary: DetailedProjectSummary; mtimeMs: number }[] = [];
    for (const entry of entries) {
      const match = FILE_RE.exec(entry.name);
      if (!match) continue;
      const id = match[1]!;
      if (!entry.isFile()) {
        onUnavailable?.(id);
        continue;
      }
      try {
        const file = await open(join(this.projectsDir, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await file.stat();
          if (!info.isFile()) throw new StoreError('CORRUPT', '工程文件无效。');
          const project = parseStored(await file.readFile('utf8'), id);
          const voicedCount = project.shots.filter((shot) => voiceState(shot) === 'ready').length;
          items.push({
            summary: {
              id: project.id,
              name: project.name,
              revision: project.revision,
              ...(project.series ? { series: project.series } : {}),
              shotCount: project.shots.length,
              voicedCount,
              updatedAt: new Date(info.mtimeMs).toISOString(),
            },
            mtimeMs: info.mtimeMs,
          });
        } finally {
          await file.close();
        }
      } catch (error) {
        if (!onUnavailable) throw error;
        onUnavailable(id);
      }
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs || a.summary.id.localeCompare(b.summary.id));
    return items.map((item) => item.summary);
  }

  async get(id: string): Promise<Project> {
    const file = this.filePath(id);
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new StoreError('NOT_FOUND', `项目不存在：${id}`);
      }
      throw error;
    }
    return parseStored(raw, id);
  }

  async delete(id: string): Promise<{ deleted: true; id: string }> {
    const file = this.filePath(id);
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const previous = this.queues.get(id) ?? Promise.resolve();
    const mine = previous.then(() => gate);
    this.queues.set(id, mine);
    await previous.catch(() => undefined);
    try {
      try {
        const info = await lstat(file);
        if (!info.isFile()) throw new StoreError('CORRUPT', `项目文件异常：${id}`);
        await unlink(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new StoreError('NOT_FOUND', `项目不存在：${id}`);
        }
        throw error;
      }
      return { deleted: true, id };
    } finally {
      release();
      if (this.queues.get(id) === mine) this.queues.delete(id);
    }
  }

  async save(input: Project): Promise<Project> {
    const checked = ProjectSchema.safeParse(input);
    if (!checked.success) {
      throw new StoreError('INVALID_DATA', `项目数据不合法：${formatIssues(checked.error.issues)}`);
    }
    const project = checked.data;
    const id = project.id;
    this.filePath(id);

    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const previous = this.queues.get(id) ?? Promise.resolve();
    const mine = previous.then(() => gate);
    this.queues.set(id, mine);
    await previous.catch(() => undefined);
    try {
      return await this.saveLocked(project);
    } finally {
      release();
      if (this.queues.get(id) === mine) this.queues.delete(id);
    }
  }

  private async saveLocked(project: Project): Promise<Project> {
    const file = this.filePath(project.id);
    await mkdir(this.projectsDir, { recursive: true });

    let existing: Project | null = null;
    try {
      existing = parseStored(await readFile(file, 'utf8'), project.id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    if (existing) {
      if (project.revision !== existing.revision) {
        throw new StoreError(
          'CONFLICT',
          `项目版本冲突：当前版本 ${existing.revision}，提交版本 ${project.revision}`,
        );
      }
    } else if (project.revision !== 0) {
      throw new StoreError('CONFLICT', `项目不存在且提交版本不为 0：${project.revision}`);
    }

    const written: Project = { ...project, revision: (existing?.revision ?? 0) + 1 };
    const validated = ProjectSchema.parse(written);
    const tmp = join(this.projectsDir, `.${project.id}.${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify(validated, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      await rename(tmp, file);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
    return validated;
  }
}
