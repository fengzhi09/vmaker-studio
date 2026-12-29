import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LibraryAssetSchema, ProjectSchema, collectProjectMediaRefs, makeDemo, nextCopyName, replaceProjectMedia,
  type Project, type Scene,
} from './index';

const IMG_A = 'a'.repeat(64);
const IMG_B = 'b'.repeat(64);
const VID_A = 'c'.repeat(64);
const AUD_A = 'd'.repeat(64);
const AUD_B = 'e'.repeat(64);

function baseProject(): Project {
  const demo = makeDemo();
  const scene = (extra: Partial<Scene>): Scene => ({
    title: demo.shots[0].placed.title,
    caption: demo.shots[0].placed.caption,
    style: 'mint',
    accent: '',
    ...extra,
  });
  return ProjectSchema.parse({
    ...demo,
    shots: [{
      ...demo.shots[0],
      frames: 120,
      placed: scene({ image: { id: IMG_A, prompt: '背景', model: 'local' } }),
      choices: [scene({ image: { id: IMG_B, prompt: '候选', model: 'local' } })],
      motion: {
        layers: [{
          id: crypto.randomUUID(), src: IMG_A, name: '叠加', start: 0, end: 60, x: 0, y: 0, scale: 100,
        }],
        trim: { src: VID_A, start: 0, end: 90 },
      },
      voice: { id: AUD_A, text: '旁白', voice: 'v', speed: 1, frames: 90, model: 'local' },
    }],
    sounds: [{
      id: crypto.randomUUID(), kind: 'music', name: '配乐', src: AUD_B, sourceFrames: 120,
      model: 'local', start: 0, offset: 0, frames: 120, gain: 0.5, fadeIn: 10, fadeOut: 10, loop: false, muted: false,
    }],
  });
}

describe('project media helpers', () => {
  it('generates unique independent copy names within 60 chars', () => {
    assert.equal(nextCopyName('海岸试片', ['海岸试片']), '海岸试片 副本');
    assert.equal(nextCopyName('海岸试片', ['海岸试片', '海岸试片 副本']), '海岸试片 副本 2');
    assert.equal(nextCopyName('航迹 副本', ['航迹', '航迹 副本']), '航迹 副本 2');
    const long = '长'.repeat(60);
    const copy = nextCopyName(long, [long]);
    assert.ok(Array.from(copy).length <= 60);
    assert.ok(copy.endsWith(' 副本'));
  });

  it('enumerates every schema media reference with deduplicated shot numbers', () => {
    const refs = collectProjectMediaRefs(baseProject());
    const byKey = new Map(refs.map((ref) => [ref.kind + ':' + ref.id, ref]));
    assert.deepEqual(byKey.get('image:' + IMG_A)?.shots, [1]);
    assert.deepEqual(byKey.get('image:' + IMG_A)?.usages.sort(), ['motion', 'scene']);
    assert.deepEqual(byKey.get('image:' + IMG_B)?.shots, [1]);
    assert.deepEqual(byKey.get('video:' + VID_A)?.usages, ['motion']);
    assert.deepEqual(byKey.get('audio:' + AUD_A)?.shots, [1]);
    assert.deepEqual(byKey.get('audio:' + AUD_B)?.shots, []);
    assert.equal(refs.length, 5);
  });

  it('replaces image, video and audio references and keeps project valid', () => {
    const imageReplacement = replaceProjectMedia(baseProject(), 'image', IMG_A, { id: IMG_B });
    assert.equal(imageReplacement.shots[0].placed.image?.id, IMG_B);
    assert.equal(imageReplacement.shots[0].motion?.layers?.[0].src, IMG_B);
    assert.equal(ProjectSchema.safeParse(imageReplacement).success, true);

    const videoReplacement = replaceProjectMedia(baseProject(), 'video', VID_A, { id: 'f'.repeat(64), frames: 45 });
    assert.equal(videoReplacement.shots[0].motion?.trim?.src, 'f'.repeat(64));
    assert.ok((videoReplacement.shots[0].motion?.trim?.end ?? 999) <= 45);
    assert.equal(ProjectSchema.safeParse(videoReplacement).success, true);

    const audioReplacement = replaceProjectMedia(baseProject(), 'audio', AUD_A, { id: '1'.repeat(64), frames: 60 });
    assert.equal(audioReplacement.shots[0].voice?.id, '1'.repeat(64));
    const soundReplacement = replaceProjectMedia(baseProject(), 'audio', AUD_B, { id: '2'.repeat(64), frames: 60 });
    assert.equal(soundReplacement.sounds?.[0].src, '2'.repeat(64));
    assert.equal(soundReplacement.sounds?.[0].sourceFrames, 60);
    assert.equal(ProjectSchema.safeParse(soundReplacement).success, true);
  });
});


