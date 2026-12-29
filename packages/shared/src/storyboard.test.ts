import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildStoryboard,
  extractCleanLyrics,
  extractScriptPrep,
  fitShotFrames,
  looksLikeMvProductionDraft,
  manualMvStoryboard,
  normalizeMvLyricsScript,
  parseScriptProject,
  readMvSource,
  StoryboardPlanSchema,
  StoryboardRequestSchema,
  validateStoryboard,
  type StoryboardRequest,
} from './index';

const structuredMv = [
  '## 第一段',
  '**景**：雨夜旧街，霓虹映在水洼',
  '**人**：主角撑伞走进画面，抬头看灯，脚步停下。转身望向橱窗。',
  '**词**：',
  '晚风吹过旧街巷',
  '这一刻不必匆忙',
  '**曲**：缓慢民谣吉他前奏',
  '## 第二段',
  '**景:** 暖光咖啡馆门口',
  '**人：** 推门而入，抖落雨滴',
  '**词:**',
  '抬起手和夜空干杯',
  '把想念唱给明天',
  '**曲：** 鼓点渐强',
].join('\n');

test('looksLikeMvProductionDraft 只识别歌词+场景/曲的明确制作稿', () => {
  assert.equal(looksLikeMvProductionDraft(structuredMv), true, '景+词+曲制作稿');
  assert.equal(looksLikeMvProductionDraft(['## 第一段', '**歌词**', '晚风吹过', '**场景**：天台夜景'].join('\n')), true, 'Markdown 独占一行与场景别名');
  assert.equal(looksLikeMvProductionDraft(['- 词：一句歌词', '- 曲：钢琴长音'].join('\n')), true, '列表标记与音乐别名');
  assert.equal(looksLikeMvProductionDraft(['词：一句歌词', '音乐：轻快'].join('\n')), true, '音乐别名');
  assert.equal(looksLikeMvProductionDraft('词：只有歌词'), false, '缺少场景或曲字段');
  assert.equal(looksLikeMvProductionDraft('景：海边\n人：主角奔跑'), false, '缺少歌词字段');
  assert.equal(looksLikeMvProductionDraft('## 码头清晨\n阿海：船影靠岸了。'), false, '普通标题与角色不算制作稿');
  assert.equal(looksLikeMvProductionDraft('场景1：码头\n阿海：船影靠岸了。'), false, '普通场次头不算制作稿');
  assert.equal(looksLikeMvProductionDraft('   '), false);
});

test('结构化 MV 稿：景/人/曲/章节标题不进入歌词，歌词按章保留原文', () => {
  const source = readMvSource(structuredMv);
  assert.equal(source.structured, true);
  assert.deepEqual(source.chapters, ['第一段', '第二段']);
  assert.equal(source.lines.length, 4);
  assert.deepEqual(source.lines.map((l) => l.id), [1, 2, 3, 4]);
  assert.deepEqual(source.lines.map((l) => l.text), ['晚风吹过旧街巷', '这一刻不必匆忙', '抬起手和夜空干杯', '把想念唱给明天']);
  assert.deepEqual(source.lines.map((l) => l.chapter), ['第一段', '第一段', '第二段', '第二段']);
  assert.equal(source.lyrics, '晚风吹过旧街巷\n这一刻不必匆忙\n抬起手和夜空干杯\n把想念唱给明天');
  for (const bad of ['第一段', '第二段', '雨夜旧街', '主角撑伞', '推开', '推门', '吉他', '鼓点', '景', '人', '曲']) {
    assert.ok(!source.lyrics.includes(bad), `歌词不应包含 ${bad}`);
  }
  assert.equal(extractCleanLyrics(structuredMv), source.lyrics);
  const normalized = normalizeMvLyricsScript(structuredMv, '暖光舞台');
  assert.ok(!/(?:^|\n)(?:\*\*)?(?:景|人|词|曲)(?:\*\*)?[：:]/.test(normalized), '景人词曲标签不能原样成为角色');
  const prep = extractScriptPrep(normalized);
  assert.deepEqual(prep.characters.map((c) => c.name), ['主唱']);
  assert.equal(prep.characters[0]!.shotIndices.length, 4);
});

