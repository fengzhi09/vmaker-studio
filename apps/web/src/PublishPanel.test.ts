import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const EXPORT_URL = '/exports/11111111-1111-4111-8111-111111111111.mp4';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const QR_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3V9wAAAABJRU5ErkJggg==';

async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 6000) {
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
  import { makeDemo } from '@vmaker/shared';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import { ExportDialog } from './ExportDialog';
  const project = makeDemo();
  const e = { project, frame: 0 };
  createRoot(document.querySelector('#root')).render(<ExportDialog e={e} onClose={() => {}} />);
`;

async function mount() {
  const entry = fileURLToPath(new URL('./__publish_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'PublishFixture', formats: ['iife'] } },
    plugins: [{
      name: 'publish-fixture',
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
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

type MockState = {
  config: any;
  renderUrl: string;
  getCalls: any[];
  saveCalls: any[];
  sendCalls: any[];
  statusCalls: any[];
  sendReceipt: any;
  statusReceipt: any;
  sendFailures: number;
  sendGate: Promise<void> | null;
  renderCalls: number;
  xhsLoginCalls: any[];
  xhsStatusCalls: any[];
  xhsLoginResponse: any;
  xhsStatusResponse: any;
  xhsLoginGate: Promise<void> | null;
  xhsLoginFailures: number;
};

function initialState(overrides: Partial<MockState> = {}): MockState {
  return {
    config: { configured: false, source: 'none', accounts: [] },
    renderUrl: EXPORT_URL,
    getCalls: [],
    saveCalls: [],
    sendCalls: [],
    statusCalls: [],
    sendReceipt: { flowId: 'flow-1', results: [] },
    statusReceipt: { flowId: 'flow-1', results: [] },
    sendFailures: 0,
    sendGate: null,
    renderCalls: 0,
    xhsLoginCalls: [],
    xhsStatusCalls: [],
    xhsLoginResponse: { status: 'waiting', image: QR_IMAGE, expiresIn: 60 },
    xhsStatusResponse: { status: 'offline' },
    xhsLoginGate: null,
    xhsLoginFailures: 0,
    ...overrides,
  };
}

function wire(page: any, state: MockState) {
  return page.routeWebSocket('**/ws', (socket: any) => socket.onMessage(async (message: any) => {
    const { id, method, params } = JSON.parse(String(message));
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    const fail = (msg: string) => socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: msg } }));
    if (method === 'media.render.mp4') {
      state.renderCalls += 1;
      reply({ url: state.renderUrl, frames: 264 });
      return;
    }
    if (method === 'usage.list') {
      reply({ entries: [], images: [] });
      return;
    }
    if (method === 'publish.settings.get') {
      state.getCalls.push(structuredClone(params));
      reply(structuredClone(state.config));
      return;
    }
    if (method === 'publish.settings.save') {
      state.saveCalls.push(structuredClone(params));
      if (params.apiKey === '') {
        state.config = state.config.source === 'env'
          ? state.config
          : { configured: false, source: 'none', accounts: [] };
      } else {
        state.config = { configured: true, source: 'file', accounts: state.config.accounts };
      }
      reply(structuredClone(state.config));
      return;
    }
    if (method === 'publish.send') {
      state.sendCalls.push(structuredClone(params));
      if (state.sendGate) await state.sendGate;
      if (state.sendFailures > 0) {
        state.sendFailures -= 1;
        fail('上游暂不可用');
        return;
      }
      reply(structuredClone(state.sendReceipt));
      return;
    }
    if (method === 'publish.status') {
      state.statusCalls.push(structuredClone(params));
      reply(structuredClone(state.statusReceipt));
      return;
    }
    if (method === 'publish.xhs.login') {
      state.xhsLoginCalls.push(structuredClone(params ?? {}));
      if (state.xhsLoginGate) await state.xhsLoginGate;
      if (state.xhsLoginFailures > 0) {
        state.xhsLoginFailures -= 1;
        fail('本机登录服务暂不可用');
        return;
      }
      reply(structuredClone(state.xhsLoginResponse));
      return;
    }
    if (method === 'publish.xhs.status') {
      state.xhsStatusCalls.push(structuredClone(params ?? {}));
      reply(structuredClone(state.xhsStatusResponse));
      return;
    }
    fail('未预期请求 ' + method);
  }));
}

const allAccounts = [
  { platform: 'youtube', accountId: 'yt1', name: '主频道' },
  { platform: 'xhs', accountId: 'xhs1', name: '本机小红书' },
  { platform: 'douyin', accountId: 'dy1', name: '抖音号' },
  { platform: 'tiktok', accountId: 'tk1', name: 'TikTok 号', privacyLevels: ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'] },
  { platform: 'bilibili', accountId: 'b1', name: 'B站号' },
  { platform: 'twitter', accountId: 'tw1', name: 'X号' },
];

test('发布入口可先配置账号：手动读取/刷新、保存与清除 Key、未授权禁用、外链与小红书提示', { skip: !existsSync(chrome) }, async () => {
  const state = initialState({
    config: {
      configured: false,
      source: 'none',
      accounts: [
        { platform: 'youtube', accountId: 'yt1', name: '主频道' },
        { platform: 'xhs', accountId: 'xhs1', name: '本机小红书' },
      ],
    },
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '导出' });
    await dialog.waitFor();
    assert.equal(await dialog.getByRole('tab').count(), 2);
    assert.equal(await dialog.getByRole('tab', { name: '导出' }).getAttribute('aria-selected'), 'true');
    await dialog.getByRole('tab', { name: '发布' }).click();
    await dialog.getByText('AiToEarn：未配置', { exact: true }).waitFor();
    await until(() => state.getCalls.length === 1, 'settings.get');
    assert.deepEqual(state.getCalls[0], {});

    const text = await dialog.innerText();
    assert.ok(text.includes('http://127.0.0.1:18060'));
    assert.ok(text.includes('不读取浏览器 Cookie'));
    assert.equal(await dialog.getByRole('checkbox', { name: '本机小红书' }).isDisabled(), false);
    const unauth = dialog.getByRole('checkbox', { name: 'TikTok 未授权，请先在 AiToEarn 官网绑定' });
    assert.equal(await unauth.isDisabled(), true);
    assert.equal(await dialog.getByRole('checkbox', { name: '哔哩哔哩 未授权，请先在 AiToEarn 官网绑定' }).isDisabled(), true);

    const official = dialog.getByRole('link', { name: 'AiToEarn 官网管理平台账号授权' });
    assert.equal(await official.getAttribute('href'), 'https://aitoearn.cn/');
    assert.equal(await official.getAttribute('target'), '_blank');
    assert.match(await official.getAttribute('rel') ?? '', /noopener/);
    const github = dialog.getByRole('link', { name: 'xiaohongshu-mcp 开源项目' });
    assert.equal(await github.getAttribute('href'), 'https://github.com/xpzouying/xiaohongshu-mcp');
    assert.equal(await github.getAttribute('target'), '_blank');
    assert.match(await github.getAttribute('rel') ?? '', /noopener/);

    const keyInput = dialog.locator('input[type="password"]');
    assert.equal(await keyInput.getAttribute('type'), 'password');
    const clear = dialog.getByRole('button', { name: '清除 Key' });
    assert.equal(await clear.isDisabled(), true);
    assert.equal(await dialog.locator('.publishSubmit').isDisabled(), true);
    await keyInput.fill('sk-local-secret-123');
    await dialog.getByRole('button', { name: '保存 Key' }).click();
    await until(() => state.saveCalls.length === 1, 'settings.save');
    assert.deepEqual(state.saveCalls[0], { apiKey: 'sk-local-secret-123' });
    await dialog.getByText('AiToEarn：已配置 · 本机私有文件', { exact: true }).waitFor();
    assert.equal(await keyInput.inputValue(), '');
    assert.ok(!(await dialog.innerText()).includes('sk-local-secret-123'));
    assert.equal(await clear.isDisabled(), false);

    await clear.click();
    await until(() => state.saveCalls.length === 2, 'clear key');
    assert.deepEqual(state.saveCalls[1], { apiKey: '' });
    await dialog.getByText('AiToEarn：未配置', { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: '刷新账号' }).isDisabled(), false);
    await dialog.getByRole('button', { name: '刷新账号' }).click();
    await until(() => state.getCalls.length === 2, 'refresh accounts');
    assert.deepEqual(state.getCalls[1], {});
    await dialog.getByText('账号状态已刷新').waitFor();
    assert.equal(state.sendCalls.length, 0);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('发布未绑定时只给账号连接入口不露稿件，前往平台设置授权后返回可选择账号并发布', { skip: !existsSync(chrome) }, async () => {
  const state = initialState({
    config: { configured: false, source: 'none', accounts: [] },
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '导出' });
    await dialog.waitFor();
    await page.locator('#renderMovie').click();
    await page.locator('#goPublish').waitFor();
    await page.locator('#goPublish').click();
    const panel = page.locator('#publishPanel');
    await panel.getByText('当前没有可用账号', { exact: true }).waitFor();
    await until(() => state.getCalls.length === 1, 'settings.get once');
    assert.equal(await panel.locator('.publishCompose').count(), 0);
    assert.equal(await panel.getByLabel(/^标题$/).count(), 0);
    assert.equal(await panel.locator('textarea').count(), 0);
    assert.equal(await panel.locator('.publishSubmit').count(), 0);
    assert.equal(await panel.getByRole('button', { name: '前往平台设置' }).isVisible(), true);

    await panel.getByRole('button', { name: '前往平台设置' }).click();
    await panel.getByRole('heading', { name: '发布平台账号' }).waitFor();
    await until(() => state.getCalls.length >= 2, 'platform settings loaded');
    assert.equal(await panel.locator('.publishCompose').count(), 0);
    assert.equal(await panel.locator('textarea').count(), 0);

    state.config = {
      configured: false,
      source: 'none',
      accounts: [
        { platform: 'youtube', accountId: 'yt1', name: '主频道' },
        { platform: 'xhs', accountId: 'xhs1', name: '本机小红书' },
      ],
    };
    await panel.getByRole('button', { name: /返回发布/ }).click();
    await until(() => state.getCalls.length >= 3, 'accounts reloaded after return');
    const form = panel.locator('.publishCompose');
    await form.waitFor();
    const xhsCheckbox = form.getByRole('checkbox', { name: '本机小红书', exact: true });
    await xhsCheckbox.waitFor();
    assert.equal(await xhsCheckbox.isDisabled(), false);
    assert.equal(await form.getByRole('checkbox', { name: '主频道', exact: true }).isDisabled(), false);
    await xhsCheckbox.check();
    await form.getByLabel(/^标题$/).fill('授权后发布');
    await form.getByLabel(/^正文$/).fill('授权完成后继续发布原成片');
    const submit = panel.locator('.publishSubmit');
    assert.equal(await submit.isDisabled(), false);
    await submit.click();
    await until(() => state.sendCalls.length === 1, 'publish sent after auth');
    assert.deepEqual(state.sendCalls[0].targets, [
      { platform: 'xhs', accountId: 'xhs1', option: { is_ai_generated: false, visibility: '公开可见' } },
    ]);
    assert.equal(state.sendCalls[0].url, EXPORT_URL);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('导出成片后前往多选发布：校验、真实 payload、防重复提交、状态合并与安全链接', { skip: !existsSync(chrome) }, async () => {
  const state = initialState({
    config: { configured: true, source: 'file', accounts: allAccounts },
    sendReceipt: {
      flowId: 'flow-abc-123',
      results: [
        { platform: 'youtube', accountId: 'yt1', status: 'success', message: '已发布', url: 'https://youtube.com/watch?v=abc' },
        { platform: 'xhs', accountId: 'xhs1', status: 'success', message: '本机已发布', url: 'https://www.xiaohongshu.com/explore/xyz' },
        { platform: 'douyin', accountId: 'dy1', status: 'action', message: '需在手机确认', url: 'https://example.com/confirm' },
        { platform: 'tiktok', accountId: 'tk1', status: 'submitted', message: '等待平台处理' },
        { platform: 'bilibili', accountId: 'b1', status: 'unknown', message: '暂未确认', url: 'javascript:alert(1)' },
        { platform: 'twitter', accountId: 'tw1', status: 'failed', message: '平台拒绝' },
      ],
    },
    statusReceipt: {
      flowId: 'flow-abc-123',
      results: [
        { platform: 'youtube', accountId: 'yt1', status: 'success', message: '已发布', url: 'https://youtube.com/watch?v=abc' },
        { platform: 'douyin', accountId: 'dy1', status: 'success', message: '手机已确认', url: 'https://www.douyin.com/video/123' },
        { platform: 'tiktok', accountId: 'tk1', status: 'success', message: '已发布', url: 'https://www.tiktok.com/@a/video/1' },
        { platform: 'bilibili', accountId: 'b1', status: 'success', message: '已发布', url: 'https://www.bilibili.com/video/BV1' },
        { platform: 'twitter', accountId: 'tw1', status: 'failed', message: '平台拒绝', url: 'https://x.com/a/status/1' },
      ],
    },
  });
  const { page, reload, errors, close } = await mount();
  let releaseSend = () => {};
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '导出' });
    await dialog.waitFor();
    await page.locator('#renderMovie').click();
    await page.getByText('导出完成', { exact: false }).waitFor();
    const goPublish = page.locator('#goPublish');
    await goPublish.waitFor();
    assert.match(await goPublish.innerText(), /前往多选发布/);

    await goPublish.click();
    await dialog.getByRole('tab', { name: '发布' }).waitFor();
    assert.equal(await dialog.getByRole('tab', { name: '发布' }).getAttribute('aria-selected'), 'true');
    await page.locator('#publishPanel .publishSubmit').waitFor();
    await until(() => state.getCalls.length === 1, 'settings.get once');
    assert.deepEqual(state.getCalls[0], {});
    assert.equal(await dialog.locator('#publishPanel .primary').count(), 1);

    const form = page.locator('#publishPanel .publishCompose');
    const submit = page.locator('#publishPanel .publishSubmit');
    assert.equal(await submit.isDisabled(), false);
    await submit.click();
    await form.getByText('请填写发布正文', { exact: true }).waitFor();
    await form.getByText('请至少勾选一个已授权账号', { exact: true }).waitFor();
    assert.equal(await form.getByLabel(/^正文$/).getAttribute('aria-invalid'), 'true');
    assert.equal(state.sendCalls.length, 0);

    await form.getByLabel(/^标题$/).fill('  多平台标题  ');
    await form.getByLabel(/^正文$/).fill('  多平台正文  ');
    for (const name of ['主频道', '本机小红书', '抖音号', 'TikTok 号', 'B站号', 'X号']) {
      await form.getByRole('checkbox', { name, exact: true }).check();
    }
    const ttSelect = form.getByLabel(/TikTok 可见范围/);
    assert.equal(await ttSelect.inputValue(), '');
    const ytSelect = form.getByLabel('YouTube 可见范围');
    const dySelect = form.getByLabel('抖音可见范围');
    const biliInput = form.getByLabel('B 站分区编号（数字，必填）');
    assert.deepEqual(await ytSelect.locator('option').allInnerTexts(), ['私密（仅自己可见）', '不公开列出（仅链接可见）', '公开（所有人可见）']);
    assert.deepEqual(await ytSelect.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)), ['private', 'unlisted', 'public']);
    assert.deepEqual(await dySelect.locator('option').allInnerTexts(), ['平台默认（不指定）', '全部人可见', '仅自己可见', '好友可见']);
    assert.deepEqual(await dySelect.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)), ['', '0', '1', '2']);
    const ttOptions = ttSelect.locator('option');
    assert.deepEqual(await ttOptions.evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)), ['', 'PUBLIC_TO_EVERYONE', 'SELF_ONLY']);
    assert.deepEqual(await ttOptions.allInnerTexts(), ['请选择可见范围（必选）', '所有人可见', '仅自己可见']);
    assert.match(await biliInput.getAttribute('placeholder') ?? '', /分区编号/);

    const hintText = (await form.locator('.publishOptions .publishHint').allInnerTexts()).join('\n');
    assert.ok(hintText.includes('B 站会以原创投稿'));
    assert.ok(hintText.includes('小红书会同步标注，并在正文末尾自动追加“含 AI 生成内容”'));
    assert.ok(hintText.includes('不勾选：按未声明 AI 内容提交，小红书正文不会追加'));
    const uiText = await form.innerText();
    for (const raw of ['private_status', 'is_ai_generated', 'made_with_ai', 'copyright', 'tid', 'containsSyntheticMedia', 'is_aigc', 'PUBLIC_TO_EVERYONE', 'SELF_ONLY', '（private）', '（unlisted）', '（public）']) {
      assert.ok(!uiText.includes(raw), '界面不应显示原始参数 ' + raw);
    }

    await submit.click();
    await form.getByText(/^请填写有效的 B 站分区编号/).waitFor();
    await form.getByText(/请为这个 TikTok 账号选择可见范围/, { exact: true }).waitFor();
    assert.equal(await biliInput.getAttribute('aria-invalid'), 'true');
    assert.equal(await ttSelect.getAttribute('aria-invalid'), 'true');
    assert.equal(state.sendCalls.length, 0);

    await ytSelect.selectOption('public');
    await form.getByLabel('小红书可见范围').selectOption('仅自己可见');
    await biliInput.fill('138');
    await dySelect.selectOption('2');
    await ttSelect.selectOption('SELF_ONLY');
    await form.getByRole('checkbox', { name: /AI 生成/ }).check();
    const destination = await form.locator('.publishDestination').innerText();
    for (const name of ['主频道', '本机小红书', '抖音号', 'TikTok 号', 'B站号', 'X号']) {
      assert.ok(destination.includes(name), 'destination missing ' + name);
    }

    state.sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
    await submit.click();
    await until(() => state.sendCalls.length === 1, 'publish.send');
    await page.getByRole('button', { name: '正在提交发布…' }).waitFor();
    assert.equal(await submit.isDisabled(), true);
    await page.evaluate(() => {
      const button = document.querySelector('#publishPanel .publishSubmit');
      if (button instanceof HTMLButtonElement) button.click();
    });
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(state.sendCalls.length, 1);

    const call = state.sendCalls[0];
    assert.equal(call.url, EXPORT_URL);
    assert.equal(call.title, '多平台标题');
    assert.equal(call.body, '多平台正文');
    assert.match(call.requestId, UUID_RE);
    assert.deepEqual(call.targets, [
      { platform: 'youtube', accountId: 'yt1', option: { privacyStatus: 'public', containsSyntheticMedia: true } },
      { platform: 'xhs', accountId: 'xhs1', option: { is_ai_generated: true, visibility: '仅自己可见' } },
      { platform: 'douyin', accountId: 'dy1', option: { private_status: 2 } },
      { platform: 'tiktok', accountId: 'tk1', option: { privacy_level: 'SELF_ONLY', is_aigc: true } },
      { platform: 'bilibili', accountId: 'b1', option: { tid: 138, copyright: 1 } },
      { platform: 'twitter', accountId: 'tw1', option: { made_with_ai: true } },
    ]);

    releaseSend();
    await page.locator('#publishPanel .publishResultRow').first().waitFor();
    const row = (platform: string) => page.locator('#publishPanel .publishResultRow[data-platform="' + platform + '"]');
    assert.equal(await row('youtube').getAttribute('data-status'), 'success');
    assert.equal(await row('youtube').locator('.publishBadge').innerText(), '成功');
    const ytLink = row('youtube').locator('a.publishResultLink');
    assert.equal(await ytLink.innerText(), '查看作品');
    assert.equal(await ytLink.getAttribute('href'), 'https://youtube.com/watch?v=abc');
    assert.equal(await ytLink.getAttribute('target'), '_blank');
    assert.match(await ytLink.getAttribute('rel') ?? '', /noopener/);

    assert.equal(await row('xhs').getAttribute('data-status'), 'success');
    assert.match(await row('xhs').innerText(), /本机已发布/);
    assert.equal(await row('xhs').locator('a.publishResultLink').getAttribute('href'), 'https://www.xiaohongshu.com/explore/xyz');

    assert.equal(await row('douyin').getAttribute('data-status'), 'action');
    assert.equal(await row('douyin').locator('.publishBadge').innerText(), '待操作');
    assert.equal(await row('douyin').locator('a.publishResultLink').innerText(), '打开待操作链接（手机确认）');
    assert.equal(await row('douyin').locator('a.publishResultLink').getAttribute('href'), 'https://example.com/confirm');

    assert.equal(await row('tiktok').getAttribute('data-status'), 'submitted');
    assert.equal(await row('tiktok').locator('.publishBadge').innerText(), '已提交');
    assert.equal(await row('bilibili').getAttribute('data-status'), 'unknown');
    assert.equal(await row('bilibili').locator('.publishBadge').innerText(), '状态未知');
    assert.equal(await row('bilibili').locator('a').count(), 0);
    assert.match(await row('bilibili').innerText(), /仅显示 http\(s\) 安全地址/);
    assert.equal(await row('twitter').getAttribute('data-status'), 'failed');
    assert.equal(await row('twitter').locator('.publishBadge').innerText(), '失败');

    await page.getByRole('button', { name: '已提交，请查看下方状态' }).waitFor();
    assert.equal(await submit.isDisabled(), true);

    const refresh = page.getByRole('button', { name: '刷新进度' });
    await refresh.waitFor();
    await until(async () => !(await refresh.isDisabled()), 'refresh enabled');
    await refresh.click();
    await until(() => state.statusCalls.length >= 1, 'publish.status');
    assert.deepEqual(state.statusCalls[0], { flowId: 'flow-abc-123' });
    await page.waitForFunction(() => {
      const item = document.querySelector('#publishPanel .publishResultRow[data-platform="douyin"]');
      return item?.getAttribute('data-status') === 'success';
    });
    assert.equal(await row('douyin').locator('.publishBadge').innerText(), '成功');
    assert.equal(await row('douyin').locator('a.publishResultLink').innerText(), '查看作品');
    assert.equal(await row('tiktok').getAttribute('data-status'), 'success');
    assert.equal(await row('bilibili').getAttribute('data-status'), 'success');
    assert.equal(await row('bilibili').locator('a.publishResultLink').getAttribute('href'), 'https://www.bilibili.com/video/BV1');
    assert.equal(await row('xhs').getAttribute('data-status'), 'success');
    assert.match(await row('xhs').innerText(), /本机已发布/);
    assert.equal(await row('twitter').getAttribute('data-status'), 'failed');
    assert.equal(state.sendCalls.length, 1);
    assert.ok(state.statusCalls.every(item => item.flowId === 'flow-abc-123'));
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    releaseSend();
    await close();
  }
});

test('已配置账号设置保持折叠；小红书未登录时发布页直接显示登录按钮，展开说明保留创作中心备选', { skip: !existsSync(chrome) }, async () => {
  const state = initialState({
    config: {
      configured: true,
      source: 'file',
      accounts: [{ platform: 'youtube', accountId: 'yt1', name: '主频道' }],
    },
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '导出' });
    await dialog.waitFor();
    await page.locator('#renderMovie').click();
    await page.locator('#goPublish').waitFor();
    await page.locator('#goPublish').click();
    await until(() => state.getCalls.length === 1, 'settings.get');
    const panel = page.locator('#publishPanel');
    await panel.locator('.publishSubmit').waitFor();
    const details = panel.locator('.publishSettingsDetails');
    await until(async () => !(await details.evaluate(el => (el as HTMLDetailsElement).open)), 'configured settings collapsed');
    assert.equal(await details.evaluate(el => (el as HTMLDetailsElement).open), false);
    const loginButton = panel.getByRole('button', { name: '小红书登录' });
    assert.equal(await loginButton.isVisible(), true);
    await panel.getByText('未连接', { exact: true }).waitFor();
    assert.equal(state.xhsLoginCalls.length, 0);
    assert.equal(state.xhsStatusCalls.length, 0);
    await details.locator('summary').click();
    const creator = details.getByRole('link', { name: '小红书创作中心' });
    assert.equal(await creator.getAttribute('href'), 'https://creator.xiaohongshu.com/');
    assert.equal(await creator.getAttribute('target'), '_blank');
    assert.match(await creator.getAttribute('rel') ?? '', /noopener/);
    const xhsHint = await details.locator('.publishHint').last().innerText();
    assert.ok(xhsHint.includes('点击上方“小红书登录”'));
    assert.ok(xhsHint.includes('手动发布作为备选'));
    assert.ok(xhsHint.includes('不会自动发送'));
    assert.ok(xhsHint.includes('不会代你登录或宣称登录成功'));
    assert.ok(!xhsHint.includes('应用菜单'));
    assert.ok(!xhsHint.includes('自行启动'));
    assert.equal(state.sendCalls.length, 0);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('提交失败不自动重试；手动重试沿用同一 requestId 防止重复发送', { skip: !existsSync(chrome) }, async () => {
  const state = initialState({
    config: {
      configured: true,
      source: 'file',
      accounts: [{ platform: 'youtube', accountId: 'yt1', name: '主频道' }],
    },
    sendFailures: 1,
    sendReceipt: {
      flowId: 'flow-retry',
      results: [{ platform: 'youtube', accountId: 'yt1', status: 'success', message: '已发布', url: 'https://youtube.com/watch?v=retry' }],
    },
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '导出' });
    await dialog.waitFor();
    await page.locator('#renderMovie').click();
    await page.locator('#goPublish').waitFor();
    await page.locator('#goPublish').click();
    await until(() => state.getCalls.length === 1, 'settings.get');
    const form = page.locator('#publishPanel .publishCompose');
    const submit = page.locator('#publishPanel .publishSubmit');
    await form.getByLabel(/^标题$/).fill('失败重试标题');
    await form.getByLabel(/^正文$/).fill('失败重试正文');
    await form.getByRole('checkbox', { name: '主频道', exact: true }).check();
    await submit.click();
    await form.getByText('上游暂不可用', { exact: true }).waitFor();
    assert.equal(state.sendCalls.length, 1);
    assert.equal(await submit.isDisabled(), false);
    await new Promise(resolve => setTimeout(resolve, 650));
    assert.equal(state.sendCalls.length, 1);
    await submit.click();
    await until(() => state.sendCalls.length === 2, 'manual retry');
    assert.equal(state.sendCalls[1].requestId, state.sendCalls[0].requestId);
    await page.locator('#publishPanel .publishResultRow').first().waitFor();
    assert.equal(await page.locator('#publishPanel .publishResultRow').getAttribute('data-status'), 'success');
    assert.equal(await submit.isDisabled(), true);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('仅选 YouTube 或 X 时正文可留空，含小红书时仍必填，且小红书说明包含本机登录入口', { skip: !existsSync(chrome) }, async () => {
  const state = initialState({
    config: {
      configured: true,
      source: 'file',
      accounts: [
        { platform: 'youtube', accountId: 'yt1', name: '主频道' },
        { platform: 'twitter', accountId: 'tw1', name: 'X号' },
        { platform: 'xhs', accountId: 'xhs1', name: '本机小红书' },
      ],
    },
    sendReceipt: {
      flowId: 'flow-empty-body',
      results: [
        { platform: 'youtube', accountId: 'yt1', status: 'success', message: '已发布' },
        { platform: 'twitter', accountId: 'tw1', status: 'success', message: '已发布' },
      ],
    },
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '导出' });
    await dialog.waitFor();
    await page.locator('#renderMovie').click();
    await page.locator('#goPublish').waitFor();
    await page.locator('#goPublish').click();
    await until(() => state.getCalls.length === 1, 'settings.get');
    const form = page.locator('#publishPanel .publishCompose');
    const title = form.getByLabel(/^标题$/);
    const body = form.getByLabel(/^正文$/);
    const submit = page.locator('#publishPanel .publishSubmit');

    await title.fill('  仅视频平台标题  ');
    await form.getByRole('checkbox', { name: 'X号', exact: true }).check();
    assert.match(await body.getAttribute('placeholder') ?? '', /留空/);

    await form.getByRole('checkbox', { name: '本机小红书', exact: true }).check();
    assert.doesNotMatch(await body.getAttribute('placeholder') ?? '', /留空/);
    await submit.click();
    await form.getByText('请填写发布正文', { exact: true }).waitFor();
    assert.equal(await body.getAttribute('aria-invalid'), 'true');
    assert.equal(state.sendCalls.length, 0);

    await form.getByRole('checkbox', { name: '本机小红书', exact: true }).uncheck();
    await form.getByRole('checkbox', { name: '主频道', exact: true }).check();
    assert.match(await body.getAttribute('placeholder') ?? '', /留空/);
    await submit.click();
    await until(() => state.sendCalls.length === 1, 'publish.send');
    const call = state.sendCalls[0];
    assert.equal(call.url, EXPORT_URL);
    assert.equal(call.title, '仅视频平台标题');
    assert.equal(call.body, '');
    assert.deepEqual(call.targets, [
      { platform: 'youtube', accountId: 'yt1', option: { privacyStatus: 'private', containsSyntheticMedia: false } },
      { platform: 'twitter', accountId: 'tw1', option: { made_with_ai: false } },
    ]);
    await page.locator('#publishPanel .publishResultRow').first().waitFor();
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('小红书未登录时原位扫码：扫码成功后刷新账号列表且可选，保留已填内容和其它勾选', { skip: !existsSync(chrome) }, async () => {
  const state = initialState({
    config: {
      configured: true,
      source: 'file',
      accounts: [{ platform: 'youtube', accountId: 'yt1', name: '主频道' }],
    },
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '导出' });
    await dialog.waitFor();
    await page.locator('#renderMovie').click();
    await page.locator('#goPublish').waitFor();
    await page.locator('#goPublish').click();
    await until(() => state.getCalls.length === 1, 'settings.get');
    const panel = page.locator('#publishPanel');
    const form = panel.locator('.publishCompose');
    const title = form.getByLabel(/^标题$/);
    const body = form.getByLabel(/^正文$/);
    await title.fill('保留标题');
    await body.fill('保留正文');
    await form.getByRole('checkbox', { name: '主频道', exact: true }).check();

    await panel.getByRole('button', { name: '小红书登录' }).click();
    await until(() => state.xhsLoginCalls.length === 1, 'xhs.login');
    assert.deepEqual(state.xhsLoginCalls[0], {});
    const qr = panel.locator('.xhsLoginQr');
    await qr.waitFor();
    assert.equal(await qr.getAttribute('alt'), '小红书登录二维码');
    assert.ok((await qr.getAttribute('src') ?? '').startsWith('data:image/png;base64,'));
    await panel.getByText('请用小红书 App 扫码，并在手机上确认登录。').waitFor();
    assert.equal(await panel.getByRole('button', { name: '刷新二维码' }).isVisible(), true);
    assert.equal(await panel.getByRole('button', { name: '收起' }).isVisible(), true);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(state.xhsStatusCalls.length, 0);

    state.xhsStatusResponse = { status: 'connected', name: '新小红书号' };
    state.config = {
      configured: true,
      source: 'file',
      accounts: [
        ...state.config.accounts,
        { platform: 'xhs', accountId: 'xhs1', name: '新小红书号' },
      ],
    };
    await until(() => state.xhsStatusCalls.length >= 1, 'xhs.status poll', 8000);
    await panel.getByText('已连接：新小红书号', { exact: true }).waitFor({ timeout: 3000 });
    await until(() => state.getCalls.length === 2, 'accounts reloaded');
    assert.equal(await qr.count(), 0);
    assert.equal(await panel.getByRole('button', { name: '刷新状态' }).isVisible(), true);
    const xhsCheckbox = form.getByRole('checkbox', { name: '新小红书号', exact: true });
    await xhsCheckbox.waitFor();
    assert.equal(await xhsCheckbox.isDisabled(), false);
    await xhsCheckbox.check();
    assert.equal(await xhsCheckbox.isChecked(), true);
    assert.equal(await title.inputValue(), '保留标题');
    assert.equal(await form.locator('textarea').inputValue(), '保留正文');
    assert.equal(await form.getByRole('checkbox', { name: '主频道', exact: true }).isChecked(), true);
    const destination = await form.locator('.publishDestination').innerText();
    assert.ok(destination.includes('新小红书号'));
    assert.ok(destination.includes('主频道'));

    state.xhsStatusResponse = { status: 'offline' };
    state.config = {
      configured: true,
      source: 'file',
      accounts: state.config.accounts.filter((account: any) => account.platform !== 'xhs'),
    };
    await panel.getByRole('button', { name: '刷新账号' }).click();
    await until(() => state.getCalls.length === 3, 'offline accounts reload');
    await panel.getByText('未连接', { exact: true }).waitFor();
    assert.equal(await panel.getByRole('button', { name: '小红书登录' }).isVisible(), true);
    assert.equal(await qr.count(), 0);
    assert.equal(await title.inputValue(), '保留标题');
    assert.equal(await form.locator('textarea').inputValue(), '保留正文');
    assert.equal(state.xhsLoginCalls.length, 1);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('小红书扫码支持失败重试、刷新、取消，切换出发布页停止轮询与请求', { skip: !existsSync(chrome) }, async () => {
  const state = initialState({
    config: {
      configured: true,
      source: 'file',
      accounts: [{ platform: 'youtube', accountId: 'yt1', name: '主频道' }],
    },
    xhsLoginFailures: 1,
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '导出' });
    await dialog.waitFor();
    await page.locator('#renderMovie').click();
    await page.locator('#goPublish').waitFor();
    await page.locator('#goPublish').click();
    await until(() => state.getCalls.length === 1, 'settings.get');
    const panel = page.locator('#publishPanel');
    await panel.getByRole('button', { name: '小红书登录' }).click();
    await panel.getByText('本机登录服务暂不可用', { exact: true }).waitFor();
    assert.equal(await panel.locator('.xhsLoginError').getAttribute('role'), 'alert');
    await panel.getByRole('button', { name: '重试' }).click();
    await until(() => state.xhsLoginCalls.length === 2, 'retry login');
    await panel.locator('.xhsLoginQr').waitFor();
    await panel.getByRole('button', { name: '刷新二维码' }).click();
    await until(() => state.xhsLoginCalls.length === 3, 'refresh qr');
    await panel.locator('.xhsLoginQr').waitFor();
    assert.equal(await panel.locator('.xhsLoginQr').count(), 1);
    await panel.getByRole('button', { name: '取消' }).click();
    assert.equal(await panel.locator('.xhsLoginQr').count(), 0);
    assert.equal(await panel.getByRole('button', { name: '小红书登录' }).isVisible(), true);
    await new Promise(resolve => setTimeout(resolve, 4400));
    assert.equal(state.xhsStatusCalls.length, 0);

    await panel.getByRole('button', { name: '小红书登录' }).click();
    await until(() => state.xhsLoginCalls.length === 4, 'login before tab switch');
    await panel.locator('.xhsLoginQr').waitFor();
    await dialog.getByRole('tab', { name: '导出' }).click();
    await until(async () => (await panel.locator('.xhsLoginQr').count()) === 0, 'hidden tab cancels');
    await new Promise(resolve => setTimeout(resolve, 4400));
    assert.equal(state.xhsStatusCalls.length, 0);
    await dialog.getByRole('tab', { name: '发布' }).click();
    assert.equal(await panel.getByRole('button', { name: '小红书登录' }).isVisible(), true);
    assert.equal(await panel.locator('.xhsLoginQr').count(), 0);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});



test('发布页以最新账号查询为准：换账号更新名字，“刷新状态”只查状态不取码，离线恢复登录', { skip: !existsSync(chrome) }, async () => {
  const state = initialState({
    config: {
      configured: true,
      source: 'file',
      accounts: [
        { platform: 'youtube', accountId: 'yt1', name: '主频道' },
        { platform: 'xhs', accountId: 'xhs1', name: '旧小红书号' },
      ],
    },
    xhsStatusResponse: { status: 'offline' },
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const dialog = page.getByRole('dialog', { name: '导出' });
    await dialog.waitFor();
    await page.locator('#renderMovie').click();
    await page.locator('#goPublish').waitFor();
    await page.locator('#goPublish').click();
    await until(() => state.getCalls.length === 1, 'settings.get');
    const panel = page.locator('#publishPanel');
    const form = panel.locator('.publishCompose');
    const body = form.getByLabel(/^正文$/);
    await body.fill('换账号也保留');
    await panel.getByText('已连接：旧小红书号', { exact: true }).waitFor();

    state.config = {
      configured: true,
      source: 'file',
      accounts: [
        { platform: 'youtube', accountId: 'yt1', name: '主频道' },
        { platform: 'xhs', accountId: 'xhs1', name: '新小红书号' },
      ],
    };
    await panel.getByRole('button', { name: '刷新账号' }).click();
    await until(() => state.getCalls.length === 2, 'accounts reload');
    await panel.getByText('已连接：新小红书号', { exact: true }).waitFor();
    assert.equal(await panel.getByText('已连接：旧小红书号', { exact: true }).count(), 0);

    state.xhsStatusResponse = { status: 'connected', name: '新小红书号' };
    await panel.getByRole('button', { name: '刷新状态' }).click();
    await until(() => state.xhsStatusCalls.length === 1, 'manual status refresh');
    await panel.getByText('已连接：新小红书号', { exact: true }).waitFor();
    assert.equal(state.xhsLoginCalls.length, 0);
    assert.equal(await panel.locator('.xhsLoginQr').count(), 0);

    state.xhsStatusResponse = { status: 'offline' };
    await panel.getByRole('button', { name: '刷新状态' }).click();
    await until(() => state.xhsStatusCalls.length === 2, 'manual status refresh offline');
    await panel.getByText('未连接', { exact: true }).waitFor();
    assert.equal(await panel.getByRole('button', { name: '小红书登录' }).isVisible(), true);
    assert.equal(await panel.locator('.xhsLoginQr').count(), 0);
    assert.equal(state.xhsLoginCalls.length, 0);
    assert.equal(await form.locator('textarea').inputValue(), '换账号也保留');
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});
