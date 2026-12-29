import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { assetLimits, builtinAssets, LibraryAssetSchema, makeProject, type CharacterDesign } from '@vmaker/shared';
import {
  briefProblem, LEGACY_SHEET_HEIGHT, LEGACY_SHEET_WIDTH, maxOutfit, normalizeOutfit, outfitChoices,
  preferredLayout, referenceBase64, SHEET_HEIGHT, SHEET_WIDTH, sheetSize, shortDescription,
} from './characterDesign';
import { previousEnding, sameAsset } from './cinemaPrompt';

const sheet = 'a'.repeat(64);
const design: CharacterDesign = { sheet, look: 1, style: 'robe' };

test('新建人物允许只提供文字、只提供图片或同时提供，不接受空输入和超长描述', () => {
  assert.ok(briefProblem('   '));
  assert.equal(briefProblem('青衣'), '');
  assert.equal(briefProblem('', 'data:image/jpeg;base64,/9j/'), '');
  assert.equal(briefProblem('青衣', 'data:image/jpeg;base64,/9j/'), '');
  assert.equal(briefProblem('青'.repeat(500)), '');
  assert.ok(briefProblem('青'.repeat(501), 'data:image/jpeg;base64,/9j/'));
});

test('参考图同时兼容裸 base64 与 data URL，未提供时不传，格式错误直接报错', () => {
  const raw = Buffer.from('fake-jpeg-bytes').toString('base64');
  assert.equal(referenceBase64(undefined), undefined);
  assert.equal(referenceBase64(raw), raw);
  assert.equal(referenceBase64(`data:image/jpeg;base64,${raw}`), raw);
  assert.equal(referenceBase64(`data:image/png;base64,${raw}`), raw);
  assert.equal(referenceBase64(`  data:image/jpeg;base64,${raw}\n`), raw);
  for (const bad of ['', '   ', 'not base64!', 'abc', 'data:image/jpeg,raw', 'data:text/plain;base64,/9j/', 'data:image/jpeg;base64,']) {
    assert.throws(() => referenceBase64(bad), /参考图数据格式无效/);
  }
});

test('完整人物描述留在设计图中，分镜描述折成单行，按字符上限截取并兼容纯参考图', () => {
  for (const brief of [undefined, '青衣\n\t束发' + '🌙'.repeat(60)]) {
    const current = { ...design, brief };
    const description = shortDescription(current);
    assert.ok(description && Array.from(description).length <= assetLimits.character);
    assert.doesNotMatch(description, /[\n\t]/);
    const asset = LibraryAssetSchema.parse({ ...builtinAssets[0], id: randomUUID(), design: current, description });
    assert.ok(asset.kind === 'character' && asset.design?.brief === brief);
  }
});

test('按参考图比例预选版式，108 格用 4096×3072，其余用 5120×3328', () => {
  assert.equal(preferredLayout(4096, 3072), 'legacy108');
  assert.equal(preferredLayout(1152, 864), 'legacy108');
  assert.equal(preferredLayout(5120, 3328), 'atlas126');
  assert.equal(preferredLayout(1920, 1080), 'atlas126');
  assert.equal(preferredLayout(0, 768), 'atlas126');
  assert.equal(preferredLayout(1024, 0), 'atlas126');
  assert.deepEqual([LEGACY_SHEET_WIDTH, LEGACY_SHEET_HEIGHT], [4096, 3072]);
  assert.deepEqual(sheetSize('legacy108'), { width: LEGACY_SHEET_WIDTH, height: LEGACY_SHEET_HEIGHT });
  assert.deepEqual(sheetSize('atlas126'), { width: SHEET_WIDTH, height: SHEET_HEIGHT });
  assert.deepEqual(sheetSize(), { width: SHEET_WIDTH, height: SHEET_HEIGHT });
});

test('服装编号按版式限制范围，旧 108 格最多 4 套，126 格最多 12 套', () => {
  assert.equal(maxOutfit('legacy108'), 4);
  assert.equal(maxOutfit('atlas126'), 12);
  assert.deepEqual(outfitChoices('legacy108').map(option => option.value), [0, 1, 2, 3, 4]);
  assert.deepEqual(outfitChoices('atlas126').map(option => option.value), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(normalizeOutfit('legacy108', 9), 4);
  assert.equal(normalizeOutfit('atlas126', 9), 9);
  assert.equal(normalizeOutfit('atlas126', 99), 12);
  for (const layout of ['legacy108', 'atlas126'] as const) {
    assert.equal(normalizeOutfit(layout, 0), 0);
    assert.equal(normalizeOutfit(layout, undefined), 0);
    assert.equal(normalizeOutfit(layout, -1), 0);
    assert.equal(normalizeOutfit(layout, 1.5), 0);
    assert.equal(normalizeOutfit(layout, Number.NaN), 0);
    assert.equal(normalizeOutfit(layout, Number.POSITIVE_INFINITY), 0);
  }
});

test('同名人物更换设计图、造型或模型后，不再沿用上一镜落点', () => {
  const characterAsset = { ...builtinAssets[0], id: randomUUID(), design };
  const shot = makeProject('渡口', '站定。').shots[0];
  shot.cinema = { characterAsset, end: '站定' };
  assert.equal(previousEnding({ characterAsset: structuredClone(characterAsset) }, shot), '站定');
  const changes: Partial<CharacterDesign>[] = [
    { sheet: 'b'.repeat(64) }, { look: 3 }, { style: 'casual' }, { src: 'c'.repeat(64) },
  ];
  for (const change of changes) {
    const next = { ...characterAsset, design: { ...design, ...change } };
    assert.equal(sameAsset(characterAsset, next), false);
    assert.equal(previousEnding({ characterAsset: next }, shot), undefined);
  }
});

test('全景人物更换版式或服装后，不再视为同一素材并重置上一镜落点', () => {
  const panoramic: CharacterDesign = { ...design, layout: 'atlas126', outfit: 3 };
  const characterAsset = { ...builtinAssets[0], id: randomUUID(), design: panoramic };
  const identical = { ...characterAsset, design: { ...panoramic } };
  assert.equal(sameAsset(characterAsset, identical), true);
  const shot = makeProject('渡口', '站定。').shots[0];
  shot.cinema = { characterAsset, end: '站定' };
  assert.equal(previousEnding({ characterAsset: identical }, shot), '站定');
  const changes: Partial<CharacterDesign>[] = [{ layout: 'legacy108', outfit: 0 }, { outfit: 4 }];
  for (const change of changes) {
    const next = { ...characterAsset, design: { ...panoramic, ...change } };
    assert.equal(sameAsset(characterAsset, next), false);
    assert.equal(previousEnding({ characterAsset: next }, shot), undefined);
  }
});
