import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DENSITY_BANDS,
  DEFAULT_DENSITY_DESIGN,
  AssemblyFitViewsRequestSchema,
  DensityDesignSchema,
  DensityDesignSelectionSchema,
  DensityGradeInputSchema,
  DensityGuideSchema,
  DensityProfileSchema,
  IndustrialAuditResultSchema,
  ModelDensityHintSchema,
  LibraryAssetSchema,
  ModelSpecSchema,
  densityTarget,
  gradeDensity,
  type DensityDesign,
  type DensityGradeInput,
  type DensityProfile,
} from './index';

const baseInput: DensityGradeInput = {
  sizeM: [0.3, 0.3, 0.3],
  shape: 'rounded_box',
  region: 'upper',
  roughness: 0.45,
  metalness: 0.1,
  colorDetail: 0.35,
  complexity: 0.45,
  fiber: false,
};
const design: DensityDesign = { ...DEFAULT_DENSITY_DESIGN };
const profile: DensityProfile = {
  version: 1,
  styleLabel: '工业版',
  materialLabel: '金属烤漆',
  formLabel: '圆角',
  roughness: 0.2,
  metalness: 0.65,
  clearcoat: 0.9,
  materialFactor: 1.6,
  formFactor: 1.2,
  styleFactor: 1,
  ratios: { low: 0.8, medium: 1.6, high: 6.4, ultra: 10 },
  detail: 'high',
  prompt: '工业版金属烤漆圆角产品：结构克制；细腻烤漆；圆角过渡',
};

test('densityDesign 默认值、目标与评分档位', () => {
  assert.deepEqual(DEFAULT_DENSITY_DESIGN, { style: 'industrial', shell: 'plastic', form: 'rounded', gloss: 'auto', color: 'auto' });
  assert.equal(densityTarget('cartoon'), 1);
  assert.equal(densityTarget('industrial'), 2);
  assert.equal(densityTarget('realistic'), 4);
  assert.deepEqual(DENSITY_BANDS.map((b) => [b.min, b.max]), [[0.2, 0.5], [0.5, 1.5], [1.5, 3], [3, 6], [6, 10]]);
  const g = gradeDensity(baseInput, design);
  assert.ok(g.reference >= 1.5 && g.reference <= 2.5, String(g.reference));
  assert.ok(g.band >= 1 && g.band <= 5);
  assert.ok(g.reference >= DENSITY_BANDS[g.band - 1]!.min && g.reference <= DENSITY_BANDS[g.band - 1]!.max);
  assert.match(g.form, /[\u4e00-\u9fff]/);
});

test('同形同色同光泽下材质、光泽、颜色、风格与形状参与参考值', () => {
  const plastic = gradeDensity(baseInput, design);
  const paint = gradeDensity(baseInput, { ...design, shell: 'paint' });
  assert.ok(paint.reference > plastic.reference, '金属烤漆应高于工程塑料');
  assert.ok(paint.materialFactor > plastic.materialFactor);

  const glossy = gradeDensity(baseInput, { ...design, gloss: 'glossy' });
  const satin = gradeDensity(baseInput, { ...design, gloss: 'satin' });
  const matte = gradeDensity(baseInput, { ...design, gloss: 'matte' });
  assert.ok(glossy.reference > satin.reference && satin.reference > matte.reference);
  const smooth = gradeDensity({ ...baseInput, roughness: 0.15 }, design);
  const rough = gradeDensity({ ...baseInput, roughness: 0.9 }, design);
  assert.ok(smooth.reference > rough.reference);

  const colorLow = gradeDensity({ ...baseInput, colorDetail: 0.1 }, design);
  const colorHigh = gradeDensity({ ...baseInput, colorDetail: 0.9 }, design);
  assert.ok(colorHigh.reference > colorLow.reference);
  const plain = gradeDensity(baseInput, { ...design, color: 'plain' });
  const split = gradeDensity(baseInput, { ...design, color: 'split' });
  const intricate = gradeDensity(baseInput, { ...design, color: 'intricate' });
  assert.ok(plain.reference < plastic.reference && plastic.reference < split.reference && split.reference < intricate.reference);

  const cartoon = gradeDensity(baseInput, { ...design, style: 'cartoon' });
  const realistic = gradeDensity(baseInput, { ...design, style: 'realistic' });
  assert.ok(cartoon.reference < plastic.reference && plastic.reference < realistic.reference);

  const sphere = gradeDensity({ ...baseInput, shape: 'sphere' }, design);
  const box = gradeDensity({ ...baseInput, shape: 'box' }, design);
  assert.notEqual(sphere.reference, box.reference);
  const slender = gradeDensity({ ...baseInput, sizeM: [0.1, 0.1, 1] }, design);
  assert.notEqual(slender.reference, plastic.reference);
  assert.notEqual(slender.form, plastic.form);
});

