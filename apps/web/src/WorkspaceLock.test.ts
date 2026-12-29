import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

const fixture = `
  import React, { useEffect, useRef, useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import { WorkspaceLock, type WorkspaceLockHandle } from './WorkspaceLock';

  function Fixture() {
    const lockRef = useRef<WorkspaceLockHandle>(null);
    const dialogRef = useRef<HTMLDialogElement>(null);
    const [configured, setConfigured] = useState(false);
    const [count, setCount] = useState(0);
    const [draft, setDraft] = useState('');
    const [keyboardHits, setKeyboardHits] = useState(0);
    const [notice, setNotice] = useState('');
    useEffect(() => {
      const onKey = (ev: KeyboardEvent) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
          ev.preventDefault();
          setKeyboardHits(v => v + 1);
        }
        if (ev.key === 'Escape') setKeyboardHits(v => v + 1);
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, []);
    return (
      <div id="fixture">
        <header className="topbar">
          <div className="tools">
            <button type="button" className="icon topbarSettings" id="musicSettings" title="模型设置" aria-label="模型设置" aria-haspopup="dialog" onClick={() => setNotice('settings')}>
              <span className="topbarToolLabel">设置</span>
            </button>
            <button type="button" className={'icon workspaceLockButton' + (configured ? ' configured' : '')} id="workspaceLockButton"
              title={configured ? '锁屏：点击立即锁定工作台' : '锁屏：首次使用需设置 PIN'}
              aria-label="锁屏" aria-haspopup="dialog" data-configured={configured ? 'true' : 'false'}
              onClick={() => lockRef.current?.open()}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="10" rx="2.2" /><path d="M8.2 10.5V7.8a3.8 3.8 0 0 1 7.6 0v2.7" /></svg>
            </button>
          </div>
        </header>
        <main>
          <button id="inc" onClick={() => setCount(c => c + 1)}>inc</button>
          <output id="count">{count}</output>
          <input id="draft" value={draft} onChange={e => setDraft(e.target.value)} />
          <output id="keyboardHits">{keyboardHits}</output>
          <button id="openNative" onClick={() => { const d = dialogRef.current; if (d && !d.open) d.showModal(); }}>open native</button>
          <output id="notice">{notice}</output>
          <dialog id="underlyingDialog" ref={dialogRef}><h1>底层弹窗</h1><button id="nativeAction">底层操作</button></dialog>
        </main>
        <WorkspaceLock ref={lockRef} onNotice={setNotice} onConfiguredChange={setConfigured} />
      </div>
    );
  }
  createRoot(document.querySelector('#root')!).render(<Fixture />);
`;

