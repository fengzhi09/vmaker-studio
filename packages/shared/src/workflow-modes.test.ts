import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateWorkflowPrepCalls,
  extractCleanLyrics,
  extractScriptPrep,
  modeForRoute,
  normalizeMvLyricsScript,
  normalizeProductScript,
  parseQuick3dDocument,
  parseScriptProject,
  parseStageBrief,
  PRODUCTION_MODES,
  validateStageBrief,
} from './index';

test('normalizeMvLyricsScript: 纯歌词自动补舞台场景并归属主唱，保留结构标签供音乐模型', () => {
  const raw = `[Verse]
晚风吹过旧街巷，这一刻不必匆忙
吉他声落进夜色里，点亮窗前温柔微光
[Chorus]
抬起手和夜空干杯，把想念唱给明天`;

  const cleanLyrics = extractCleanLyrics(raw);
  assert.match(cleanLyrics, /\[Verse\]/);
  assert.match(cleanLyrics, /\[Chorus\]/);
  assert.match(cleanLyrics, /晚风吹过旧街巷/);

  const script = normalizeMvLyricsScript(raw, '暖光木质小舞台，微尘光束与琥珀聚光灯氛围');
  const lines = script.split('\n');
  assert.equal(lines[0], '场景1：暖光木质小舞台，微尘光束与琥珀聚光灯氛围');
  assert.equal(lines.length, 4);
  assert.ok(lines.slice(1).every((l) => l.startsWith('主唱：')));

  const proj = parseScriptProject('民谣 MV', script);
  assert.equal(proj.shots.length, 3);
  assert.equal(proj.shots[0]!.speaker, '主唱');
});

test('PRODUCTION_MODES 与 estimateWorkflowPrepCalls: 固化 MV 与产品渲染流程并准确估算前置筹备', () => {
  const mvMode = modeForRoute('mv');
  assert.equal(mvMode.id, 'mv-3d-auto');
  assert.equal(mvMode.generateConceptImageFirst, true);
  assert.equal(mvMode.skipVoiceWhenMusicBound, true);

  const prodMode = modeForRoute('product');
  assert.equal(prodMode.id, 'product-3d-cad');
  assert.equal(prodMode.sceneEngine, 'sculta');
  assert.equal(prodMode.generateConceptImageFirst, true);

  const script = normalizeMvLyricsScript('晚风吹过旧街巷\n吉他声落进夜色里', '暖光木质小舞台');
  const base = parseScriptProject('测试 MV', script);
  const project = { ...base, shots: base.shots.map((s) => ({ ...s, form: 'animation' as const })) };

  const calls = estimateWorkflowPrepCalls(project, {
    modeId: PRODUCTION_MODES['mv-3d-auto'].id,
    scriptText: script,
    autoMusic: {
      provider: 'ace-step',
      prompt: '暖光民谣吉他',
      lyrics: extractCleanLyrics(script),
    },
  });
  assert.equal(calls.musicCalls, 1);
  assert.equal(calls.sceneImageCalls, 1);
  assert.equal(calls.scene3dCalls, 1);
  assert.equal(calls.charImageCalls, 1);
  assert.equal(calls.char3dCalls, 1);

  const prodScript = normalizeProductScript('航空级钛合金机身\n磁吸快充一放即合', '暗金冷光商业科技棚拍');
  assert.match(prodScript, /^场景1：暗金冷光商业科技棚拍/);
  const prodProj = {
    ...parseScriptProject('旗舰剃须刀', prodScript),
    shots: parseScriptProject('旗舰剃须刀', prodScript).shots.map((s) => ({ ...s, form: 'animation' as const })),
  };
  const prodCalls = estimateWorkflowPrepCalls(prodProj, {
    modeId: 'product-3d-cad',
    scriptText: prodScript,
  });
  assert.equal(prodCalls.sceneImageCalls, 1);
  assert.equal(prodCalls.scene3dCalls, 1);
  assert.equal(prodCalls.charImageCalls, 0);
});

