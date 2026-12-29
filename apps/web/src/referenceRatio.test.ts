import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatFacesPerPixel,
  polygonReferenceRegion,
  REFERENCE_POLYGON_MAX_POINTS,
  REFERENCE_REGION_MAX_PIXELS,
  referenceRatio,
  selectReferenceRegion,
} from './referenceRatio';
import { measureProjection, type ProjectionPartResult, type ProjectionScene } from './projectionMetrics';

function solid(width: number, height: number, rgba: [number, number, number, number]): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) out.set(rgba, i * 4);
  return out;
}

function setPixel(data: Uint8ClampedArray, width: number, x: number, y: number, rgba: [number, number, number, number]) {
  data.set(rgba, (y * width + x) * 4);
}

function makePart(index: number, validTriangles: number, extra: Partial<ProjectionPartResult> = {}): ProjectionPartResult {
  return {
    index,
    name: '部件 ' + index,
    triangles: validTriangles,
    validTriangles,
    visibleFaces: 0,
    visiblePixels: 0,
    visible: false,
    facesPer10kPixels: null,
    pixelShare: 0,
    ...extra,
  };
}

test('原始图像点击色彩连通区域：排除透明、按容差包含、只取 4 邻域连通块', () => {
  const red: [number, number, number, number] = [200, 10, 10, 255];
  const transparentRed: [number, number, number, number] = [200, 10, 10, 0];
  const width = 4;
  const height = 3;
  const image = solid(width, height, [0, 0, 0, 0]);
  // 上方 3 个连通红像素；右侧被透明红像素隔开，不连通。
  setPixel(image, width, 0, 0, red);
  setPixel(image, width, 1, 0, red);
  setPixel(image, width, 2, 0, red);
  setPixel(image, width, 2, 1, transparentRed);
  setPixel(image, width, 2, 2, red);
  setPixel(image, width, 0, 1, [210, 20, 20, 255]);

  const fromSeed = selectReferenceRegion(image, width, height, 0, 0, 0);
  assert.equal(fromSeed.mask.length, width * height);
  assert.equal(fromSeed.pixels, 3);
  assert.deepEqual(Array.from(fromSeed.mask), [
    1, 1, 1, 0,
    0, 0, 0, 0,
    0, 0, 0, 0,
  ]);

  const fromTolerant = selectReferenceRegion(image, width, height, 0, 0, 10);
  assert.equal(fromTolerant.pixels, 4, '容差 10 纳入 (0,1) 的通道差 10 像素');
  assert.equal(fromTolerant.mask[0 * width + 1], 1);
  assert.equal(fromTolerant.mask[1 * width + 0], 1);

  const exactGap = selectReferenceRegion(image, width, height, 2, 0, 255);
  assert.equal(exactGap.pixels, 4, '即使容差最大，透明红像素也不入选，不连通到下方红块');
  assert.equal(exactGap.mask[2 * width + 2], 0);

  const transparentSeed = selectReferenceRegion(image, width, height, 2, 1, 255);
  assert.equal(transparentSeed.pixels, 0);
  assert.ok(transparentSeed.mask.every(value => value === 0));
});

test('容差按 RGB 最大通道差限制在 0..255，负值/非有限值按 0，越界与空白不报错', () => {
  const width = 3;
  const height = 1;
  const image = solid(width, height, [100, 100, 100, 255]);
  setPixel(image, width, 1, 0, [110, 100, 100, 255]);
  setPixel(image, width, 2, 0, [125, 100, 100, 255]);

  assert.equal(selectReferenceRegion(image, width, height, 0, 0, 0).pixels, 1);
  assert.equal(selectReferenceRegion(image, width, height, 0, 0, 10).pixels, 2);
  assert.equal(selectReferenceRegion(image, width, height, 0, 0, 24).pixels, 2);
  assert.equal(selectReferenceRegion(image, width, height, 0, 0, 25).pixels, 3);
  assert.equal(selectReferenceRegion(image, width, height, 0, 0, 999).pixels, 3, '超过 255 限制为 255');
  assert.equal(selectReferenceRegion(image, width, height, 0, 0, -5).pixels, 1, '负容差限制为 0');
  assert.equal(selectReferenceRegion(image, width, height, 0, 0, Number.NaN).pixels, 1);

  const outside = selectReferenceRegion(image, width, height, 3, 0, 255);
  assert.equal(outside.pixels, 0);
  assert.ok(outside.mask.every(value => value === 0));
  const negative = selectReferenceRegion(image, width, height, -1, 0, 255);
  assert.equal(negative.pixels, 0);

  const blank = selectReferenceRegion(new Uint8ClampedArray(width * height * 4), width, height, 0, 0, 255);
  assert.equal(blank.pixels, 0);
  assert.ok(blank.mask.every(value => value === 0));

  const degenerate = selectReferenceRegion(new Uint8ClampedArray(0), 0, 5, 0, 0, 0);
  assert.equal(degenerate.mask.length, 0);
  assert.equal(degenerate.pixels, 0);

  assert.throws(() => selectReferenceRegion(new Uint8ClampedArray(4), 2, 2, 0, 0, 0), /长度不足/);
  assert.throws(
    () => selectReferenceRegion(new Uint8ClampedArray(4), REFERENCE_REGION_MAX_PIXELS + 1, 1, 0, 0, 0),
    /内存上限/,
  );
});

