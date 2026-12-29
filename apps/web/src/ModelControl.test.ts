import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

test('对象页签只列当前帧可见像素，框选、层级返回、切帧与切镜保持一致', { skip: !existsSync(chrome) }, async () => {
  const entry = fileURLToPath(new URL('./object-fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'ObjectFixture', formats: ['iife'] } },
    plugins: [{
      name: 'object-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { makeDemo } from '@vmaker/shared';
        import { Cut } from './Cut';
        import { useEditor } from './editor';
        import { newModelClip } from './modelClips';
        const project = makeDemo();
        const [first] = project.shots;
        first.frames = 2;
        first.placed.animation = { id: 'a'.repeat(64), frames: 2, model: 'local', prompt: '片段' };
        const model = newModelClip(first, { name: '遮挡物', spec: { parts: [] } });
        first.models3d = [{ ...model, end: 1 }];
        window.drawFrame = async (canvas, shot, local) => {
          window.clearModels(canvas);
          if (shot !== first || local !== 0) return;
          const image = document.createElement('canvas');
          image.width = 320;
          image.height = 720;
          image.getContext('2d').fillRect(0, 0, image.width, image.height);
          await new Promise(resolve => requestAnimationFrame(resolve));
          window.paintModels(canvas.getContext('2d'), [{id: model.id, image, x: 960, y: 0}]);
        };
        function Fixture() {
          const [frame, setFrame] = React.useState(0);
          const e = { ...useEditor(), project, frame, setFrame };
          return <main><Cut e={e} inspectorDraft={React.useRef()}/></main>;
        }
        createRoot(document.querySelector('#root')).render(<Fixture/>);
      ` : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    const errors: Error[] = [];
    page.on('pageerror', error => errors.push(error));
    const css = await Promise.all(['studio', 'v5', 'Motion', 'Models'].map(name =>
      readFile(new URL('./' + name + '.css', import.meta.url), 'utf8')));
    await page.route('http://localhost/', route => route.fulfill({
      contentType: 'text/html', body: '<style>' + css.join('\n') + '</style><div id="root"></div>',
    }));
    await page.goto('http://localhost/');
    const atlas = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 64; canvas.height = 18;
      const g = canvas.getContext('2d')!;
      for (const [id, x, w] of [[1, 0, 6], [2, 6, 8], [3, 14, 10], [4, 24, 40]]) {
        g.fillStyle = 'rgb(' + id + ',0,0)';
        g.fillRect(x, 0, w, 18);
      }
      return canvas.toDataURL().split(',')[1];
    });
    await page.route('**/picks/*.png', route => route.fulfill({ contentType: 'image/png', body: Buffer.from(atlas, 'base64') }));
    await page.route('**/picks/*.json', route => route.fulfill({ json: {
      width: 32, height: 18, columns: 2, frames: 2,
      parts: [{ id: 1, label: '乐手' }, { id: 2, label: '头盔', parent: 1 }, { id: 3, label: '舞台' }, { id: 4, label: '灯' }],
    } }));
    for (const path of ['../models3d.js', '../public/text-paint.js', '../public/motion.js']) {
      await page.addScriptTag({ content: await readFile(new URL(path, import.meta.url), 'utf8') });
    }
    for (const chunk of bundle.output) if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
    const tab = page.locator('.objectTabs [aria-selected=true]');
    const names = () => page.locator('.matchName strong').allTextContents();
    await page.locator('#objectTab').click();
    await page.locator('.matchName').first().waitFor();
    assert.equal(await tab.innerText(), '页面内');
    assert.deepEqual(await names(), ['舞台', '遮挡物', '头盔', '乐手']);
    assert.equal(await page.locator('.modelOutline').count(), 0);
    const positions = await page.locator('.matchName strong').evaluateAll(rows => rows.map(r => r.getBoundingClientRect().left));
    assert.equal(new Set(positions).size, 1);
    const drag = async (x: number, end: number) => {
      const b = await page.locator('#preview').boundingBox();
      assert.ok(b);
      await page.mouse.move(b.x + x * b.width, b.y + .35 * b.height);
      await page.mouse.down();
      await page.mouse.move(b.x + end * b.width, b.y + .6 * b.height, { steps: 3 });
      await page.mouse.up();
    };
    await drag(.74, .01);
    assert.equal(await tab.innerText(), '选框内');
    assert.deepEqual(await names(), ['乐手', '舞台', '头盔']);
    assert.equal(await page.locator('.modelLabel').innerText(), '乐手');
    await drag(.21, .35);
    assert.deepEqual(await names(), ['头盔']);
    await tab.press('ArrowRight');
    assert.equal(await tab.innerText(), '页面内');
    assert.equal((await names()).length, 4);
    await tab.press('ArrowLeft');
    assert.deepEqual(await names(), ['头盔']);
    await page.locator('.matchName').click();
    assert.deepEqual(await page.locator('.matchActions button').allTextContents(), ['上级建模', '下属建模', '智能编辑', '删除建模']);
    await page.setViewportSize({ width: 320, height: 840 });
    assert.equal(await page.locator('#motionPanel').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.locator('.matchActions button').first().click();
    assert.deepEqual(await names(), ['乐手']);
    await page.locator('.backToHits').click();
    assert.deepEqual(await names(), ['头盔']);
    await page.keyboard.press('ArrowRight');
    await page.locator('.matchName[title="灯"]').waitFor();
    assert.equal(await tab.innerText(), '页面内');
    assert.deepEqual(await names(), ['灯']);
    await tab.press('Home');
    assert.deepEqual(await names(), []);
    await page.locator('#next').click();
    assert.equal(await page.locator('.matchName,.modelOutline').count(), 0);
    await page.locator('#regionMode').click();
    await drag(.21, .35);
    await page.locator('#reference').waitFor();
    assert.equal(await page.locator('[data-panel=ai]').getAttribute('aria-selected'), 'true');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('对象页签添加人物后立即可隐藏、重置、列表管理与一键删除，隐藏后仍可操作且支持 Delete 快捷键', { skip: !existsSync(chrome) }, async () => {
  const entry = fileURLToPath(new URL('./object-add-delete-fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'ObjectAddDeleteFixture', formats: ['iife'] } },
    plugins: [{
      name: 'object-add-delete-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { makeDemo } from '@vmaker/shared';
        import { Cut } from './Cut';
        import { useEditor } from './editor';
        const initial = makeDemo();
        initial.shots[0].frames = 30;
        initial.shots[0].placed.animation = { id: 'b'.repeat(64), frames: 30, model: 'local', prompt: '三维片段' };
        window.drawFrame = async (canvas) => { window.clearModels(canvas); };
        window.modelActions = () => [{ key: 'talk', label: '交谈' }];
        function Fixture() {
          const [project, setProject] = React.useState(initial);
          const [frame, setFrame] = React.useState(0);
          const e = { ...useEditor(), project, frame, setFrame, commit: (next) => setProject(next) };
          return <main><Cut e={e} inspectorDraft={React.useRef()} onMedia={() => {}}/></main>;
        }
        createRoot(document.querySelector('#root')).render(<Fixture/>);
      ` : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    const errors: Error[] = [];
    page.on('pageerror', error => errors.push(error));
    const css = await Promise.all(['studio', 'v5', 'Motion', 'Models'].map(name =>
      readFile(new URL('./' + name + '.css', import.meta.url), 'utf8')));
    await page.route('http://localhost/', route => route.fulfill({
      contentType: 'text/html', body: '<style>' + css.join('\n') + '</style><div id="root"></div>',
    }));
    const char1Id = crypto.randomUUID();
    const char2Id = crypto.randomUUID();
    const libraryPayload = {
      revision: 1,
      assets: [
        {
          id: char1Id, kind: 'character', name: '周姐', description: '旅店老板娘',
          model: 'girl', color: '#cc5544',
          design: { sheet: '1'.repeat(64), look: 1, style: 'robe', src: '2'.repeat(64) },
        },
        {
          id: char2Id, kind: 'character', name: '陈川', description: '留胡茬男主',
          model: 'man', color: '#334455',
          modelSrc: '3'.repeat(64),
        },
      ],
    };
    await page.addInitScript({
      content: `(() => {
        const payload = ${JSON.stringify(libraryPayload)};
        function MockWebSocket() {
          this.readyState = 1;
          this.onopen = null;
          this.onmessage = null;
          this.onerror = null;
          this.onclose = null;
          queueMicrotask(() => { if (typeof this.onopen === 'function') this.onopen(); });
        }
        MockWebSocket.OPEN = 1;
        MockWebSocket.CONNECTING = 0;
        MockWebSocket.prototype.send = function (raw) {
          const req = JSON.parse(raw);
          const result = req.method === 'library.list.all' ? payload : null;
          queueMicrotask(() => {
            if (typeof this.onmessage === 'function') {
              this.onmessage({ data: JSON.stringify({ id: req.id, ok: true, result }) });
            }
          });
        };
        MockWebSocket.prototype.close = function () {};
        window.WebSocket = MockWebSocket;
      })();`,
    });
    await page.route('**/picks/*.json', route => route.fulfill({ json: null }));
    await page.goto('http://localhost/');
    for (const path of ['../models3d.js', '../public/text-paint.js', '../public/motion.js']) {
      await page.addScriptTag({ content: await readFile(new URL(path, import.meta.url), 'utf8') });
    }
    for (const chunk of bundle.output) if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });

    await page.locator('#objectTab').click();
    const select = page.locator('.addCharacter select[name="character"]');
    await select.waitFor();
    await page.waitForFunction(() => document.querySelectorAll('.addCharacter select option').length >= 3);

    // 添加「周姐」后无需展开折叠，头部和已添加列表均立即可见一键「删除」和「隐藏」
    await select.selectOption(char1Id);
    await page.locator('.selectedModelHead').waitFor();
    assert.match(await page.locator('.selectedModel').innerText(), /周姐/);
    assert.equal(await page.locator('.selectedModelActions button.danger').innerText(), '删除');
    assert.deepEqual(await page.locator('.addedModelName').allTextContents(), ['周姐']);

    // 隐藏后仍保持选中且可继续显示或删除
    await page.locator('.selectedModelActions button', { hasText: '隐藏' }).click();
    assert.equal(await page.locator('.addedModelTag').innerText(), '已隐藏');
    assert.equal(await page.locator('.selectedModelActions button', { hasText: '显示' }).isVisible(), true);

    // 再添加「陈川」（纯 modelSrc 人物），确认列表有 2 项
    await select.selectOption(char2Id);
    assert.deepEqual(await page.locator('.addedModelName').allTextContents(), ['周姐', '陈川']);

    // 在「本镜已添加」列表中一键删除已隐藏的「周姐」
    await page.getByRole('button', { name: '删除 周姐' }).click();
    assert.deepEqual(await page.locator('.addedModelName').allTextContents(), ['陈川']);

    // 窄屏下无水平溢出
    await page.setViewportSize({ width: 320, height: 840 });
    assert.equal(await page.locator('#motionPanel').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await page.setViewportSize({ width: 1200, height: 800 });

    // 按 Delete 键删除当前选中的「陈川」
    await page.locator('.addedModelPick').click();
    await page.keyboard.press('Delete');
    assert.equal(await page.locator('.addedModels').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
