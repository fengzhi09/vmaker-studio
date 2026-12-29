import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('等待超时：' + label);
}

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import { AssetLibrary } from './AssetLibrary';
  createRoot(document.querySelector('#root')).render(
    <main style={{ padding: 20 }}><AssetLibrary /></main>
  );
`;

async function mount() {
  const entry = fileURLToPath(new URL('./__paid_assets_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'PaidAssetsFixture', formats: ['iife'] } },
    plugins: [{
      name: 'paid-assets-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? fixture : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.setDefaultTimeout(6000);
  await page.addInitScript(() => {
    const target = window as unknown as {
      __previewCalls?: unknown[];
      previewModel?: (canvas: HTMLCanvasElement, spec: unknown, rotation: unknown) => Promise<void>;
    };
    target.__previewCalls = [];
    target.previewModel = async (canvas, spec, rotation) => {
      target.__previewCalls!.push({ spec, rotation, width: canvas.width, height: canvas.height });
    };
  });
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));
  const reload = async () => {
    await page.goto('http://127.0.0.1:' + address.port);
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
  };
  return {
    page, reload, errors,
    close: async () => { server.close(); await browser.close(); },
  };
}

type CatalogItem = {
  id: string; name: string; kind: 'model' | 'scene';
  priceCents: number; size: number; description: string; owned: boolean; listed?: boolean;
};

function makeItem(overrides: Partial<CatalogItem> = {}): CatalogItem {
  return {
    id: 'mdl-001', name: '机械齿轮箱', kind: 'model', priceCents: 1990, size: 1572864,
    description: '可拆装工业机械模型', owned: false, listed: true, ...overrides,
  };
}

function makeState(overrides: Record<string, unknown> = {}) {
  return {
    stateCalls: 0,
    catalogCalls: 0,
    downloads: [] as unknown[],
    grants: [] as unknown[],
    publishes: [] as unknown[],
    edits: [] as unknown[],
    listings: [] as unknown[],
    imports: [] as unknown[],
    models: [] as unknown[],
    importStatus: 200,
    importBody: { src: 'a'.repeat(64) } as unknown,
    publishError: '',
    publishGate: null as Promise<void> | null,
    editGate: null as Promise<void> | null,
    listingGate: null as Promise<void> | null,
    teamState: {
      user: null,
      team: null,
      shares: [],
    } as Record<string, unknown>,
    catalog: [makeItem()] as CatalogItem[],
    downloadGate: null as Promise<void> | null,
    ...overrides,
  };
}

function wire(page: any, state: ReturnType<typeof makeState>) {
  return page.routeWebSocket('**/ws', (socket: any) => socket.onMessage(async (message: any) => {
    const { id, method, params } = JSON.parse(String(message));
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    const fail = (msg: string) => socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: msg } }));
    if (method === 'library.list.all') { reply({ revision: 0, assets: [] }); return; }
    if (method === 'model.list.all') { reply({ revision: 1, assets: structuredClone(state.models) }); return; }
    if (method === 'team.state') {
      state.stateCalls += 1;
      reply(structuredClone(state.teamState));
      return;
    }
    if (method === 'team.catalog') {
      state.catalogCalls += 1;
      reply({ items: structuredClone(state.catalog) });
      return;
    }
    if (method === 'team.download') {
      state.downloads.push(structuredClone(params ?? {}));
      if (state.downloadGate) await state.downloadGate;
      reply({ id: 'saved-' + String(params?.itemId ?? 'x'), name: '机械齿轮箱' });
      return;
    }
    if (method === 'provider.settings.get') {
      reply({
        revision: 1,
        routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'minimax' },
        local: {}, choices: {}, minimaxHasKey: false, mcodeInstalled: true,
        music: { revision: 1, provider: 'official', profiles: {} },
      });
      return;
    }
    if (method === 'team.admin.grant') {
      state.grants.push(structuredClone(params ?? {}));
      reply({ ok: true });
      return;
    }
    if (method === 'team.admin.publish') {
      const published = structuredClone(params ?? {}) as { name: string; kind: string; priceCents: number; description: string };
      state.publishes.push(published);
      if (state.publishError) { fail(state.publishError); return; }
      if (state.publishGate) await state.publishGate;
      const item = {
        id: 'new-' + state.publishes.length, name: published.name, kind: published.kind as 'model' | 'scene',
        priceCents: published.priceCents, size: 4096, description: published.description, listed: true, owned: false,
      };
      state.catalog = [...state.catalog, item];
      reply({ item });
      return;
    }
    if (method === 'team.admin.edit') {
      const edit = structuredClone(params ?? {}) as { itemId: string; name: string; kind: 'model' | 'scene'; priceCents: number; description: string };
      state.edits.push(edit);
      if (state.editGate) await state.editGate;
      state.catalog = state.catalog.map(item => item.id === edit.itemId ? { ...item, name: edit.name, kind: edit.kind, priceCents: edit.priceCents, description: edit.description } : item);
      reply({ ok: true });
      return;
    }
    if (method === 'team.admin.listing') {
      const change = structuredClone(params ?? {}) as { itemId: string; listed: boolean };
      state.listings.push(change);
      if (state.listingGate) await state.listingGate;
      state.catalog = state.catalog.map(item => item.id === change.itemId ? { ...item, listed: change.listed } : item);
      reply({ ok: true });
      return;
    }
    fail('未预期请求 ' + method);
  }));
}

async function wireImport(page: any, state: ReturnType<typeof makeState>) {
  await page.route('**/models/import', async (route: any) => {
    const request = route.request();
    state.imports.push({
      contentType: request.headers()['content-type'],
      bytes: request.postDataBuffer()?.length ?? 0,
    });
    await route.fulfill({
      status: state.importStatus,
      contentType: 'application/json',
      body: JSON.stringify(state.importBody),
    });
  });
}

test('付费素材：游客浏览公开目录、价格与编号与筛选，登录门不展示已购空态，空公开目录区分登录', { skip: !existsSync(chrome) }, async () => {
  const state = makeState({
    teamState: { user: null, team: null, shares: [] },
    catalog: [
      makeItem(),
      makeItem({ id: 'scn-002', name: '雨夜街角', kind: 'scene', priceCents: 350, size: 2048, description: '赛博感街角场景' }),
    ],
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const root = page.locator('#libraryView');
    await root.getByRole('button', { name: '付费素材' }).click();
    await root.getByRole('heading', { name: '机械齿轮箱' }).waitFor();
    await root.getByRole('heading', { name: '我的已购资产' }).waitFor();
    await root.getByText('尚未登录', { exact: true }).waitFor();
    await root.getByText('登录后核对模型与场景权限与已购状态；未登录前不显示已购列表。').waitFor();
    await root.getByRole('button', { name: '进入团队登录' }).waitFor();
    assert.ok(!(await root.locator('.paidLoginGate').innerText()).includes('资源空态'));
    assert.equal(await root.getByText('暂无资源', { exact: true }).count(), 0);
    await root.getByText('¥19.90', { exact: true }).waitFor();
    await root.getByText('¥3.50', { exact: true }).waitFor();
    await root.getByText(/大小 1\.50 MB · 编号 mdl-001/).waitFor();
    await root.getByText(/大小 2\.00 KB · 编号 scn-002/).waitFor();
    await root.getByText('3D 场景', { exact: true }).first().waitFor();
    assert.equal(await root.getByText('未购', { exact: true }).count(), 2);
    assert.equal(await root.getByRole('button', { name: '下载到 3D 模型库' }).count(), 0);
    assert.equal(await root.locator('.paidAdmin').count(), 0);
    assert.equal(await root.locator('.paidConfirm').count(), 0);

    const filters = root.getByRole('group', { name: '付费素材分类' });
    await filters.getByRole('button', { name: '3D 场景' }).click();
    await until(async () => await root.locator('.paidGrid article').count() === 1, 'scene filter');
    assert.match(await root.locator('.paidGrid article').innerText(), /雨夜街角/);
    await filters.getByRole('button', { name: '3D 模型' }).click();
    await until(async () => await root.locator('.paidGrid article').count() === 1, 'model filter');
    assert.match(await root.locator('.paidGrid article').innerText(), /机械齿轮箱/);
    await filters.getByRole('button', { name: '全部' }).click();
    await until(async () => await root.locator('.paidGrid article').count() === 2, 'all filter');

    state.catalog = [];
    await root.getByRole('button', { name: '刷新' }).click();
    await root.getByText('暂无资源', { exact: true }).waitFor();
    await root.getByText('公开市集暂无可售的 3D 模型或 3D 场景；已购资产需要登录后核对。').waitFor();
    await root.getByRole('button', { name: '进入团队登录' }).waitFor();
    assert.equal(await root.locator('.paidGrid article').count(), 0);
    await until(() => state.catalogCalls >= 2, 'catalog refreshed');
    assert.equal(state.downloads.length, 0);
    assert.equal(state.grants.length, 0);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('付费素材：游客点击进入团队登录打开真实团队设置，登录后关闭返回并刷新已购状态', { skip: !existsSync(chrome) }, async () => {
  const state = makeState({
    teamState: { user: null, team: null, shares: [] },
    catalog: [makeItem()],
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const root = page.locator('#libraryView');
    await root.getByRole('button', { name: '付费素材' }).click();
    await root.getByRole('button', { name: '进入团队登录' }).click();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    const teamTab = dialog.getByRole('tab', { name: '团队设置' });
    assert.equal(await teamTab.getAttribute('aria-selected'), 'true');
    const loginForm = dialog.locator('form[aria-label="团队登录"]');
    await loginForm.waitFor();
    await dialog.getByText('邮箱与手机号需要同时提供。').waitFor();
    assert.equal(await loginForm.locator('input[autocomplete="email"]').isVisible(), true);
    assert.equal(await loginForm.locator('input[autocomplete="tel"]').isVisible(), true);
    const stateCallsBeforeClose = state.stateCalls;

    state.teamState = {
      user: { email: 'buyer@example.com', phone: '13800000000', hasPassword: true, isAdmin: false },
      team: null, shares: [],
    };
    state.catalog = [makeItem({ owned: true })];
    await dialog.getByRole('button', { name: '关闭' }).click();
    await until(async () => await dialog.count() === 0, 'settings dialog closed');
    await until(() => state.stateCalls > stateCallsBeforeClose, 'team state refreshed after login');
    await root.getByText('已开通', { exact: true }).waitFor();
    await root.getByRole('button', { name: '下载到 3D 模型库' }).waitFor();
    assert.equal(await root.locator('.paidLoginGate').count(), 0);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('付费素材：非管理员已购可防重复下载入本机模型库，未购不提供下载，管理员入口隐藏', { skip: !existsSync(chrome) }, async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const state = makeState({
    teamState: {
      user: { email: 'buyer@example.com', phone: '13800000000', hasPassword: true, isAdmin: false },
      team: null, shares: [],
    },
    catalog: [
      makeItem({ owned: true }),
      makeItem({ id: 'scn-002', name: '雨夜街角', kind: 'scene', priceCents: 350, size: 2048, description: '赛博感街角场景', owned: false }),
    ],
    downloadGate: gate,
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const root = page.locator('#libraryView');
    await root.getByRole('button', { name: '付费素材' }).click();
    await root.getByText('已开通', { exact: true }).waitFor();
    assert.equal(await root.getByText('未购', { exact: true }).count(), 1);
    assert.equal(await root.getByRole('button', { name: '下载到 3D 模型库' }).count(), 1);
    assert.equal(await root.locator('.paidAdmin').count(), 0);
    await root.getByText('未购买 · 线下收款后由平台管理员按买家邮箱和素材编号单件开通。').waitFor();

    const button = root.getByRole('button', { name: '下载到 3D 模型库' });
    await button.dblclick();
    await until(() => state.downloads.length === 1, 'download once');
    await root.getByRole('button', { name: '下载中…' }).waitFor();
    assert.equal(await root.getByRole('button', { name: '下载中…' }).isDisabled(), true);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(state.downloads.length, 1, '重复点击不得重复下载');
    assert.deepEqual(state.downloads[0], { itemId: 'mdl-001' });
    release();
    await root.getByText('已导入本机 3D 模型库：机械齿轮箱', { exact: true }).waitFor();
    await until(() => root.getByRole('button', { name: '下载到 3D 模型库' }).isEnabled(), 'download re-enabled');
    await root.getByRole('button', { name: '下载到 3D 模型库' }).click();
    await until(() => state.downloads.length === 2, 'repeat download allowed');
    assert.equal(state.grants.length, 0);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    release();
    await close();
  }
});

test('付费素材：管理员看到明确目标与确认后按邮箱开通或撤销，接口传参符合契约', { skip: !existsSync(chrome) }, async () => {
  const state = makeState({
    teamState: {
      user: { email: 'admin@example.com', phone: '13900000000', hasPassword: true, isAdmin: true },
      team: null, shares: [],
    },
    catalog: [makeItem()],
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const root = page.locator('#libraryView');
    await root.getByRole('button', { name: '付费素材' }).click();
    await root.getByText('管理员当前目标：', { exact: false }).waitFor();
    await root.getByText(/管理员当前目标：.*机械齿轮箱.*（编号 mdl-001）/).waitFor();
    assert.equal(await root.locator('.paidAdmin').count(), 1);
    const emailInput = root.getByLabel('买家邮箱');
    await emailInput.fill('not-an-email');
    await root.getByRole('button', { name: '开通授权' }).click();
    await root.getByText('请输入有效的买家邮箱。').waitFor();
    assert.equal(state.grants.length, 0);

    await emailInput.fill('buyer@example.com');
    await root.getByRole('button', { name: '开通授权' }).click();
    await root.getByText('确认将「机械齿轮箱」（编号 mdl-001）开通给 buyer@example.com？').waitFor();
    assert.equal(state.grants.length, 0, '确认前不得提交');
    await root.getByRole('button', { name: '确认开通' }).click();
    await until(() => state.grants.length === 1, 'grant once');
    assert.deepEqual(state.grants[0], { email: 'buyer@example.com', itemId: 'mdl-001', enabled: true });
    await root.getByText('已为 buyer@example.com 开通「机械齿轮箱」（编号 mdl-001）。').waitFor();
    await until(() => state.catalogCalls >= 2, 'catalog refreshed after grant');

    await emailInput.fill('buyer@example.com');
    await root.getByRole('button', { name: '撤销授权' }).click();
    await root.getByText('确认从 buyer@example.com 撤销「机械齿轮箱」（编号 mdl-001）的授权？').waitFor();
    await root.getByRole('button', { name: '确认撤销' }).click();
    await until(() => state.grants.length === 2, 'revoke once');
    assert.deepEqual(state.grants[1], { email: 'buyer@example.com', itemId: 'mdl-001', enabled: false });
    await root.getByText('已为 buyer@example.com 撤销「机械齿轮箱」（编号 mdl-001）。').waitFor();

    state.catalog = [makeItem({ owned: true })];
    await root.getByRole('button', { name: '刷新' }).click();
    await root.getByText('已开通', { exact: true }).waitFor();
    await root.getByRole('button', { name: '下载到 3D 模型库' }).waitFor();
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});


test('付费素材：管理员空目录显示上架管理，手选 GLB 校验预览并防重复首次上架，也可选本机原始 GLB', { skip: !existsSync(chrome) }, async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const rawSrc = 'b'.repeat(64);
  const state = makeState({
    teamState: {
      user: { email: 'admin@example.com', phone: '', hasPassword: true, isAdmin: true },
      team: null, shares: [],
    },
    catalog: [],
    publishGate: gate,
    models: [
      { id: 'raw-1', name: '原始齿轮', spec: { base: { src: rawSrc }, parts: [] } },
      {
        id: 'raw-2', name: '带部件模型',
        spec: {
          base: { src: 'c'.repeat(64) },
          parts: [{ shape: 'box', name: '方块', color: '#65dbc2', position: [0, 0, 0], rotation: [0, 0, 0], size: [1, 1, 1] }],
        },
      },
    ],
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wireImport(page, state);
    await wire(page, state);
    await reload();
    const root = page.locator('#libraryView');
    await root.getByRole('button', { name: '付费素材' }).click();
    await root.getByText('暂无资源', { exact: true }).waitFor();
    await root.getByRole('button', { name: '上架管理' }).click();
    await root.getByRole('heading', { name: '上架管理' }).waitFor();
    await root.getByRole('button', { name: '返回付费素材' }).waitFor();
    await root.getByText('目录中还没有付费素材。').waitFor();
    await root.getByText(/上架会把原始 GLB 发送至 Relay/).waitFor();

    await root.locator('input[type=file]').setInputFiles({
      name: '机械齿轮箱.glb', mimeType: 'model/gltf-binary', buffer: Buffer.from('glTF-test'),
    });
    await until(async () => await root.getByLabel('名称', { exact: true }).inputValue() === '机械齿轮箱', 'auto name');
    await until(() => state.imports.length === 1, 'glb imported');
    assert.deepEqual(state.imports[0], { contentType: 'application/octet-stream', bytes: 9 });
    await until(async () => await page.evaluate(() => ((window as any).__previewCalls?.length ?? 0)) > 0, 'preview called');
    const previewCalls = await page.evaluate(() => (window as any).__previewCalls as Array<{ spec: any; rotation: number[] }>);
    assert.equal(previewCalls[0].spec.base.src, 'a'.repeat(64));
    assert.equal(previewCalls[0].spec.parts.length, 0);
    assert.deepEqual(previewCalls[0].rotation, [20, 25, 0]);
    await root.locator('.paidAdminPreview canvas').waitFor();
    assert.equal(await root.getByRole('radio', { name: '3D 模型' }).isChecked(), true);
    await root.getByLabel('价格（元）', { exact: true }).fill('19.90');
    await root.getByRole('button', { name: '确认上架' }).dblclick();
    await until(() => state.publishes.length === 1, 'publish once');
    await root.getByRole('button', { name: '上架中…' }).waitFor();
    assert.equal(await root.getByRole('button', { name: '上架中…' }).isDisabled(), true);
    await root.getByText('正在上传 GLB 至 Relay 并上架…', { exact: true }).waitFor();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(state.publishes.length, 1, '重复点击不得重复上架');
    assert.deepEqual(state.publishes[0], {
      src: 'a'.repeat(64), name: '机械齿轮箱', kind: 'model', priceCents: 1990, description: '机械齿轮箱',
    });
    release();
    await root.getByText('已上架「机械齿轮箱」（编号 new-1，售价 ¥19.90）。', { exact: true }).waitFor();
    await root.locator('.paidAdminItemMeta').filter({ hasText: '编号 new-1' }).waitFor();
    await root.getByText('在售', { exact: true }).waitFor();
    await until(async () => await root.getByLabel('名称', { exact: true }).inputValue() === '', 'form reset');
    assert.equal(await root.getByLabel('价格（元）', { exact: true }).inputValue(), '');
    assert.equal(state.imports.length, 1);

    const selector = root.getByLabel('或从本机模型库选择原始 GLB');
    await until(async () => (await selector.locator('option').count()) === 2, 'raw library loaded');
    const optionTexts = await selector.locator('option').allTextContents();
    assert.ok(optionTexts.some(text => text.includes('原始齿轮')));
    assert.ok(!optionTexts.some(text => text.includes('带部件模型')));
    await selector.selectOption(rawSrc);
    await until(async () => await root.getByLabel('名称', { exact: true }).inputValue() === '原始齿轮', 'library name');
    await until(async () => await page.evaluate(() => ((window as any).__previewCalls?.length ?? 0)) > 1, 'library preview');
    const libraryCalls = await page.evaluate(() => (window as any).__previewCalls as Array<{ spec: any }>);
    assert.equal(libraryCalls[1].spec.base.src, rawSrc);
    await root.getByLabel('价格（元）', { exact: true }).fill('2.5');
    await root.getByRole('button', { name: '确认上架' }).click();
    await until(() => state.publishes.length === 2, 'library publish');
    assert.deepEqual(state.publishes[1], {
      src: rawSrc, name: '原始齿轮', kind: 'model', priceCents: 250, description: '原始齿轮',
    });
    await root.getByText('已上架「原始齿轮」（编号 new-2，售价 ¥2.50）。', { exact: true }).waitFor();
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    release();
    await close();
  }
});

test('付费素材：管理页校验焦点与金额换算、检索编辑、下架确认保留已购并重新上架，手机不溢出', { skip: !existsSync(chrome) }, async () => {
  const legacy = makeItem();
  delete (legacy as Record<string, unknown>).listed;
  const state = makeState({
    teamState: {
      user: { email: 'admin@example.com', phone: '', hasPassword: true, isAdmin: true },
      team: null, shares: [],
    },
    catalog: [
      legacy,
      makeItem({ id: 'scn-002', name: '雨夜街角', kind: 'scene', priceCents: 350, size: 2048, description: '赛博感街角场景', listed: false }),
    ],
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wireImport(page, state);
    await wire(page, state);
    await reload();
    const root = page.locator('#libraryView');
    await root.getByRole('button', { name: '付费素材' }).click();
    await root.getByRole('heading', { name: '机械齿轮箱' }).waitFor();
    await root.getByRole('button', { name: '上架管理' }).click();
    await root.getByRole('heading', { name: '上架管理' }).waitFor();
    await until(async () => await root.getByText('在售', { exact: true }).count() === 1, 'legacy listed true');
    assert.equal(await root.getByText('已下架', { exact: true }).count(), 1);

    const search = root.getByLabel('检索名称或编号', { exact: true });
    await search.fill('scn-002');
    await until(async () => await root.locator('.paidAdminItem').count() === 1, 'filter by id');
    assert.ok((await root.locator('.paidAdminItem').first().innerText()).includes('雨夜街角'));
    await search.fill('齿轮');
    await until(async () => await root.locator('.paidAdminItem').count() === 1, 'filter by name');
    assert.ok((await root.locator('.paidAdminItem').first().innerText()).includes('机械齿轮箱'));
    await search.fill('');
    await until(async () => await root.locator('.paidAdminItem').count() === 2, 'filter cleared');

    await root.getByRole('button', { name: '确认上架' }).click();
    await root.getByText('请选择 .glb 文件或本机模型库中的原始 GLB。', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('type')), 'file');
    assert.equal(state.publishes.length, 0);

    await root.locator('input[type=file]').setInputFiles({ name: '新齿轮.glb', mimeType: 'model/gltf-binary', buffer: Buffer.from('glb') });
    await until(async () => await root.getByLabel('名称', { exact: true }).inputValue() === '新齿轮', 'file name');
    const priceInput = root.getByLabel('价格（元）', { exact: true });
    await priceInput.fill('12.345');
    await root.getByRole('button', { name: '确认上架' }).click();
    await root.getByText('价格最多保留两位小数。', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('name')), 'priceYuan');
    await priceInput.fill('0');
    await root.getByRole('button', { name: '确认上架' }).click();
    await root.getByText('价格必须大于 0 元。', { exact: true }).waitFor();
    const desc = root.getByLabel('简介（可选）', { exact: true });
    await desc.fill('第一行\n第二行');
    await priceInput.fill('0.10');
    await root.getByRole('button', { name: '确认上架' }).click();
    await root.getByText('素材简介不能包含控制字符。', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('name')), 'description');
    assert.equal(state.publishes.length, 0);
    await desc.fill('');
    await root.getByRole('button', { name: '确认上架' }).click();
    await until(() => state.publishes.length === 1, 'publish 0.10');
    assert.deepEqual(state.publishes[0], {
      src: 'a'.repeat(64), name: '新齿轮', kind: 'model', priceCents: 10, description: '新齿轮',
    });
    await root.getByText('已上架「新齿轮」（编号 new-1，售价 ¥0.10）。', { exact: true }).waitFor();
    await root.locator('.paidAdminItemMeta').filter({ hasText: '编号 new-1' }).waitFor();

    const row = root.locator('.paidAdminItem').filter({ hasText: '机械齿轮箱' });
    await row.getByRole('button', { name: '编辑' }).click();
    await root.getByRole('heading', { name: '编辑素材' }).waitFor();
    await root.getByText(/无需重新上传文件，已售原件不可更换/).waitFor();
    assert.equal(await root.locator('input[type=file]').count(), 0);
    await root.getByLabel('名称', { exact: true }).fill('机械齿轮箱 Pro');
    await root.getByRole('radio', { name: '3D 场景' }).check();
    await root.getByLabel('价格（元）', { exact: true }).fill('29.99');
    await root.getByLabel('简介', { exact: true }).fill('更新后的工业场景');
    await root.getByRole('button', { name: '保存修改' }).click();
    await until(() => state.edits.length === 1, 'edited');
    assert.deepEqual(state.edits[0], {
      itemId: 'mdl-001', name: '机械齿轮箱 Pro', kind: 'scene', priceCents: 2999, description: '更新后的工业场景',
    });
    await root.getByText('已保存「机械齿轮箱 Pro」的修改。', { exact: true }).waitFor();
    await root.getByText('机械齿轮箱 Pro', { exact: true }).waitFor();

    const editedRow = root.locator('.paidAdminItem').filter({ hasText: '机械齿轮箱 Pro' });
    await editedRow.getByRole('button', { name: '编辑' }).click();
    await root.getByLabel('简介', { exact: true }).fill('');
    await root.getByRole('button', { name: '保存修改' }).click();
    await root.getByText('请输入素材简介（1–2000 个字符）。', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('name')), 'description');
    assert.equal(state.edits.length, 1);
    await root.getByRole('button', { name: '取消编辑' }).click();
    await root.getByRole('heading', { name: '上架新素材' }).waitFor();

    await editedRow.getByRole('button', { name: '下架' }).click();
    await root.getByText(/已购用户保留授权并仍可继续下载/).waitFor();
    assert.equal(state.listings.length, 0);
    await root.getByRole('button', { name: '取消' }).click();
    assert.equal(state.listings.length, 0);
    await editedRow.getByRole('button', { name: '下架' }).click();
    await root.getByRole('button', { name: '确认下架' }).click();
    await until(() => state.listings.length === 1, 'unlisted');
    assert.deepEqual(state.listings[0], { itemId: 'mdl-001', listed: false });
    await root.getByText('已下架「机械齿轮箱 Pro」，已购用户保留授权并可继续下载。', { exact: true }).waitFor();
    await until(async () => await editedRow.getByText('已下架', { exact: true }).count() === 1, 'unlisted badge');
    await editedRow.getByRole('button', { name: '重新上架' }).click();
    await until(() => state.listings.length === 2, 'relisted');
    assert.deepEqual(state.listings[1], { itemId: 'mdl-001', listed: true });
    await root.getByText('已重新上架「机械齿轮箱 Pro」，新买家可见并可开通。', { exact: true }).waitFor();
    await until(async () => await editedRow.getByText('在售', { exact: true }).count() === 1, 'listed badge');

    await page.setViewportSize({ width: 390, height: 844 });
    const widths = await page.evaluate(() => {
      const el = document.querySelector('.paidAssets') as HTMLElement;
      return { scroll: el.scrollWidth, client: el.clientWidth };
    });
    assert.ok(widths.scroll <= widths.client + 1, '管理页手机宽度溢出：' + JSON.stringify(widths));
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});

test('付费素材：已下架已购用户仍可见可下载，管理员不能新开通但可撤销，非管理员无管理入口', { skip: !existsSync(chrome) }, async () => {
  const state = makeState({
    teamState: {
      user: { email: 'buyer@example.com', phone: '', hasPassword: true, isAdmin: false },
      team: null, shares: [],
    },
    catalog: [
      makeItem({ owned: true, listed: false }),
      makeItem({ id: 'scn-002', name: '雨夜街角', kind: 'scene', priceCents: 350, size: 2048, description: '赛博感街角场景', owned: false, listed: true }),
    ],
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    const root = page.locator('#libraryView');
    await root.getByRole('button', { name: '付费素材' }).click();
    await root.getByText('已开通', { exact: true }).waitFor();
    await root.getByText('已下架', { exact: true }).waitFor();
    await root.getByText('素材已下架 · 已购用户保留授权，仍可继续下载。', { exact: true }).waitFor();
    assert.equal(await root.getByRole('button', { name: '上架管理' }).count(), 0);
    assert.equal(await root.getByRole('button', { name: '下载到 3D 模型库' }).count(), 1);
    await root.getByRole('button', { name: '下载到 3D 模型库' }).click();
    await until(() => state.downloads.length === 1, 'unlisted owned download');
    assert.deepEqual(state.downloads[0], { itemId: 'mdl-001' });
    await root.getByText('已导入本机 3D 模型库：机械齿轮箱', { exact: true }).waitFor();
    assert.equal(await root.getByText('未购', { exact: true }).count(), 1);
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }

  const adminState = makeState({
    teamState: {
      user: { email: 'admin@example.com', phone: '', hasPassword: true, isAdmin: true },
      team: null, shares: [],
    },
    catalog: [makeItem({ owned: true, listed: false })],
  });
  const admin = await mount();
  try {
    await wire(admin.page, adminState);
    await admin.reload();
    const root = admin.page.locator('#libraryView');
    await root.getByRole('button', { name: '付费素材' }).click();
    await root.getByText(/素材已下架：不能新开通授权/).waitFor();
    await root.getByLabel('买家邮箱').fill('buyer@example.com');
    assert.equal(await root.getByRole('button', { name: '开通授权' }).isDisabled(), true);
    assert.equal(await root.getByRole('button', { name: '撤销授权' }).isEnabled(), true);
    await root.getByRole('button', { name: '撤销授权' }).click();
    await root.getByText('确认从 buyer@example.com 撤销「机械齿轮箱」（编号 mdl-001）的授权？').waitFor();
    await root.getByRole('button', { name: '确认撤销' }).click();
    await until(() => adminState.grants.length === 1, 'revoke unlisted');
    assert.deepEqual(adminState.grants[0], { email: 'buyer@example.com', itemId: 'mdl-001', enabled: false });
    await root.getByText('已为 buyer@example.com 撤销「机械齿轮箱」（编号 mdl-001）。').waitFor();
    assert.equal(admin.errors.length, 0, admin.errors.map(error => error.message).join('; '));
  } finally {
    await admin.close();
  }
});

test('付费素材：管理页导入与发布失败错误可见且可重试', { skip: !existsSync(chrome) }, async () => {
  const state = makeState({
    teamState: {
      user: { email: 'admin@example.com', phone: '', hasPassword: true, isAdmin: true },
      team: null, shares: [],
    },
    catalog: [],
    importStatus: 422,
    importBody: { error: 'GLB 内容校验失败' },
  });
  const { page, reload, errors, close } = await mount();
  try {
    await wireImport(page, state);
    await wire(page, state);
    await reload();
    const root = page.locator('#libraryView');
    await root.getByRole('button', { name: '付费素材' }).click();
    await root.getByRole('button', { name: '上架管理' }).click();
    await root.getByRole('heading', { name: '上架管理' }).waitFor();
    await root.locator('input[type=file]').setInputFiles({
      name: '失败模型.glb', mimeType: 'model/gltf-binary', buffer: Buffer.from('bad'),
    });
    await root.getByText('GLB 内容校验失败', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('type')), 'file');
    assert.equal(await root.locator('.paidAdminPreview canvas').count(), 0);

    state.importStatus = 200;
    state.importBody = { src: 'd'.repeat(64) };
    await root.locator('input[type=file]').setInputFiles({
      name: '错误恢复.glb', mimeType: 'model/gltf-binary', buffer: Buffer.from('good'),
    });
    await until(async () => await root.getByLabel('名称', { exact: true }).inputValue() === '错误恢复', 'recovered name');
    await root.getByLabel('价格（元）', { exact: true }).fill('1.00');
    state.publishError = 'Relay 暂时不可用';
    await root.getByRole('button', { name: '确认上架' }).click();
    await root.getByText('Relay 暂时不可用', { exact: true }).waitFor();
    assert.equal(await root.getByLabel('名称', { exact: true }).inputValue(), '错误恢复');
    assert.equal(await root.getByLabel('价格（元）', { exact: true }).inputValue(), '1.00');
    await root.getByRole('button', { name: '确认上架' }).waitFor();
    assert.equal(await root.getByRole('button', { name: '确认上架' }).isEnabled(), true);

    state.publishError = '';
    await root.getByRole('button', { name: '确认上架' }).click();
    await root.getByText('已上架「错误恢复」（编号 new-2，售价 ¥1.00）。', { exact: true }).waitFor();
    await root.locator('.paidAdminItemMeta').filter({ hasText: '编号 new-2' }).waitFor();
    assert.equal(errors.length, 0, errors.map(error => error.message).join('; '));
  } finally {
    await close();
  }
});
