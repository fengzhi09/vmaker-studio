import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

const MV_RAW = `## 第一段
**景**：海边旧码头
**人**：阿海转身望向海面
**词**：海浪拍打旧码头
海风吹散一封信
**曲**：舒缓民谣，慢慢铺开`;

async function buildFixture() {
  const entry = fileURLToPath(new URL('./scriptPaste-fixture.tsx', import.meta.url));
  const result = await build({
    configFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    resolve: { alias: [{ find: /^@vmaker\/shared$/, replacement: fileURLToPath(new URL('../../../packages/shared/src/index.ts', import.meta.url)) }] },
    build: { write: false, lib: { entry, name: 'ScriptPasteFixture', formats: ['iife'] } },
    plugins: [{
      name: 'script-paste-fixture',
      resolveId(id) { return id === entry ? entry : null; },
      load(id) {
        if (id !== entry) return null;
        return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import './studio.css';
          import './v5.css';
          import { ScriptView } from './ScriptView';
          import { makeProject } from '@vmaker/shared';
          function initialProject() {
            const kind = new URLSearchParams(location.search).get('kind') || 'mv';
            const base = makeProject(kind === 'mv' ? 'MV 测试' : kind === 'old' ? '旧工程' : '散文测试', '旧镜头。');
            if (kind === 'mv') return { ...base, series: { name: '海岸', kind: 'mv', season: 1, episode: 1 } };
            if (kind === 'drama') return { ...base, series: { name: '沿海系列', kind: 'drama', season: 1, episode: 1 } };
            if (kind === 'product') return { ...base, series: { name: '台灯短片', kind: 'product', season: 1, episode: 1 } };
            return base;
          }
          function Fixture() {
            const [project, setProject] = React.useState(initialProject);
            const [frame, setFrame] = React.useState(0);
            const [view, setView] = React.useState('script');
            const [toast, setToast] = React.useState('');
            const e = {
              project, view, frame, playing: false, dirty: false, notice: '', canUndo: false, canRedo: false, selectedSound: null,
              selectSound() {}, setSounds() {}, setView, setFrame, setPlaying() {}, toast: setToast,
              undo() {}, redo() {}, replace() {}, commit(next) { setProject(next); }, markSaved() {}, applySavedName() {}, placeEdit() {},
            };
            return <>
              <ScriptView e={e} onOpenSettings={() => { window.__settingsOpened = true; }} />
              <output id="fixtureState">{JSON.stringify({ count: project.shots.length, toast, shots: project.shots.map((s) => ({ title: s.draft.title, caption: s.draft.caption, speaker: s.speaker || '', frames: s.frames })) })}</output>
            </>;
          }
          createRoot(document.querySelector('#root')).render(<Fixture/>);
        `;
      },
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle, 'fixture 构建失败');
  return bundle.output;
}

async function mountPage(browser: Browser, output: readonly unknown[], baseUrl: string, viewport: { width: number; height: number }, query = ''): Promise<Page> {
  const page = await browser.newPage({ viewport });
  const errors: string[] = [];
  let planCalls = 0;
  page.on('pageerror', (err) => errors.push('pageerror: ' + err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push('console: ' + msg.text()); });
  await page.routeWebSocket('**/ws', (socket) => {
    socket.onMessage((message) => {
      const { id, method } = JSON.parse(String(message));
      if (method === 'media.storyboard.plan') planCalls += 1;
      socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: '分镜模型调用失败' } }));
    });
  });
  (page as unknown as { __planCalls: () => number }).__planCalls = () => planCalls;
  await page.goto(baseUrl + query);
  for (const file of ['text-paint.js', 'paper.js', 'type-art.js', 'media-art.js', 'motion.js', 'frame.js']) {
    await page.addScriptTag({ path: fileURLToPath(new URL('../public/' + file, import.meta.url)) });
  }
  for (const chunk of output as Array<{ type: string; code?: string; fileName?: string; source?: string }>) {
    if (chunk.type === 'chunk' && chunk.code) await page.addScriptTag({ content: chunk.code });
    else if (chunk.type === 'asset' && chunk.fileName?.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
  }
  (page as unknown as { __errors: string[] }).__errors = errors;
  return page;
}

async function layoutMetrics(page: Page) {
  return page.evaluate(() => {
    const dialog = document.querySelector('#pasteScriptDialog') as HTMLDialogElement | null;
    if (!dialog) {
      return {
        missing: true,
        viewport: { w: innerWidth, h: innerHeight },
        dialog: { left: 0, right: 0, top: 0, bottom: 0, height: 0, width: 0 },
        documentOverflow: 0, dialogOverflow: 0, bodyOverflow: 0,
        footerButtons: [] as Array<{ id: string; visible: boolean; inside: boolean }>,
        plannerButtons: [] as Array<{ id: string; insideWidth: boolean }>,
        heightRatio: 0,
      };
    }
    const rect = dialog.getBoundingClientRect();
    const footerButtons = [...dialog.querySelectorAll('footer button')].map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.id, visible: r.width > 0 && r.height > 0, inside: r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1 };
    });
    const plannerButtons = [...dialog.querySelectorAll('.splannerActions button')].map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.id, insideWidth: r.left >= rect.left - 1 && r.right <= rect.right + 1 };
    });
    return {
      missing: false,
      viewport: { w: innerWidth, h: innerHeight },
      dialog: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height, width: rect.width },
      documentOverflow: document.documentElement.scrollWidth - innerWidth,
      dialogOverflow: dialog.scrollWidth - dialog.clientWidth,
      bodyOverflow: (() => { const b = dialog.querySelector('.pasteScriptBody'); return b ? b.scrollWidth - b.clientWidth : 0; })(),
      footerButtons,
      plannerButtons,
      heightRatio: rect.height / innerHeight,
    };
  });
}

test('粘贴文稿弹窗：MV 需先生成分镜、按段结果可应用、三视口无溢出且非 MV 保留手动预览', { skip: !existsSync(chrome) }, async () => {
  const output = await buildFixture();
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>')).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = 'http://127.0.0.1:' + address.port + '/';
    for (const viewport of [{ width: 1280, height: 720 }, { width: 1440, height: 850 }, { width: 390, height: 844 }]) {
      const page = await mountPage(browser, output, baseUrl, viewport);
      await page.locator('#pasteScript').click();
      await page.locator('#pasteScriptDialog[open]').waitFor();
      await page.locator('#pasteScriptText').fill(MV_RAW);
      await page.locator('.pastePlanHint').waitFor();
      assert.ok(await page.locator('#applyPaste').isDisabled(), 'MV 结果未就绪时不允许用旧路径保存');
      assert.match(await page.locator('#applyPaste').innerText(), /等待分镜结果/);
      assert.equal(await page.locator('#localMvPlan').count(), 1, 'MV 提供本地按段分镜');
      assert.equal(await page.locator('#planStoryboard').count(), 1, '显式 AI 分镜按钮存在');
      assert.doesNotMatch(await page.locator('.pastePlanHint').innerText(), /旧规则|上方|非 MV 长稿|禁止/);
      await page.locator('#localMvPlan').click();
      await page.locator('#storyboardPreview').waitFor();
      assert.ok(!(await page.locator('#applyPaste').isDisabled()), '按段分镜后可应用');
      assert.equal(await page.locator('.pasteTitles').count(), 0, '已用分镜预览时不重复列出镜头');
      assert.equal(await page.locator('.pasteRange').count(), 1, '保留变动范围');
      assert.match(await page.locator('.pasteNote').innerText(), /撤销/);
      const metrics = await layoutMetrics(page);
      assert.equal(metrics.missing, false);
      assert.ok(metrics.documentOverflow <= 0, `文档无水平溢出 ${JSON.stringify(metrics)}`);
      assert.ok(metrics.dialogOverflow <= 0, `弹窗无水平溢出 ${JSON.stringify(metrics)}`);
      assert.ok(metrics.bodyOverflow <= 0, `弹窗正文无水平溢出 ${JSON.stringify(metrics)}`);
      assert.ok(metrics.heightRatio <= 1.01, `弹窗不超过一屏 ${JSON.stringify(metrics)}`);
      assert.ok(metrics.dialog.left >= 0 && metrics.dialog.right <= viewport.width + 1, `弹窗在视口内 ${JSON.stringify(metrics)}`);
      assert.ok(metrics.footerButtons.length >= 2 && metrics.footerButtons.every((b) => b.visible && b.inside), `底部按钮完整可见 ${JSON.stringify(metrics)}`);
      assert.ok(metrics.plannerButtons.every((b) => b.insideWidth), `分镜按钮不横向溢出 ${JSON.stringify(metrics)}`);
      await page.locator('#applyPaste').click();
      await page.locator('#pasteScriptDialog').waitFor({ state: 'detached' });
      const debug = await page.evaluate(() => ({ outputs: document.querySelectorAll('output').length, body: document.body.innerHTML.slice(0, 300) }));
      if (!debug.outputs) throw new Error('fixture output missing: ' + JSON.stringify(debug) + ' errors=' + JSON.stringify((page as unknown as { __errors: string[] }).__errors));
      const state = JSON.parse(await page.locator('#fixtureState').innerText());
      assert.ok(state.count > 1, '按段结果已追加到分镜');
      assert.match(state.toast, /已追加/);
      for (const shot of state.shots) {
        assert.ok(!/景|人|词|曲|\*\*/.test(shot.speaker), `景/人/词/曲不能成为角色：${JSON.stringify(shot)}`);
        assert.ok(!shot.caption.includes('**') && !shot.title.includes('**'), `结构标签不能污染歌词：${JSON.stringify(shot)}`);
      }
      const errors = (page as unknown as { __errors: string[] }).__errors;
      assert.deepEqual(errors, [], '无页面或控制台错误');
      await page.close();
    }

    // 替换全稿二次确认 + 非 MV 手动追加仍可用
    const mvPage = await mountPage(browser, output, baseUrl, { width: 1280, height: 720 });
    await mvPage.locator('#pasteScript').click();
    await mvPage.locator('#pasteScriptText').fill(MV_RAW);
    await mvPage.locator('#localMvPlan').click();
    await mvPage.locator('#storyboardPreview').waitFor();
    await mvPage.locator('input[name="pasteMode"][value="replace"]').check();
    await mvPage.locator('#applyPaste').click();
    await mvPage.locator('#confirmReplaceScript').waitFor();
    await mvPage.locator('#confirmReplaceScript').click();
    await mvPage.locator('#pasteScriptDialog').waitFor({ state: 'detached' });
    const replaced = JSON.parse(await mvPage.locator('#fixtureState').innerText());
    assert.ok(replaced.count >= 1 && replaced.count < 10, '替换为分镜结果而非旧路径拆句');
    assert.match(replaced.toast, /已替换为/);
    await mvPage.close();

    const generalPage = await mountPage(browser, output, baseUrl, { width: 1280, height: 720 }, '?kind=general');
    await generalPage.locator('#pasteScript').click();
    await generalPage.locator('#pasteScriptText').fill('第一镜。\n第二镜。');
    await generalPage.locator('.pasteRange').waitFor();
    assert.ok(!(await generalPage.locator('#applyPaste').isDisabled()), '非 MV 手动追加仍可直接预览和应用');
    await generalPage.locator('#applyPaste').click();
    await generalPage.locator('#pasteScriptDialog').waitFor({ state: 'detached' });
    const generalState = JSON.parse(await generalPage.locator('#fixtureState').innerText());
    assert.equal(generalState.count, 3, '保留非 MV 手动追加能力');
    assert.deepEqual((generalPage as unknown as { __errors: string[] }).__errors, []);
    await generalPage.close();

    // 普通短剧/广告带 ## 标题或“场景：”仍可手动粘贴，不强迫 AI；旧工程明确制作稿可按 MV 本地按段处理
    for (const [kind, raw, minCount] of [
      ['drama', '## 码头清晨\n场景1：码头\n阿海：船影靠岸了。', 2],
      ['product', '## 新品发布\n第一镜。\n第二镜。', 2],
      ['general', '## 码头清晨\n第一镜。', 2],
    ] as Array<[string, string, number]>) {
      const page = await mountPage(browser, output, baseUrl, { width: 1280, height: 720 }, '?kind=' + kind);
      await page.locator('#pasteScript').click();
      await page.locator('#pasteScriptText').fill(raw);
      await page.locator('.pasteRange').waitFor();
      assert.equal(await page.locator('.pastePlanHint').count(), 0, kind + ' 带标题不被误判为 MV');
      assert.ok(!(await page.locator('#applyPaste').isDisabled()), kind + ' 可无 AI 手动粘贴');
      await page.locator('#applyPaste').click();
      await page.locator('#pasteScriptDialog').waitFor({ state: 'detached' });
      const state = JSON.parse(await page.locator('#fixtureState').innerText());
      assert.ok(state.count >= minCount, kind + ' 手动文稿已追加');
      assert.match(state.toast, /已追加/);
      assert.deepEqual((page as unknown as { __errors: string[] }).__errors, []);
      await page.close();
    }

    const aiPage = await mountPage(browser, output, baseUrl, { width: 1280, height: 720 }, '?kind=mv');
    await aiPage.locator('#pasteScript').click();
    await aiPage.locator('#pasteScriptText').fill(MV_RAW);
    await aiPage.locator('#planStoryboard').click();
    await aiPage.locator('#planStoryboardError').waitFor();
    assert.match(await aiPage.locator('#planStoryboardError').innerText(), /分镜失败/);
    const settingsBtn = aiPage.locator('#openModelSettingsFromPlan');
    assert.equal(await settingsBtn.count(), 1, '已有视频 AI 分镜失败可打开模型设置');
    assert.equal(await settingsBtn.getAttribute('type'), 'button');
    assert.equal((await settingsBtn.innerText()).trim(), '打开模型设置');
    assert.equal(await aiPage.locator('#localMvPlan').count(), 1, '保留本地按段入口');
    await settingsBtn.click();
    assert.equal(await aiPage.evaluate(() => Boolean((window as unknown as { __settingsOpened?: boolean }).__settingsOpened)), true);
    assert.equal(await aiPage.locator('#pasteScriptText').inputValue(), MV_RAW, '打开设置保留粘贴草稿');
    assert.equal(await aiPage.locator('#pasteScriptDialog[open]').count(), 1, '粘贴弹窗保持打开');
    assert.equal((aiPage as unknown as { __planCalls: () => number }).__planCalls(), 1, '打开设置不得自动重发');
    assert.deepEqual((aiPage as unknown as { __errors: string[] }).__errors, []);
    await aiPage.close();

    const oldPage = await mountPage(browser, output, baseUrl, { width: 1280, height: 720 }, '?kind=old');
    await oldPage.locator('#pasteScript').click();
    await oldPage.locator('#pasteScriptText').fill(MV_RAW);
    await oldPage.locator('.pastePlanHint').waitFor();
    assert.ok(await oldPage.locator('#applyPaste').isDisabled(), '旧工程明确制作稿不经按句试拆');
    assert.equal(await oldPage.locator('#localMvPlan').count(), 1, '旧工程明确制作稿可按段本地处理');
    assert.doesNotMatch(await oldPage.locator('.pastePlanHint').innerText(), /旧规则|上方|非 MV 长稿|禁止/);
    await oldPage.locator('#localMvPlan').click();
    await oldPage.locator('#storyboardPreview').waitFor();
    assert.equal(await oldPage.locator('.pasteTitles').count(), 0, 'planner 结果不重复列出');
    await oldPage.locator('#applyPaste').click();
    await oldPage.locator('#pasteScriptDialog').waitFor({ state: 'detached' });
    const oldState = JSON.parse(await oldPage.locator('#fixtureState').innerText());
    assert.ok(oldState.count > 1 && oldState.count < 10, '旧工程按段结果已应用');
    assert.deepEqual((oldPage as unknown as { __errors: string[] }).__errors, []);
    await oldPage.close();

    // 明确短剧/产品类型的已有视频误贴景/人/词/曲制作稿：不按标点试拆，不造假角色，保留原类型，可本地按段应用
    for (const kind of ['drama', 'product']) {
      const page = await mountPage(browser, output, baseUrl, { width: 1280, height: 720 }, '?kind=' + kind);
      await page.locator('#pasteScript').click();
      await page.locator('#pasteScriptText').fill(MV_RAW);
      await page.locator('.pastePlanHint').waitFor();
      assert.ok(await page.locator('#applyPaste').isDisabled(), kind + ' 制作稿未分镜不得追加');
      assert.match(await page.locator('.pastePlanHint').innerText(), /本地按段分镜/);
      assert.equal(await page.locator('#localMvPlan').innerText(), '本地按段分镜');
      assert.equal(await page.locator('.pasteTitles').count(), 0, kind + ' 不得预览试拆镜头');
      assert.ok(!(await page.locator('.pastePreview').innerText()).includes('景：'), kind + ' 不得展示假角色或字段');
      await page.locator('#localMvPlan').click();
      await page.locator('#storyboardPreview').waitFor();
      assert.ok(!(await page.locator('#applyPaste').isDisabled()), kind + ' 本地按段后可应用');
      await page.locator('#applyPaste').click();
      await page.locator('#pasteScriptDialog').waitFor({ state: 'detached' });
      const state = JSON.parse(await page.locator('#fixtureState').innerText());
      assert.ok(state.count > 1 && state.count < 10, kind + ' 按段结果而非标点拆镜');
      const added = state.shots.find((shot: { caption: string }) => shot.caption.includes('海浪拍打旧码头'));
      assert.ok(added, kind + ' 保留真实歌词字幕');
      assert.ok(added.caption.includes('海风吹散一封信'));
      assert.ok(added.frames >= 30, kind + ' 保留真实时长');
      for (const shot of state.shots) {
        assert.ok(!/主唱|景|人|词|曲|\*\*/.test(shot.speaker), kind + ' 不得造出主唱或假角色：' + JSON.stringify(shot));
        assert.ok(!shot.caption.includes('**') && !shot.title.includes('**'));
      }
      assert.deepEqual((page as unknown as { __errors: string[] }).__errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
});
