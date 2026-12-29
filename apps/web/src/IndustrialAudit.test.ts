import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  IndustrialAuditMeasurementsSchema,
  IndustrialAuditRequestSchema,
  IndustrialAuditResultSchema,
} from '@vmaker/shared';

const read = (name: string) => readFileSync(fileURLToPath(new URL('./' + name, import.meta.url)), 'utf8');
const auditSrc = read('IndustrialAudit.tsx');
const auditCss = read('IndustrialAudit.css');
const propSrc = read('PropReconstruction.tsx');
const assemblySrc = read('AssemblyFit.tsx');

test('共享契约与复核界面字段一致：三输入严格、结果字段完整、必须有复核标记', () => {
  const request = { sheet: 'a'.repeat(64), src: 'b'.repeat(64), heightM: 0.9 };
  assert.equal(IndustrialAuditRequestSchema.safeParse(request).success, true);
  assert.equal(IndustrialAuditRequestSchema.safeParse({ ...request, extra: true }).success, false);
  const measurements = {
    subjectPixels: 1000,
    validTriangles: 2000,
    degenerateTriangles: 0,
    sizeM: [0.24, 0.9, 0.18],
    iou: { front: 0.9, left: 0.8, back: 0.7 },
    rotors: [],
    warnings: [],
  };
  assert.equal(IndustrialAuditMeasurementsSchema.safeParse(measurements).success, true);
  const result = IndustrialAuditResultSchema.parse({
    ...measurements,
    schema: 'vmaker.industrial-audit.v1',
    ...request,
    ratio: 2,
    heightErrorMm: 0,
    reviewRequired: true,
  });
  assert.equal(result.ratio, 2);
  assert.equal(result.reviewRequired, true);
  assert.equal(IndustrialAuditResultSchema.safeParse({ ...result, reviewRequired: false }).success, false);
});

test('IndustrialAudit：单次主动只读调用，仅传三输入，响应经 Zod 校验并核对回显', () => {
  assert.match(auditSrc, /rpc<unknown>\('model\.industrial\.audit', request, \{ signal: controller\.signal \}\)/);
  assert.equal((auditSrc.match(/rpc</g) ?? []).length, 1, '仅一个本机只读请求调用点');
  assert.equal((auditSrc.match(/model\.industrial\.audit/g) ?? []).length, 1, '只调用指定方法一次定义');
  assert.match(auditSrc, /IndustrialAuditRequestSchema\.safeParse\(\{ sheet, src, heightM \}\)/);
  assert.match(auditSrc, /IndustrialAuditResultSchema\.safeParse\(raw\)/);
  assert.match(auditSrc, /result\.sheet !== request\.sheet \|\| result\.src !== request\.src \|\| result\.heightM !== request\.heightM/);
  assert.match(auditSrc, /formatRatio\(activeReady\.ratio\)/);
  assert.match(auditSrc, /formatMeters\(activeReady\.sizeM\[1\]\)/);
  assert.match(auditSrc, /formatHeightError\(activeReady\.heightErrorMm\)/);
  assert.doesNotMatch(auditSrc, /reviewRequired\s*:/, '不自行伪造复核通过字段');
  // 只有按钮点击处理函数发起请求，effect 不自动触发。
  assert.equal((auditSrc.match(/void run\(\)/g) ?? []).length, 2, '仅主动按钮与重试按钮调用');
  assert.equal((auditSrc.match(/onClick=\{\(\) => \{ void run\(\); \}\}/g) ?? []).length, 2);
  for (const block of auditSrc.match(/useEffect\(\(\) => \{[\s\S]*?\n  \}, \[[^\]]*\]\);/g) ?? []) {
    assert.doesNotMatch(block, /\brun\(|model\.industrial\.audit|rpc</, 'effect 不自动发起复核');
  }
});

