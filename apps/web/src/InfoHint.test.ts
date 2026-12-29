import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { InfoHint } from './InfoHint';

  function Host() {
    React.useEffect(() => {
      const dialog = document.getElementById('hostDialog') as HTMLDialogElement | null;
      if (dialog && !dialog.open) dialog.showModal();
      const style = document.createElement('style');
      style.textContent = '#hostDialog{position:fixed;inset:0;width:100vw;max-width:none;height:100dvh;max-height:none;margin:0;padding:0;border:0;overflow:hidden;background:#111317;color:#edf0f3}#hostDialog .clip{position:absolute;inset:0;overflow:hidden}.topTrigger{position:absolute;top:10px;left:12px}.bottomTrigger{position:absolute;bottom:10px;right:12px}';
      document.head.appendChild(style);
    }, []);
    return (
      <dialog id="hostDialog">
        <div className="clip">
          <div className="topTrigger">
            <InfoHint label="顶部说明" id="hint-top">顶部说明内容，供键盘与点击验证。</InfoHint>
          </div>
          <div className="bottomTrigger">
            <InfoHint label="底部说明" id="hint-bottom">底部说明内容，应向上展开且不被裁剪。</InfoHint>
          </div>
        </div>
      </dialog>
    );
  }
  createRoot(document.querySelector('#root')!).render(<Host />);
`;

async function buildFixture() {
  const entry = fileURLToPath(new URL('./__info_hint_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'InfoHintFixture', formats: ['iife'] } },
    plugins: [{
      name: 'info-hint-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? fixture : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  return bundle.output;
}

test('InfoHint 原生 popover 交互、定位、键盘与父 dialog 保护', async (t) => {
  const chunks = await buildFixture();
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;

  async function openPage(viewport: { width: number; height: number }) {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(6000);
    const errors: string[] = [];
    page.on('pageerror', err => errors.push(String(err)));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    await page.goto('http://127.0.0.1:' + port);
    for (const chunk of chunks) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    await page.locator('#hostDialog[open]').waitFor();
    return { page, errors };
  }

  async function panelGeometry(page: import('playwright-core').Page, id: string) {
    return page.evaluate((contentId) => {
      const content = document.getElementById(contentId);
      const panel = content?.closest('.infoHintPanel') as HTMLElement | null;
      if (!panel) return null;
      const rect = panel.getBoundingClientRect();
      return {
        visible: panel.matches(':popover-open') || !panel.hidden,
        top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom,
        width: rect.width, height: rect.height,
        vw: window.innerWidth, vh: window.innerHeight,
        position: getComputedStyle(panel).position,
        display: getComputedStyle(panel).display,
      };
    }, id);
  }

  try {
    await t.test('390 宽手机：点击打开、二次点击与外部点击关闭、内容不被裁剪', async () => {
      const { page, errors } = await openPage({ width: 390, height: 844 });
      try {
        const topButton = page.getByRole('button', { name: '顶部说明' });
        const bottomButton = page.getByRole('button', { name: '底部说明' });
        assert.equal(await topButton.getAttribute('type'), 'button');
        const attrs = await topButton.evaluate((el) => ({
          commandfor: el.getAttribute('commandfor'),
          command: el.getAttribute('command'),
          popovertarget: el.getAttribute('popovertarget'),
          controls: el.getAttribute('aria-controls'),
          expanded: el.getAttribute('aria-expanded'),
        }));
        assert.ok(attrs.controls && attrs.commandfor === attrs.controls, '触发器关联 panel id');
        assert.equal(attrs.popovertarget, null, 'commandfor 与 popovertarget 不同时出现');
        assert.equal(attrs.command, 'toggle-popover');
        assert.equal(attrs.expanded, 'false');
        assert.equal(await page.locator('#hint-top').isVisible(), false);

        await topButton.click();
        await page.locator('#hint-top').waitFor();
        await page.waitForFunction(() => document.querySelector('button[aria-label="顶部说明"]')?.getAttribute('aria-expanded') === 'true', null, { timeout: 6000 });
        assert.equal(await topButton.getAttribute('aria-expanded'), 'true');
        assert.match(await page.locator('#hint-top').innerText(), /顶部说明内容/);
        const top = await panelGeometry(page, 'hint-top');
        assert.ok(top && top.display !== 'none' && top.height > 0, '浮层真实可见');
        assert.ok(top.left >= 8 && top.right <= 390 - 8, '横向不出屏: ' + JSON.stringify(top));
        assert.ok(top.top >= 8 && top.bottom <= 844 - 8, '纵向不出屏: ' + JSON.stringify(top));
        assert.equal(top.position, 'fixed');

        await topButton.click();
        await page.locator('#hint-top').waitFor({ state: 'hidden' });
        await page.waitForFunction(() => document.querySelector('button[aria-label="顶部说明"]')?.getAttribute('aria-expanded') === 'false', null, { timeout: 6000 });
        assert.equal(await topButton.getAttribute('aria-expanded'), 'false');

        await bottomButton.click();
        await page.locator('#hint-bottom').waitFor();
        const bottom = await panelGeometry(page, 'hint-bottom');
        assert.ok(bottom && bottom.height > 0, '底部浮层可见');
        assert.ok(bottom.top >= 8 && bottom.bottom <= 844 - 8, '底部触发器上翻不出屏: ' + JSON.stringify(bottom));
        assert.ok(bottom.bottom < 834, '浮层位于底部触发器上方而不是被视口裁切');
        assert.ok(bottom.left >= 8 && bottom.right <= 382, '窄屏横向不出屏: ' + JSON.stringify(bottom));

        await page.mouse.click(385, 400);
        await page.locator('#hint-bottom').waitFor({ state: 'hidden' });
        assert.equal(await page.locator('#hostDialog').evaluate((d) => (d as HTMLDialogElement).open), true, '外部点击只关闭浮层，不关闭父弹窗');
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('桌面：键盘打开、Esc 只关闭浮层并保留父 dialog', async () => {
      const { page, errors } = await openPage({ width: 1280, height: 720 });
      try {
        const topButton = page.getByRole('button', { name: '顶部说明' });
        await topButton.focus();
        await page.keyboard.press('Enter');
        await page.locator('#hint-top').waitFor();
        await page.waitForFunction(() => document.querySelector('button[aria-label="顶部说明"]')?.getAttribute('aria-expanded') === 'true', null, { timeout: 6000 });
        assert.equal(await topButton.getAttribute('aria-expanded'), 'true');
        await page.keyboard.press('Escape');
        await page.locator('#hint-top').waitFor({ state: 'hidden' });
        await page.waitForFunction(() => document.querySelector('button[aria-label="顶部说明"]')?.getAttribute('aria-expanded') === 'false', null, { timeout: 6000 });
        assert.equal(await topButton.getAttribute('aria-expanded'), 'false');
        assert.equal(await page.locator('#hostDialog').evaluate((d) => (d as HTMLDialogElement).open), true, 'Esc 不得关闭父 dialog');

        await topButton.focus();
        await page.keyboard.press('Space');
        await page.locator('#hint-top').waitFor();
        await page.waitForFunction(() => document.querySelector('button[aria-label="顶部说明"]')?.getAttribute('aria-expanded') === 'true', null, { timeout: 6000 });
        assert.equal(await topButton.getAttribute('aria-expanded'), 'true');
        await page.keyboard.press('Escape');
        await page.locator('#hint-top').waitFor({ state: 'hidden' });
        assert.equal(await page.locator('#hostDialog').evaluate((d) => (d as HTMLDialogElement).open), true, '再次 Esc 仍保留父 dialog');
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
  } finally {
    await browser.close();
    server.close();
  }
});
