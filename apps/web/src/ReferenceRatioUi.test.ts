import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { chromium, type Page } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const MODEL_SHA = '1'.repeat(64);
const REF_SHA = 'a'.repeat(64);
const BIG_REF_SHA = 'b'.repeat(64);
const SHOTS = process.env.VMAKER_REFUI_SHOTS || '';

function makeGlb(json: unknown, bin?: Uint8Array): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const binBytes = bin ?? new Uint8Array();
  const binPad = bin ? (4 - (binBytes.length % 4)) % 4 : 0;
  const total = 12 + 8 + jsonBytes.length + jsonPad + (bin ? 8 + binBytes.length + binPad : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  let offset = 12;
  view.setUint32(offset, jsonBytes.length + jsonPad, true);
  view.setUint32(offset + 4, 0x4e4f534a, true);
  offset += 8;
  out.set(jsonBytes, offset);
  out.fill(0x20, offset + jsonBytes.length, offset + jsonBytes.length + jsonPad);
  offset += jsonBytes.length + jsonPad;
  if (bin) {
    view.setUint32(offset, binBytes.length + binPad, true);
    view.setUint32(offset + 4, 0x004e4942, true);
    offset += 8;
    out.set(binBytes, offset);
  }
  return out;
}

/** 单个正面四边形部件，2 个有效三角面；正交正面投影中心落在该部件。 */
function quadGlb(): Uint8Array {
  const positions = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const posBytes = new Uint8Array(positions.buffer);
  const idxBytes = new Uint8Array(indices.buffer);
  const bin = new Uint8Array(posBytes.length + idxBytes.length);
  bin.set(posBytes, 0);
  bin.set(idxBytes, posBytes.length);
  return makeGlb({
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.length, target: 34962 },
      { buffer: 0, byteOffset: posBytes.length, byteLength: idxBytes.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-1, -1, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
    meshes: [{ name: '外壳网格', primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
    nodes: [{ name: 'Root', children: [1] }, { name: '外壳', mesh: 0 }],
    scenes: [{ nodes: [0] }],
  }, bin);
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

/** 40×20 原始 PNG：左 20×20 红色不透明，中 10×20 全透明，右 10×20 蓝色不透明。 */
function referencePng(): Uint8Array {
  const width = 40;
  const height = 20;
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const o = row + 1 + x * 4;
      if (x < 20) {
        raw[o] = 235; raw[o + 1] = 40; raw[o + 2] = 40; raw[o + 3] = 255;
      } else if (x < 30) {
        raw[o] = 0; raw[o + 1] = 0; raw[o + 2] = 0; raw[o + 3] = 0;
      } else {
        raw[o] = 40; raw[o + 1] = 90; raw[o + 2] = 235; raw[o + 3] = 255;
      }
    }
  }
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const chunks = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', new Uint8Array(deflateSync(raw))),
    pngChunk('IEND', new Uint8Array()),
  ];
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { png.set(chunk, offset); offset += chunk.length; }
  return png;
}

async function clickFraction(page: Page, selector: string, fx: number, fy: number) {
  const locator = page.locator(selector);
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0, selector + ' 应有可见尺寸');
  await locator.click({ position: { x: box.width * fx, y: box.height * fy } });
}