test('原始像素面积放大 4 倍的同一映射：区域像素 ×4，面素比 F÷P ÷4，每面像素 ×4', () => {
  const red: [number, number, number, number] = [40, 180, 90, 255];
  const clear: [number, number, number, number] = [0, 0, 0, 0];
  const base = solid(2, 2, clear);
  setPixel(base, 2, 0, 0, red);
  setPixel(base, 2, 1, 0, red);
  setPixel(base, 2, 0, 1, red);
  const baseRegion = selectReferenceRegion(base, 2, 2, 0, 0, 0);
  assert.equal(baseRegion.pixels, 3);

  // 2×2 放大为 4×4，每个原始像素对应 2×2 块，区域面积正好 4 倍。
  const scaled = solid(4, 4, clear);
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 2; x++) {
      if (baseRegion.mask[y * 2 + x] !== 1) continue;
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) setPixel(scaled, 4, x * 2 + dx, y * 2 + dy, red);
      }
    }
  }
  const scaledRegion = selectReferenceRegion(scaled, 4, 4, 0, 0, 0);
  assert.equal(scaledRegion.pixels, baseRegion.pixels * 4);

  const parts = [makePart(0, 50), makePart(1, 30)];
  const baseRatio = referenceRatio(baseRegion.pixels, parts);
  const scaledRatio = referenceRatio(scaledRegion.pixels, parts);
  assert.equal(baseRatio.faces, 80);
  assert.equal(scaledRatio.faces, 80, '同一部件映射，面数不随参考图像素变化');
  assert.ok(baseRatio.facesPerPixel !== null && scaledRatio.facesPerPixel !== null);
  assert.ok(baseRatio.pixelsPerFace !== null && scaledRatio.pixelsPerFace !== null);
  assert.ok(baseRatio.facesPer10k !== null && scaledRatio.facesPer10k !== null);
  assert.ok(Math.abs(scaledRatio.facesPerPixel - baseRatio.facesPerPixel / 4) < 1e-9);
  assert.ok(Math.abs(scaledRatio.pixelsPerFace - baseRatio.pixelsPerFace * 4) < 1e-9);
  assert.ok(Math.abs(scaledRatio.facesPer10k - baseRatio.facesPer10k / 4) < 1e-9);
  assert.ok(Math.abs(baseRatio.facesPerPixel * baseRatio.pixelsPerFace - 1) < 1e-9);
});