const PROP_FRONT = '81'.repeat(32);
const PROP_LEFT = '82'.repeat(32);
const PROP_BACK = '83'.repeat(32);
const PROP_SHEET = '84'.repeat(32);
const PROP_GLB = 'f5'.repeat(32);
const PROP_RESULT_GLB = 'f6'.repeat(32);
const PROP_ASSET_ID = '5a110000-0000-4000-8000-000000000005';

function propViewsOf(asset: unknown): { sheet?: string; front?: string; left?: string; back?: string } {
  const views = (asset as { propReconstruction?: { views: { sheet: string } | { front: string; left: string; back: string } } } | undefined)?.propReconstruction?.views;
  if (!views) return {};
  return 'sheet' in views ? { sheet: views.sheet } : { front: views.front, left: views.left, back: views.back };
}

function propAssetFixture() {
  return {
    id: PROP_ASSET_ID,
    kind: 'character' as const,
    name: '长柄扫把',
    color: '#aa6633',
    model: 'old' as const,
    description: '木柄扫把，刷头朝前',
    assetRole: 'prop' as const,
    detail: 'high' as const,
    heightM: 1.2,
    portrait: { id: PROP_FRONT, brief: '正面视图', model: 'local' },
    modelSrc: PROP_GLB,
    propReconstruction: {
      views: { front: PROP_FRONT, left: PROP_LEFT, back: PROP_BACK },
      result: {
        src: PROP_RESULT_GLB,
        engine: 'visual-hull' as const,
        triangles: 12000,
        iou: { front: 0.91, left: 0.82, back: 0.87 },
        warnings: ['静态网格，未绑定运动部件'],
      },
      detail: 'high' as const,
    },
  };
}

function propProject(): Project {
  const base = baseProject();
  const prop = propAssetFixture();
  return ProjectSchema.parse({
    ...base,
    shots: [{
      ...base.shots[0],
      cinema: { characterAsset: prop, characterAssets: [prop] },
    }],
  });
}

