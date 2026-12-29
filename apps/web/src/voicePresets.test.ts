import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OMNIVOICE_DEFAULT_VOICE, OMNIVOICE_MODEL, OMNIVOICE_URL, VOICE_PRESETS, isOmnivoiceModel,
} from './voicePresets';

test('OmniVoice 预置 64 个中英男女老中青少音色，每组 4 个按 1-4 编号', () => {
  assert.equal(VOICE_PRESETS.length, 64);
  assert.equal(new Set(VOICE_PRESETS.map((preset) => preset.id)).size, 64);
  assert.equal(OMNIVOICE_MODEL, 'omnivoice');
  assert.equal(OMNIVOICE_URL, 'http://127.0.0.1:8003/v1');
  assert.equal(OMNIVOICE_DEFAULT_VOICE, 'zh-m-youth-1');
  assert.ok(VOICE_PRESETS.some((preset) => preset.id === 'zh-f-teen-4'));
  assert.ok(VOICE_PRESETS.some((preset) => preset.id === 'en-m-middle-2'));
  assert.ok(VOICE_PRESETS.every((preset) => /^(zh|en)-(m|f)-(teen|youth|middle|senior)-[1-4]$/.test(preset.id)));
  assert.ok(VOICE_PRESETS.every((preset) => preset.label.endsWith(' ' + preset.index)));

  const groups = new Map<string, number[]>();
  for (const preset of VOICE_PRESETS) {
    const list = groups.get(preset.group) ?? [];
    list.push(preset.index);
    groups.set(preset.group, list);
  }
  assert.equal(groups.size, 16);
  for (const [group, indexes] of groups) {
    assert.deepEqual(indexes, [1, 2, 3, 4], group);
  }
  for (const lang of ['中文', '英文']) {
    for (const gender of ['男声', '女声']) {
      for (const age of ['少年', '青年', '中年', '老年']) {
        assert.ok(groups.has(`${lang} ${gender} ${age}`));
      }
    }
  }
  assert.equal(isOmnivoiceModel('omnivoice'), true);
  assert.equal(isOmnivoiceModel(' OmniVoice '), true);
  assert.equal(isOmnivoiceModel('Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice'), false);
});