test('参考图面素比（F÷P）：原始像素区域、模型部件配对、多选/纠正/清空、多边形与撤回、旧屏幕投影密度兼容', {
  skip: !existsSync(chrome),
}, async () => {
  const entry = fileURLToPath(new URL('./reference-ratio-fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false, envFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'RefRatioFixture', formats: ['iife'] } },
    plugins: [{
      name: 'reference-ratio-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? [
        "import React from 'react';",
        "import { createRoot } from 'react-dom/client';",
        "import './studio.css';",
        "import './v5.css';",
        "import { ProjectionAudit } from './ProjectionAudit';",
        "const modelSrc = '" + MODEL_SHA + "';",
        "const search = new URLSearchParams(location.search);",
        "const refId = search.has('bigref') ? '" + BIG_REF_SHA + "' : '" + REF_SHA + "';",
        "const base = { id: '11111111-1111-4111-8111-111111111111', kind: 'character', name: '测试道具', description: '素面比测试', model: 'rock', color: '#b06a2c', series: '巡演', modelSrc, detail: 'high', assetRole: 'prop', heightM: 0.9 };",
        "const asset = search.has('noref') ? base : { ...base, portrait: { id: refId, model: 'local', brief: '测试参考图' } };",
        "createRoot(document.querySelector('#root')).render(<main style={{ padding: 16 }}><ProjectionAudit asset={asset} modelSrc={modelSrc} /></main>);",
      ].join('\n') : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);

  const glb = Buffer.from(quadGlb());
  const png = Buffer.from(referencePng());
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const mount = async (page: Page) => {
      const errors: string[] = [];
      const requests: string[] = [];
      page.setDefaultTimeout(12000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
      page.on('response', response => { if (response.status() >= 400) errors.push('HTTP ' + response.status() + ' ' + response.url()); });
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.origin === 'http://localhost') requests.push(url.pathname);
      });
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === 'http://localhost' && url.pathname === '/') {
          return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
        }
        if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204, body: '' });
        if (url.pathname === '/media/' + REF_SHA + '.jpg') return route.fulfill({ contentType: 'image/png', body: png });
        if (url.pathname === '/media/' + BIG_REF_SHA + '.jpg') {
          const header = new Uint8Array(33);
          header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
          header.set(pngChunk('IHDR', (() => {
            const ihdr = new Uint8Array(13);
            const view = new DataView(ihdr.buffer);
            view.setUint32(0, 5000, false);
            view.setUint32(4, 4000, false);
            ihdr[8] = 8; ihdr[9] = 6;
            return ihdr;
          })()), 8);
          return route.fulfill({ contentType: 'image/png', body: Buffer.from(header) });
        }
        if (url.pathname === '/models/' + MODEL_SHA + '.glb') return route.fulfill({ contentType: 'model/gltf-binary', body: glb });
        return route.abort();
      });
      // 夹具以单文件方式注入，无法定位独立 worker 资源；使用同一 measureGlbProjection 的主线程回退路径。
      await page.addInitScript(() => { (window as unknown as { Worker?: unknown }).Worker = undefined; });
      await page.goto('http://localhost/');
      for (const chunk of bundle.output) {
        if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
        else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
      }
      return { errors, requests };
    };

    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const { errors, requests } = await mount(page);
    await page.locator('button.projectionToggle').click();
    assert.match(await page.locator('button.projectionToggle').innerText(), /参考图面素比/);
    assert.match(await page.locator('button.projectionPrimary').innerText(), /参考图面素比/);
    assert.match(await page.locator('.projectionPanel').innerText(), /参考图面素比/);
    assert.doesNotMatch(await page.locator('.projectionPanel').innerText(), /参考图素面比/);
    await page.locator('button.projectionPrimary').click();
    await page.locator('.projectionViews, .projectionError').waitFor();
    if (await page.locator('.projectionError').count()) throw new Error('测量失败: ' + await page.locator('.projectionError').innerText() + ' errors=' + JSON.stringify(errors));
    await page.locator('.projectionViews').waitFor();
    await page.locator('.refRatioImageCanvas').waitFor();
    await page.locator('.refRatioPanelHead span').filter({ hasText: '原始 40 × 20 px' }).waitFor();
    assert.equal(await page.locator('.refRatio .projectionViews [role=tab]').count(), 3, '三种模型视角切换位于原图与模型旁');
    assert.match(await page.locator('.refRatioMetric').innerText(), /未选择参考图区域/);
    assert.equal(requests.filter(path => path.startsWith('/models/')).length, 1);
    const mediaRequests = requests.filter(path => path.startsWith('/media/')).length;
    assert.ok(mediaRequests >= 1 && mediaRequests <= 3, '仅本地参考图读取（宽高探测 + 原始像素 + 下方密度预览），实际 ' + mediaRequests);
    const unexpected = requests.filter(path => !(path === '/' || path === '/favicon.ico'
      || path.startsWith('/models/') || path.startsWith('/media/')));
    assert.deepEqual(unexpected, []);

    // 点击原图红色连通块（400 原生像素），未配对部件时不算分。
    await clickFraction(page, '.refRatioImageCanvas', 5 / 40, 5 / 20);
    await page.locator('.refRatioStatus').filter({ hasText: '已选 400 原生像素' }).waitFor();
    assert.match(await page.locator('.refRatioMetric').innerText(), /未配对模型部件/);

    // 点击模型画布选部件：面素比 = 2 ÷ 400 = 0.005000 有效面/像素；次要换算 200 原生像素/面与 50 有效面/万原生像素；配对后不跳页。
    await page.locator('.refRatioModelCanvas').scrollIntoViewIfNeeded();
    const scrollBeforePair = await page.evaluate(() => scrollY);
    await clickFraction(page, '.refRatioModelCanvas', 0.5, 0.5);
    await page.locator('.refRatioPartList').filter({ hasText: '外壳 · 2 有效三角面' }).waitFor();
    const scrollAfterPair = await page.evaluate(() => scrollY);
    assert.ok(Math.abs(scrollAfterPair - scrollBeforePair) <= 2, '配对后不应跳页：' + scrollBeforePair + ' -> ' + scrollAfterPair);
    const partLabelStyle = await page.locator('.refRatioPartList li span').first().evaluate(el => {
      const style = getComputedStyle(el);
      const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5;
      return { whiteSpace: style.whiteSpace, height: el.getBoundingClientRect().height, lineHeight };
    });
    assert.equal(partLabelStyle.whiteSpace, 'nowrap', '桌面部件标签保持单行');
    assert.ok(partLabelStyle.height <= partLabelStyle.lineHeight + 4, '桌面部件标签高度应为单行：' + JSON.stringify(partLabelStyle));
    assert.equal((await page.locator('.refRatioMain strong').innerText()).trim(), '0.005000 有效面 / 原生像素');
    assert.match(await page.locator('.refRatioMain').innerText(), /参考图面素比（F ÷ P）/);
    assert.equal((await page.locator('.refRatioSub').filter({ hasText: '每面原图像素' }).locator('strong').innerText()).trim(), '200 原生像素 / 面');
    assert.equal((await page.locator('.refRatioSub').filter({ hasText: '每万原图像素有效面' }).locator('strong').innerText()).trim(), '50 有效面 / 万原生像素');
    assert.match(await page.locator('.refRatioFormula').innerText(), /F 2 有效三角面 ÷ P 400 原生像素 = 0\.005000 有效面\/像素/);
    assert.match(await page.locator('.refRatioMetric').innerText(), /含部件背面，不是模型渲染像素/);
    if (SHOTS) await page.screenshot({ path: SHOTS + '/desktop-ready.png', fullPage: true });

    // 点击透明区域安全清空选择，不报错也不算分。
    await clickFraction(page, '.refRatioImageCanvas', 25 / 40, 5 / 20);
    await page.locator('.refRatioNotice').filter({ hasText: '透明' }).waitFor();
    assert.match(await page.locator('.refRatioMetric').innerText(), /未选择参考图区域/);

    // 重新选红色块，测试清空配对与 select 纠正/添加部件。
    await clickFraction(page, '.refRatioImageCanvas', 5 / 40, 5 / 20);
    await page.locator('.refRatioMain strong').filter({ hasText: '0.005000 有效面 / 原生像素' }).waitFor();
    await page.getByRole('button', { name: '清空配对' }).click();
    assert.match(await page.locator('.refRatioMetric').innerText(), /未配对模型部件/);
    await page.locator('.refRatioSelect').scrollIntoViewIfNeeded();
    const scrollBeforeSelect = await page.evaluate(() => scrollY);
    await page.locator('.refRatioSelect').selectOption('0');
    await page.locator('.refRatioPartList').filter({ hasText: '外壳 · 2 有效三角面' }).waitFor();
    const scrollAfterSelect = await page.evaluate(() => scrollY);
    assert.ok(Math.abs(scrollAfterSelect - scrollBeforeSelect) <= 2, '选择器配对后不应跳页：' + scrollBeforeSelect + ' -> ' + scrollAfterSelect);
    assert.equal((await page.locator('.refRatioMain strong').innerText()).trim(), '0.005000 有效面 / 原生像素');
    await page.getByRole('button', { name: '移除模型部件 外壳' }).click();
    assert.match(await page.locator('.refRatioMetric').innerText(), /未配对模型部件/);
    await page.locator('.refRatioSelect').selectOption('0');
    if (SHOTS) await page.screenshot({ path: SHOTS + '/desktop-paired.png', fullPage: true });

    // 多边形圈选整图：透明列 10×20=200 像素与颜色连通一样剔除，40×20-200=600；面素比 2÷600=0.003333，次要换算 300 原生像素/面。
    await page.getByRole('button', { name: '多边形', exact: true }).click();
    for (const [fx, fy] of [[0.01, 0.01], [0.99, 0.01], [0.99, 0.99], [0.01, 0.99]]) {
      await clickFraction(page, '.refRatioImageCanvas', fx, fy);
    }
    await page.getByRole('button', { name: /完成圈选/ }).click();
    await page.locator('.refRatioStatus').filter({ hasText: '已选 600 原生像素' }).waitFor();
    assert.equal((await page.locator('.refRatioMain strong').innerText()).trim(), '0.003333 有效面 / 原生像素');
    assert.equal((await page.locator('.refRatioSub').filter({ hasText: '每面原图像素' }).locator('strong').innerText()).trim(), '300 原生像素 / 面');
    assert.equal((await page.locator('.refRatioSub').filter({ hasText: '每万原图像素有效面' }).locator('strong').innerText()).trim(), '33.33 有效面 / 万原生像素');
    if (SHOTS) await page.screenshot({ path: SHOTS + '/desktop-polygon.png', fullPage: true });

    // 撤回恢复上一次颜色选区（400 像素），再清空回到未选择。
    await page.getByRole('button', { name: '撤回', exact: true }).click();
    await page.locator('.refRatioStatus').filter({ hasText: '已选 400 原生像素' }).waitFor();
    assert.equal((await page.locator('.refRatioMain strong').innerText()).trim(), '0.005000 有效面 / 原生像素');
    await page.getByRole('button', { name: '清空', exact: true }).click();
    assert.match(await page.locator('.refRatioMetric').innerText(), /未选择参考图区域/);

    // 旧屏幕投影密度诊断保留三视角 role=tab、ID/深度切换，不再称面/素比。
    const tabs = page.locator('.projectionViews [role=tab]');
    assert.equal(await tabs.count(), 3);
    for (const title of ['侧面', '正面', '斜前']) {
      await page.getByRole('tab', { name: new RegExp('^' + title) }).click();
      assert.match(await page.locator('.projectionMetricHead').innerText(), /屏幕投影密度/);
    }
    await page.getByRole('button', { name: '几何深度', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: '几何深度', exact: true }).getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: '彩色部件 ID', exact: true }).click();
    assert.ok(await page.locator('.projectionPreviewGrid canvas').count() >= 1);
    const panelText = await page.locator('.projectionPanel').innerText();
    assert.doesNotMatch(panelText, /面\/素比|面／像素比|面像素比/);
    assert.doesNotMatch(panelText, /旧的|主指标|次要诊断/);
    assert.match(panelText, /屏幕投影密度/);
    assert.equal(await page.locator('.projectionPreviewGrid img').count(), 0, '不再重复展示参考图');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(overflow <= 1, '桌面不应水平溢出：' + overflow);
    assert.deepEqual(errors, []);
    await page.close();

    // 移动端 390×844：单列、内部滚动、无水平溢出。
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const mobileEnv = await mount(mobile);
    await mobile.locator('button.projectionToggle').click();
    await mobile.locator('button.projectionPrimary').click();
    await mobile.locator('.refRatioImageCanvas').waitFor();
    await mobile.locator('.refRatioPanelHead span').filter({ hasText: '原始 40 × 20 px' }).waitFor();
    await clickFraction(mobile, '.refRatioImageCanvas', 5 / 40, 5 / 20);
    await clickFraction(mobile, '.refRatioModelCanvas', 0.5, 0.5);
    await mobile.locator('.refRatioMain strong').filter({ hasText: '0.005000 有效面 / 原生像素' }).waitFor();
    const mobileLayout = await mobile.evaluate(() => {
      const overflowEls = ['.projectionPanel', '.refRatio', '.refRatioStageGrid', '.refRatioTools', '.refRatioMetric']
        .map(selector => ({ selector, el: document.querySelector(selector) }))
        .filter(item => item.el && item.el.scrollWidth > item.el.clientWidth + 1)
        .map(item => item.selector);
      const grid = document.querySelector('.refRatioStageGrid');
      const columns = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0;
      const badButtons = [...document.querySelectorAll('.refRatio button, .projectionPanel button')]
        .filter(button => {
          const rect = button.getBoundingClientRect();
          return rect.width > 0 && (rect.right > innerWidth + 1 || rect.left < -1);
        }).length;
      const label = document.querySelector('.refRatioPartList li span');
      const labelInfo = label ? (() => {
        const style = getComputedStyle(label);
        const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5;
        return { whiteSpace: style.whiteSpace, height: label.getBoundingClientRect().height, lineHeight };
      })() : null;
      return { overflow: document.documentElement.scrollWidth - innerWidth, overflowEls, columns, badButtons, labelInfo };
    });
    assert.ok(mobileLayout.overflow <= 1, '移动端横向溢出：' + mobileLayout.overflow);
    assert.deepEqual(mobileLayout.overflowEls, []);
    assert.equal(mobileLayout.columns, 1);
    assert.equal(mobileLayout.badButtons, 0);
    assert.equal(mobileLayout.labelInfo?.whiteSpace, 'nowrap', '手机部件标签保持单行');
    assert.ok(mobileLayout.labelInfo && mobileLayout.labelInfo.height <= mobileLayout.labelInfo.lineHeight + 4,
      '手机部件标签高度应为单行：' + JSON.stringify(mobileLayout.labelInfo));
    if (SHOTS) await mobile.screenshot({ path: SHOTS + '/mobile-ready.png', fullPage: true });
    assert.deepEqual(mobileEnv.errors, []);
    await mobile.close();

    // 无参考图资产：显示未配对提示，不计算、不报错。
    const noRef = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const noRefEnv = await mount(noRef);
    await noRef.goto('http://localhost/?noref=1');
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await noRef.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await noRef.addStyleTag({ content: String(chunk.source) });
    }
    await noRef.locator('button.projectionToggle').click();
    await noRef.locator('button.projectionPrimary').click();
    await noRef.locator('.projectionViews').waitFor();
    assert.match(await noRef.locator('.refRatioEmpty').innerText(), /未绑定参考图/);
    assert.equal(await noRef.locator('.refRatioImageCanvas').count(), 0);
    assert.deepEqual(noRefEnv.errors, []);
    await noRef.close();

    // 超 16 MP 参考图在解码前被拒绝，不读取像素、不崩溃。
    const bigRef = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const bigRefEnv = await mount(bigRef);
    await bigRef.goto('http://localhost/?bigref=1');
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await bigRef.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await bigRef.addStyleTag({ content: String(chunk.source) });
    }
    await bigRef.locator('button.projectionToggle').click();
    await bigRef.locator('button.projectionPrimary').click();
    await bigRef.locator('.projectionViews').waitFor();
    await bigRef.locator('.refRatioError').filter({ hasText: '超过 16 MP' }).waitFor();
    assert.equal(await bigRef.locator('.refRatioImageCanvas').count(), 0);
    assert.match(await bigRef.locator('.refRatioError').innerText(), /5000 × 4000/);
    assert.deepEqual(bigRefEnv.errors, []);
    await bigRef.close();
  } finally {
    await browser.close();
  }
});
