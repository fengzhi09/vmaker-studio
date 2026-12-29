import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const hashA = 'a'.repeat(64);
const hashB = 'b'.repeat(64);
const hashC = 'c'.repeat(64);
const mapNew: Record<string, string> = {
  [hashA]: 'd'.repeat(64),
  [hashB]: 'e'.repeat(64),
  [hashC]: 'f'.repeat(64),
};
const mapFrames: Record<string, number> = { [hashA]: 60, [hashB]: 60, [hashC]: 60 };

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import { ExportDialog } from './ExportDialog';
  import { makeDemo } from '@vmaker/shared';

  const w = window;
  const base = makeDemo();
  const template = structuredClone(base.shots[0].placed);
  const hashes = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
  const shots = base.shots.map((shot, i) => {
    const scene = {
      ...structuredClone(template),
      caption: shot.placed.caption,
      animation: { id: hashes[i], frames: 60, model: 'local', prompt: '舞台渲染' },
    };
    return {
      ...shot, frames: 60, direction: '保留方向-' + (i + 1), speaker: '角色' + (i + 1),
      placed: scene, choices: [scene, structuredClone(template)], selected: 0,
    };
  });
  const project = { ...base, id: '22222222-2222-4222-8222-222222222222', revision: 1, shots };
  const editor = {
    project, view: 'cut', frame: 0, playing: false, dirty: false, notice: '',
    canUndo: false, canRedo: false, selectedSound: null,
    selectSound() {}, setSounds() {}, setView() {}, setFrame() {}, setPlaying() {},
    toast() {}, undo() {}, redo() {}, replace() {}, placeEdit() {},
    commit(next) { editor.project = next; editor.dirty = true; },
    markSaved(saved) { editor.project = saved; editor.dirty = false; },
    applySavedName() {},
  };
  w.__editor = editor;
  createRoot(document.querySelector('#root')).render(
    <ExportDialog e={editor} onClose={() => { w.__closed = true; }} />
  );
