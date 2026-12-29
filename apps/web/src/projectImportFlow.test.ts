import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeDemo, type ProjectMediaRef } from '@vmaker/shared';
import { createImportedProject, firstRepairedShotId, shouldAutoImport } from './projectImportFlow';

const NEW_ID = '11111111-1111-4111-8111-111111111111';
const OLD_ID = '22222222-2222-4222-8222-222222222222';

function demoJson(): string {
  const demo = makeDemo();
  return JSON.stringify({ ...demo, id: OLD_ID, revision: 7, name: '海岸试片' });
}

describe('project import flow', () => {
  it('parses a project JSON and assigns an independent copy id and revision', () => {
    const project = createImportedProject(demoJson(), NEW_ID);
    assert.equal(project.id, NEW_ID);
    assert.equal(project.revision, 0);
    assert.equal(project.name, '海岸试片');
    assert.ok(project.shots.length > 0);
  });

  it('rejects malformed JSON and invalid project data', () => {
    assert.throws(() => createImportedProject('{oops', NEW_ID), /不是有效的 JSON 工程文件/);
    assert.throws(() => createImportedProject(JSON.stringify({ name: '缺字段' }), NEW_ID));
  });

  it('auto-imports only when no duplicate name, no missing media, and no earlier repair', () => {
    assert.equal(shouldAutoImport({ duplicate: false, missing: [] }, 0), true);
    assert.equal(shouldAutoImport({ duplicate: true, missing: [] }, 0), false);
    assert.equal(shouldAutoImport({ duplicate: false, missing: [{ id: 'x' }] }, 0), false);
    assert.equal(shouldAutoImport({ duplicate: false, missing: [] }, 1), false);
  });

  it('focuses the first repaired shot by shot number', () => {
    const shots = [{ id: 'shot-1' }, { id: 'shot-2' }, { id: 'shot-3' }];
    const repaired: Pick<ProjectMediaRef, 'shots'>[] = [
      { shots: [3, 1] },
      { shots: [2] },
      { shots: [] },
    ];
    assert.equal(firstRepairedShotId(repaired, shots), 'shot-1');
    assert.equal(firstRepairedShotId([{ shots: [2] }], shots), 'shot-2');
    assert.equal(firstRepairedShotId([], shots), undefined);
    assert.equal(firstRepairedShotId([{ shots: [9] }], shots), undefined);
  });
});
