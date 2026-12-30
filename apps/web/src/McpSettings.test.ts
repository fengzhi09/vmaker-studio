import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const TOKEN_1 = 'sk-vmk-' + '0123456789abcdef';
const TOKEN_2 = 'sk-vmk-' + 'abcdef0123456789';
const TOKEN_3 = 'sk-vmk-' + '0011223344556677';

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

async function mount() {
  const entry = fileURLToPath(new URL('./__mcp_settings_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'McpSettingsFixture', formats: ['iife'] } },
    plugins: [{
      name: 'mcp-settings-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? dialogFixture : null,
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

const settings = {
  revision: 1,
  routes: { director: 'local', code: 'local', agent: 'local', reason: 'local', image: 'local', tts: 'local' },
  local: {},
  choices: {},
  minimaxHasKey: false,
  mcodeInstalled: true,
  music: { revision: 1, provider: 'mcode', profiles: {} },
};

function makeState(overrides: Record<string, unknown> = {}) {
  return {
    providerCalls: 0,
    statusCalls: 0,
    statusParams: [] as unknown[],
    generateCalls: [] as unknown[],
    revokeCalls: [] as unknown[],
    statusResponse: { revision: 0, configured: false } as any,
    generateResponse: { revision: 1, configured: true, token: TOKEN_1 } as any,
    revokeResponse: { revision: 2, configured: false } as any,
    statusError: null as string | null,
    generateError: null as { code?: string; message: string } | null,
    revokeError: null as { code?: string; message: string } | null,
    generateGate: null as Promise<void> | null,
    revokeGate: null as Promise<void> | null,
    conflictOnce: false,
    afterConflictStatus: { revision: 0, configured: false } as any,
    ...overrides,
  };
}

function wire(page: any, state: ReturnType<typeof makeState>) {
  return page.routeWebSocket('**/ws', (socket: any) => socket.onMessage(async (message: any) => {
    const { id, method, params } = JSON.parse(String(message));
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    const fail = (code: string, msg: string) => socket.send(JSON.stringify({ id, ok: false, error: { code, message: msg } }));
    if (method === 'provider.settings.get') {
      state.providerCalls += 1;
      reply(structuredClone(settings));
      return;
    }
    if (method === 'publish.settings.get') {
      reply({ configured: false, source: 'none', accounts: [] });
      return;
    }
    if (method === 'team.state') {
      reply({ user: null, team: null, shares: [] });
      return;
    }
    if (method === 'mcp.token.status') {
      state.statusCalls += 1;
      state.statusParams.push(structuredClone(params ?? {}));
      if (state.statusError) {
        fail('INTERNAL_ERROR', state.statusError);
        return;
      }
      reply(structuredClone(state.statusResponse));
      return;
    }
    if (method === 'mcp.token.generate') {
      state.generateCalls.push(structuredClone(params ?? {}));
      if (state.conflictOnce) {
        state.conflictOnce = false;
        state.statusResponse = structuredClone(state.afterConflictStatus);
        fail('CONFLICT', '令牌状态已在其他窗口更新，请刷新后重试');
        return;
      }
      if (state.generateError) {
        const error = state.generateError;
        fail(error.code ?? 'INTERNAL_ERROR', error.message);
        return;
      }
      if (state.generateGate) await state.generateGate;
      state.statusResponse = { revision: state.generateResponse.revision, configured: state.generateResponse.configured };
      reply(structuredClone(state.generateResponse));
      return;
    }
    if (method === 'mcp.token.revoke') {
      state.revokeCalls.push(structuredClone(params ?? {}));
      if (state.revokeError) {
        const error = state.revokeError;
        fail(error.code ?? 'INTERNAL_ERROR', error.message);
        return;
      }
      if (state.revokeGate) await state.revokeGate;
      state.statusResponse = structuredClone(state.revokeResponse);
      reply(structuredClone(state.revokeResponse));
      return;
    }
    fail('INTERNAL_ERROR', '未预期请求 ' + method);
  }));
}

async function readPlaintext(page: any): Promise<string> {
  return page.evaluate(() => {
    const el = document.querySelector('.mcpTokenInput') as HTMLInputElement | null;
    return el ? el.value : '';
  });
}

test('MCP 页签按需读取状态、键盘切换与窄屏布局，保留模型草稿', { skip: !existsSync(chrome) }, async () => {
  const state = makeState();
  const { page, reload, errors, close } = await mount();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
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
    assert.equal(state.statusCalls, 0, '未选择 MCP 页不得读取令牌状态');
    await dialog.getByRole('radio', { name: 'MiniMax API' }).check();
    const keyInput = dialog.locator('input[name="minimaxKey"]');
    await keyInput.fill('draft-keep');

    await mcpTab.click();
    const mcpPanel = dialog.getByRole('tabpanel', { name: 'MCP' });
    await until(() => state.statusCalls === 1, 'mcp status loaded');
    assert.deepEqual(state.statusParams[0], {});
    await until(() => mcpPanel.getByRole('button', { name: '生成令牌', exact: true }).isVisible(), 'generate ready');
    assert.equal(await mcpPanel.getByRole('heading', { name: 'MCP 访问令牌' }).isVisible(), true);
    const link = mcpPanel.getByRole('link', { name: 'MCP 使用指南' });
    assert.equal(await link.getAttribute('href'), 'https://fengzhi09.github.io/vmaker-studio/mcp.html');
    const text = await mcpPanel.innerText();
    assert.match(text, /VMAKER_MCP_TOKEN/);
    assert.match(text, /VMAKER_V5_PORT/);
    assert.match(text, /Node\.js 24/);
    assert.ok(text.includes('3D 资产市场、团队能力 · Coming soon'), '设置页说明新范围');
    assert.equal(text.includes('付费模型'), false, '设置页不再出现旧范围');
    const port = String(await page.evaluate(() => location.port));
    assert.ok(text.includes('ws://127.0.0.1:' + port + '/mcp/ws'), '显示当前端口桥接地址');
    assert.equal(text.includes(TOKEN_1), false);

    const layout = await page.evaluate(() => {
      const tabsEl = document.querySelector('.providerTabs') as HTMLElement;
      const dialogEl = document.querySelector('.providerSettingsDialog') as HTMLElement;
      const mcpEl = document.querySelector('.mcpSettings') as HTMLElement;
      const rects = Array.from(document.querySelectorAll('.providerTab')).map(el => el.getBoundingClientRect());
      return {
        viewport: window.innerWidth,
        docScroll: document.documentElement.scrollWidth,
        dialogScroll: dialogEl.scrollWidth,
        dialogClient: dialogEl.clientWidth,
        tabsScroll: tabsEl.scrollWidth,
        tabsClient: tabsEl.clientWidth,
        mcpScroll: mcpEl.scrollWidth,
        mcpClient: mcpEl.clientWidth,
        maxTabRight: Math.max(...rects.map(r => r.right)),
        minTabLeft: Math.min(...rects.map(r => r.left)),
      };
    });
    assert.ok(layout.docScroll <= layout.viewport, JSON.stringify(layout));
    assert.ok(layout.dialogScroll <= layout.dialogClient + 1, JSON.stringify(layout));
    assert.ok(layout.tabsScroll <= layout.tabsClient + 1, JSON.stringify(layout));
    assert.ok(layout.mcpScroll <= layout.mcpClient + 1, JSON.stringify(layout));
    assert.ok(layout.maxTabRight <= layout.viewport && layout.minTabLeft >= 0, JSON.stringify(layout));

    await mcpTab.focus();
    await page.keyboard.press('ArrowLeft');
    await until(() => teamTab.getAttribute('aria-selected').then(v => v === 'true'), 'arrow left to team');
    await until(() => page.evaluate(() => document.activeElement?.textContent?.trim() === '团队设置'), 'focus team');
    await page.keyboard.press('ArrowLeft');
    await until(() => platformTab.getAttribute('aria-selected').then(v => v === 'true'), 'arrow left to platform');
    await page.keyboard.press('Home');
    await until(() => modelTab.getAttribute('aria-selected').then(v => v === 'true'), 'home to model');
    assert.equal(await keyInput.inputValue(), 'draft-keep');
    await page.keyboard.press('End');
    await until(() => mcpTab.getAttribute('aria-selected').then(v => v === 'true'), 'end to mcp');
    await until(() => state.statusCalls >= 2, 'mcp status reloaded on remount');
    await until(() => page.evaluate(() => document.activeElement?.textContent?.trim() === 'MCP'), 'focus mcp tab');
    assert.equal(await keyInput.inputValue(), 'draft-keep');

    await modelTab.click();
    assert.equal(await keyInput.isVisible(), true);
    assert.equal(await keyInput.inputValue(), 'draft-keep');
    assert.equal(await mcpPanel.isVisible(), false);
    assert.equal(state.statusCalls, 2, '切回模型页后 MCP 面板卸载不再请求');
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('生成令牌仅放入非受控只读输入框，默认遮盖，显示/复制与失败兜底，离页与关闭清空', { skip: !existsSync(chrome) }, async () => {
  const state = makeState();
  const { page, reload, errors, close } = await mount();
  const logs: string[] = [];
  page.on('console', (msg: any) => logs.push(String(msg.text())));
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.getByRole('tab', { name: 'MCP', exact: true }).click();
    const panel = dialog.getByRole('tabpanel', { name: 'MCP' });
    const generate = panel.getByRole('button', { name: '生成令牌', exact: true });
    await generate.waitFor();
    const tokenInput = panel.locator('input.mcpTokenInput');
    assert.equal(await panel.locator('.mcpTokenBlock').isVisible(), false);

    await generate.click();
    await until(() => state.generateCalls.length === 1, 'generate called');
    assert.deepEqual(state.generateCalls[0], { revision: 0 });
    await until(() => tokenInput.evaluate((el: HTMLInputElement, expected: string) => el.value === expected, TOKEN_1), 'token placed');
    await until(() => panel.locator('.mcpTokenBlock').isVisible(), 'token block shown');
    assert.equal(await tokenInput.getAttribute('type'), 'password');
    assert.equal(await tokenInput.getAttribute('readonly'), '');
    assert.equal(await tokenInput.getAttribute('value'), null);
    assert.equal(await tokenInput.getAttribute('autocomplete'), 'off');
    await until(() => panel.getByRole('button', { name: '重新生成', exact: true }).isVisible(), 'configured buttons');
    assert.equal(await panel.getByRole('button', { name: '撤销令牌', exact: true }).isVisible(), true);

    const leak = await page.evaluate((secret: string) => {
      const attrValues: string[] = [];
      for (const el of Array.from(document.querySelectorAll('*'))) {
        for (const attr of Array.from(el.attributes)) attrValues.push(attr.value);
      }
      return {
        html: document.documentElement.outerHTML.includes(secret),
        attrs: attrValues.join('\n').includes(secret),
        local: JSON.stringify(localStorage).includes(secret),
        session: JSON.stringify(sessionStorage).includes(secret),
        url: location.href.includes(secret),
        pre: Array.from(document.querySelectorAll('.mcpConfig')).map(el => el.textContent ?? '').join('\n').includes(secret),
      };
    }, TOKEN_1);
    assert.deepEqual(leak, { html: false, attrs: false, local: false, session: false, url: false, pre: false });

    const reveal = panel.getByRole('button', { name: '显示令牌', exact: true });
    await reveal.click();
    await until(() => tokenInput.getAttribute('type').then(v => v === 'text'), 'revealed');
    assert.equal(await panel.getByRole('button', { name: '隐藏令牌', exact: true }).getAttribute('aria-pressed'), 'true');
    await panel.getByRole('button', { name: '隐藏令牌', exact: true }).click();
    await until(() => tokenInput.getAttribute('type').then(v => v === 'password'), 'masked again');

    await page.evaluate(`
      window.__copied = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: function (text) { window.__copied.push(text); return Promise.resolve(); } }
      });
    `);
    await panel.getByRole('button', { name: '复制令牌', exact: true }).click();
    await until(async () => (await page.evaluate(() => (window as any).__copied)).includes(TOKEN_1), 'copied token');
    await until(() => panel.getByText('已复制令牌', { exact: true }).isVisible(), 'copy success feedback');
    assert.equal(await tokenInput.getAttribute('type'), 'password');

    await page.evaluate(`
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: function () { return Promise.reject(new Error('denied')); } }
      });
    `);
    await panel.getByRole('button', { name: '复制令牌', exact: true }).click();
    await until(() => panel.getByRole('alert').filter({ hasText: '复制失败' }).isVisible(), 'copy failure feedback');
    await until(() => tokenInput.getAttribute('type').then(v => v === 'text'), 'revealed on copy failure');
    const selection = await tokenInput.evaluate((el: HTMLInputElement) => ({
      start: el.selectionStart,
      end: el.selectionEnd,
      length: el.value.length,
      focused: document.activeElement === el,
      value: el.value,
    }));
    assert.deepEqual(selection, { start: 0, end: TOKEN_1.length, length: TOKEN_1.length, focused: true, value: TOKEN_1 });

    await dialog.getByRole('tab', { name: '模型设置' }).click();
    await until(() => page.evaluate(() => document.querySelector('.mcpTokenInput') === null), 'mcp panel unmounted');
    assert.equal(state.statusCalls, 1);
    await dialog.getByRole('tab', { name: 'MCP', exact: true }).click();
    await until(() => state.statusCalls === 2, 'status refetched');
    await until(() => panel.getByRole('button', { name: '重新生成', exact: true }).isVisible(), 'configured without token');
    assert.equal(await readPlaintext(page), '');
    assert.equal(await panel.locator('.mcpTokenBlock').isVisible(), false);
    assert.equal((await page.evaluate(() => document.documentElement.outerHTML)).includes(TOKEN_1), false);

    state.generateResponse = { revision: 2, configured: true, token: TOKEN_2 };
    await panel.getByRole('button', { name: '重新生成', exact: true }).click();
    await panel.getByRole('button', { name: '确认重新生成', exact: true }).click();
    await until(() => tokenInput.evaluate((el: HTMLInputElement, expected: string) => el.value === expected, TOKEN_2), 'rotated token placed');
    assert.equal(await tokenInput.getAttribute('type'), 'password');
    await dialog.locator('header').getByRole('button', { name: '关闭' }).click();
    await until(() => dialog.evaluate((el: HTMLDialogElement) => !el.open).catch(() => true), 'dialog closed');
    await until(async () => (await readPlaintext(page)) === '', 'token cleared on close');
    assert.equal(await readPlaintext(page), '');
    const htmlAfterClose = await page.evaluate(() => document.documentElement.outerHTML);
    assert.equal(htmlAfterClose.includes(TOKEN_2), false);
    assert.equal(htmlAfterClose.includes(TOKEN_1), false);
    const logsJoined = logs.join('\n');
    assert.equal(logsJoined.includes(TOKEN_1), false);
    assert.equal(logsJoined.includes(TOKEN_2), false);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('重新生成与撤销需确认，轮换清空旧令牌并处理忙碌，撤销后回到未生成', { skip: !existsSync(chrome) }, async () => {
  const state = makeState({
    statusResponse: { revision: 1, configured: true },
    generateResponse: { revision: 2, configured: true, token: TOKEN_2 },
    revokeResponse: { revision: 4, configured: false },
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.getByRole('tab', { name: 'MCP', exact: true }).click();
    const panel = dialog.getByRole('tabpanel', { name: 'MCP' });
    await panel.getByRole('button', { name: '重新生成', exact: true }).waitFor();
    assert.equal(await panel.getByRole('button', { name: '撤销令牌', exact: true }).isVisible(), true);
    const tokenInput = panel.locator('input.mcpTokenInput');
    assert.equal(await panel.locator('.mcpTokenBlock').isVisible(), false);

    await panel.getByRole('button', { name: '重新生成', exact: true }).click();
    const regenGroup = panel.getByRole('group', { name: '确认重新生成令牌' });
    await regenGroup.waitFor();
    assert.equal(state.generateCalls.length, 0, '未确认不得重新生成');
    await until(() => page.evaluate(() => document.activeElement?.textContent?.trim() === '取消'), 'focus cancel');
    await regenGroup.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(await panel.getByRole('group', { name: '确认重新生成令牌' }).count(), 0);
    assert.equal(state.generateCalls.length, 0);

    let releaseGen = () => {};
    state.generateGate = new Promise<void>(resolve => { releaseGen = resolve; });
    await panel.getByRole('button', { name: '重新生成', exact: true }).click();
    await panel.getByRole('button', { name: '确认重新生成', exact: true }).click();
    await until(() => panel.getByRole('button', { name: '正在生成…', exact: true }).isDisabled(), 'generate busy');
    assert.equal(await panel.getByRole('button', { name: '撤销令牌', exact: true }).isDisabled(), true);
    assert.equal(await panel.getByRole('button', { name: '刷新', exact: true }).isDisabled(), true);
    releaseGen();
    state.generateGate = null;
    await until(() => tokenInput.evaluate((el: HTMLInputElement, expected: string) => el.value === expected, TOKEN_2), 'token 2 placed');
    assert.equal(await tokenInput.getAttribute('type'), 'password');
    assert.deepEqual(state.generateCalls[0], { revision: 1 });

    state.generateResponse = { revision: 3, configured: true, token: TOKEN_3 };
    let releaseRotate = () => {};
    state.generateGate = new Promise<void>(resolve => { releaseRotate = resolve; });
    await panel.getByRole('button', { name: '重新生成', exact: true }).click();
    await panel.getByRole('button', { name: '确认重新生成', exact: true }).click();
    await until(async () => (await readPlaintext(page)) === '', 'old token cleared while rotating');
    releaseRotate();
    state.generateGate = null;
    await until(() => tokenInput.evaluate((el: HTMLInputElement, expected: string) => el.value === expected, TOKEN_3), 'token 3 placed');
    assert.deepEqual(state.generateCalls[1], { revision: 2 });
    assert.equal((await page.evaluate(() => document.documentElement.outerHTML)).includes(TOKEN_2), false);

    await panel.getByRole('button', { name: '撤销令牌', exact: true }).click();
    const revokeGroup = panel.getByRole('group', { name: '确认撤销令牌' });
    await revokeGroup.waitFor();
    assert.equal(state.revokeCalls.length, 0, '未确认不得撤销');
    await revokeGroup.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(await panel.getByRole('group', { name: '确认撤销令牌' }).count(), 0);
    assert.equal(state.revokeCalls.length, 0);

    let releaseRevoke = () => {};
    state.revokeGate = new Promise<void>(resolve => { releaseRevoke = resolve; });
    await panel.getByRole('button', { name: '撤销令牌', exact: true }).click();
    await panel.getByRole('button', { name: '确认撤销', exact: true }).click();
    await until(() => panel.getByRole('button', { name: '正在撤销…', exact: true }).isDisabled(), 'revoke busy');
    releaseRevoke();
    state.revokeGate = null;
    await until(() => state.revokeCalls.length === 1 && panel.getByRole('button', { name: '生成令牌', exact: true }).isVisible(), 'revoked');
    assert.deepEqual(state.revokeCalls[0], { revision: 3 });
    await until(async () => (await readPlaintext(page)) === '', 'token cleared after revoke');
    assert.equal(await panel.locator('.mcpTokenBlock').isVisible(), false);
    assert.equal(await panel.getByText('未生成', { exact: true }).isVisible(), true);
    assert.equal((await page.evaluate(() => document.documentElement.outerHTML)).includes(TOKEN_3), false);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('状态刷新失败可重试，冲突自动刷新后用最新修订号重试，生成失败可恢复', { skip: !existsSync(chrome) }, async () => {
  const state = makeState({ statusError: '本机服务暂时不可用' });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.getByRole('tab', { name: 'MCP', exact: true }).click();
    const panel = dialog.getByRole('tabpanel', { name: 'MCP' });
    await until(() => panel.getByRole('alert').filter({ hasText: '读取令牌状态失败' }).isVisible(), 'status failure shown');
    state.statusError = null;
    state.statusResponse = { revision: 0, configured: false };
    await panel.getByRole('button', { name: '重试读取', exact: true }).click();
    await panel.getByRole('button', { name: '生成令牌', exact: true }).waitFor();

    state.generateError = { message: '网络中断' };
    await panel.getByRole('button', { name: '生成令牌', exact: true }).click();
    await until(() => panel.getByRole('alert').filter({ hasText: '生成令牌失败：网络中断' }).isVisible(), 'generate failure shown');
    assert.equal(await panel.getByRole('button', { name: '生成令牌', exact: true }).isEnabled(), true);
    assert.equal(await panel.locator('.mcpTokenBlock').isVisible(), false);

    state.generateError = null;
    state.conflictOnce = true;
    state.afterConflictStatus = { revision: 7, configured: true };
    state.generateResponse = { revision: 8, configured: true, token: TOKEN_2 };
    await panel.getByRole('button', { name: '生成令牌', exact: true }).click();
    await until(() => panel.getByRole('alert').filter({ hasText: '版本冲突' }).isVisible(), 'conflict shown');
    await until(() => state.statusCalls === 3, 'status refreshed after conflict');
    await panel.getByRole('button', { name: '重新生成', exact: true }).waitFor();
    assert.deepEqual(state.generateCalls[0], { revision: 0 });
    assert.deepEqual(state.generateCalls[1], { revision: 0 });
    assert.equal(await panel.locator('.mcpTokenBlock').isVisible(), false);
    assert.equal(await readPlaintext(page), '');

    await panel.getByRole('button', { name: '重新生成', exact: true }).click();
    await panel.getByRole('button', { name: '确认重新生成', exact: true }).click();
    const tokenInput = panel.locator('input.mcpTokenInput');
    await until(() => tokenInput.evaluate((el: HTMLInputElement, expected: string) => el.value === expected, TOKEN_2), 'token after conflict retry');
    assert.deepEqual(state.generateCalls[2], { revision: 7 });

    state.statusError = '连接断开';
    await panel.getByRole('button', { name: '刷新', exact: true }).click();
    await until(() => panel.getByRole('alert').filter({ hasText: '刷新失败：连接断开' }).isVisible(), 'manual refresh failure');
    assert.equal(await tokenInput.evaluate((el: HTMLInputElement, expected: string) => el.value === expected, TOKEN_2), true);
    assert.equal(await panel.getByRole('button', { name: '刷新', exact: true }).isEnabled(), true);

    state.statusError = null;
    state.statusResponse = { revision: 8, configured: true };
    await panel.getByRole('button', { name: '刷新', exact: true }).click();
    await until(() => state.statusCalls === 5, 'manual refresh recovered');
    await until(() => panel.getByRole('alert').filter({ hasText: '刷新失败' }).count().then(n => n === 0), 'refresh error cleared');
    assert.equal(await tokenInput.evaluate((el: HTMLInputElement, expected: string) => el.value === expected, TOKEN_2), true);

    state.statusResponse = { revision: 9, configured: true };
    await panel.getByRole('button', { name: '刷新', exact: true }).click();
    await until(() => panel.getByRole('alert').filter({ hasText: '已在其他窗口变化' }).isVisible(), 'stale token cleared notice');
    await until(async () => (await readPlaintext(page)) === '', 'stale token cleared');
    assert.equal(await panel.locator('.mcpTokenBlock').isVisible(), false);
    assert.equal(await panel.getByRole('button', { name: '重新生成', exact: true }).isVisible(), true);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('复制配置模板不含真实令牌，成功与失败均有反馈', { skip: !existsSync(chrome) }, async () => {
  const state = makeState({
    statusResponse: { revision: 1, configured: true },
    generateResponse: { revision: 2, configured: true, token: TOKEN_1 },
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.getByRole('tab', { name: 'MCP', exact: true }).click();
    const panel = dialog.getByRole('tabpanel', { name: 'MCP' });
    await panel.getByRole('button', { name: '重新生成', exact: true }).waitFor();
    await panel.getByRole('button', { name: '重新生成', exact: true }).click();
    await panel.getByRole('button', { name: '确认重新生成', exact: true }).click();
    const tokenInput = panel.locator('input.mcpTokenInput');
    await until(() => tokenInput.evaluate((el: HTMLInputElement, expected: string) => el.value === expected, TOKEN_1), 'real token shown');

    const copyTemplate = panel.getByRole('button', { name: '复制配置模板', exact: true });
    assert.equal(await copyTemplate.isVisible(), true);
    await page.evaluate(`
      window.__copied = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: function (text) { window.__copied.push(text); return Promise.resolve(); } }
      });
    `);
    await copyTemplate.click();
    await until(async () => (await page.evaluate(() => (window as any).__copied)).length === 1, 'template copied');
    const copied = await page.evaluate(() => (window as any).__copied[0]);
    assert.equal(copied.includes(TOKEN_1), false);
    const parsed = JSON.parse(copied);
    assert.equal(typeof parsed.mcpServers.vmaker.env.VMAKER_MCP_TOKEN, 'string');
    assert.ok(parsed.mcpServers.vmaker.env.VMAKER_V5_PORT);
    await until(() => panel.getByText('已复制配置模板', { exact: true }).isVisible(), 'template copy success feedback');

    await page.evaluate(`
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: function () { return Promise.reject(new Error('denied')); } }
      });
    `);
    await copyTemplate.click();
    await until(() => panel.getByRole('alert').filter({ hasText: '复制失败，请手动选择下方配置模板复制' }).isVisible(), 'template copy failure feedback');
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('复制令牌与复制配置模板的反馈互斥，后一次复制清理前一次反馈与定时器', { skip: !existsSync(chrome) }, async () => {
  const state = makeState({
    statusResponse: { revision: 1, configured: true },
    generateResponse: { revision: 2, configured: true, token: TOKEN_1 },
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.getByRole('tab', { name: 'MCP', exact: true }).click();
    const panel = dialog.getByRole('tabpanel', { name: 'MCP' });
    await panel.getByRole('button', { name: '重新生成', exact: true }).click();
    await panel.getByRole('button', { name: '确认重新生成', exact: true }).click();
    const tokenInput = panel.locator('input.mcpTokenInput');
    await until(() => tokenInput.evaluate((el: HTMLInputElement, expected: string) => el.value === expected, TOKEN_1), 'real token shown');
    const copyToken = panel.getByRole('button', { name: '复制令牌', exact: true });
    const copyTemplate = panel.getByRole('button', { name: '复制配置模板', exact: true });
    const feedbacks = panel.locator('.mcpCopyFeedback');
    const setClipboard = (mode: 'ok' | 'fail') => page.evaluate(`
      window.__copied = window.__copied || [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: function (text) {
          if ('${mode}' === 'fail') return Promise.reject(new Error('denied'));
          window.__copied.push(text);
          return Promise.resolve();
        } }
      });
    `);

    await setClipboard('ok');
    await copyToken.click();
    await until(() => panel.getByText('已复制令牌', { exact: true }).isVisible(), 'token success feedback');
    await copyTemplate.click();
    await until(() => panel.getByText('已复制配置模板', { exact: true }).isVisible(), 'template success feedback');
    assert.equal(await panel.getByText('已复制令牌', { exact: true }).count(), 0, '模板成功清掉令牌成功提示');
    assert.equal(await feedbacks.count(), 1, '同时只保留一条复制反馈');
    assert.equal(await tokenInput.evaluate((el: HTMLInputElement) => el.value), TOKEN_1, '复制模板不清除当前展示令牌');

    await setClipboard('fail');
    await copyTemplate.click();
    await until(() => panel.getByRole('alert').filter({ hasText: '复制失败，请手动选择下方配置模板复制' }).isVisible(), 'template fail feedback');
    assert.equal(await panel.getByText('已复制配置模板', { exact: true }).count(), 0);
    assert.equal(await feedbacks.count(), 1);

    await setClipboard('ok');
    await copyToken.click();
    await until(() => panel.getByText('已复制令牌', { exact: true }).isVisible(), 'token success after template fail');
    assert.equal(await panel.getByRole('alert').filter({ hasText: '配置模板' }).count(), 0, '令牌成功清掉模板失败提示');
    assert.equal(await feedbacks.count(), 1);

    await copyTemplate.click();
    await until(() => panel.getByText('已复制配置模板', { exact: true }).isVisible(), 'template success after token');
    assert.equal(await panel.getByText('已复制令牌', { exact: true }).count(), 0);
    assert.equal(await feedbacks.count(), 1);

    await setClipboard('fail');
    await copyToken.click();
    await until(() => panel.getByRole('alert').filter({ hasText: '复制失败，已显示并选中令牌' }).isVisible(), 'token fail feedback');
    assert.equal(await panel.getByText('已复制配置模板', { exact: true }).count(), 0, '令牌失败清掉模板成功提示');
    assert.equal(await feedbacks.count(), 1);

    await setClipboard('ok');
    await copyToken.click();
    await until(() => panel.getByText('已复制令牌', { exact: true }).isVisible(), 'token success restart');
    await page.waitForTimeout(1400);
    await copyTemplate.click();
    await until(() => panel.getByText('已复制配置模板', { exact: true }).isVisible(), 'template success restart');
    await page.waitForTimeout(1500);
    assert.equal(await panel.getByText('已复制配置模板', { exact: true }).isVisible(), true, '前一次定时器已清理，不提前清掉新反馈');
    assert.equal(await panel.getByText('已复制令牌', { exact: true }).count(), 0);
    await until(() => feedbacks.count().then(n => n === 0), 'later feedback expires');
    assert.equal(await tokenInput.evaluate((el: HTMLInputElement) => el.value), TOKEN_1);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});
