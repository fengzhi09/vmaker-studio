import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PROP_STRUCTURE_BRIEF_MAX_CHARS, PROP_STRUCTURE_SHEET_PURPOSE, PROP_STRUCTURE_SHEET_SIZE, PROP_VIEW_SHEET_MAX_CHARS, propStructureSheetPrompt,
} from './propReconstruction';
import {
  PROP_STRUCTURE_SHEET_GRID, PROP_STRUCTURE_SHEET_HEADER, PROP_STRUCTURE_SHEET_LAYOUT_COPY,
  PROP_STRUCTURE_SHEET_ROW_SPECS, PROP_STRUCTURE_SHEET_ROWS, PROP_STRUCTURE_SHEET_START_PROMPT,
} from './propStructureSheetLayout';

const LEGACY_CELL_COUNT = String(2) + String(4);
const LEGACY_GRID = [
  LEGACY_CELL_COUNT + ' 格',
  LEGACY_CELL_COUNT + '格',
  [3, 3, 2, 8].join('') + '×' + [5, 1, 2, 0].join(''),
  '\u7ad6\u7248',
  '4' + ' 列×' + '6' + ' 行',
  '4' + ' 列 × ' + '6' + ' 行',
  '1' + '4' + ' 个方位',
  '\u9b54\u65b9',
];
const read = (name: string) => readFileSync(fileURLToPath(new URL('./' + name, import.meta.url)), 'utf8');

test('共享版式常量：5120×3328 横版 6 列×5 行 30 格，五行各 6 格语义与顺序固定', () => {
  assert.deepEqual(PROP_STRUCTURE_SHEET_GRID, { cols: 6, rows: 5, total: 30 });
  assert.deepEqual(PROP_STRUCTURE_SHEET_SIZE, { width: 5120, height: 3328 });
  assert.equal(PROP_STRUCTURE_SHEET_HEADER, '5120×3328 横版白底 6 列×5 行 30 格结构设计稿');
  assert.ok(PROP_STRUCTURE_SHEET_LAYOUT_COPY.startsWith(PROP_STRUCTURE_SHEET_HEADER), '版式说明以标准标题开始');
  assert.equal(PROP_STRUCTURE_SHEET_ROW_SPECS.length, 5);
  assert.equal(PROP_STRUCTURE_SHEET_ROWS.length, 5);
  for (const row of PROP_STRUCTURE_SHEET_ROW_SPECS) assert.equal(row.cells.length, 6, row.key + ' 必须 6 列');

  const [orthographic, oblique, assembly, mechanical, skin] = PROP_STRUCTURE_SHEET_ROW_SPECS;
  assert.deepEqual([...orthographic.cells], ['正面', '左侧（车头朝右）', '背面', '右侧（车头朝左）', '顶视（车头朝右）', '底视（车头朝右）']);
  assert.deepEqual([...oblique.cells], ['右前上', '左后下', '右中上', '左中下', '中前上', '中后下']);
  assert.match(oblique.title, /相机上下仰俯约35°/);
  assert.match(oblique.title, /中.*轴.*0|中.*坐标0/);
  assert.match(oblique.title, /左右.*前后.*上下/);
  assert.deepEqual([...assembly.cells], ['原位拆盖俯视（车头向右，各件原位）', '整机爆炸', '大部件装配', '承载底架', '外壳内侧', '接口紧固特写']);
  assert.deepEqual([...mechanical.cells], ['纵剖（从左看，车头向右）', '横剖（从前看）', '驱动与接地', '工作机构正面', '传动轴特写', '关键运动件特写']);
  assert.deepEqual([...skin.cells], ['红色右上', '红色左下', '绿色右上', '绿色左下', '蓝色右上', '蓝色左下']);
  assert.match(skin.title, /仅改变外壳颜色/);
  assert.match(skin.title, /RGB/);
  assert.match(skin.title, /同形同部件/);
  assert.match(skin.title, /不计几何/);

  let last = -1;
  for (let i = 0; i < PROP_STRUCTURE_SHEET_ROWS.length; i++) {
    const line = PROP_STRUCTURE_SHEET_ROWS[i];
    assert.ok(line.startsWith('第' + (i + 1) + '行'));
    for (const cell of PROP_STRUCTURE_SHEET_ROW_SPECS[i].cells) assert.ok(line.includes(cell), '缺少格位 ' + cell);
    const at = PROP_STRUCTURE_SHEET_LAYOUT_COPY.indexOf(line);
    assert.ok(at > last, '版式说明行顺序错误：第' + (i + 1) + '行');
    last = at;
  }
  assert.match(PROP_STRUCTURE_SHEET_START_PROMPT, /30格/);
  assert.match(PROP_STRUCTURE_SHEET_START_PROMPT, /H3 Image 1次/);
  assert.match(PROP_STRUCTURE_SHEET_START_PROMPT, /可能消耗生图额度/);
  assert.match(PROP_STRUCTURE_SHEET_START_PROMPT, /可停止/);
});

