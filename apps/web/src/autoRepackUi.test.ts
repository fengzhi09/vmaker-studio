import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { makeProject } from '@vmaker/shared';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const digest = (ch: string) => ch.repeat(64);
const SCENE_ID = '5a110000-0000-4000-8000-000000000201';
const PROP_ID = '5a110000-0000-4000-8000-000000000202';
const IMAGE = digest('a');
const SCOPE = '广告项目';

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import { AutoDialog } from './AutoDialog';

  const s = window.__scenario;
  const project = s.project;
  const editor = {
    project, view: 'script', frame: 0, playing: false, dirty: false, notice: '',
    canUndo: false, canRedo: false, selectedSound: null,
    selectSound() {}, setSounds() {}, setView() {}, setFrame() {}, setPlaying() {},
    toast() {}, undo() {}, redo() {}, replace() {}, commit() {}, markSaved() {},
    applySavedName() {}, placeEdit() {},
  };
  createRoot(document.querySelector('#root')).render(
    <AutoDialog e={editor} startNow={Boolean(s.startNow)} workflow={s.workflow} onClose={() => {}} />,
  );
`;

async function buildFixture() {
  const entry = fileURLToPath(new URL('./__auto_repack_ui_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false, envFile: false, logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'AutoRepackUiFixture', formats: ['iife'] } },
    plugins: [{
      name: 'auto-repack-ui-fixture',
      resolveId: (id) => (id === entry ? entry : null),
      load: (id) => (id === entry ? fixture : null),
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  return bundle.output;
}

function makeAssets() {
  const scene = {
    id: SCENE_ID, kind: 'scene', name: '雨夜车站', description: '霓虹灯与湿润站台',
    color: '#65dbc2', model: 'city', series: SCOPE, detail: 'ultra',
    image: { id: IMAGE, model: 'img', brief: '霓虹灯与湿润站台' }, modelSrc: digest('b'),
  };
  const prop = {
    id: PROP_ID, kind: 'character', name: '雨伞', description: '透明长柄雨伞',
    color: '#9c8b76', model: 'young', series: SCOPE, detail: 'low', assetRole: 'prop', heightM: 0.9,
    portrait: { id: digest('c'), model: 'img', brief: '透明长柄雨伞' }, modelSrc: digest('d'),
  };
  return { scene, prop };
}

function boundProject() {
  const base = makeProject('广告统一 3D', '第一句旁白。第二句旁白。');
  const { scene, prop } = makeAssets();
  return {
    ...base,
    series: { name: SCOPE, kind: 'product', season: 1, episode: 1 },
    revision: 1,
    shots: base.shots.map((shot) => ({
      ...shot,
      cinema: {
        sceneAsset: scene, sceneReference: IMAGE,
        characterAsset: prop, characterAssets: [prop], reference: prop.portrait.id,
      },
    })),
  };
}

test('AutoDialog 网页流程：自动补齐恢复统一 3D 表单与产品模式；检查点本机重新打包复用 spec 且多候选需选择', async (t) => {
  const chunks = await buildFixture();
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;

  async function open(scenario: unknown) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.setDefaultTimeout(10000);
    const errors: Error[] = [];
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    (page as unknown as { calls: typeof calls }).calls = calls;
    page.on('pageerror', (err) => errors.push(err));
    await page.routeWebSocket('**/ws', (socket) => {
      socket.onMessage((message) => {
        const { id, method, params } = JSON.parse(String(message)) as { id: number; method: string; params: Record<string, unknown> };
        const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
        const fail = (msg: string) => socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: msg } }));
        calls.push({ method, params });
        if (method === 'media.ai.status') return reply({ image: 'img', tts: 'voice', reason: 'reason' });
        if (method === 'library.list.all') return reply({ revision: 2, assets: LIBRARY.assets });
        if (method === 'library.save.one') {
          const asset = params.asset as { id: string };
          LIBRARY.assets = LIBRARY.assets.map((a) => a.id === asset.id ? asset : a);
          LIBRARY.revision += 1;
          return reply({ revision: LIBRARY.revision, assets: LIBRARY.assets });
        }
        if (method === 'model.list.all') return reply({ revision: 3, assets: MODELS });
        if (method === 'scene.build.one') return reply({ src: digest('9') });
        if (method === 'project.save.one') {
          const project = params.project as { revision: number };
          return reply({ ...project, revision: project.revision + 1 });
        }
        if (method === 'project.get.one') return reply(boundProject());
        fail('unexpected ' + method);
      });
    });
    await page.goto('http://127.0.0.1:' + port);
    await page.evaluate((value) => { (window as unknown as { __scenario: unknown }).__scenario = value; }, scenario);
    for (const chunk of chunks) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    await page.locator('dialog.autoDialog[open]').waitFor();
    return { page, errors };
  }

  const { scene, prop } = makeAssets();
  const LIBRARY: { revision: number; assets: Array<{ id: string }> } = { revision: 2, assets: [scene, prop] };
  const part = { name: '主体', shape: 'box', color: '#65dbc2', position: [0, 0, 0], size: [1, 1, 1], rotation: [0, 0, 0] };
  const spec = { parts: [part] };
  const MODELS = [
    { id: crypto.randomUUID(), name: '雨伞 · 3D道具', spec, series: SCOPE },
    { id: crypto.randomUUID(), name: '雨伞 · 3D道具 (2)', spec: { parts: [part, { ...part, name: '伞柄' }] }, series: SCOPE },
    { id: crypto.randomUUID(), name: '雨伞 · 3D道具 (3)', spec: { parts: [], base: { src: digest('1') } }, series: SCOPE },
    { id: crypto.randomUUID(), name: '雨伞 · 3D道具', spec, series: '别的项目' },
  ];

  try {
    await t.test('自动补齐：从已绑定带 detail 场景/道具恢复布景、勾选统一 3D、精细度、时长与产品模式', async () => {
      const { page, errors } = await open({ project: boundProject(), startNow: false });
      try {
        const text = await page.locator('dialog.autoDialog').innerText();
        assert.ok(text.includes('场景精细度 超高，模型精细度 低'));
        assert.equal(await page.locator('#autoStageTarget').inputValue(), '6');
        assert.equal(await page.locator('#autoStageEnabled').isChecked(), true);
        assert.equal(await page.locator('#autoStageSceneDetail').inputValue(), 'ultra');
        assert.equal(await page.locator('#autoStageModelDetail').inputValue(), 'low');
        const brief = await page.locator('#autoStageBrief').inputValue();
        assert.ok(brief.includes('场景 雨夜车站：霓虹灯与湿润站台'));
        assert.ok(brief.includes('道具 雨伞 0.9：透明长柄雨伞'));
        assert.ok(text.includes('为缺少配音的镜头生成配音'), '广告产品模式不得按 MV 跳过旁白');
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('检查点：本机重新打包按钮、候选选择、只调用 scene.build.one、更新库与当前工程引用', async () => {
      const { page, errors } = await open({
        project: boundProject(), startNow: true,
        workflow: {
          modeId: 'product-3d-cad', scriptText: '',
          stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n道具 雨伞 0.9：透明长柄雨伞',
          sceneDetail: 'ultra', modelDetail: 'low', targetSeconds: 20, checkpointSeconds: 60,
        },
      });
      try {
        await page.getByText('已就绪场景、人物与道具资产').waitFor();
        assert.equal(await page.getByRole('button', { name: '本机重新打包' }).count(), 2, '场景与道具各有按钮');
        const cardLayout = async (expectCols: number) => page.evaluate((cols: number) => {
          const dialog = document.querySelector('dialog.autoDialog')!;
          const grid = document.querySelector('.autoCheckpointGrid')!;
          const items = [...document.querySelectorAll('.autoCpItem')] as HTMLElement[];
          return {
            docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            dialogOverflow: dialog.scrollWidth - dialog.clientWidth,
            cols: getComputedStyle(grid).gridTemplateColumns.split(' ').length,
            expectCols: cols,
            items: items.map((item) => {
              const r = item.getBoundingClientRect();
              return {
                overflow: item.scrollWidth - item.clientWidth,
                buttons: [...item.querySelectorAll('.autoCpBtns button')].every((el) => {
                  const b = el.getBoundingClientRect();
                  return b.left >= r.left - 1 && b.right <= r.right + 1;
                }),
                meta: [...item.querySelectorAll('.autoCpMeta strong, .autoCpMeta span')].every((el) => {
                  const b = el.getBoundingClientRect();
                  return b.left >= r.left - 1 && b.right <= r.right + 1;
                }),
              };
            }),
          };
        }, expectCols);
        const wide = await cardLayout(2);
        assert.ok(wide.docOverflow <= 1 && wide.dialogOverflow <= 1, '桌面无水平溢出: ' + JSON.stringify(wide));
        assert.equal(wide.cols, 2, '桌面两张资产卡片并排');
        assert.ok(wide.items.length === 2 && wide.items.every((i) => i.overflow <= 1 && i.buttons && i.meta), '卡片与按钮不溢出遮挡: ' + JSON.stringify(wide.items));
        await page.getByRole('button', { name: '本机重新打包' }).nth(1).click();
        await page.getByText('找到 2 个同名候选模型').waitFor();
        const calls = (page as unknown as { calls: Array<{ method: string; params: Record<string, unknown> }> }).calls;
        assert.equal(calls.filter((c) => c.method === 'scene.build.one').length, 0, '多候选未选择前不打包');
        assert.ok(await page.getByText('已暂停自动计时').count() > 0);
        assert.ok(!calls.some((c) => c.method === 'model.generate.one' || c.method === 'media.image.generate'));
        await page.getByRole('button', { name: /选择候选 2/ }).click();
        await page.getByText('未调用付费模型').waitFor();
        const build = calls.find((c) => c.method === 'scene.build.one')!;
        assert.equal(build.params.name, '雨伞');
        assert.equal(build.params.sheetId, digest('c'));
        assert.equal(build.params.detail, 'low');
        assert.equal(build.params.color, '#9c8b76');
        assert.equal((build.params.spec as { parts: unknown[] }).parts.length, 2, '复用所选候选含 parts 的 spec');
        const savedLib = calls.find((c) => c.method === 'library.save.one')!;
        assert.equal(savedLib.params.revision, 2);
        const savedAsset = savedLib.params.asset as Record<string, unknown>;
        assert.equal(savedAsset.modelSrc, digest('9'));
        assert.equal(savedAsset.detail, 'low');
        assert.equal(savedAsset.assetRole, 'prop');
        assert.equal(savedAsset.heightM, 0.9);
        assert.deepEqual(savedAsset.portrait, prop.portrait);
        const projectSaves = calls.filter((c) => c.method === 'project.save.one');
        const savedProject = projectSaves.at(-1)!;
        const shots = (savedProject.params.project as { shots: Array<{ cinema: { characterAsset: { modelSrc: string }; characterAssets: Array<{ modelSrc: string }>; reference: string; sceneAsset: { modelSrc: string } } }> }).shots;
        assert.ok(shots.every((s) =>
          s.cinema.characterAsset?.modelSrc === digest('9')
          && s.cinema.characterAssets?.[0]?.modelSrc === digest('9')), JSON.stringify(shots[0]!.cinema));
        assert.ok(shots.every((s) => s.cinema.reference === prop.portrait.id && s.cinema.sceneAsset.modelSrc === digest('b')));
        assert.ok(!calls.some((c) => c.method === 'model.generate.one' || c.method === 'media.image.generate'), '不调用任何付费模型');
        await page.setViewportSize({ width: 390, height: 844 });
        const narrow = await cardLayout(1);
        assert.ok(narrow.docOverflow <= 1 && narrow.dialogOverflow <= 1, '窄屏无水平溢出: ' + JSON.stringify(narrow));
        assert.equal(narrow.cols, 1, '窄屏单列显示资产卡片');
        assert.ok(narrow.items.length === 2 && narrow.items.every((i) => i.overflow <= 1 && i.buttons && i.meta), '窄屏卡片与按钮不溢出遮挡: ' + JSON.stringify(narrow.items));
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
