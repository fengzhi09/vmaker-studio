import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const entry = fileURLToPath(new URL('./assemblyFit.ui.fixture.tsx', import.meta.url));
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
    build: { write: false, lib: { entry, name: 'AssemblyFitUi', formats: ['iife'] } },
    plugins: [{
      name: 'assembly-fit-ui',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import './studio.css';
        import './v5.css';
        import { AssetLibrary } from './AssetLibrary';
        const defaultNodes = [
          { node: 1, name: 'Group__shell', mesh: false },
          { node: 2, name: 'upper_shell', mesh: true, parent: 1 },
          { node: 3, name: 'top_protrusion', mesh: true, parent: 1 },
          { node: 4, name: 'Group__内部结构', mesh: false },
          { node: 5, name: '内部结构1', mesh: true, parent: 4 },
          { node: 6, name: 'Group__支承', mesh: false },
          { node: 7, name: '支承1', mesh: true, parent: 6 },
          { node: 8, name: 'Group__轮组', mesh: false },
          { node: 9, name: '轮胎1', mesh: true, parent: 8 },
        ];
        (window as any).__modelNodes = {};
        (window as any).modelNodes = (src: string) => (window as any).__modelNodes?.[src];
        (window as any).previewModel = async (canvas: HTMLCanvasElement, spec: any, rotation?: unknown) => {
          (window as any).__previews = [...((window as any).__previews || []), { spec, rotation, width: canvas.width, height: canvas.height }];
          const src = spec?.base?.src;
          if (src && !(window as any).__modelNodes[src]) (window as any).__modelNodes[src] = defaultNodes;
          const ctx = canvas.getContext('2d');
          if (ctx) { ctx.fillStyle = '#f1f2f3'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
        };
        createRoot(document.querySelector('#root')!).render(<main style={{ padding: 20 }}><AssetLibrary /></main>);
      ` : null,
    }],
  });
  return bundlePromise;
}

const SERIES = '银杏里 · 晨班搭档';
const OTHER_SERIES = '别的剧目';
const PROP_ID = '11111111-1111-4111-8111-111111111111';
const PRIOR_ID = '725e0585-6417-40aa-b478-422cdc9ad91f';
const SECOND_PRIOR_ID = '88888888-8888-4888-8888-888888888888';
const NO_ROTOR_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_SERIES_ID = '33333333-3333-4333-8333-333333333333';
const BASE_ID = '44444444-4444-4444-8444-444444444444';
const FRONT = '1'.repeat(64);
const LEFT = '2'.repeat(64);
const BACK = '3'.repeat(64);
const SHEET = '6'.repeat(64);
const SHEET_ALT = '7'.repeat(64);
const ORIGINAL_MODEL = 'b'.repeat(64);
const STATIC_SRC = 'd'.repeat(64);
const ASSEMBLY_SRC = 'e'.repeat(64);
const VIEWS_SRC = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

function part(name: string, role: 'rotor' | 'default' | undefined, x: number) {
  return {
    name, shape: 'cylinder', color: '#b06a2c', position: [x, 0.1, 0],
    size: [0.08, 0.08, 0.08], rotation: [0, 0, 0], ...(role ? { role } : {}),
  };
}

const rotorParts = Array.from({ length: 18 }, (_, i) => part('可动件' + (i + 1), 'rotor', i * 0.02))
  .concat(Array.from({ length: 20 }, (_, i) => part('壳体' + (i + 1), 'default', i * 0.01)));
const secondPriorParts = rotorParts.slice(0, 3);
const pureStaticParts = [part('底座', 'default', 0), part('立柱', 'default', 0.1)];
const baseParts = [part('轮子', 'rotor', 0)];
const fitSpec = { parts: rotorParts.map((p, i) => ({ ...p, position: [p.position[0], i === 0 ? 0.12 : p.position[1], p.position[2]] })) };
const viewsFitSpec = { parts: [...fitSpec.parts, { ...part('内部结构1', undefined, 0.2), group: '内部结构' }] };
const fitReport = {
  sizeM: [0.62, 1.08, 0.44] as [number, number, number],
  beforePx: 12.5,
  afterPx: 3.25,
  groups: [
    { name: '左轮', kind: 'wheel' as const, axis: 'X' as const, centerM: [0.28, 0.12, 0.05] as [number, number, number], radiusM: 0.12, gapMm: 2.5, source: 'left' as const },
    { name: '主刷', kind: 'brush' as const, axis: 'Z' as const, centerM: [0, 0.16, -0.08] as [number, number, number], radiusM: 0.08, gapMm: -1.5, source: 'prior' as const },
  ],
  warnings: ['侧视约束不足，主刷沿用原模型轴参数'],
};
const viewsWarnings = [
  '轮刷截面来自结构设计稿立面观测',
  '壳体背面由左右对称假设补足',
  ...Array.from({ length: 10 }, (_, i) => '合成测量说明 ' + (i + 1)),
];
const viewsReport = {
  sizeM: [0.6, 1.0, 0.4] as [number, number, number],
  beforePx: 8.5,
  afterPx: 2.25,
  groups: [
    { name: '接地轮', kind: 'wheel' as const, axis: 'X' as const, centerM: [0, 0.1, 0] as [number, number, number], radiusM: 0.1, gapMm: 0, source: 'left' as const },
    { name: '前刷', kind: 'brush' as const, axis: 'X' as const, centerM: [0, 0.2, 0.05] as [number, number, number], radiusM: 0.07, gapMm: 0, source: 'front' as const },
  ],
  warnings: viewsWarnings,
};

type LoadPageOptions = {
  models?: 'default' | 'empty' | 'fail';
  newProject?: boolean;
  legacy?: 'old-views' | 'unmarked';
};

async function loadPage(options: LoadPageOptions = {}) {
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
  const modelAssets = [
    { id: PRIOR_ID, name: '小青 · 3D道具', series: SERIES, spec: { parts: rotorParts } },
    { id: SECOND_PRIOR_ID, name: '备用清洁车', series: SERIES, spec: { parts: secondPriorParts } },
    { id: NO_ROTOR_ID, name: '无轮底座', series: SERIES, spec: { parts: pureStaticParts } },
    { id: OTHER_SERIES_ID, name: '别项目滚刷', series: OTHER_SERIES, spec: { parts: baseParts } },
    { id: BASE_ID, name: '导入基模', series: SERIES, spec: { base: { src: 'a'.repeat(64) }, parts: baseParts } },
  ];
  const newProject = options.newProject === true;
  const legacyAsset = options.legacy === 'old-views'
    ? {
      propReconstruction: { views: { front: FRONT, left: LEFT, back: BACK }, detail: 'high' },
      portrait: { id: FRONT, model: 'local' },
    }
    : options.legacy === 'unmarked'
      ? { portrait: { id: FRONT, model: 'local' } }
      : {
        propReconstruction: { views: { sheet: SHEET }, detail: 'high' },
        portrait: { id: SHEET, model: 'local' },
      };
  let assets: Record<string, unknown>[] = [{
    id: PROP_ID, kind: 'character', name: '小青', description: '机械清扫车', model: 'rock', color: '#b06a2c',
    ...(newProject ? {} : { series: SERIES, modelSrc: ORIGINAL_MODEL }),
    ...legacyAsset,
    detail: 'high', assetRole: 'prop', heightM: 0.9,
  }];
  let revision = 1;
  const state = {
    assemblyMode: 'ok' as 'ok' | 'fail' | 'failOnce' | 'hold' | 'risk',
    reconMode: 'ok' as 'ok' | 'fail' | 'hold',
    modelsDelay: false,
    modelsMode: (options.models ?? 'default') as 'default' | 'empty' | 'fail',
  };
  let failOnceLeft = 1;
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
      const id = body.includes('SHEET_ALT') ? SHEET_ALT
        : body.includes('SHEET') ? SHEET
          : body.includes('FRONT') ? FRONT
            : body.includes('LEFT') ? LEFT
              : body.includes('BACK') ? BACK : '';
      if (!id) return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: '测试图片缺少标记' }) });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ image: { id, model: 'local' } }) });
    }
    if (path.startsWith('/media/') && path.endsWith('.jpg')) {
      return route.fulfill({ contentType: 'image/png', body: TINY_PNG });
    }
    unknownRequests.push(url);
    return route.abort();
  });
  await page.routeWebSocket('**/*', socket => socket.onMessage(async message => {
    const { id, method, params } = JSON.parse(String(message)) as { id: number; method: string; params: Record<string, unknown> };
    requests.push({ method, params });
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    const fail = (text: string) => socket.send(JSON.stringify({ id, ok: false, error: { code: 'TEST', message: text } }));
    if (method === 'library.list.all') return reply({ revision, assets });
    if (method === 'model.list.all') {
      if (state.modelsDelay) await new Promise(resolve => setTimeout(resolve, 400));
      if (state.modelsMode === 'fail') return fail('模型库离线');
      return reply({ revision: 1, assets: state.modelsMode === 'empty' ? [] : modelAssets });
    }
    if (method === 'audio.list.all') return reply({ revision: 1, assets: [] });
    if (method === 'workspace.list.all') return reply({ revision: 0, items: [] });
    if (method === 'tripo.status') return reply({ configured: false, region: 'ov' });
    if (method === 'model.reconstruct.status') {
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
        src: STATIC_SRC, engine: params.engine === 'hunyuan3d-2mv' ? 'hunyuan3d-2mv' : 'visual-hull', triangles: 23456,
        iou: { front: 0.912, left: 0.834, back: 0.781 },
        warnings: ['轮廓自相交已修正'],
      });
    }
    if (method === 'model.assembly.fit') {
      if (state.assemblyMode === 'hold') return;
      if (state.assemblyMode === 'fail') return fail('装配优化脚本失败');
      if (state.assemblyMode === 'failOnce' && failOnceLeft > 0) {
        failOnceLeft -= 1;
        return fail('装配优化脚本失败');
      }
      if (params.source === 'views') {
        if (state.assemblyMode === 'risk') {
          const overlapRisk = '【警告】刷盘「主刷」与「边刷」的旋转范围重叠约 32.0 mm（同轴向 Z、同工作平面相邻的推定运动包络）。请核对间距；此项为包络风险提示，不代表已确认碰撞。';
          return reply({ src: VIEWS_SRC, spec: viewsFitSpec, report: { ...viewsReport, warnings: [
            '轮刷截面来自结构设计稿立面观测',
            '壳体背面由左右对称假设补足',
            'beforePx/afterPx 仅为已匹配立面约束的像素 RMS，旋向未知。',
            '合成测量说明 1',
            overlapRisk,
            overlapRisk,
            '【警告】主体壳体宽度 0.72 m 超出正视立面轮廓实测总宽 0.6 m，壳体可能超出结构设计稿立面。',
          ] } });
        }
        return reply({ src: VIEWS_SRC, spec: viewsFitSpec, report: viewsReport });
      }
      return reply({ src: ASSEMBLY_SRC, spec: fitSpec, report: fitReport });
    }
    if (method === 'media.image.generate') return reply({ id: SHEET, model: 'local', prompt: String(params.prompt || '') });
    if (method === 'model.generate.one') {
      return reply({ parts: [{ name: 'body', shape: 'cylinder', color: '#b06a2c', position: [0, 0, 0], size: [0.2, 0.5, 0.2], rotation: [0, 0, 0] }] });
    }
    if (method === 'scene.build.one') return reply({ src: ORIGINAL_MODEL });
    if (method === 'model.save.one') return reply({ revision: 2, assets: [] });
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
    browser, page, requests, errors, consoleErrors, externalRequests, unknownRequests, state,
    get assets() { return assets; },
  };
}

async function openPropPanel(page: import('playwright-core').Page) {
  await page.getByRole('button', { name: '编辑道具', exact: true }).click();
  await page.getByRole('heading', { name: '编辑道具' }).waitFor();
  const summary = page.locator('.propRecon > summary');
  assert.match(await summary.innerText(), /结构稿建模/);
  await summary.click();
  await page.locator('select[name="reconEngine"] option[value="hunyuan3d-2mv"]').waitFor({ state: 'attached' });
}

async function openAssembly(page: import('playwright-core').Page) {
  await page.locator('.assemblyFit > summary').click();
  await page.getByRole('button', { name: '从设计稿建模', exact: true }).waitFor({ state: 'visible' });
}

async function modeOptionLayout(page: import('playwright-core').Page) {
  return page.evaluate(() => [...document.querySelectorAll('.assemblyFitModeOption')].map(el => {
    const input = el.querySelector('input')!;
    const span = el.querySelector('span')!;
    const style = getComputedStyle(el);
    const labelRect = el.getBoundingClientRect();
    const inputRect = input.getBoundingClientRect();
    const spanRect = span.getBoundingClientRect();
    return {
      display: style.display, flexDirection: style.flexDirection, alignItems: style.alignItems,
      label: { top: labelRect.top, left: labelRect.left, right: labelRect.right, width: labelRect.width },
      centerDelta: Math.abs((inputRect.top + inputRect.height / 2) - (spanRect.top + spanRect.height / 2)),
      inputBeforeText: inputRect.right <= spanRect.left + 1,
      text: span.textContent,
    };
  }));
}

test('机械装配入口：结构设计稿单图共用、默认从设计稿新建、30 格格式说明、显式点击提交与保存', {
  skip: !existsSync(chrome),
}, async () => {
  const ctx = await loadPage();
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests } = ctx;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const saves = () => requests.filter(r => r.method === 'library.save.one').map(r => r.params.asset as Record<string, unknown>);
  try {
    await openPropPanel(page);
    assert.equal(requests.some(r => r.method === 'model.assembly.fit'), false, '展开面板不自动建模');
    assert.equal(requests.some(r => r.method === 'model.generate.one'), false);
    assert.equal(requests.some(r => r.method === 'scene.build.one'), false);

    const panelText = await page.locator('.propRecon').innerText();
    assert.match(panelText, /结构稿建模/);
    assert.equal(panelText.includes('本机三视图重建'), false);
    assert.match(panelText, /图源：结构设计稿/);
    assert.equal(panelText.includes('手选三张'), false);
    assert.equal(panelText.includes('从当前模型提取'), false);
    assert.equal(panelText.includes('选择正面'), false);
    assert.equal(panelText.includes('三视图'), false);
    assert.equal(await page.locator('.propRecon input[type="file"]').count(), 0, '结构稿建模内不再有手选/单图文件入口');
    assert.equal(await page.getByRole('button', { name: '道具三视图格式说明', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '设计稿格式说明', exact: true }).count(), 1);

    const order = await page.evaluate(() => {
      const panel = document.querySelector('.propRecon')!;
      const views = panel.querySelector('.propReconViews')!;
      const mechanical = panel.querySelector('.assemblyFit')!;
      const engine = panel.querySelector('select[name="reconEngine"]')!;
      return {
        viewsBeforeMech: !!(views.compareDocumentPosition(mechanical) & Node.DOCUMENT_POSITION_FOLLOWING),
        mechBeforeEngine: !!(mechanical.compareDocumentPosition(engine) & Node.DOCUMENT_POSITION_FOLLOWING),
        panelText: (panel as HTMLElement).innerText,
      };
    });
    assert.ok(order.viewsBeforeMech, '设计稿来源在机械入口之上');
    assert.ok(order.mechBeforeEngine, '机械入口在静态引擎之上');
    assert.ok(order.panelText.includes('静态外形，不含动作'), '静态路线提示在机械未展开时可见');
    assert.match(order.panelText, /机械装配求解/);
    assert.equal(order.panelText.includes('18 个转子'), false, '不得显示 18 个转子');

    const panelBeforeFormat = compact(await page.locator('.propRecon').innerText());
    for (const token of ['横版白底', '6列×5行', '右前上', '左后下', '右中上', '左中下', '中前上', '中后下', '原位拆盖俯视', '整机爆炸', '大部件装配', '承载底架', '外壳内侧', '接口紧固特写', '纵剖', '横剖', '驱动与接地', '工作机构正面', '传动轴特写', '关键运动件特写', '红色右上', 'RGB']) {
      assert.equal(panelBeforeFormat.includes(token), false, '版式细节默认收在 i 中：' + token);
    }
    await page.getByRole('button', { name: '设计稿格式说明', exact: true }).click();
    const formatPanel = page.locator('.infoHintPanel:visible').filter({ hasText: /30\s*格/ }).first();
    await formatPanel.waitFor({ state: 'visible' });
    assertNewSheetLayout(await formatPanel.innerText(), '设计稿格式说明');
    await page.keyboard.press('Escape');
    await formatPanel.waitFor({ state: 'hidden' });

    await openAssembly(page);
    assert.equal(await page.getByRole('radio', { name: '从设计稿新建', exact: true }).isChecked(), true, '默认从设计稿新建');
    assert.equal(await page.getByRole('radio', { name: '校正已有模型', exact: true }).isChecked(), false);
    assert.equal(await page.locator('select[name="assemblyPriorModel"]').count(), 0, '默认从设计稿新建不显示先验模型下拉');
    assert.equal(requests.some(r => r.method === 'model.list.all'), false, '从设计稿新建不读取模型列表');
    const optionLayout = await modeOptionLayout(page);
    assert.equal(optionLayout.length, 2);
    for (const option of optionLayout) {
      assert.ok(option.display === 'inline-flex' || option.display === 'flex', '选项横排 ' + JSON.stringify(option));
      assert.equal(option.flexDirection, 'row');
      assert.equal(option.alignItems, 'center');
      assert.ok(option.centerDelta < 3, '圆点与文案垂直居中 ' + JSON.stringify(option));
      assert.equal(option.inputBeforeText, true, '圆点在文案左侧同一行 ' + JSON.stringify(option));
    }
    const bodyText = await page.locator('.propRecon').innerText();
    assert.equal(bodyText.includes('校正已有模型只调装配参数'), false, '重复说明不直显');
    assert.equal(bodyText.includes('静态外形，不含动作'), false, '展开机械后隐藏静态提示');
    assert.equal(bodyText.includes('请选择引擎'), false, '展开机械后不显示静态引擎提示');
    assert.equal(await page.locator('select[name="reconEngine"]').count(), 0, '展开机械后隐藏静态引擎控件');
    await button('从设计稿建模').waitFor({ state: 'visible' });

    await page.getByRole('button', { name: '机械装配求解说明', exact: true }).click();
    const hintPanel = page.locator('.infoHintPanel').filter({ hasText: '不推断旋向' });
    await hintPanel.waitFor({ state: 'visible' });
    const hintText = await hintPanel.innerText();
    assert.match(hintText, /beforePx\/afterPx/);
    assert.match(hintText, /从设计稿新建/);
    assert.match(hintText, /校正已有模型/);
    assertNewSheetLayout(hintText, '机械装配求解说明');
    assert.match(hintText, /实际只看立面/);
    assert.match(compact(hintText), /不覆盖右侧、顶视、底视与内部视图/);
    assert.match(hintText, /未观测的对侧按左右对称假设补足/);
    assert.equal(/测全部|全部视图质量|全\s*30\s*格.{0,4}(都|均)?.{0,2}还原/.test(hintText), false, '不得写成测全部视图或全 30 格还原');
    assert.equal(hintText.includes('source=prior'), false, '说明不暴露内部字段 source=prior');
    assert.equal(hintText.includes('warnings'), false, '说明不暴露内部字段 warnings');
    await page.keyboard.press('Escape');
    await hintPanel.waitFor({ state: 'hidden' });

    await page.getByLabel('道具名称').fill('');
    await button('从设计稿建模').click();
    await page.getByRole('alert').filter({ hasText: /缺少道具名称/ }).waitFor();
    assert.equal(requests.some(r => r.method === 'model.assembly.fit'), false);
    await page.getByLabel('道具名称').fill('小青');
    await page.getByLabel('高度（米）').fill('');
    await button('从设计稿建模').click();
    await page.getByRole('alert').filter({ hasText: /缺少有效高度/ }).waitFor();
    assert.equal(requests.some(r => r.method === 'model.assembly.fit'), false);
    await page.getByLabel('高度（米）').fill('0.9');

    assert.equal(requests.some(r => r.method === 'model.assembly.fit'), false);
    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    const fitReq = requests.find(r => r.method === 'model.assembly.fit')!.params;
    assert.equal(fitReq.name, '小青');
    assert.deepEqual(fitReq.views, { sheet: SHEET }, '只提交一张 30 格结构设计稿 {sheet}');
    assert.equal(Object.keys(fitReq.views as object).length, 1);
    assert.equal(fitReq.heightM, 0.9);
    assert.equal(fitReq.detail, 'high');
    assert.deepEqual(Object.keys(fitReq).sort(), ['detail', 'heightM', 'name', 'source', 'views']);
    assert.equal(fitReq.source, 'views');
    assert.equal('spec' in fitReq, false, '从设计稿新建不携带旧模型 spec');
    assert.equal(requests.some(r => r.method === 'model.generate.one'), false);
    assert.equal(requests.some(r => r.method === 'scene.build.one'), false);

    const resultText = await page.locator('.assemblyFitResult').innerText();
    assert.match(resultText, /宽 0\.6 × 高 1 × 深 0\.4 米/);
    assert.match(resultText, /求解前 8\.5 px → 求解后 2\.25 px/);
    assert.match(resultText, /轮子 · 轴线 X · 来源 左侧/);
    assert.match(resultText, /刷子 · 轴线 X · 来源 正面/);
    assert.ok(resultText.includes('从设计稿新建'));
    assert.match(resultText, /关键风险/);
    assert.match(resultText, /壳体背面由左右对称假设补足/);
    assert.match(resultText, /静态图不能确定旋向/);
    assert.match(resultText, /查看测量与假设（12）/);
    assert.equal(resultText.includes('合成测量说明 1'), false, '完整 warnings 默认收在折叠区');
    assert.equal(await page.locator('.assemblyFitWarnings > ul > li').count(), 2, '无高危时首屏显示两条简洁说明');
    const summaryNotes = await page.locator('.assemblyFitWarnings > ul > li').allTextContents();
    assert.equal(summaryNotes.some(text => /合成测量说明|beforePx/.test(text)), false, '首屏不把一般测量说明当警告');
    const warningDetails = page.locator('.assemblyFitWarningDetails');
    assert.equal(await warningDetails.getAttribute('open'), null, '测量与假设默认收起');
    await warningDetails.locator('summary').click();
    await warningDetails.locator('ul > li').first().waitFor({ state: 'visible' });
    assert.equal(await warningDetails.locator('ul > li').count(), 12, '全部 warnings 不丢失');
    const expandedWarnings = await warningDetails.innerText();
    assert.match(expandedWarnings, /轮刷截面来自结构设计稿立面观测/);
    assert.match(expandedWarnings, /壳体背面由左右对称假设补足/);
    assert.match(expandedWarnings, /合成测量说明 10/);
    await warningDetails.locator('summary').click();
    await warningDetails.locator('ul > li').first().waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '装配残差说明', exact: true }).click();
    const residualPanel = page.locator('.infoHintPanel').filter({ hasText: '输入结构设计稿立面视图' });
    await residualPanel.waitFor({ state: 'visible' });
    const residualText = await residualPanel.innerText();
    assert.match(residualText, /实际只看立面/);
    assert.match(compact(residualText), /不覆盖右侧、顶视、底视与内部视图/);
    assert.equal(/测全部|全部图/.test(residualText), false);
    await page.getByRole('button', { name: '装配残差说明', exact: true }).click();
    await residualPanel.waitFor({ state: 'hidden' });

    await page.locator('.assemblyFitPreview canvas').scrollIntoViewIfNeeded();
    await page.waitForFunction((src: string) => ((window as any).__previews || [])
      .some((item: any) => item.spec?.base?.src === src), VIEWS_SRC);
    const previewState = await page.evaluate(() => {
      const canvas = document.querySelector('.assemblyFitPreview canvas') as HTMLCanvasElement | null;
      const rect = canvas?.getBoundingClientRect();
      return { previews: (window as any).__previews || [], canvas: rect ? { width: rect.width, height: rect.height } : null };
    });
    const wholePreview = previewState.previews.find((item: any) => item.spec?.base?.src === VIEWS_SRC && !item.spec?.base?.nodes);
    assert.ok(wholePreview, '新装配 GLB 预览使用实际导出文件');
    assert.deepEqual(wholePreview.spec, { base: { src: VIEWS_SRC }, parts: [] });
    assert.deepEqual(wholePreview.rotation, [20, 25, 0]);
    assert.ok(previewState.canvas && previewState.canvas.width > 0 && previewState.canvas.height > 0);
    assert.ok(previewState.canvas.width <= 400.5, '预览宽度不超过 400px ' + JSON.stringify(previewState.canvas));
    assert.ok(Math.abs(previewState.canvas.width / previewState.canvas.height - 640 / 380) < 0.03, '桌面预览保持 640:380');

    const fitCount = requests.filter(r => r.method === 'model.assembly.fit').length;
    await page.waitForFunction(() => {
      const open = [...document.querySelectorAll('button')].find(b => b.textContent === '开盖');
      return !!open && !open.hasAttribute('disabled');
    });
    assert.equal(await button('整机').getAttribute('aria-pressed'), 'true');
    await button('开盖').click();
    await page.waitForFunction((src: string) => ((window as any).__previews || [])
      .some((item: any) => item.spec?.base?.src === src && Array.isArray(item.spec?.base?.nodes)), VIEWS_SRC);
    const openPreview = await page.evaluate(() => ((window as any).__previews || []).at(-1));
    assert.deepEqual(openPreview.rotation, [85, 0, 0], '开盖近垂直俯视');
    assert.deepEqual(openPreview.spec, {
      base: { src: VIEWS_SRC, nodes: [{ node: 1, hidden: true }, { node: 2, hidden: true }, { node: 3, hidden: true }] },
      parts: [],
    }, '仅隐藏壳体上盖与顶盖，保留内部结构、支承与轮组，仍使用同一个 GLB');
    assert.equal(await button('开盖').getAttribute('aria-pressed'), 'true');
    await button('底面').click();
    await page.waitForFunction(() => ((window as any).__previews || []).some((item: any) =>
      item.spec?.base?.src === 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' && Array.isArray(item.rotation) && item.rotation[0] === -85));
    const bottomPreview = await page.evaluate(() => ((window as any).__previews || []).at(-1));
    assert.deepEqual(bottomPreview.spec, { base: { src: VIEWS_SRC }, parts: [] });
    assert.deepEqual(bottomPreview.rotation, [-85, 0, 0], '底面仰视');
    await button('整机').click();
    await page.waitForFunction(() => ((window as any).__previews || []).some((item: any) =>
      item.spec?.base?.src === 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' && Array.isArray(item.rotation) && item.rotation[0] === 20 && item.rotation[1] === 25));
    assert.equal(requests.filter(r => r.method === 'model.assembly.fit').length, fitCount, '切换视角不触发模型请求');
    assert.equal(requests.some(r => r.method === 'library.save.one' || r.method === 'model.save.one'), false, '切换视角不存储');

    if (process.env.VMAKER_SHOTS) await page.screenshot({ path: process.env.VMAKER_SHOTS + '-desktop.png', fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(40);
    const narrow = await page.evaluate(() => {
      const panel = document.querySelector('.propRecon') as HTMLElement;
      const mech = document.querySelector('.assemblyFit') as HTMLElement;
      const offenders = [...panel.querySelectorAll('*')].filter(el => {
        if (el.closest('.infoHint')) return false;
        if (el instanceof HTMLInputElement && el.type === 'file') return false;
        if (el.tagName === 'LEGEND' && el.querySelector('.infoHint')) return false;
        return el.scrollWidth > el.clientWidth + 1;
      }).map(el => ({ tag: el.tagName, cls: String(el.className), sw: (el as HTMLElement).scrollWidth, cw: (el as HTMLElement).clientWidth }));
      return {
        win: window.innerWidth, doc: document.documentElement.scrollWidth,
        panelScroll: panel.scrollWidth, panelClient: panel.clientWidth,
        mechScroll: mech.scrollWidth, mechClient: mech.clientWidth, offenders,
        options: [...document.querySelectorAll('.assemblyFitModeOption')].map(el => {
          const rect = el.getBoundingClientRect();
          return { top: rect.top, left: rect.left, right: rect.right, width: rect.width };
        }),
        canvas: (() => {
          const rect = document.querySelector('.assemblyFitPreview canvas')?.getBoundingClientRect();
          return rect ? { width: rect.width, height: rect.height } : null;
        })(),
      };
    });
    assert.ok(narrow.doc <= narrow.win, '页面无水平溢出 ' + JSON.stringify(narrow));
    assert.ok(narrow.panelScroll <= narrow.panelClient + 1, '面板无水平溢出 ' + JSON.stringify(narrow));
    assert.ok(narrow.mechScroll <= narrow.mechClient + 1, '装配区无水平溢出 ' + JSON.stringify(narrow));
    assert.equal(narrow.offenders.length, 0, '无内部滚动溢出 ' + JSON.stringify(narrow.offenders));
    assert.equal(narrow.options.length, 2, '390 窄屏保留两个来源选项');
    assert.ok(narrow.options.every(o => o.left >= 0 && o.right <= narrow.win + 0.5), '窄屏选项不溢出 ' + JSON.stringify(narrow.options));
    assert.ok(Math.abs(narrow.options[0]!.top - narrow.options[1]!.top) < 1, '窄屏两项同一行 ' + JSON.stringify(narrow.options));
    assert.ok(narrow.canvas && narrow.canvas.width > 0 && narrow.canvas.width <= 390, '窄屏预览不超宽 ' + JSON.stringify(narrow.canvas));
    assert.ok(Math.abs(narrow.canvas.width / narrow.canvas.height - 640 / 380) < 0.03, '窄屏预览保持 640:380 ' + JSON.stringify(narrow.canvas));
    if (process.env.VMAKER_SHOTS) await page.screenshot({ path: process.env.VMAKER_SHOTS + '-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1280, height: 800 });

    assert.equal(saves().length, 0);
    await button('采用装配模型（保存道具后生效）').click();
    await page.getByText(/已采用该装配模型/).waitFor();
    await button('保存道具').click();
    for (let i = 0; i < 80 && saves().length < 1; i++) await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(saves().length, 1);
    const saved = saves()[0]!;
    assert.equal(saved.modelSrc, VIEWS_SRC, '保存从设计稿新建的装配模型');
    assert.deepEqual(saved.propReconstruction, { views: { sheet: SHEET }, detail: 'high' });
    assert.equal((saved.propReconstruction as Record<string, unknown>).result, undefined, '装配模型不得携带旧静态 IoU');
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
  } finally {
    await ctx.browser.close();
  }
});

test('机械装配：失败重试、忙时取消、参数失效、切换已有模型与单图更换来源', {
  skip: !existsSync(chrome),
}, async () => {
  const ctx = await loadPage();
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests, state } = ctx;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    await openPropPanel(page);
    await openAssembly(page);

    state.assemblyMode = 'failOnce';
    await button('从设计稿建模').click();
    await page.getByRole('alert').filter({ hasText: /设计稿建模失败：装配优化脚本失败/ }).waitFor();
    assert.equal(await page.locator('.assemblyFitResult').count(), 0);
    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    assert.equal(requests.filter(r => r.method === 'model.assembly.fit').length, 2);

    await page.getByLabel('高度（米）').fill('1.1');
    await page.locator('.assemblyFitResult').waitFor({ state: 'detached' });
    assert.ok((await page.locator('.propRecon').innerText()).includes('参数已变更，请重新求解。'));
    state.assemblyMode = 'hold';
    await button('从设计稿建模').click();
    await button('取消求解').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const save = [...document.querySelectorAll('button')].find(b => b.textContent === '保存道具');
      return !!save && save.hasAttribute('disabled');
    });
    assert.equal(await button('保存道具').isDisabled(), true, '求解忙时禁止保存');
    await button('取消求解').click();
    await page.getByText('已停止装配求解，未改动原模型。').waitFor();
    await page.waitForFunction(() => {
      const solve = [...document.querySelectorAll('button')].find(b => b.textContent === '从设计稿建模');
      const save = [...document.querySelectorAll('button')].find(b => b.textContent === '保存道具');
      return !!solve && !solve.hasAttribute('disabled') && !!save && !save.hasAttribute('disabled');
    });
    assert.equal(await page.locator('.assemblyFitResult').count(), 0);

    state.assemblyMode = 'ok';
    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    await page.getByRole('radio', { name: '校正已有模型', exact: true }).check();
    await page.waitForFunction(() => !document.querySelector('.assemblyFitResult'));
    await page.locator('.assemblyFit').getByText('参数已变更，请重新求解。').waitFor();
    const priorSelect = page.locator('select[name="assemblyPriorModel"]');
    await priorSelect.waitFor({ state: 'visible' });
    await page.waitForFunction(() => (document.querySelector('select[name="assemblyPriorModel"]') as HTMLSelectElement | null)?.value === '725e0585-6417-40aa-b478-422cdc9ad91f');
    const options = await priorSelect.locator('option').allTextContents();
    assert.equal(options.length, 3, '仅先验模型 + 占位项: ' + JSON.stringify(options));
    assert.ok(options[1]!.includes('小青 · 3D道具'));
    assert.ok(options[1]!.includes('18 个可动部件'), options[1]);
    assert.ok(options[2]!.includes('备用清洁车'));
    assert.equal(options.some(t => t.includes('无轮底座') || t.includes('别项目') || t.includes('导入基模') || t.includes('18 个转子')), false);

    await priorSelect.selectOption('');
    await page.waitForFunction(() => !document.querySelector('.assemblyFitResult'));
    const fitCountBefore = requests.filter(r => r.method === 'model.assembly.fit').length;
    await button('求解装配').click();
    await page.getByRole('alert').filter({ hasText: /请选择已有可动参数模型/ }).waitFor();
    assert.equal(requests.filter(r => r.method === 'model.assembly.fit').length, fitCountBefore, '缺已有模型不发出请求');
    await priorSelect.selectOption(PRIOR_ID);
    await button('求解装配').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    const priorReq = requests.filter(r => r.method === 'model.assembly.fit').at(-1)!.params;
    assert.deepEqual(Object.keys(priorReq).sort(), ['detail', 'heightM', 'name', 'spec', 'views']);
    assert.deepEqual(priorReq.views, { sheet: SHEET }, '校正已有模型也基于同一张结构设计稿');
    assert.deepEqual(priorReq.spec, { parts: rotorParts });

    await priorSelect.selectOption(SECOND_PRIOR_ID);
    await page.waitForFunction(() => !document.querySelector('.assemblyFitResult'));
    assert.ok((await page.locator('.assemblyFit').innerText()).includes('参数已变更，请重新求解。'));
    await button('求解装配').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    const secondReq = requests.filter(r => r.method === 'model.assembly.fit').at(-1)!.params;
    assert.deepEqual(secondReq.spec, { parts: secondPriorParts }, '切换已有模型使用新模型的纯部件参数');
    assert.deepEqual(secondReq.views, { sheet: SHEET });

    await page.locator('input[id$="upload"]').setInputFiles({
      name: 'sheet-alt.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('SHEET_ALT'),
    });
    await page.locator('.assetVisualPreview img[src$="/media/' + SHEET_ALT + '.jpg"]').waitFor();
    await page.waitForFunction(() => !document.querySelector('.assemblyFitResult'));
    await button('用作结构设计稿').click();
    await page.getByText(/已确认将当前参考图用作结构设计稿/).waitFor();
    await page.waitForFunction((sheet: string) => {
      const img = document.querySelector('.propReconSheet img');
      return !!img && img.getAttribute('src') === '/media/' + sheet + '.jpg';
    }, SHEET_ALT);
    await button('求解装配').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    assert.deepEqual(requests.filter(r => r.method === 'model.assembly.fit').at(-1)!.params.views, { sheet: SHEET_ALT });

    await page.getByRole('radio', { name: '从设计稿新建', exact: true }).check();
    await page.waitForFunction(() => !document.querySelector('.assemblyFitResult'));
    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    const newSheetReq = requests.filter(r => r.method === 'model.assembly.fit').at(-1)!.params;
    assert.equal(newSheetReq.source, 'views');
    assert.deepEqual(newSheetReq.views, { sheet: SHEET_ALT });
    assert.equal('spec' in newSheetReq, false);
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
  } finally {
    await ctx.browser.close();
  }
});

test('静态重建与机械候选采用切换、恢复前模型、参数变更恢复且不串资产', {
  skip: !existsSync(chrome),
}, async () => {
  const ctx = await loadPage();
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests, state } = ctx;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const saves = () => requests.filter(r => r.method === 'library.save.one').map(r => r.params.asset as Record<string, unknown>);
  try {
    await openPropPanel(page);
    await page.locator('select[name="reconEngine"]').selectOption('visual-hull');
    await button('开始本机重建').click();
    await page.getByText('候选结果（尚未保存）').waitFor();
    const reconReq = requests.find(r => r.method === 'model.reconstruct.one')!.params;
    assert.deepEqual(reconReq.views, { sheet: SHEET }, '静态重建提交单张结构设计稿');
    await button('采用为道具模型（保存后生效）').click();
    await page.getByText(/已采用该候选模型/).waitFor();

    await openAssembly(page);
    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    await button('采用装配模型（保存道具后生效）').click();
    await page.getByText(/已采用该装配模型/).waitFor();

    await button('恢复采用前模型').click();
    await page.getByText('已恢复采用前的道具模型；点击底部「保存道具」后生效。').waitFor();
    await page.locator('.assemblyFit > summary').click();
    await page.getByText(/已采用该候选模型/).waitFor();
    await button('恢复采用前模型').click();
    await button('采用为道具模型（保存后生效）').waitFor({ state: 'visible' });

    await page.locator('select[name="reconEngine"]').selectOption('hunyuan3d-2mv');
    await page.getByText('参数已变更，请重新求解。').waitFor();
    assert.equal(await page.locator('.propReconResult').count(), 0, '改引擎旧静态候选失效');
    assert.equal(await page.locator('.propRecon').getByText(/已采用该候选模型/).count(), 0, '采用状态随候选失效');
    await button('保存道具').click();
    for (let i = 0; i < 80 && saves().length < 1; i++) await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(saves().length, 1);
    const saved = saves()[0]!;
    assert.equal(saved.modelSrc, ORIGINAL_MODEL, '参数变更后恢复采用前的原模型');
    assert.deepEqual(saved.propReconstruction, { views: { sheet: SHEET }, detail: 'high' });
    assert.equal((saved.propReconstruction as Record<string, unknown>).result, undefined, '旧静态结果不写入');
    assert.equal(state.reconMode, 'ok');
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
  } finally {
    await ctx.browser.close();
  }
});

test('展开机械路线无旧手选/旧投影入口；静态重建忙时展开仍可停止并保留状态', {
  skip: !existsSync(chrome),
}, async () => {
  const ctx = await loadPage();
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests, state } = ctx;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    await openPropPanel(page);
    await openAssembly(page);
    assert.equal(await page.locator('.propRecon input[type="file"]').count(), 0, '不存在手选三张/旧导入');
    assert.equal((await page.locator('.propRecon').innerText()).includes('手选三张'), false);
    assert.equal(await page.getByRole('button', { name: '从当前模型提取校验图', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '选择正面', exact: true }).count(), 0);
    await page.locator('.assemblyFit > summary').click();

    await page.locator('select[name="reconEngine"]').selectOption('visual-hull');
    state.reconMode = 'hold';
    await button('开始本机重建').click();
    await button('停止本机重建').waitFor({ state: 'visible' });
    await openAssembly(page);
    await button('停止本机重建').waitFor({ state: 'visible' });
    await page.getByText('正在从设计稿求解静态网格…').waitFor();
    await button('停止本机重建').click();
    await page.getByText('已停止本机重建，未改动原资产。').waitFor();
    assert.equal(requests.some(r => r.method === 'model.assembly.fit'), false);

    state.reconMode = 'fail';
    await page.locator('.assemblyFit > summary').click();
    await button('开始本机重建').click();
    await page.getByRole('alert').filter({ hasText: /本机重建失败/ }).waitFor();
    assert.equal(await page.locator('.propReconResult').count(), 0);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
  } finally {
    await ctx.browser.close();
  }
});

test('从设计稿新建：空模型库不阻塞、缺高拦截、失败重试、取消、切换失效、采用恢复与保存', {
  skip: !existsSync(chrome),
}, async () => {
  const ctx = await loadPage({ models: 'empty', newProject: true });
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests, state } = ctx;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const saves = () => requests.filter(r => r.method === 'library.save.one').map(r => r.params.asset as Record<string, unknown>);
  try {
    await openPropPanel(page);
    await openAssembly(page);
    assert.equal(await page.getByRole('radio', { name: '从设计稿新建', exact: true }).isChecked(), true);
    assert.equal(await page.locator('select[name="assemblyPriorModel"]').count(), 0);
    assert.equal(requests.some(r => r.method === 'model.list.all'), false, '默认从设计稿新建不读取模型库');
    assert.equal(requests.some(r => r.method === 'model.assembly.fit'), false, '仅点击建模按钮才发请求');

    await page.getByLabel('高度（米）').fill('');
    assert.match(await page.locator('.assemblyFitMissing').innerText(), /缺少有效高度/);
    await button('从设计稿建模').click();
    await page.getByRole('alert').filter({ hasText: /缺少有效高度/ }).waitFor();
    assert.equal(requests.some(r => r.method === 'model.assembly.fit'), false);
    await page.getByLabel('高度（米）').fill('0.9');

    state.assemblyMode = 'failOnce';
    await button('从设计稿建模').click();
    await page.getByRole('alert').filter({ hasText: /设计稿建模失败：装配优化脚本失败/ }).waitFor();
    assert.equal(await page.locator('.assemblyFitResult').count(), 0);
    await page.getByLabel('高度（米）').fill('0.91');
    await page.getByRole('alert').filter({ hasText: /设计稿建模失败/ }).waitFor({ state: 'detached' });
    await page.getByLabel('高度（米）').fill('0.9');
    await page.waitForTimeout(30);
    assert.equal(await page.getByRole('alert').filter({ hasText: /设计稿建模失败/ }).count(), 0, '输入变化后旧报错不恢复');
    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    const viewFits = () => requests.filter(r => r.method === 'model.assembly.fit');
    assert.equal(viewFits().length, 2, '失败后重试再次提交');
    const fitReq = viewFits().at(-1)!.params;
    assert.deepEqual(Object.keys(fitReq).sort(), ['detail', 'heightM', 'name', 'source', 'views']);
    assert.equal(fitReq.source, 'views');
    assert.equal('spec' in fitReq, false, '无模板请求不得携带旧模型 spec');
    assert.equal(fitReq.name, '小青');
    assert.equal(fitReq.heightM, 0.9);
    assert.equal(fitReq.detail, 'high');
    assert.deepEqual(fitReq.views, { sheet: SHEET });
    assert.equal(requests.some(r => r.method === 'model.generate.one'), false);
    assert.equal(requests.some(r => r.method === 'scene.build.one'), false);
    assert.ok((await page.locator('.assemblyFitResult').innerText()).includes('从设计稿新建'));

    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    await page.getByLabel('高度（米）').fill('1.1');
    await page.locator('.assemblyFitResult').waitFor({ state: 'detached' });
    state.assemblyMode = 'hold';
    await button('从设计稿建模').click();
    await button('取消求解').waitFor({ state: 'visible' });
    await button('取消求解').click();
    await page.getByText('已停止装配求解，未改动原模型。').waitFor();
    await page.waitForFunction(() => {
      const model = [...document.querySelectorAll('button')].find(b => b.textContent === '从设计稿建模');
      const save = [...document.querySelectorAll('button')].find(b => b.textContent === '保存道具');
      return !!model && !model.hasAttribute('disabled') && !!save && !save.hasAttribute('disabled');
    });
    assert.equal(await page.locator('.assemblyFitResult').count(), 0);
    await page.getByLabel('高度（米）').fill('0.9');

    state.assemblyMode = 'ok';
    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    await page.getByRole('radio', { name: '校正已有模型', exact: true }).check();
    await page.waitForFunction(() => !document.querySelector('.assemblyFitResult'));
    await page.locator('.assemblyFit').getByText('参数已变更，请重新求解。').waitFor();
    await page.getByRole('radio', { name: '从设计稿新建', exact: true }).check();
    await page.waitForTimeout(30);
    assert.equal(await page.locator('.assemblyFitResult').count(), 0, '切回模式不恢复旧候选');
    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    await page.getByLabel('道具名称').fill('小青改');
    await page.waitForFunction(() => !document.querySelector('.assemblyFitResult'));
    await page.locator('.assemblyFit').getByText('参数已变更，请重新求解。').waitFor();
    await page.getByLabel('道具名称').fill('小青');
    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    assert.equal(viewFits().at(-1)!.params.name, '小青');

    assert.equal(saves().length, 0);
    await button('采用装配模型（保存道具后生效）').click();
    await page.getByText(/已采用该装配模型/).waitFor();
    assert.equal(saves().length, 0, '采用本身不保存');
    await button('恢复采用前模型').click();
    await page.getByText('已恢复采用前的道具模型；点击底部「保存道具」后生效。').waitFor();
    assert.equal(await page.getByText(/已采用该装配模型/).count(), 0);
    await button('采用装配模型（保存道具后生效）').click();
    await page.getByText(/已采用该装配模型/).waitFor();
    await button('保存道具').click();
    for (let i = 0; i < 80 && saves().length < 1; i++) await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(saves().length, 1);
    const saved = saves()[0]!;
    assert.equal(saved.modelSrc, VIEWS_SRC, '保存从设计稿新建的模型');
    assert.equal(saved.series, undefined, '新建项目无需归属已有项目');
    assert.deepEqual(saved.propReconstruction, { views: { sheet: SHEET }, detail: 'high' });
    assert.equal((saved.propReconstruction as Record<string, unknown>).result, undefined, '不带旧静态 IoU');
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
  } finally {
    await ctx.browser.close();
  }
});

test('模型库读取失败不阻塞从设计稿新建，切到校正已有模型才显示先验错误', {
  skip: !existsSync(chrome),
}, async () => {
  const ctx = await loadPage({ models: 'fail', newProject: true });
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests } = ctx;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    await openPropPanel(page);
    await openAssembly(page);
    assert.equal(await page.locator('.assemblyFitErrorRow').count(), 0, '默认新建不显示先验错误');
    assert.equal(requests.some(r => r.method === 'model.list.all'), false);
    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    const fitReq = requests.filter(r => r.method === 'model.assembly.fit').at(-1)!.params;
    assert.equal(fitReq.source, 'views');
    assert.equal('spec' in fitReq, false);
    assert.deepEqual(fitReq.views, { sheet: SHEET });
    assert.equal(await page.locator('.assemblyFitErrorRow').count(), 0);

    await page.getByRole('radio', { name: '校正已有模型', exact: true }).check();
    await page.locator('.assemblyFitErrorRow').filter({ hasText: /模型列表读取失败：模型库离线/ }).waitFor();
    await page.getByRole('radio', { name: '从设计稿新建', exact: true }).check();
    await page.waitForFunction(() => !document.querySelector('.assemblyFitErrorRow'));
    await button('从设计稿建模').waitFor({ state: 'visible' });
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
  } finally {
    await ctx.browser.close();
  }
});

test('后台模型列表刷新不覆盖用户显式选择的来源', {
  skip: !existsSync(chrome),
}, async () => {
  const ctx = await loadPage({ models: 'empty', newProject: true });
  const { page, state, errors, consoleErrors, externalRequests, unknownRequests } = ctx;
  try {
    await openPropPanel(page);
    state.modelsDelay = true;
    await page.locator('.assemblyFit > summary').click();
    assert.equal(await page.getByRole('radio', { name: '从设计稿新建', exact: true }).isChecked(), true);
    await page.getByRole('radio', { name: '校正已有模型', exact: true }).check();
    const select = page.locator('select[name="assemblyPriorModel"]');
    await select.waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const el = document.querySelector('select[name="assemblyPriorModel"]');
      return !!el && el.textContent!.includes('当前项目暂无可动模型');
    });
    assert.equal(await page.getByRole('radio', { name: '校正已有模型', exact: true }).isChecked(), true, '显式选择校正已有模型后不被切回');
    assert.equal(await select.count(), 1);
    assert.equal(await page.getByRole('button', { name: '求解装配', exact: true }).count(), 1);
    await page.getByRole('radio', { name: '从设计稿新建', exact: true }).check();
    await page.waitForTimeout(600);
    assert.equal(await page.getByRole('radio', { name: '从设计稿新建', exact: true }).isChecked(), true, '显式选择从设计稿新建后不被切回');
    assert.equal(await page.locator('select[name="assemblyPriorModel"]').count(), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
  } finally {
    await ctx.browser.close();
  }
});

test('从设计稿新建：后置真实警告优先展示、重复合并且首屏不超过两条', {
  skip: !existsSync(chrome),
}, async () => {
  const ctx = await loadPage({ models: 'empty', newProject: true });
  const { page, errors, consoleErrors, externalRequests, unknownRequests, state } = ctx;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  try {
    await openPropPanel(page);
    await openAssembly(page);
    state.assemblyMode = 'risk';
    await button('从设计稿建模').click();
    await page.locator('.assemblyFitResult').waitFor({ state: 'visible' });
    const firstScreen = await page.locator('.assemblyFitWarnings > ul > li').allTextContents();
    assert.ok(firstScreen.length <= 2, '首屏最多两条: ' + JSON.stringify(firstScreen));
    assert.equal(firstScreen.length, 2, '两条独立高危警告优先展示');
    assert.match(firstScreen[0]!, /旋转范围重叠约 32\.0 mm/);
    assert.match(firstScreen[0]!, /请核对间距/);
    assert.match(firstScreen[0]!, /包络风险提示/);
    assert.match(firstScreen[1]!, /主体壳体宽度 0\.72 m 超出/);
    assert.equal(firstScreen.some(text => /观测|对称假设|合成测量说明|beforePx/.test(text)), false, '假设与一般测量不占据高危首屏');
    assert.equal(firstScreen.filter(text => /旋转范围重叠约 32\.0 mm/.test(text)).length, 1, '重复警告合并');
    const details = page.locator('.assemblyFitWarningDetails');
    await details.locator('summary').click();
    await details.locator('ul > li').first().waitFor({ state: 'visible' });
    assert.equal(await details.locator('ul > li').count(), 7, '折叠详情保留全部原始条目');
    const expanded = await details.innerText();
    assert.match(expanded, /轮刷截面来自结构设计稿立面观测/);
    assert.match(expanded, /壳体背面由左右对称假设补足/);
    assert.match(expanded, /合成测量说明 1/);
    assert.match(expanded, /请核对间距/);
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
  } finally {
    await ctx.browser.close();
  }
});

test('旧道具资产兼容：旧三视图历史只读提示 30 格稿，不能启动结构稿建模，保存仍保留旧来源', {
  skip: !existsSync(chrome),
}, async () => {
  const ctx = await loadPage({ legacy: 'old-views' });
  const { page, requests, errors, consoleErrors, externalRequests, unknownRequests } = ctx;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const saves = () => requests.filter(r => r.method === 'library.save.one').map(r => r.params.asset as Record<string, unknown>);
  try {
    await openPropPanel(page);
    const panelText = await page.locator('.propRecon').innerText();
    assert.match(panelText, /当前参考图不是\s*30\s*格结构设计稿[^。]*重新生成或导入/);
    assert.equal(panelText.includes('24 格'), false, '旧稿提示不残留 24 格');
    assert.equal(await page.locator('.propReconSheet').count(), 0, '旧三张分图不显示为结构设计稿');
    const formText = await page.locator('dialog').innerText();
    assert.match(formText, /需重新生成或导入一张.*结构设计稿/);
    assert.match(formText, /保留了旧参考图历史记录（只读兼容，不删除）/);

    await openAssembly(page);
    assert.match(await page.locator('.assemblyFitMissing').innerText(), /缺少结构设计稿/);
    await button('从设计稿建模').click();
    await page.getByRole('alert').filter({ hasText: /缺少结构设计稿/ }).waitFor();
    assert.equal(requests.some(r => r.method === 'model.assembly.fit'), false, '旧图不能直接作为新建输入');
    assert.equal(requests.some(r => r.method === 'model.reconstruct.one'), false);

    await button('保存道具').click();
    for (let i = 0; i < 80 && saves().length < 1; i++) await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(saves().length, 1, '旧资产仍可保存');
    const saved = saves()[0]!;
    assert.equal(saved.modelSrc, ORIGINAL_MODEL);
    assert.deepEqual(saved.propReconstruction, {
      views: { front: FRONT, left: LEFT, back: BACK }, detail: 'high',
    }, '旧三视图来源历史记录只读保留，不丢失不覆盖');
    assert.deepEqual(errors, []);
    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(externalRequests, []);
    assert.equal(unknownRequests.length, 0, unknownRequests.join(','));
  } finally {
    await ctx.browser.close();
  }
});