test('propStructureSheetPrompt：单张 30 格硬约束、五行格位取自共享常量、无旧版式字样', () => {
  const prompt = propStructureSheetPrompt('高度 1.2 米，黄铜复古舞台麦克风，圆形底座');
  assert.equal(PROP_STRUCTURE_SHEET_PURPOSE, 'prop-structure');
  assert.equal(PROP_STRUCTURE_BRIEF_MAX_CHARS, 500);
  assert.ok(Array.from(prompt).length <= PROP_VIEW_SHEET_MAX_CHARS);
  assert.ok(prompt.startsWith('唯一一张' + PROP_STRUCTURE_SHEET_HEADER));
  assert.match(prompt, /6 列×5 行共 30 格/);
  assert.match(prompt, /严格每格一图/);
  assert.match(prompt, /行列对齐、纯白间隙/);
  assert.match(prompt, /禁止重复/);
  assert.match(prompt, /抑制多张拼接/);
  assert.match(prompt, /正交平行投影无透视/);
  assert.match(prompt, /不镜像、不换件/);
  assert.match(prompt, /特征不可遗漏/);
  assert.match(prompt, /方位、分色与零部件严格一致/);
  assert.match(prompt, /行列数字仅用于说明，不画入图中/);
  let last = -1;
  for (const row of PROP_STRUCTURE_SHEET_ROWS) {
    const at = prompt.indexOf(row);
    assert.ok(at > last, '提示词未按顺序使用共享行常量：' + row);
    last = at;
  }
  assert.match(prompt, /产品设定：高度 1\.2 米，黄铜复古舞台麦克风，圆形底座。$/);
  for (const legacy of LEGACY_GRID) assert.ok(!prompt.includes(legacy), '提示词仍含旧版式：' + legacy);
  assert.doesNotMatch(prompt, /\u65e7\u4e09\u89c6\u56fe|\u4e5d\u683c|\u65e7\u6295\u5f71/);
});

test('propStructureSheetPrompt：用户描述换行归一、500 字完整保留、超长截断后仍不超 1500 字', () => {
  const normalized = propStructureSheetPrompt('红色  便携\n咖啡机');
  assert.ok(normalized.includes('产品设定：红色 便携 咖啡机。'));
  const full500 = '结'.repeat(500);
  const fullPrompt = propStructureSheetPrompt(full500);
  assert.ok(fullPrompt.includes('产品设定：' + full500 + '。'), '500 字用户描述必须完整保留');
  assert.ok(Array.from(fullPrompt).length <= PROP_VIEW_SHEET_MAX_CHARS, '500 字描述加硬约束不超提示上限');
  const long = propStructureSheetPrompt('超长产品描述'.repeat(500));
  assert.ok(Array.from(long).length <= PROP_VIEW_SHEET_MAX_CHARS);
  assert.ok(long.startsWith('唯一一张' + PROP_STRUCTURE_SHEET_HEADER));
  const briefPart = long.slice(long.indexOf('产品设定：') + '产品设定：'.length, -1);
  assert.equal(Array.from(briefPart).length, 500, '超长输入截断为上限 500 字');
  assert.equal(propStructureSheetPrompt('红色  便携\n咖啡机'), normalized);
  const empty = propStructureSheetPrompt('   \n\t  ');
  assert.ok(empty.endsWith('产品设定：。'));
  assert.ok(Array.from(empty).length <= PROP_VIEW_SHEET_MAX_CHARS);
  assert.match(empty, /6 列×5 行共 30 格/);
});