test('结构化稿兼容全角半角冒号、Markdown 冒号内外、块引用、列表与独占一行标记', () => {
  const raw = [
    '> ## 第三段',
    '> - **景**：天台夜景',
    '> - **人：** 主唱仰望天空',
    '> - **词**',
    '> 第一行歌词',
    '> 第二行歌词',
    '> - **曲**：钢琴长音',
    '## 第四段',
    '1. **景** : 清晨街道',
    '2. **词：**第三行歌词',
    '3. **曲**: 木吉他扫弦',
  ].join('\n');
  const source = readMvSource(raw);
  assert.equal(source.structured, true);
  assert.deepEqual(source.lines.map((l) => l.text), ['第一行歌词', '第二行歌词', '第三行歌词']);
  assert.deepEqual(source.lines.map((l) => l.chapter), ['第三段', '第三段', '第四段']);
  assert.ok(!source.lyrics.includes('天台') && !source.lyrics.includes('主唱仰望'));
  assert.ok(!source.lyrics.includes('钢琴') && !source.lyrics.includes('木吉他'));
});

test('空词/无明示唱词：宁可空也不把动作或曲说明当歌词，且标签不作为歌手', () => {
  const noLyrics = ['## 第一段', '**景**：雨夜', '**人**：主角奔跑，摔倒在地，抬头喘息。', '**曲**：鼓点渐强'].join('\n');
  const source = readMvSource(noLyrics);
  assert.equal(source.structured, true);
  assert.deepEqual(source.lines, []);
  assert.equal(source.lyrics, '');
  assert.equal(extractCleanLyrics(noLyrics), '');

  const emptyField = ['## 第一段', '**景**：空舞台', '**词**：', '**曲**：钟声'].join('\n');
  assert.equal(readMvSource(emptyField).lyrics, '');
  assert.ok(!normalizeMvLyricsScript(noLyrics, '暖光舞台').includes('**景**'));
  const normalized = normalizeMvLyricsScript(noLyrics, '暖光舞台');
  assert.ok(!/景：|人：.*主角|曲：|\*\*/.test(normalized), '制作说明格式不应原样成为角色标签');
});

test('纯歌词：场次、歌手署名、结构标签、独唱合唱标签与反复结构不误认，重复行保留独立编号', () => {
  const raw = [
    '歌手：周深',
    '场景1：雨夜街口',
    '[Verse]',
    '[独唱]',
    '主唱：晚风吹过旧街巷',
    '晚风吹过旧街巷',
    '[Chorus]',
    '[合唱] 抬起手和夜空干杯',
    '[Chorus]',
    '抬起手和夜空干杯',
    '[独唱：轻声]这一刻不必匆忙',
  ].join('\n');
  const source = readMvSource(raw);
  assert.equal(source.structured, false);
  assert.deepEqual(source.lines.map((l) => l.text), [
    '晚风吹过旧街巷',
    '晚风吹过旧街巷',
    '抬起手和夜空干杯',
    '抬起手和夜空干杯',
    '这一刻不必匆忙',
  ]);
  assert.deepEqual(source.chapters, ['[Verse]', '[Chorus]', '[Chorus]']);
  assert.deepEqual(source.lines.map((l) => l.chapter), ['[Verse]', '[Verse]', '[Chorus]', '[Chorus]', '[Chorus]']);
  assert.ok(source.lyrics.includes('[Verse]'));
  assert.ok(source.lyrics.includes('[独唱]'));
  assert.ok(source.lyrics.includes('[合唱]'));
  assert.equal(source.lyrics.split('[Chorus]').length - 1, 2);
  assert.ok(!source.lyrics.includes('歌手'));
  assert.ok(!source.lyrics.includes('周深'));
  assert.ok(!source.lyrics.includes('场景1'));
  assert.ok(!source.lyrics.includes('主唱'));
  assert.ok(!source.lines.some((l) => l.text.includes('独唱') || l.text.includes('轻声')));
  assert.ok(source.lyrics.includes('[独唱：轻声]'), '独唱标签只作为结构标签保留，不进入歌词单位');
});

test('超长歌词按标点或 64 字上限拆分，内容不丢失且每单位不超过 64 字', () => {
  const line = '第一段很长的歌词，'.repeat(9) + '结尾没有标点'.repeat(8);
  const source = readMvSource(line);
  assert.ok(source.lines.length > 1);
  assert.ok(source.lines.every((l) => Array.from(l.text).length <= 64));
  assert.ok(source.lines.every((l) => Array.from(l.text).length >= 1));
  assert.equal(source.lines.map((l) => l.text).join(''), line);
  assert.deepEqual(source.lines.map((l) => l.id), source.lines.map((_, i) => i + 1));
});

