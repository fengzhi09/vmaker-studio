import assert from 'node:assert/strict';
import test from 'node:test';
import { getModelCards, type ModelCard } from './modelCards';

const ROLES = ['director', 'code', 'agent', 'reason', 'image', 'tts', 'music'] as const;
const SOURCES = ['mcode', 'minimax', 'local'] as const;

const ids = (role: (typeof ROLES)[number], source: (typeof SOURCES)[number]) =>
  getModelCards(role, source).map((card) => card.id);

test('每种能力与来源都返回完整且唯一的卡片', () => {
  for (const role of ROLES) {
    for (const source of SOURCES) {
      const cards = getModelCards(role, source);
      assert.ok(cards.length > 0, `${role}/${source} 缺模型卡`);
      assert.equal(new Set(cards.map((card) => card.id)).size, cards.length, `${role}/${source} 编号重复`);
      for (const card of cards) {
        assert.ok(card.id.trim().length > 0);
        assert.ok(card.title.trim().length > 0);
        assert.ok(card.description.trim().length > 0);
        assert.doesNotMatch(card.description, /[；;]/, `${role}/${source}/${card.id} 文案含分号`);
        if (card.href) {
          assert.match(card.href, /^https:\/\//);
          assert.ok(card.linkLabel?.trim());
        }
      }
      assert.ok(cards.some((card) => card.recommended === true), `${role}/${source} 缺推荐卡`);
    }
  }
});

test('文本模型卡编号与契约顺序一致并按能力推荐', () => {
  for (const source of ['minimax', 'mcode'] as const) {
    assert.deepEqual(ids('director', source), ['MiniMax-M4', 'MiniMax-M3.1-Flash']);
    assert.deepEqual(ids('code', source), ['MiniMax-M4', 'MiniMax-M3.1-Flash']);
    assert.deepEqual(ids('agent', source), ['MiniMax-M3.1-Flash', 'MiniMax-M4']);
    assert.deepEqual(ids('reason', source), ['MiniMax-M3.1-Flash', 'MiniMax-M4']);
    assert.equal(getModelCards('director', source).find((card) => card.recommended)?.id, 'MiniMax-M4');
    assert.equal(getModelCards('agent', source).find((card) => card.recommended)?.id, 'MiniMax-M3.1-Flash');
  }
  const [directorM4] = getModelCards('director', 'minimax');
  assert.match(directorM4.description, /剧本/);
  assert.match(directorM4.description, /复杂分镜/);
  const [agentFlash] = getModelCards('agent', 'minimax');
  assert.match(agentFlash.description, /快速改稿|调整剪辑参数/);
  assert.match(agentFlash.description, /不支持本系统的动作审查/);
  const [m4, flash] = getModelCards('code', 'minimax');
  assert.equal(m4.href, 'https://platform.minimax.io/docs/guides/models-intro');
  assert.equal(m4.linkLabel, '官方模型说明');
  assert.match(m4.description, /编程/);
  assert.match(m4.description, /动作检查/);
  assert.equal(flash.href, 'https://huggingface.co/MiniMaxAI/MiniMax-M3.1-Flash');
  assert.equal(flash.linkLabel, '官方模型卡');
  assert.match(flash.description, /快速改稿|调整剪辑参数/);
  assert.match(flash.description, /不支持本系统的动作审查/);
});

test('MiniMax API 生图、配音与直连音乐卡片', () => {
  const images = getModelCards('image', 'minimax');
  assert.deepEqual(images.map((card) => card.id), ['MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed']);
  assert.equal(images.find((card) => card.recommended)?.id, 'MiniMax-H3-Image');
  for (const card of images) {
    assert.equal(card.href, 'https://platform.minimax.io/docs/api-reference/image-generation-h3-generations');
    assert.equal(card.linkLabel, '官方文档');
  }
  assert.match(images[1].description, /不适配目前的人物和全景设计图/);

  const voices = getModelCards('tts', 'minimax');
  assert.deepEqual(voices.map((card) => card.id), ['speech-2.8-hd', 'speech-2.8-turbo']);
  assert.equal(voices.find((card) => card.recommended)?.id, 'speech-2.8-hd');
  for (const card of voices) {
    assert.equal(card.href, 'https://platform.minimax.io/docs/api-reference/speech-t2a-http');
    assert.equal(card.linkLabel, '官方文档');
  }

  const music = getModelCards('music', 'minimax');
  assert.equal(music.length, 1);
  assert.equal(music[0].id, 'default');
  assert.equal(music[0].href, 'https://platform.minimax.io/docs/api-reference/music-generation');
  assert.equal(music[0].linkLabel, '官方文档');
  assert.equal(music[0].description, '使用工作台的 MiniMax 授权调用 music-2.6，需要账号开通音乐权限');
  assert.match(music[0].description, /音乐权限/);
  assert.doesNotMatch(music[0].description, /沿用原有直连绑定/);
});

test('MCODE 媒体能力只展示平台自动选择且不声称版本', () => {
  for (const role of ['image', 'tts', 'music'] as const) {
    const cards = getModelCards(role, 'mcode');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].id, 'auto');
    assert.equal(cards[0].title, '平台自动选择');
    assert.equal(cards[0].href, 'https://github.com/MiniMax-AI/minimax-code');
    assert.match(cards[0].description, /不指定具体版本/);
  }
});

