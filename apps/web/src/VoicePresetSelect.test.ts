import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

async function mount() {
  const entry = fileURLToPath(new URL('./__fixture_media_dialog.tsx', import.meta.url));
  const result = await build({
    configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'MediaDialogFixture', formats: ['iife'] } },
    plugins: [{
      name: 'media-dialog-fixture',
      resolveId: id => id === entry ? id : null,
      load: id => id === entry ? SOURCE : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const reload = async () => {
    await page.goto('http://127.0.0.1:' + address.port);
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
  };
  return { page, reload, close: async () => { server.close(); await browser.close(); } };
}

const SOURCE = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { makeDemo } from '../../../packages/shared/src/index';
  import './studio.css';
  import './v5.css';
  import { MediaDialog } from './MediaDialog';
  const project = makeDemo();
  (window as any).__commits = [];
  const editor: any = {
    project, view: 'board', frame: 0, playing: false, dirty: false, notice: '', canUndo: false, canRedo: false,
    selectedSound: null, selectSound() {}, setSounds() {}, setView() {}, setFrame() {}, setPlaying() {},
    toast() {}, undo() {}, redo() {}, replace() {}, markSaved() {}, placeEdit() {},
    commit(next: any) { (window as any).__commits.push(next); },
  };
  createRoot(document.querySelector('#root')).render(
    <MediaDialog e={editor} initialId={project.shots[0].id} onClose={() => {}} onAuto={() => {}} />
  );
`;

function settings(tts: Record<string, unknown>, routeTts = 'local') {
  return {
    revision: 1,
    routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: routeTts },
    local: { tts },
    choices: { tts: tts.model ?? 'speech-2.8-hd' },
    minimaxHasKey: false,
    mcodeInstalled: true,
    music: { revision: 1, provider: 'official', profiles: {} },
  };
}

function wire(page: any, state: { settings: any; settingsCalls: number; voices: any[] }) {
  return page.routeWebSocket('**/ws', (socket: any) => socket.onMessage((message: any) => {
    const { id, method, params } = JSON.parse(String(message));
    if (method === 'provider.settings.get') {
      state.settingsCalls += 1;
      socket.send(JSON.stringify({ id, ok: true, result: structuredClone(state.settings) }));
      return;
    }
    if (method === 'media.ai.status') {
      socket.send(JSON.stringify({ id, ok: true, result: { image: 'MiniMax', tts: state.settings.local.tts?.url ?? '未配置', reason: '' } }));
      return;
    }
    if (method === 'media.voice.generate') {
      state.voices.push(params);
      socket.send(JSON.stringify({ id, ok: true, result: {
        id: 'v'.repeat(64), text: params.text, voice: params.voice, speed: params.speed, frames: 30, model: state.settings.local.tts?.model ?? '',
      } }));
      return;
    }
    socket.send(JSON.stringify({ id, ok: false, error: { message: '不支持的方法 ' + method } }));
  }));
}

test('非本地 OmniVoice 打开 AI 制作不出现 OmniVoice 预置或说明，保留原默认音色输入', { skip: !existsSync(chrome) }, async () => {
  const cases = [
    { routeTts: 'minimax', tts: {} },
    { routeTts: 'local', tts: { url: 'http://127.0.0.1:9880', model: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice', hasKey: false, voice: 'zh_female' } },
  ];
  for (const item of cases) {
    const state = { settings: settings(item.tts, item.routeTts), settingsCalls: 0, voices: [] as any[] };
    const { page, reload, close } = await mount();
    try {
      await wire(page, state);
      await reload();
      const dialog = page.getByRole('dialog', { name: 'AI 制作' });
      await dialog.waitFor();
      await page.waitForFunction(() => !document.body.innerText.includes('正在读取模型状态'));
      const control = dialog.locator('#mdlg-voice');
      assert.equal(await control.evaluate((el: HTMLElement) => el.tagName), 'INPUT');
      assert.equal(await control.inputValue(), 'male-qn-qingse');
      assert.equal(await dialog.locator('datalist').count(), 0);
      assert.equal(await dialog.locator('select optgroup').count(), 0);
      assert.ok(!(await dialog.innerText()).includes('OmniVoice'));
      assert.equal(state.settingsCalls, 1);
    } finally {
      await close();
    }
  }
});

test('本地 OmniVoice 使用中文分组原生下拉、自定义输入可切回并生成所选音色', { skip: !existsSync(chrome) }, async () => {
  const state = {
    settings: settings({ url: 'http://127.0.0.1:8003/v1', model: 'omnivoice', hasKey: false, voice: 'en-f-senior-4' }, 'local'),
    settingsCalls: 0,
    voices: [] as any[],
  };
  const { page, reload, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: 'AI 制作' });
    await dialog.waitFor();
    const control = dialog.locator('#mdlg-voice');
    await page.waitForFunction(() => (document.querySelector('#mdlg-voice') as HTMLElement | null)?.tagName === 'SELECT');
    assert.equal(await control.inputValue(), 'en-f-senior-4');
    const firstOption = await control.locator('option').first().innerText();
    assert.match(firstOption, /默认音色（当前配置：.*en-f-senior-4/);
    assert.equal(await control.locator('optgroup').count(), 16);
    const groupLabels = await control.locator('optgroup').evaluateAll((els: Element[]) => els.map(el => el.getAttribute('label')));
    for (const label of ['中文 男声 少年', '中文 女声 青年', '英文 男声 中年', '英文 女声 老年']) {
      assert.ok(groupLabels.includes(label), '缺少分组 ' + label);
    }
    assert.ok(groupLabels.every((label: string | null) => !!label && /^[中文英文]+ [男女]声 [少年青年中年老年]+$/.test(label)));
    const options = await control.locator('optgroup option').allInnerTexts();
    assert.ok(options.includes('中文 女声 青年 2'));
    assert.ok(options.includes('英文 女声 老年 3'));
    assert.ok(!options.includes('英文 女声 老年 4'), '默认音色已在首项展示，不应在分组重复');
    assert.ok((await dialog.innerText()).includes('OmniVoice 可选 64 个预置音色'));

    await control.selectOption('zh-f-teen-2');
    assert.equal(await control.inputValue(), 'zh-f-teen-2');
    await dialog.getByRole('button', { name: /生成配音/ }).click();
    await page.waitForFunction(() => (window as any).__commits.length === 1);
    assert.equal(state.voices[0].voice, 'zh-f-teen-2');

    await control.selectOption('__custom_voice__');
    const customInput = dialog.locator('#mdlg-voice');
    assert.equal(await customInput.evaluate((el: HTMLElement) => el.tagName), 'INPUT');
    assert.equal(await customInput.inputValue(), 'zh-f-teen-2');
    await customInput.fill('my-custom-voice');
    assert.equal(await customInput.inputValue(), 'my-custom-voice');
    await dialog.getByRole('button', { name: '选择预置音色' }).click();
    const backToSelect = dialog.locator('#mdlg-voice');
    assert.equal(await backToSelect.evaluate((el: HTMLElement) => el.tagName), 'SELECT');
    assert.equal(await backToSelect.inputValue(), 'en-f-senior-4');
    await backToSelect.selectOption('__custom_voice__');
    await dialog.locator('#mdlg-voice').fill('my-custom-voice-2');
    await dialog.getByRole('button', { name: /生成配音/ }).click();
    await page.waitForFunction(() => (window as any).__commits.length === 2);
    assert.equal(state.voices[1].voice, 'my-custom-voice-2');
    assert.equal(state.settingsCalls, 1);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await dialog.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth), true);
    const switchButton = dialog.getByRole('button', { name: '选择预置音色' });
    const switchBox = await switchButton.boundingBox();
    assert.ok(switchBox && switchBox.x >= 0 && switchBox.x + switchBox.width <= 390);
  } finally {
    await close();
  }
});