test('手动分镜：按章合并多行歌词、不按标点拆镜、保留章内景和动作与空段', () => {
  const raw = [
    structuredMv,
    '## 第三段',
    '**景**：间奏天台，风很大',
    '**人**：主唱背对镜头缓缓转身',
    '## 第四段',
    '**景**：清晨街道',
    '**词**：',
    '我们，不分开，一直走，到天亮',
    '## 第五段',
    '**景**：清晨街道',
    '**词**：',
    '再次唱起这段副歌',
  ].join('\n');
  const request: StoryboardRequest = { kind: 'mv', raw };
  const plan = manualMvStoryboard(request);
  assert.equal(plan.shots.length, 5);
  assert.deepEqual(plan.shots.map((s) => s.lyricIds), [[1, 2], [3, 4], [], [5], [6]]);
  assert.equal(plan.shots[0]!.scene, '雨夜旧街，霓虹映在水洼');
  assert.match(plan.shots[0]!.direction, /主角撑伞走进画面，抬头看灯，脚步停下。转身望向橱窗。/);
  assert.match(plan.shots[0]!.direction, /雨夜旧街/);
  assert.match(plan.shots[0]!.direction, /缓慢民谣吉他前奏/);
  assert.match(plan.shots[2]!.direction, /主唱背对镜头缓缓转身/);
  assert.ok(plan.shots[2]!.caption && plan.shots[2]!.caption.length > 0, '空段需要有非空画面字幕');
  assert.equal(plan.shots[3]!.lyricIds!.length, 1, '逗号不拆镜');
  assert.deepEqual(plan.shots[3]!.chapter, '第四段');
  assert.deepEqual(plan.shots[4]!.chapter, '第五段', '同名/不同章节分别成镜');
  assert.ok(plan.shots.every((s) => s.seconds >= 1 && s.seconds <= 60));
  const validated = validateStoryboard(request, plan);
  assert.equal(validated.shots.length, 5);
  const built = buildStoryboard(request, plan);
  assert.equal(built.shots.length, 5);
  assert.equal(built.shots[0]!.draft.caption, '晚风吹过旧街巷\n这一刻不必匆忙');
  assert.equal(built.shots[2]!.draft.caption, plan.shots[2]!.caption);
  assert.equal(built.shots[0]!.speaker, '主唱');
});

test('手动分镜：超过 64 字的段落只在行边界装入更多镜，不按标点拆行；超长说明显式报错不截断', () => {
  const longA = '甲'.repeat(30);
  const longB = '乙'.repeat(30);
  const raw = ['## 第一段', '**词**：', longA, longB, '丙'.repeat(40)].join('\n');
  const plan = manualMvStoryboard({ kind: 'mv', raw });
  assert.deepEqual(plan.shots.map((s) => s.lyricIds), [[1, 2], [3]]);
  assert.equal(buildStoryboard({ kind: 'mv', raw }, plan).shots[0]!.draft.caption, longA + '\n' + longB);

  const longAction = '动作'.repeat(600);
  const tooLong = ['## 第一段', '**景**：街角', '**人**：' + longAction, '**词**：', '一句歌词'].join('\n');
  assert.throws(() => manualMvStoryboard({ kind: 'mv', raw: tooLong }), /1000/);
});

test('手动分镜：纯歌词按段落合并，带场景头与多段场景不错位；非 MV 报错', () => {
  const raw = [
    '[Verse]',
    '第一行歌词，带逗号',
    '第二行歌词',
    '[Chorus]',
    '副歌第一行',
    '副歌第二行',
    '副歌第三行',
  ].join('\n');
  const plan = manualMvStoryboard({ kind: 'mv', raw });
  assert.equal(plan.shots.length, 2);
  assert.deepEqual(plan.shots[0]!.lyricIds, [1, 2]);
  assert.deepEqual(plan.shots[1]!.lyricIds, [3, 4, 5]);
  assert.deepEqual(plan.shots.map((s) => s.chapter), ['[Verse]', '[Chorus]']);
  assert.throws(() => manualMvStoryboard({ kind: 'product', raw: '产品卖点' }), /仅适用于 MV/);
});

