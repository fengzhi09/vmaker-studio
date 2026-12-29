import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import { AutoDialog } from './AutoDialog';
  import { makeProject } from '@vmaker/shared';

  const w = window as any;
  const project = { ...makeProject('统一3D布局验收', '第一句台词。'), id: ${JSON.stringify(PROJECT_ID)}, revision: 1 };
  const editor = {
    project, view: 'script', frame: 0, playing: false, dirty: false, notice: '',
    canUndo: false, canRedo: false, selectedSound: null,
    selectSound() {}, setSounds() {}, setView() {}, setFrame() {}, setPlaying() {},
    toast() {}, undo() {}, redo() {}, replace() {}, commit() {},
    markSaved(p) { editor.project = p; editor.dirty = false; },
    applySavedName() {}, placeEdit() {},
  };
  const workflow = {
    modeId: 'story-3d-stage', scriptText: '',
    stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\\n人物 小满：二十岁女生，红色雨衣\\n道具 雨伞 0.9：透明长柄雨伞',
    sceneDetail: 'high', modelDetail: 'low', targetSeconds: 20, checkpointSeconds: 0,
    singlePortrait: true, autoExport: true,
  };
  createRoot(document.querySelector('#root')).render(
    <AutoDialog e={editor as any} startNow={Boolean(w.__autoInit?.startNow)} workflow={workflow as any} onClose={() => { w.__closed = true; }} />
  );
