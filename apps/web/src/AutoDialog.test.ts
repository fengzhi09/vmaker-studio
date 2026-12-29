import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const SCOPE = `s:${PROJECT_ID}`;
const LIBRARY_ASSETS = [
  {
    id: '5a110000-0000-4000-8000-000000000101', kind: 'scene', name: '雨夜车站',
    description: '霓虹灯与湿润站台', color: '#65dbc2', model: 'city',
    series: SCOPE, detail: 'high',
    image: { id: 'a'.repeat(64), model: 'img-model', brief: '霓虹灯与湿润站台' },
    modelSrc: 'b'.repeat(64),
  },
  {
    id: '5a110000-0000-4000-8000-000000000102', kind: 'character', name: '雨伞',
    description: '透明长柄雨伞', color: '#9c8b76', model: 'young',
    series: SCOPE, detail: 'low', assetRole: 'prop', heightM: 0.9,
    portrait: { id: 'c'.repeat(64), model: 'img-model', brief: '透明长柄雨伞' },
  },
  {
    id: '5a110000-0000-4000-8000-000000000103', kind: 'character', name: '小满',
    description: '二十岁女生，红色雨衣', color: '#ffb84a', model: 'young',
    series: SCOPE, detail: 'low', assetRole: 'person', voice: 'female-shaonv',
    portrait: { id: 'd'.repeat(64), model: 'img-model', brief: '二十岁女生，红色雨衣' },
    modelSrc: 'e'.repeat(64),
  },
];

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import { AutoDialog, unifiedStageStepIndex } from './AutoDialog';
  import { makeProject } from '@vmaker/shared';

  const w = window as any;
  w.__unifiedStageStepIndex = unifiedStageStepIndex;
  const project = { ...makeProject('统一3D验收', '第一句台词。第二句台词。'), id: ${JSON.stringify(PROJECT_ID)}, revision: 1 };
  const editor = {
    project, view: 'script', frame: 0, playing: false, dirty: false, notice: '',
    canUndo: false, canRedo: false, selectedSound: null,
    selectSound() {}, setSounds() {}, setView() {}, setFrame() {}, setPlaying() {},
    toast() {}, undo() {}, redo() {}, replace() {}, commit() {},
    markSaved(p) { editor.project = p; editor.dirty = false; },
    applySavedName() {}, placeEdit() {},
  };
  const init = w.__autoInit || {};
  const workflow = init.plain ? undefined : (init.workflow ?? {
    modeId: 'story-3d-stage', scriptText: '',
    stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\\n人物 小满：二十岁女生，红色雨衣\\n道具 雨伞 0.9：透明长柄雨伞',
    sceneDetail: 'high', modelDetail: 'low', targetSeconds: 20, checkpointSeconds: 0,
  });
  createRoot(document.querySelector('#root')).render(
    <AutoDialog e={editor as any} startNow={Boolean(init.startNow)} workflow={workflow as any} onClose={() => { w.__closed = true; }} />
  );