test('IndustrialAudit：复核、停止、重试均为 type=button，错误可见，结果 role=status，说明用 InfoHint', () => {
  assert.equal(/<button(?![^>]*type="button")/.test(auditSrc), false, '所有按钮显式 type=button');
  assert.match(auditSrc, />复核 3D 资产<\/button>/);
  assert.match(auditSrc, />停止复核<\/button>/);
  assert.match(auditSrc, />重试复核<\/button>/);
  assert.match(auditSrc, /role="status"/);
  assert.match(auditSrc, /role="alert"/);
  assert.match(auditSrc, /className="indAuditError">复核失败：/);
  assert.match(auditSrc, /<InfoHint label="复核范围与人工检查说明">/);
  assert.match(auditSrc, /下载复核记录/);
  assert.match(auditSrc, /download=\{download\.name\}/);
  assert.match(auditSrc, /URL\.createObjectURL\(new Blob\(\[JSON\.stringify\(record, null, 2\)\], \{ type: 'application\/json' \}\)\)/);
  assert.match(auditSrc, /URL\.revokeObjectURL\(url\)/);
});

test('IndustrialAudit：变更图片、模型或高度及卸载时中止并清除旧结果，可停止可重试', () => {
  assert.match(auditSrc, /abortRef\.current\?\.abort\(\)/);
  assert.match(auditSrc, /const controller = new AbortController\(\)/);
  assert.match(auditSrc, /signal: controller\.signal/);
  assert.match(auditSrc, /keyRef\.current !== startKey/);
  assert.match(auditSrc, /controller\.signal\.aborted \|\| !mountedRef\.current \|\| keyRef\.current !== startKey/);
  assert.match(auditSrc, /mountedRef\.current = false;\s*abortRef\.current\?\.abort\(\);/);
  assert.match(auditSrc, /\}, \[requestKey\]\);/);
  const resetEffect = auditSrc.slice(auditSrc.indexOf('// 图片、模型或高度变更'), auditSrc.indexOf('async function run'));
  assert.match(resetEffect, /useEffect\(\(\) => \{[\s\S]*abortRef\.current\?\.abort\(\);[\s\S]*setStopped\(''\);[\s\S]*phase: 'idle'[\s\S]*\}, \[requestKey\]\);/);
  assert.match(auditSrc, /function stop\(\)[\s\S]*controller\.abort\(\);[\s\S]*setState\(\{ phase: 'idle' \}\);[\s\S]*setStopped\('已停止复核，未改动模型或图片。'\)/);
  assert.match(auditSrc, /setState\(\{ phase: 'error', key: startKey, message: errorText\(err\) \}\)/);
  assert.match(auditSrc, /state\.phase === 'error' && state\.key === requestKey/);
});