test('normalizeMvLyricsScript: 结构化动作七句与空词间奏只进画面说明，不进入唱词或角色', () => {
  const raw = [
    '## 第一段',
    '**景**：草原',
    '**人**：表演。舞步。伸手。转身。抬手。松手。微笑。',
    '**词**：',
    '测试甲',
    '**曲**：伴奏',
    '## 间奏',
    '**词**：',
    '（无歌词）',
    '**曲**：尾声',
  ].join('\n');
  const normalized = normalizeMvLyricsScript(raw, '暖光舞台');
  assert.equal(extractCleanLyrics(normalized), '测试甲');
  assert.ok(normalized.includes('主唱：测试甲'));
  assert.ok(!normalized.includes('**') && !normalized.includes('（无歌词）'));
  const prep = extractScriptPrep(normalized);
  assert.ok(!prep.characters.some((c) => /景|人|词|曲|动作|间奏|表演/.test(c.name)));
  assert.ok(prep.characters.some((c) => c.name === '主唱'));

  const actionOnly = ['## 第一段', '**景**：雨夜', '**人**：表演。舞步。伸手。转身。抬手。松手。微笑。', '**曲**：鼓点'].join('\n');
  assert.equal(extractCleanLyrics(normalizeMvLyricsScript(actionOnly, '舞台')), '');
});


test('parseStageBrief: 解析场景/人物/道具与可选高度，兼容全半角冒号', () => {
  const items = parseStageBrief(`场景 主舞台：霓虹雨夜街角，暖光招牌与湿润地面
人物 阿青: 深蓝外套，短发的青年
人物 阿禾：米色长裙，手持旧相机
道具 金属椅 0.45：拉丝不锈钢折叠椅
道具 招牌：弯月形霓虹灯箱`);

  assert.equal(items.length, 5);
  assert.deepEqual(items[0], { role: 'scene', name: '主舞台', brief: '霓虹雨夜街角，暖光招牌与湿润地面' });
  assert.equal(items[1]?.role, 'person');
  assert.equal(items[1]?.name, '阿青');
  assert.equal(items[1]?.brief, '深蓝外套，短发的青年');
  assert.equal(items[2]?.name, '阿禾');
  assert.deepEqual(items[3], { role: 'prop', name: '金属椅', brief: '拉丝不锈钢折叠椅', heightM: 0.45 });
  assert.deepEqual(items[4], { role: 'prop', name: '招牌', brief: '弯月形霓虹灯箱' });
});

test('parseStageBrief: 校验场景数量、演员道具上限、命名、高度与体积', () => {
  assert.throws(() => parseStageBrief(''), /至少需要 1 行「场景/);
  assert.throws(() => parseStageBrief('人物 阿青：缺少场景'), /必须有且仅有 1 个场景/);
  assert.throws(() => parseStageBrief('场景 一：A\n场景 二：B'), /只支持 1 个场景/);
  assert.throws(() => parseStageBrief('场景 舞台 A：描述\n林青：冒号前格式不对'), /需以/);
  assert.throws(() => parseStageBrief('场景 舞台缺冒号'), /缺少冒号/);
  assert.throws(() => parseStageBrief('场景 ：空名称'), /不能为空/);
  assert.throws(() => parseStageBrief('场景 舞台：描述\n人物 同名：A\n人物 同名：B'), /重复/);
  assert.throws(() => parseStageBrief('场景 舞台：描述\n道具 椅子 0.01：太矮'), /0\.05 到 5 米/);
  assert.throws(() => parseStageBrief('场景 舞台：描述\n道具 椅子 6：太高'), /0\.05 到 5 米/);
  assert.throws(() => parseStageBrief(`场景 舞台：描述\n人物 ${'一'.repeat(15)}：名字太长`), /名称最多 14 字/);
  assert.throws(() => parseStageBrief(`场景 舞台：${'长'.repeat(501)}`), /描述最多 500 字/);
  const seven = ['场景 舞台：描述', ...Array.from({ length: 7 }, (_, i) => `人物 角色${i}：描述`)].join('\n');
  assert.throws(() => parseStageBrief(seven), /至多 6 个/);
  // 6 个演员与道具混合恰好在边界内
  const boundary = [
    '场景 舞台：描述',
    ...Array.from({ length: 3 }, (_, i) => `人物 角色${i}：描述`),
    ...Array.from({ length: 3 }, (_, i) => `道具 道具${i} 1.2：描述`),
  ].join('\n');
  assert.equal(parseStageBrief(boundary).length, 7);
  const invalid = validateStageBrief('场景：只有描述');
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /第 1 行/);
});

