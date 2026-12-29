import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const src = 'a'.repeat(64);
const first = 'b'.repeat(64);
const second = 'c'.repeat(64);
const video = 'd'.repeat(64);
const late = 'e'.repeat(64);
const facts = { meshes: 3, skeletons: 1, animations: [{ name: '奔跑', seconds: 1.2 }, { name: '挥手', seconds: 0.8 }] };
const idea = { move: 'orbit', light: 'warm', seconds: 2.5, angle: -40, tilt: 30, action: '奔跑' };
const part = { name: '底座', shape: 'box', color: '#65dbc2', position: [0, 0, 0], rotation: [0, 0, 0], size: [1, 1, 1] };
const assets = [
  { id: '11111111-1111-4111-8111-111111111111', name: '银色台灯', spec: { base: { src }, parts: [] } },
  { id: '22222222-2222-4222-8222-222222222222', name: '木箱', spec: { parts: [part] } },
  { id: '33333333-3333-4333-8333-333333333333', name: '带部件的台灯', spec: { base: { src }, parts: [part] } },
];
type Choice = { image?: { id: string }; animation?: { id: string } };
type Fixture = {
  commits: { shots: { choices: Choice[]; placed: Record<string, unknown> }[] }[]; toasts: string[]; project: { id: string };
};