describe('prop reconstruction provenance', () => {
  it('accepts sheet or split views only on prop assets and keeps old assets valid', () => {
    assert.equal(LibraryAssetSchema.safeParse(propAssetFixture()).success, true);
    const sheetAsset = propAssetFixture();
    assert.equal(LibraryAssetSchema.safeParse({
      ...sheetAsset,
      propReconstruction: {
        views: { sheet: PROP_SHEET },
        detail: 'medium',
      },
    }).success, true);
    // 人物资产不得挂入道具重建来源（不借用人物 design 协议）。
    assert.equal(LibraryAssetSchema.safeParse({ ...sheetAsset, assetRole: 'person' }).success, false);
    assert.equal(LibraryAssetSchema.safeParse({ ...sheetAsset, assetRole: undefined }).success, false);
    // 旧素材（无 propReconstruction）继续合法。
    const { propReconstruction: _omit, ...legacy } = sheetAsset;
    assert.equal(LibraryAssetSchema.safeParse(legacy).success, true);
    // 不完整视图或非法求解结果被拒绝。
    assert.equal(LibraryAssetSchema.safeParse({
      ...sheetAsset,
      propReconstruction: { views: { front: PROP_FRONT, left: PROP_LEFT }, detail: 'high' },
    }).success, false);
    assert.equal(LibraryAssetSchema.safeParse({
      ...sheetAsset,
      propReconstruction: {
        views: { sheet: PROP_SHEET },
        detail: 'high',
        result: { src: PROP_RESULT_GLB, engine: 'visual-hull', triangles: 0, iou: { front: 1, left: 1, back: 1 }, warnings: [] },
      },
    }).success, false);
  });

  it('collects prop view images as media refs without treating GLB result as image', () => {
    const refs = collectProjectMediaRefs(propProject());
    const byKey = new Map(refs.map((ref) => [ref.kind + ':' + ref.id, ref]));
    for (const id of [PROP_FRONT, PROP_LEFT, PROP_BACK]) {
      assert.deepEqual(byKey.get('image:' + id)?.shots, [1]);
      assert.deepEqual(byKey.get('image:' + id)?.usages, ['reference']);
      assert.equal(refs.filter((ref) => ref.id === id).length, 1);
    }
    for (const glb of [PROP_GLB, PROP_RESULT_GLB]) {
      assert.equal(refs.some((ref) => ref.id === glb), false);
    }

    // sheet 形态也作为参考图收集。
    const sheetProject = ProjectSchema.parse({
      ...baseProject(),
      shots: [{
        ...baseProject().shots[0],
        cinema: {
          characterAsset: {
            ...propAssetFixture(),
            portrait: { id: PROP_SHEET, model: 'local' },
            propReconstruction: { views: { sheet: PROP_SHEET }, detail: 'low' },
          },
        },
      }],
    });
    const sheetRefs = collectProjectMediaRefs(sheetProject);
    assert.equal(sheetRefs.filter((ref) => ref.id === PROP_SHEET).length, 1);
  });

  it('clears stale reconstruction result when a matched prop view changes, keeping modelSrc and video refs', () => {
    const base = propProject();
    const project = ProjectSchema.parse({
      ...base,
      shots: [{
        ...base.shots[0],
        cinema: { ...base.shots[0].cinema, screenVideoId: VID_A },
      }],
    });
    const next = '93'.repeat(32);
    const oldResult = propAssetFixture().propReconstruction.result;

    const leftReplaced = replaceProjectMedia(project, 'image', PROP_LEFT, { id: next });
    const leftAsset = leftReplaced.shots[0].cinema?.characterAsset;
    if (leftAsset?.kind !== 'character') throw new Error('expected character asset');
    assert.equal(propViewsOf(leftAsset).left, next);
    assert.equal(propViewsOf(leftAsset).front, PROP_FRONT);
    assert.equal(propViewsOf(leftAsset).back, PROP_BACK);
    // 视图换成新哈希后旧求解结果必须清除，不能把旧 src/engine/IoU 当成新图已验证。
    const leftRecon = leftAsset.propReconstruction;
    assert.equal(leftRecon?.result, undefined);
    assert.equal(leftRecon && 'result' in leftRecon, false);
    assert.equal(leftRecon?.detail, 'high');
    // 旧模型与视频引用保留，替换参考图不破坏已完成的成片三维/视频画面。
    assert.equal(leftAsset.modelSrc, PROP_GLB);
    assert.equal(leftReplaced.shots[0].cinema?.screenVideoId, VID_A);
    assert.equal(leftReplaced.shots[0].motion?.trim?.src, VID_A);
    assert.equal(leftReplaced.shots[0].placed.image?.id, IMG_A);
    assert.equal(leftAsset.portrait?.id, PROP_FRONT);
    const leftTwin = leftReplaced.shots[0].cinema?.characterAssets?.[0];
    assert.equal(leftTwin?.kind, 'character');
    if (leftTwin?.kind !== 'character') throw new Error('expected character asset');
    assert.equal(leftTwin.propReconstruction?.result, undefined);
    assert.equal(leftTwin.modelSrc, PROP_GLB);
    assert.equal(ProjectSchema.safeParse(leftReplaced).success, true);

    const frontReplaced = replaceProjectMedia(project, 'image', PROP_FRONT, { id: next });
    const frontAsset = frontReplaced.shots[0].cinema?.characterAsset;
    if (frontAsset?.kind !== 'character') throw new Error('expected character asset');
    assert.equal(frontAsset.portrait?.id, next);
    assert.equal(propViewsOf(frontAsset).front, next);
    assert.equal(propViewsOf(frontAsset).left, PROP_LEFT);
    assert.equal(propViewsOf(frontAsset).back, PROP_BACK);
    assert.equal(frontAsset.propReconstruction?.result, undefined);
    assert.equal(frontAsset.propReconstruction?.detail, 'high');
    assert.equal(frontAsset.modelSrc, PROP_GLB);
    assert.equal(frontReplaced.shots[0].cinema?.screenVideoId, VID_A);
    assert.equal(frontReplaced.shots[0].motion?.trim?.src, VID_A);
    assert.equal(ProjectSchema.safeParse(frontReplaced).success, true);

    // 相同哈希替换与不相关图片替换都不丢既有求解指标。
    const sameHash = replaceProjectMedia(project, 'image', PROP_FRONT, { id: PROP_FRONT });
    assert.deepEqual(sameHash.shots[0].cinema?.characterAsset?.propReconstruction?.result, oldResult);
    assert.equal(ProjectSchema.safeParse(sameHash).success, true);
    const unrelated = replaceProjectMedia(project, 'image', IMG_A, { id: next });
    assert.deepEqual(unrelated.shots[0].cinema?.characterAsset?.propReconstruction?.result, oldResult);
    assert.equal(unrelated.shots[0].placed.image?.id, next);
    assert.equal(unrelated.shots[0].cinema?.screenVideoId, VID_A);
    assert.equal(ProjectSchema.safeParse(unrelated).success, true);

    // 结果是 GLB 摘要，图像替换不得改写 result.src 或 modelSrc。
    const glbUntouched = replaceProjectMedia(project, 'image', PROP_RESULT_GLB, { id: next });
    assert.deepEqual(glbUntouched.shots[0].cinema?.characterAsset, propAssetFixture());
    const modelUntouched = replaceProjectMedia(project, 'image', PROP_GLB, { id: next });
    assert.deepEqual(modelUntouched.shots[0].cinema?.characterAsset, propAssetFixture());

    const sheetAsset = {
      ...propAssetFixture(),
      portrait: { id: PROP_SHEET, model: 'local' },
      propReconstruction: { views: { sheet: PROP_SHEET }, result: oldResult, detail: 'low' as const },
    };
    const sheetBase = baseProject();
    const sheetProject = ProjectSchema.parse({
      ...sheetBase,
      shots: [{ ...sheetBase.shots[0], cinema: { characterAsset: sheetAsset } }],
    });
    const sheetReplaced = replaceProjectMedia(sheetProject, 'image', PROP_SHEET, { id: next });
    const nextSheet = sheetReplaced.shots[0].cinema?.characterAsset;
    if (nextSheet?.kind !== 'character') throw new Error('expected character asset');
    assert.equal(nextSheet.portrait?.id, next);
    assert.equal(propViewsOf(nextSheet).sheet, next);
    assert.equal(nextSheet.propReconstruction?.result, undefined);
    assert.equal(nextSheet.propReconstruction?.detail, 'low');
    assert.equal(nextSheet.modelSrc, PROP_GLB);
    assert.equal(ProjectSchema.safeParse(sheetReplaced).success, true);
    const sheetSame = replaceProjectMedia(sheetProject, 'image', PROP_SHEET, { id: PROP_SHEET });
    assert.deepEqual(sheetSame.shots[0].cinema?.characterAsset?.propReconstruction?.result, oldResult);
  });
});