test('validateStoryboard：MV 顺序/覆盖/越界/重复/长度/空镜 caption 与非法 speaker 校验', () => {
  const req: StoryboardRequest = { kind: 'mv', raw: structuredMv };
  const base = (lyricIds: number[], extra: Record<string, unknown> = {}) => ({
    chapter: '第一段',
    seconds: 5,
    direction: '雨夜街头，主角缓缓抬头。',
    lyricIds,
    speaker: '主唱',
    ...extra,
  });
  const valid = validateStoryboard(req, { shots: [base([1, 2]), base([3, 4], { chapter: '第二段' })] });
  assert.equal(valid.shots.length, 2);

  assert.throws(() => validateStoryboard(req, { shots: [base([2, 1]), base([3, 4])] }), /按原顺序|期望编号 1/);
  assert.throws(() => validateStoryboard(req, { shots: [base([1]), base([3, 4])] }), /期望编号 2/);
  assert.throws(() => validateStoryboard(req, { shots: [base([1, 2]), base([3, 3, 4])] }), /重复引用/);
  assert.throws(() => validateStoryboard(req, { shots: [base([1, 2]), base([3, 4, 9])] }), /超出范围/);
  assert.throws(() => validateStoryboard(req, { shots: [base([1, 2])] }), /未覆盖全部歌词/);
  assert.throws(() => validateStoryboard(req, { shots: [base([1, 2]), base([3, 4], { lyricIds: [] })] }), /非空字幕|期望编号 3/);
  assert.throws(() => validateStoryboard(req, { shots: [base([1, 2], { speaker: '景' })] }), /说话人/);
  assert.throws(() => validateStoryboard(req, { shots: [base([1, 2], { speaker: '场景1' })] }), /说话人/);
  assert.throws(() => validateStoryboard(req, { shots: [base([1, 2], { speaker: '张三：你好' })] }), /说话人/);
  assert.throws(() => validateStoryboard(req, { shots: [base([1, 2], { speaker: '主角走在雨里转身离开又停下脚步回头' })] }), /说话人/);
  assert.throws(() => validateStoryboard(req, { shots: [base([1, 2], { lyricIds: [5] })] }), /超出范围/);

  const longLineRaw = '甲'.repeat(40) + '\n' + '乙'.repeat(30);
  assert.throws(() => validateStoryboard({ kind: 'mv', raw: longLineRaw }, {
    shots: [base([1, 2], { lyricIds: [1, 2] })],
  }), /64 字/);

  const interludeReq: StoryboardRequest = { kind: 'mv', raw: '第一句\n第二句' };
  assert.throws(() => validateStoryboard(interludeReq, {
    shots: [{ chapter: '间奏', seconds: 3, direction: '舞台空镜', lyricIds: [] }, { chapter: '一', seconds: 3, direction: '画面', lyricIds: [1, 2] }],
  }), /非空字幕/);
  const ok = validateStoryboard(interludeReq, {
    shots: [
      { chapter: '间奏', seconds: 3, direction: '舞台空镜', lyricIds: [], caption: '间奏' },
      { chapter: '一', seconds: 3, direction: '画面', lyricIds: [1, 2] },
    ],
  });
  assert.equal(ok.shots[0]!.caption, '间奏');
  const built = buildStoryboard(interludeReq, ok);
  assert.equal(built.shots[0]!.draft.caption, '间奏', '空镜字幕不能当歌词回填');
  assert.equal(built.shots[1]!.draft.caption, '第一句\n第二句');
});

test('validateStoryboard：非 MV 必须 caption 且禁止 lyricIds；字段边界与 speaker 校验', () => {
  const productReq: StoryboardRequest = { kind: 'product', raw: '航空级钛合金机身，磁吸快充一放即合' };
  assert.throws(() => validateStoryboard(productReq, { shots: [{ chapter: '卖点', seconds: 4, direction: '产品特写' }] }), /字幕/);
  assert.throws(() => validateStoryboard(productReq, { shots: [{ chapter: '卖点', seconds: 4, direction: '产品特写', lyricIds: [], caption: '钛合金机身' }] }), /歌词编号/);
  const productPlan = validateStoryboard(productReq, {
    shots: [{ chapter: '卖点', seconds: 4, direction: '产品特写', caption: '航空级钛合金机身' }],
  });
  const productBuilt = buildStoryboard(productReq, productPlan);
  assert.equal(productBuilt.shots[0]!.draft.caption, '航空级钛合金机身');
  assert.equal(productBuilt.shots[0]!.speaker, undefined);
  assert.equal(productBuilt.shots[0]!.frames, 120);
  const prep = extractScriptPrep(productBuilt.scriptText);
  assert.equal(prep.shotScenes.length, 1);
  assert.equal(prep.shotCharacters.length, 1);

  const generalReq: StoryboardRequest = { kind: 'general', raw: '第一句。第二句。' };
  assert.throws(() => validateStoryboard(generalReq, { shots: [{ chapter: '开头', seconds: 1, direction: '画面', caption: '字幕' }], extra: 1 } as unknown), /不支持的字段/);
  const okGrammar = StoryboardPlanSchema.parse({ shots: [{ chapter: '开头', seconds: 1.5, direction: '画面', caption: '第一句。' }] });
  assert.equal(okGrammar.shots[0]!.seconds, 1.5);
  assert.throws(() => StoryboardRequestSchema.parse({ kind: 'mv', raw: 'x', extra: 1 }), /不支持/);
});