test('propStructureSheetPrompt：非车辆以前面板为正面、无传动部件不虚构机构，保留 30 格语义与 500 字完整描述', () => {
  const fullBrief = '结'.repeat(500);
  const full = propStructureSheetPrompt(fullBrief);
  assert.match(full, /非车辆以前面板为正面/);
  assert.match(full, /无车头时不得画出/);
  assert.match(full, /无传动部件时机械特写改画真实接口或结构连接/);
  assert.match(full, /禁止虚构轮组、刷盘或传动轴/);
  assert.match(full, /6 列×5 行共 30 格/);
  assert.match(full, /左侧（车头朝右）/);
  assert.match(full, /顶视（车头朝右）/);
  assert.match(full, /底视（车头朝右）/);
  assert.match(full, /纵剖（从左看，车头向右）/);
  for (const row of PROP_STRUCTURE_SHEET_ROWS) assert.ok(full.includes(row), '保留共享 30 格行语义：' + row);
  assert.ok(full.includes('产品设定：' + fullBrief + '。'), '500 字描述完整保留');
  assert.ok(Array.from(full).length <= PROP_VIEW_SHEET_MAX_CHARS, '总长不超过 1500 字');
  const noRotors = propStructureSheetPrompt('无轮工业咖啡机');
  assert.ok(Array.from(noRotors).length <= PROP_VIEW_SHEET_MAX_CHARS);
  assert.match(noRotors, /禁止虚构轮组、刷盘或传动轴/);
});

