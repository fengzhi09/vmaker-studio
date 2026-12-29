import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const entry = fileURLToPath(new URL('./propReconstruction.ui.fixture.tsx', import.meta.url));
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zt9sAAAAASUVORK5CYII=', 'base64');

function compact(text: string): string {
  return text.replace(/\s+/g, '');
}

/** 按新 30 格版式的关键方位语义检查真实页面文案，允许中文空格与措辞微调。 */
function assertNewSheetLayout(text: string, label: string) {
  const c = compact(text);
  for (const token of ['5120×3328', '横版', '白底', '6列×5行', '30格', '结构设计稿']) {
    assert.ok(c.includes(token), label + ' 含 ' + token);
  }
  for (const token of ['正面', '左侧', '背面', '右侧', '顶视', '底视']) {
    assert.ok(c.includes(token), label + ' 含第1行正交面 ' + token);
  }
  assert.match(c, /左侧[^。；]*车头(朝|向)右/, label + ' 左侧车头朝右');
  assert.match(c, /右侧[^。；]*车头(朝|向)左/, label + ' 右侧车头朝左');
  assert.match(c, /顶视[^。；]*车头(朝|向)右/, label + ' 顶视车头朝右');
  assert.match(c, /底视[^。；]*车头(朝|向)右/, label + ' 底视车头朝右');
  for (const token of ['右前上', '左后下', '右中上', '左中下', '中前上', '中后下']) {
    assert.ok(c.includes(token), label + ' 含第2行斜视 ' + token);
  }
  assert.ok(c.includes('35°'), label + ' 斜视俯仰约35°');
  assert.match(c, /中[^。；]{0,12}0/, label + ' 中表示坐标0');
  for (const token of ['原位拆盖俯视', '整机爆炸', '大部件装配', '承载底架', '外壳内侧', '接口紧固特写']) {
    assert.ok(c.includes(token), label + ' 含第3行装配 ' + token);
  }
  assert.match(c, /纵剖[^。；]*从左看/, label + ' 第4行纵剖从左看');
  assert.match(c, /横剖[^。；]*从前看/, label + ' 第4行横剖从前看');
  for (const token of ['驱动与接地', '工作机构正面', '传动轴特写', '关键运动件特写']) {
    assert.ok(c.includes(token), label + ' 含第4行机械 ' + token);
  }
  for (const color of ['红', '绿', '蓝']) {
    for (const position of ['右上', '左下']) {
      assert.match(c, new RegExp(color + '[^。；]{0,6}' + position), label + ' 含换肤 ' + color + position);
    }
  }
  assert.match(c, /RGB/i, label + ' 含 RGB 换肤说明');
  assert.ok(c.includes('外壳颜色'), label + ' 说明仅改变外壳颜色');
  assert.match(c, /(不计|不进入|不算|不参与)[^。；]{0,4}几何/, label + ' 换肤不计几何');
  for (const token of ['24格', '4列×6行', '3328×5120', '竖版', '九格', '绕X', '绕Y', '绕Z', '14个相机方位', '14个角']) {
    assert.equal(c.includes(token), false, label + ' 不残留旧规格 ' + token);
  }
  assert.doesNotMatch(c, /14(个|角)|魔方6面/, label + ' 不残留旧相机布局');
}