test('validateStoryboard/buildStoryboard：时长边界、精确帧数与 trackFrames 对齐、scriptText 每镜一一对应', () => {
  const raw = ['第一句词', '第二句词', '第三句词', '第四句词'].join('\n');
  const req: StoryboardRequest = { kind: 'mv', raw, trackFrames: 300 };
  const plan = validateStoryboard(req, {
    shots: [
      { chapter: '第一段', seconds: 1, direction: '开场', scene: '雨夜', lyricIds: [1] },
      { chapter: '第一段', seconds: 2, direction: '推进', scene: '雨夜', lyricIds: [2] },
      { chapter: '第二段', seconds: 3, direction: '副歌', scene: '舞台', lyricIds: [3] },
      { chapter: '第二段', seconds: 4, direction: '收尾', scene: '舞台', lyricIds: [4], speaker: '女声' },
    ],
  });
  const built = buildStoryboard(req, plan);
  assert.equal(built.shots.reduce((sum, s) => sum + s.frames, 0), 300);
  assert.ok(built.shots.every((s) => s.frames >= 30 && s.frames <= 1800));
  assert.deepEqual(built.shots.map((s) => s.frames), fitShotFrames([1, 2, 3, 4], 300));
  assert.deepEqual(built.shots.map((s) => s.speaker), ['主唱', '主唱', '主唱', '女声']);
  assert.deepEqual(built.shots.map((s) => s.draft.caption), ['第一句词', '第二句词', '第三句词', '第四句词']);
  assert.ok(built.shots.every((s, i) => s.draft.title === plan.shots[i]!.chapter));
  const prep = extractScriptPrep(built.scriptText);
  assert.equal(prep.shotScenes.length, built.shots.length);
  assert.equal(prep.shotCharacters.length, built.shots.length);
  assert.deepEqual(prep.shotScenes, ['雨夜', '雨夜', '舞台', '舞台']);
  assert.ok(prep.characters.some((c) => c.name === '主唱' && c.shotIndices.join(',') === '0,1,2'));
  assert.ok(prep.characters.some((c) => c.name === '女声' && c.shotIndices.join(',') === '3'));
  assert.ok(!prep.characters.some((c) => /景|人|词|曲|第一段/.test(c.name)), '制作标签不能成为角色');

  const noTrack: StoryboardRequest = { kind: 'mv', raw };
  const framesBuilt = buildStoryboard(noTrack, {
    shots: [
      { chapter: '一', seconds: 1, direction: 'a', lyricIds: [1] },
      { chapter: '二', seconds: 1.01, direction: 'b', lyricIds: [2] },
      { chapter: '三', seconds: 60, direction: 'c', lyricIds: [3] },
      { chapter: '四', seconds: 59.99, direction: 'd', lyricIds: [4] },
    ],
  });
  assert.deepEqual(framesBuilt.shots.map((s) => s.frames), [30, 30, 1800, 1800]);
  assert.ok(framesBuilt.shots.every((s) => s.frames >= 30 && s.frames <= 1800));

  assert.throws(() => validateStoryboard({ kind: 'mv', raw }, {
    shots: [{ chapter: '一', seconds: 0.5, direction: 'a', lyricIds: [1, 2, 3, 4] }],
  }), /时长/);
  assert.throws(() => validateStoryboard({ kind: 'mv', raw }, {
    shots: [{ chapter: '一', seconds: 60.01, direction: 'a', lyricIds: [1, 2, 3, 4] }],
  }), /时长/);
  assert.throws(() => validateStoryboard({ kind: 'mv', raw, trackFrames: 59 }, {
    shots: [
      { chapter: '一', seconds: 1, direction: 'a', lyricIds: [1, 2] },
      { chapter: '二', seconds: 1, direction: 'b', lyricIds: [3, 4] },
    ],
  }), /无法与曲目时长/);

  const longRaw = '甲'.repeat(30001);
  const longRequest = StoryboardRequestSchema.parse({ kind: 'general', raw: longRaw });
  assert.equal(longRequest.raw.length, 30001, '有效长稿不被业务字数上限拦截');
  const longValidated = validateStoryboard({ kind: 'general', raw: longRaw }, {
    shots: [{ chapter: '一', seconds: 1, direction: 'a', caption: '字幕' }],
  });
  assert.equal(longValidated.shots.length, 1);
  assert.throws(() => StoryboardRequestSchema.parse({ kind: 'general', raw: '  \n  ' }), /不能为空/);
  assert.throws(() => StoryboardRequestSchema.parse({ kind: 'general', raw: '有效\uD800非法' }), /非法字符/);
});