test('AssetLibrary 与 propReconstruction：单一 30 格入口、共享版式派生提示、收费可停止与下一步提示、单次请求可中止', () => {
  const src = read('AssetLibrary.tsx');
  const reconSrc = read('propReconstruction.ts');
  const layoutSrc = read('propStructureSheetLayout.ts');
  for (const legacy of LEGACY_GRID) {
    assert.ok(!src.includes(legacy), 'AssetLibrary 仍含旧版式：' + legacy);
    assert.ok(!reconSrc.includes(legacy), 'propReconstruction 仍含旧版式：' + legacy);
    assert.ok(!layoutSrc.includes(legacy), 'propStructureSheetLayout 仍含旧版式：' + legacy);
  }
  assert.match(reconSrc, /from '\.\/propStructureSheetLayout'/);
  assert.match(reconSrc, /PROP_STRUCTURE_SHEET_HEADER/);
  assert.match(reconSrc, /PROP_STRUCTURE_SHEET_ROWS/);
  assert.doesNotMatch(src, /propThreeViewPrompt|生图生成道具三视图|本机三视图重建/);

  assert.match(src, /from '\.\/propStructureSheetLayout'/);
  assert.match(src, /PROP_STRUCTURE_SHEET_LAYOUT_COPY/);
  assert.match(src, /PROP_STRUCTURE_SHEET_START_PROMPT/);
  assert.doesNotMatch(src, /右前上|原位拆盖俯视|红色右上|纵剖（从左看|底视（车头朝右）/, 'AssetLibrary 不重复硬编码行列清单');
  assert.match(src, /生成结构设计稿/);
  assert.match(src, /propStructureSheetPrompt\(cleanBrief, undefined, heightNote\)/);
  assert.match(src, /propStructureSheetPrompt\(cleanBrief, densityProfile\.prompt, heightNote\)/);
  assert.match(src, /purpose: PROP_STRUCTURE_SHEET_PURPOSE/);
  assert.match(src, /'media\.image\.generate'/);
  assert.match(src, /setPropSheetId\(asset\.id\)/);
  assert.match(src, /setStructureSheetId\(asset\.id\)/);
  assert.match(src, /PROP_STRUCTURE_SHEET_SIZE\.width/);
  assert.match(src, /下载全尺寸 JPG 原图/);

  const generateButtons = src.match(/<Icon name="spark" \/>生成结构设计稿/g) ?? [];
  assert.equal(generateButtons.length, 1, '只保留一个结构设计稿生成入口');
  const hint = src.slice(src.indexOf('<InfoHint label="生成结构设计稿说明">'), src.indexOf('</InfoHint>', src.indexOf('<InfoHint label="生成结构设计稿说明">')));
  assert.match(hint, /\{PROP_STRUCTURE_SHEET_LAYOUT_COPY\}/, 'i 折叠说明直接使用共享版式常量');
  assert.match(hint, /可能消耗生图额度/);
  assert.match(hint, /可随时停止/);
  assert.match(hint, /下一步/);
  assert.match(src, /title=\{PROP_STRUCTURE_SHEET_START_PROMPT\}/);
  assert.match(src, /正在调用 H3 Image 生成 30 格结构设计稿（仅 1 次，可停止）/);
  assert.match(src, /imageBusy && <button[^>]*onClick=\{\(\) => imageAbort\.current\?\.abort\(\)\}>停止/);
  assert.match(src, /下一步：先下载原图核对/);
  assert.match(src, /用作结构设计稿/);
  assert.match(src, /撤回结构稿标记/);
  assert.match(src, /自动设为道具结构设计稿来源/);

  const confirm = src.slice(src.indexOf('const confirmText ='), src.indexOf('const confirmPanel ='));
  assert.match(confirm, /PROP_STRUCTURE_SHEET_START_PROMPT/, '调用前确认复用含收费与可停止的共享提示');

  const gen = src.slice(src.indexOf('async function generateStructureSheet'), src.indexOf('async function uploadVisual'));
  assert.doesNotMatch(gen, /reference|characterReferences|sceneReference/);
  assert.equal((gen.match(/'media\.image\.generate'/g) ?? []).length, 1, '单次调用 media.image.generate');
  assert.match(gen, /purpose: PROP_STRUCTURE_SHEET_PURPOSE/);
  assert.match(gen, /Array\.from\(prompt\)\.slice\(0, PROP_VIEW_SHEET_MAX_CHARS\)/);
  assert.match(gen, /new AbortController\(\)/);
  assert.match(gen, /imageAbort\.current = controller/);
  assert.match(gen, /signal: controller\.signal/);
  assert.match(gen, /if \(controller\.signal\.aborted\) return;/);
  assert.match(gen, /setPropSheetId\(asset\.id\)/);
  assert.match(gen, /setStructureSheetId\(asset\.id\)/);
  assert.match(gen, /已调用 H3 Image 1 次生成 30 格结构设计稿/);
});


test('propStructureSheetPrompt：独立高度说明不挤占 500 字描述，组合提示词衔接无重复标点且总长 ≤1500', () => {
  const full = '结'.repeat(500);
  const density = '工业版工程塑料圆角产品：结构克制、接缝清晰；半哑光注塑；圆角过渡';
  const prompt = propStructureSheetPrompt(full, density, '高度 1.2 米');
  assert.ok(prompt.includes('产品设定：' + full + '。'), '完整 500 字描述不得因高度或选型丢失尾部');
  assert.ok(prompt.includes('独立高度说明：高度 1.2 米。'));
  assert.ok(prompt.includes('风格材质体形选型：' + density + '。'));
  assert.equal(prompt.includes('。。'), false, '不得出现重复句号');
  assert.equal(prompt.includes('。；'), false, '不得出现句号接分号');
  assert.ok(Array.from(prompt).length <= PROP_VIEW_SHEET_MAX_CHARS, '总长不超过 1500 字');
  const punctuated = propStructureSheetPrompt('红色咖啡机。', '工业版工程塑料圆角产品：结构克制；半哑光注塑；圆角过渡。', '高度 0.8 米。');
  assert.equal(punctuated.includes('。。'), false);
  assert.equal(punctuated.includes('。；'), false);
  assert.ok(punctuated.endsWith('圆角过渡。'));
  assert.ok(Array.from(punctuated).length <= PROP_VIEW_SHEET_MAX_CHARS);
});