`;

async function buildFixture() {
  const entry = fileURLToPath(new URL('./__local_rerender_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'LocalRerenderFixture', formats: ['iife'] } },
    plugins: [{
      name: 'local-rerender-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? fixture : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  return bundle.output;
}

async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('等待超时：' + label);
}

test('导出弹窗本机重渲全部 3D 镜头：范围、2 路并发、逐镜保存、失败保留成功项、可停止且布局无溢出', async (t) => {
  const chunks = await buildFixture();
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  t.after(async () => { await browser.close(); });
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;

  type Stats = {
    active: number; maxActive: number; saves: number; saveInFlight: number;
    maxSaveInFlight: number; revisions: number[]; rerenders: number;
  };

  async function openPage(viewport: { width: number; height: number }, scenario: 'partial' | 'stop' | 'range') {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push('pageerror: ' + error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push('console: ' + message.text()); });
    const stats: Stats = {
      active: 0, maxActive: 0, saves: 0, saveInFlight: 0, maxSaveInFlight: 0, revisions: [], rerenders: 0,
    };
    await page.routeWebSocket('**/ws', (socket) => {
      let closed = false;
      const send = (payload: unknown) => {
        if (closed) return;
        try { socket.send(JSON.stringify(payload)); } catch { /* 停止后连接已关闭 */ }
      };
      socket.onMessage((message) => {
        const { id, method, params } = JSON.parse(String(message));
        if (method === 'model.rerender.one') {
          stats.rerenders += 1;
          stats.active += 1;
          stats.maxActive = Math.max(stats.maxActive, stats.active);
          const source = String(params.source);
          send({ event: 'render.progress', id, phase: 'rendering', pass: 'image', done: 50, total: 129 });
          const delay = scenario === 'stop' ? 700 : scenario === 'range' ? 240 : source === hashA ? 450 : source === hashB ? 520 : 250;
          setTimeout(() => {
            stats.active -= 1;
            if (closed) return;
            if (scenario === 'partial' && source === hashB) {
              send({ id, ok: false, error: { code: 'MODEL_UNAVAILABLE', message: '该镜头的 Three.js 配方为空或来自旧版，无法本机重渲。原片未改动。' } });
              return;
            }
            send({ id, ok: true, result: { id: mapNew[source], frames: mapFrames[source] } });
          }, delay);
          return;
        }
        if (method === 'project.save.one') {
          stats.saves += 1;
          stats.saveInFlight += 1;
          stats.maxSaveInFlight = Math.max(stats.maxSaveInFlight, stats.saveInFlight);
          const revision = Number(params.project.revision);
          stats.revisions.push(revision);
          setTimeout(() => {
            stats.saveInFlight -= 1;
            send({ id, ok: true, result: { ...params.project, revision: revision + 1 } });
          }, 70);
          return;
        }
        if (method === 'usage.list') {
          send({ id, ok: true, result: { entries: [], images: [], voices: [] } });
          return;
        }
        send({ id, ok: false, error: { code: 'METHOD_NOT_FOUND', message: 'stub ' + method } });
      });
    });
    await page.goto('http://127.0.0.1:' + port);
    for (const chunk of chunks) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    await page.locator('dialog#exportDialog[open]').waitFor();
    return { page, errors, stats };
  }

  async function assertLayout(page: Page, label: string) {
    const box = await page.evaluate(() => {
      const dialog = document.querySelector('#exportDialog') as HTMLElement;
      const footer = document.querySelector('.exportFooter') as HTMLElement;
      const button = document.querySelector('#rerenderLocal3d') as HTMLElement;
      const rect = footer.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      return {
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        dialogOverflow: dialog.scrollWidth - dialog.clientWidth,
        footerVisible: rect.top >= -0.5 && rect.bottom <= window.innerHeight + 0.5 && rect.height > 0,
        buttonVisible: buttonRect.width > 0 && buttonRect.height > 0 && buttonRect.top < window.innerHeight,
        vw: window.innerWidth, vh: window.innerHeight,
      };
    });
    assert.ok(box.docOverflow <= 1, label + ' 页面横向溢出 ' + box.docOverflow);
    assert.ok(box.dialogOverflow <= 1, label + ' 弹窗横向溢出 ' + box.dialogOverflow);
    assert.equal(box.footerVisible, true, label + ' 底部导出按钮应可见');
    assert.equal(box.buttonVisible, true, label + ' 重渲按钮应在可见区域');
  }

  // 场景一：部分失败，验证 2 路并发、串行保存与失败保留成功项。
  const partial = await openPage({ width: 1280, height: 720 }, 'partial');
  const page = partial.page;
  const mainButton = page.locator('#rerenderLocal3d');
  assert.match(await mainButton.innerText(), /本机重渲全部 3D 镜头/);
  assert.equal(await page.locator('#stopRerenderLocal3d').count(), 0);
  const scope = await page.locator('#rerenderLocal3dScope').innerText();
  assert.match(scope, /第 1 镜、第 2 镜、第 3 镜/);
  assert.match(scope, /共 3 个已上片的本机 3D 镜头/);
  assert.match(scope, /不调用新 AI/);
  assert.match(scope, /原片保留为候选/);
  await assertLayout(page, '1280x720');
  if (process.env.VMAKER_RERENDER_SHOTS) {
    mkdirSync(process.env.VMAKER_RERENDER_SHOTS, { recursive: true });
    await page.screenshot({ path: process.env.VMAKER_RERENDER_SHOTS + '/ready-1280.png' });
  }
  await mainButton.click();
  await page.locator('#stopRerenderLocal3d').waitFor();
  await until(async () => {
    const texts = await page.locator('#exportDialog .exportRerenderItems li').evaluateAll(nodes => nodes.map(node => node.textContent ?? ''));
    return texts.some(text => text.includes('50 / 129 帧') && text.includes('38%'));
  }, '显示真实 129 帧单阶段进度');
  const liveItems = await page.locator('#exportDialog .exportRerenderItems li').evaluateAll(nodes => nodes.map(node => {
    const bar = node.querySelector('progress');
    return {
      status: node.getAttribute('data-status'),
      text: node.textContent ?? '',
      bar: bar ? { value: bar.getAttribute('value'), max: bar.getAttribute('max') } : null,
    };
  }));
  const liveRendering = liveItems.find(item => item.status === 'rendering');
  assert.ok(liveRendering, '应有一路正在重渲的镜头');
  assert.match(liveRendering.text, /50 \/ 129 帧 · 38%/);
  assert.doesNotMatch(liveRendering.text, /64\.5|两阶段|1\/2|部件索引/);
  assert.equal(liveRendering.bar?.value, '50');
  assert.equal(liveRendering.bar?.max, '129');
  const liveQueued = liveItems.find(item => item.status === 'queued');
  assert.ok(liveQueued, '第三镜应处于等待队列');
  assert.equal((liveQueued.text.match(/等待重渲/g) ?? []).length, 1, '队列状态只显示一次等待重渲');
  await until(async () => (await page.locator('#rerenderLocal3dStatus').innerText()).includes('重渲结束：成功 2 镜，失败 1 镜'), '部分失败完成');
  const items = await page.locator('#exportDialog .exportRerenderItems li').evaluateAll(nodes => nodes.map(node => ({ status: node.getAttribute('data-status'), text: node.textContent ?? '' })));
  assert.deepEqual(items.map(item => item.status), ['done', 'failed', 'done']);
  assert.match(items[1]!.text, /配方为空或来自旧版/);
  assert.equal(partial.stats.maxActive, 2, '最多同时 2 路渲染');
  assert.equal(partial.stats.maxSaveInFlight, 1, '保存必须串行');
  assert.equal(partial.stats.saves, 2, '两个成功镜头各保存一次');
  assert.deepEqual(partial.stats.revisions, [1, 2], '逐镜保存应使用上一次返回的版本号');
  const finalState = await page.evaluate(() => {
    const editor = (window as unknown as { __editor: { project: { shots: Array<Record<string, any>> } } }).__editor;
    return editor.project.shots.map(shot => ({
      id: shot.placed.animation.id,
      animationIds: shot.choices.map((choice: any) => choice.animation?.id ?? null),
      frames: shot.frames,
      direction: shot.direction,
      speaker: shot.speaker,
    }));
  });
  assert.equal(finalState[0]!.id, mapNew[hashA]);
  assert.ok(finalState[0]!.animationIds.includes(hashA), '第一镜原片应保留为候选');
  assert.equal(finalState[1]!.id, hashB, '失败镜头保持原片');
  assert.equal(finalState[2]!.id, mapNew[hashC]);
  assert.ok(finalState[2]!.animationIds.includes(hashC), '第三镜原片应保留为候选');
  assert.deepEqual(finalState.map(shot => shot.frames), [60, 60, 60]);
  assert.deepEqual(finalState.map(shot => shot.direction), ['保留方向-1', '保留方向-2', '保留方向-3']);
  assert.deepEqual(finalState.map(shot => shot.speaker), ['角色1', '角色2', '角色3']);
  assert.equal(await page.locator('#renderMovie').isEnabled(), true, '重渲结束后应可直接导出');
  await assertLayout(page, '1280x720 done');
  await page.setViewportSize({ width: 390, height: 844 });
  await assertLayout(page, '390x844 done');
  if (process.env.VMAKER_RERENDER_SHOTS) {
    await page.screenshot({ path: process.env.VMAKER_RERENDER_SHOTS + '/done-390.png' });
  }
  assert.deepEqual(partial.errors, []);
  await page.close();

  // 场景二：可停止，停止后不保存任何结果并恢复导出入口。
  const stoppable = await openPage({ width: 390, height: 844 }, 'stop');
  const stopPage = stoppable.page;
  await assertLayout(stopPage, '390x844');
  const stopButton = stopPage.locator('#rerenderLocal3d');
  assert.match(await stopButton.innerText(), /本机重渲全部 3D 镜头/);
  await stopButton.click();
  const stop = stopPage.locator('#stopRerenderLocal3d');
  await stop.waitFor();
  await until(async () => (await stopPage.locator('.exportRerenderItems li[data-status="rendering"]').count()) === 2, '两路并发渲染中');
  if (process.env.VMAKER_RERENDER_SHOTS) {
    await stopPage.screenshot({ path: process.env.VMAKER_RERENDER_SHOTS + '/running-390.png' });
  }
  await stop.click();
  await until(async () => (await stopPage.locator('#rerenderLocal3dStatus').innerText()).includes('未完成 3 镜'), '停止完成');
  const stoppedItems = await stopPage.locator('.exportRerenderItems li').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-status')));
  assert.deepEqual(stoppedItems, ['stopped', 'stopped', 'stopped']);
  assert.equal(stoppable.stats.saves, 0);
  assert.equal(stoppable.stats.maxActive, 2);
  assert.equal(await stopPage.locator('#renderMovie').isEnabled(), true);
  assert.equal(await stopPage.locator('#rerenderLocal3d').isEnabled(), true);
  assert.deepEqual(stoppable.errors, []);
  await stopPage.close();

  // 场景三：展开「指定镜头」，验证范围解析、错误提示、局部重渲、运行锁定与窄屏布局。
  const ranged = await openPage({ width: 1280, height: 720 }, 'range');
  const rangePage = ranged.page;
  const rangeButton = rangePage.locator('#rerenderLocal3d');
  assert.match(await rangeButton.innerText(), /本机重渲全部 3D 镜头（3 镜）/);
  assert.equal(await rangePage.locator('#rerenderShotRange').count(), 0, '指定镜头应默认折叠');
  await rangePage.locator('#rerenderRangeToggle').click();
  const rangeInput = rangePage.locator('#rerenderShotRange');
  await rangeInput.waitFor();
  assert.equal(await rangePage.locator('#rerenderRangeToggle').getAttribute('aria-expanded'), 'true');

  await rangeInput.fill('4');
  const rangeError = rangePage.locator('#rerenderRangeError');
  await rangeError.waitFor();
  assert.match(await rangeError.innerText(), /第 4 镜超出范围（共 3 镜）/);
  assert.equal(await rangeInput.getAttribute('aria-invalid'), 'true');
  assert.equal(await rangeButton.isEnabled(), false, '越界输入不得启动重渲');

  await rangeInput.fill('1，3－3');
  await until(async () => (await rangePage.locator('#rerenderRangeError').count()) === 0, '修正输入后清除错误');
  assert.match(await rangeButton.innerText(), /本机重渲指定 3D 镜头（2 镜）/);
  assert.equal(await rangeInput.getAttribute('aria-invalid'), 'false');
  assert.match(await rangePage.locator('#rerenderLocal3dScope').innerText(), /第 1 镜、第 3 镜/);
  assert.match(await rangePage.locator('#rerenderLocal3dScope').innerText(), /共 2 个已上片的本机 3D 镜头/);

  await rangeInput.fill('abc');
  await rangeError.waitFor();
  assert.match(await rangeError.innerText(), /无法识别“abc”/);
  assert.equal(await rangeButton.isEnabled(), false);

  await rangeInput.fill('');
  await until(async () => (await rangePage.locator('#rerenderRangeError').count()) === 0, '清空后恢复全部');
  assert.match(await rangeButton.innerText(), /本机重渲全部 3D 镜头（3 镜）/);
  assert.match(await rangePage.locator('#rerenderLocal3dScope').innerText(), /第 1 镜、第 2 镜、第 3 镜/);

  await rangeInput.fill('1，3-3');
  await until(async () => (await rangePage.locator('#rerenderRangeError').count()) === 0, '重新指定 1、3 镜');
  await rangePage.setViewportSize({ width: 390, height: 844 });
  await assertLayout(rangePage, '390x844 range open');
  assert.equal(await rangeInput.isVisible(), true, '窄屏展开后编号输入应可见');
  if (process.env.VMAKER_RERENDER_SHOTS) {
    await rangePage.screenshot({ path: process.env.VMAKER_RERENDER_SHOTS + '/range-390.png' });
  }
  await rangeButton.click();
  await rangePage.locator('#stopRerenderLocal3d').waitFor();
  assert.equal(await rangeInput.isDisabled(), true, '运行中锁定编号输入');
  assert.equal(await rangePage.locator('#rerenderRangeToggle').isDisabled(), true, '运行中锁定折叠入口');
  assert.equal(await rangeButton.isDisabled(), true, '运行中不得重复触发重渲');
  await until(async () => (await rangePage.locator('#rerenderLocal3dStatus').innerText()).includes('重渲结束：成功 2 镜'), '指定镜头重渲完成');
  assert.equal(ranged.stats.rerenders, 2, '只请求所选 2 个镜头');
  assert.equal(ranged.stats.saves, 2, '所选镜头逐镜保存');
  assert.equal(ranged.stats.maxActive, 2);
  assert.equal(ranged.stats.maxSaveInFlight, 1);
  assert.deepEqual(ranged.stats.revisions, [1, 2]);
  const rangeFinal = await rangePage.evaluate(() => {
    const editor = (window as unknown as { __editor: { project: { shots: Array<Record<string, any>> } } }).__editor;
    return editor.project.shots.map(shot => ({
      id: shot.placed.animation.id,
      animationIds: shot.choices.map((choice: any) => choice.animation?.id ?? null),
    }));
  });
  assert.equal(rangeFinal[0]!.id, mapNew[hashA]);
  assert.ok(rangeFinal[0]!.animationIds.includes(hashA));
  assert.equal(rangeFinal[1]!.id, hashB, '未指定的第 2 镜保持原片');
  assert.equal(rangeFinal[2]!.id, mapNew[hashC]);
  assert.ok(rangeFinal[2]!.animationIds.includes(hashC));
  assert.equal(await rangeInput.isEnabled(), true, '结束后解锁编号输入');
  assert.equal(await rangeButton.isEnabled(), true, '结束后可再次局部重渲');
  assert.match(await rangeButton.innerText(), /本机重渲指定 3D 镜头（2 镜）/);
  assert.equal(await rangePage.locator('#renderMovie').isEnabled(), true);
  await assertLayout(rangePage, '390x844 range done');
  assert.deepEqual(ranged.errors, []);
  await rangePage.close();
});