const SCENE_REF = '61'.repeat(32);
const SCREEN_VID = '62'.repeat(32);
const CHAR_A_PORTRAIT = '71'.repeat(32);
const CHAR_A_SHEET = '72'.repeat(32);
const CHAR_B_PORTRAIT = '73'.repeat(32);
const CHAR_B_SHEET = '74'.repeat(32);
const SCENE_IMAGE = '75'.repeat(32);
const GLB_1 = 'f1'.repeat(32);
const GLB_2 = 'f2'.repeat(32);
const GLB_3 = 'f3'.repeat(32);
const GLB_4 = 'f4'.repeat(32);
const CHAR_A_ID = '5a110000-0000-4000-8000-000000000001';
const CHAR_B_ID = '5a110000-0000-4000-8000-000000000002';
const SCENE_ASSET_ID = '5a110000-0000-4000-8000-000000000003';
const ACTION_ASSET_ID = '5a110000-0000-4000-8000-000000000004';

function cinemaProject(): Project {
  const base = baseProject();
  const charA = {
    id: CHAR_A_ID,
    kind: 'character' as const,
    name: '阿焰',
    color: '#e44035',
    model: 'rock' as const,
    description: '橙红短发，黑色夹克',
    portrait: { id: CHAR_A_PORTRAIT, brief: '定妆图', model: 'local' },
    design: { sheet: CHAR_A_SHEET, look: 1, style: 'casual', src: GLB_1 },
    modelSrc: GLB_2,
  };
  const charB = {
    id: CHAR_B_ID,
    kind: 'character' as const,
    name: '青禾',
    color: '#34887c',
    model: 'folk' as const,
    description: '深色长辫，青绿长裙',
    portrait: { id: CHAR_B_PORTRAIT, brief: '定妆图', model: 'local' },
    design: { sheet: CHAR_B_SHEET, look: 2, style: 'robe' },
    modelSrc: GLB_3,
  };
  return ProjectSchema.parse({
    ...base,
    shots: [{
      ...base.shots[0],
      cinema: {
        reference: IMG_A,
        sceneReference: SCENE_REF,
        screenVideoId: SCREEN_VID,
        characterAsset: charA,
        characterAssets: [charA, charB],
        sceneAsset: {
          id: SCENE_ASSET_ID,
          kind: 'scene' as const,
          name: '江南渡口',
          color: '#a58663',
          model: 'dock' as const,
          description: '木桩在前，栈桥居中',
          image: { id: SCENE_IMAGE, brief: '场景图', model: 'local' },
          modelSrc: GLB_4,
        },
        actionAsset: {
          id: ACTION_ASSET_ID,
          kind: 'action' as const,
          name: '挥手',
          color: '#78c3d9',
          model: 'pose' as const,
          description: '举起右手轻挥',
        },
      },
    }],
  });
}

