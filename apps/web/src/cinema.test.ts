import assert from 'node:assert/strict';
import test from 'node:test';
import { builtinAssets, makeProject, ProjectSchema, type Cinema, type Project } from '@vmaker/shared';
import { runAutomatic } from './automatic';
import { applyCinema, suggestedPrompt } from './cinemaPrompt';
import { sameProjectContent } from './editor';
import { animationParams, defaultPrompt } from './generation';
import { directedProject } from './shotCreation';

const reference = 'b'.repeat(64);
const setting: Cinema = {
  character: '齐耳短发阿青，右手提篮', scene: '船头向画右，前景有柳树',
  action: '挥手', end: '低头看向篮子', light: '夕阳逆光', framing: '全景', move: '缓推', reference,
};

test('跨镜复用只覆盖指定组，换场、换人或写入起势中断承接，调序后以相邻镜头为准', () => {
  const base = makeProject('船', '桥边。\n她来了。\n船到了。');
  base.shots[1].cinema = { action: '抬手', framing: '近景' };
  const shots = applyCinema(base.shots, 0, setting, 'all', 'setting');
  assert.ok(!sameProjectContent(base, { ...base, shots }));
  assert.deepEqual(shots[1].cinema, { character: setting.character, scene: setting.scene, reference, action: '抬手', framing: '近景' });
  assert.deepEqual(ProjectSchema.parse(JSON.parse(JSON.stringify({ ...base, shots }))).shots[1].cinema, shots[1].cinema);
  const [first, next, last] = shots;
  const prompt = defaultPrompt(next, first);
  for (const s of ['齐耳短发阿青', '低头看向篮子', '抬手', '近景', '船头向画右']) assert.ok(prompt.includes(s));
  assert.doesNotMatch(prompt, /挥手|夕阳/);
  assert.doesNotMatch(defaultPrompt(next, last), /低头看向篮子/);
  for (const patch of [{ start: '跑动' }, { scene: '雨巷' }, { character: '小梁' }]) {
    assert.doesNotMatch(defaultPrompt({ ...next, cinema: { ...next.cinema, ...patch } }, first), /低头看向篮子/);
  }
});

test('所有设定填满时，画面说明、上片文案与尾部构图约束都保留，图片与动画不超过 1500 字', () => {
  const base = makeProject('限长', '夜。\n渡。');
  const cinema: Cinema = { ...setting, character: '青'.repeat(70), scene: '江'.repeat(52), action: '走'.repeat(44),
    end: '落'.repeat(32), angle: '高位俯拍', focus: '浅焦', framing: '特写', light: '暖调侧光' };
  const [a,b] = applyCinema(base.shots, 0, cinema, 'all', 'all');
  b.direction = '🌙'.repeat(1000);
  b.draft = { title: '题'.repeat(32), caption: '声'.repeat(64) };
  const prompt = defaultPrompt(b,a);
  assert.match(prompt, /无黑边无文字/);
  assert.ok(prompt.includes(b.draft.caption));
  assert.ok(prompt.includes(b.direction));
  const animation = animationParams(b, b.draft, a);
  assert.equal(animation.camera?.angle, '高位俯拍');
  assert.doesNotMatch(JSON.stringify(animation), /图1|bbbbbbbb/);
  for (const text of [prompt, animation.prompt, suggestedPrompt('长'.repeat(1500), b, a)]) {
    assert.ok(Array.from(text).length <= 1500);
    assert.match(text, /承上镜落点起势|落点/);
  }
});

test('导演设定保留，拒绝模型指定本地参考图和非法参数', () => {
  const shot = { narration: '小船划过。', direction: '水面平静', cinema: { character: '红围巾', end: '抬头' } };
  const project = directedProject({ title: '小船', shots: [shot] });
  assert.deepEqual(project.shots[0].cinema, shot.cinema);
  assert.throws(() => directedProject({ title: '小船', shots: [{ ...shot, cinema: { reference } }] }));
  for (const cinema of [{ angle: '高空飞行' }, { light: '瞎写' }, { reference: 'https://example.com' }, { end: '夜'.repeat(33) }, { role: 'abc' }]) {
    assert.equal(ProjectSchema.safeParse({ ...project, shots: [{ ...project.shots[0], cinema }] }).success, false);
  }
});

test('自动模式只传上片正文，只有选定参考的图片请求带摘要，动画带相机设定和上镜落点', async () => {
  const p = makeProject('船', '离岸。\n上船。\n出发。');
  p.shots = applyCinema(p.shots, 0, setting, 'all', 'all');
  for (const s of p.shots) s.draft.caption = '未确认草稿';
  p.shots[0].form = 'image';
  p.shots[1].form = 'animation';
  p.shots[2].form = 'image';
  p.shots[2].cinema = undefined;
  const calls: Record<string, unknown>[] = [];
  const request = async (method: string, params: Record<string, unknown>) => {
    if (method === 'media.ai.status') return { image: 'MiniMax-H3-Image', tts: 'speech-01' };
    if (method === 'project.save.one') {
      const project = params.project as Project;
      return { ...project, revision: project.revision + 1 };
    }
    const id = 'e'.repeat(64);
    if (method === 'media.voice.generate') return { id, ...params, frames: 30, model: 'speech-01' };
    calls.push(params);
    return { id, prompt: params.prompt, model: 'MiniMax-M4', frames: 30 };
  };
  await runAutomatic(p, new AbortController().signal, () => {}, () => {}, request as NonNullable<Parameters<typeof runAutomatic>[4]>);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].reference, reference);
  assert.doesNotMatch(JSON.stringify(calls), /未确认草稿/);
  assert.match(String(calls[1].prompt), /承上镜落点起势：低头看向篮子/);
  assert.match(JSON.stringify(calls[1].camera), /缓推/);
  assert.ok(!('reference' in calls[1]) && !('reference' in calls[2]));
});

