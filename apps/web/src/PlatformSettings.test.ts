import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const QR_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3V9wAAAABJRU5ErkJggg==';

async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('等待超时：' + label);
}

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import './ProviderSettings.css';
  import { PlatformSettings } from './PlatformSettings';
  createRoot(document.querySelector('#root')).render(
    <div className="providerSettingsDialog" role="dialog" aria-label="设置"><PlatformSettings /></div>
  );
`;

async function mount() {
  const entry = fileURLToPath(new URL('./__platform_settings_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'PlatformSettingsFixture', formats: ['iife'] } },
    plugins: [{
      name: 'platform-settings-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? fixture : null,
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
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.setDefaultTimeout(6000);
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));
  const reload = async () => {
    await page.goto('http://127.0.0.1:' + address.port);
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
  };
  return {
    page,
    reload,
    errors,
    close: async () => { server.close(); await browser.close(); },
  };
}

function wire(page: any, state: any) {
  return page.routeWebSocket('**/ws', (socket: any) => socket.onMessage(async (message: any) => {
    const { id, method, params } = JSON.parse(String(message));
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    const fail = (msg: string) => socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: msg } }));
    if (method === 'publish.settings.get') {
      state.getCalls += 1;
      reply(structuredClone(state.config));
      return;
    }
    if (method === 'publish.settings.save') {
      state.saveCalls.push(structuredClone(params ?? {}));
      const value = typeof params?.apiKey === 'string' ? params.apiKey : '';
      state.config = value
        ? { ...state.config, configured: true, source: 'file' }
        : { ...state.config, configured: false, source: 'none' };
      reply(structuredClone(state.config));
      return;
    }
    if (method === 'publish.auth.start') {
      state.startCalls.push(structuredClone(params ?? {}));
      reply(structuredClone(state.startResponse));
      return;
    }
    if (method === 'publish.auth.status') {
      state.statusCalls += 1;
      state.statusTimes.push(Date.now());
      state.statusParams.push(structuredClone(params ?? {}));
      reply(structuredClone(typeof state.statusResponse === 'function' ? state.statusResponse(params) : state.statusResponse));
      return;
    }
    if (method === 'publish.xhs.login') {
      state.xhsLoginCalls += 1;
      reply(structuredClone(state.xhsLoginResponse ?? { status: 'waiting', image: QR_IMAGE, expiresIn: 60 }));
      return;
    }
    if (method === 'publish.xhs.status') {
      state.xhsStatusCalls += 1;
      reply(structuredClone(state.xhsStatusResponse ?? { status: 'offline' }));
      return;
    }
    fail('未预期请求 ' + method);
  }));
}

async function ensureKeyForm(page: any) {
  const d = page.locator('.platformKeyDetails');
  if (!(await d.evaluate((el: Element) => el.hasAttribute('open')))) await d.locator('summary').click();
}

test('平台设置：缺 Key 聚焦输入，保存/清除 Key 与刷新账号，绑定→授权→已连接并刷新最新账号', { skip: !existsSync(chrome) }, async () => {
  const state: any = {
    getCalls: 0,
    saveCalls: [],
    startCalls: [],
    statusCalls: 0,
    statusTimes: [],
    statusParams: [],
    xhsLoginCalls: 0,
    xhsStatusCalls: 0,
    config: { configured: false, source: 'none', accounts: [] },
  };
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    await page.getByRole('heading', { name: '发布平台账号' }).waitFor();
    await until(() => state.getCalls === 1, 'initial settings get');
    await page.locator('.platformStatusBadge').getByText('AiToEarn：未配置').waitFor();
    for (const label of ['YouTube', '抖音', 'TikTok', '哔哩哔哩', 'X（Twitter）']) {
      await page.getByRole('heading', { name: label, exact: true }).waitFor();
    }
    await page.getByRole('heading', { name: '小红书', exact: true }).waitFor();
    await page.getByRole('button', { name: '小红书登录' }).waitFor();
    await page.getByText('未连接', { exact: true }).waitFor();

    const yt = page.locator('.platformCard[data-platform="youtube"]');
    await yt.getByText('未绑定', { exact: true }).waitFor();
    await yt.getByRole('button', { name: '绑定账号' }).click();
    await page.getByText('请先填写并保存 AiToEarn API Key，再绑定平台账号').waitFor();
    assert.equal(state.startCalls.length, 0);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('name')), 'aitoearn-api-key');
    assert.equal(await page.getByRole('button', { name: '清除 Key' }).isDisabled(), true);

    const keyInput = page.locator('input[name="aitoearn-api-key"]');
    await ensureKeyForm(page);
    await keyInput.fill('  sk-test-secret  ');
    await ensureKeyForm(page);
    page.getByRole('button', { name: '保存 Key' }).click();
    await until(() => state.saveCalls.length === 1, 'save key');
    assert.deepEqual(state.saveCalls[0], { apiKey: 'sk-test-secret' });
    await page.getByText('已保存 AiToEarn Key，不会回显密钥').waitFor();
    assert.equal(await keyInput.inputValue(), '');
    assert.equal((await page.locator('.platformSettings').innerText()).includes('sk-test-secret'), false);
    assert.equal(await page.getByRole('button', { name: '清除 Key' }).isEnabled(), true);

    state.config = { ...state.config, accounts: [{ platform: 'twitter', accountId: 'tw0', name: '已有账号' }] };
    await page.getByRole('button', { name: '刷新账号' }).click();
    await until(() => state.getCalls === 2, 'manual refresh');
    await page.getByText('账号状态已刷新').waitFor();
    const tw = page.locator('.platformCard[data-platform="twitter"]');
    await tw.getByText('已有账号').waitFor();
    await tw.getByText('已连接', { exact: true }).waitFor();
    await tw.getByRole('button', { name: '添加账号' }).waitFor();

    await ensureKeyForm(page);
    page.getByRole('button', { name: '清除 Key' }).click();
    await until(() => state.saveCalls.length === 2, 'clear key');
    assert.deepEqual(state.saveCalls[1], { apiKey: '' });
    await page.getByText('已清除本机保存的 AiToEarn Key').waitFor();
    assert.equal(await page.getByRole('button', { name: '清除 Key' }).isDisabled(), true);

    await ensureKeyForm(page);
    await keyInput.fill('sk-test-secret');
    await ensureKeyForm(page);
    page.getByRole('button', { name: '保存 Key' }).click();
    await until(() => state.saveCalls.length === 3, 'save key again');
    await page.getByText('已保存 AiToEarn Key，不会回显密钥').waitFor();

    state.startResponse = {
      url: 'https://accounts.google.com/o/oauth2/auth?state=test-auth',
      sessionId: 'sess-yt-1',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      instruction: '请在官方页面完成授权',
    };
    state.statusResponse = { status: 'pending', requiresSelection: true };
    const startUrl = page.url();
    await yt.getByRole('button', { name: '绑定账号' }).click();
    await until(() => state.startCalls.length === 1, 'auth start');
    assert.deepEqual(state.startCalls[0], { platform: 'youtube' });
    const panel = page.locator('.platformAuth');
    await panel.waitFor();
    await until(async () => await panel.getAttribute('data-auth-phase') === 'waiting', 'waiting phase');
    await panel.getByText('请在官方页面完成授权').waitFor();
    const link = panel.getByRole('link', { name: '打开 YouTube 官方授权页面' });
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    assert.ok((await link.getAttribute('href') ?? '').startsWith('https://accounts.google.com/'));
    assert.equal(page.url(), startUrl);

    await until(() => state.statusCalls === 1, 'first status poll', 7000);
    assert.deepEqual(state.statusParams[0], { platform: 'youtube', sessionId: 'sess-yt-1' });
    await panel.getByText('请在官方授权页选择要绑定的账号，再回到本页等待授权完成。').waitFor();
    assert.equal(state.statusCalls, 1);

    state.config = {
      ...state.config,
      accounts: [{ platform: 'youtube', accountId: 'yt1', name: '测试频道' }],
    };
    state.statusResponse = { status: 'completed' };
    await until(() => state.statusCalls === 2, 'second status poll', 10000);
    assert.ok(state.statusTimes[1] - state.statusTimes[0] >= 3500, '轮询间隔约 4 秒且不重叠');
    await panel.getByText('YouTube 授权已完成').waitFor();
    await until(() => state.getCalls >= 3, 'refresh accounts after completed');
    await yt.getByText('测试频道').waitFor();
    await yt.getByText('已连接', { exact: true }).waitFor();
    await yt.getByRole('button', { name: '添加账号' }).waitFor();
    assert.equal(await panel.locator('a').count(), 0);
    assert.equal(await panel.locator('img').count(), 0);

    state.config = { ...state.config, configured: true, source: 'env' };
    await page.getByRole('button', { name: '刷新账号' }).click();
    await until(() => state.getCalls >= 4, 'env refresh');
    await page.locator('.platformStatusBadge').getByText('AiToEarn：已配置 · 服务端环境变量').waitFor();
    await page.getByText('当前使用服务端环境变量 AITOEARN_API_KEY；清除只删除本机保存的文件，不改环境变量。').waitFor();
    assert.equal(await page.getByRole('button', { name: '清除 Key' }).isDisabled(), true);

    assert.deepEqual(
      await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length })),
      { local: 0, session: 0 },
    );
    await page.setViewportSize({ width: 390, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('平台设置：未绑定小红书可直接扫码登录并刷新账号，授权图在换 Key 与切换平台时清除并停止处理', { skip: !existsSync(chrome) }, async () => {
  const state: any = {
    getCalls: 0,
    saveCalls: [],
    startCalls: [],
    statusCalls: 0,
    statusTimes: [],
    statusParams: [],
    xhsLoginCalls: 0,
    xhsStatusCalls: 0,
    config: { configured: true, source: 'file', accounts: [] },
  };
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    await page.getByRole('heading', { name: '发布平台账号' }).waitFor();
    await until(() => state.getCalls === 1, 'initial settings get');
    await page.getByText('未连接', { exact: true }).waitFor();
    await page.getByRole('button', { name: '小红书登录' }).click();
    await until(() => state.xhsLoginCalls === 1, 'xhs login start');
    const xhsQr = page.locator('.xhsLoginQr');
    await xhsQr.waitFor();
    assert.ok((await xhsQr.getAttribute('src') ?? '').startsWith('data:image/png;base64,'));
    await page.locator('.xhsLoginActions button', { hasText: '取消' }).click();
    await until(async () => await page.locator('.xhsLoginQr').count() === 0, 'xhs cancel');

    state.config = {
      ...state.config,
      accounts: [{ platform: 'xhs', accountId: 'xhs1', name: '测试小红薯' }],
    };
    state.xhsLoginResponse = { status: 'connected', name: '测试小红薯' };
    await page.getByRole('button', { name: '小红书登录' }).click();
    await until(() => state.xhsLoginCalls === 2, 'xhs login connected');
    await until(() => state.getCalls >= 2, 'refresh after xhs connected');
    await page.getByText('已连接：测试小红薯', { exact: true }).waitFor();

    state.startResponse = {
      url: QR_IMAGE,
      sessionId: 'sess-dy-1',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    state.statusResponse = { status: 'pending' };
    const dy = page.locator('.platformCard[data-platform="douyin"]');
    await dy.getByRole('button', { name: '绑定账号' }).click();
    await until(() => state.startCalls.length === 1, 'douyin auth start');
    assert.deepEqual(state.startCalls[0], { platform: 'douyin' });
    const panel = page.locator('.platformAuth');
    await panel.waitFor();
    await until(async () => await panel.getAttribute('data-auth-phase') === 'waiting', 'douyin waiting phase');
    await panel.locator('.platformAuthQr').waitFor();
    assert.equal(await panel.locator('.platformAuthQr').count(), 1);
    await panel.getByText('请使用 抖音 App 扫描二维码，并在手机上确认授权。').waitFor();

    const keyInput = page.locator('input[name="aitoearn-api-key"]');
    await ensureKeyForm(page);
    await keyInput.fill('new-key');
    await until(async () => await page.locator('.platformAuth').count() === 0, 'cancel on key change');
    assert.equal(await page.locator('.platformAuthQr').count(), 0);
    await page.waitForTimeout(300);
    assert.equal(state.statusCalls, 0);

    await ensureKeyForm(page);
    await keyInput.fill('');
    await page.locator('.platformCard[data-platform="tiktok"]').getByRole('button', { name: '绑定账号' }).click();
    await until(() => state.startCalls.length === 2, 'tiktok auth start');
    await until(async () => (await page.locator('.platformAuth').getAttribute('data-auth-platform')) === 'tiktok', 'tiktok auth panel');
    state.startResponse = {
      url: 'https://www.bilibili.com/oauth?state=test',
      sessionId: 'sess-bili-1',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    await page.locator('.platformCard[data-platform="bilibili"]').getByRole('button', { name: '绑定账号' }).click();
    await until(() => state.startCalls.length === 3, 'bilibili auth start');
    assert.deepEqual(state.startCalls[2], { platform: 'bilibili' });
    await until(async () => {
      const p = page.locator('.platformAuth');
      return await p.count() === 1
        && await p.getAttribute('data-auth-platform') === 'bilibili'
        && await p.getAttribute('data-auth-phase') === 'waiting';
    }, 'switch to bilibili');
    assert.equal(await panel.locator('.platformAuthQr').count(), 0);
    await panel.getByRole('link', { name: '打开 哔哩哔哩 官方授权页面' }).waitFor();
    await panel.getByRole('button', { name: '取消' }).click();
    await until(async () => await page.locator('.platformAuth').count() === 0, 'cancel bilibili');
    await page.waitForTimeout(300);
    assert.equal(state.statusCalls, 0);
    assert.deepEqual(
      await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length })),
      { local: 0, session: 0 },
    );
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});