test('fitShotFrames：30..1800 加权分配精确总帧数，越界与非法输入中文报错', () => {
  assert.deepEqual(fitShotFrames([1, 3], 180), [45, 135]);
  assert.deepEqual(fitShotFrames([1, 1, 1], 90), [30, 30, 30]);
  assert.deepEqual(fitShotFrames([1, 1, 1], 5400), [1800, 1800, 1800]);
  const bounded = fitShotFrames([100, 1, 1], 200);
  assert.equal(bounded.reduce((a, b) => a + b, 0), 200);
  assert.ok(bounded.every((v) => v >= 30 && v <= 1800));
  assert.deepEqual(bounded, [140, 30, 30]);
  const uneven = fitShotFrames([1, 1, 1], 100);
  assert.equal(uneven.reduce((a, b) => a + b, 0), 100);
  assert.ok(uneven.every((v) => v === 33 || v === 34));
  const many = fitShotFrames(Array.from({ length: 50 }, (_, i) => i + 1), 7777);
  assert.equal(many.length, 50);
  assert.equal(many.reduce((a, b) => a + b, 0), 7777);
  assert.ok(many.every((v) => v >= 30 && v <= 1800));
  assert.throws(() => fitShotFrames([1, 1], 59), /无法与 2 个镜头/);
  assert.throws(() => fitShotFrames([1, 1], 3601), /无法与 2 个镜头/);
  assert.throws(() => fitShotFrames([], 100), /不能为空/);
  assert.throws(() => fitShotFrames([1, 0], 100), /权重/);
  assert.throws(() => fitShotFrames([1, -2], 100), /权重/);
  assert.throws(() => fitShotFrames([1, Number.NaN], 100), /权重/);
  assert.throws(() => fitShotFrames([1, 1], 100.5), /整数/);
});

test('readMvSource：LRC 时间码、多时间前缀与元数据清理，raw 原样保留', () => {
  const lrc = ['[ar:周深]', '[ti:晚风]', '[00:04.3]样本文字甲', '[00:07.0][00:09.00]样本文字乙', '[Verse]', '[00:10.00]结构句'].join('\n');
  const source = readMvSource(lrc);
  assert.deepEqual(source.lines.map((l) => l.text), ['样本文字甲', '样本文字乙', '结构句']);
  assert.deepEqual(source.lines.map((l) => l.id), [1, 2, 3]);
  assert.ok(source.lyrics.includes('[Verse]'), '保留已有 Verse 编曲结构');
  assert.ok(!source.lyrics.includes('ar:') && !source.lyrics.includes('周深') && !source.lyrics.includes('ti:'));

  const inlineTime = readMvSource('[00:01.0]我[00:02.0]还在\n第一句：保留');
  assert.deepEqual(inlineTime.lines.map((l) => l.text), ['我[00:02.0]还在', '第一句：保留']);

  const structured = ['## 第一段', '**词**：', '[00:03.00]测试词甲', '[ar:周深]', '[00:05.00][00:06.00]测试词乙', '**曲**：放慢'].join('\n');
  assert.deepEqual(readMvSource(structured).lines.map((l) => l.text), ['测试词甲', '测试词乙']);

  const raw = '[00:04.3]样本文字甲';
  assert.equal(StoryboardRequestSchema.parse({ kind: 'mv', raw }).raw, raw, '传给模型的 raw 保留原始时间码');
});

