import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeStageDirection, StageDirectionSchema } from './three-director.js';
import { attachActorMetaToDirection } from './three-stage.js';
import { buildScene, renderCustomStageClip } from './scenes.js';

const baseDirection = {
  lighting: {
    mood: 'studio_commercial' as const,
    bgColor: '#101018',
    fogDensity: 0,
    ambientIntensity: 1,
    keyColor: '#ffffff',
    keyIntensity: 2,
    rimColor: '#66d8ff',
    rimIntensity: 8,
  },
  particles: 'none' as const,
  camera: {
    fov: 40,
    keyframes: [
      { t: 0, pos: [0, 1.6, 5] as [number, number, number], lookAt: [0, 1.2, 0] as [number, number, number] },
      { t: 1, pos: [0, 1.6, 4] as [number, number, number], lookAt: [0, 1.2, 0] as [number, number, number] },
    ],
  },
  actors: [
    { index: 0, pos: [0, 0, 0] as [number, number, number], rotY: 0, action: 'idle' as const, endPos: [1, 0, 0] as [number, number, number], endRotY: 1.2 },
    { index: 1, pos: [2, 0, 0] as [number, number, number], rotY: 0, action: 'walk' as const, holdPhoneScreen: true, spinSpeed: 2 },
  ],
};

test('StageDirectionSchema 接受演员终点平移、偏航与自转，拒绝越界值', () => {
  const parsed = StageDirectionSchema.safeParse(baseDirection);
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.deepEqual(parsed.data.actors?.[0]?.endPos, [1, 0, 0]);
    assert.equal(parsed.data.actors?.[0]?.endRotY, 1.2);
    assert.equal(parsed.data.actors?.[1]?.spinSpeed, 2);
  }
  const bad = structuredClone(baseDirection);
  (bad.actors[1] as { spinSpeed?: number }).spinSpeed = 99;
  assert.equal(StageDirectionSchema.safeParse(bad).success, false);
});

test('normalizeStageDirection 对道具去人物动作、对演员与终点强制落地', () => {
  const direction = structuredClone(baseDirection);
  direction.actors[0]!.pos = [0, -0.8, 0];
  direction.actors[0]!.endPos = [1, -0.5, 0];
  const normalized = normalizeStageDirection(direction, ['person', 'prop']);
  assert.equal(normalized.actors?.[0]?.pos[1], 0);
  assert.equal(normalized.actors?.[0]?.endPos?.[1], 0);
  const actor0 = normalized.actors![0]!;
  const actor1 = normalized.actors![1] as unknown as Record<string, unknown>;
  assert.equal(actor0.action, 'idle');
  assert.equal(actor1.action, undefined);
  assert.equal(actor1.holdPhoneScreen, undefined);
  assert.equal(actor1.spinSpeed, 2);
});

test('attachActorMetaToDirection 把人物/道具身份与真实身高写入方案，复拍只透传 direction 也不丢尺寸', () => {
  const withMeta = attachActorMetaToDirection(
    baseDirection as never,
    ['person', 'prop'],
    [1.8, 0.6],
  ) as unknown as {
    actors?: Array<Record<string, unknown>>;
    actorMeta?: Array<{ role?: string; heightM?: number }>;
  } | undefined;
  assert.ok(withMeta);
  assert.equal(withMeta.actors?.[0]?.role, 'person');
  assert.equal(withMeta.actors?.[0]?.heightM, 1.8);
  assert.equal(withMeta.actors?.[1]?.role, 'prop');
  assert.equal(withMeta.actors?.[1]?.heightM, 0.6);
  assert.equal(withMeta.actorMeta?.[1]?.role, 'prop');
  assert.equal(withMeta.actorMeta?.[1]?.heightM, 0.6);
  assert.equal(attachActorMetaToDirection(undefined, ['prop'], [1]), undefined);
});


test('道具演员按真实身高落地渲染，保留子部件拾取与终点动作复拍配方', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-stage-meta-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const built = await buildScene({
    name: '展示道具',
    spec: {
      parts: [
        { name: '机身', shape: 'box', color: '#c0573c', position: [0, 0.25, 0], size: [0.6, 0.5, 0.4], rotation: [0, 0, 0] },
        { name: '顶部旋翼', shape: 'box', color: '#333333', position: [0, 0.55, 0], size: [0.9, 0.08, 0.16], rotation: [0, 0, 0] },
      ],
    },
  }, root, signal);
  const clip = await renderCustomStageClip({
    root,
    frames: 2,
    prompt: '道具原地展示并旋转',
    actorModelSrcs: [built.src],
    actorNames: ['茶几道具'],
    actorRoles: ['prop'],
    actorHeights: [0.7],
    direction: {
      lighting: baseDirection.lighting,
      particles: 'none',
      camera: baseDirection.camera,
      actors: [{ index: 0, pos: [0, 0, 0], rotY: 0, endPos: [0.5, 0, 0], endRotY: 1.2, spinSpeed: 2 }],
    },
    signal,
  });
  const recipe = JSON.parse(await readFile(join(root, 'model-sources', `${clip.id}.three.json`), 'utf8')) as {
    actorRoles?: Array<string | null>;
    actorHeights?: Array<number | null>;
    direction?: { actors?: Array<Record<string, unknown>>; actorMeta?: Array<Record<string, unknown>> };
  };
  assert.deepEqual(recipe.actorRoles, ['prop']);
  assert.deepEqual(recipe.actorHeights, [0.7]);
  const savedActor = recipe.direction?.actors?.[0];
  assert.equal(savedActor?.role, 'prop');
  assert.equal(savedActor?.heightM, 0.7);
  assert.deepEqual(savedActor?.endPos, [0.5, 0, 0]);
  assert.equal(savedActor?.endRotY, 1.2);
  assert.equal(recipe.direction?.actorMeta?.[0]?.role, 'prop');

  const picks = JSON.parse(await readFile(join(root, 'model-picks', `${clip.id}.json`), 'utf8')) as {
    parts: Array<{ id: number; label: string; parent?: number }>;
  };
  const actor = picks.parts.find((p) => p.label === '茶几道具');
  assert.ok(actor, '拾取索引应包含道具演员');
  const child = picks.parts.find((p) => p.parent === actor.id && p.label.includes('旋翼'));
  assert.ok(child, '非人道具应按部件拆分可拾取子部件');
});