test('三维导演：仅原样 GLB 有入口，出图读动作，可取消、失败可见，手动生成参数，出片、下载并加入当前镜头候选', {
  skip: !existsSync(chrome),
}, async () => {
  const entry = fileURLToPath(new URL('./model-director-fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false, envFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'DirectorFixture', formats: ['iife'] } },
    plugins: [{
      name: 'model-director-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { makeDemo } from '@vmaker/shared';
        import './studio.css';
        import './v5.css';
        import { ModelLibrary } from './ModelLibrary';
        window.previewModel = async () => {};
        const state = window.directorFixture = { commits: [], toasts: [], project: makeDemo() };
        const e = {
          get project() { return state.project; },
          frame: 60,
          commit(next) { state.project = next; state.commits.push(next); },
          toast(message) { state.toasts.push(message); },
        };
        createRoot(document.querySelector('#root')).render(location.hash === '#picker'
          ? <ModelLibrary e={e} picker={{ index: 2, close() {} }} />
          : <ModelLibrary e={e} />);
      ` : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(5000);
    const errors: Error[] = [];
    page.on('pageerror', error => errors.push(error));
    const posts: { kind: string; body: Record<string, unknown> }[] = [];
    const images = [first, second, late];
    let stills = 0;
    let served = 0;
    let fail = false;
    let held = false;
    let release = () => {};
    let gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/*', route => route.request().url() === 'http://localhost/'
      ? route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }) : route.abort());
    await page.route('**/media/**', route => route.fulfill(route.request().url().endsWith('.mp4') ? { status: 404, body: '' } : {
      contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"/>',
    }));
    await page.route('**/models/director/**', async route => {
      const request = route.request();
      const body = request.postDataJSON() as Record<string, unknown>;
      const kind = request.url().split('/').pop()!;
      posts.push({ kind, body });
      if (kind === 'still') {
        if (held) await gate;
        served += 1;
        try {
          await route.fulfill(fail ? { status: 500, json: { error: '模型没有可渲染的网格' } } : { json: {
            image: { id: images[Math.min(stills++, images.length - 1)], prompt: '三维导演 · 银色台灯｜静帧', model: 'local' },
            shot: body.shot, facts,
          } });
        } catch { /* 浏览器已取消这次请求 */ }
        return;
      }
      if (kind === 'clip') {
        return route.fulfill({ json: {
          animation: { id: video, frames: 75, model: 'local', prompt: '三维导演 · 银色台灯｜视频' }, shot: body.shot, facts,
        } });
      }
      return route.fulfill({ json: { shot: idea, note: '按描述环绕并用暖光' } });
    });
    await page.routeWebSocket('**/*', socket => socket.onMessage(message => {
      const { id, method } = JSON.parse(String(message));
      if (method !== 'model.list.all') assert.fail('意外调用 ' + method);
      socket.send(JSON.stringify({ id, ok: true, result: { revision: 1, assets } }));
    }));
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const state = () => page.evaluate(() => (window as unknown as { directorFixture: Fixture }).directorFixture);
    const open = async (hash = '') => {
      await page.goto('http://localhost/' + hash);
      for (const chunk of bundle.output) {
        if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
        else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
      }
      await page.getByRole('heading', { name: '银色台灯', exact: true }).waitFor();
    };

    await open();
    assert.equal(await page.locator('.directorStatus').count(), 1, '只有原样导入的 GLB 显示导演入口和状态');
    assert.equal(await page.locator('.directorStatus').innerText(), '三维导演 · 就绪');
    assert.equal(await button('三维导演').count(), 1);
    await button('三维导演').click();
    const dialog = page.getByRole('dialog', { name: '三维导演 · 银色台灯', exact: true });
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /第 1 镜/, '素材库页面的目标是播放头所在的镜头');
    const action = dialog.locator('select[name=action]');
    const still = () => dialog.getByRole('button', { name: '预览静帧', exact: true });
    assert.ok(await action.isDisabled(), '首次出图前没有动作清单');
    assert.equal(await dialog.getByRole('link', { name: '下载模型' }).getAttribute('href'), '/models/' + src + '.glb');
    assert.equal(posts.length, 0, '打开弹窗不发请求');

    held = true;
    let request = page.waitForRequest('**/models/director/still');
    await still().click();
    await request;
    await dialog.getByText('正在渲染静帧').waitFor();
    assert.ok(await still().isDisabled());
    assert.equal(await dialog.getByRole('progressbar').count(), 1);
    release();
    held = false;
    await dialog.locator('img').waitFor();
    assert.equal(await dialog.locator('img').getAttribute('src'), '/media/' + first + '.jpg');
    assert.deepEqual(posts[0], { kind: 'still', body: {
      src, shot: { move: 'push', light: 'studio', seconds: 4.5, angle: 25, tilt: 12 }, at: 0.5,
    } });
    await dialog.getByText('静帧已出图').waitFor();
    await dialog.getByText('网格 3 · 骨骼 1 · 动作 2').waitFor();
    assert.ok(await action.isEnabled(), '出图后读到动作清单');
    assert.deepEqual(await action.locator('option').allTextContents(), ['静止', '奔跑 · 1.2 秒', '挥手 · 0.8 秒']);
    const downloadImage = dialog.getByRole('link', { name: '下载图片' });
    assert.equal(await downloadImage.getAttribute('href'), '/media/' + first + '.jpg');
    assert.equal(await downloadImage.getAttribute('download'), '银色台灯-推近.jpg');

    await dialog.locator('input[name=angle]').press('ArrowRight');
    await dialog.getByText('参数已修改，预览已过期').waitFor();
    assert.equal(await dialog.locator('output').first().innerText(), '26°');

    const prompt = dialog.locator('textarea[name=prompt]');
    await prompt.fill('绕着模型慢慢环视\n暖色侧光');
    assert.equal(posts.length, 1, '填写描述不会自动调用');
    await button('生成镜头参数').click();
    await dialog.getByText('已按描述更新镜头参数').waitFor();
    assert.deepEqual(posts[1], { kind: 'suggest', body: {
      projectId: (await state()).project.id, prompt: '绕着模型慢慢环视 暖色侧光', animations: ['奔跑', '挥手'],
    } });
    assert.ok(await dialog.locator('input[name=move][value=orbit]').isChecked(), '生成结果写回同一份表单');
    assert.ok(await dialog.locator('input[name=light][value=warm]').isChecked());
    assert.equal(await dialog.locator('select[name=seconds]').inputValue(), '2.5');
    assert.equal(await action.inputValue(), '奔跑');
    await dialog.getByText('模型说明：按描述环绕并用暖光').waitFor();

    await action.selectOption('挥手');
    await dialog.locator('select[name=seconds]').selectOption('3');
    request = page.waitForRequest('**/models/director/still');
    await still().click();
    await request;
    await dialog.locator('img[src="/media/' + second + '.jpg"]').waitFor();
    const current = { move: 'orbit', light: 'warm', seconds: 3, angle: -40, tilt: 30, action: '挥手' };
    assert.deepEqual(posts[2].body, { src, shot: current, at: 0.5 });
    assert.equal(await dialog.getByText('参数已修改，预览已过期').count(), 0, '重新出图后预览与参数一致');

    fail = true;
    await still().click();
    await dialog.getByRole('alert').filter({ hasText: '模型没有可渲染的网格' }).waitFor();
    assert.equal(await dialog.locator('img').getAttribute('src'), '/media/' + second + '.jpg', '失败时保留上一次结果');
    fail = false;

    held = true;
    gate = new Promise<void>(resolve => { release = resolve; });
    const before = served;
    request = page.waitForRequest('**/models/director/still');
    await still().click();
    await request;
    await dialog.getByText('正在渲染静帧').waitFor();
    await button('取消渲染').click();
    await dialog.getByText('已取消本次渲染。').waitFor();
    release();
    held = false;
    for (let i = 0; i < 100 && served < before + 1; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(served, before + 1);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal(await dialog.locator('img').getAttribute('src'), '/media/' + second + '.jpg', '取消后晚到的响应被丢弃');
    assert.equal(await dialog.getByText('正在渲染静帧').count(), 0);
    assert.ok(await still().isEnabled());

    request = page.waitForRequest('**/models/director/clip');
    await button('出片').click();
    await request;
    await dialog.locator('video').waitFor();
    assert.equal(await dialog.locator('video').getAttribute('src'), '/media/' + video + '.mp4');
    await dialog.getByText('视频已出片，共 75 帧').waitFor();
    assert.deepEqual(posts.at(-1)?.body, { src, shot: current });
    const downloadVideo = dialog.getByRole('link', { name: '下载视频' });
    assert.equal(await downloadVideo.getAttribute('href'), '/media/' + video + '.mp4');
    assert.equal(await downloadVideo.getAttribute('download'), '银色台灯-环绕.mp4');
    assert.equal(await button('视频').getAttribute('aria-pressed'), 'true');

    await button('加入候选 · 静帧').click();
    await button('加入候选 · 视频').click();
    await dialog.getByText('已加入第 1 镜候选').waitFor();
    const done = await state();
    assert.deepEqual(done.toasts, ['已把导演静帧加入第 1 镜候选，可撤销', '已把导演视频加入第 1 镜候选，可撤销']);
    const shot = done.commits.at(-1)?.shots[0];
    assert.ok(shot?.choices.some(choice => choice.image?.id === second));
    assert.ok(shot?.choices.some(choice => choice.animation?.id === video));
    assert.equal(shot?.choices.length, 3, '沿用每镜最多三版的候选逻辑');
    assert.equal(shot?.placed.image, undefined, '只进候选，不改上片画面');

    await button('关闭').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.directorStatus').innerText(),
      '三维导演 · 2 个动作 · 出图 2 · 出片 1 · 入候选 2');
    await button('三维导演').click();
    await dialog.waitFor();
    assert.ok(await action.isEnabled(), '重开后沿用已读到的动作清单');
    await button('关闭').click();
    await dialog.waitFor({ state: 'hidden' });

    await page.setViewportSize({ width: 360, height: 760 });
    await open('#picker');
    // 使用场景选择器不暴露付费导演入口，只保留添加到第 3 镜。
    assert.match(await page.locator('dialog h1').innerText(), /添加到第 3 镜/, '选择器里以所选镜头为目标');
    assert.equal(await button('三维导演').count(), 0);
    assert.ok(await page.getByRole('button', { name: '添加到本镜' }).first().isVisible());
    assert.ok(await page.locator('dialog').first().evaluate(el => el.scrollWidth <= el.clientWidth), '窄屏不横向溢出');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
