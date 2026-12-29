import { ProjectSchema, type Project, type ProjectMediaRef } from '@vmaker/shared';

/** 解析并校验导入的工程 JSON，生成独立的新副本标识（不沿用原 id/revision）。 */
export function createImportedProject(text: string, newId: string): Project {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('不是有效的 JSON 工程文件');
  }
  const parsed = ProjectSchema.parse(data);
  return { ...parsed, id: newId, revision: 0 };
}

export type ImportPrecheck = {
  duplicate: boolean;
  missing: readonly unknown[];
};

/** 只有当既无同名又从未出现缺失媒体时，才允许预检通过后直接导入；否则等待手动确认。 */
export function shouldAutoImport(check: ImportPrecheck, repairedCount: number): boolean {
  return !check.duplicate && check.missing.length === 0 && repairedCount === 0;
}

/** 补回媒体后定位到第一个被补回镜头对应的 id。 */
export function firstRepairedShotId(
  repaired: readonly Pick<ProjectMediaRef, 'shots'>[],
  shots: readonly Pick<Project['shots'][number], 'id'>[],
): string | undefined {
  const firstShotNo = repaired
    .flatMap((item) => item.shots)
    .filter((n) => Number.isInteger(n) && n >= 1)
    .sort((a, b) => a - b)[0];
  return firstShotNo ? shots[firstShotNo - 1]?.id : undefined;
}
