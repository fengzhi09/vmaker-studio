import type {
  AssemblyFitGroupKind,
  AssemblyFitReport,
  AssemblyFitSource,
  DetailLevel,
  ModelSpec,
} from '@vmaker/shared';

/** 机械装配的两种显式来源：从同一张 30 格结构设计稿新建，或用已有纯部件模型校正装配。 */
export type AssemblyFitMode = 'views' | 'prior';

export function assemblyFitModeLabel(mode: AssemblyFitMode): string {
  return mode === 'views' ? '从设计稿新建' : '校正已有模型';
}

/** 模式标签进入请求签名：切换模式时旧候选立即失效，互不串用。 */
export function assemblyFitModeTag(mode: AssemblyFitMode, priorTag: string): string {
  return mode === 'views' ? 'views' : 'prior:' + priorTag;
}

/** 数据仍是结构设计稿的 { sheet: id }，不接受旧三张分图或旧单排来源。 */
export type StructureSheetViews = { sheet: string };

export type AssemblyFitRequestFields =
  | { name: string; source: 'views'; views: StructureSheetViews; heightM: number; detail: DetailLevel }
  | { name: string; spec: ModelSpec; views: StructureSheetViews; heightM: number; detail: DetailLevel };

/** 校正已有模型请求保留 spec；从设计稿新建请求只带 source:'views' 且绝不带 spec。 */
export function assemblyFitRequestFields(input:
  | { mode: 'views'; name: string; sheet: string; heightM: number; detail: DetailLevel }
  | { mode: 'prior'; name: string; sheet: string; heightM: number; detail: DetailLevel; spec: ModelSpec },
): AssemblyFitRequestFields {
  const views: StructureSheetViews = { sheet: input.sheet };
  if (input.mode === 'views') {
    return { name: input.name, source: 'views', views, heightM: input.heightM, detail: input.detail };
  }
  return { name: input.name, spec: input.spec, views, heightM: input.heightM, detail: input.detail };
}

/** 用于装配求解的前置参数模型（来自 model.list.all 的已入库模型）。 */
export type PriorModelAsset = {
  id: string;
  name: string;
  series?: string;
  spec: ModelSpec;
};

/** 装配求解只接受纯部件且至少包含一个 role=rotor 的模型，不接受导入基模或脚本模型。 */
export function isPureRotorSpec(spec: ModelSpec): boolean {
  if (!spec || spec.base || spec.scultaScript) return false;
  if (!Array.isArray(spec.parts) || spec.parts.length === 0) return false;
  return spec.parts.some(part => part.role === 'rotor');
}

/** 只列出当前项目（相同 series）内已入库的纯部件带转子模型，不跨项目、不包含全局或别的项目。 */
export function priorModelsForSeries(
  assets: readonly PriorModelAsset[],
  series: string,
): PriorModelAsset[] {
  const clean = series.trim();
  if (!clean) return [];
  return assets.filter(asset =>
    (asset.series ?? '').trim() === clean && isPureRotorSpec(asset.spec));
}

/**
 * 按道具名自动匹配当前项目模型：先找同名，再找名称包含关系（取更具体的长名称）。
 * 找不到时返回 undefined，由用户从下拉中显式选择，不猜测不相关模型。
 */
export function autoMatchPriorModelId(
  options: readonly PriorModelAsset[],
  propName: string,
): string | undefined {
  const clean = propName.trim().toLowerCase();
  if (!clean) return undefined;
  const exact = options.find(option => option.name.trim().toLowerCase() === clean);
  if (exact) return exact.id;
  const partial = options.filter(option => {
    const name = option.name.trim().toLowerCase();
    if (name.length < 2) return false;
    return clean.includes(name) || name.includes(clean);
  });
  if (partial.length === 0) return undefined;
  partial.sort((a, b) => b.name.trim().length - a.name.trim().length || a.name.localeCompare(b.name));
  return partial[0]!.id;
}

/** 可动部件数量（role=rotor）：界面标为「可动部件」，不写「转子」。 */
export function movablePartCount(spec: ModelSpec): number {
  if (!spec || !Array.isArray(spec.parts)) return 0;
  return spec.parts.filter(part => part.role === 'rotor').length;
}

export function priorOptionLabel(option: PriorModelAsset): string {
  return option.name + ' · ' + movablePartCount(option.spec) + ' 个可动部件';
}

/** 请求只发送纯 parts 的深拷贝，不改动已有模型 spec。 */
export function priorRequestSpec(spec: ModelSpec): ModelSpec | undefined {
  if (!isPureRotorSpec(spec)) return undefined;
  return { parts: JSON.parse(JSON.stringify(spec.parts)) as ModelSpec['parts'] };
}

export function parseAssemblyHeight(raw: string): number | undefined {
  const clean = raw.trim();
  if (!clean) return undefined;
  const value = Number(clean);
  if (!Number.isFinite(value) || value < 0.05 || value > 5) return undefined;
  return value;
}

export function viewsKeyOf(views?: StructureSheetViews): string {
  if (!views) return 'none';
  return 'sheet:' + views.sheet;
}

export function formatMeters(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 1000) / 1000;
  if (Object.is(rounded, -0)) return '0';
  return String(rounded);
}

export function formatPx(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 100) / 100;
  if (Object.is(rounded, -0)) return '0';
  return String(rounded);
}

/** gapMm 正数离地，负数入地，0 为接地。 */
export function formatGapMm(gapMm: number): string {
  if (!Number.isFinite(gapMm)) return '—';
  const abs = Math.abs(gapMm);
  const text = String(Math.round(abs * 100) / 100);
  if (gapMm > 0) return '+' + text + ' mm 离地';
  if (gapMm < 0) return '-' + text + ' mm 入地';
  return '0 mm 接地';
}

export function formatGroupKind(kind: AssemblyFitGroupKind): string {
  return kind === 'wheel' ? '轮子' : '刷子';
}

export function formatSource(source: AssemblyFitSource): string {
  switch (source) {
    case 'front': return '正面';
    case 'left': return '左侧';
    case 'back': return '背面';
    case 'prior': return '先验推定（prior）';
  }
}

export function formatReportSize(report: AssemblyFitReport): string {
  const [width, height, depth] = report.sizeM;
  return '宽 ' + formatMeters(width) + ' × 高 ' + formatMeters(height) + ' × 深 ' + formatMeters(depth) + ' 米';
}

export function formatReportResidual(report: AssemblyFitReport): string {
  return '求解前 ' + formatPx(report.beforePx) + ' px → 求解后 ' + formatPx(report.afterPx) + ' px';
}

/** 下载文件名只保留安全字符，避免路径分隔符或控制字符。 */
export function safeFileStem(raw: string, fallback = 'prop'): string {
  const cleaned = Array.from(raw.trim())
    .map(ch => /[A-Za-z0-9._\u4e00-\u9fff-]/.test(ch) ? ch : '-')
    .join('')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  const stem = cleaned.slice(0, 32);
  return stem || fallback;
}
