/**
 * 形状（体形）+ 质感 → 面素比分档参考值。纯函数、无外部依赖，网页、服务端与 Three 共用。
 * 单组选型快照 profile 由服务端从 SQLite 密度库查询后写入；参考值是几何目标建议，不是物理定律。
 */

export type DensityDetail = 'low' | 'medium' | 'high' | 'ultra';
export type DensityRatios = { low: number; medium: number; high: number; ultra: number };

export type DensityProfile = {
  version: number;
  styleLabel: string;
  materialLabel: string;
  formLabel: string;
  roughness: number;
  metalness: number;
  clearcoat: number;
  materialFactor: number;
  formFactor: number;
  styleFactor: number;
  ratios: DensityRatios;
  detail: DensityDetail;
  prompt: string;
};

export type DensityDesign = {
  style: string;
  shell: string;
  form: string;
  gloss: 'auto' | 'matte' | 'satin' | 'glossy';
  color: 'auto' | 'plain' | 'split' | 'intricate';
  profile?: DensityProfile;
};

export const DEFAULT_DENSITY_DESIGN: DensityDesign = {
  style: 'industrial',
  shell: 'plastic',
  form: 'rounded',
  gloss: 'auto',
  color: 'auto',
};

/** 造型风格的整体面素比目标（均值建议值）：卡通 1、工业 2、真人 4。 */
export function densityTarget(style: string): number {
  if (style === 'cartoon') return 1;
  if (style === 'realistic') return 4;
  return 2;
}

export type DensityRegion = 'upper' | 'base' | 'wheel' | 'brush' | 'other';

export type DensityGradeInput = {
  /** 世界尺寸 [X 宽, Y 高, Z 长]，单位米。 */
  sizeM: [number, number, number];
  shape: string;
  region: DensityRegion;
  /** 最终有效 PBR 粗糙度 0..1。 */
  roughness: number;
  /** 最终有效 PBR 金属度 0..1。 */
  metalness: number;
  /** 整合原图色彩证据后的颜色细节 0..1。 */
  colorDetail: number;
  /** 原图亮度细节 0..1。 */
  complexity: number;
  fiber: boolean;
};

export type DensityGrade = {
  form: string;
  shapeBase: number;
  materialFactor: number;
  glossFactor: number;
  colorFactor: number;
  detailFactor: number;
  styleFactor: number;
  reference: number;
  band: number;
};

export const DENSITY_BANDS: ReadonlyArray<{ min: number; max: number; label: string }> = [
  { min: 0.2, max: 0.5, label: '极简' },
  { min: 0.5, max: 1.5, label: '轻量' },
  { min: 1.5, max: 3, label: '标准' },
  { min: 3, max: 6, label: '精细' },
  { min: 6, max: 10, label: '高密' },
];

export const DENSITY_REFERENCE_MIN = 0.2;
export const DENSITY_REFERENCE_MAX = 10;

const clamp = (value: number, min: number, max: number): number =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;

const unit = (value: number): number => clamp(value, 0, 1);

const SHAPE_PROFILES: Record<string, { base: number; label: string }> = {
  box: { base: 0.95, label: '方盒' },
  sphere: { base: 1.15, label: '球体' },
  cylinder: { base: 1.0, label: '圆柱' },
  cone: { base: 0.9, label: '锥体' },
  torus: { base: 1.25, label: '环体' },
  rounded_box: { base: 1.05, label: '圆角盒' },
  lathe: { base: 1.2, label: '车削体' },
  extrude: { base: 1.0, label: '拉伸体' },
  tube: { base: 1.1, label: '管体' },
};

function proportions(sizeM: [number, number, number]): { form: string; factor: number } {
  const dims = sizeM.map((value) => (Number.isFinite(value) && value > 0 ? value : 1)).sort((a, b) => a - b);
  const [small, mid, large] = dims as [number, number, number];
  const stretch = large / small;
  const slab = small / mid;
  // 扁平体先于细长检测，避免薄板被长宽比误判为细长。
  const form = slab <= 0.45 ? '扁平' : stretch >= 2.2 ? '细长' : stretch <= 1.3 ? '等轴' : '匀称';
  const factor = clamp(1 + 0.1 * Math.log2(stretch) + 0.05 * (1 - mid / large) + (slab <= 0.45 ? 0.06 : 0), 0.88, 1.35);
  return { form, factor };
}