`;

async function buildFixture() {
  const entry = fileURLToPath(new URL('./__auto_dialog_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'AutoDialogFixture', formats: ['iife'] } },
    plugins: [{
      name: 'auto-dialog-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? fixture : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  return bundle.output;
}

test('AutoDialog 统一 3D：真实短进度、当前时长、精细度、同项目可复用素材与常规流程保留', async (t) => {
  const chunks = await buildFixture();
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;

  async function open(startNow: boolean, extra: Record<string, unknown> = {}) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8000);
    const errors: Error[] = [];
    page.on('pageerror', err => errors.push(err));
    await page.routeWebSocket('**/ws', (socket) => {
      socket.onMessage((message) => {
        const { id, method } = JSON.parse(String(message));
        const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
        if (method === 'library.list.all') return reply({ revision: 1, assets: LIBRARY_ASSETS });
        if (method === 'media.ai.status') return reply({ image: 'img-model', tts: 'voice-model', reason: 'reason-model', videoEngine: 'Godot + Blender' });
        if (method === 'project.get.one' || method === 'project.save.one') return; // 保持 running 状态供断言
        socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: 'stub ' + method } }));
      });
    });
    await page.goto('http://127.0.0.1:' + port);
    await page.evaluate((v) => { (window as unknown as { __autoInit: unknown }).__autoInit = v; }, { startNow, ...extra });
    for (const chunk of chunks) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    await page.locator('dialog.autoDialog[open]').waitFor();
    return { page, errors };
  }

  async function noOverflow(page: Page) {
    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      dialog: document.querySelector('dialog.autoDialog')!.scrollWidth - document.querySelector('dialog.autoDialog')!.clientWidth,
    }));
    assert.ok(overflow.doc <= 1 && overflow.dialog <= 1, '无水平溢出: ' + JSON.stringify(overflow));
  }

  try {
    await t.test('阶段映射按真实步骤文案判断，不虚构进度', async () => {
      const { page, errors } = await open(false);
      try {
        const mapped = await page.evaluate(() => {
          const fn = (window as unknown as { __unifiedStageStepIndex: (s: string) => number }).__unifiedStageStepIndex;
          return [
            fn('正在生成场景设计参考图「雨夜车站」…'),
            fn('正在由 AI 3D 建模引擎为「雨伞」构建几何…'),
            fn('正在本机拟合「小满」骨骼 3D 人物并验证动作…'),
            fn('资产已确认，正在逐镜拍摄 3D 画面…'),
            fn('第 1 镜：生成 3D 动画'),
            fn('第 2 镜：合成配音'),
          ];
        });
        assert.deepEqual(mapped, [0, 1, 1, 2, 2, 3]);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('确认页展示同项目已入库可复用素材（场景 / 人物 / 道具）与精细度', async () => {
      const { page, errors } = await open(false);
      try {
        await page.getByText('同项目已入库素材可复用').waitFor();
        await page.getByText('3D 模型已就绪，可直接复用').first().waitFor();
        const text = await page.locator('dialog.autoDialog').innerText();
        assert.ok(text.includes('场景 · 雨夜车站'));
        assert.ok(text.includes('人物 · 小满'));
        assert.ok(text.includes('道具 · 雨伞'));
        assert.ok(text.includes('参考图已就绪，可复用'));
        assert.ok(text.includes('场景精细度 高，模型精细度 低'));
        assert.ok(text.includes('本机 3D 引擎') && text.includes('Three.js 原生逐帧'), '统一布景应显示 Three.js 原生逐帧');
        assert.ok(!text.includes('Godot + Blender'), '统一布景不得显示服务端默认 Godot + Blender');
        await noOverflow(page);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('旧工作流未指定精细度默认推断 high，已存有效值保留，常规流程仍显示服务端引擎', async () => {
      const base = {
        modeId: 'story-3d-stage', scriptText: '',
        stageBrief: '场景 雨夜车站：霓虹灯与湿润站台',
        checkpointSeconds: 0,
      };
      const missing = await open(false, { workflow: base });
      try {
        assert.equal(await missing.page.locator('#autoStageSceneDetail').inputValue(), 'high');
        assert.equal(await missing.page.locator('#autoStageModelDetail').inputValue(), 'high');
        assert.ok((await missing.page.locator('dialog.autoDialog').innerText()).includes('场景精细度 高，模型精细度 高'));
        assert.deepEqual(missing.errors, []);
      } finally {
        await missing.page.close();
      }

      const stored = await open(false, { workflow: { ...base, sceneDetail: 'medium', modelDetail: 'low' } });
      try {
        assert.equal(await stored.page.locator('#autoStageSceneDetail').inputValue(), 'medium');
        assert.equal(await stored.page.locator('#autoStageModelDetail').inputValue(), 'low');
        assert.ok((await stored.page.locator('dialog.autoDialog').innerText()).includes('场景精细度 中，模型精细度 低'));
        assert.deepEqual(stored.errors, []);
      } finally {
        await stored.page.close();
      }

      const plain = await open(false, { plain: true });
      try {
        await plain.page.getByText('Godot + Blender').waitFor();
        const text = await plain.page.locator('dialog.autoDialog').innerText();
        assert.ok(text.includes('本机 3D 引擎') && text.includes('Godot + Blender'));
        assert.ok(!text.includes('Three.js 原生逐帧'));
        assert.deepEqual(plain.errors, []);
      } finally {
        await plain.page.close();
      }
    });

    await t.test('确认页调用清单：126 格只按未建模人物计多视角生图，切单张少 1 次并说明复用与检查点重建计费', async () => {
      const { page, errors } = await open(false);
      try {
        await page.getByText('本次制作清单').waitFor();
        let text = await page.locator('dialog.autoDialog').innerText();
        assert.ok(text.includes('先生成场景 / 人物 / 道具设计参考图与未建模人物 126 格多视角贴图'));
        assert.match(text, /4 张/);
        assert.ok(text.includes('126 格多视角贴图：每个未建模人物除 1 张参考图外另调用 1 次 character.design.one'));
        assert.ok(text.includes('道具不计、已有 GLB 不重复计数'));
        assert.ok(text.includes('切换单张/126 格不会重建或额外计费'));
        assert.ok(text.includes('检查点手动') && text.includes('本机重新打包') && text.includes('不调用付费模型'));

        await page.locator('#autoSinglePortrait').check();
        await page.waitForFunction(() => {
          const t = (document.querySelector('dialog.autoDialog') as HTMLElement | null)?.innerText ?? '';
          return t.includes('人物单张本机拟合，不含多视角') && t.includes('多视角生图 0 次');
        });
        text = await page.locator('dialog.autoDialog').innerText();
        assert.match(text, /3 张/, '单张拟合少 1 次多视角生图');
        assert.ok(!text.includes('未建模人物 126 格多视角贴图'));
        assert.ok(!text.includes('另调用 1 次 character.design.one'));
        assert.ok(text.includes('切换单张/126 格不会重建或额外计费'));
        await noOverflow(page);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('提示浮层：点 ⓘ 展开长说明，再点/外部/Esc 关闭，父弹窗和表单状态保持且浮层不被遮挡', async () => {
      const { page, errors } = await open(false);
      try {
        const brief = page.locator('#autoStageBrief');
        await brief.waitFor();
        const dialogText = await page.locator('dialog.autoDialog').innerText();
        for (const hidden of ['填写 1–600 秒', '必有 1 个场景', '不自动绑定轮子或关节', '单视角在背面、遮挡与侧面细节上真实度有限', '不修改工程时间线', '不逐镜重复生成', '定妆图超过 4 MiB']) {
          assert.ok(!dialogText.includes(hidden), '辅助说明默认收起: ' + hidden);
        }
        assert.equal(await page.locator('.infoHintPanel:visible').count(), 0);
        await brief.fill('场景 舞台：测试布景\n人物 小满：测试人物');
        const toggle = page.getByRole('button', { name: '布景设定格式说明' });
        assert.equal(await toggle.count(), 1);
        assert.equal(await page.evaluate(() => Boolean(document.getElementById('autoStageBriefHelp'))), true, '保留 aria-describedby 目标 id');
        assert.ok((await brief.getAttribute('aria-describedby') ?? '').includes('autoStageBriefHelp'));
        await toggle.click();
        const panel = page.locator('.infoHintPanel:visible');
        await panel.waitFor();
        const formatText = await panel.innerText();
        assert.ok(formatText.includes('必有 1 个场景，人物与道具合计至多 6 个'));
        assert.ok(formatText.includes('道具数字为高度（米，0.05–5，可省略）'));
        const overlap = await page.evaluate(`(() => {
          const panel = Array.from(document.querySelectorAll('.infoHintPanel')).find((el) => {
            const box = el.getBoundingClientRect();
            return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== 'hidden';
          });
          const dialog = document.querySelector('dialog.autoDialog');
          if (!panel || !dialog) return null;
          const r = panel.getBoundingClientRect();
          const x = Math.min(window.innerWidth - 2, Math.max(2, r.left + r.width / 2));
          const y = Math.min(window.innerHeight - 2, Math.max(2, r.top + r.height / 2));
          const top = document.elementFromPoint(x, y);
          return {
            inViewport: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1,
            hitPanel: Boolean(top && panel.contains(top)),
            dialogOpen: Boolean(dialog.open),
          };
        })()`) as { inViewport: boolean; hitPanel: boolean; dialogOpen: boolean } | null;
        assert.ok(overlap && overlap.inViewport, '浮层不超出视口: ' + JSON.stringify(overlap));
        assert.equal(overlap.hitPanel, true, '浮层不被父弹窗遮挡: ' + JSON.stringify(overlap));
        assert.equal(overlap.dialogOpen, true, '打开帮助不关闭父弹窗');
        await toggle.click();
        await panel.waitFor({ state: 'hidden' });

        await toggle.click();
        await panel.waitFor();
        await page.locator('#autoDialogTitle').click();
        await panel.waitFor({ state: 'hidden' });

        await toggle.click();
        await panel.waitFor();
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'hidden' });
        assert.equal(await page.locator('dialog.autoDialog[open]').count(), 1, 'Esc 只关浮层不关闭父弹窗');
        assert.equal(await brief.inputValue(), '场景 舞台：测试布景\n人物 小满：测试人物', '交互后表单状态保持');

        const checkHint = async (label: string, expected: string) => {
          await page.getByRole('button', { name: label }).click();
          await panel.waitFor();
          const content = await panel.innerText();
          assert.ok(content.includes(expected), label + ' 应包含: ' + expected + '，实际: ' + content);
          await page.keyboard.press('Escape');
          await panel.waitFor({ state: 'hidden' });
        };
        const durationToggle = page.getByRole('button', { name: '目标总时长说明' });
        assert.equal(await durationToggle.count(), 1);
        assert.equal(await page.evaluate(() => Boolean(document.getElementById('autoStageTargetHelp'))), true, '保留 aria-describedby 目标 id');
        assert.ok((await page.locator('#autoStageTarget').getAttribute('aria-describedby') ?? '').includes('autoStageTargetHelp'));
        await durationToggle.click();
        await panel.waitFor();
        const durationHint = await panel.innerText();
        assert.ok(durationHint.includes('填写 1–600 秒'));
        assert.ok(durationHint.includes('配音优先不截断'));
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'hidden' });

        const engineHint = page.getByRole('button', { name: '道具重建引擎说明' });
        const engineSelect = page.locator('#autoStagePropEngine');
        await engineHint.click();
        await panel.waitFor();
        const codeHint = await panel.innerText();
        assert.ok(codeHint.includes('结构设计稿'), 'code 说明结构设计稿: ' + codeHint);
        assert.ok(codeHint.includes('保留可动参数'), 'code 说明保留可动参数: ' + codeHint);
        assert.ok(codeHint.includes('付费'), 'code 提醒可能调用付费建模模型: ' + codeHint);
        assert.ok(!codeHint.includes('不自动绑定轮子或关节'), 'code 不显示静态限制: ' + codeHint);
        assert.ok(!codeHint.includes('预检'), 'code 不显示本机预检文案: ' + codeHint);
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'hidden' });

        await engineSelect.selectOption('pixal3d-mv');
        await page.waitForFunction(() => (document.querySelector('#autoStagePropEngineHelp')?.textContent ?? '').includes('不自动绑定轮子或关节'));
        await engineHint.click();
        await panel.waitFor();
        const pixalHint = await panel.innerText();
        assert.ok(pixalHint.includes('Pixal3D'), '静态说明含引擎名: ' + pixalHint);
        assert.ok(pixalHint.includes('结构设计稿'), '静态说明含结构设计稿: ' + pixalHint);
        assert.ok(pixalHint.includes('不自动绑定轮子或关节'), '静态说明含不自动绑定: ' + pixalHint);
        assert.ok(pixalHint.includes('不自动切换'), '静态说明含预检失败不自动切换: ' + pixalHint);
        assert.ok(pixalHint.includes('仍可能收费'), '静态说明含参考图仍可能收费: ' + pixalHint);
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'hidden' });
        await checkHint('单张定妆图本机拟合说明', '单视角在背面、遮挡与侧面细节上真实度有限');
        await checkHint('自动导出说明', '不修改工程时间线');
        await checkHint('素材复用说明', '不逐镜重复生成');
        await checkHint('制作清单与复用计费说明', '定妆图超过 4 MiB');

        await page.locator('#autoSinglePortrait').check();
        await page.waitForFunction(() => (document.querySelector('#autoSinglePortraitHelp')?.textContent ?? '').includes('126 格对每个未建模人物另调 1 次多视角生图'));
        await page.getByRole('button', { name: '制作清单与复用计费说明' }).click();
        await panel.waitFor();
        const singleText = await panel.innerText();
        assert.ok(!singleText.includes('定妆图超过 4 MiB'));
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'hidden' });
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('统一 3D running 只显示实际短进度、时长、精细度与可复用素材，不再写生图当视频', async () => {
      const { page, errors } = await open(true);
      try {
        await page.locator('.autoStageSteps').waitFor();
        await page.getByText('3D 模型已就绪，可直接复用').first().waitFor();
        let text = await page.locator('dialog.autoDialog').innerText();
        assert.ok(!text.includes('先按镜生成图片并上片'), '统一 3D 不得再显示按镜生图旧文案');
        assert.ok(!text.includes('按镜串行'), '统一 3D 不再显示按镜串行旧文案');
        assert.ok(text.includes('统一 3D 并发拍摄（最多 2 路）'), '标题应显示统一 3D 并发拍摄上限');
        assert.ok(text.includes('最多 2 路并发'), '进度应显示并发上限');
        assert.ok(!text.includes('组内拍摄与配音最多 2 路并发'), '长流程说明默认收起');
        await page.getByRole('button', { name: '自动制作流程说明' }).click();
        const flowPanel = page.locator('.infoHintPanel:visible');
        await flowPanel.waitFor();
        const flowText = await flowPanel.innerText();
        assert.ok(flowText.includes('组内拍摄与配音最多 2 路并发'), '提示应说明组内并发与组间顺序');
        assert.ok(flowText.includes('按 Esc 可停止，停止不撤回已完成结果'));
        await page.getByRole('button', { name: '自动制作流程说明' }).click();
        await flowPanel.waitFor({ state: 'hidden' });
        text = await page.locator('dialog.autoDialog').innerText();
        for (const label of ['参考图', '3D 建模', '逐镜拍摄', '配音', '当前时长：本工程', '目标总时长 20 秒',
          '场景精细度：高 · 模型精细度：低（人物与道具）', '同项目已入库素材可复用', '道具 · 雨伞']) {
          assert.ok(text.includes(label), '缺少实际进度信息: ' + label);
        }
        assert.equal(await page.locator('dialog.autoDialog [role="progressbar"]').count(), 0, '统一 3D 不显示虚构百分比进度条');
        assert.ok(!/\\d+\\s*%/.test(text), '不应出现虚构百分比');
        await noOverflow(page);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
  } finally {
    await browser.close();
    server.close();
  }
});

test('AutoDialog 统一 3D 自动导出：autoExport 为 true 才本机导出有声 MP4，可取消且不丢时间线、保留下载与编辑入口', async (t) => {
  const chunks = await buildFixture();
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const baseWorkflow = {
    modeId: 'story-3d-stage', scriptText: '',
    stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n人物 小满：二十岁女生，红色雨衣',
    sceneDetail: 'high', modelDetail: 'low', targetSeconds: 20, checkpointSeconds: 0,
  };

  type RenderCall = { params: Record<string, unknown>; socket: { send: (data: string) => void }; id: string };
  async function open(extra: Record<string, unknown>, options: {
    autoExport?: boolean;
    onRender?: (call: RenderCall, reply: (result: unknown) => void, state: { renderCalls: RenderCall[] }) => void;
    renderDelay?: number;
  } = {}) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8000);
    const errors: Error[] = [];
    page.on('pageerror', err => errors.push(err));
    const state = { rev: 1, renderCalls: [] as RenderCall[], animationCalls: 0, saveRevisions: [] as number[] };
    await page.routeWebSocket('**/ws', (socket) => {
      socket.onMessage((message) => {
        const { id, method, params } = JSON.parse(String(message)) as { id: string; method: string; params: Record<string, unknown> };
        const reply = (result: unknown) => {
          try { socket.send(JSON.stringify({ id, ok: true, result })); } catch { /* 客户端可能已取消 */ }
        };
        const fail = (text: string) => {
          try { socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: text } })); } catch { /* 已关闭 */ }
        };
        if (method === 'library.list.all') return reply({ revision: 1, assets: LIBRARY_ASSETS });
        if (method === 'media.ai.status') return reply({ image: 'img-model', tts: 'voice-model', reason: 'reason-model', videoEngine: 'Three.js 原生逐帧' });
        if (method === 'project.save.one') {
          const project = params.project as { revision: number } & Record<string, unknown>;
          state.saveRevisions.push(project.revision);
          if (project.revision !== state.rev) return fail('版本冲突：' + project.revision + ' 与 ' + state.rev);
          state.rev += 1;
          return reply({ ...project, revision: state.rev });
        }
        if (method === 'media.animation.generate') {
          state.animationCalls += 1;
          const usage = params.usageContext as { shot?: number } | undefined;
          const shot = usage?.shot ?? state.animationCalls;
          return reply({ id: 'e' + String(shot).padStart(63, '0'), prompt: String(params.prompt ?? ''), frames: Number(params.frames), model: 'local' });
        }
        if (method === 'media.voice.generate') {
          return reply({ id: 'f' + String(state.animationCalls).padStart(63, '0'), text: String(params.text ?? ''), voice: String(params.voice ?? 'male-qn-qingse'), speed: Number(params.speed ?? 1), frames: 90, model: 'voice-model' });
        }
        if (method === 'media.render.mp4') {
          const call: RenderCall = { params, socket, id };
          state.renderCalls.push(call);
          if (options.onRender) {
            options.onRender(call, reply, state);
            return;
          }
          try { socket.send(JSON.stringify({ event: 'render.progress', id, done: 12, total: 20 })); } catch { /* 已关闭 */ }
          setTimeout(() => reply({ url: '/exports/demo-auto.mp4', frames: 600 }), options.renderDelay ?? 0);
          return;
        }
        fail('stub ' + method);
      });
    });
    await page.goto('http://127.0.0.1:' + port);
    const workflow = extra.workflow === undefined
      ? { ...baseWorkflow, autoExport: options.autoExport === true }
      : extra.workflow;
    await page.evaluate((v) => { (window as unknown as { __autoInit: unknown }).__autoInit = v; }, { ...extra, workflow });
    for (const chunk of chunks) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    await page.locator('dialog.autoDialog[open]').waitFor();
    return { page, errors, state };
  }

  async function noOverflow(page: Page) {
    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      dialog: document.querySelector('dialog.autoDialog')!.scrollWidth - document.querySelector('dialog.autoDialog')!.clientWidth,
    }));
    assert.ok(overflow.doc <= 1 && overflow.dialog <= 1, '无水平溢出: ' + JSON.stringify(overflow));
  }

  try {
    await t.test('确认页自动导出开关默认关闭，autoExport true 时勾选并明示不调用付费混音', async () => {
      const off = await open({ startNow: false });
      try {
        assert.equal(await off.page.locator('#autoStageAutoExport').isChecked(), false);
        const text = await off.page.locator('dialog.autoDialog').innerText();
        assert.ok(!text.includes('按镜串行'));
        assert.deepEqual(off.errors, []);
      } finally {
        await off.page.close();
      }
      const on = await open({ startNow: false, workflow: { ...baseWorkflow, autoExport: true } });
      try {
        assert.equal(await on.page.locator('#autoStageAutoExport').isChecked(), true);
        const text = await on.page.locator('dialog.autoDialog').innerText();
        assert.ok(text.includes('完成后将自动用本机渲染导出有声 MP4'));
        assert.ok(text.includes('不调用付费混音、不上传'));
        await noOverflow(on.page);
        assert.deepEqual(on.errors, []);
      } finally {
        await on.page.close();
      }
    });

    await t.test('autoExport true：完成即自动调用 media.render.mp4 本机有声导出，显示进度并给出下载与编辑入口', async () => {
      const { page, errors, state } = await open({ startNow: true }, { autoExport: true, renderDelay: 250 });
      try {
        await page.getByText(/正在本机导出有声 MP4/).waitFor();
        const progress = page.locator('dialog.autoDialog [role="progressbar"][aria-label="成片导出进度"]');
        await progress.waitFor();
        const textRunning = await page.locator('dialog.autoDialog').innerText();
        assert.ok(textRunning.includes('不调用付费模型、不上传'));
        assert.ok(textRunning.includes('取消导出'));
        const download = page.locator('dialog.autoDialog a.autoDownload');
        await download.waitFor();
        assert.equal(await download.getAttribute('href'), '/exports/demo-auto.mp4');
        assert.match(await download.getAttribute('download') ?? '', /\.mp4$/);
        const text = await page.locator('dialog.autoDialog').innerText();
        assert.ok(text.includes('本机有声 MP4 已导出'));
        assert.ok(text.includes('进入编辑台看成片'));
        assert.ok(text.includes('直接改 3D 对象'));
        assert.ok(await page.getByRole('button', { name: '进入编辑台看成片' }).isEnabled());
        assert.equal(state.renderCalls.length, 1, '完成只自动导出一次');
        const params = state.renderCalls[0]!.params;
        assert.equal(params.mute, undefined, '有声导出不得静音');
        assert.equal(params.agent, undefined, '不得调用付费 AI 混音');
        assert.equal(params.preset, undefined);
        assert.equal(params.queue, true, '自动本机导出显式选择排队，避免第二部 BUSY');
        const snapshot = params.project as { id: string; shots: Array<{ frames: number; placed: { animation?: unknown } }> };
        assert.equal(snapshot.id, PROJECT_ID);
        assert.equal(snapshot.shots.length, 2);
        assert.equal(snapshot.shots.reduce((sum, shot) => sum + shot.frames, 0), 600, '导出快照保持精确 20 秒时间线');
        assert.ok(snapshot.shots.every(shot => Boolean(shot.placed.animation)));
        await page.waitForTimeout(150);
        assert.equal(state.renderCalls.length, 1, '不得静默重复导出');
        await noOverflow(page);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('autoExport 非 true：完成不自动导出，可显式点击本机导出并下载', async () => {
      const { page, errors, state } = await open({ startNow: true }, { autoExport: false, renderDelay: 0 });
      try {
        await page.getByText('自动制作已完成').waitFor();
        assert.equal(state.renderCalls.length, 0, '布尔非 true 不得自动导出');
        const manual = page.getByRole('button', { name: '本机导出有声 MP4' });
        await manual.waitFor();
        await manual.click();
        await page.locator('dialog.autoDialog a.autoDownload').waitFor();
        assert.equal(state.renderCalls.length, 1);
        assert.equal(state.renderCalls[0]!.params.agent, undefined);
        assert.equal(state.renderCalls[0]!.params.mute, undefined);
        assert.equal(state.renderCalls[0]!.params.queue, true);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('自动导出排队等待：提示等待位次并可取消，不显示假进度、不静默重试', async () => {
      const { page, errors, state } = await open({ startNow: true }, {
        autoExport: true,
        onRender: (call) => {
          try {
            call.socket.send(JSON.stringify({ event: 'render.queued', id: call.id, position: 1 }));
          } catch { /* 已关闭 */ }
        },
      });
      try {
        await page.getByText(/已排队等待本机渲染（第 1 位）/).waitFor();
        const waiting = await page.locator('dialog.autoDialog').innerText();
        assert.ok(waiting.includes('不调用付费模型、不上传'));
        assert.ok(waiting.includes('取消导出'));
        assert.equal(await page.locator('dialog.autoDialog [role="progressbar"][aria-label="成片导出进度"]').count(), 0);
        await page.getByRole('button', { name: '取消导出' }).click();
        await page.getByText('已取消自动导出').waitFor();
        await page.waitForTimeout(200);
        assert.equal(state.renderCalls.length, 1, '排队取消后不得静默重试');
        assert.equal(state.renderCalls[0]!.params.queue, true);
        assert.equal(state.renderCalls[0]!.params.agent, undefined);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('自动导出排队后开始渲染：render.started 清除等待提示并显示真实进度', async () => {
      let complete: (() => void) | undefined;
      const { page, errors, state } = await open({ startNow: true }, {
        autoExport: true,
        onRender: (call, reply) => {
          complete = () => reply({ url: '/exports/queued-started.mp4', frames: 600 });
          call.socket.send(JSON.stringify({ event: 'render.queued', id: call.id, position: 2 }));
        },
      });
      try {
        await page.getByText(/已排队等待本机渲染（第 2 位）/).waitFor();
        const { socket, id } = state.renderCalls[0]!;
        socket.send(JSON.stringify({ event: 'render.started', id }));
        await page.getByText(/正在本机导出有声 MP4/).waitFor();
        assert.equal(await page.getByText(/已排队等待本机渲染/).count(), 0);
        socket.send(JSON.stringify({ event: 'render.progress', id, done: 12, total: 20 }));
        await page.getByText(/正在本机导出有声 MP4 60%（12 \/ 20 帧）/).waitFor();
        assert.ok(complete);
        complete();
        await page.locator('dialog.autoDialog a.autoDownload').waitFor();
        assert.equal(state.renderCalls.length, 1);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('自动导出可取消：中止在飞渲染、不静默重试、时间线不丢，并可手动重新本机导出', async () => {
      let released = false;
      const { page, errors, state } = await open({ startNow: true }, {
        autoExport: true,
        onRender: (call, reply, st) => {
          if (st.renderCalls.length === 1) return; // 第一次保持进行中，等待用户取消
          reply({ url: '/exports/demo-retry.mp4', frames: 600 });
        },
      });
      try {
        await page.getByText(/正在本机导出有声 MP4/).waitFor();
        assert.equal(state.renderCalls.length, 1);
        await page.getByRole('button', { name: '取消导出' }).click();
        await page.getByText('已取消自动导出').waitFor();
        assert.equal(await page.locator('dialog.autoDialog a.autoDownload').count(), 0);
        const editBtn = page.getByRole('button', { name: '进入编辑台看成片' });
        assert.ok(await editBtn.isEnabled(), '取消后仍可进入编辑台');
        await page.waitForTimeout(200);
        assert.equal(state.renderCalls.length, 1, '取消后不得静默重试（含付费调用）');
        assert.equal(released, false);
        const retry = page.getByRole('button', { name: '重新本机导出' });
        await retry.click();
        await page.locator('dialog.autoDialog a.autoDownload').waitFor();
        assert.equal(state.renderCalls.length, 2, '用户显式重试才重新本机导出');
        assert.equal(state.renderCalls[1]!.params.agent, undefined);
        assert.equal(state.renderCalls[1]!.params.mute, undefined);
        const snapshot = state.renderCalls[1]!.params.project as { shots: Array<{ frames: number }> };
        assert.equal(snapshot.shots.reduce((sum, shot) => sum + shot.frames, 0), 600, '取消不丢时间线');
        released = true;
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
  } finally {
    await browser.close();
    server.close();
  }
});