test('readMvSource：分隔线、舞台说明、片名标题与动作七句不污染唱词，字段标记格式兼容', () => {
  const raw = [
    '## 《片名》 MV 分段制作稿',
    '### 第一段：雨夜',
    '**景**',
    '傍晚旧街',
    '**人**：',
    '表演。舞步。伸手。转身。抬手。松手。微笑。',
    '**词**',
    '歌词甲',
    '',
    '',
    '---',
    '***',
    '___',
    '**曲：**',
    '伴奏渐强',
    '### 第二段 间奏',
    '**词**：',
    '（无歌词）',
    '纯音乐',
    '[Instrumental]',
    '**曲**：尾声',
  ].join('\n');
  const source = readMvSource(raw);
  assert.equal(source.structured, true);
  assert.equal(source.lyrics, '歌词甲');
  assert.deepEqual(source.chapters, ['第一段：雨夜', '第二段 间奏'], '片名标题单独不成章');
  assert.deepEqual(source.lines.map((l) => l.text), ['歌词甲']);
  for (const bad of ['---', '***', '___', '无歌词', '纯音乐', 'Instrumental', '表演', '舞步', '微笑', '伴奏']) {
    assert.ok(!source.lyrics.includes(bad), `歌词不应包含 ${bad}`);
  }
  const plan = manualMvStoryboard({ kind: 'mv', raw });
  assert.equal(plan.shots.length, 2);
  assert.deepEqual(plan.shots.map((s) => s.chapter), ['第一段：雨夜', '第二段 间奏']);
  assert.deepEqual(plan.shots.map((s) => s.lyricIds), [[1], []]);
  assert.match(plan.shots[0]!.direction, /景：傍晚旧街/);
  assert.match(plan.shots[0]!.direction, /人：表演。舞步。伸手。转身。抬手。松手。微笑。/);

  const normalized = normalizeMvLyricsScript(raw, '舞台');
  assert.equal(extractCleanLyrics(normalized), '歌词甲');
  assert.ok(!normalized.includes('（无歌词）') && !normalized.includes('[Instrumental]'));
  assert.ok(!extractCleanLyrics(normalizeMvLyricsScript(['## 第一段', '**景**：雨夜', '**人**：表演。舞步。伸手。转身。抬手。松手。微笑。', '**曲**：鼓点'].join('\n'), '舞台')).includes('表演'));

  const boldBoth = ['## 第一段', '**景：** **傍晚海边**', '**人:** **奔跑。转身。**', '**词：** **一句唱词**', '**曲**：**钢琴**'].join('\n');
  const boldSource = readMvSource(boldBoth);
  assert.equal(boldSource.lyrics, '一句唱词');
  const boldPlan = manualMvStoryboard({ kind: 'mv', raw: boldBoth });
  assert.match(boldPlan.shots[0]!.direction, /傍晚海边/);
  assert.match(boldPlan.shots[0]!.direction, /奔跑。转身。/);
});

test('合法纯歌词：冒号不丢词、普通人名不当字段、重复清洗幂等、原型键不当标签', () => {
  const raw = [
    '歌手：周深',
    '晚风：吹过旧街巷',
    '小明：你好',
    '他说：我还在等你',
    '主唱：这一刻不必匆忙',
    '甲：甲说',
    '周深：真实歌手句',
  ].join('\n');
  const source = readMvSource(raw);
  assert.equal(source.structured, false);
  assert.deepEqual(source.lines.map((l) => l.text), [
    '晚风：吹过旧街巷', '小明：你好', '他说：我还在等你', '这一刻不必匆忙', '甲说', '真实歌手句',
  ]);
  const again = readMvSource(source.lyrics);
  assert.equal(again.lyrics, source.lyrics, '重复清洗保持幂等');

  for (const bad of ['toString：这不是字段', 'constructor：这不是字段', '__proto__：这不是字段']) {
    const parsed = readMvSource(bad);
    assert.equal(parsed.structured, false);
    assert.deepEqual(parsed.lines.map((l) => l.text), [bad]);
    assert.equal(parsed.lyrics, bad);
  }

  const chorus = ['## 副歌', '**词**：', '第一句', '## 副歌', '**词**：', '第二句'].join('\n');
  const chorusSource = readMvSource(chorus);
  assert.deepEqual(chorusSource.chapters, ['副歌', '副歌'], '同名章节重复保留副歌');
  assert.deepEqual(chorusSource.lines.map((l) => l.chapter), ['副歌', '副歌']);
  const chorusPlan = manualMvStoryboard({ kind: 'mv', raw: chorus });
  assert.equal(chorusPlan.shots.length, 2);
  assert.deepEqual(chorusPlan.shots.map((s) => s.chapter), ['副歌', '副歌']);

  const req: StoryboardRequest = { kind: 'mv', raw: '第一句\n第二句' };
  const speakerPlan = validateStoryboard(req, {
    shots: [
      { chapter: '一', seconds: 2, direction: 'a', lyricIds: [1], speaker: '主唱' },
      { chapter: '一', seconds: 2, direction: 'b', lyricIds: [2], speaker: '周深' },
    ],
  });
  const speakerBuilt = buildStoryboard(req, speakerPlan);
  assert.deepEqual(speakerBuilt.shots.map((s) => s.speaker), ['主唱', '周深'], '保留主唱与真实歌手名字');
});

