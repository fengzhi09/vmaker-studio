import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { FPS } from '@vmaker/shared';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

async function mount(source: string, width = 1280, height = 720) {
  const entry = fileURLToPath(new URL('./__fixture_settings.tsx', import.meta.url));
  const result = await build({
    configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'SettingsFixture', formats: ['iife'] } },
    plugins: [{
      name: 'settings-fixture',
      resolveId: id => id === entry ? id : null,
      load: id => id === entry ? source : null,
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
  const p = await browser.newPage({ viewport: { width, height } });
  const reload = async () => {
    await p.goto('http://127.0.0.1:' + address.port);
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await p.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await p.addStyleTag({ content: String(chunk.source) });
    }
  };
  return { page: p, reload, close: async () => { server.close(); await browser.close(); } };
}

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import { ProviderSettingsDialog } from './ProviderSettings';
  createRoot(document.querySelector('#root')).render(<ProviderSettingsDialog close={() => {}} />);
`;

function wireSettings(page: any, state: { settings: any; saves: any[] }) {
  return page.routeWebSocket('**/ws', (socket: any) => socket.onMessage((message: any) => {
    const { id, method, params } = JSON.parse(String(message));
    if (method === 'provider.settings.get') {
      socket.send(JSON.stringify({ id, ok: true, result: structuredClone(state.settings) }));
      return;
    }
    if (method === 'provider.settings.save') {
      state.saves.push(params);
      const nextLocal = structuredClone(state.settings.local);
      for (const kind of ['text', 'image', 'tts'] as const) {
        const entry = params.local?.[kind];
        if (!entry) continue;
        const prev = nextLocal[kind];
        const sameUrl = prev && prev.url === entry.url;
        nextLocal[kind] = {
          url: entry.url, model: entry.model,
          hasKey: entry.clearKey ? false : entry.apiKey ? true : sameUrl ? prev.hasKey : false,
          ...(entry.voice !== undefined ? (entry.voice ? { voice: entry.voice } : {}) : prev?.voice ? { voice: prev.voice } : {}),
        };
      }
      let nextChoices: any;
      if (params.choices !== undefined) {
        nextChoices = Object.keys(params.choices).length ? structuredClone(params.choices) : undefined;
      } else if (state.settings.choices) {
        const kept: any = {};
        for (const role of ['director', 'code', 'agent', 'reason', 'image', 'tts']) {
          if (state.settings.choices[role] !== undefined && params.routes[role] === state.settings.routes[role]) {
            kept[role] = state.settings.choices[role];
          }
        }
        nextChoices = Object.keys(kept).length ? kept : undefined;
      }
      const profiles: any = structuredClone(state.settings.music.profiles);
      let provider = params.music?.provider ?? state.settings.music.provider;
      if (params.music && (provider === 'ace-step' || provider === 'minimax-compatible')) {
        const rawUrl = typeof params.music.url === 'string' ? params.music.url.trim() : '';
        if (rawUrl) {
          const prev = profiles[provider];
          const sameUrl = prev && prev.url === rawUrl;
          profiles[provider] = {
            url: rawUrl,
            model: params.music.model || (provider === 'minimax-compatible' ? 'music-2.6' : ''),
            hasKey: params.music.clearKey ? false : params.music.apiKey ? true : sameUrl ? prev.hasKey : false,
          };
        } else if (params.music.clearKey && profiles[provider]) {
          profiles[provider].hasKey = false;
        }
      }
      const next: any = {
        revision: state.settings.revision + 1,
        routes: params.routes,
        local: nextLocal,
        minimaxHasKey: params.clearMinimaxKey ? false : params.minimaxKey ? true : state.settings.minimaxHasKey,
        mcodeInstalled: state.settings.mcodeInstalled,
        music: { revision: state.settings.revision + 1, provider, profiles },
      };
      if (nextChoices) next.choices = nextChoices;
      if (state.settings.minimaxKeySource !== undefined) next.minimaxKeySource = state.settings.minimaxKeySource;
      state.settings = next;
      socket.send(JSON.stringify({ id, ok: true, result: structuredClone(state.settings) }));
      return;
    }
    socket.send(JSON.stringify({ id, ok: false, error: { message: '未预期请求 ' + method } }));
  }));
}

const SAVED_NOTICE = '设置已保存（仅配置已写入本机，未验证服务连通）';

const roleLabels = ['编导与导演', '3D 建模', '剪辑合成', '编辑助手', '生图', '配音', '音乐'];

test('按能力先选来源再选模型卡片、关联授权、底部授权管理与一次保存', { skip: !existsSync(chrome) }, async () => {
  const state = {
    saves: [] as any[],
    settings: {
      revision: 1,
      routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'minimax' },
      local: {},
      choices: {},
      minimaxHasKey: false,
      mcodeInstalled: true,
      music: { revision: 1, provider: 'official', profiles: {} },
    } as any,
  };
  const { page, reload, close } = await mount(fixture);
  try {
    await wireSettings(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    const rows = dialog.locator('.providerAbilityRow');
    assert.equal(await rows.count(), 7);
    const names = await rows.locator('.providerAbilityName').allInnerTexts();
    assert.deepEqual(names, roleLabels);
    assert.match(await rows.nth(0).innerText(), /编导[\s\S]*MiniMax API · MiniMax-M4/);
    assert.match(await rows.nth(3).innerText(), /编辑助手[\s\S]*MiniMax API · MiniMax-M3.1-Flash/);
    assert.match(await rows.nth(6).innerText(), /音乐[\s\S]*MiniMax API · 待授权/);
    assert.equal(await rows.nth(0).getAttribute('aria-pressed'), 'true');
    assert.equal(await dialog.locator('.providerAbilityRow.active').innerText().then(text => text.includes('编导')), true);
    assert.equal(await dialog.getByRole('radio').count(), 3);
    assert.equal(await dialog.getByRole('radio', { name: 'MiniMax API' }).isChecked(), true);
    const cards = dialog.locator('.providerCard');
    assert.equal(await cards.count(), 2);
    assert.match(await cards.nth(0).innerText(), /MiniMax-M4[\s\S]*推荐[\s\S]*已选/);
    assert.equal(await cards.nth(0).locator('.providerCardBody').getAttribute('aria-pressed'), 'true');
    assert.equal(await cards.nth(1).locator('.providerCardBody').getAttribute('aria-pressed'), 'false');
    const link = cards.nth(0).locator('.providerCardLink');
    assert.equal(await link.innerText(), '官方模型说明');
    assert.equal(await link.getAttribute('href'), 'https://platform.minimax.io/docs/guides/models-intro');
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.match(await link.getAttribute('rel') ?? '', /noopener/);
    await link.evaluate((el: HTMLElement) => {
      el.addEventListener('click', event => event.preventDefault(), { once: true });
      el.click();
    });
    assert.equal(await cards.nth(0).locator('.providerCardBody').getAttribute('aria-pressed'), 'true');
    assert.equal(state.saves.length, 0);
    let text = await dialog.innerText();
    assert.ok(text.includes('H3 / Hailuo 视频使用 MiniMax API Key'));
    assert.ok(text.includes('保存后对新请求生效'));
    assert.ok(!text.includes('修订号'));
    assert.ok(!text.includes('已登录'));
    assert.ok(!text.includes('minimax/MiniMax'));
    assert.equal(await dialog.locator('.providerRoleRow').count(), 0);
    const modalBox = await page.locator('.providerSettingsDialog').boundingBox();
    assert.ok(modalBox && modalBox.width > 840 && modalBox.width <= 940 && modalBox.height <= 720, JSON.stringify(modalBox));
    const saveButton = dialog.getByRole('button', { name: '保存设置' });
    const saveBox = await saveButton.boundingBox();
    assert.ok(saveBox && saveBox.y >= 0 && saveBox.y + saveBox.height <= 720, JSON.stringify(saveBox));
    assert.equal(await saveButton.isDisabled(), true);

    // 无 MiniMax API Key 时任何能力都显示待授权，不再出现旧版只读绑定
    await rows.nth(3).click();
    assert.equal(await dialog.locator('.providerAbilityRow.active').innerText().then(value => value.includes('编辑助手')), true);
    text = await dialog.innerText();
    assert.equal(await dialog.locator('.providerBadge').innerText(), '待授权');
    assert.match(await dialog.locator('.providerAuthInline').innerText(), /待授权/);
    assert.ok(!text.includes('旧版'));
    assert.ok(!text.includes('只读'));
    assert.ok(!text.includes('原绑定型号'));
    assert.ok(!text.includes('已关联'));
    assert.ok(!text.includes('已授权'));
    assert.equal(await cards.nth(0).locator('.providerCardBody').getAttribute('aria-pressed'), 'true');
    assert.equal(await dialog.getByRole('radio', { name: 'MiniMax API' }).isChecked(), true);
    assert.equal(await saveButton.isDisabled(), true);

    // 编导切换本地：自动推荐本地模型卡片
    await rows.nth(0).click();
    await dialog.getByRole('radio', { name: '本地模型' }).check();
    assert.equal(await dialog.getByRole('radio', { name: '本地模型' }).isChecked(), true);
    assert.equal(await dialog.getByLabel('模型 ID').inputValue(), 'Qwen/Qwen3.5-9B');
    assert.equal(await dialog.locator('.providerCard').count(), 1);
    assert.match(await dialog.locator('.providerCard').innerText(), /Qwen3\.5-9B[\s\S]*推荐[\s\S]*已选/);
    assert.equal(await dialog.getByRole('tab', { name: '本地模型' }).getAttribute('aria-selected'), 'true');
    await dialog.getByLabel('本地文本服务 API Key（选填）').waitFor();
    await dialog.getByLabel('服务地址（root URL）').fill('http://127.0.0.1:11434/v1');

    // 同源文本任务共用地址，模型按角色独立覆盖
    await rows.nth(1).click();
    await dialog.getByRole('radio', { name: '本地模型' }).check();
    assert.equal(await dialog.getByLabel('服务地址（root URL）').inputValue(), 'http://127.0.0.1:11434/v1');
    assert.equal(await dialog.getByLabel('模型 ID').inputValue(), 'Qwen/Qwen3.5-9B');
    await dialog.getByLabel('模型 ID').fill('Qwen/Qwen3.5-4B');
    assert.equal(await dialog.locator('.providerCard.selected').count(), 0);
    assert.match(await rows.nth(1).innerText(), /本地模型 · Qwen\/Qwen3\.5-4B/);

    // 配音独立地址、卡片、音色与输入错误自动跳回
    await rows.nth(5).click();
    await dialog.getByRole('radio', { name: '本地模型' }).check();
    assert.equal(await dialog.getByLabel('服务地址（root URL）').inputValue(), 'http://127.0.0.1:8003/v1');
    assert.equal(await dialog.getByLabel('默认音色（选填）').inputValue(), 'zh-m-youth-1');
    const ttsCards = dialog.locator('.providerCard');
    assert.equal(await ttsCards.count(), 3);
    assert.equal(await dialog.getByLabel('模型 ID').inputValue(), 'omnivoice');
    assert.match(await ttsCards.nth(0).innerText(), /OmniVoice Q8[\s\S]*推荐[\s\S]*已选/);
    await ttsCards.nth(2).locator('.providerCardBody').click();
    assert.equal(await dialog.getByLabel('模型 ID').inputValue(), 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice');
    assert.equal(await ttsCards.nth(2).locator('.providerCardBody').getAttribute('aria-pressed'), 'true');
    await dialog.getByLabel('默认音色（选填）').fill('zh_female');
    await dialog.getByLabel('服务地址（root URL）').fill('http://user:pass@127.0.0.1:9880');
    await rows.nth(0).click();
    await saveButton.click();
    await dialog.getByText(/服务地址无效/).waitFor();
    assert.equal(state.saves.length, 0);
    assert.equal(await rows.nth(5).getAttribute('aria-pressed'), 'true');
    const ttsUrl = dialog.getByLabel('服务地址（root URL）');
    assert.equal(await ttsUrl.getAttribute('aria-invalid'), 'true');
    assert.equal(await ttsUrl.evaluate((el: HTMLElement) => el === document.activeElement), true);
    await ttsUrl.fill('http://127.0.0.1:9880');

    // 当前任务切到 MCODE，仍可管理 MiniMax API 授权，且切回本地还原选择
    await rows.nth(0).click();
    await dialog.getByRole('radio', { name: 'MCODE Agent' }).check();
    assert.equal(await dialog.locator('.providerCard').count(), 2);
    assert.match(await dialog.locator('.providerCard').nth(0).innerText(), /MiniMax-M4[\s\S]*推荐[\s\S]*已选/);
    text = await dialog.innerText();
    assert.ok(text.includes('本机已安装 MCODE Agent'));
    assert.ok(text.includes('不在此填写 API Key'));
    assert.equal(await dialog.getByLabel('MiniMax API Key').count(), 0);
    await dialog.getByRole('tab', { name: 'MiniMax API' }).click();
    assert.ok((await dialog.innerText()).includes('待授权'));
    const minimaxInput = dialog.getByLabel('MiniMax API Key');
    assert.equal(await minimaxInput.getAttribute('type'), 'password');
    await minimaxInput.fill('temp-secret-key');
    assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('temp-secret-key'));
    assert.ok((await dialog.innerText()).includes('保存后使用新输入的 API Key'));
    await dialog.getByRole('radio', { name: '本地模型' }).check();
    assert.equal(await dialog.getByLabel('模型 ID').inputValue(), 'Qwen/Qwen3.5-9B');
    assert.equal(await dialog.getByLabel('服务地址（root URL）').inputValue(), 'http://127.0.0.1:11434/v1');

    // 音乐：本地协议卡片切换保留各自档案草稿
    await rows.nth(6).click();
    assert.equal(await dialog.getByRole('radio', { name: 'MiniMax API' }).isChecked(), true);
    assert.match(await dialog.locator('.providerCard').innerText(), /MiniMax 直连音乐[\s\S]*已选/);
    assert.equal(await dialog.locator('.providerCardLink').getAttribute('href'), 'https://platform.minimax.io/docs/api-reference/music-generation');
    await dialog.getByRole('radio', { name: '本地模型' }).check();
    const musicCards = dialog.locator('.providerCard');
    assert.equal(await musicCards.count(), 2);
    assert.match(await musicCards.nth(0).innerText(), /ACE-Step 1\.5[\s\S]*推荐[\s\S]*已选/);
    await dialog.getByLabel('服务地址（root URL）').fill('http://127.0.0.1:8001');
    assert.equal(await dialog.getByLabel('模型（选填）').inputValue(), '');
    await dialog.getByLabel('本地音乐连接 · ACE-Step 原生 API Key（选填）').waitFor();
    await musicCards.nth(1).locator('.providerCardBody').click();
    assert.equal(await dialog.getByLabel('服务地址（root URL）').inputValue(), '');
    assert.equal(await dialog.getByLabel('模型（默认 music-2.6）').inputValue(), 'music-2.6');
    assert.equal(await dialog.getByRole('tab', { name: '本地模型' }).getAttribute('aria-selected'), 'true');
    await musicCards.nth(0).locator('.providerCardBody').click();
    assert.equal(await dialog.getByLabel('服务地址（root URL）').inputValue(), 'http://127.0.0.1:8001');

    text = await dialog.locator('.providerImpact').innerText();
    for (const name of ['编导与导演', '3D 建模', '配音', '音乐', 'MiniMax API 授权']) {
      assert.ok(text.includes(name), '保存影响缺少 ' + name + '：' + text);
    }
    await saveButton.click();
    await dialog.getByText(SAVED_NOTICE, { exact: true }).waitFor();
    assert.equal(state.saves.length, 1);
    assert.deepEqual(state.saves[0], {
      revision: 1,
      routes: { director: 'local', code: 'local', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'local' },
      local: {
        text: { url: 'http://127.0.0.1:11434/v1', model: 'Qwen/Qwen3.5-9B' },
        tts: {
          url: 'http://127.0.0.1:9880',
          model: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
          voice: 'zh_female',
        },
      },
      choices: {
        director: 'Qwen/Qwen3.5-9B',
        code: 'Qwen/Qwen3.5-4B',
        tts: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
      },
      minimaxKey: 'temp-secret-key',
      music: { provider: 'ace-step', url: 'http://127.0.0.1:8001', model: '' },
    });
    assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('temp-secret-key'));
    assert.equal(await saveButton.isDisabled(), true);
    assert.match(await rows.nth(0).innerText(), /本地模型 · Qwen\/Qwen3\.5-9B/);
    assert.match(await rows.nth(5).innerText(), /本地模型 · Qwen\/Qwen3-TTS-12Hz-0\.6B-CustomVoice/);
    assert.match(await rows.nth(6).innerText(), /本地模型 · 服务默认/);
    await rows.nth(0).click();
    await dialog.getByRole('tab', { name: 'MiniMax API' }).click();
    assert.equal(await dialog.getByLabel('MiniMax API Key').inputValue(), '');
    assert.ok((await dialog.innerText()).includes('已保存的 API Key'));
    assert.ok((await dialog.innerText()).includes('已保存连接：http://127.0.0.1:11434/v1'));
    assert.ok(!(await dialog.innerText()).includes('修订号'));

    // 手机 390x844：不横溢、弹窗内可见按钮、内容不超过 3 屏
    await rows.nth(0).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(60);
    const noOverflow = await page.locator('.providerSettingsDialog').evaluate(el => el.scrollWidth <= el.clientWidth);
    assert.ok(noOverflow);
    const mobileBox = await page.locator('.providerSettingsDialog').boundingBox();
    assert.ok(mobileBox && mobileBox.width <= 382 && mobileBox.height <= 836, JSON.stringify(mobileBox));
    const scrollHeight = await page.locator('.providerSettingsDialog').evaluate(el => el.scrollHeight);
    assert.ok(scrollHeight <= 3 * 844, 'scrollHeight=' + scrollHeight);
    const mobileSaveBox = await saveButton.boundingBox();
    assert.ok(mobileSaveBox && mobileSaveBox.y >= 0 && mobileSaveBox.y + mobileSaveBox.height <= 844, JSON.stringify(mobileSaveBox));
  } finally {
    await close();
  }
});

test('选择 OmniVoice 仅填充空白项，不覆盖已有自定义地址、音色和密钥', { skip: !existsSync(chrome) }, async () => {
  const state = {
    saves: [] as any[],
    settings: {
      revision: 2,
      routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'local' },
      local: {
        tts: {
          url: 'http://127.0.0.1:9880',
          model: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
          hasKey: true,
          voice: 'my-custom-voice',
        },
      },
      choices: { tts: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice' },
      minimaxHasKey: false,
      mcodeInstalled: true,
      music: { revision: 2, provider: 'official', profiles: {} },
    } as any,
  };
  const { page, reload, close } = await mount(fixture);
  try {
    await wireSettings(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    await dialog.locator('.providerAbilityRow').nth(5).click();
    const cards = dialog.locator('.providerCard');
    assert.equal(await cards.count(), 3);
    await cards.nth(0).locator('.providerCardBody').click();
    assert.equal(await dialog.getByLabel('模型 ID').inputValue(), 'omnivoice');
    assert.equal(await dialog.getByLabel('服务地址（root URL）').inputValue(), 'http://127.0.0.1:9880');
    assert.equal(await dialog.getByLabel('默认音色（选填）').inputValue(), 'my-custom-voice');
    const saveButton = dialog.getByRole('button', { name: '保存设置' });
    await saveButton.click();
    await dialog.getByText(SAVED_NOTICE, { exact: true }).waitFor();
    assert.equal(state.saves.length, 1);
    assert.deepEqual(state.saves[0].local, {
      tts: {
        url: 'http://127.0.0.1:9880',
        model: 'omnivoice',
        voice: 'my-custom-voice',
      },
    });
    assert.equal(Object.hasOwn(state.saves[0].local.tts, 'apiKey'), false);
    assert.equal(Object.hasOwn(state.saves[0].local.tts, 'clearKey'), false);
    assert.equal(state.saves[0].choices.tts, 'omnivoice');
  } finally {
    await close();
  }
});

test('反复切换来源保留各来源最新选择', { skip: !existsSync(chrome) }, async () => {
  const state = {
    saves: [] as any[],
    settings: {
      revision: 0,
      routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'minimax' },
      local: {},
      minimaxHasKey: true,
      mcodeInstalled: true,
      music: { revision: 0, provider: 'mcode', profiles: {} },
    } as any,
  };
  const { page, reload, close } = await mount(fixture);
  try {
    await wireSettings(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    const rows = dialog.locator('.providerAbilityRow');
    await rows.nth(5).click();
    const cards = dialog.locator('.providerCard');
    await cards.nth(1).locator('.providerCardBody').click();
    assert.equal(await cards.nth(1).locator('.providerCardBody').getAttribute('aria-pressed'), 'true');
    await dialog.getByRole('radio', { name: '本地模型' }).check();
    assert.equal(await dialog.getByLabel('模型 ID').inputValue(), 'omnivoice');
    assert.equal(await dialog.getByLabel('服务地址（root URL）').inputValue(), 'http://127.0.0.1:8003/v1');
    assert.equal(await dialog.getByLabel('默认音色（选填）').inputValue(), 'zh-m-youth-1');
    await dialog.locator('.providerCard').nth(2).locator('.providerCardBody').click();
    assert.equal(await dialog.getByLabel('模型 ID').inputValue(), 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice');
    await dialog.getByRole('radio', { name: 'MiniMax API' }).check();
    assert.equal(await dialog.locator('.providerCard').nth(1).locator('.providerCardBody').getAttribute('aria-pressed'), 'true');
    await dialog.locator('.providerCard').nth(0).locator('.providerCardBody').click();
    assert.equal(await dialog.locator('.providerCard').nth(0).locator('.providerCardBody').getAttribute('aria-pressed'), 'true');
    await dialog.getByRole('radio', { name: '本地模型' }).check();
    assert.equal(await dialog.getByLabel('模型 ID').inputValue(), 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice');
    await dialog.getByRole('radio', { name: 'MiniMax API' }).check();
    assert.equal(await dialog.locator('.providerCard').nth(0).locator('.providerCardBody').getAttribute('aria-pressed'), 'true');
    assert.equal(await dialog.locator('.providerCard').nth(1).locator('.providerCardBody').getAttribute('aria-pressed'), 'false');
  } finally {
    await close();
  }
});

test('清除 MiniMax API 密钥只提交授权变更，清空后即时待授权并引导重新填写', { skip: !existsSync(chrome) }, async () => {
  const state = {
    saves: [] as any[],
    settings: {
      revision: 3,
      routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'minimax' },
      local: {},
      choices: { director: 'MiniMax-M3.1-Flash' },
      minimaxHasKey: true,
      mcodeInstalled: false,
      music: { revision: 3, provider: 'mcode', profiles: {} },
    } as any,
  };
  const { page, reload, close } = await mount(fixture);
  try {
    await wireSettings(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    const rows = dialog.locator('.providerAbilityRow');
    assert.match(await rows.nth(0).innerText(), /编导[\s\S]*MiniMax API · MiniMax-M3\.1-Flash/);
    const cards = dialog.locator('.providerCard');
    assert.equal(await cards.nth(1).locator('.providerCardBody').getAttribute('aria-pressed'), 'true');
    const text0 = await dialog.innerText();
    assert.equal(await dialog.locator('.providerBadge').innerText(), '已填写');
    assert.ok(text0.includes('使用已保存的 API Key'));
    assert.ok(!text0.includes('原绑定型号'));
    assert.ok(!text0.includes('旧版'));
    assert.ok(!text0.includes('已关联'));
    assert.ok(!text0.includes('已授权'));
    const saveButton = dialog.getByRole('button', { name: '保存设置' });
    assert.equal(await saveButton.isDisabled(), true);
    await dialog.getByRole('button', { name: /清除已保存的 API Key/ }).click();
    const text1 = await dialog.innerText();
    assert.equal(await dialog.locator('.providerBadge').innerText(), '待授权');
    assert.match(await dialog.locator('.providerAuthInline').innerText(), /待授权/);
    assert.ok(text1.includes('保存后将清除已保存的 API Key'));
    assert.ok(!text1.includes('旧版'));
    assert.ok(!text1.includes('只读'));
    assert.ok(!text1.includes('原绑定型号'));
    assert.ok(!text1.includes('已关联'));
    assert.match(await dialog.locator('.providerImpact').innerText(), /MiniMax API 授权/);
    assert.equal(await dialog.getByLabel('模型 ID').count(), 0);
    await saveButton.click();
    await dialog.getByText(SAVED_NOTICE, { exact: true }).waitFor();
    assert.equal(state.saves.length, 1);
    assert.deepEqual(state.saves[0], {
      revision: 3,
      routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'minimax' },
      clearMinimaxKey: true,
    });
    const text2 = await dialog.innerText();
    assert.equal(await dialog.locator('.providerBadge').innerText(), '待授权');
    assert.match(await dialog.locator('.providerAuthInline').innerText(), /待授权/);
    assert.ok(!text2.includes('旧版'));
    assert.ok(!text2.includes('只读'));
    assert.ok(!text2.includes('原绑定型号'));
    assert.ok(!text2.includes('已关联'));
    assert.ok(!text2.includes('已授权'));
    assert.match(await rows.nth(0).innerText(), /MiniMax API · MiniMax-M3\.1-Flash/);
    assert.equal(await saveButton.isDisabled(), true);
    await dialog.getByLabel('MiniMax API Key').fill('替换密钥');
    const text3 = await dialog.innerText();
    assert.equal(await dialog.locator('.providerBadge').innerText(), '已填写');
    assert.ok(text3.includes('保存后使用新输入的 API Key'));
    assert.ok(!text3.includes('旧版'));
    assert.ok(!text3.includes('原绑定型号'));
  } finally {
    await close();
  }
});

test('MiniMax API 缺少可用授权时显示待授权并聚焦底部授权管理输入框', { skip: !existsSync(chrome) }, async () => {
  const state = {
    saves: [] as any[],
    settings: {
      revision: 0,
      routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'minimax' },
      local: {},
      minimaxHasKey: false,
      mcodeInstalled: true,
      music: { revision: 0, provider: 'mcode', profiles: {} },
    } as any,
  };
  const { page, reload, close } = await mount(fixture);
  try {
    await wireSettings(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    const inline = dialog.locator('.providerAuthInline');
    assert.match(await inline.innerText(), /待授权/);
    await inline.getByRole('button', { name: '填写 API Key' }).click();
    const input = dialog.getByLabel('MiniMax API Key');
    assert.equal(await input.evaluate((el: HTMLElement) => el === document.activeElement), true);
    assert.equal(await dialog.getByRole('tab', { name: 'MiniMax API' }).getAttribute('aria-selected'), 'true');
    await input.fill('temp-key');
    assert.ok((await dialog.innerText()).includes('保存后使用新输入的 API Key'));
    assert.equal(state.saves.length, 0);
  } finally {
    await close();
  }
});

test('剪辑台使用已保存 ACE-Step 默认、纯音乐校验与同弹窗切换设置', { skip: !existsSync(chrome) }, async () => {
  const projectId = crypto.randomUUID();
  const src = 'c'.repeat(64);
  const requests: any[] = [];
  const { page, reload, close } = await mount(`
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
  `);
  try {
    await page.routeWebSocket('**/ws', socket => socket.onMessage(message => {
      const { id, method, params } = JSON.parse(String(message));
      if (method === 'music.settings.get') {
        socket.send(JSON.stringify({ id, ok: true, result: {
          revision: 4, provider: 'ace-step',
          profiles: { 'ace-step': { url: 'http://127.0.0.1:8001', model: '', hasKey: false } },
        } }));
        return;
      }
      if (method === 'media.music.status') {
        const music = params.provider === 'ace-step' ? 'ace-step:default'
          : params.provider === 'mcode' ? 'mcode-music' : 'music-3.0';
        socket.send(JSON.stringify({ id, ok: true, result: { music } }));
        return;
      }
      requests.push({ method, params });
      socket.send(JSON.stringify({ id, ok: true, result: {
        src, model: 'ace-step:default', sourceFrames: 6 * FPS,
      } }));
    }));
    await reload();
    await page.locator('#soundTools').click();
    await page.waitForFunction(() => (document.querySelector('#soundProvider') as HTMLSelectElement)?.value === 'ace-step');
    await page.getByText('当前服务：http://127.0.0.1:8001 · 服务默认').waitFor();
    assert.match(await page.locator('#soundProvider option[value=mcode]').innerText(), /MCODE Agent · MiniMax 音乐/);
    assert.equal(await page.locator('#soundProvider option[value=official]').count(), 1);
    assert.ok(!(await page.locator('#soundProvider').innerText()).includes('平台默认'));
    const submit = page.locator('.soundSource button[type=submit]');
    await page.waitForFunction(() => !(document.querySelector('.soundSource button[type=submit]') as HTMLButtonElement | null)?.disabled);
    const prompt = page.locator('#soundPrompt');
    await prompt.fill('音'.repeat(1901));
    await submit.click();
    assert.equal(await prompt.getAttribute('aria-invalid'), 'true');
    assert.equal(await prompt.evaluate((el: HTMLElement) => el === document.activeElement), true);
    await prompt.fill(' 海浪与钢琴 ');
    await page.locator('#soundLyrics').fill('词'.repeat(3501));
    await submit.click();
    const lyrics = page.locator('#soundLyrics');
    assert.equal(await lyrics.getAttribute('aria-invalid'), 'true');
    assert.equal(await lyrics.evaluate((el: HTMLElement) => el === document.activeElement), true);
    assert.equal(requests.length, 0);
    await lyrics.fill('');
    assert.equal((await submit.innerText()).trim(), '确认生成纯音乐');
    await submit.click();
    await page.getByRole('button', { name: '加入时间线' }).waitFor();
    assert.deepEqual(requests, [{
      method: 'media.music.generate',
      params: { kind: 'music', provider: 'ace-step', revision: 4, prompt: '海浪与钢琴', usageContext: { projectId, shot: 1 } },
    }]);
    assert.match(await page.locator('#soundList option').first().innerText(), /待添加.*海浪与钢琴/);
    await page.getByRole('button', { name: '音乐模型设置' }).click();
    assert.equal(await page.getByRole('dialog').count(), 1);
    await page.getByRole('heading', { name: '音乐模型设置' }).waitFor();
    assert.equal(await page.getByRole('radio', { name: /本地模型/ }).isChecked(), true);
    assert.equal(await page.getByLabel('服务协议').inputValue(), 'ace-step');
    assert.ok((await page.getByLabel('服务地址（必填）').inputValue()).includes('http://127.0.0.1:8001'));
    await page.getByRole('button', { name: '返回音乐与音效' }).click();
    await page.getByRole('heading', { name: '音乐与音效' }).waitFor();
    assert.equal(await prompt.inputValue(), ' 海浪与钢琴 ');
    assert.ok(await page.getByRole('button', { name: '加入时间线' }).isVisible());
    assert.match(await page.locator('#soundList option').first().innerText(), /待添加.*海浪与钢琴/);
    assert.equal(await page.locator('#soundDialog audio').count(), 1);
  } finally {
    await close();
  }
});

test('设置仅在本地 OmniVoice 选中时显示音色分组下拉与自定义切换，切换卡片保留自定义网址且不提交密钥', { skip: !existsSync(chrome) }, async () => {
  const state = {
    saves: [] as any[],
    settings: {
      revision: 3,
      routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'local' },
      local: {
        tts: {
          url: 'http://127.0.0.1:9876/v1',
          model: 'omnivoice',
          hasKey: true,
          voice: 'zh-m-youth-1',
        },
      },
      choices: { tts: 'omnivoice' },
      minimaxHasKey: false,
      mcodeInstalled: true,
      music: { revision: 3, provider: 'official', profiles: {} },
    } as any,
  };
  const { page, reload, close } = await mount(fixture);
  try {
    await wireSettings(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    const rows = dialog.locator('.providerAbilityRow');
    await rows.nth(5).click();
    const voiceControl = dialog.getByLabel('默认音色（选填）');
    assert.equal(await voiceControl.evaluate((el: HTMLElement) => el.tagName), 'SELECT');
    assert.equal(await voiceControl.inputValue(), 'zh-m-youth-1');
    assert.match(await voiceControl.locator('option').first().innerText(), /默认音色（当前配置：.*zh-m-youth-1/);
    assert.equal(await voiceControl.locator('optgroup').count(), 16);
    assert.ok((await dialog.innerText()).includes('OmniVoice 预置 64 个'));
    await voiceControl.selectOption('zh-f-senior-4');
    assert.equal(await dialog.getByLabel('默认音色（选填）').inputValue(), 'zh-f-senior-4');
    await dialog.getByLabel('默认音色（选填）').selectOption('__custom_voice__');
    const custom = dialog.getByLabel('默认音色（选填）');
    assert.equal(await custom.evaluate((el: HTMLElement) => el.tagName), 'INPUT');
    assert.equal(await custom.inputValue(), 'zh-f-senior-4');
    await custom.fill('my-custom-voice');
    assert.equal(await custom.inputValue(), 'my-custom-voice');

    const cards = dialog.locator('.providerCard');
    await cards.nth(2).locator('.providerCardBody').click();
    assert.equal(await dialog.getByLabel('模型 ID').inputValue(), 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice');
    assert.equal(await dialog.getByLabel('默认音色（选填）').evaluate((el: HTMLElement) => el.tagName), 'INPUT');
    assert.ok(!(await dialog.innerText()).includes('OmniVoice 预置'));
    assert.equal(await dialog.getByLabel('服务地址（root URL）').inputValue(), 'http://127.0.0.1:9876/v1');

    await cards.nth(0).locator('.providerCardBody').click();
    assert.equal(await dialog.getByLabel('模型 ID').inputValue(), 'omnivoice');
    assert.equal(await dialog.getByLabel('服务地址（root URL）').inputValue(), 'http://127.0.0.1:9876/v1');
    assert.equal(await dialog.getByLabel('默认音色（选填）').evaluate((el: HTMLElement) => el.tagName), 'INPUT');
    assert.equal(await dialog.getByLabel('默认音色（选填）').inputValue(), 'my-custom-voice');
    assert.equal(await dialog.getByLabel('本地语音服务 API Key（选填）').inputValue(), '');
    assert.ok((await dialog.innerText()).includes('OmniVoice 预置 64 个'));
    await page.setViewportSize({ width: 390, height: 844 });
    const voiceRow = dialog.locator('.providerVoiceField');
    assert.equal(await voiceRow.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth), true);
    const backButton = dialog.getByRole('button', { name: '选择预置音色' });
    const backBox = await backButton.boundingBox();
    assert.ok(backBox && backBox.x >= 0 && backBox.x + backBox.width <= 390 && backBox.height >= 20);
    await page.setViewportSize({ width: 1280, height: 720 });

    await dialog.getByRole('button', { name: '保存设置' }).click();
    await dialog.getByText(SAVED_NOTICE, { exact: true }).waitFor();
    assert.equal(state.saves.length, 1);
    assert.deepEqual(state.saves[0].local, {
      tts: { url: 'http://127.0.0.1:9876/v1', model: 'omnivoice', voice: 'my-custom-voice' },
    });
    assert.equal(Object.hasOwn(state.saves[0].local.tts, 'apiKey'), false);
    assert.equal(Object.hasOwn(state.saves[0].local.tts, 'clearKey'), false);
    assert.equal(state.saves[0].choices, undefined);
    assert.equal(state.settings.choices.tts, 'omnivoice');
  } finally {
    await close();
  }
});

test('MiniMax 密钥由环境变量提供时仅显示来源指引，不提供编辑清除且可保存其它设置', { skip: !existsSync(chrome) }, async () => {
  const state = {
    saves: [] as any[],
    settings: {
      revision: 4,
      routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'minimax' },
      local: {},
      choices: {},
      minimaxHasKey: true,
      minimaxKeySource: 'environment',
      mcodeInstalled: true,
      music: { revision: 4, provider: 'official', profiles: {} },
    } as any,
  };
  const { page, reload, close } = await mount(fixture);
  try {
    await wireSettings(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    const rows = dialog.locator('.providerAbilityRow');
    assert.match(await rows.nth(0).innerText(), /编导[\s\S]*MiniMax API · MiniMax-M4/);
    assert.match(await rows.nth(6).innerText(), /音乐[\s\S]*MiniMax API · music-2\.6/);
    assert.equal(await dialog.locator('.providerBadge').innerText(), '环境变量');
    assert.match(await dialog.locator('.providerAuthInline').innerText(), /已由环境变量提供/);
    let text = await dialog.innerText();
    assert.ok(text.includes('已由环境变量提供'));
    assert.ok(text.includes('MINIMAX_CN_API_KEY'));
    assert.ok(text.includes('MINIMAX_API_KEY'));
    assert.ok(text.includes('不能在此修改或清除'));
    assert.ok(!text.includes('使用已保存的 API Key'));
    assert.ok(!text.includes('保存后使用新输入的 API Key'));
    assert.equal(await dialog.getByLabel('MiniMax API Key').count(), 0);
    assert.equal(await dialog.locator('input[name="minimaxKey"]').count(), 0);
    assert.equal(await dialog.getByRole('button', { name: /清除.*API Key/ }).count(), 0);
    assert.equal(await dialog.getByRole('button', { name: '填写 API Key' }).count(), 0);
    const saveButton = dialog.getByRole('button', { name: '保存设置' });
    assert.equal(await saveButton.isDisabled(), true);
    assert.equal(state.saves.length, 0);

    await dialog.getByRole('radio', { name: 'MCODE Agent' }).check();
    await dialog.getByRole('tab', { name: 'MiniMax API' }).click();
    assert.equal(await dialog.locator('.providerBadge').innerText(), '环境变量');
    assert.match(await dialog.locator('.providerAuthBody').innerText(), /已由环境变量提供/);
    assert.equal(await dialog.getByLabel('MiniMax API Key').count(), 0);
    assert.equal(await dialog.getByRole('button', { name: /清除.*API Key/ }).count(), 0);
    const impact = await dialog.locator('.providerImpact').innerText();
    assert.ok(impact.includes('编导与导演'));
    assert.ok(!impact.includes('MiniMax API 授权'));
    assert.equal(await saveButton.isDisabled(), false);

    await saveButton.click();
    await dialog.getByText(SAVED_NOTICE, { exact: true }).waitFor();
    assert.equal(state.saves.length, 1);
    assert.equal(state.saves[0].routes.director, 'mcode');
    assert.equal(Object.hasOwn(state.saves[0], 'minimaxKey'), false);
    assert.equal(Object.hasOwn(state.saves[0], 'clearMinimaxKey'), false);
    assert.equal(state.settings.minimaxKeySource, 'environment');
    assert.equal(await dialog.locator('.providerBadge').innerText(), '环境变量');
    assert.match(await dialog.locator('.providerAuthBody').innerText(), /已由环境变量提供/);
    assert.equal(await dialog.getByLabel('MiniMax API Key').count(), 0);
    assert.equal(await dialog.getByRole('button', { name: /清除.*API Key/ }).count(), 0);
    assert.equal(await saveButton.isDisabled(), true);
    text = await dialog.innerText();
    assert.ok(text.includes('不能在此修改或清除'));
    assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('minimaxKey'));
  } finally {
    await close();
  }
});

test('minimaxKeySource 为 stored 时保留手填、替换与清除流程', { skip: !existsSync(chrome) }, async () => {
  const state = {
    saves: [] as any[],
    settings: {
      revision: 5,
      routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'minimax' },
      local: {},
      choices: {},
      minimaxHasKey: true,
      minimaxKeySource: 'stored',
      mcodeInstalled: true,
      music: { revision: 5, provider: 'official', profiles: {} },
    } as any,
  };
  const { page, reload, close } = await mount(fixture);
  try {
    await wireSettings(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    assert.equal(await dialog.locator('.providerBadge').innerText(), '已填写');
    let text = await dialog.innerText();
    assert.ok(text.includes('使用已保存的 API Key'));
    assert.ok(!text.includes('已由环境变量提供'));
    const minimaxInput = dialog.getByLabel('MiniMax API Key');
    assert.equal(await minimaxInput.getAttribute('type'), 'password');
    assert.equal(await minimaxInput.inputValue(), '');
    assert.equal(await dialog.getByRole('button', { name: /清除已保存的 API Key/ }).count(), 1);
    await minimaxInput.fill('ui-fake-stored-key');
    text = await dialog.innerText();
    assert.ok(text.includes('保存后使用新输入的 API Key'));
    assert.match(await dialog.locator('.providerImpact').innerText(), /MiniMax API 授权/);
    const saveButton = dialog.getByRole('button', { name: '保存设置' });
    await saveButton.click();
    await dialog.getByText(SAVED_NOTICE, { exact: true }).waitFor();
    assert.equal(state.saves.length, 1);
    assert.equal(state.saves[0].minimaxKey, 'ui-fake-stored-key');
    assert.equal(Object.hasOwn(state.saves[0], 'clearMinimaxKey'), false);
    assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('ui-fake-stored-key'));
    assert.equal(await dialog.locator('.providerBadge').innerText(), '已填写');
    assert.ok((await dialog.innerText()).includes('使用已保存的 API Key'));
  } finally {
    await close();
  }
});

test('兼容缺失 minimaxKeySource，拒绝非法来源值并接受 none', { skip: !existsSync(chrome) }, async () => {
  const state = {
    saves: [] as any[],
    settings: {
      revision: 6,
      routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'minimax' },
      local: {},
      minimaxHasKey: false,
      mcodeInstalled: true,
      music: { revision: 6, provider: 'mcode', profiles: {} },
    } as any,
  };
  const { page, reload, close } = await mount(fixture);
  try {
    await wireSettings(page, state);
    await reload();
    await page.getByRole('dialog', { name: '设置' }).waitFor();
    assert.equal(await page.getByRole('dialog').locator('.providerAbilityRow').count(), 7);
    assert.equal(await page.locator('.providerBadge').innerText(), '待授权');
    assert.equal(await page.getByLabel('MiniMax API Key').count(), 1);

    for (const invalid of ['env', 'ENVIRONMENT']) {
      state.settings.minimaxKeySource = invalid;
      await reload();
      const dialog = page.getByRole('dialog', { name: '设置' });
      await dialog.getByText('服务端返回的模型设置格式无效').waitFor();
      assert.equal(await dialog.locator('.providerAbilityRow').count(), 0);
    }
    state.settings.minimaxKeySource = 'none';
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    assert.equal(await dialog.locator('.providerAbilityRow').count(), 7);
    assert.equal(await dialog.locator('.providerBadge').innerText(), '待授权');
    assert.equal(await dialog.getByLabel('MiniMax API Key').count(), 1);
    assert.equal(state.saves.length, 0);
  } finally {
    await close();
  }
});