test('IndustrialAudit：紧凑结果显示 F/P 等六项，详情与人工复核/回退指导收进 i', () => {
  for (const text of ['面素比（F/P）', '有效面', '实测高度', '三视轮廓', '转子', '警告', '仅供人工复核对照，不代表制造合格，不自动采用']) {
    assert.ok(auditSrc.includes(text), '缺展示项：' + text);
  }
  for (const text of [
    '不推断转向',
    '轴芯件不一定应接地',
    '模型静止姿态最低点，含轮胎',
    '每 1° 旋转采样一次',
    '最低平面',
    '不会自动采用模型或替换图片',
    '恢复采用前/旧模型',
    '回到结构稿重新求解',
    '不能说明模型来自该图',
    '无转子的静态产品',
    '不代表制造合格',
  ]) {
    assert.ok(auditSrc.includes(text), '缺说明：' + text);
  }
  assert.match(auditSrc, /input: \{ sheet: result\.sheet, src: result\.src, heightM: result\.heightM \}/);
  assert.match(auditSrc, /response: result/);
  assert.match(auditSrc, /rotorGap: '[^']*每 1°[^']*最低 Y 平面[^']*含轮胎[^']*'/);
  assert.match(auditSrc, /manualChecks: \[/);
  assert.match(auditSrc, /description: '/);
  for (const forbidden of ['IoU', 'RPC', 'Python', 'sha256', '.jpg']) {
    assert.equal(auditSrc.includes(forbidden), false, '界面文案避免技术术语或调试信息：' + forbidden);
  }
});

test('IndustrialAudit：紧凑自适应，窄屏换行不溢出、不悬浮遮挡保存', () => {
  assert.match(auditCss, /\.indAudit \{[\s\S]*inline-size: 100%;[\s\S]*min-inline-size: 0;/);
  assert.match(auditCss, /max-inline-size: 100%;/);
  assert.match(auditCss, /flex-wrap: wrap;/);
  assert.match(auditCss, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(auditCss, /overflow-wrap: anywhere;/);
  assert.match(auditCss, /@media \(max-inline-size: 560px\)/);
  assert.doesNotMatch(auditCss, /position:\s*(fixed|absolute|sticky)/, '不悬浮不遮挡底部保存');
  assert.doesNotMatch(auditCss, /(?:^|\n)\s*(?:width|min-width|inline-size|min-inline-size):\s*\d{3,}px/, '不写死宽尺寸');
});

test('接线：静态候选、机械候选与已保存重开各一个入口，来源/候选切换不重复', () => {
  const propBlocks = propSrc.match(/<IndustrialAudit[\s\S]*?\/>/g) ?? [];
  assert.equal(propBlocks.length, 2, 'PropReconstruction 包含已保存与静态候选两处');
  const saved = propBlocks.find(block => block.includes('context="saved"'));
  const staticCandidate = propBlocks.find(block => block.includes('context="static"'));
  assert.ok(saved);
  assert.ok(staticCandidate);
  assert.match(saved, /sheet=\{chosen\.sheet\}/);
  assert.match(saved, /src=\{modelSrc\}/);
  assert.match(saved, /heightM=\{height\.ok \? height\.value : undefined\}/);
  assert.match(propSrc, /\{modelSrc && chosen && !liveCandidate && <IndustrialAudit/);
  assert.match(staticCandidate, /sheet=\{liveCandidate\.sheet\}/);
  assert.match(staticCandidate, /src=\{liveCandidate\.result\.src\}/);
  assert.match(staticCandidate, /heightM=\{height\.ok \? height\.value : undefined\}/);
  assert.ok(propSrc.indexOf('context="saved"') > propSrc.indexOf('{!assemblyOpen && <div className="propReconStatic">'), '已保存复核位于静态区且展开机械时隐藏');
  const assemblyBlocks = assemblySrc.match(/<IndustrialAudit[\s\S]*?\/>/g) ?? [];
  assert.equal(assemblyBlocks.length, 1, '机械候选仅一个复核入口');
  assert.match(assemblyBlocks[0]!, /sheet=\{sheet\}/);
  assert.match(assemblyBlocks[0]!, /src=\{liveCandidate\.result\.src\}/);
  assert.match(assemblyBlocks[0]!, /heightM=\{height\}/);
  assert.match(assemblyBlocks[0]!, /context="assembly"/);
  assert.match(propSrc, /静态外形，不含动作：没有可靠轮系或传动结构证据时用下方静态建模；有可靠轮系与传动结构证据时展开「机械装配求解」按分件建模。/);
});


test('IndustrialAudit：部件分档单列紧凑、内部枚举中文化、非外壳部件不误标外壳材质、四档与局部建议分开', () => {
  assert.match(auditCss, /\.indAuditDensityGrid \{[\s\S]*?grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(auditSrc, /REGION_LABELS/);
  assert.match(auditSrc, /SHAPE_LABELS/);
  assert.match(auditSrc, /extrude: '拉伸体'/);
  assert.match(auditSrc, /upper: '上部'/);
  assert.match(auditSrc, /非外壳，不套用外壳材质/);
  assert.match(auditSrc, /整机四档参考（非局部建议）/);
  assert.match(auditSrc, /局部 F\/P 建议/);
  assert.match(auditSrc, /局部 F\/P 实际值/);
  assert.doesNotMatch(auditSrc, /形状 \{selectedDensity\.item\.input\.shape\}/);
});