test('原生像素中心点多边形：矩形、整图、三角形、裁剪与退化/非有限点', () => {
  const rect = polygonReferenceRegion(4, 4, [
    { x: 1, y: 1 }, { x: 3, y: 1 }, { x: 3, y: 3 }, { x: 1, y: 3 },
  ]);
  assert.equal(rect.pixels, 4);
  assert.equal(rect.mask.length, 16);
  const selected: Array<[number, number]> = [];
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      if (rect.mask[y * 4 + x] === 1) selected.push([x, y]);
    }
  }
  assert.deepEqual(selected, [[1, 1], [2, 1], [1, 2], [2, 2]]);

  const full = polygonReferenceRegion(4, 3, [
    { x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 3 }, { x: 0, y: 3 },
  ]);
  assert.equal(full.pixels, 12);
  assert.ok(full.mask.every(value => value === 1));

  const triangle = polygonReferenceRegion(4, 4, [
    { x: 0, y: 0 }, { x: 4, y: 0 }, { x: 0, y: 4 },
  ]);
  assert.equal(triangle.pixels, 6, '像素中心 (px+0.5, py+0.5) 落在三角形内部的数量');

  const clipped = polygonReferenceRegion(4, 4, [
    { x: -5, y: -5 }, { x: 2, y: -5 }, { x: 2, y: 2 }, { x: -5, y: 2 },
  ]);
  assert.equal(clipped.pixels, 4);

  const empty = polygonReferenceRegion(4, 4, []);
  assert.equal(empty.pixels, 0);
  assert.ok(empty.mask.every(value => value === 0));
  const twoPoints = polygonReferenceRegion(4, 4, [{ x: 0, y: 0 }, { x: 4, y: 4 }]);
  assert.equal(twoPoints.pixels, 0);
  const collinear = polygonReferenceRegion(4, 4, [{ x: 0, y: 0 }, { x: 2, y: 2 }, { x: 4, y: 4 }]);
  assert.equal(collinear.pixels, 0);
  assert.ok(collinear.mask.every(value => value === 0));
  const nonFinite = polygonReferenceRegion(4, 4, [
    { x: 0, y: 0 }, { x: Number.NaN, y: 2 }, { x: 4, y: 4 },
  ]);
  assert.equal(nonFinite.pixels, 0);
  const degenerateDims = polygonReferenceRegion(0, 4, [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }]);
  assert.equal(degenerateDims.mask.length, 0);

  assert.throws(
    () => polygonReferenceRegion(REFERENCE_REGION_MAX_PIXELS + 1, 1, [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }]),
    /内存上限/,
  );
});

test('多边形圈选传入 rgba 时与颜色连通一致剔除 alpha=0 透明像素', () => {
  const width = 4;
  const height = 2;
  const points = [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 2 }, { x: 0, y: 2 }];
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = 200; rgba[o + 1] = 30; rgba[o + 2] = 30;
      rgba[o + 3] = x === 1 ? 0 : 255;
    }
  }
  const masked = polygonReferenceRegion(width, height, points, rgba);
  assert.equal(masked.pixels, 6, '每行 4 像素中第 2 列透明，只计 3 像素 × 2 行');
  for (let y = 0; y < height; y++) {
    assert.equal(masked.mask[y * width + 1], 0, '透明列不入选');
    assert.equal(masked.mask[y * width + 0], 1);
    assert.equal(masked.mask[y * width + 2], 1);
    assert.equal(masked.mask[y * width + 3], 1);
  }
  const unmasked = polygonReferenceRegion(width, height, points);
  assert.equal(unmasked.pixels, 8, '不传 rgba 时保留纯几何中心判定');
  const allTransparent = new Uint8ClampedArray(width * height * 4);
  assert.equal(polygonReferenceRegion(width, height, points, allTransparent).pixels, 0);
  assert.throws(() => polygonReferenceRegion(width, height, points, new Uint8ClampedArray(4)), /长度不足/);
});

test('多边形顶点数受上限保护；16 MP 与 12–16 MP 区域可计算', () => {
  const tooMany = Array.from({ length: REFERENCE_POLYGON_MAX_POINTS + 1 }, (_, i) => ({ x: i % 4, y: i % 4 }));
  assert.throws(() => polygonReferenceRegion(4, 4, tooMany), /顶点超过上限/);
  const atLimit = Array.from({ length: REFERENCE_POLYGON_MAX_POINTS }, () => ({ x: 0, y: 0 }));
  atLimit[0] = { x: 0, y: 0 };
  atLimit[1] = { x: 4, y: 0 };
  atLimit[2] = { x: 0, y: 4 };
  assert.equal(polygonReferenceRegion(4, 4, atLimit).pixels, 6, '达到上限的重复点不放大选区');

  assert.equal(REFERENCE_REGION_MAX_PIXELS, 16 * 1024 * 1024);
  const width = 12_000_001;
  const total = width;
  const rgba = new Uint8ClampedArray(total * 4);
  rgba.fill(255);
  const region = selectReferenceRegion(rgba, width, 1, 0, 0, 0);
  assert.equal(region.pixels, width, '略高于旧 12M 上限的 1 行图可完整选取');
  assert.equal(region.mask.length, total);
});

