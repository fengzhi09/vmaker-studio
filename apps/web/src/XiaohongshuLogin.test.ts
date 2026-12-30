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

const dialogFixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import { ProviderSettingsDialog } from './ProviderSettings';
  createRoot(document.querySelector('#root')).render(<ProviderSettingsDialog close={() => {}} />);
`;

const loginFixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import { XiaohongshuLogin } from './XiaohongshuLogin';
  createRoot(document.querySelector('#root')).render(
    <main style={{ padding: 20 }}><XiaohongshuLogin mode="publish" status={{ status: 'offline' }} /></main>
  );
`;

async function mount(fixture: string) {
  const entry = fileURLToPath(new URL('./__xhs_settings_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'XhsSettingsFixture', formats: ['iife'] } },
    plugins: [{
      name: 'xhs-settings-fixture',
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
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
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

const settings = {
  revision: 1,
  routes: { director: 'local', code: 'local', agent: 'local', reason: 'local', image: 'local', tts: 'local' },
  local: {},
  choices: {},
  minimaxHasKey: false,
  mcodeInstalled: true,
  music: { revision: 1, provider: 'mcode', profiles: {} },
};

const offlineConfig = { configured: false, source: 'none', accounts: [] };

function makeState(overrides: Record<string, unknown> = {}) {
  return {
    providerCalls: 0,
    configCalls: 0,
    teamCalls: 0,
    mcpCalls: 0,
    statusCalls: 0,
    loginCalls: [] as unknown[],
    saves: [] as unknown[],
    config: structuredClone(offlineConfig) as any,
    teamState: { user: null, team: null, shares: [] } as any,
    statusResponse: { status: 'offline' } as any,
    statusGate: null as Promise<void> | null,
    loginResponse: null as any,
    ...overrides,
  };
}

function wire(page: any, state: ReturnType<typeof makeState>) {
  return page.routeWebSocket('**/ws', (socket: any) => socket.onMessage(async (message: any) => {
    const { id, method, params } = JSON.parse(String(message));
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    const fail = (msg: string) => socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: msg } }));
    if (method === 'provider.settings.get') {
      state.providerCalls += 1;
      reply(structuredClone(settings));
      return;
    }
    if (method === 'team.state') {
      state.teamCalls += 1;
      reply(structuredClone(state.teamState));
      return;
    }
    if (method === 'mcp.token.status') {
      state.mcpCalls += 1;
      reply({ revision: 0, configured: false });
      return;
    }
    if (method === 'publish.settings.get') {
      state.configCalls += 1;
      reply(structuredClone(state.config));
      return;
    }
    if (method === 'publish.settings.save') {
      state.saves.push(structuredClone(params ?? {}));
      fail('本测试不应保存发布设置');
      return;
    }
    if (method === 'publish.xhs.status') {
      state.statusCalls += 1;
      if (state.statusGate) await state.statusGate;
      reply(structuredClone(state.statusResponse));
      return;
    }
    if (method === 'publish.xhs.login') {
      state.loginCalls.push(structuredClone(params ?? {}));
      reply(structuredClone(state.loginResponse ?? { status: 'waiting', image: QR_IMAGE, expiresIn: 60 }));
      return;
    }
    fail('未预期请求 ' + method);
  }));
}

test('设置弹窗从平台页扫码登录并刷新账号，切回模型页保留未保存草稿', { skip: !existsSync(chrome) }, async () => {
  const state = makeState();
  const { page, reload, errors, close } = await mount(dialogFixture);
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    await dialog.getByRole('heading', { name: '设置' }).waitFor();
    assert.equal(await dialog.getByRole('tab', { name: '模型设置' }).getAttribute('aria-selected'), 'true');
    await until(() => state.providerCalls === 1, 'provider settings loaded');
    assert.equal(state.configCalls, 0, '模型页不得请求平台数据');
    assert.equal(await dialog.locator('.xhsLogin').count(), 0, '模型页不再显示小红书行');

    await dialog.getByRole('radio', { name: 'MiniMax API' }).check();
    const keyInput = dialog.locator('input[name="minimaxKey"]');
    await keyInput.fill('unsaved-key-value');

    await dialog.getByRole('tab', { name: '平台设置' }).click();
    const platformPanel = dialog.getByRole('tabpanel', { name: '平台设置' });
    await until(() => state.configCalls === 1, 'publish settings loaded');
    await platformPanel.getByText('未连接', { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('tabpanel', { name: '模型设置' }).isVisible(), false);
    assert.equal(await keyInput.isVisible(), false);
    assert.equal(await keyInput.inputValue(), 'unsaved-key-value');
    assert.equal(await platformPanel.locator('.xhsLoginQr').count(), 0);

    await platformPanel.getByRole('button', { name: '小红书登录' }).click();
    await until(() => state.loginCalls.length === 1, 'xhs.login');
    assert.deepEqual(state.loginCalls[0], {});
    const qr = platformPanel.locator('.xhsLoginQr');
    await qr.waitFor();
    assert.ok((await qr.getAttribute('src') ?? '').startsWith('data:image/png;base64,'));
    assert.equal(await keyInput.inputValue(), 'unsaved-key-value');
    assert.equal(await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length })).then(v => v.local + v.session), 0);

    state.config = { configured: true, source: 'file', accounts: [{ platform: 'xhs', accountId: 'xhs-1', name: '测试账号' }] };
    state.statusResponse = { status: 'connected', name: '测试账号' };
    await until(() => state.statusCalls >= 1, 'settings status poll', 8000);
    await platformPanel.getByText('已连接：测试账号', { exact: true }).waitFor();
    assert.equal(await platformPanel.locator('.xhsLoginQr').count(), 0);
    await until(() => state.configCalls >= 2, 'refresh accounts after login');
    assert.equal(state.loginCalls.length, 1);
    assert.equal(state.saves.length, 0);

    await dialog.getByRole('tab', { name: '模型设置' }).click();
    assert.equal(await keyInput.isVisible(), true);
    assert.equal(await keyInput.inputValue(), 'unsaved-key-value');
    assert.equal(await dialog.getByRole('radio', { name: 'MiniMax API' }).isChecked(), true);
    assert.equal(await dialog.locator('.platformSettings').count(), 0, '切走后平台页卸载');
    assert.equal(state.saves.length, 0, '切换页签不得误保存');
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('平台页已连接时“刷新状态”只查状态：不取码，换账号更新名字，离线恢复可登录', { skip: !existsSync(chrome) }, async () => {
  const state = makeState({
    config: {
      configured: true,
      source: 'file',
      accounts: [{ platform: 'xhs', accountId: 'xhs-1', name: '测试账号' }],
    },
    statusResponse: { status: 'connected', name: '测试账号' },
  });
  const { page, reload, errors, close } = await mount(dialogFixture);
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    await dialog.getByRole('tab', { name: '平台设置' }).click();
    const platformPanel = dialog.getByRole('tabpanel', { name: '平台设置' });
    await platformPanel.getByText('已连接：测试账号', { exact: true }).waitFor();
    assert.equal(await platformPanel.getByRole('heading', { name: '小红书', exact: true }).isVisible(), true);
    const refresh = platformPanel.getByRole('button', { name: '刷新状态' });
    assert.equal(await refresh.isVisible(), true);
    await refresh.click();
    await until(() => state.statusCalls === 1, 'refresh status');
    assert.equal(state.loginCalls.length, 0);
    assert.equal(await platformPanel.locator('.xhsLoginQr').count(), 0);

    state.statusResponse = { status: 'connected', name: '换绑账号' };
    await refresh.click();
    await until(() => state.statusCalls === 2, 'refresh changed account');
    await platformPanel.getByText('已连接：换绑账号', { exact: true }).waitFor();
    assert.equal(await platformPanel.locator('.xhsLoginQr').count(), 0);
    assert.equal(state.loginCalls.length, 0);

    state.statusResponse = { status: 'offline' };
    await refresh.click();
    await until(() => state.statusCalls === 3, 'refresh offline');
    await platformPanel.getByText('未连接', { exact: true }).waitFor();
    const loginButton = platformPanel.getByRole('button', { name: '小红书登录' });
    assert.equal(await loginButton.isVisible(), true);
    assert.equal(await platformPanel.locator('.xhsLoginQr').count(), 0);
    assert.equal(state.loginCalls.length, 0);

    await loginButton.click();
    await until(() => state.loginCalls.length === 1, 'recovered login');
    await platformPanel.locator('.xhsLoginQr').waitFor();
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('扫码倒计时不逐秒 aria-live 播报；过期后隐藏二维码并忽略临近过期的轮询结果', { skip: !existsSync(chrome) }, async () => {
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  const state = makeState({
    statusResponse: { status: 'offline' },
    loginResponse: { status: 'waiting', image: QR_IMAGE, expiresIn: 4.2 },
  });
  state.statusGate = gate;
  const { page, reload, errors, close } = await mount(loginFixture);
  try {
    await wire(page, state);
    await reload();
    const root = page.locator('#root');
    await root.getByText('未连接', { exact: true }).waitFor();
    const badge = root.locator('.xhsLoginBadge');
    assert.equal(await badge.getAttribute('aria-live'), 'polite');
    state.statusResponse = { status: 'connected', name: '迟到账号' };
    await root.getByRole('button', { name: '小红书登录' }).click();
    await root.locator('.xhsLoginQr').waitFor();
    const meta = root.locator('.xhsLoginMeta');
    assert.equal(await meta.getAttribute('aria-live'), null);
    assert.equal(await meta.getAttribute('role'), null);
    const firstText = await meta.innerText();
    await until(async () => (await meta.innerText()) !== firstText, 'countdown tick', 2500);
    assert.equal(await meta.getAttribute('aria-live'), null);

    await until(() => state.statusCalls >= 1, 'in-flight poll before expiry', 7000);
    await root.getByText('二维码已过期，请刷新后重新扫码。').waitFor({ timeout: 4000 });
    assert.equal(await root.locator('.xhsLoginQr').count(), 0);
    releaseGate();
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(await root.getByText('二维码已过期，请刷新后重新扫码。').isVisible(), true);
    assert.equal(await root.getByText('已连接：迟到账号', { exact: true }).count(), 0);
    assert.equal(await root.locator('.xhsLoginQr').count(), 0);
    assert.equal(state.statusCalls, 1);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    releaseGate();
    await close();
  }
});

test('取消后已发出的轮询结果不再处理', { skip: !existsSync(chrome) }, async () => {
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  const state = makeState({
    statusResponse: { status: 'offline' },
    loginResponse: { status: 'waiting', image: QR_IMAGE, expiresIn: 60 },
  });
  state.statusGate = gate;
  const { page, reload, errors, close } = await mount(loginFixture);
  try {
    await wire(page, state);
    await reload();
    const root = page.locator('#root');
    await root.getByText('未连接', { exact: true }).waitFor();
    state.statusResponse = { status: 'connected', name: '取消后账号' };
    await root.getByRole('button', { name: '小红书登录' }).click();
    await root.locator('.xhsLoginQr').waitFor();
    await until(() => state.statusCalls >= 1, 'in-flight poll', 7000);
    await root.getByRole('button', { name: '取消' }).click();
    assert.equal(await root.locator('.xhsLoginQr').count(), 0);
    assert.equal(await root.getByRole('button', { name: '小红书登录' }).isVisible(), true);
    releaseGate();
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(await root.getByText('未连接', { exact: true }).isVisible(), true);
    assert.equal(await root.getByText('已连接：取消后账号', { exact: true }).count(), 0);
    assert.equal(await root.locator('.xhsLoginQr').count(), 0);
    assert.equal(state.statusCalls, 1);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    releaseGate();
    await close();
  }
});

test('设置页签默认模型、仅平台页请求平台数据、键盘切换、团队与 MCP 初次选择才请求并可正常关闭', { skip: !existsSync(chrome) }, async () => {
  const state = makeState();
  const { page, reload, errors, close } = await mount(dialogFixture);
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    const tabs = dialog.getByRole('tablist', { name: '设置分类' }).getByRole('tab');
    assert.equal(await tabs.count(), 4);
    assert.deepEqual(await tabs.allInnerTexts(), ['模型设置', '平台设置', '团队设置', 'MCP']);
    const modelTab = dialog.getByRole('tab', { name: '模型设置' });
    const platformTab = dialog.getByRole('tab', { name: '平台设置' });
    const teamTab = dialog.getByRole('tab', { name: '团队设置' });
    const mcpTab = dialog.getByRole('tab', { name: 'MCP', exact: true });
    await until(() => state.providerCalls === 1, 'provider settings loaded');
    assert.equal(await modelTab.getAttribute('aria-selected'), 'true');
    assert.equal(state.configCalls, 0);
    assert.equal(state.teamCalls, 0, '未选择团队页不得请求团队数据');
    assert.equal(state.mcpCalls, 0, '未选择 MCP 页不得请求令牌状态');

    const keyInput = dialog.locator('input[name="minimaxKey"]');
    await dialog.getByRole('radio', { name: 'MiniMax API' }).check();
    await keyInput.fill('draft-keep');
    await modelTab.focus();
    await page.keyboard.press('ArrowRight');
    await until(() => platformTab.getAttribute('aria-selected').then(v => v === 'true'), 'arrow right to platform');
    await until(() => page.evaluate(() => document.activeElement?.textContent?.trim() === '平台设置'), 'focus platform tab');
    await until(() => state.configCalls === 1, 'publish settings loaded');
    assert.equal(await dialog.getByRole('tabpanel', { name: '模型设置' }).isVisible(), false);
    assert.equal(await keyInput.inputValue(), 'draft-keep');
    assert.equal(state.teamCalls, 0, '平台页不得请求团队数据');
    assert.equal(state.mcpCalls, 0, '平台页不得请求 MCP 数据');

    await page.keyboard.press('ArrowRight');
    await until(() => teamTab.getAttribute('aria-selected').then(v => v === 'true'), 'arrow right to team');
    const teamPanel = dialog.getByRole('tabpanel', { name: '团队设置' });
    await until(() => state.teamCalls === 1, 'team state loaded');
    assert.equal(await teamPanel.isVisible(), true);
    assert.equal(await dialog.locator('.platformSettings').count(), 0, '切到团队页后平台页卸载');
    assert.equal(state.mcpCalls, 0, '团队页不得请求 MCP 数据');

    await page.keyboard.press('ArrowRight');
    await until(() => mcpTab.getAttribute('aria-selected').then(v => v === 'true'), 'arrow right to mcp');
    const mcpPanel = dialog.getByRole('tabpanel', { name: 'MCP' });
    await until(() => state.mcpCalls === 1, 'mcp token status loaded');
    assert.equal(await mcpPanel.isVisible(), true);
    assert.equal(await teamPanel.isVisible(), false);
    assert.equal(await dialog.locator('.teamSettings').count(), 0, '切到 MCP 页后团队页卸载');

    await page.keyboard.press('Home');
    await until(() => modelTab.getAttribute('aria-selected').then(v => v === 'true'), 'home to model');
    await page.keyboard.press('End');
    await until(() => mcpTab.getAttribute('aria-selected').then(v => v === 'true'), 'end to mcp');
    await until(() => state.mcpCalls >= 2, 'mcp remounted and reloaded');
    await page.keyboard.press('ArrowLeft');
    await until(() => teamTab.getAttribute('aria-selected').then(v => v === 'true'), 'arrow left to team');
    await until(() => state.teamCalls >= 2, 'team remounted and reloaded');
    await page.keyboard.press('ArrowLeft');
    await until(() => platformTab.getAttribute('aria-selected').then(v => v === 'true'), 'arrow left to platform');
    await until(() => state.configCalls >= 2, 'platform remounted and reloaded');

    await dialog.getByRole('tab', { name: '模型设置' }).click();
    assert.equal(await keyInput.isVisible(), true);
    assert.equal(await keyInput.inputValue(), 'draft-keep');
    assert.equal(await teamPanel.isVisible(), false);
    assert.equal(await mcpPanel.isVisible(), false);
    assert.equal(state.saves.length, 0);

    await dialog.locator('header').getByRole('button', { name: '关闭' }).click();
    await until(() => dialog.evaluate((el: HTMLDialogElement) => !el.open).catch(() => true), 'dialog closed');
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});