function styleFactorOf(style: string): number {
  if (style === 'cartoon') return 0.5;
  if (style === 'realistic') return 2;
  return 1;
}

function glossFactorOf(roughness: number, gloss: DensityDesign['gloss'], clearcoat = 0): number {
  const mapped = gloss === 'matte' ? 0.8 : gloss === 'satin' ? 0.48 : gloss === 'glossy' ? 0.16 : undefined;
  const effective = mapped === undefined ? unit(roughness) : unit(0.65 * mapped + 0.35 * unit(roughness));
  return clamp((0.95 + 0.6 * (1 - effective)) * (1 + 0.08 * unit(clearcoat)), 0.9, 1.8);
}

function colorFactorOf(colorDetail: number, option: DensityDesign['color']): number {
  const optionFactor = option === 'plain' ? 0.92 : option === 'split' ? 1.1 : option === 'intricate' ? 1.22 : 1;
  return (0.9 + 0.5 * unit(colorDetail)) * optionFactor;
}

function bandOf(reference: number): number {
  const thresholds = [0.5, 1.5, 3, 6];
  let band = 1;
  for (const threshold of thresholds) {
    if (reference >= threshold) band += 1;
  }
  return band;
}

/**
 * 六个可解释因子相乘，profile 存在时直接使用服务端快照中的体形/材质/风格系数与光泽参数，
 * 不重复乘比例或材质系数：
 * - shapeBase：形状复杂度 × 体形系数（无 profile 时退回长宽高比例）
 * - materialFactor：外壳材质系数与最终金属度（只作用于 upper/base）
 * - glossFactor：光泽档位、最终粗糙度与清漆影响
 * - colorFactor：颜色变化证据与色彩选项（只作用于 upper/base）
 * - detailFactor：原图亮度细节与纤维/刷毛细节
 * - styleFactor：造型风格（全体生效）
 */
export function gradeDensity(input: DensityGradeInput, design: DensityDesign): DensityGrade {
  const shapeKey = typeof input.shape === 'string' && Object.prototype.hasOwnProperty.call(SHAPE_PROFILES, input.shape)
    ? input.shape
    : undefined;
  const shape = shapeKey ? SHAPE_PROFILES[shapeKey]! : { base: 1.0, label: '异形体' };
  const { form, factor: proportionFactor } = proportions(input.sizeM);
  const profile = design.profile;
  const skin = input.region === 'upper' || input.region === 'base';

  const formFactor = profile ? profile.formFactor : proportionFactor;
  // profile 时实测比例仍以相对细化参与，避免与 DB 体形系数只取其一。
  const shapeBase = clamp(shape.base * formFactor * (profile ? proportionFactor : 1), 0.35, 2.2);

  const shell = skin ? design.shell : 'plastic';
  const gloss = skin ? design.gloss : 'auto';
  const color = skin ? design.color : 'auto';

  const materialBase = skin && profile ? profile.materialFactor : shell === 'paint' ? 1.95 : 1;
  const materialFactor = clamp(materialBase * (1 + 0.08 * unit(input.metalness)), 0.4, 3.2);
  const baseRoughness = skin && profile ? unit(0.6 * profile.roughness + 0.4 * input.roughness) : unit(input.roughness);
  const glossFactor = glossFactorOf(baseRoughness, gloss, skin && profile ? profile.clearcoat : 0);
  const colorFactor = colorFactorOf(input.colorDetail, color);
  const detailFactor = clamp((0.9 + 0.4 * unit(input.complexity)) * (input.fiber ? 1.05 : 1), 0.8, 1.45);
  const styleFactor = profile ? profile.styleFactor : styleFactorOf(design.style);
  // 选档 DB 参考值按对应档归一后复乘各逐件细化因子，避免与 profile 系数重复相乘。
  const anchor = profile
    ? profile.ratios[profile.detail] / Math.max(1e-9, profile.formFactor * (skin ? profile.materialFactor : 1))
    : 1;
  const reference = clamp(
    anchor * shapeBase * materialFactor * glossFactor * colorFactor * detailFactor * styleFactor,
    DENSITY_REFERENCE_MIN,
    DENSITY_REFERENCE_MAX,
  );

  return {
    form: shape.label + '·' + form,
    shapeBase,
    materialFactor,
    glossFactor,
    colorFactor,
    detailFactor,
    styleFactor,
    reference,
    band: bandOf(reference),
  };
}
