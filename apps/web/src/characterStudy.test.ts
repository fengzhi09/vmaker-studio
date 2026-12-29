import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { OutfitSchema } from '@vmaker/shared';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

test('H3 动作参考仅在确认后发送文字意图和人物编号，复看不付费，不沿用其他动作的图片', {
  skip: !existsSync(chrome),
}, async () => {
  const projectId = crypto.randomUUID();
  const src = 'a'.repeat(64);
  const sheet = 'b'.repeat(64);
  const outfit = OutfitSchema.parse({
    id: crypto.randomUUID(), name: '墨绿', color: '#124532', trim: '#abcdef', style: 'robe',
    texture: 'c'.repeat(64), reference: 'd'.repeat(64), sheet: 'e'.repeat(64), rows: 3,
    description: '保持原图的下蹲姿势',
  });
  const entry = fileURLToPath(new URL('./study-fixture.tsx', import.meta.url));
  const result = await build({
    configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'StudyFixture', formats: ['iife'] } },
    plugins: [{
      name: 'study-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import './studio.css';
        import './AssetLibrary.css';
        import { CharacterStudio } from './CharacterStudio';
        window.drawCharacterPart = async () => {};
        createRoot(document.querySelector('#root')).render(<CharacterStudio name="月白"
          src="${src}" projectId="${projectId}" style="robe" close={() => {}}
          initial={{ outfit: ${JSON.stringify(outfit)} }} />);
      ` : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    const requests: unknown[] = [];
    await page.routeWebSocket('**/ws', socket => socket.onMessage(message => {
      const { id, method, params } = JSON.parse(String(message));
      if (method === 'parts.list.all') {
        socket.send(JSON.stringify({ id, ok: true, result: { revision: 1, outfits: [], plans: [] } }));
        return;
      }
      requests.push({ method, params });
      socket.send(JSON.stringify(params.actions?.[0] === 'ride'
        ? { id, ok: false, error: { message: '请先把人物保存到素材库' } }
        : { id, ok: true, result: { sheet } }));
    }));
    await page.route('http://localhost/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
    let offline = false;
    await page.route('**/media/**', route => route.fulfill(offline ? { status: 503 } : {
      contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"/>',
    }));
    const action = page.locator('select[name=action]');
    const generate = page.getByRole('button', { name: /H3 动作参考.*计费/ });
    const confirm = page.getByRole('button', { name: '确认付费生成' });
    const reopen = page.getByRole('button', { name: '查看上次参考' });
    const openPlan = async () => {
      await page.goto('http://localhost/');
      for (const chunk of bundle.output) {
        if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
        else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
      }
      await action.waitFor();
      assert.equal(await generate.count(), 1);
      assert.ok(await generate.isDisabled());
      await action.selectOption('raise');
      await page.getByRole('button', { name: '动作过程' }).click();
      await page.getByRole('button', { name: '添加阶段' }).click();
      await page.locator('select[name=stage]').last().selectOption('run');
    };
    await openPlan();
    assert.ok(await generate.evaluate(el => {
      const { left, top, width, height } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    }));
    await generate.click();
    const dialog = page.getByRole('dialog', { name: /生成 H3 动作参考/ });
    assert.match(await dialog.innerText(), /抬手.*跑步/);
    assert.match(await dialog.innerText(), /墨绿.*#124532/);
    assert.match(await dialog.innerText(), /正脸.*空白.*模型.*旧动作图.*骨架/);
    assert.match(await dialog.innerText(), /漏画角度或重复姿态.*精确角度请用本机总图/);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '取消');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(requests, []);
    await generate.click();
    await confirm.click();
    const download = page.getByRole('link', { name: '下载原图' });
    assert.equal(await download.getAttribute('href'), '/media/' + sheet + '.jpg');
    assert.deepEqual(requests, [{ method: 'character.study.one', params: {
      projectId, src, style: 'robe', rows: 3, actions: ['raise', 'run'], fabric: '墨绿，主色 #124532',
    } }]);
    await page.keyboard.press('Escape');
    await reopen.click();
    await download.waitFor();
    await page.keyboard.press('Escape');
    await page.locator('select[name=rows]').selectOption('4');
    assert.equal(await reopen.count(), 0);
    await page.locator('select[name=rows]').selectOption('3');
    await reopen.waitFor();
    await openPlan();
    assert.equal(await reopen.count(), 1);
    offline = true;
    await reopen.click();
    await page.getByText('重新加载图片').waitFor();
    offline = false;
    await page.getByText('重新加载图片').click();
    await page.locator('.sheetView img').waitFor();
    await page.keyboard.press('Escape');
    assert.equal(requests.length, 1);
    await action.selectOption('ride');
    assert.equal(await reopen.count(), 0);
    await page.setViewportSize({ width: 360, height: 800 });
    await generate.click();
    assert.match(await dialog.innerText(), /骑自行车/);
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await confirm.click();
    await page.getByText('请先把人物保存到素材库').waitFor();
    assert.deepEqual(requests[1], { method: 'character.study.one', params: {
      projectId, src, style: 'robe', rows: 3, actions: ['ride'], fabric: '墨绿，主色 #124532',
    } });
    assert.equal(await reopen.count(), 0);
    assert.equal(requests.length, 2);
    await page.evaluate(() => {
      Object.defineProperty(window, 'localStorage', { get() { throw new Error('禁用浏览器存储'); } });
    });
    await action.selectOption('run');
    await page.getByRole('button', { name: '服装贴图' }).click();
    await page.locator('select[name=outfit]').selectOption('');
    await generate.click();
    await confirm.click();
    await download.waitFor();
    await page.keyboard.press('Escape');
    await reopen.click();
    await download.waitFor();
    assert.deepEqual(requests.slice(2), [{ method: 'character.study.one', params: {
      projectId, src, style: 'robe', rows: 3, actions: ['run'],
    } }]);
  } finally {
    await browser.close();
  }
});
