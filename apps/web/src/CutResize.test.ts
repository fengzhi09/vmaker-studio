import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

test('剪辑台三边拖动、记忆、键盘边界、专注模式和窄屏回退', { skip: !existsSync(chrome) }, async () => {
  const entry = fileURLToPath(new URL('./cut-resize-fixture.tsx', import.meta.url));
  const result = await build({
    configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'ResizeFixture', formats: ['iife'] } },
    plugins: [{
      name: 'resize-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { CutResize } from './CutResize';
        createRoot(document.querySelector('#root')).render(<main>
          <section id="cutView" className="view">
            <aside className="shots"/><section className="viewer"/><aside className="inspector"/>
            <section className="timeline expanded" style={{'--lanes':2}}/>
            <CutResize/>
          </section>
        </main>);
      ` : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const { output } = bundle;
  const css = await Promise.all(['studio', 'v5', 'Timeline', 'CutResize'].map(name =>
    readFile(new URL('./' + name + '.css', import.meta.url), 'utf8')));
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1623, height: 925 } });
    await page.route('**/*', route => route.fulfill({
      contentType: 'text/html', body: '<style>' + css.join('\n') + '</style><div id="root"></div>',
    }));
    const handle = (key: string) => page.locator('[data-resize=' + key + ']');
    const sizes = () => page.evaluate(() => [
      document.querySelector<HTMLElement>('.shots')!.offsetWidth,
      document.querySelector<HTMLElement>('.inspector')!.offsetWidth,
      document.querySelector<HTMLElement>('.timeline')!.offsetHeight,
    ]);
    async function open() {
      await page.goto('http://localhost/');
      for (const chunk of output) if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      await handle('rail').waitFor();
    }
    await open();
    const before = await sizes();
    for (const [key, dx, dy] of [['rail', 68, 0], ['side', -54, 0], ['timeline', 0, -45]] as const) {
      const rect = await handle(key).boundingBox();
      assert.ok(rect);
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y + dy, { steps: 3 });
      await page.mouse.up();
    }
    const custom = [before[0] + 68, before[1] + 54, before[2] + 45];
    assert.deepEqual(await sizes(), custom);
    await open();
    assert.deepEqual(await sizes(), custom);
    await handle('side').press('ArrowLeft');
    assert.equal((await sizes())[1], custom[1] + 12);
    await handle('timeline').press('End');
    assert.ok(await page.locator('.viewer').evaluate(el => el.clientHeight >= 335));
    const focus = () => page.locator('#cutView').evaluate(el => el.classList.toggle('focusMode'));
    await focus();
    await handle('side').waitFor({ state: 'hidden' });
    await focus();
    await handle('side').waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await handle('rail').waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1623, height: 925 });
    for (const key of ['rail', 'side', 'timeline']) await handle(key).dblclick();
    assert.deepEqual(await sizes(), before);
  } finally {
    await browser.close();
  }
});