`;

async function buildFixture() {
  const entry = fileURLToPath(new URL('./__auto_layout_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'AutoLayoutFixture', formats: ['iife'] } },
    plugins: [{
      name: 'auto-layout-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? fixture : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  return bundle.output;
}

test('AutoDialog 统一 3D 布景与导出复选布局：390/1280/1440 无溢出、标签不竖排、底栏按钮可见且关联输入', async (t) => {
  const chunks = await buildFixture();
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;

  async function open(viewport: { width: number; height: number }, failProjectGet: boolean) {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(8000);
    const errors: Error[] = [];
    page.on('pageerror', err => errors.push(err));
    await page.routeWebSocket('**/ws', (socket) => {
      socket.onMessage((message) => {
        const { id, method } = JSON.parse(String(message));
        const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
        if (method === 'library.list.all') return reply({ revision: 1, assets: [] });
        if (method === 'media.ai.status') return reply({ image: 'img-model', tts: 'voice-model', reason: 'reason-model', videoEngine: 'Three.js' });
        if (method === 'project.get.one' && !failProjectGet) return;
        socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: 'stub ' + method } }));
      });
    });
    await page.goto('http://127.0.0.1:' + port);
    await page.evaluate((v) => { (window as unknown as { __autoInit: unknown }).__autoInit = v; }, { startNow: failProjectGet });
    for (const chunk of chunks) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    await page.locator('dialog.autoDialog[open]').waitFor();
    return { page, errors };
  }

  async function assertLayout(page: Page, viewport: { width: number; height: number }, mode: 'confirm' | 'error', shot?: string) {
    if (mode === 'error') await page.getByRole('button', { name: '重试' }).waitFor();
    else await page.locator('#autoStageEnabled').waitFor();
    if (shot) {
      mkdirSync('tmp/master/ui-css-check', { recursive: true });
      await page.locator('dialog.autoDialog').screenshot({ path: shot });
    }
    // 以字符串表达式注入，避免 tsx/esbuild 在内联函数中注入 __name 导致 evaluate 内运行时报错。
    const view = await page.evaluate(`(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const dialog = document.querySelector('dialog.autoDialog');
      const checks = ['autoStageEnabled', 'autoSinglePortrait', 'autoStageAutoExport'].map((id) => {
        const input = document.getElementById(id);
        const label = input ? document.querySelector('label[for="' + id + '"]') : null;
        const style = input ? getComputedStyle(input) : null;
        const labelStyle = label ? getComputedStyle(label) : null;
        return {
          id,
          exists: Boolean(input && label),
          checked: input ? input.checked : null,
          input: box(input),
          label: box(label),
          labelDisplay: labelStyle ? labelStyle.display : null,
          labelWhiteSpace: labelStyle ? labelStyle.whiteSpace : null,
          inputWidth: style ? style.width : null,
          wrapped: label ? label.scrollHeight <= label.clientHeight + 1 : false,
          textLength: label && label.textContent ? label.textContent.length : 0,
        };
      });
      const footerButtons = Array.from(dialog.querySelectorAll('footer button')).map((btn) => {
        const r = btn.getBoundingClientRect();
        const center = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          text: btn.textContent ? btn.textContent.trim() : '',
          box: box(btn),
          visible: r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight + 1 && r.left >= 0 && r.right <= window.innerWidth + 1,
          hit: Boolean(center && (center === btn || btn.contains(center))),
        };
      });
      const body = dialog.querySelector('.autoBody');
      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        dialogOverflow: dialog.scrollWidth - dialog.clientWidth,
        bodyOverflow: body ? body.scrollWidth - body.clientWidth : 0,
        dialogBox: box(dialog),
        checks,
        footerButtons,
      };
    })()`) as {
      docOverflow: number; dialogOverflow: number; bodyOverflow: number;
      dialogBox: { left: number; right: number; top: number; bottom: number; width: number; height: number } | null;
      checks: Array<{ id: string; exists: boolean; checked: boolean | null; input: { left: number; right: number; top: number; bottom: number; width: number; height: number } | null; label: { left: number; right: number; top: number; bottom: number; width: number; height: number } | null; labelDisplay: string | null; labelWhiteSpace: string | null; inputWidth: string | null; wrapped: boolean; textLength: number }>;
      footerButtons: Array<{ text: string; box: { left: number; right: number; top: number; bottom: number; width: number; height: number } | null; visible: boolean; hit: boolean }>;
    };
    assert.ok(view.docOverflow <= 1, '页面无横向溢出: ' + JSON.stringify(view));
    assert.ok(view.dialogOverflow <= 1, '弹窗无横向溢出: ' + JSON.stringify(view));
    assert.ok(view.bodyOverflow <= 1, '弹窗内容无横向溢出: ' + JSON.stringify(view));
    assert.ok(view.dialogBox && view.dialogBox.left >= 0 && view.dialogBox.right <= viewport.width + 1, '弹窗完整在视口内: ' + JSON.stringify(view.dialogBox));
    if (mode === 'confirm') {
      assert.equal(view.checks.length, 3);
      for (const check of view.checks) {
        assert.ok(check.exists, check.id + ' 有对应 label');
        assert.ok(check.input && check.input.width <= 20 && check.input.height <= 20, check.id + ' 复选框不得被撑满: ' + JSON.stringify(check));
        assert.ok(check.inputWidth && parseFloat(check.inputWidth) <= 20, check.id + ' computed width 不超 20px: ' + check.inputWidth);
        assert.ok(check.label && check.input && check.label.left >= check.input.right - 1, check.id + ' 标签在复选框右侧: ' + JSON.stringify(check));
        assert.ok(check.label && check.label.width >= Math.min(180, viewport.width - 190), check.id + ' 标签有足够行宽: ' + JSON.stringify(check));
        assert.ok(check.label && check.label.height <= 110, check.id + ' 标签不得被挤成竖排: ' + JSON.stringify(check));
        assert.equal(check.wrapped, true, check.id + ' 标签文本不裁切');
      }
    }
    assert.ok(view.footerButtons.length > 0, '存在底部操作按钮');
    for (const btn of view.footerButtons) {
      assert.equal(btn.visible, true, '底栏按钮始终可见不超屏: ' + JSON.stringify(btn));
      assert.equal(btn.hit, true, '底栏按钮未被遮挡: ' + JSON.stringify(btn));
    }
    const footerInDialog = await page.evaluate(() => {
      const d = document.querySelector('dialog.autoDialog')!;
      const f = d.querySelector('footer.autoFoot');
      if (!f) return false;
      const fr = f.getBoundingClientRect();
      const dr = d.getBoundingClientRect();
      return fr.top >= dr.top - 1 && fr.bottom <= dr.bottom + 1 && fr.left >= dr.left - 1 && fr.right <= dr.right + 1;
    });
    assert.equal(footerInDialog, true, '底栏位于弹窗可视范围内');
  }

  try {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 720 }, { width: 1440, height: 850 }]) {
      await t.test(`确认页 ${viewport.width}×${viewport.height}`, async () => {
        const { page, errors } = await open(viewport, false);
        try {
          const shot = process.env.VMAKER_UI_SHOTS ? `tmp/master/ui-css-check/confirm-${viewport.width}.png` : undefined;
          await assertLayout(page, viewport, 'confirm', shot);
          assert.equal(await page.locator('#autoStageEnabled').isChecked(), true);
          assert.equal(await page.locator('#autoSinglePortrait').isChecked(), true);
          assert.equal(await page.locator('#autoStageAutoExport').isChecked(), true);
          assert.deepEqual(errors, []);
        } finally {
          await page.close();
        }
      });
      await t.test(`失败重试页 ${viewport.width}×${viewport.height}`, async () => {
        const { page, errors } = await open(viewport, true);
        try {
          const shot = process.env.VMAKER_UI_SHOTS ? `tmp/master/ui-css-check/retry-${viewport.width}.png` : undefined;
          await assertLayout(page, viewport, 'error', shot);
          const dialogText = await page.locator('dialog.autoDialog').innerText();
          assert.ok(dialogText.includes('重试') && dialogText.includes('关闭'));
          assert.deepEqual(errors, []);
        } finally {
          await page.close();
        }
      });
    }
  } finally {
    await browser.close();
    server.close();
  }
});
