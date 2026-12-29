import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

test('道具卡展示道具参考图与 3D 状态；编辑/复制保留 detail、assetRole、heightM、参考图、模型与音色；重建走 code/prop', {
  skip: !existsSync(chrome),
}, async () => {
  const entry = fileURLToPath(new URL('./prop-fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false, envFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'PropFixture', formats: ['iife'] } },
    plugins: [{
      name: 'prop-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import './studio.css';
        import './v5.css';
        import { AssetLibrary } from './AssetLibrary';
        createRoot(document.querySelector('#root')).render(<main style={{ padding: 20 }}><AssetLibrary /></main>);
      ` : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(6000);
    const errors: Error[] = [];
    page.on('pageerror', error => errors.push(error));
    const requests: { method: string; params: Record<string, unknown> }[] = [];
    const propId = '11111111-1111-4111-8111-111111111111';
    const portraitId = 'a'.repeat(64);
    const modelSrc = 'b'.repeat(64);
    const rebuiltSrc = 'c'.repeat(64);
    const baseAsset = {
      id: propId, kind: 'character', name: '复古麦克风', description: '黄铜舞台麦克风', model: 'rock', color: '#b06a2c',
      series: '巡演', portrait: { id: portraitId, model: 'ai', brief: '黄铜复古麦克风' }, modelSrc,
      detail: 'high', assetRole: 'prop', heightM: 0.9, voice: 'female-shaonv', speed: 1.1,
    };
    let assets: Record<string, unknown>[] = [baseAsset];
    let revision = 1;
    await page.route('**/*', route => route.request().url() === 'http://localhost/'
      ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
    await page.routeWebSocket('**/*', socket => socket.onMessage(message => {
      const { id, method, params } = JSON.parse(String(message)) as { id: number; method: string; params: Record<string, unknown> };
      requests.push({ method, params });
      const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
      if (method === 'library.list.all') return reply({ revision, assets });
      if (method === 'model.list.all' || method === 'audio.list.all') return reply({ revision: 1, assets: [] });
      if (method === 'workspace.list.all') return reply({ revision: 0, items: [] });
      if (method === 'tripo.status') return reply({ configured: false, region: 'ov' });
      if (method === 'model.generate.one') return reply({
        parts: [{ name: 'body', shape: 'cylinder', color: '#b06a2c', position: [0, 0, 0], size: [0.2, 0.5, 0.2], rotation: [0, 0, 0] }],
      });
      if (method === 'scene.build.one') return reply({ src: rebuiltSrc });
      if (method === 'model.save.one') return reply({ revision: 2, assets: [params.asset] });
      if (method === 'library.save.one') {
        const asset = params.asset as Record<string, unknown>;
        const index = assets.findIndex(a => a.id === asset.id);
        assets = index >= 0 ? assets.map(a => a.id === asset.id ? asset : a) : [...assets, asset];
        revision += 1;
        return reply({ revision, assets });
      }
      assert.fail('意外调用 ' + method);
    }));
    await page.goto('http://localhost/');
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const saves = () => requests.filter(r => r.method === 'library.save.one').map(r => r.params.asset as Record<string, unknown>);

    // 卡片：道具参考图、3D 状态、编辑入口，不显示人物音色/建立三维人物。
    await page.getByText(/AI 道具参考图 · 已建 3D 道具 · 高度 0.9 米/).waitFor();
    assert.equal(await page.getByText(/AI 定妆图|已建 3D 人物/).count(), 0);
    assert.equal(await page.locator('.assetVoiceTag').count(), 0);
    assert.equal(await button('建立三维人物').count(), 0);
    assert.equal(await page.getByAltText('复古麦克风道具参考图').count(), 1);

    // 编辑：不推荐人物音色/人物拟合，重建走道具 box；改精细度后保存保留全部字段。
    await button('编辑道具').click();
    await page.getByRole('heading', { name: '编辑道具' }).waitFor();
    assert.equal(await page.locator('input[name=voice]').count(), 0);
    assert.equal(await page.getByText(/生成并拟合|建立三维人物/).count(), 0);
    await page.getByLabel('3D 精细度').selectOption('ultra');
    await page.locator('details.assetMore summary').filter({ hasText: '旁路' }).first().click();
    await button('重建 3D 道具').click();
    await page.getByText(/代码 \/ 对话模型生成 3D 几何规格/).waitFor();
    assert.equal(requests.some(r => r.method === 'model.generate.one'), false);
    await button('确认并开始').click();
    await page.getByText(/3D 道具模型/).waitFor();
    const generateParams = requests.find(r => r.method === 'model.generate.one')!.params;
    assert.equal(generateParams.subject, 'prop');
    assert.equal(generateParams.detail, 'ultra');
    assert.equal(generateParams.referenceImageId, portraitId);
    const buildParams = requests.find(r => r.method === 'scene.build.one')!.params;
    assert.equal(buildParams.detail, 'ultra');
    await page.getByLabel('道具名称').fill('麦克风改');
    await page.locator('details.assetMore summary').filter({ hasText: '更多设定' }).first().click();
    await page.getByLabel('道具简短描述').fill('黄铜舞台麦克风（改）');
    await button('保存道具').click();
    await page.getByRole('heading', { name: '麦克风改' }).waitFor();
    assert.equal(saves().length, 1);
    const edited = saves()[0]!;
    assert.equal(edited.name, '麦克风改');
    assert.equal(edited.description, '黄铜舞台麦克风（改）');
    assert.equal(edited.detail, 'ultra');
    assert.equal(edited.assetRole, 'prop');
    assert.equal(edited.heightM, 0.9);
    assert.deepEqual(edited.portrait, baseAsset.portrait);
    assert.equal(edited.modelSrc, rebuiltSrc);
    assert.equal(edited.model, 'rock');
    assert.equal(edited.series, '巡演');
    assert.equal(edited.voice, 'female-shaonv');
    assert.equal(edited.speed, 1.1);

    // 复制：新编号并保留角色、精细度、高度、参考图、模型与音色。
    await page.locator('summary[aria-label*="更多操作"]').click();
    await button('复制素材').click();
    await page.getByRole('heading', { name: '复制道具' }).waitFor();
    await page.getByLabel('道具名称').fill('麦克风副本');
    await button('保存道具').click();
    await page.getByRole('heading', { name: '麦克风副本' }).waitFor();
    assert.equal(saves().length, 2);
    const copied = saves()[1]!;
    assert.notEqual(copied.id, propId);
    assert.equal(copied.name, '麦克风副本');
    assert.equal(copied.detail, 'ultra');
    assert.equal(copied.assetRole, 'prop');
    assert.equal(copied.heightM, 0.9);
    assert.deepEqual(copied.portrait, baseAsset.portrait);
    assert.equal(copied.modelSrc, rebuiltSrc);
    assert.equal(copied.model, 'rock');
    assert.equal(copied.voice, 'female-shaonv');
    assert.equal(copied.speed, 1.1);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
