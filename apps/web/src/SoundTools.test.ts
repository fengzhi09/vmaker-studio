import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { FPS, type SoundClip } from '@vmaker/shared';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

test('音乐来源互不串用，MCODE 保留完整原曲，确认添加后才改动时间线', { skip: !existsSync(chrome) }, async () => {
  const projectId = crypto.randomUUID();
  const original: SoundClip = {
    id: crypto.randomUUID(), src: 'a'.repeat(64), model: 'music-2.6', name: '原配乐', kind: 'music',
    frames: FPS, sourceFrames: 6 * FPS, start: 0, offset: 0, fadeIn: 0, fadeOut: 0, gain: 0.8, muted: false, loop: false,
  };
  const entry = fileURLToPath(new URL('./sounds-fixture.tsx', import.meta.url));
  const result = await build({
    configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'SoundsFixture', formats: ['iife'] } },
    plugins: [{
      name: 'sounds-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import './studio.css';
        import './v5.css';
        import { SoundTools } from './SoundTools';
        function Fixture() {
          const [sounds, setSounds] = React.useState([${JSON.stringify(original)}]);
          const project = { id: '${projectId}', shots: [{ frames: ${3 * FPS} }], sounds };
          const e = { project, frame: 0, setSounds, selectSound() {} };
          return <><SoundTools e={e} muted/><output>{JSON.stringify(sounds)}</output></>;
        }
        createRoot(document.querySelector('#root')).render(<Fixture/>);
      ` : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const mp3 = execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'sine=duration=6', '-f', 'mp3', 'pipe:1']);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((request, response) => {
    if (request.url?.endsWith('.mp3')) response.writeHead(200, { 'content-type': 'audio/mpeg' }).end(mp3);
    else response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const src = 'b'.repeat(64);
    const asset = { src, model: 'mcode-music', sourceFrames: 6 * FPS };
    const requests: unknown[] = [];
    let official = false;
    await page.routeWebSocket('**/ws', socket => socket.onMessage(message => {
      const { id, method, params } = JSON.parse(String(message));
      if (method === 'music.settings.get') {
        socket.send(JSON.stringify({ id, ok: true, result: { revision: 1, provider: 'mcode', profiles: {} } }));
        return;
      }
      if (method === 'media.music.status') {
        socket.send(JSON.stringify(params.provider === 'mcode' || official
          ? { id, ok: true, result: { music: params.provider === 'mcode' ? asset.model : 'music-3.0' } }
          : { id, ok: false, error: { message: '官方未配置' } }));
        return;
      }
      requests.push({ method, params });
      socket.send(JSON.stringify(params.lyrics
        ? { id, ok: true, result: asset }
        : { id, ok: false, error: { message: '生成失败' } }));
    }));
    await page.route('**/media/import', route => route.fulfill({ json: { sound: { ...asset, model: 'local' } } }));
    await page.goto('http://127.0.0.1:' + address.port);
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    const provider = page.locator('#soundProvider');
    const prompt = page.locator('#soundPrompt');
    const submit = page.locator('.soundSource button[type=submit]');
    const options = page.locator('#soundList option');
    const tracks = async (): Promise<SoundClip[]> => JSON.parse(await page.locator('output').innerText());
    await page.locator('#soundTools').click();
    assert.equal(await provider.inputValue(), 'mcode');
    assert.match(await provider.locator('option[value=mcode]').innerText(), /MCODE Agent · MiniMax 音乐/);
    assert.equal(await provider.locator('option[value=official]').count(), 1);
    assert.match(await provider.locator('option[value=official]').innerText(), /MiniMax API · 音乐/);
    assert.equal(await provider.locator('option').filter({ hasText: 'MiniMax' }).count(), 2);
    assert.ok(!(await provider.innerText()).includes('平台默认'));
    await prompt.fill(' 机器摇滚 ');
    await submit.click();
    assert.equal(await prompt.getAttribute('aria-invalid'), 'true');
    const description = '机器人乐队演奏的重型摇滚，副歌齐唱';
    const lyrics = '充电站的灯灭了\n我用心跳敲出节拍';
    await prompt.fill(' ' + description);
    await page.locator('#soundLyrics').fill('词'.repeat(601));
    await submit.click();
    assert.equal(await page.locator('#soundLyrics:focus').count(), 1);
    assert.deepEqual(requests, []);
    await page.locator('#soundLyrics').fill('  ');
    await submit.click();
    await page.getByText('生成失败').waitFor();
    const usageContext = { projectId, shot: 1 };
    const music = { provider: 'mcode', kind: 'music', prompt: description, usageContext };
    assert.deepEqual(requests, [{ method: 'media.music.generate', params: music }]);
    await provider.selectOption('official');
    await page.getByText(/云端音乐未开放/).waitFor();
    assert.ok(await submit.isDisabled());
    await provider.selectOption('mcode');
    await page.locator('#soundSongName').fill('断电以后 ');
    await page.locator('#soundLyrics').fill(lyrics);
    await page.getByRole('tab', { name: '导入声音' }).click();
    await page.locator('#soundImport').setInputFiles({ name: '导入.mp3', buffer: mp3, mimeType: 'audio/mpeg' });
    await page.getByText(/试听原音 · 本机/).waitFor();
    await page.getByRole('tab', { name: '生成声音' }).click();
    official = true;
    await page.locator('#sound-effect').check();
    assert.equal(await prompt.inputValue(), '');
    await prompt.fill('清脆木琴');
    await submit.click();
    await page.getByText('生成失败').waitFor();
    assert.deepEqual(requests[1], { method: 'media.music.generate', params: { kind: 'effect', prompt: '清脆木琴', usageContext } });
    await page.locator('#sound-music').check();
    assert.equal(await provider.inputValue(), 'mcode');
    assert.equal(await prompt.inputValue(), ' ' + description);
    assert.equal(await page.locator('#soundLyrics').inputValue(), lyrics);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.locator('.soundSource button[type=submit]:enabled').waitFor();
    await page.getByRole('button', { name: '确认生成歌曲' }).evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await page.getByRole('button', { name: '加入时间线' }).waitFor();
    await page.getByText(/试听原音 · MCODE/).waitFor();
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2], { method: 'media.music.generate', params: { ...music, songName: '断电以后', lyrics } });
    assert.ok(await page.locator('#soundDialog').evaluate(el => el.scrollWidth === el.clientWidth));
    assert.match(await options.first().innerText(), /待添加.*断电以后/);
    assert.deepEqual(await tracks(), [original]);
    await page.locator('#soundDialog .soundAdvanced summary').click();
    assert.equal(await page.locator('#sound-frames').inputValue(), '3');
    const player = page.getByLabel('试听原音 断电以后');
    assert.equal(await player.getAttribute('src'), '/media/' + src + '.mp3');
    await player.evaluate(async (audio: HTMLAudioElement) => { await audio.play(); audio.pause(); });
    assert.ok(await player.evaluate((audio: HTMLAudioElement) => audio.duration >= 5.9));
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('link', { name: '下载完整 MP3' }).click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), '断电以后.mp3');
    assert.deepEqual(await readFile(await download.path()), mp3);
    await page.getByRole('button', { name: '加入时间线' }).click();
    const [old, added] = await tracks();
    assert.deepEqual(old, original);
    assert.equal(added.model, 'mcode-music');
    assert.equal(added.name, '断电以后');
    assert.equal(added.sourceFrames, 6 * FPS);
    assert.equal(added.frames, 3 * FPS);
  } finally {
    server.close();
    await browser.close();
  }
});


test('旧官方设置保留一个 MiniMax 入口并可继续使用，保存设置后切换为 MiniMax 音乐', { skip: !existsSync(chrome) }, async () => {
  const projectId = crypto.randomUUID();
  const src = 'd'.repeat(64);
  const entry = fileURLToPath(new URL('./sounds-fixture.tsx', import.meta.url));
  const result = await build({
    configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'SoundsFixture', formats: ['iife'] } },
    plugins: [{
      name: 'sounds-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import './studio.css';
        import './v5.css';
        import { SoundTools } from './SoundTools';
        function Fixture() {
          const [sounds, setSounds] = React.useState([]);
          const project = { id: '${projectId}', shots: [{ frames: ${3 * FPS} }], sounds };
          const e = { project, frame: 0, setSounds, selectSound() {} };
          return <><SoundTools e={e} muted/><output>{JSON.stringify(sounds)}</output></>;
        }
        createRoot(document.querySelector('#root')).render(<Fixture/>);
      ` : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    let settings: any = { revision: 2, provider: 'official', profiles: {} };
    const saves: any[] = [];
    const requests: any[] = [];
    await page.routeWebSocket('**/ws', socket => socket.onMessage(message => {
      const { id, method, params } = JSON.parse(String(message));
      if (method === 'music.settings.get') {
        socket.send(JSON.stringify({ id, ok: true, result: structuredClone(settings) }));
        return;
      }
      if (method === 'music.settings.save') {
        saves.push(params);
        settings = { revision: settings.revision + 1, provider: params.provider, profiles: { ...settings.profiles } };
        socket.send(JSON.stringify({ id, ok: true, result: structuredClone(settings) }));
        return;
      }
      if (method === 'media.music.status') {
        socket.send(JSON.stringify({ id, ok: true, result: { music: params.provider === 'mcode' ? 'mcode-music' : 'music-3.0' } }));
        return;
      }
      requests.push({ method, params });
      socket.send(JSON.stringify({ id, ok: true, result: {
        src, model: params.provider === 'mcode' ? 'mcode-music' : 'music-3.0', sourceFrames: 6 * FPS,
      } }));
    }));
    await page.goto('http://127.0.0.1:' + address.port);
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    const provider = page.locator('#soundProvider');
    const prompt = page.locator('#soundPrompt');
    const submit = page.locator('.soundSource button[type=submit]');
    await page.locator('#soundTools').click();
    await page.waitForFunction(() => (document.querySelector('#soundProvider') as HTMLSelectElement)?.value === 'official');
    assert.match(await provider.locator('option[value=official]').innerText(), /MiniMax API · 音乐/);
    assert.match(await provider.locator('option[value=mcode]').innerText(), /MCODE Agent · MiniMax 音乐/);
    assert.match(await provider.locator('option[value=ace-step]').innerText(), /本地模型/);
    assert.match(await provider.locator('option[value=minimax-compatible]').innerText(), /本地模型/);
    assert.ok(!(await provider.innerText()).includes('仅保留'));
    await page.waitForFunction(() => !(document.querySelector('.soundSource button[type=submit]') as HTMLButtonElement | null)?.disabled);
    await prompt.fill('舒缓的弦乐');
    await submit.click();
    await page.getByRole('button', { name: '加入时间线' }).waitFor();
    assert.deepEqual(requests, [{
      method: 'media.music.generate',
      params: { kind: 'music', prompt: '舒缓的弦乐', usageContext: { projectId, shot: 1 } },
    }]);
    await page.getByRole('button', { name: '音乐模型设置' }).click();
    await page.getByRole('heading', { name: '音乐模型设置' }).waitFor();
    assert.equal(await page.getByRole('radio').count(), 3);
    assert.ok((await page.locator('.musicSettingsDialog, .musicSettings').first().innerText()).includes('MiniMax API、MCODE Agent 与本地模型均可选择'));
    assert.equal(await page.getByRole('radio', { name: /MiniMax API/ }).isChecked(), true);
    assert.equal(await page.getByRole('radio', { name: /MCODE Agent/ }).isChecked(), false);
    assert.equal(await page.getByRole('radio', { name: /本地模型/ }).isChecked(), false);
    assert.equal(await page.getByRole('button', { name: '保存并设为默认' }).isDisabled(), false);
    await page.getByRole('radio', { name: /MCODE Agent/ }).check();
    await page.getByRole('button', { name: '保存并设为默认' }).click();
    await page.getByText('已保存并设为默认：MCODE Agent · 音乐').waitFor();
    assert.deepEqual(saves, [{ revision: 2, provider: 'mcode' }]);
    await page.getByRole('button', { name: '返回音乐与音效' }).click();
    await page.getByRole('heading', { name: '音乐与音效' }).waitFor();
    await page.waitForFunction(() => (document.querySelector('#soundProvider') as HTMLSelectElement)?.value === 'mcode');
    assert.match(await provider.locator('option[value=mcode]').innerText(), /MCODE Agent · MiniMax 音乐/);
    assert.match(await provider.locator('option[value=official]').innerText(), /MiniMax API · 音乐/);
    assert.equal(await provider.locator('option[value=official]').count(), 1);
  } finally {
    server.close();
    await browser.close();
  }
});



test('音乐库直达复用按钮明确为加入时间线，并从播放头铺至片尾', { skip: !existsSync(chrome) }, async () => {
  const projectId = crypto.randomUUID();
  const entry = fileURLToPath(new URL('./sounds-fixture.tsx', import.meta.url));
  const result = await build({
    configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'SoundsFixture', formats: ['iife'] } },
    plugins: [{
      name: 'sounds-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import './studio.css';
        import './v5.css';
        import { SoundTools } from './SoundTools';
        function Fixture() {
          const [sounds, setSounds] = React.useState([]);
          const project = { id: '${projectId}', shots: [{ frames: ${3 * FPS} }], sounds };
          const e = { project, frame: ${FPS}, setSounds, selectSound() {} };
          return <><SoundTools e={e} muted/><output>{JSON.stringify(sounds)}</output></>;
        }
        createRoot(document.querySelector('#root')).render(<Fixture/>);
      ` : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const src = 'c'.repeat(64);
    const saved = { id: crypto.randomUUID(), src, sourceFrames: 8 * FPS, model: 'local', kind: 'music', name: '环境测试' };
    await page.routeWebSocket('**/ws', socket => socket.onMessage(message => {
      const { id, method } = JSON.parse(String(message));
      if (method === 'music.settings.get') {
        socket.send(JSON.stringify({ id, ok: true, result: { revision: 1, provider: 'mcode', profiles: {} } }));
        return;
      }
      if (method === 'audio.list.all') {
        socket.send(JSON.stringify({ id, ok: true, result: { revision: 1, assets: [saved] } }));
        return;
      }
      socket.send(JSON.stringify({ id, ok: false, error: { message: '未预期请求' } }));
    }));
    await page.goto('http://127.0.0.1:' + address.port);
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    await page.locator('#soundLibraryQuick').click();
    await page.getByRole('tab', { name: '音乐库' }).waitFor();
    assert.match(await page.locator('.soundLibHint').innerText(), /「加入时间线」.*从播放头铺至片尾/);
    await page.getByRole('button', { name: '加入时间线', exact: true }).waitFor();
    assert.equal(await page.getByText('加入当前镜头').count(), 0);
    assert.equal(await page.getByText('全剧').count(), 0);
    await page.getByRole('button', { name: '加入时间线', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('#soundDialog'));
    const tracks = JSON.parse(await page.locator('output').innerText());
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].name, '环境测试');
    assert.equal(tracks[0].start, FPS);
    assert.equal(tracks[0].frames, 2 * FPS);
  } finally {
    server.close();
    await browser.close();
  }
});

test('本地音乐缺配置时正常显示未配置并禁用生成，不会误用云端', { skip: !existsSync(chrome) }, async () => {
  const projectId = crypto.randomUUID();
  const src = 'e'.repeat(64);
  const requests: any[] = [];
  const entry = fileURLToPath(new URL('./sounds-fixture.tsx', import.meta.url));
  const result = await build({
    configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'SoundsFixture', formats: ['iife'] } },
    plugins: [{
      name: 'sounds-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import './studio.css';
        import './v5.css';
        import { SoundTools } from './SoundTools';
        function Fixture() {
          const [sounds, setSounds] = React.useState([]);
          const project = { id: '${projectId}', shots: [{ frames: ${3 * FPS} }], sounds };
          const e = { project, frame: 0, setSounds, selectSound() {} };
          return <><SoundTools e={e} muted/><output>{JSON.stringify(sounds)}</output></>;
        }
        createRoot(document.querySelector('#root')).render(<Fixture/>);
      ` : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.routeWebSocket('**/ws', socket => socket.onMessage(message => {
      const { id, method, params } = JSON.parse(String(message));
      if (method === 'music.settings.get') {
        socket.send(JSON.stringify({ id, ok: true, result: { revision: 5, provider: 'ace-step', profiles: {} } }));
        return;
      }
      if (method === 'media.music.status') {
        socket.send(JSON.stringify({ id, ok: true, result: { music: 'mcode-music' } }));
        return;
      }
      requests.push({ method, params });
      socket.send(JSON.stringify({ id, ok: true, result: { src, model: 'mcode-music', sourceFrames: 6 * FPS } }));
    }));
    await page.goto('http://127.0.0.1:' + address.port);
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    await page.locator('#soundTools').click();
    await page.waitForFunction(() => (document.querySelector('#soundProvider') as HTMLSelectElement)?.value === 'ace-step');
    assert.match(await page.locator('#soundProvider option[value=ace-step]').innerText(), /未配置/);
    const status = page.locator('#soundStatus');
    await page.waitForFunction(() => document.querySelector('#soundStatus')?.textContent?.includes('不会改用云端'));
    assert.match(await status.innerText(), /本地音乐尚未配置/);
    assert.equal(await page.getByText(/本地音乐尚未配置/).count(), 1);
    const submit = page.locator('.soundSource button[type=submit]');
    assert.equal(await submit.isDisabled(), true);
    await page.locator('#soundPrompt').fill('清晨的钢琴');
    assert.equal(await submit.isDisabled(), true);
    assert.equal(requests.length, 0);
  } finally {
    server.close();
    await browser.close();
  }
});
