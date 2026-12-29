import assert from 'node:assert/strict';
import test from 'node:test';
import type { LibraryAsset } from '@vmaker/shared';
import {
  PROP_VIEW_SHEET_MAX_CHARS, isThreeViewReconstructedProp, propImageId, propSheetQualified, propViewsImageId,
} from './propReconstruction';

test('道具来源仅认 30 格结构设计稿 sheet：旧三文件不算合格结构稿，人物 design 不参与，模型须与完整结果一致', () => {
  const d = (c: string) => c.repeat(64);
  const legacyViews = { front: d('1'), left: d('2'), back: d('3') };
  const sheetViews = { sheet: d('1') };
  assert.equal(propViewsImageId(sheetViews), d('1'));
  assert.equal(propViewsImageId(legacyViews), d('1'), '旧三分图只读兼容可读编号');
  const base = {
    id: crypto.randomUUID(), kind: 'character' as const, name: '道具', description: '描述',
    color: '#9c8b76', model: 'young' as const, series: 's:x', detail: 'high' as const, assetRole: 'prop' as const,
  };
  const legacy: LibraryAsset = { ...base, portrait: { id: d('1') }, propReconstruction: { views: legacyViews, detail: 'high' } };
  assert.equal(propSheetQualified(legacy), false, '旧三文件不算合格结构稿');
  assert.equal(propSheetQualified(legacy, d('1')), false, '旧三文件即使编号匹配也不算合格结构稿');
  assert.equal(propImageId(legacy), d('1'), '旧数据仍可读展示图');
  const manual: LibraryAsset = { ...base, portrait: { id: d('1') }, propReconstruction: { views: sheetViews, detail: 'high' } };
  assert.equal(propImageId(manual), d('1'));
  assert.equal(propSheetQualified(manual), true);
  assert.equal(propSheetQualified(manual, d('1')), true);
  assert.equal(propSheetQualified(manual, d('5')), false);
  assert.equal(isThreeViewReconstructedProp(manual), false, '仅有 30 格稿来源尚无模型，不算已建模');
  const withModel: LibraryAsset = {
    ...manual, modelSrc: d('9'),
    propReconstruction: {
      views: sheetViews, detail: 'high',
      result: { src: d('9'), engine: 'visual-hull', triangles: 10, iou: { front: 1, left: 1, back: 1 }, warnings: [] },
    },
  };
  assert.equal(isThreeViewReconstructedProp(withModel), true);
  const stale: LibraryAsset = { ...withModel, modelSrc: d('8') };
  assert.equal(isThreeViewReconstructedProp(stale), false, '模型已替换但来源未更新不算结构稿建模');
  const legacyWithModel: LibraryAsset = {
    ...legacy, modelSrc: d('9'),
    propReconstruction: {
      views: legacyViews, detail: 'high',
      result: { src: d('9'), engine: 'visual-hull', triangles: 10, iou: { front: 1, left: 1, back: 1 }, warnings: [] },
    },
  };
  assert.equal(isThreeViewReconstructedProp(legacyWithModel), false, '旧三文件建模不算合格结构稿建模');
  const projectionOnly: LibraryAsset = { ...base, portrait: { id: d('1') }, modelSrc: d('8') };
  assert.equal(propSheetQualified(projectionOnly), false, '旧模型投影没有结构设计稿来源不算合格');
  assert.equal(isThreeViewReconstructedProp(projectionOnly), false, '旧模型投影不算结构稿建模');
  const legacyDesign: LibraryAsset = {
    ...base, portrait: { id: d('4') },
    design: { sheet: d('4'), look: 1, style: 'casual', detail: 'high', src: d('8') }, modelSrc: d('8'),
  };
  assert.equal(propSheetQualified(legacyDesign, d('4')), false);
  assert.equal(isThreeViewReconstructedProp(legacyDesign), false);
  assert.equal(PROP_VIEW_SHEET_MAX_CHARS, 1500);
});