let bundlePromise: ReturnType<typeof build> | undefined;
function fixtureBundle() {
  bundlePromise ??= build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false, envFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false,
      lib: { entry, name: 'PropReconUi', formats: ['iife'] },
    },
    plugins: [{
      name: 'prop-recon-ui',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import './studio.css';
        import './v5.css';
        import { AssetLibrary } from './AssetLibrary';
        (window as any).previewModel = async (canvas: HTMLCanvasElement, spec: unknown) => {
          (window as any).__previews = [...((window as any).__previews || []), { spec, width: canvas.width, height: canvas.height }];
          const ctx = canvas.getContext('2d');
          if (ctx) { ctx.fillStyle = '#f1f2f3'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
        };
        createRoot(document.querySelector('#root')!).render(<main style={{ padding: 20 }}><AssetLibrary /></main>);
      ` : null,
    }],
  });
  return bundlePromise;
}

async function loadPage(initialAssets: Record<string, unknown>[]) {
  const built = await fixtureBundle();
  const bundle = Array.isArray(built) ? built[0] : built;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(8000);
  const errors: Error[] = [];
  const consoleErrors: string[] = [];
  const externalRequests: string[] = [];
  const unknownRequests: string[] = [];
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  let assets = initialAssets;
  let revision = 1;
  const state = {
    statusMode: 'ok' as 'ok' | 'fail',
    reconMode: 'ok' as 'ok' | 'fail' | 'hold',
    imageMode: 'ok' as 'ok' | 'fail',
    importDelay: false,
  };
  const frontId = '1'.repeat(64);
  const frontAltId = '4'.repeat(64);
  const leftId = '2'.repeat(64);
  const backId = '3'.repeat(64);
  const sheetId = 'd'.repeat(64);
  const sheetLocalId = '9'.repeat(64);
  const resultSrc = 'e'.repeat(64);
  const rebuiltSrc = 'f'.repeat(64);
  const imports: string[] = [];

  page.on('pageerror', error => errors.push(error));
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  await page.route('**/*', async route => {
    const url = route.request().url();
    if (!url.startsWith('http://localhost/')) {
      externalRequests.push(url);
      return route.abort();
    }
    const path = url.slice('http://localhost'.length);
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (path === '/media/import' && route.request().method() === 'POST') {
      const body = route.request().postDataBuffer()?.toString('utf8') ?? '';
      const id = body.includes('SHEETLOCAL') ? sheetLocalId
        : body.includes('FRONT_ALT') ? frontAltId
        : body.includes('FRONT') ? frontId
          : body.includes('LEFT') ? leftId
            : body.includes('BACK') ? backId : '';
      if (!id) return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: '测试图片缺少标记' }) });
      if (state.importDelay) await new Promise(resolve => setTimeout(resolve, 350));
      imports.push(id);
      try {
        return await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ image: { id, model: 'local' } }) });
      } catch {
        return undefined;
      }
    }
    if (path.startsWith('/media/') && path.endsWith('.jpg')) {
      return route.fulfill({ contentType: 'image/png', body: TINY_PNG });
    }
    unknownRequests.push(url);
    return route.abort();
  });
  await page.routeWebSocket('**/*', socket => socket.onMessage(message => {
    const { id, method, params } = JSON.parse(String(message)) as { id: number; method: string; params: Record<string, unknown> };
    requests.push({ method, params });
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    const fail = (text: string) => socket.send(JSON.stringify({ id, ok: false, error: { code: 'TEST', message: text } }));
    if (method === 'library.list.all') return reply({ revision, assets });
    if (method === 'model.list.all' || method === 'audio.list.all') return reply({ revision: 1, assets: [] });
    if (method === 'workspace.list.all') return reply({ revision: 0, items: [] });
    if (method === 'tripo.status') return reply({ configured: false, region: 'ov' });
    if (method === 'model.reconstruct.status') {
      if (state.statusMode === 'fail') return fail('本机求解器离线');
      return reply({ engines: {
        'pixal3d-mv': { available: false, reason: '未找到本机 Pixal3D 源码' },
        'hunyuan3d-2mv': { available: true },
        'visual-hull': { available: true },
      } });
    }
    if (method === 'model.reconstruct.one') {
      if (state.reconMode === 'hold') return;
      if (state.reconMode === 'fail') return fail('本机轮廓求交脚本返回非零');
      return reply({
        src: resultSrc, engine: 'visual-hull', triangles: 23456,
        iou: { front: 0.912, left: 0.834, back: 0.781 },
        warnings: [
          '视觉壳由三视图剪影交集求得，凹面、遮挡与不可见细节会被高估或丢失。',
          '结果为静态网格；面数或文件可读不等于三视图还原通过，请结合 IoU 与人工复核。',
          'IoU 仅基于正面/左侧/背面正交剪影回投，未覆盖右侧、底面与遮挡内部，不构成全几何验证。',
          '轮廓自相交已修正',
        ],
      });
    }
    if (method === 'media.image.generate') {
      if (state.imageMode === 'fail') return fail('生图服务离线');
      return reply({ id: sheetId, model: 'local', prompt: String(params.prompt || '') });
    }
    if (method === 'model.generate.one') {
      return reply({
        parts: [{ name: 'body', shape: 'cylinder', color: '#b06a2c', position: [0, 0, 0], size: [0.2, 0.5, 0.2], rotation: [0, 0, 0] }],
      });
    }
    if (method === 'scene.build.one') return reply({ src: rebuiltSrc });
    if (method === 'model.save.one') return reply({ revision: 2, assets: [params.asset] });
    if (method === 'library.save.one') {
      const asset = params.asset as Record<string, unknown>;
      const index = assets.findIndex(a => a.id === asset.id);
      assets = index >= 0 ? assets.map(a => a.id === asset.id ? asset : a) : [...assets, asset];
      revision += 1;
      return reply({ revision, assets });
    }
    return fail('意外调用 ' + method);
  }));
  await page.goto('http://localhost/');
  for (const chunk of bundle.output) {
    if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
    else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
  }
  return {
    browser, page, requests, errors, consoleErrors, externalRequests, unknownRequests, imports,
    get assets() { return assets; }, state, ids: { frontId, frontAltId, leftId, backId, sheetId, sheetLocalId, resultSrc, rebuiltSrc },
  };
}

async function waitStatusReady(page: import('playwright-core').Page) {
  await page.locator('select[name="reconEngine"] option[value="hunyuan3d-2mv"]').waitFor({ state: 'attached' });
}

/** 旧三张/旧单排/模型投影回测入口必须全部不存在。 */
async function assertLegacyEntriesGone(page: import('playwright-core').Page) {
  const panel = page.locator('.propRecon');
  assert.equal(await panel.locator('input[type="radio"]').count(), 0, '不再有手选三张/旧图单选');
  assert.equal(await panel.locator('input[type="file"]').count(), 0, '面板内不再有手选文件入口');
  for (const name of ['从当前模型提取校验图', '生图生成道具三视图', '用作三视图', '撤回三视图标记']) {
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, '旧入口不存在：' + name);
  }
  const text = await panel.innerText();
  assert.doesNotMatch(text, /本机三视图重建|手选三张|三视图格式说明|提取校验图/);
}

async function layoutAudit(page: import('playwright-core').Page, shotSuffix?: string) {
  const audit = await page.evaluate(() => {
    const dialog = document.querySelector('dialog.assetForm') as HTMLElement | null;
    const panel = document.querySelector('.propRecon') as HTMLElement | null;
    const views = document.querySelector('.propReconViews') as HTMLElement | null;
    const offenders = panel ? [...panel.querySelectorAll('*')].filter(el => {
      // i 图标按钮的 ::after 扩大点击热区不构成可见溢出；面板滚动条仍由 scrollWidth/clientWidth 检查。
      if (el.closest('.infoHint')) return false;
      if (el.tagName === 'LEGEND' && el.querySelector('.infoHint')) return false;
      return el.scrollWidth > el.clientWidth + 1;
    }).map(el => ({ tag: el.tagName, cls: String(el.className), sw: el.scrollWidth, cw: el.clientWidth })) : [];
    const figures = [...document.querySelectorAll('.propReconCompare > figure')].map(el => {
      const r = el.getBoundingClientRect();
      return { top: r.top, width: r.width, height: r.height };
    });
    return {
      doc: document.documentElement.scrollWidth, win: window.innerWidth,
      dialogScroll: dialog?.scrollWidth ?? 0, dialogClient: dialog?.clientWidth ?? 0,
      panelScroll: panel?.scrollWidth ?? 0, panelClient: panel?.clientWidth ?? 0,
      hasViews: !!views, viewsWidth: views?.getBoundingClientRect().width ?? 0,
      panelText: panel?.innerText ?? '', offenders, figures,
    };
  });
  assert.ok(audit.doc <= audit.win, '页面无水平溢出 ' + JSON.stringify(audit));
  assert.ok(audit.dialogScroll <= audit.dialogClient + 1, '弹窗无水平溢出 ' + JSON.stringify(audit));
  assert.ok(audit.panelScroll <= audit.panelClient + 1, '重建面板无水平溢出 ' + JSON.stringify(audit));
  assert.ok(audit.offenders.length === 0, '面板内无滚动溢出 ' + JSON.stringify(audit.offenders));
  assert.ok(audit.hasViews && audit.viewsWidth > 120, '保留 .propReconViews 容器 ' + JSON.stringify(audit));
  assert.doesNotMatch(audit.panelText, /sha256|Python|RPC|\/media\/import|\.jpg\b/i, '面板不应展示调试路径/哈希/脚本细节');
  if (shotSuffix && process.env.VMAKER_SHOTS) await page.screenshot({ path: process.env.VMAKER_SHOTS + '-' + shotSuffix + '.png' });
  return audit;
}

async function openPanel(page: import('playwright-core').Page) {
  await page.locator('.propRecon > summary').click();
  await waitStatusReady(page);
}

test('结构稿建模：紧凑面板、30 格稿唯一输入、引擎可用性、失败与停止、候选失效、显式采用保存来源、重开恢复、390 无溢出', {
  skip: !existsSync(chrome),
}, async () => {
  const propId = '11111111-1111-4111-8111-111111111111';
  const portraitId = 'a'.repeat(64);
  const originalModel = 'b'.repeat(64);
  const baseAsset = {
    id: propId, kind: 'character', name: '复古麦克风', description: '黄铜舞台麦克风', model: 'rock', color: '#b06a2c',
    series: '巡演', portrait: { id: portraitId, model: 'ai', brief: '黄铜复古舞台麦克风' }, modelSrc: originalModel,
    detail: 'high', assetRole: 'prop', heightM: 0.9, voice: 'female-shaonv', speed: 1.1,
  };
  const ctx = await loadPage([baseAsset]);
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests, state, ids } = ctx;
  try {
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const saves = () => requests.filter(r => r.method === 'library.save.one').map(r => r.params.asset as Record<string, unknown>);
    await button('编辑道具').click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    assert.equal(requests.some(r => r.method === 'model.reconstruct.status'), false, '未展开面板不预检、不产生额外请求');

    const panel = page.locator('.propRecon');
    const summary = page.locator('.propRecon > summary');
    assert.match(await summary.innerText(), /结构稿建模/);
    await summary.click();
    await waitStatusReady(page);
    assert.ok((await panel.innerText()).includes('静态外形，不含动作'), '静态无动作标签直显');
    assert.ok(requests.some(r => r.method === 'model.reconstruct.status'));
    const engineSelect = page.locator('select[name="reconEngine"]');
    const optionTexts = await engineSelect.locator('option').allTextContents();
    assert.ok(optionTexts.some(t => /混元 3D 2mv · 可用/.test(t)), JSON.stringify(optionTexts));
    assert.ok(optionTexts.some(t => /Pixal3D MV · 不可用/.test(t)), JSON.stringify(optionTexts));
    assert.ok(optionTexts.some(t => /轮廓求交（visual-hull） · 可用/.test(t)), JSON.stringify(optionTexts));
    await engineSelect.selectOption('pixal3d-mv');
    await page.getByText(/不可用：未找到本机 Pixal3D 源码/).waitFor();
    assert.equal(await page.getByText(/未找到本机 Pixal3D 源码/).count(), 1, '不可用原因只显示所选一次');
    assert.equal(await panel.locator('.propReconEngines').count(), 0);
    assert.equal(await button('开始本机重建').isDisabled(), true);

    // 旧单张/旧三视图不是合法输入：明确提示重新生成或导入 30 格稿，旧入口全部不存在。
    await assertLegacyEntriesGone(page);
    const panelTextBefore = await panel.innerText();
    assert.match(panelTextBefore, /当前参考图不是\s*30\s*格结构设计稿[^。]*重新生成或导入/);
    assert.equal(panelTextBefore.includes('24 格'), false, '旧稿提示不残留 24 格');
    assert.equal(await panel.locator('.propReconSheet').count(), 0);
    assert.equal(await panel.locator('img').count(), 0, '未确认 30 格稿不显示为已用来源');

    // 版式说明收在 i 中，不直显。
    const hiddenLayoutTokens = ['横版白底', '6列×5行', '右前上', '左后下', '右中上', '左中下', '中前上', '中后下', '原位拆盖俯视', '整机爆炸', '大部件装配', '承载底架', '外壳内侧', '接口紧固特写', '纵剖', '横剖', '驱动与接地', '工作机构正面', '传动轴特写', '关键运动件特写', '红色右上', 'RGB'];
    const panelTextCompact = compact(panelTextBefore);
    for (const token of hiddenLayoutTokens) assert.equal(panelTextCompact.includes(token), false, '说明不直显：' + token);
    await button('设计稿格式说明').click();
    const formatPanel = page.locator('.infoHintPanel:visible').filter({ hasText: /30\s*格/ }).first();
    await formatPanel.waitFor({ state: 'visible' });
    assertNewSheetLayout(await formatPanel.innerText(), '设计稿格式说明');
    await page.keyboard.press('Escape');
    await formatPanel.waitFor({ state: 'hidden' });

    // 上方确认生成 30 格结构设计稿后即成为唯一来源。
    await button('生成结构设计稿').click();
    await button('确认并开始').click();
    await page.locator('.assetVisualPreview img[src$="/media/' + ids.sheetId + '.jpg"]').waitFor();
    await page.getByAltText(/结构设计稿（\s*30\s*格\s*）/).waitFor();
    assert.match(await panel.innerText(), /图源：结构设计稿/);
    await layoutAudit(page, 'desktop-sheet');

    await engineSelect.selectOption('hunyuan3d-2mv');

    // 失败不覆盖原资产：保持 sheet 请求也收到失败，不产生候选、不写库。
    state.reconMode = 'fail';
    await button('开始本机重建').click();
    await page.getByRole('alert').filter({ hasText: /本机重建失败：本机轮廓求交脚本返回非零/ }).waitFor();
    assert.equal(await page.getByText('候选结果（尚未保存）').count(), 0);
    assert.equal(saves().length, 0);
    const failedReq = requests.filter(r => r.method === 'model.reconstruct.one').at(-1)!.params;
    assert.deepEqual(failedReq, { engine: 'hunyuan3d-2mv', detail: 'high', heightM: 0.9, views: { sheet: ids.sheetId } });

    // 停止可取消：请求挂起时点击停止，不产生候选、不写库、busy 清除。
    state.reconMode = 'hold';
    await button('开始本机重建').click();
    await button('停止本机重建').waitFor();
    await button('停止本机重建').click();
    await page.getByText('已停止本机重建，未改动原资产。').waitFor();
    assert.equal(await page.getByText('候选结果（尚未保存）').count(), 0);
    assert.equal(saves().length, 0);
    await button('开始本机重建').waitFor();

    const detailSelect = page.getByLabel('3D 精细度', { exact: true });
    await engineSelect.selectOption('visual-hull');
    await detailSelect.selectOption('ultra');
    state.reconMode = 'ok';
    await button('开始本机重建').click();
    await page.getByText('候选结果（尚未保存）').waitFor();
    const okReq = requests.filter(r => r.method === 'model.reconstruct.one').at(-1)!.params;
    assert.deepEqual(okReq, {
      engine: 'visual-hull', detail: 'ultra', heightM: 0.9,
      views: { sheet: ids.sheetId },
    });

    // 候选面板：原图与 GLB 同屏对比、三向 IoU、警告、静态说明；不显示媒体哈希。
    await page.locator('.propReconResult .modelPreview canvas').scrollIntoViewIfNeeded();
    await page.waitForFunction((expected: string) => ((window as any).__previews || []).some((item: any) => item.spec?.base?.src === expected), ids.resultSrc);
    const resultText = await page.locator('.propReconResult').innerText();
    assert.match(resultText, /23,456 面/);
    assert.match(resultText, /91\.2%（0\.912）/);
    assert.match(resultText, /83\.4%（0\.834）/);
    assert.match(resultText, /78\.1%（0\.781）/);
    assert.match(resultText, /轮廓自相交已修正/);
    assert.match(resultText, /静态模型，无自动运动绑定/);
    assert.ok(!resultText.includes('视觉壳由三视图剪影交集求得'), '无条件泛化提示不直显');
    assert.ok(!resultText.includes('面数或文件可读不等于三视图还原通过'), '静态说明不重复直显');
    assert.ok(!resultText.includes('不构成全几何验证'), 'IoU 说明不重复直显');
    const result = page.locator('.propReconResult');
    await result.getByRole('button', { name: '三角面指标说明', exact: true }).click();
    const triPanel = page.locator('.infoHintPanel:visible').filter({ hasText: '不能凭面数认定还原通过' });
    await triPanel.waitFor({ state: 'visible' });
    assert.match(await triPanel.innerText(), /不能凭面数认定还原通过/);
    await page.keyboard.press('Escape');
    await result.getByRole('button', { name: '三向 IoU 指标说明', exact: true }).click();
    const iouPanel = page.locator('.infoHintPanel:visible').filter({ hasText: '不构成全几何验证' });
    await iouPanel.waitFor({ state: 'visible' });
    assert.match(await iouPanel.innerText(), /只覆盖这三个视角的轮廓/);
    const iouHead = await result.evaluate((root) => {
      const head = [...root.querySelectorAll('.propReconMetricHead')].find(el => el.textContent?.includes('三向 IoU'));
      const labelBox = head?.getBoundingClientRect();
      const hintBox = head?.querySelector('.infoHintButton')?.getBoundingClientRect();
      return labelBox && hintBox ? { top: labelBox.top, hintTop: hintBox.top, right: labelBox.right, hintRight: hintBox.right } : null;
    });
    assert.ok(iouHead && iouHead.hintTop >= iouHead.top - 2 && iouHead.hintTop <= iouHead.top + 24 && iouHead.hintRight <= iouHead.right + 1, '三向 IoU 与 i 图标同一行 ' + JSON.stringify(iouHead));
    await page.keyboard.press('Escape');
    await iouPanel.waitFor({ state: 'hidden' });
    assert.ok(!resultText.includes(ids.resultSrc.slice(0, 10)), '结果区不显示模型哈希');
    await page.getByAltText(/本次求解原图：结构设计稿（\s*30\s*格\s*）/).waitFor();
    const download = page.getByRole('link', { name: '下载新 GLB 核对' });
    assert.equal(await download.getAttribute('href'), '/models/' + ids.resultSrc + '.glb');
    assert.equal(saves().length, 0, '候选未采用前不写素材库');
    const compare = await page.evaluate(() => [...document.querySelectorAll('.propReconCompare > figure')].map(el => {
      const r = el.getBoundingClientRect();
      return { top: r.top, width: r.width, height: r.height };
    }));
    assert.equal(compare.length, 2);
    assert.ok(compare[0]!.width > 100 && compare[1]!.width > 100 && Math.abs(compare[0]!.top - compare[1]!.top) < 8, '原图与新 GLB 同屏并排 ' + JSON.stringify(compare));

    // 切换引擎/精度/高度后旧候选立即失效，不可采用。
    await engineSelect.selectOption('hunyuan3d-2mv');
    await page.getByText('参数已变更，请重新求解。').waitFor();
    assert.equal(await page.locator('.propReconResult').count(), 0, '切换引擎后候选失效');
    await engineSelect.selectOption('visual-hull');
    await button('开始本机重建').click();
    await page.getByText('候选结果（尚未保存）').waitFor();
    await detailSelect.selectOption('high');
    await page.waitForFunction(() => !document.querySelector('.propReconResult'));
    assert.equal(await page.locator('.propReconResult').count(), 0, '改精度后候选失效');
    await detailSelect.selectOption('ultra');
    await button('开始本机重建').click();
    await page.getByText('候选结果（尚未保存）').waitFor();
    const heightInput = page.locator('input[name="reconHeight"]');
    await heightInput.fill('0.95');
    await page.waitForFunction(() => !document.querySelector('.propReconResult'));
    assert.equal(await page.locator('.propReconResult').count(), 0, '改高度后候选失效');
    await heightInput.fill('0.9');
    await button('开始本机重建').click();
    await page.getByText('候选结果（尚未保存）').waitFor();
    await page.locator('.propReconResult').scrollIntoViewIfNeeded();
    if (process.env.VMAKER_SHOTS) await page.screenshot({ path: process.env.VMAKER_SHOTS + '-desktop-result.png' });

    // 390×844 手机：无水平溢出、容器保留、底部保存按钮保持可见不截断。
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(60);
    await page.locator('.propReconResult').scrollIntoViewIfNeeded();
    await layoutAudit(page, 'mobile');
    const saveBox = await button('保存道具').boundingBox();
    assert.ok(saveBox && saveBox.y >= 0 && saveBox.y + saveBox.height <= 844 + 0.5, '底部保存按钮未被裁切 ' + JSON.stringify(saveBox));
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(60);

    // 显式采用 + 显式保存才写入素材库，保留原字段并保存来源数据。
    await button('采用为道具模型（保存后生效）').click();
    await page.getByText(/已采用该候选模型/).waitFor();
    assert.equal(saves().length, 0, '仅采用但未点保存仍不写库');
    await button('保存道具').click();
    for (let i = 0; i < 60 && saves().length < 1; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(saves().length, 1);
    const saved = saves()[0]!;
    assert.equal(saved.id, propId);
    assert.equal(saved.name, '复古麦克风');
    assert.equal(saved.modelSrc, ids.resultSrc);
    assert.equal(saved.detail, 'ultra');
    assert.equal(saved.assetRole, 'prop');
    assert.equal(saved.heightM, 0.9);
    assert.equal(saved.series, '巡演');
    assert.equal(saved.voice, 'female-shaonv');
    assert.equal(saved.speed, 1.1);
    assert.equal(saved.design, undefined, '道具不得写入人物 design 字段');
    assert.equal((saved.portrait as Record<string, unknown>).id, ids.sheetId, '结构设计稿作为 portrait');
    assert.deepEqual(saved.propReconstruction, {
      views: { sheet: ids.sheetId },
      detail: 'ultra',
      result: {
        src: ids.resultSrc, engine: 'visual-hull', triangles: 23456,
        iou: { front: 0.912, left: 0.834, back: 0.781 },
        warnings: [
          '视觉壳由三视图剪影交集求得，凹面、遮挡与不可见细节会被高估或丢失。',
          '结果为静态网格；面数或文件可读不等于三视图还原通过，请结合 IoU 与人工复核。',
          'IoU 仅基于正面/左侧/背面正交剪影回投，未覆盖右侧、底面与遮挡内部，不构成全几何验证。',
          '轮廓自相交已修正',
        ],
      },
    });

    // 重开编辑：结构设计稿来源自动恢复，旧入口不存在。
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await button('编辑道具').click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await openPanel(page);
    await page.getByAltText(/结构设计稿（\s*30\s*格\s*）/).waitFor();
    assert.match(await panel.innerText(), /图源：结构设计稿/);
    await assertLegacyEntriesGone(page);
    await button('取消').click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });

    const methods = requests.map(r => r.method);
    assert.equal(methods.includes('model.generate.one'), false);
    assert.equal(methods.includes('scene.build.one'), false);
    assert.equal(methods.includes('tripo.create'), false);
    assert.equal(methods.includes('project.save.one'), false);
    assert.equal(unknownRequests.length, 0, '未请求无关本地资源 ' + unknownRequests.join(','));
    assert.deepEqual(externalRequests, [], '无外部网络请求');
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await ctx.browser.close();
  }
});

test('新建道具：无图提示生成或选择 30 格稿、旧入口不存在、校验、上传中止保留原图、确认后保存来源并重开恢复', {
  skip: !existsSync(chrome),
}, async () => {
  const ctx = await loadPage([]);
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests, imports, state, ids } = ctx;
  try {
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const saves = () => requests.filter(r => r.method === 'library.save.one').map(r => r.params.asset as Record<string, unknown>);
    await button('新建道具').waitFor();
    const names = await page.locator('.assetTools button').allTextContents();
    const personIdx = names.findIndex(t => t.includes('新建人物'));
    const propIdx = names.findIndex(t => t.includes('新建道具'));
    assert.ok(personIdx >= 0 && propIdx === personIdx + 1, '人物分类紧邻新建人物出现新建道具: ' + JSON.stringify(names));
    await button('新建道具').click();
    await page.getByRole('heading', { name: '新建道具' }).waitFor();
    const panel = page.locator('.propRecon');
    assert.equal(await panel.count(), 1, '新建道具无图也显示结构稿建模面板');
    await openPanel(page);
    await assertLegacyEntriesGone(page);
    assert.match(await panel.innerText(), /无结构设计稿：请先在上方生成或选择一张\s*30\s*格结构设计稿/);
    assert.equal(await panel.locator('.propReconSheet').count(), 0);
    assert.equal(await button('开始本机重建').isDisabled(), true);
    const heightInput = page.locator('input[name="reconHeight"]');
    assert.equal(await heightInput.inputValue(), '1', '高度默认 1 米');

    await page.getByLabel('道具名称').fill('   ');
    await button('保存道具').click();
    await page.getByText('请填写道具名称（1 到 14 字）').waitFor();
    await page.getByLabel('道具名称').fill('长柄扫把');
    await heightInput.fill('');
    await button('保存道具').click();
    await page.getByText('请填写道具高度（0.05 到 5 米）').waitFor();
    await heightInput.fill('9');
    await button('保存道具').click();
    await page.getByText('高度需在 0.05 到 5 米之间').waitFor();
    await heightInput.fill('1.2');

    // 文字卡片模式也要求描述合法；切回参考图模式仍只接受 30 格结构设计稿。
    await page.getByRole('button', { name: '文字卡片', exact: true }).click();
    await button('保存道具').click();
    await page.getByText('请填写道具简短描述（1 到 46 字）').waitFor();
    await page.getByRole('button', { name: '道具参考图', exact: true }).click();
    if (await page.locator('select[name="reconEngine"]').count() === 0) await openPanel(page);
    else await waitStatusReady(page);

    // 导入参考图：默认未标记，显式确认后成为结构设计稿。
    await page.locator('input[id$="upload"]').setInputFiles({ name: 'nine-grid.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('SHEETLOCAL') });
    await page.locator('.assetVisualPreview img[src$="/media/' + ids.sheetLocalId + '.jpg"]').waitFor();
    await page.getByLabel('道具名称').fill('长柄扫把');

    // 上传的图默认未标记；显式确认后才成为结构设计稿。
    await page.getByText(/道具参考图（未标记结构设计稿）/).waitFor();
    assert.match(await panel.innerText(), /不是\s*30\s*格结构设计稿/);
    await button('用作结构设计稿').click();
    await page.getByText(/结构设计稿 · 自动跨镜锁定/).waitFor();
    await page.getByAltText(/结构设计稿（\s*30\s*格\s*）/).waitFor();

    await page.getByLabel('高度（米）').fill('1.2');
    await button('保存道具').click();
    for (let i = 0; i < 60 && saves().length < 1; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(saves().length, 1);
    const created = saves()[0]!;
    assert.equal(created.kind, 'character');
    assert.equal(created.assetRole, 'prop');
    assert.equal(created.name, '长柄扫把');
    assert.equal(created.heightM, 1.2);
    assert.ok(typeof created.description === 'string' && created.description.length > 0, '描述已由上传流程补齐');
    assert.equal(created.modelSrc, undefined);
    assert.equal(created.design, undefined);
    assert.equal((created.portrait as Record<string, unknown>).id, ids.sheetLocalId);
    assert.equal((created.portrait as Record<string, unknown>).model, 'local');
    assert.deepEqual(created.propReconstruction, {
      views: { sheet: ids.sheetLocalId },
      detail: 'medium',
    });
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await page.getByText(/本地道具参考图 · 可作道具参考图 · 高度 1.2 米/).waitFor();

    // 重开恢复结构设计稿来源；求解中关闭不残留 busy，原资产未被改动。
    await button('编辑道具').click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await openPanel(page);
    await page.getByAltText(/结构设计稿（\s*30\s*格\s*）/).waitFor();
    assert.equal(await page.locator('input[name="reconHeight"]').inputValue(), '1.2');
    await page.locator('select[name="reconEngine"]').selectOption('visual-hull');
    state.reconMode = 'hold';
    await page.getByRole('button', { name: '开始本机重建', exact: true }).click();
    await button('停止本机重建').waitFor();
    await button('取消').click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(saves().length, 1, '取消关闭不写库');
    await button('编辑道具').click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    assert.equal(await button('保存道具').isEnabled(), true, '关闭后不残留 busy');
    assert.equal(await button('停止本机重建').count(), 0);
    await button('取消').click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.ok(imports.length >= 1);

    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await ctx.browser.close();
  }
});

test('本地参考图默认不标记结构设计稿；可显式用作结构设计稿、求解失败不改原资产、可撤回并保存来源', {
  skip: !existsSync(chrome),
}, async () => {
  const propId = '66666666-6666-4666-8666-666666666666';
  const originalModel = 'b'.repeat(64);
  const baseAsset = {
    id: propId, kind: 'character', name: '30 格本地道具', description: '本地30 格图', model: 'rock', color: '#445566',
    portrait: { id: 'c'.repeat(64), model: 'local', brief: '本地30 格图' },
    assetRole: 'prop', heightM: 0.9, detail: 'high', modelSrc: originalModel,
  };
  const ctx = await loadPage([baseAsset]);
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests, state, ids } = ctx;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const saves = () => requests.filter(r => r.method === 'library.save.one').map(r => r.params.asset as Record<string, unknown>);
  try {
    await button('编辑道具').click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await openPanel(page);
    const panel = page.locator('.propRecon');
    await assertLegacyEntriesGone(page);
    assert.match(await panel.innerText(), /当前参考图不是\s*30\s*格结构设计稿/);
    assert.equal(await page.getByRole('button', { name: '用作结构设计稿', exact: true }).count(), 1);

    // 上传本地参考图：默认未标记，不自动成为结构设计稿。
    await page.locator('input[id$="upload"]').setInputFiles({
      name: 'nine-grid.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('SHEETLOCAL'),
    });
    await page.locator('.assetVisualPreview img[src$="/media/' + ids.sheetLocalId + '.jpg"]').waitFor();
    await page.getByText(/当前参考图不是\s*30\s*格结构设计稿/).first().waitFor();
    await page.getByText(/道具参考图（未标记结构设计稿）/).waitFor();
    assert.equal(await button('用作结构设计稿').count(), 1);
    assert.equal(await panel.locator('.propReconSheet').count(), 0);

    // 用户明确点击即视作确认，不弹额外确认框。
    await button('用作结构设计稿').click();
    assert.equal(await page.getByRole('group', { name: '调用前确认' }).count(), 0, '不出现额外确认弹框');
    await page.getByText(/结构设计稿 · 自动跨镜锁定/).waitFor();
    await page.getByAltText(/结构设计稿（\s*30\s*格\s*）/).waitFor();
    assert.match(await panel.innerText(), /图源：结构设计稿/);
    await page.locator('select[name="reconEngine"]').selectOption('visual-hull');

    // 求解器拒绝（失败）：显示真实错误、不改原资产、不生成候选、不写素材库。
    state.reconMode = 'fail';
    await button('开始本机重建').click();
    await page.getByRole('alert').filter({ hasText: /本机重建失败/ }).waitFor();
    assert.equal(saves().length, 0, '失败不写素材库');
    assert.equal(await page.getByText('候选结果（尚未保存）').count(), 0);
    const failedReq = requests.filter(r => r.method === 'model.reconstruct.one').at(-1)!.params;
    assert.deepEqual(failedReq, {
      engine: 'visual-hull', detail: 'high', heightM: 0.9, views: { sheet: ids.sheetLocalId },
    });
    assert.equal(ctx.assets[0]!.modelSrc, originalModel, '原资产模型未被改动');

    // 可撤回结构稿标记，恢复默认未标记状态，面板回到旧图提示。
    await button('撤回结构稿标记').click();
    await page.getByText(/道具参考图（未标记结构设计稿）/).waitFor();
    assert.equal(await button('用作结构设计稿').count(), 1);
    assert.equal(await panel.locator('.propReconSheet').count(), 0);
    assert.match(await panel.innerText(), /当前参考图不是\s*30\s*格结构设计稿/);

    // 再次明确确认并保存结构设计稿来源，原模型保持不变。
    await button('用作结构设计稿').click();
    await page.getByAltText(/结构设计稿（\s*30\s*格\s*）/).waitFor();
    await button('保存道具').click();
    for (let i = 0; i < 60 && saves().length < 1; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(saves().length, 1);
    const saved = saves()[0]!;
    assert.equal(saved.modelSrc, originalModel);
    assert.equal(saved.detail, 'high');
    assert.deepEqual(saved.propReconstruction, { views: { sheet: ids.sheetLocalId }, detail: 'high' });
    await page.getByRole('dialog').waitFor({ state: 'detached' });

    // 重开恢复结构设计稿来源，无需再次确认，旧入口不存在。
    await button('编辑道具').click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await openPanel(page);
    await page.getByAltText(/结构设计稿（\s*30\s*格\s*）/).waitFor();
    assert.match(await panel.innerText(), /图源：结构设计稿/);
    assert.equal(await button('用作结构设计稿').count(), 0);
    await assertLegacyEntriesGone(page);

    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
  } finally {
    await ctx.browser.close();
  }
});

test('既有文字卡片与旧分图/旧单张资产可读可保存且旧数据不清除；采用后取消不保存；切回 code 重建清除静态指标且不写 design', {
  skip: !existsSync(chrome),
}, async () => {
  const cardId = '33333333-3333-4333-8333-333333333333';
  const staticId = '44444444-4444-4444-8444-444444444444';
  const legacyId = '77777777-7777-4777-8777-777777777777';
  const portraitId = 'c'.repeat(64);
  const staticModel = 'b'.repeat(64);
  const textCard = {
    id: cardId, kind: 'character', name: '文字扫把', description: '木柄扫把', model: 'rock', color: '#445566',
    assetRole: 'prop', heightM: 1,
  };
  const staticProp = {
    id: staticId, kind: 'character', name: '静态滚刷', description: '已解算滚刷', model: 'rock', color: '#445566',
    assetRole: 'prop', heightM: 1.4, detail: 'high',
    portrait: { id: portraitId, model: 'local' }, modelSrc: staticModel,
    propReconstruction: {
      views: { sheet: portraitId }, detail: 'high',
      result: { src: staticModel, engine: 'visual-hull', triangles: 1000, iou: { front: 0.9, left: 0.8, back: 0.85 }, warnings: ['静态网格'] },
    },
  };
  const legacyViews = { front: '1'.repeat(64), left: '2'.repeat(64), back: '3'.repeat(64) };
  const legacyProp = {
    id: legacyId, kind: 'character', name: '旧分图道具', description: '旧三张历史', model: 'rock', color: '#445566',
    assetRole: 'prop', heightM: 1, detail: 'high', modelSrc: staticModel,
    portrait: { id: legacyViews.front, model: 'local' },
    propReconstruction: {
      views: legacyViews, detail: 'high',
      result: { src: staticModel, engine: 'visual-hull', triangles: 900, iou: { front: 0.8, left: 0.7, back: 0.75 }, warnings: ['旧结果'] },
    },
  };
  const ctx = await loadPage([textCard, staticProp, legacyProp]);
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests, state, ids } = ctx;
  const card = (name: string) => page.locator('.assetGrid article').filter({ hasText: name });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const saves = () => requests.filter(r => r.method === 'library.save.one').map(r => r.params.asset as Record<string, unknown>);
  try {
    // 文字卡片道具可编辑。
    await card('文字扫把').getByRole('button', { name: '编辑道具', exact: true }).click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await button('文字卡片').click();
    await page.getByLabel('道具简短描述').fill('木柄扫把改');
    await button('保存道具').click();
    for (let i = 0; i < 60 && saves().length < 1; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(saves().length, 1);
    assert.equal(saves()[0]!.description, '木柄扫把改');
    assert.equal(saves()[0]!.assetRole, 'prop');
    assert.equal(saves()[0]!.design, undefined);
    assert.equal(saves()[0]!.propReconstruction, undefined);
    await page.getByRole('dialog').waitFor({ state: 'detached' });

    // 旧分图资产可读可保存，旧 views 与结果不被清除，且不被当作新求解输入。
    await card('旧分图道具').getByRole('button', { name: '编辑道具', exact: true }).click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await openPanel(page);
    const panel = page.locator('.propRecon');
    await assertLegacyEntriesGone(page);
    assert.match(await panel.innerText(), /当前参考图不是\s*30\s*格结构设计稿/);
    assert.equal(await panel.locator('.propReconSheet').count(), 0);
    assert.equal(await button('开始本机重建').isDisabled(), true, '旧分图不能直接求解');
    await page.getByLabel('道具名称').fill('旧分图道具改');
    await button('保存道具').click();
    for (let i = 0; i < 60 && saves().length < 2; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(saves().length, 2);
    const legacySaved = saves()[1]!;
    assert.equal(legacySaved.name, '旧分图道具改');
    assert.deepEqual(legacySaved.propReconstruction, legacyProp.propReconstruction, '旧三张来源与旧结果原样保留');
    await page.getByRole('dialog').waitFor({ state: 'detached' });

    // 静态道具：结构设计稿来源恢复；采用候选后取消不写入素材库。
    await card('静态滚刷').getByRole('button', { name: '编辑道具', exact: true }).click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await openPanel(page);
    await page.getByAltText(/结构设计稿（\s*30\s*格\s*）/).waitFor();
    await page.locator('select[name="reconEngine"]').selectOption('visual-hull');
    state.reconMode = 'ok';
    await button('开始本机重建').click();
    await page.getByText('候选结果（尚未保存）').waitFor();
    await button('采用为道具模型（保存后生效）').click();
    await page.getByText(/已采用该候选模型/).waitFor();
    await button('取消').click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(saves().length, 2, '采用后取消不写库');

    // 重开静态道具，切回 code 重建：保存新模型并清掉旧静态指标，不产生 design。
    await card('静态滚刷').getByRole('button', { name: '编辑道具', exact: true }).click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await page.locator('details.assetMore summary').filter({ hasText: '旁路' }).first().click();
    await button('重建 3D 道具').click();
    await page.getByText(/代码 \/ 对话模型生成 3D 几何规格/).waitFor();
    await button('确认并开始').click();
    await page.getByText(/3D 道具模型/).waitFor();
    await button('保存道具').click();
    for (let i = 0; i < 80 && saves().length < 3; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(saves().length, 3);
    const rebuilt = saves()[2]!;
    assert.equal(rebuilt.id, staticId);
    assert.equal(rebuilt.modelSrc, ids.rebuiltSrc);
    assert.equal(rebuilt.design, undefined, '切回 code 不残留伪造 design');
    assert.deepEqual(rebuilt.propReconstruction, { views: { sheet: portraitId }, detail: 'high' });
    assert.equal((rebuilt.propReconstruction as Record<string, unknown>).result, undefined);

    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await ctx.browser.close();
  }
});

test('本机引擎预检失败阻止启动并可重试；390 面板无溢出且保留容器', {
  skip: !existsSync(chrome),
}, async () => {
  const propId = '22222222-2222-4222-8222-222222222222';
  const baseAsset = {
    id: propId, kind: 'character', name: '旧单张道具', description: '单张参考图道具', model: 'rock', color: '#445566',
    portrait: { id: 'c'.repeat(64), model: 'local' }, assetRole: 'prop', heightM: 0.5,
  };
  const ctx = await loadPage([baseAsset]);
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests } = ctx;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    ctx.state.statusMode = 'fail';
    await page.getByRole('button', { name: '编辑道具', exact: true }).click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await page.locator('.propRecon > summary').click();
    await page.getByRole('alert').filter({ hasText: /引擎状态读取失败：本机求解器离线/ }).waitFor();
    const start = page.getByRole('button', { name: '开始本机重建', exact: true });
    assert.equal(await start.isDisabled(), true);
    assert.equal(requests.some(r => r.method === 'model.reconstruct.one'), false);
    assert.match(await page.locator('.propRecon').innerText(), /当前参考图不是\s*30\s*格结构设计稿/);
    await layoutAudit(page);

    ctx.state.statusMode = 'ok';
    await page.getByRole('button', { name: '重新检查', exact: true }).click();
    await waitStatusReady(page);
    assert.equal(await page.getByLabel('3D 精细度', { exact: true }).count(), 1);
    assert.equal(await start.isDisabled(), true, '恢复预检后仍需显式选择引擎与 30 格稿');
    await page.screenshot({ path: process.env.VMAKER_SHOTS ? process.env.VMAKER_SHOTS + '-mobile-fail.png' : undefined });
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
  } finally {
    await ctx.browser.close();
  }
});

test('提示信息 i 图标：点击打开、再点关闭、外部点击关闭、Esc 关闭说明且父层弹窗仍在', {
  skip: !existsSync(chrome),
}, async () => {
  const propId = '55555555-5555-4555-8555-555555555555';
  const baseAsset = {
    id: propId, kind: 'character', name: '说明测试道具', description: '说明测试', model: 'rock', color: '#445566',
    portrait: { id: 'c'.repeat(64), model: 'local' }, assetRole: 'prop', heightM: 1,
  };
  const ctx = await loadPage([baseAsset]);
  const { page, errors, consoleErrors, externalRequests, unknownRequests } = ctx;
  try {
    await page.getByRole('button', { name: '编辑道具', exact: true }).click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await page.locator('details.assetMore summary').filter({ hasText: '更多设定' }).first().click();
    const settingsHint = page.getByRole('button', { name: '道具填写说明', exact: true });
    const dialog = page.getByRole('dialog');

    // 默认收起，点击小圆圈 i 打开浮层。
    assert.equal(await settingsHint.getAttribute('aria-expanded'), 'false');
    await settingsHint.click();
    const settingsPanel = page.locator('#' + (await settingsHint.getAttribute('aria-controls')));
    await settingsPanel.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('button[aria-label="道具填写说明"]')?.getAttribute('aria-expanded') === 'true');
    assert.match(await settingsPanel.innerText(), /结构设计稿/);
    await settingsHint.click();
    await settingsPanel.waitFor({ state: 'hidden' });
    // 外部点击关闭。
    await settingsHint.click();
    await settingsPanel.waitFor({ state: 'visible' });
    await page.getByRole('heading', { name: '编辑道具' }).click();
    await settingsPanel.waitFor({ state: 'hidden' });
    // Esc 只关闭说明浮层，不关闭外层编辑弹窗。
    await settingsHint.click();
    await settingsPanel.waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await settingsPanel.waitFor({ state: 'hidden' });
    await dialog.waitFor({ state: 'visible' });
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    assert.equal(await dialog.count(), 1);

    // 结构稿面板图例旁的格式说明同样支持开关与 Esc，不关闭父层。
    await openPanel(page);
    const formatHint = page.getByRole('button', { name: '设计稿格式说明', exact: true });
    await formatHint.click();
    const formatPanel = page.locator('#' + (await formatHint.getAttribute('aria-controls')));
    await formatPanel.waitFor({ state: 'visible' });
    await formatHint.click();
    await formatPanel.waitFor({ state: 'hidden' });
    await formatHint.click();
    await formatPanel.waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await formatPanel.waitFor({ state: 'hidden' });
    await dialog.waitFor({ state: 'visible' });
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();

    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
  } finally {
    await ctx.browser.close();
  }
});

test('道具结构设计稿：同源确认与取消保留旧图、purpose=prop-structure 单次调用、自动作为 sheet、下载链接保存重开后仍在', {
  skip: !existsSync(chrome),
}, async () => {
  const propId = '66666666-6666-4666-8666-666666666666';
  const oldPortraitId = 'a'.repeat(64);
  const baseAsset = {
    id: propId, kind: 'character', name: '结构测试道具', description: '复古相机', model: 'rock', color: '#445566',
    portrait: { id: oldPortraitId, model: 'ai', brief: '黄铜复古相机，顶部快门按钮' },
    assetRole: 'prop', heightM: 0.9, detail: 'high',
  };
  const ctx = await loadPage([baseAsset]);
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests, ids } = ctx;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const saves = () => requests.filter(r => r.method === 'library.save.one').map(r => r.params.asset as Record<string, unknown>);
  const previewImg = () => page.locator('.assetVisualPreview img');
  const imageRequests = () => requests.filter(r => r.method === 'media.image.generate');
  try {
    await button('编辑道具').click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await previewImg().waitFor();
    assert.equal(await previewImg().getAttribute('src'), '/media/' + oldPortraitId + '.jpg');
    const initialDownload = page.locator('.assetSheetDownload a');
    assert.equal(await initialDownload.count(), 1);
    assert.equal(await initialDownload.getAttribute('href'), '/media/' + oldPortraitId + '.jpg');
    assert.doesNotMatch(compact(await initialDownload.innerText()), /5120×3328|3328×5120/);

    // 点击生成先弹确认，不自动调用；说明简短且下一步清晰，详细版式只在 i 中。
    await button('生成结构设计稿').click();
    const confirm = page.getByRole('group', { name: '调用前确认' });
    await confirm.waitFor();
    const confirmText = await confirm.innerText();
    assert.match(confirmText, /H3\s*Image\s*1\s*次/);
    assert.match(confirmText, /生图额度/);
    assert.doesNotMatch(compact(confirmText), /正交六面|斜视六图|装配六图|机械六图|换肤六图|原位拆盖|车头|俯视|绕XYZ|24格|4列×6行/);
    await confirm.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(imageRequests().length, 0, '取消确认不调用 H3 Image');
    assert.equal(await previewImg().getAttribute('src'), '/media/' + oldPortraitId + '.jpg', '取消保留旧图');
    assert.equal(await page.getByRole('group', { name: '调用前确认' }).count(), 0);

    // 详细版式放在 i 说明里。
    const genHintBtn = button('生成结构设计稿说明');
    await genHintBtn.click();
    const hint = page.locator('#' + (await genHintBtn.getAttribute('aria-controls')));
    await hint.waitFor({ state: 'visible' });
    const hintText = await hint.innerText();
    assertNewSheetLayout(hintText, '生成结构设计稿说明');
    await page.keyboard.press('Escape');
    await hint.waitFor({ state: 'hidden' });

    // 确认生成：恰好 1 次 media.image.generate，purpose=prop-structure，无参考图参数。
    await button('生成结构设计稿').click();
    await button('确认并开始').click();
    await page.locator('.assetVisualPreview img[src$="/media/' + ids.sheetId + '.jpg"]').waitFor();
    assert.equal(imageRequests().length, 1, 'H3 Image 只调用 1 次');
    const genParams = imageRequests()[0]!.params;
    assert.equal(genParams.purpose, 'prop-structure');
    assert.equal('reference' in genParams, false);
    assert.equal('characterReferences' in genParams, false);
    assert.equal('sceneReference' in genParams, false);
    const prompt = String(genParams.prompt);
    assertNewSheetLayout(prompt, '结构稿生图提示词');
    assert.ok(prompt.includes('高度 0.9 米'));
    assert.ok(prompt.includes('黄铜复古相机，顶部快门按钮'));

    const feedback = await page.getByRole('status').filter({ hasText: /结构设计稿/ }).innerText();
    assert.match(feedback, /H3\s*Image\s*1\s*次/);
    assert.match(feedback, /30\s*格结构设计稿/);
    const feedbackCompact = compact(feedback);
    for (const oldCopy of ['24格', '3328×5120', '4列×6行', '绕X', '绕Y', '绕Z']) {
      assert.equal(feedbackCompact.includes(oldCopy), false, '反馈不残留旧规格：' + oldCopy);
    }

    // 成功后自动作为结构设计稿来源，并出现全尺寸原图下载。
    const freshDownload = page.locator('.assetSheetDownload a');
    assert.equal(await freshDownload.count(), 1);
    assert.equal(await freshDownload.getAttribute('href'), '/media/' + ids.sheetId + '.jpg');
    assert.equal(await freshDownload.getAttribute('download'), 'prop-structure-' + ids.sheetId.slice(0, 8) + '.jpg');
    assert.ok(compact(await freshDownload.innerText()).includes('5120×3328'), '新原图下载展示 5120×3328');
    assert.equal(compact(await freshDownload.innerText()).includes('3328×5120'), false, '新原图下载不显示旧分辨率');
    await openPanel(page);
    await page.getByAltText(/结构设计稿（\s*30\s*格\s*）/).waitFor();
    assert.match(await page.locator('.propRecon').innerText(), /图源：结构设计稿/);

    // 保存后重开：sheet 来源与下载链接都还在；不写死分辨率。
    await button('保存道具').click();
    for (let i = 0; i < 60 && saves().length < 1; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(saves().length, 1, '保存后持久化来源');
    const saved = saves()[0]!;
    assert.equal((saved.portrait as Record<string, unknown>).id, ids.sheetId);
    assert.deepEqual(saved.propReconstruction, { views: { sheet: ids.sheetId }, detail: 'high' });
    await page.getByRole('dialog').waitFor({ state: 'detached' });

    await button('编辑道具').click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    await page.locator('.assetVisualPreview img[src$="/media/' + ids.sheetId + '.jpg"]').waitFor();
    const reopenedDownload = page.locator('.assetSheetDownload a');
    assert.equal(await reopenedDownload.count(), 1, '重开后下载链接不丢');
    assert.equal(await reopenedDownload.getAttribute('href'), '/media/' + ids.sheetId + '.jpg');
    assert.equal(await reopenedDownload.getAttribute('download'), 'prop-sheet-' + ids.sheetId.slice(0, 8) + '.jpg');
    assert.doesNotMatch(compact(await reopenedDownload.innerText()), /5120×3328|3328×5120/, '已保存重开不写死分辨率');
    await openPanel(page);
    await page.getByAltText(/结构设计稿（\s*30\s*格\s*）/).waitFor();

    // 生成失败保留现有图与下载入口。
    ctx.state.imageMode = 'fail';
    await button('生成结构设计稿').click();
    await button('确认并开始').click();
    await page.getByRole('alert').filter({ hasText: /生图服务离线/ }).waitFor();
    assert.equal(await previewImg().getAttribute('src'), '/media/' + ids.sheetId + '.jpg');
    assert.equal(await page.locator('.assetSheetDownload a').getAttribute('href'), '/media/' + ids.sheetId + '.jpg');
    assert.equal(imageRequests().length, 2, '失败路径也只发起一次确认请求');

    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
  } finally {
    await ctx.browser.close();
  }
});