test('buildStoryboard：空镜不强加主唱、scene 保留且限长、同章多镜与准备索引一致', () => {
  const raw = '第一句\n第二句';
  const req: StoryboardRequest = { kind: 'mv', raw };
  const plan = validateStoryboard(req, {
    shots: [
      { chapter: '间奏', seconds: 3, direction: '舞台空镜推近', scene: '雨夜舞台', lyricIds: [], caption: '间奏' },
      { chapter: '第一段', seconds: 3, direction: '雨夜舞台中推镜', scene: '雨夜舞台', lyricIds: [1] },
      { chapter: '第一段', seconds: 3, direction: '舞台特写', scene: '长场景'.repeat(20), lyricIds: [2] },
    ],
  });
  const built = buildStoryboard(req, plan);
  assert.equal(built.shots[0]!.speaker, undefined, '无歌词间奏不强加主唱');
  assert.equal(built.shots[1]!.speaker, '主唱', '唱词镜继续默认主唱');
  assert.equal(built.shots[0]!.cinema?.scene, '雨夜舞台');
  assert.ok(built.shots[0]!.direction!.includes('雨夜舞台'));
  assert.equal(built.shots[1]!.direction, '雨夜舞台中推镜', '方向里已有场景描述不重复追加');
  assert.equal(built.shots[2]!.cinema, undefined, '超过 cinema.scene 限制时不全量写入');
  assert.ok(built.shots[2]!.direction!.startsWith('舞台特写'));
  assert.ok(built.shots[2]!.direction!.includes('长场景'));
  assert.ok(Array.from(built.shots[2]!.direction!).length <= 1000);

  const fullDir = '动'.repeat(1000);
  const fullBuilt = buildStoryboard(req, {
    shots: [{ chapter: '一', seconds: 2, direction: fullDir, scene: '很长的场景描述'.repeat(10), lyricIds: [1, 2] }],
  });
  assert.equal(fullBuilt.shots[0]!.direction, fullDir, '不损坏原方向文本也不超 1000 字');
  assert.equal(fullBuilt.shots[0]!.cinema, undefined);

  const prep = extractScriptPrep(built.scriptText);
  assert.equal(prep.shotScenes.length, built.shots.length);
  assert.equal(prep.shotCharacters.length, built.shots.length);
  assert.deepEqual(prep.shotCharacters[0], []);
  assert.deepEqual(prep.shotCharacters[1], ['主唱']);
  assert.ok(!prep.characters.some((c) => c.name === '间奏'), '間奏标题不成为角色');

  const sameChapter = validateStoryboard(req, {
    shots: [
      { chapter: '副歌', seconds: 2, direction: '一', lyricIds: [1] },
      { chapter: '副歌', seconds: 2, direction: '二', lyricIds: [2] },
    ],
  });
  const sameBuilt = buildStoryboard(req, sameChapter);
  assert.deepEqual(sameBuilt.shots.map((s) => s.draft.title), ['副歌', '副歌']);
  const samePrep = extractScriptPrep(sameBuilt.scriptText);
  assert.deepEqual(samePrep.shotScenes, ['副歌', '副歌']);
  assert.equal(samePrep.shotCharacters.length, 2);
});