test('profile 新数据参与六因子且不重复乘系数，扁平先于细长检测', () => {
  const plainDesign = { ...design, shell: 'plastic', style: 'industrial' };
  const base = gradeDensity(baseInput, plainDesign);
  const withProfile = gradeDensity(baseInput, { ...design, profile });
  assert.ok(Math.abs(withProfile.materialFactor - 1.6 * (1 + 0.08 * baseInput.metalness)) < 1e-9);
  assert.ok(Math.abs(withProfile.shapeBase - 1.05 * profile.formFactor) < 1e-9, '体形系数只乘一次');
  assert.ok(withProfile.glossFactor > base.glossFactor, '烤漆清漆与低粗糙度提高光泽因子');
  assert.equal(withProfile.styleFactor, 1);
  const cartoonProfile = gradeDensity(baseInput, { ...design, profile: { ...profile, styleFactor: 0.5 } });
  assert.ok(cartoonProfile.reference < withProfile.reference);
  assert.ok(withProfile.reference <= 10);

  const flat = gradeDensity({ ...baseInput, sizeM: [0.08, 1, 1] }, design);
  assert.ok(flat.form.includes('扁平'), flat.form);
  assert.ok(!flat.form.includes('细长'), flat.form);
  const slender = gradeDensity({ ...baseInput, sizeM: [0.08, 0.08, 1] }, design);
  assert.ok(slender.form.includes('细长'), slender.form);
});

test('统一缩放不改变参考值，材质颜色选项只作用于 upper/base，边界封顶', () => {
  const unit = gradeDensity(baseInput, design);
  const scaled = gradeDensity({ ...baseInput, sizeM: [1.5, 1.5, 1.5] }, design);
  assert.ok(Math.abs(unit.reference - scaled.reference) < 1e-12);

  const paintBrush = gradeDensity({ ...baseInput, region: 'brush' }, { ...design, shell: 'paint', color: 'intricate', profile });
  const plasticBrush = gradeDensity({ ...baseInput, region: 'brush' }, { ...design, profile });
  assert.equal(paintBrush.reference, plasticBrush.reference, '非 upper/base 不受材质与颜色选项影响');

  const min = gradeDensity({ ...baseInput, complexity: 0, colorDetail: 0, roughness: 1 }, { ...design, style: 'cartoon', shell: 'plastic', gloss: 'matte', color: 'plain' });
  const max = gradeDensity({ ...baseInput, complexity: 1, colorDetail: 1, roughness: 0, metalness: 1, fiber: true }, { ...design, style: 'realistic', shell: 'paint', gloss: 'glossy', color: 'intricate', profile });
  assert.ok(min.reference >= 0.2 && min.band >= 1);
  assert.ok(max.reference <= 10 && max.band === 5);
});