test('本地模型卡使用已核实的官方模型卡链接', () => {
  for (const role of ['director', 'code', 'agent', 'reason'] as const) {
    const cards = getModelCards(role, 'local');
    assert.deepEqual(cards.map((card) => card.id), ['Qwen/Qwen3.5-9B']);
    assert.equal(cards[0].title, 'Qwen3.5-9B');
    assert.equal(cards[0].href, 'https://huggingface.co/Qwen/Qwen3.5-9B');
    assert.equal(cards[0].linkLabel, '官方模型卡');
    assert.equal(cards[0].recommended, true);
  }
  const image = getModelCards('image', 'local');
  assert.deepEqual(image.map((card) => card.id), ['Qwen/Qwen-Image']);
  assert.equal(image[0].title, 'Qwen-Image');
  assert.equal(image[0].href, 'https://huggingface.co/Qwen/Qwen-Image');
  assert.equal(image[0].linkLabel, '官方模型卡');

  const tts = getModelCards('tts', 'local');
  assert.deepEqual(tts.map((card) => card.id), [
    'omnivoice',
    'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
    'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
  ]);
  assert.deepEqual(tts.map((card) => card.title), ['OmniVoice Q8', 'Qwen3-TTS 1.7B', 'Qwen3-TTS 0.6B']);
  assert.match(tts[0].description, /64 个中英/);
  assert.equal(tts[0].href, 'https://huggingface.co/Serveurperso/OmniVoice-GGUF');
  assert.deepEqual(tts.slice(1).map((card) => card.description), [
    '9 个预设音色，可按台词调整情绪和节奏',
    '同样 9 个音色，适合试音，不支持情绪指令',
  ]);
  assert.deepEqual(tts.slice(1).map((card) => card.href), [
    'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
    'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
  ]);
  assert.equal(tts.find((card) => card.recommended)?.id, 'omnivoice');
  assert.equal(tts.filter((card) => card.recommended).length, 1);
  for (const card of tts) assert.equal(card.linkLabel, '官方模型卡');
});

test('本地音乐区分 ACE-Step 与自定义音乐服务', () => {
  const cards = getModelCards('music', 'local');
  assert.deepEqual(cards.map((card) => card.id), ['ace-step', 'minimax-compatible']);
  assert.equal(cards[0].href, 'https://huggingface.co/ACE-Step/Ace-Step1.5');
  assert.equal(cards[0].linkLabel, '官方模型卡');
  assert.equal(cards[0].recommended, true);
  assert.match(cards[0].description, /配乐/);
  assert.match(cards[0].description, /人声/);
  assert.equal(cards[1].title, '自定义音乐服务');
  assert.match(cards[1].description, /\/v1\/music_generation/);
  assert.match(cards[1].description, /服务实际型号/);
  assert.doesNotMatch(cards[1].title + cards[1].description, /MiniMax/);
  assert.equal(cards[1].href, 'https://platform.minimax.io/docs/api-reference/music-generation');
  assert.equal(cards[1].linkLabel, '官方文档');
});

test('共享卡片与数组不可被调用方改写', () => {
  const cards = getModelCards('code', 'mcode') as ModelCard[];
  assert.throws(() => { cards.push(cards[0]); });
  assert.throws(() => { cards[0].title = 'x'; });
  assert.deepEqual(getModelCards('code', 'mcode').map((card) => card.title), ['MiniMax-M4', 'MiniMax-M3.1-Flash']);
  assert.deepEqual(getModelCards('unknown' as never, 'mcode'), []);
});