async function mount(width = 1280, height = 800) {
  const entry = fileURLToPath(new URL('./__fixture_workspace_lock.tsx', import.meta.url));
  const result = await build({
    configFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'LockFixture', formats: ['iife'] } },
    plugins: [{
      name: 'lock-fixture',
      resolveId: id => (id === entry ? id : null),
      load: id => (id === entry ? fixture : null),
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser: Browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><html><body><div id="root"></div></body></html>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const loadPage = async (target: Page) => {
    await target.goto(url);
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await target.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await target.addStyleTag({ content: String(chunk.source) });
    }
    await target.waitForSelector('#workspaceLockButton');
  };
  return {
    page,
    context,
    loadPage,
    reload: () => loadPage(page),
    close: async () => {
      server.close();
      await browser.close();
    },
  };
}

async function submitValues(page: Page, values: Record<string, string>) {
  for (const [id, value] of Object.entries(values)) {
    await page.locator('#' + id).fill(value);
  }
  await page.locator('dialog.workspaceLockDialog button[type="submit"]').click();
}

test('首次设置 PIN 锁定、隐私遮挡、刷新保持、更新与关闭 PIN', { skip: !existsSync(chrome) }, async () => {
  const { page, reload, close } = await mount();
  try {
    await reload();
    await page.fill('#draft', '未保存草稿');
    await page.click('#inc');
    assert.equal(await page.locator('#count').innerText(), '1');
    assert.equal(await page.locator('#musicSettings').getAttribute('aria-label'), '模型设置');
    assert.ok((await page.locator('#musicSettings').innerText()).includes('设置'));
    assert.equal(await page.locator('#workspaceLockButton').getAttribute('data-configured'), 'false');

    await page.click('#workspaceLockButton');
    const dialog = page.locator('dialog.workspaceLockDialog');
    await dialog.waitFor();
    assert.equal(await page.locator('#workspaceLockTitle').innerText(), '设置锁屏 PIN');
    const text = await dialog.innerText();
    assert.ok(text.includes('仅遮挡当前浏览器中的 vmaker 工作台，不会锁定系统、其他浏览器或应用。'));
    assert.ok(text.includes('加盐 PBKDF2'));

    // 首次设置校验：空、过短、两次不一致
    await page.locator('dialog.workspaceLockDialog button[type="submit"]').click();
    await page.locator('.workspaceLockError').waitFor();
    assert.match(await page.locator('.workspaceLockError').innerText(), /请输入 PIN/);
    await submitValues(page, { workspaceLockPin: '123', workspaceLockPinConfirm: '123' });
    await page.waitForFunction(() => document.querySelector('.workspaceLockError')?.textContent?.includes('至少需要 4 位'));
    await submitValues(page, { workspaceLockPin: '1234', workspaceLockPinConfirm: '1235' });
    await page.waitForFunction(() => document.querySelector('.workspaceLockError')?.textContent?.includes('不一致'));

    await submitValues(page, { workspaceLockPin: '2580', workspaceLockPinConfirm: '2580' });
    await page.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '工作台已锁定');
    assert.equal(await page.locator('#workspaceLockButton').getAttribute('data-configured'), 'true');

    const stored = await page.evaluate(() => ({
      config: localStorage.getItem('vmaker.workspaceLock.config.v1'),
      state: localStorage.getItem('vmaker.workspaceLock.state.v1'),
    }));
    assert.ok(stored.config);
    assert.ok(stored.state && stored.state.includes('"locked":true'));
    const config = JSON.parse(stored.config);
    assert.equal(config.version, 1);
    assert.equal(Object.values(config).includes('2580'), false);
    assert.equal(Buffer.from(config.salt, 'base64').length, 16);
    assert.equal(Buffer.from(config.hash, 'base64').length, 32);
    assert.equal(config.iterations, 120_000);

    // 锁定不卸载底层工作区，未保存内容保留
    assert.equal(await page.locator('#draft').inputValue(), '未保存草稿');
    assert.equal(await page.locator('#count').innerText(), '1');

    // 焦点、快捷键与 ESC 锁住
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'workspaceLockUnlockPin');
    await page.keyboard.press('Control+s');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#keyboardHits').innerText(), '0');
    assert.equal(await page.locator('dialog.workspaceLockDialog').evaluate((el: HTMLDialogElement) => el.open), true);
    await page.evaluate(() => (document.querySelector('#draft') as HTMLInputElement).focus());
    assert.equal(await page.evaluate(() => document.querySelector('dialog.workspaceLockDialog')!.contains(document.activeElement)), true);

    // 锁定后底层再打开原生弹窗，锁屏仍保持在最上层并可输入
    await page.evaluate(() => (document.querySelector('#openNative') as HTMLButtonElement).click());
    await page.waitForFunction(() => (document.querySelector('#underlyingDialog') as HTMLDialogElement).open);
    await page.waitForFunction(() => document.querySelector('dialog.workspaceLockDialog')!.contains(document.activeElement));
    assert.equal(await page.locator('#keyboardHits').innerText(), '0');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#keyboardHits').innerText(), '0');
    assert.equal(await page.locator('dialog.workspaceLockDialog').evaluate((el: HTMLDialogElement) => el.open), true);
    await page.locator('#workspaceLockUnlockPin').fill('2580');
    assert.equal(await page.locator('#workspaceLockUnlockPin').inputValue(), '2580');
    await page.evaluate(() => (document.querySelector('#underlyingDialog') as HTMLDialogElement).close());

    // 刷新后仍保持锁定
    await reload();
    await page.locator('dialog.workspaceLockDialog').waitFor();
    await page.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '工作台已锁定');
    assert.equal(await page.locator('#workspaceLockUnlockPin').count(), 1);

    // 错误 PIN 明确反馈并清空
    await submitValues(page, { workspaceLockUnlockPin: '1111' });
    await page.waitForFunction(() => document.querySelector('.workspaceLockError')?.textContent?.includes('PIN 错误'));
    assert.equal(await page.locator('#workspaceLockUnlockPin').inputValue(), '');

    await submitValues(page, { workspaceLockUnlockPin: '2580' });
    await page.locator('dialog.workspaceLockDialog').waitFor({ state: 'detached' });
    await page.click('#inc');
    assert.equal(await page.locator('#count').innerText(), '1');

    // 已配置后点击锁按钮一步锁定
    await page.click('#workspaceLockButton');
    await page.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '工作台已锁定');
    assert.equal(await page.locator('#workspaceLockPin').count(), 0);

    // 锁定界面入口：校验当前 PIN 后更改 PIN
    await page.locator('.workspaceLockLink').click();
    await page.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '更改或关闭锁屏 PIN');
    await submitValues(page, { workspaceLockCurrentPin: '0000', workspaceLockNewPin: '1357', workspaceLockNewPinConfirm: '1357' });
    await page.waitForFunction(() => document.querySelector('.workspaceLockError')?.textContent?.includes('当前 PIN 错误'));
    await submitValues(page, { workspaceLockCurrentPin: '2580', workspaceLockNewPin: '1357', workspaceLockNewPinConfirm: '1358' });
    await page.waitForFunction(() => document.querySelector('.workspaceLockError')?.textContent?.includes('不一致'));
    await submitValues(page, { workspaceLockCurrentPin: '2580', workspaceLockNewPin: '1357', workspaceLockNewPinConfirm: '1357' });
    await page.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '工作台已锁定');
    assert.ok((await page.locator('.workspaceLockInfo').innerText()).includes('PIN 已更新'));
    await submitValues(page, { workspaceLockUnlockPin: '2580' });
    await page.waitForFunction(() => document.querySelector('.workspaceLockError')?.textContent?.includes('PIN 错误'));
    await submitValues(page, { workspaceLockUnlockPin: '1357' });
    await page.locator('dialog.workspaceLockDialog').waitFor({ state: 'detached' });

    // 关闭 PIN
    await page.click('#workspaceLockButton');
    await page.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '工作台已锁定');
    await page.locator('.workspaceLockLink').click();
    await page.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '更改或关闭锁屏 PIN');
    await page.locator('#workspaceLockCurrentPin').fill('1357');
    await page.locator('.workspaceLockDisable').click();
    await page.locator('dialog.workspaceLockDialog').waitFor({ state: 'detached' });
    assert.ok((await page.locator('#notice').innerText()).includes('已关闭工作台锁屏'));
    assert.equal(await page.evaluate(() => localStorage.getItem('vmaker.workspaceLock.config.v1')), null);
    assert.equal(await page.locator('#workspaceLockButton').getAttribute('data-configured'), 'false');

    await page.click('#workspaceLockButton');
    await page.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '设置锁屏 PIN');
    await page.locator('dialog.workspaceLockDialog button.minor').click();
    await page.locator('dialog.workspaceLockDialog').waitFor({ state: 'detached' });
    await page.click('#inc');
    assert.equal(await page.locator('#count').innerText(), '2');
  } finally {
    await close();
  }
});