test('严格校验、禁止客户端提交 profile 与旧请求兼容', () => {
  assert.equal(DensityDesignSchema.safeParse({ ...design, extra: 1 }).success, false);
  assert.equal(DensityDesignSchema.safeParse({ ...design, form: '' }).success, false);
  assert.ok(DensityDesignSchema.safeParse({ ...design, shell: 'brushed_metal', form: '复合曲面' }).success);
  assert.ok(DensityProfileSchema.safeParse(profile).success);
  assert.ok(!DensityProfileSchema.safeParse({ ...profile, prompt: '字'.repeat(87) }).success);
  assert.ok(DensityDesignSelectionSchema.safeParse(design).success);
  assert.ok(!DensityDesignSelectionSchema.safeParse({ ...design, profile }).success);
  assert.equal(DensityGradeInputSchema.safeParse({ ...baseInput, colorDetail: 1.1 }).success, false);
  assert.equal(DensityGradeInputSchema.safeParse({ ...baseInput, region: 'top' }).success, false);
  assert.equal(DensityGradeInputSchema.safeParse({ ...baseInput, sizeM: [0, 1, 1] }).success, false);

  const hint = { subjectPixels: 100, pixels: 40, complexity: 0.4, region: 'base' as const };
  assert.ok(ModelDensityHintSchema.safeParse(hint).success);
  assert.ok(ModelDensityHintSchema.safeParse({ ...hint, colorDetail: 0.6 }).success);
  assert.ok(!ModelDensityHintSchema.safeParse({ ...hint, colorDetail: 1.2 }).success);
  const part = { name: '外壳', shape: 'box', color: '#ffffff', position: [0, 0, 0], size: [1, 1, 1], rotation: [0, 0, 0] };
  assert.ok(ModelSpecSchema.safeParse({ parts: [part] }).success, '旧规格不带 densityDesign');
  assert.ok(ModelSpecSchema.safeParse({ parts: [part], densityDesign: design }).success);
  assert.ok(ModelSpecSchema.safeParse({ parts: [part], densityDesign: { ...design, profile } }).success, '服务端写入的快照可校验');
  assert.ok(!ModelSpecSchema.safeParse({ parts: [part], densityDesign: { ...design, extra: 1 } }).success);

  const viewsBase = {
    name: '道具', views: { sheet: 'a'.repeat(64) }, heightM: 1,
    source: 'views' as const, detail: 'high',
  };
  assert.ok(AssemblyFitViewsRequestSchema.safeParse({ ...viewsBase, densityDesign: design }).success, '各精细度均允许设计');
  assert.ok(AssemblyFitViewsRequestSchema.safeParse({ ...viewsBase, detail: 'low', densityDesign: design }).success);
  assert.ok(!AssemblyFitViewsRequestSchema.safeParse({ ...viewsBase, densityDesign: { ...design, profile } }).success, '禁止客户端塞 profile');
  assert.ok(AssemblyFitViewsRequestSchema.safeParse({ ...viewsBase, detail: 'ultra' }).success);

  const propAsset = {
    id: '5a110000-0000-4000-8000-000000000001', kind: 'character' as const, name: '道具',
    model: 'old' as const, color: '#aa6633', description: '测试道具', assetRole: 'prop' as const,
  };
  assert.ok(LibraryAssetSchema.safeParse(propAsset).success, '旧道具无选型字段继续兼容');
  const savedProp = LibraryAssetSchema.parse({ ...propAsset, densitySelection: design });
  assert.equal(savedProp.kind === 'character' ? savedProp.densitySelection?.style : undefined, design.style);
  assert.ok(!LibraryAssetSchema.safeParse({ ...propAsset, densitySelection: { ...design, profile } }).success, '选型不得持久化 profile');
  assert.ok(!LibraryAssetSchema.safeParse({ ...propAsset, densitySelection: { ...design, prompt: profile.prompt } }).success, '选型不得持久化外部提示词');
  assert.ok(!LibraryAssetSchema.safeParse({ ...propAsset, assetRole: 'person', densitySelection: design }).success, '仅道具可保存选型');
  assert.ok(LibraryAssetSchema.safeParse({ ...propAsset, assetRole: 'person' }).success, '人物无选型字段保持兼容');

  const constructorShape = gradeDensity({ ...baseInput, shape: 'constructor' }, design);
  assert.equal(constructorShape.form.startsWith('异形体'), true, '原型链键不误取形状');
  const toStringShape = gradeDensity({ ...baseInput, shape: 'toString' }, design);
  assert.equal(toStringShape.form.startsWith('异形体'), true);
  const lowRatioProfile = { ...profile, detail: 'high' as const, ratios: { ...profile.ratios, high: 2 } };
  const proportionalProfile = gradeDensity({ ...baseInput, sizeM: [0.1, 0.1, 1] }, { ...design, profile: lowRatioProfile });
  const cubeProfile = gradeDensity(baseInput, { ...design, profile: lowRatioProfile });
  assert.ok(proportionalProfile.shapeBase > cubeProfile.shapeBase, 'profile 模式仍让实测比例参与 shapeBase');
  assert.ok(proportionalProfile.reference > cubeProfile.reference);
  const highProfile = { ...profile, detail: 'high' as const, ratios: { ...profile.ratios, high: 4 } };
  const mediumProfile = { ...profile, detail: 'medium' as const, ratios: { ...profile.ratios, medium: 1 } };
  const highGrade = gradeDensity(baseInput, { ...design, profile: highProfile });
  const mediumGrade = gradeDensity(baseInput, { ...design, profile: mediumProfile });
  assert.ok(highGrade.reference > mediumGrade.reference, '同组合高档参考高于一般档');
  const guide = {
    version: 1,
    design: { ...design, profile },
    items: [{ name: '外壳', instances: 1, pixels: 100, triangles: 200, input: baseInput }],
  };
  assert.ok(DensityGuideSchema.safeParse(guide).success);
  assert.ok(!DensityGuideSchema.safeParse({ ...guide, version: 2 }).success);
  assert.ok(!DensityGuideSchema.safeParse({ ...guide, items: [guide.items[0], guide.items[0]] }).success);
  assert.ok(!DensityGuideSchema.safeParse({ ...guide, extra: true }).success);

  const audit = {
    schema: 'vmaker.industrial-audit.v1',
    sheet: 'a'.repeat(64), src: 'b'.repeat(64), heightM: 1,
    subjectPixels: 1000, validTriangles: 2000, degenerateTriangles: 0,
    sizeM: [0.3, 1, 0.2] as [number, number, number],
    iou: { front: 0.7, left: 0.7, back: 0.7 },
    rotors: [], warnings: [], ratio: 2, heightErrorMm: 0, reviewRequired: true as const,
  };
  assert.ok(IndustrialAuditResultSchema.safeParse(audit).success, '旧结果不带 densityGuide');
  assert.ok(IndustrialAuditResultSchema.safeParse({ ...audit, densityGuide: guide }).success);
  assert.ok(!IndustrialAuditResultSchema.safeParse({ ...audit, densityGuide: { ...guide, design: { ...design, profile: { ...profile, ratios: { low: 0, medium: 1, high: 2, ultra: 3 } } } } }).success);
});