test('estimateWorkflowPrepCalls: 统一布景按造型数量估算图与 3D 调用，并计入纯配乐', () => {
  const base = parseScriptProject('布景测试', '场景1：舞台\n主角：台词一\n主角：台词二');
  const project = { ...base, shots: base.shots.map((s) => ({ ...s, form: 'animation' as const })) };
  const stageBrief = '场景 主舞台：暖光舞台\n人物 主角：短发青年\n人物 配角：长发女性\n道具 吉他 1.1：原木民谣吉他\n道具 音箱 0.6：黑色监听音箱';
  const calls = estimateWorkflowPrepCalls(project, {
    modeId: 'mv-3d-auto',
    scriptText: '',
    stageBrief,
    sceneDetail: 'high',
    modelDetail: 'ultra',
    autoMusic: { provider: 'ace-step', prompt: '纯音乐', lyrics: '' },
  });
  // 1 场景 + 2 人物 + 2 道具，各 1 次概念图 + 1 次 3D；同布景跨镜头只算一次
  assert.equal(calls.musicCalls, 1);
  assert.equal(calls.sceneImageCalls, 1);
  assert.equal(calls.scene3dCalls, 1);
  assert.equal(calls.charImageCalls, 4);
  assert.equal(calls.char3dCalls, 4);
});

test('parseQuick3dDocument: 独行标记识别标题/时长/精细度/布景/正文，只把正文作为作品文本', () => {
  const raw = [
    '【标题】雨夜小店 第1集',
    '【时长】60秒',
    '【精细度】超高',
    '【布景】',
    '场景 街角小店：雨夜霓虹与暖黄门灯',
    '人物 林姐：围裙，干练短发',
    '道具 招牌 1.2：旧木牌与手写字体',
    '【正文】',
    '场景1：街角小店，雨夜霓虹',
    '林姐：这么晚还开门？',
    '阿哲：灯亮着，就说明有人在等。',
  ].join('\n');
  const doc = parseQuick3dDocument(raw);
  assert.equal(doc.hasMarkers, true);
  assert.equal(doc.title, '雨夜小店 第1集');
  assert.equal(doc.seconds, 60);
  assert.equal(doc.detail, 'ultra');
  assert.equal(doc.stage, '场景 街角小店：雨夜霓虹与暖黄门灯\n人物 林姐：围裙，干练短发\n道具 招牌 1.2：旧木牌与手写字体');
  assert.equal(doc.body, '场景1：街角小店，雨夜霓虹\n林姐：这么晚还开门？\n阿哲：灯亮着，就说明有人在等。');
  assert.deepEqual(doc.errors, []);
  assert.equal(validateStageBrief(doc.stage ?? '').ok, true);
});

test('parseQuick3dDocument: 无标记默认整段正文，支持只填正文再单独填布景；兼容英文档位与分钟时长', () => {
  const plain = parseQuick3dDocument('第一句歌词\n第二句歌词');
  assert.equal(plain.hasMarkers, false);
  assert.equal(plain.body, '第一句歌词\n第二句歌词');
  assert.equal(plain.stage, undefined);
  assert.deepEqual(plain.errors, []);

  const partial = parseQuick3dDocument('【标题】：纯正文模式\n【时长】1分\n【精细度】high\n第一行卖点\n第二行卖点');
  assert.equal(partial.title, '纯正文模式');
  assert.equal(partial.seconds, 60);
  assert.equal(partial.detail, 'high');
  assert.equal(partial.stage, undefined);
  assert.equal(partial.body, '第一行卖点\n第二行卖点');
  assert.deepEqual(partial.errors, []);

  const inlineBody = parseQuick3dDocument('【正文】直接写在标记行\n下一行正文');
  assert.equal(inlineBody.body, '直接写在标记行\n下一行正文');
});

test('parseQuick3dDocument: 非法时长/精细度/空布景给出可读错误且不产生假字段', () => {
  const bad = parseQuick3dDocument([
    '【时长】9999秒',
    '【精细度】神话',
    '【布景】',
    '【正文】',
    '仍需保留正文',
  ].join('\n'));
  assert.equal(bad.seconds, undefined);
  assert.equal(bad.detail, undefined);
  assert.equal(bad.stage, undefined);
  assert.equal(bad.body, '仍需保留正文');
  assert.ok(bad.errors.some((e) => e.includes('【时长】')));
  assert.ok(bad.errors.some((e) => e.includes('【精细度】')));
  assert.ok(bad.errors.some((e) => e.includes('【布景】')));

  const repeated = parseQuick3dDocument('【标题】第一版\n【标题】第二版\n正文');
  assert.equal(repeated.title, '第一版');
  assert.ok(repeated.errors.some((e) => e.includes('重复')));
});