test('同源标签页同步锁定与解锁', { skip: !existsSync(chrome) }, async () => {
  const { page, context, loadPage, reload, close } = await mount();
  const second = await context.newPage();
  try {
    await reload();
    await loadPage(second);

    await page.click('#workspaceLockButton');
    await submitValues(page, { workspaceLockPin: '2468', workspaceLockPinConfirm: '2468' });
    await page.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '工作台已锁定');

    await second.locator('dialog.workspaceLockDialog').waitFor();
    await second.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '工作台已锁定');

    await submitValues(page, { workspaceLockUnlockPin: '2468' });
    await page.locator('dialog.workspaceLockDialog').waitFor({ state: 'detached' });
    await second.locator('dialog.workspaceLockDialog').waitFor({ state: 'detached' });

    await page.click('#workspaceLockButton');
    await page.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '工作台已锁定');
    await second.locator('dialog.workspaceLockDialog').waitFor();
    await submitValues(second, { workspaceLockUnlockPin: '2468' });
    await second.locator('dialog.workspaceLockDialog').waitFor({ state: 'detached' });
    await page.locator('dialog.workspaceLockDialog').waitFor({ state: 'detached' });
  } finally {
    await second.close();
    await close();
  }
});

test('存储异常、损坏配置与窄屏布局', { skip: !existsSync(chrome) }, async () => {
  {
    const { page, reload, close } = await mount(360, 640);
    try {
      await page.addInitScript(() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key: string, value: string) {
          if (String(key).includes('workspaceLock')) throw new DOMException('quota', 'QuotaExceededError');
          return original.call(this, key, value);
        };
      });
      await reload();
      await page.click('#workspaceLockButton');
      await page.locator('dialog.workspaceLockDialog').waitFor();
      const box = await page.locator('dialog.workspaceLockDialog').boundingBox();
      assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 360 && box.y + box.height <= 640, JSON.stringify(box));
      assert.equal(await page.locator('dialog.workspaceLockDialog').evaluate((el: HTMLDialogElement) => el.scrollWidth <= el.clientWidth + 1), true);
      await submitValues(page, { workspaceLockPin: '1234', workspaceLockPinConfirm: '1234' });
      await page.waitForFunction(() => document.querySelector('.workspaceLockError')?.textContent?.includes('无法写入浏览器本地存储'));
      assert.equal(await page.locator('#workspaceLockTitle').innerText(), '设置锁屏 PIN');
      assert.equal(await page.evaluate(() => localStorage.getItem('vmaker.workspaceLock.config.v1')), null);
      await page.locator('dialog.workspaceLockDialog button.minor').click();
      await page.locator('dialog.workspaceLockDialog').waitFor({ state: 'detached' });
      await page.click('#inc');
      assert.equal(await page.locator('#count').innerText(), '1');
    } finally {
      await close();
    }
  }
  {
    const { page, reload, close } = await mount();
    try {
      await page.addInitScript(() => {
        localStorage.setItem('vmaker.workspaceLock.config.v1', '{broken');
        localStorage.setItem('vmaker.workspaceLock.state.v1', JSON.stringify({ locked: true, updatedAt: 1 }));
      });
      await reload();
      await page.locator('dialog.workspaceLockDialog').waitFor({ state: 'detached' });
      await page.click('#workspaceLockButton');
      await page.waitForFunction(() => document.querySelector('#workspaceLockTitle')?.textContent === '设置锁屏 PIN');
      assert.ok((await page.locator('.workspaceLockWarning').innerText()).includes('本地锁屏配置已损坏'));
    } finally {
      await close();
    }
  }
});
