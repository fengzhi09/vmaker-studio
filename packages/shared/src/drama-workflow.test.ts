import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AudioLibrarySchema,
  CinemaSchema,
  extractScriptPrep,
  LibraryAssetSchema,
  looksLikeDramaScript,
  parseScriptProject,
  ProjectSchema,
} from './index';

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);

test('短剧剧本解析：剥离场景头和说话人前缀，保留说话人、场次说明和剧集归属', () => {
  const script = [
    '场景1：雨夜霓虹街角，星河旅店门口',
    '林深（低声）：这间旅店，三年前不是已经关门了吗？',
    '苏晚推开玻璃门，提着暖黄色煤油灯。',
    '苏晚：关门的是白天的世界，不是雨夜的。',
  ].join('\n');

  assert.equal(looksLikeDramaScript(script), true);
  assert.equal(looksLikeDramaScript('今天天气很好。\n我们一起去公园。'), false);

  const series = { name: '星河旅店', season: 1, episode: 1 };
  const project = parseScriptProject('星河旅店 S01E01 雨夜来客', script, series);
  assert.equal(ProjectSchema.safeParse(project).success, true);
  assert.deepEqual(project.series, series);
  assert.equal(project.shots.length, 3);

  assert.equal(project.shots[0].speaker, '林深');
  assert.equal(project.shots[0].draft.caption, '这间旅店，三年前不是已经关门了吗？');
  assert.doesNotMatch(project.shots[0].draft.caption, /林深|场景1/);
  assert.match(project.shots[0].direction ?? '', /雨夜霓虹街角/);
  assert.match(project.shots[0].direction ?? '', /低声/);

  assert.equal(project.shots[1].speaker, undefined);
  assert.equal(project.shots[1].draft.caption, '苏晚推开玻璃门，提着暖黄色煤油灯。');

  assert.equal(project.shots[2].speaker, '苏晚');
  assert.equal(project.shots[2].draft.caption, '关门的是白天的世界，不是雨夜的。');
});

test('素材库与摄影契约：支持场景生图、2D人物定妆图与音色、多人物同框和双参考图', () => {
  const scene = LibraryAssetSchema.parse({
    id: crypto.randomUUID(),
    kind: 'scene',
    name: '星河旅店大堂',
    model: 'city',
    color: '#ff502d',
    description: '雨夜复古木质大堂，暖黄吊灯与湿润石板入口',
    series: '星河旅店',
    image: {
      id: HEX_A,
      brief: '雨夜复古旅店大堂，拱形彩色玻璃门微微开启，前台铜铃与暖黄煤油灯映出长长倒影，远处窗外霓虹闪烁。',
      model: 'MiniMax-H3-Image',
    },
  });
  assert.equal(scene.kind, 'scene');
  assert.equal(scene.image?.id, HEX_A);

  const c1 = LibraryAssetSchema.parse({
    id: crypto.randomUUID(),
    kind: 'character',
    name: '林深',
    model: 'man',
    color: '#384e71',
    description: '深灰风衣男侦探',
    series: '星河旅店',
    portrait: { id: HEX_B, brief: '28 岁男侦探，微卷黑短发，深灰长风衣。', model: 'local' },
    voice: 'male-qn-jingying',
    speed: 1.05,
  });
  const c2 = LibraryAssetSchema.parse({
    id: crypto.randomUUID(),
    kind: 'character',
    name: '苏晚',
    model: 'girl',
    color: '#ffc350',
    description: '复古长裙旅店老板娘',
    series: '星河旅店',
    voice: 'female-yujie',
    speed: 0.95,
  });

  const cinema = CinemaSchema.parse({
    characterAsset: c1,
    characterAssets: [c1, c2],
    sceneAsset: scene,
    reference: HEX_B,
    sceneReference: HEX_A,
  });
  assert.equal(cinema.characterAssets?.length, 2);
  assert.equal(cinema.sceneReference, HEX_A);
});

test('音频素材库契约：支持保存带歌词、风格描述和剧目标签的复用曲目', () => {
  const parsed = AudioLibrarySchema.parse({
    revision: 1,
    assets: [{
      id: crypto.randomUUID(),
      name: '星河旅店主题曲',
      kind: 'music',
      src: HEX_A,
      sourceFrames: 30 * 90,
      model: 'music-3.0',
      series: '星河旅店',
      prompt: '雨夜爵士钢琴与大提琴',
      lyrics: '[Verse]\n雨落霓虹街角\n[Chorus]\n星河旅店等你归来',
    }],
  });
  assert.equal(parsed.assets[0].series, '星河旅店');
  assert.match(parsed.assets[0].lyrics ?? '', /\[Chorus\]/);
});

test('通读剧本 extractScriptPrep 自动提取去重场景与人物清单并关联镜头索引', () => {
  const script = [
    '场景1：雨夜霓虹街角，星河旅店门口',
    '林深（低声）：这间旅店，三年前不是已经关门了吗？',
    '苏晚推开玻璃门，手里提着暖黄色煤油灯。',
    '苏晚：关门的是白天的世界，不是雨夜的。',
    '场景2：旅店大堂，复古木前台',
    '林深：麻烦开一间房。',
  ].join('\n');
  const prep = extractScriptPrep(script);
  assert.deepEqual(prep.scenes.map((s) => s.name), ['雨夜霓虹街角', '旅店大堂']);
  assert.deepEqual(prep.scenes[0].shotIndices, [0, 1, 2]);
  assert.deepEqual(prep.scenes[1].shotIndices, [3]);
  assert.deepEqual(prep.characters.map((c) => c.name), ['林深', '苏晚']);
  assert.equal(prep.characters[0].lineCount, 2);
  assert.deepEqual(prep.characters[0].shotIndices, [0, 3]);
  // 第 2 镜动作描写提到了苏晚，应自动关联给苏晚
  assert.deepEqual(prep.characters[1].shotIndices, [2, 1]);
  assert.match(prep.characters[1].brief, /煤油灯/);
});

test('extractScriptPrep 自动跳过旁白/画外音标签，不把广告旁白当成需要定妆的人物', () => {
  const adScript = [
    '场景1：暗金冷光商业科技棚拍，极简拉丝金属机身',
    '旁白：航空级精雕金属机身，一眼惊艳的极简工业美学。',
    '广告旁白：三组刀头高速旋转，干湿双剃。',
    'VO：磁吸快充一放即合。',
  ].join('\n');
  const prep = extractScriptPrep(adScript);
  assert.equal(prep.scenes.length, 1);
  assert.deepEqual(prep.scenes[0].shotIndices, [0, 1, 2]);
  assert.deepEqual(prep.characters, []);
  assert.equal(prep.shotScenes.length, 3);
  assert.deepEqual(prep.shotCharacters, [[], [], []]);
});