describe('project cinema media helpers', () => {
  it('collects cinema references and embedded asset media, deduplicating and ignoring UUID/GLB', () => {
    const refs = collectProjectMediaRefs(cinemaProject());
    const byKey = new Map(refs.map((ref) => [ref.kind + ':' + ref.id, ref]));

    // Same image in placed / motion / cinema.reference is deduplicated into one entry.
    assert.deepEqual(byKey.get('image:' + IMG_A)?.shots, [1]);
    assert.deepEqual([...(byKey.get('image:' + IMG_A)?.usages ?? [])].sort(), ['motion', 'reference', 'scene']);

    assert.deepEqual(byKey.get('image:' + SCENE_REF)?.shots, [1]);
    assert.deepEqual(byKey.get('image:' + SCENE_REF)?.usages, ['reference']);
    assert.deepEqual(byKey.get('video:' + SCREEN_VID)?.shots, [1]);
    assert.deepEqual(byKey.get('video:' + SCREEN_VID)?.usages, ['texture']);

    // characterAsset and characterAssets[0] are the same character; every media id appears once.
    for (const id of [CHAR_A_PORTRAIT, CHAR_A_SHEET, CHAR_B_PORTRAIT, CHAR_B_SHEET, SCENE_IMAGE]) {
      assert.equal(refs.filter((ref) => ref.id === id).length, 1);
      assert.deepEqual(byKey.get('image:' + id)?.shots, [1]);
      assert.deepEqual(byKey.get('image:' + id)?.usages, ['reference']);
    }
    assert.equal(refs.length, 12);

    // modelSrc / design.src are GLB digests and asset ids are UUIDs, neither is a media ref.
    for (const glb of [GLB_1, GLB_2, GLB_3, GLB_4]) {
      assert.equal(refs.some((ref) => ref.id === glb), false);
    }
    for (const assetId of [CHAR_A_ID, CHAR_B_ID, SCENE_ASSET_ID, ACTION_ASSET_ID]) {
      assert.equal(refs.some((ref) => ref.id === assetId), false);
    }
  });

  it('replaces cinema references and embedded asset media while preserving other fields', () => {
    const project = cinemaProject();
    const nextImage = '91'.repeat(32);
    const nextVideo = '92'.repeat(32);

    const sceneRefReplaced = replaceProjectMedia(project, 'image', SCENE_REF, { id: nextImage });
    assert.equal(sceneRefReplaced.shots[0].cinema?.sceneReference, nextImage);
    assert.equal(sceneRefReplaced.shots[0].cinema?.reference, IMG_A);
    assert.equal(sceneRefReplaced.shots[0].cinema?.screenVideoId, SCREEN_VID);
    assert.equal(ProjectSchema.safeParse(sceneRefReplaced).success, true);

    const portraitReplaced = replaceProjectMedia(project, 'image', CHAR_A_PORTRAIT, { id: nextImage });
    const charA = portraitReplaced.shots[0].cinema?.characterAsset;
    assert.equal(charA?.portrait?.id, nextImage);
    assert.equal(charA?.portrait?.brief, '定妆图');
    assert.equal(charA?.portrait?.model, 'local');
    assert.equal(charA?.design?.sheet, CHAR_A_SHEET);
    assert.equal(charA?.design?.src, GLB_1);
    assert.equal(charA?.modelSrc, GLB_2);
    assert.equal(portraitReplaced.shots[0].cinema?.characterAssets?.[0].portrait?.id, nextImage);
    assert.equal(portraitReplaced.shots[0].cinema?.characterAssets?.[1].portrait?.id, CHAR_B_PORTRAIT);
    assert.equal(portraitReplaced.shots[0].cinema?.sceneAsset?.image?.id, SCENE_IMAGE);
    assert.equal(ProjectSchema.safeParse(portraitReplaced).success, true);

    const sheetReplaced = replaceProjectMedia(project, 'image', CHAR_B_SHEET, { id: nextImage });
    const charB = sheetReplaced.shots[0].cinema?.characterAssets?.[1];
    assert.equal(charB?.design?.sheet, nextImage);
    assert.equal(charB?.design?.look, 2);
    assert.equal(charB?.design?.style, 'robe');
    assert.equal(charB?.portrait?.id, CHAR_B_PORTRAIT);
    assert.equal(sheetReplaced.shots[0].cinema?.characterAsset?.design?.sheet, CHAR_A_SHEET);
    assert.equal(ProjectSchema.safeParse(sheetReplaced).success, true);

    const sceneAssetReplaced = replaceProjectMedia(project, 'image', SCENE_IMAGE, { id: nextImage });
    const sceneAsset = sceneAssetReplaced.shots[0].cinema?.sceneAsset;
    assert.equal(sceneAsset?.image?.id, nextImage);
    assert.equal(sceneAsset?.image?.brief, '场景图');
    assert.equal(sceneAsset?.modelSrc, GLB_4);
    assert.equal(sceneAssetReplaced.shots[0].cinema?.sceneReference, SCENE_REF);
    assert.equal(ProjectSchema.safeParse(sceneAssetReplaced).success, true);

    const referenceReplaced = replaceProjectMedia(project, 'image', IMG_A, { id: nextImage });
    assert.equal(referenceReplaced.shots[0].cinema?.reference, nextImage);
    assert.equal(referenceReplaced.shots[0].placed.image?.id, nextImage);
    assert.equal(referenceReplaced.shots[0].motion?.layers?.[0].src, nextImage);
    assert.equal(referenceReplaced.shots[0].cinema?.sceneReference, SCENE_REF);
    assert.equal(ProjectSchema.safeParse(referenceReplaced).success, true);

    const videoReplaced = replaceProjectMedia(project, 'video', SCREEN_VID, { id: nextVideo });
    assert.equal(videoReplaced.shots[0].cinema?.screenVideoId, nextVideo);
    assert.equal(videoReplaced.shots[0].cinema?.reference, IMG_A);
    assert.equal(videoReplaced.shots[0].motion?.trim?.src, VID_A);
    assert.equal(ProjectSchema.safeParse(videoReplaced).success, true);

    // A 64-hex GLB digest in design.src must not be rewritten by an image replacement.
    const glbUntouched = replaceProjectMedia(project, 'image', GLB_1, { id: nextImage });
    assert.equal(glbUntouched.shots[0].cinema?.characterAsset?.design?.src, GLB_1);
    assert.equal(glbUntouched.shots[0].cinema?.characterAsset?.design?.sheet, CHAR_A_SHEET);
    assert.equal(ProjectSchema.safeParse(glbUntouched).success, true);
  });
});
