import { z } from 'zod';

const frame = z.number().int().min(1);
const unsupportedSchema = z.object({ supported: z.literal(false), reason: z.string() }).strict();
const supportedSchema = z.object({
  supported: z.literal(true),
  samples: z.number().int().min(1),
  hz: z.literal(120),
  sole: z.object({
    minCm: z.number().finite(),
    frame,
    flightCm: z.number().finite().min(0),
  }).strict().optional(),
  ankle: z.object({
    rangeCm: z.number().finite().min(0),
    frame,
  }).strict().optional(),
  contactTarget: z.enum(['trousers', 'skirt']).optional(),
  contact: z.object({
    count: z.number().int().min(0),
    frame: frame.optional(),
  }).strict().refine(
    value => (value.count === 0 ? value.frame === undefined : value.frame !== undefined),
    { message: 'contact 命中次数为 0 时不得给帧号，命中时必须给首个命中帧' },
  ).optional(),
  opposition: z.number().finite().min(-1).max(1).optional(),
}).strict().refine(value => value.contactTarget === undefined || value.contact !== undefined, {
  message: 'contactTarget 需与 contact 同时提供；未覆盖时两项均不得出现',
}).refine(value => value.sole !== undefined || value.ankle !== undefined || value.contact !== undefined || value.opposition !== undefined, {
  message: '至少需要一项几何测量',
});

export const GeometryReportSchema = z.union([unsupportedSchema, supportedSchema]);
export type GeometryReport = z.infer<typeof GeometryReportSchema>;
export type ContactTarget = 'trousers' | 'skirt';

export const CROUCH_ANKLE_LIMIT_CM = 3;

/** 旧报告 contact 有值但没有 contactTarget 时，按历史裤腿测量处理。 */
export function contactTargetOf(report: GeometryReport): ContactTarget | undefined {
  if (!report.supported || report.contact === undefined) return undefined;
  return report.contactTarget ?? 'trousers';
}

export function contactGarment(target: ContactTarget): '裤腿' | '裙摆' {
  return target === 'skirt' ? '裙摆' : '裤腿';
}

export function contactIssueLabel(target: ContactTarget): string {
  return '手部穿' + contactGarment(target);
}

export function contactCoverageText(report: GeometryReport): string {
  if (!report.supported) return '本机几何未覆盖';
  if (report.contact === undefined) return '手部穿衣物（裤腿/裙摆）：未检测（无三角面分区）';
  const target = contactTargetOf(report)!;
  const garment = contactGarment(target);
  if (report.contact.count === 0) return '手部穿' + garment + '：0 次采样相交（仅覆盖手部皮肤与' + garment + '三角面）';
  return '手部穿' + garment + '：相交 ' + report.contact.count + ' 次采样'
    + (report.contact.frame !== undefined ? '，首个命中 F' + report.contact.frame : '');
}

export function geometryCoverage(
  report: GeometryReport,
  actionKey: string,
  actionLabel: string,
): { measured: string[]; uncovered: string[] } {
  if (!report.supported) return { measured: [], uncovered: ['本机几何未覆盖'] };
  const measured: string[] = [];
  const uncovered: string[] = [];
  if (report.contact === undefined) uncovered.push('手部穿衣物（裤腿/裙摆）');
  else measured.push(contactIssueLabel(contactTargetOf(report)!));
  if (report.sole === undefined) uncovered.push('鞋底最低与双脚腾空');
  else measured.push('鞋底最低与双脚腾空');
  if (isCrouchAction(actionKey, actionLabel)) {
    if (report.ankle === undefined) uncovered.push('下蹲踝前后范围');
    else measured.push('下蹲踝前后范围');
  } else if (report.ankle === undefined) uncovered.push('踝前后范围');
  else measured.push('踝前后范围');
  if (report.opposition !== undefined) measured.push('摆臂相关');
  return { measured, uncovered };
}
const NAMED_KEYS = new Set(['crouch', 'talk', 'raise', 'offer', 'walk']);
const CLIP_KEY = /^clip:(0|[1-9]\d*)$/;

/** 原始模型 24fps 预览才支持本机几何抽查；studio: 与内置 run/ride 不适用。 */
export function canInspectGeometry(fps: number | undefined, actionKey: string): boolean {
  return fps === 24 && (NAMED_KEYS.has(actionKey) || CLIP_KEY.test(actionKey));
}

export function parseGeometryReport(raw: unknown): GeometryReport {
  const parsed = GeometryReportSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error('本机检查返回格式无效' + (first ? '：' + first.message : ''));
  }
  return parsed.data;
}

export function clampGeometryFrame(frame: number, totalFrames: number): number {
  const max = Number.isFinite(totalFrames) ? Math.max(1, Math.trunc(totalFrames)) : 1;
  const value = Number.isFinite(frame) ? Math.trunc(frame) : 1;
  return Math.min(max, Math.max(1, value));
}

export function formatMeasure(value: number, digits = 2): string {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  if (!Number.isFinite(rounded)) return String(value);
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

export function isCrouchAction(actionKey: string, actionLabel: string): boolean {
  return actionKey === 'crouch' || /下蹲|蹲|squat|crouch/i.test(actionLabel);
}

export type GeometryFinding = {
  key: string;
  label: string;
  detail: string;
  frame?: number;
  angle?: 0 | 90;
};

/** 只把确定的几何异常单列；走跑/原地跑的踝部摆动不按滑步误判。 */
export function geometryFindings(
  report: GeometryReport,
  actionKey: string,
  actionLabel: string,
  totalFrames: number,
): GeometryFinding[] {
  if (!report.supported) return [];
  const findings: GeometryFinding[] = [];
  if (report.contact && report.contact.count > 0) {
    const target = contactTargetOf(report)!;
    const garment = contactGarment(target);
    const frame = report.contact.frame !== undefined ? clampGeometryFrame(report.contact.frame, totalFrames) : undefined;
    findings.push({
      key: 'contact',
      label: contactIssueLabel(target),
      detail: '手部皮肤与' + garment + '三角面相交 ' + report.contact.count + ' 次采样'
        + (frame !== undefined ? '，首个命中 F' + frame : ''),
      ...(frame !== undefined ? { frame, angle: 90 as const } : {}),
    });
  }
  if (report.sole && report.sole.minCm < 0) {
    const frame = clampGeometryFrame(report.sole.frame, totalFrames);
    findings.push({
      key: 'sole',
      label: '鞋底低于地面',
      detail: '鞋底最低 ' + formatMeasure(report.sole.minCm) + ' cm（F' + frame + '）',
      frame,
      angle: 90,
    });
  }
  if (isCrouchAction(actionKey, actionLabel) && report.ankle && report.ankle.rangeCm > CROUCH_ANKLE_LIMIT_CM) {
    const frame = clampGeometryFrame(report.ankle.frame, totalFrames);
    findings.push({
      key: 'crouch-foot',
      label: '下蹲脚前移',
      detail: '踝前后范围 ' + formatMeasure(report.ankle.rangeCm) + ' cm（最大偏离 F' + frame + '）',
      frame,
      angle: 90,
    });
  }
  return findings;
}

/** 把明确几何异常帧按升序返回，供抽帧板优先采样；没有异常时为空。 */
export function geometryAnomalyFrames(
  report: GeometryReport,
  actionKey: string,
  actionLabel: string,
  totalFrames: number,
): number[] {
  const frames = geometryFindings(report, actionKey, actionLabel, totalFrames)
    .map(item => item.frame)
    .filter((value): value is number => value !== undefined);
  return [...new Set(frames)].sort((a, b) => a - b);
}