test('人物、场景与动作可分组套用，不串用起势，素材信息只按需提交', () => {
  const [rock, folk, city, valley] = builtinAssets;
  const actionAsset = builtinAssets[12];
  const value: Cinema = { characterAsset: rock, sceneAsset: city, actionAsset, end: '指向远处' };
  const p = makeProject('镜头', '一。\n二。\n三。');
  const [a, b, c] = applyCinema(p.shots, 0, value, 'all', 'setting');
  assert.deepEqual(b.cinema, { characterAsset: rock, sceneAsset: city });
  assert.ok(!animationParams(p.shots[0], p.shots[0].draft).look);
  const first = animationParams(a, a.draft);
  assert.deepEqual(first.look, { characterAsset: rock, sceneAsset: city });
  for (const term of ['阿焰', '霓虹高架', rock.color, city.color, 'young', 'river', actionAsset.description]) {
    assert.ok(first.prompt.includes(term));
  }
  assert.doesNotMatch(first.prompt, /5a110000/);
  assert.match(defaultPrompt(b, a), /指向远处/);
  assert.doesNotMatch(defaultPrompt({ ...b, cinema: { ...b.cinema, characterAsset: { ...rock, color: '#013456' } } }, a), /指向远处/);
  const other = applyCinema([a, b, c], 1, { characterAsset: folk, sceneAsset: valley, actionAsset }, 'rest', 'action');
  assert.deepEqual(other[2].cinema, { ...c.cinema, actionAsset });
  assert.match(animationParams(other[1], other[1].draft).prompt, /青禾.*girl[\s\S]*山谷小镇.*dock/);
  assert.doesNotMatch(defaultPrompt(other[1], a), /girl|dock|指向远处/);
  assert.equal(applyCinema(other, 1, {}, 'one', 'all')[1].cinema, undefined);
  assert.equal(applyCinema(other, 1, { character: '路人' }, 'all', 'setting')[2].cinema?.characterAsset, undefined);
  assert.throws(() => directedProject({ title: '剧本', shots: [{ narration: '走路', direction: '侧拍', cinema: value }] }));
  for (const invalid of [{ characterAsset: city }, { sceneAsset: { ...city, model: 'untrusted' } }, { actionAsset: rock }]) {
    assert.equal(ProjectSchema.safeParse({ ...p, shots: [{ ...a, cinema: invalid }] }).success, false);
  }
});

test('人物与场景快照在自动补齐中使用，动作仅描述，不单独触发模型请求', async () => {
  const [characterAsset, , sceneAsset] = builtinAssets;
  const p = makeProject('高架', '向前。');
  p.shots[0].form = 'animation';
  p.shots[0].cinema = { characterAsset, sceneAsset, actionAsset: builtinAssets[12] };
  const calls: Record<string, unknown>[] = [];
  const call = async (method: string, params: Record<string, unknown>) => {
    if (method === 'media.ai.status') return { image: 'MiniMax-H3-Image', tts: 'speech-01' };
    if (method === 'project.save.one') {
      const current = params.project as Project;
      return { ...current, revision: current.revision + 1 };
    }
    const id = 'c'.repeat(64);
    if (method === 'media.voice.generate') return { id, ...params, frames: 30, model: 'speech-01' };
    calls.push(params);
    return { id, prompt: params.prompt, model: 'MiniMax-M4', frames: 30 };
  };
  await runAutomatic(p, new AbortController().signal, () => {}, () => {}, call as NonNullable<Parameters<typeof runAutomatic>[4]>);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].look, { characterAsset, sceneAsset });
  assert.match(String(calls[0].prompt), /小跑站定/);
});

test('混合批次中后续动画引擎不兼容时，不先发起其他计费请求', async () => {
  const p = makeProject('预检', '一。\n二。');
  p.shots[0].form = 'image';
  p.shots[1].form = 'animation';
  p.shots[1].cinema = { characterAsset: builtinAssets[0] };
  const methods: string[] = [];
  const call = async (method: string, params: object) => {
    methods.push(method);
    assert.deepEqual(params, { look: p.shots[1].cinema });
    throw new Error('EGL 不支持素材库');
  };
  await assert.rejects(runAutomatic(p, new AbortController().signal, () => {}, () => {}, call), /EGL/);
  assert.deepEqual(methods, ['media.ai.status']);
});
