import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

test('Tripo 确认后才创建任务，停止、继续、取回不重复扣费，预览成功后手动保存', {
  skip: !existsSync(chrome),
}, async () => {
  const entry = fileURLToPath(new URL('./tripo-fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false, envFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'TripoFixture', formats: ['iife'] } },
    plugins: [{
      name: 'tripo-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { makeDemo } from '@vmaker/shared';
        import './studio.css';
        import './v5.css';
        import { AssetLibrary } from './AssetLibrary';
        import { ModelLibrary } from './ModelLibrary';
        window.previewModel = async (canvas, spec) => {
          if (spec.base?.src === 'b'.repeat(64)) throw new Error('GLB 无法预览');
        };
        const e = { project: makeDemo() };
        createRoot(document.querySelector('#root')).render(location.hash
          ? <ModelLibrary e={e} picker={{ index: 0, close() {} }}/> : <AssetLibrary e={e}/>);
      ` : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
    page.setDefaultTimeout(5000);
    const errors: Error[] = [];
    page.on('pageerror', error => errors.push(error));
    const requests: { method: string; params: object }[] = [];
    const calls = (name: string) => requests.filter(r => r.method === name).map(r => r.params);
    const taskId = 'task_1-a';
    const src = 'a'.repeat(64);
    let source = 'none';
    let done = false;
    await page.route('**/*', route => route.request().url() === 'http://localhost/'
      ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
    await page.routeWebSocket('**/*', socket => socket.onMessage(message => {
      const { id, method, params } = JSON.parse(String(message));
      requests.push({ method, params });
      const reply = (result: object) => socket.send(JSON.stringify({ id, ok: true, result }));
      if (method === 'model.list.all' || method === 'library.list.all') return reply({ revision: 1, assets: [] });
      if (method === 'workspace.list.all') return reply({ revision: 0, items: [] });
      if (method === 'tripo.status') return reply({ configured: source !== 'none', source, region: 'ov' });
      if (method === 'tripo.balance') {
        if (params.region === 'ov') return socket.send(JSON.stringify({
          id, ok: false, error: { code: 'TRIPO_AUTH', message: 'Tripo 拒绝授权。' },
        }));
        return reply({ balance: 40, frozen: 2 });
      }
      if (method === 'tripo.create') return reply({ taskId });
      if (method === 'tripo.task') {
        if (params.taskId === 'expired') return reply({ status: 'expired', progress: 0 });
        return reply(done ? { status: 'success', progress: 100, credits: 12 } : { status: 'running', progress: 35 });
      }
      if (method === 'tripo.download') return reply({ src: params.taskId === 'broken' ? 'b'.repeat(64) : src });
      if (method === 'model.save.one') return reply({ revision: 2, assets: [params.asset] });
      assert.fail('意外调用 ' + method);
    }));
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const open = async (picker = false) => {
      await page.goto('http://localhost/' + (picker ? '#picker' : ''));
      for (const chunk of bundle.output) {
        if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
        else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
      }
      if (!picker) await button('3D 模型').click();
      await button('Tripo AI').click();
    };
    await open();
    await page.getByText('未配置 Tripo API Key').waitFor();
    assert.equal(await page.getByRole('dialog').locator('input, textarea').count(), 0);
    source = 'environment';
    await button('重新检测').click();
    await page.getByText(/API Key 待验证/).waitFor();
    assert.deepEqual(calls('tripo.balance'), []);
    await button('查询余额').click();
    await page.getByText(/认证失败.*重启服务/).waitFor();
    const region = page.locator('select[name=region]');
    const transport = page.locator('select[name=transport]');
    await region.selectOption('cn');
    await transport.selectOption('mcp');
    await button('查询余额').click();
    await page.getByText(/余额验证通过.*可用 40 积分.*冻结 2/).waitFor();
    const connection = { region: 'cn', transport: 'mcp' };
    assert.deepEqual(calls('tripo.balance'), [{ region: 'ov', transport: 'cli' }, connection]);

    const prompt = page.locator('textarea[name=prompt]');
    await prompt.fill('   ');
    await button('生成模型').click();
    assert.equal(await prompt.getAttribute('aria-invalid'), 'true');
    await prompt.fill(' 白瓷茶壶 ');
    await button('生成模型').click();
    await page.getByRole('dialog', { name: /用 Tripo AI 生成模型/ }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '取消');
    await page.keyboard.press('Escape');
    await button('确认消耗积分').waitFor({ state: 'hidden' });
    assert.deepEqual(calls('tripo.create'), []);
    await button('生成模型').click();
    await button('确认消耗积分').click();
    await page.getByText(/生成中.*35%/).waitFor();
    const task = page.locator('input[name=taskId]');
    assert.equal(await task.inputValue(), taskId);
    await button('停止查询').click();
    await button('继续查询').waitFor();
    assert.deepEqual(calls('tripo.task'), [{ ...connection, taskId }]);
    await button('继续查询').click();
    await page.getByText(/生成中.*35%/).waitFor();
    await button('停止查询').click();
    await button('继续查询').waitFor();
    assert.deepEqual(calls('tripo.task'), Array(2).fill({ ...connection, taskId }));
    assert.deepEqual(calls('tripo.download'), []);
    await button('关闭').click();
    await button('Tripo AI').click();
    await button('已有任务').click();
    assert.equal(await task.inputValue(), taskId);
    assert.equal(await region.inputValue(), 'cn');
    assert.equal(await transport.inputValue(), 'mcp');
    assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('白瓷茶壶')), false);
    done = true;
    await button('取回模型').click();
    await page.getByText('Tripo AI · 编辑模型').waitFor();
    await page.getByText(/此任务消耗 12 积分/).waitFor();
    assert.deepEqual(calls('tripo.download'), [{ ...connection, taskId }]);
    assert.deepEqual(calls('model.save.one'), []);
    await page.getByRole('textbox', { name: '模型名称' }).fill('茶壶');
    await page.getByLabel('添加部件').selectOption('sphere');
    await button('保存到素材库').click();
    await page.getByRole('heading', { name: '茶壶' }).waitFor();
    assert.equal(calls('model.save.one').length, 1);
    await button('查看 / 编辑').click();
    await page.getByLabel('GLB 着色').waitFor();
    await button('取消').click();
    await button('AI 建模').click();
    await button('AI 生成模型').waitFor();

    await page.setViewportSize({ width: 360, height: 760 });
    await page.goto('about:blank');
    source = 'bashrc';
    await open();
    await region.selectOption('ov');
    await button('查询余额').click();
    await page.getByText(/认证失败.*更新 ~\/.bashrc/).waitFor();
    assert.doesNotMatch(await page.locator('.tripoForm').innerText(), /重启服务/);
    await region.selectOption('cn');
    await button('已有任务').click();
    await task.fill('../id');
    await button('取回模型').click();
    assert.equal(await task.getAttribute('aria-invalid'), 'true');
    await task.fill('expired');
    await button('取回模型').click();
    await page.getByRole('alert').filter({ hasText: '任务已过期' }).waitFor();
    assert.equal(calls('tripo.download').length, 1);
    assert.ok(await page.locator('.modelForm').evaluate(el => el.scrollWidth <= el.clientWidth));
    await task.fill('broken');
    await button('取回模型').click();
    await page.getByText(/GLB 无法预览/).waitFor();
    assert.ok(await button('保存到素材库').isDisabled());
    assert.deepEqual(calls('tripo.create'), [{ ...connection, prompt: '白瓷茶壶' }]);
    assert.equal(calls('model.save.one').length, 1);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