test('面素比 F÷P 按部件序号去重累加整件有效面（含背面），0 像素或无对应不报假分', () => {
  const parts = [
    makePart(0, 120, { visibleFaces: 2, visiblePixels: 10, visible: true }),
    makePart(1, 80),
  ];
  const ratio = referenceRatio(1000, parts);
  assert.equal(ratio.faces, 200, '累加 validTriangles 而非 visibleFaces');
  assert.equal(ratio.facesPerPixel, 0.2, '面素比 = 有效面 F ÷ 原图像素 P');
  assert.equal(ratio.pixelsPerFace, 5);
  assert.equal(ratio.facesPer10k, 2000);

  const deduped = referenceRatio(1000, [makePart(0, 120), makePart(0, 120), makePart(1, 80), makePart(2, 0)]);
  assert.equal(deduped.faces, 200, '同一部件序号只计一次，零有效面部件不加面');
  assert.equal(deduped.facesPerPixel, 0.2);
  assert.equal(deduped.pixelsPerFace, 5);

  const noPixels = referenceRatio(0, parts);
  assert.equal(noPixels.faces, 200);
  assert.equal(noPixels.facesPerPixel, null);
  assert.equal(noPixels.pixelsPerFace, null);
  assert.equal(noPixels.facesPer10k, null);

  const noParts = referenceRatio(1000, []);
  assert.deepEqual(noParts, { faces: 0, facesPerPixel: null, pixelsPerFace: null, facesPer10k: null });
  const zeroFaces = referenceRatio(1000, [makePart(0, 0)]);
  assert.equal(zeroFaces.faces, 0);
  assert.equal(zeroFaces.facesPerPixel, null);
  assert.equal(zeroFaces.pixelsPerFace, null);
  assert.equal(zeroFaces.facesPer10k, null);
  const negativePixels = referenceRatio(-10, parts);
  assert.equal(negativePixels.facesPerPixel, null);
  assert.equal(negativePixels.pixelsPerFace, null);
  assert.equal(referenceRatio(Number.NaN, parts).facesPer10k, null);
});

test('面素比格式化至少保留 4 位小数，极小值不四舍五入成 0', () => {
  assert.equal(formatFacesPerPixel(null), '—');
  assert.equal(formatFacesPerPixel(undefined), '—');
  assert.equal(formatFacesPerPixel(Number.NaN), '—');
  assert.equal(formatFacesPerPixel(0), '0.0000');
  assert.equal(formatFacesPerPixel(-0), '0.0000');
  assert.equal(formatFacesPerPixel(2), '2.0000');
  assert.equal(formatFacesPerPixel(0.5), '0.5000');
  assert.equal(formatFacesPerPixel(0.005), '0.005000');
  assert.equal(formatFacesPerPixel(2 / 600), '0.003333');
  assert.equal(formatFacesPerPixel(2 / 8100), '0.0002469');
});

test('投影 partIds 与参考区域映射：背景 0，部件 index+1，区域对应整件面数', () => {
  const scene = {
    positions: new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]),
    indices: new Uint32Array([0, 2, 1, 0, 3, 2]),
    facePart: new Uint32Array([0, 0]),
    referenced: new Uint8Array([1, 1, 1, 1]),
    parts: [{ name: '面板', triangles: 2, validTriangles: 2 }],
    bounds: { min: [-1, -1, 0], max: [1, 1, 0], size: [2, 2, 0] },
    summary: {} as ProjectionScene['summary'],
  } satisfies ProjectionScene;
  const result = measureProjection(scene, { aspect: 1, maxDimension: 100 });
  const front = result.views.find(view => view.id === 'front')!;

  // 100×100、padding 0.05 时正面方块覆盖 x/y 5..94 共 90×90 = 8100 像素。
  const image = solid(100, 100, [0, 0, 0, 0]);
  for (let y = 5; y < 95; y++) {
    for (let x = 5; x < 95; x++) setPixel(image, 100, x, y, [220, 40, 40, 255]);
  }
  const region = selectReferenceRegion(image, 100, 100, 5, 5, 0);
  assert.equal(region.pixels, 8100);

  const usedPartIndexes = new Set<number>();
  for (let i = 0; i < region.mask.length; i++) {
    if (region.mask[i] !== 1) continue;
    const id = front.preview.partIds[i]!;
    assert.ok(id > 0, '选区内每个像素都映射到已绘制部件');
    usedPartIndexes.add(id - 1);
  }
  assert.deepEqual([...usedPartIndexes], [0]);
  assert.equal(front.preview.partIds[0], 0, '选区外背景为 0');
  const matched = front.parts.filter(part => usedPartIndexes.has(part.index));
  const ratio = referenceRatio(region.pixels, matched);
  assert.equal(ratio.faces, 2);
  assert.equal(ratio.facesPerPixel, 2 / 8100);
  assert.equal(ratio.pixelsPerFace, 8100 / 2);
  assert.equal(ratio.facesPer10k, (2 / 8100) * 10000);
});
