import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const SCOPE = `s:${PROJECT_ID}`;
const LIBRARY_ASSETS = [
  {
    id: '5a110000-0000-4000-8000-000000000201', kind: 'scene', name: '雨夜车站',
    description: '霓虹灯与湿润站台', color: '#65dbc2', model: 'city',
    series: SCOPE, detail: 'high',
    image: { id: 'a'.repeat(64), model: 'img-model', brief: '霓虹灯与湿润站台' },
    modelSrc: 'b'.repeat(64),
  },
  {
    id: '5a110000-0000-4000-8000-000000000202', kind: 'character', name: '雨伞',
    description: '透明长柄雨伞', color: '#9c8b76', model: 'young',
    series: SCOPE, detail: 'low', assetRole: 'prop', heightM: 0.9,
    portrait: { id: 'c'.repeat(64), model: 'img-model', brief: '透明长柄雨伞' },
    modelSrc: 'f'.repeat(64),
  },
  {
    id: '5a110000-0000-4000-8000-000000000203', kind: 'character', name: '小满',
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
  import { AutoDialog } from './AutoDialog';
  import { makeProject } from '@vmaker/shared';

  const w = window as any;
  const init = w.__autoInit || {};
  const base = makeProject('自动导出快照验收', '第一句台词。第二句台词。');
  const captions = init.captions as string[] | undefined;
  const captionHidden = init.captionHidden as Array<boolean | undefined> | undefined;
  const shots = base.shots.map((s: any, i: number) => {
    if (!captions && !captionHidden) return s;
    const caption = captions?.[i] ?? s.placed.caption;
    const hidden = captionHidden?.[i];
    return {
      ...s,
      placed: { ...s.placed, caption },
      draft: { ...s.draft, caption },
      choices: s.choices.map((c: any) => ({ ...c, caption })),
      ...(hidden === undefined ? {} : { text: { ...(s.text ?? {}), caption: { ...(s.text?.caption ?? {}), hidden } } }),
    };
  });
  const sounds = init.existingMusic ? [{
    id: '33333333-3333-4333-8333-333333333333', kind: 'music', name: '测试歌曲',
    src: '9'.repeat(64), sourceFrames: 600, model: 'ace-step:default',
    start: 0, offset: 0, frames: 600, gain: 0.85, fadeIn: 0, fadeOut: 0, loop: false, muted: false,
  }] : base.sounds;
  const project = { ...base, ...(sounds ? { sounds } : {}), id: ${JSON.stringify(PROJECT_ID)}, revision: 1, shots };
  const editor = {
    project, view: 'script', frame: 0, playing: false, dirty: false, notice: '',
    canUndo: false, canRedo: false, selectedSound: null,
    selectSound() {}, setSounds() {}, setView() {}, setFrame() {}, setPlaying() {},
    toast() {}, undo() {}, redo() {}, replace() {}, placeEdit() {},
    // 模拟 React 尚未提交最后结果：编辑器里的 project 始终是旧同 ID 快照
    commit() {}, markSaved() {},
    applySavedName() {},
  };
  w.__editor = editor;
  const workflow = init.workflow;
  createRoot(document.querySelector('#root')).render(
    <AutoDialog e={editor as any} startNow={Boolean(init.startNow)} workflow={workflow as any} onClose={() => { w.__closed = true; }} />
  );
`;

async function buildFixture() {
  const entry = fileURLToPath(new URL('./__auto_export_snapshot_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'AutoExportSnapshotFixture', formats: ['iife'] } },
    plugins: [{
      name: 'auto-export-snapshot-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? fixture : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  return bundle.output;
}

test('AutoDialog 自动导出快照：以 runAutomatic 完整结果为源、取消不导出、手工再导出用编辑器最新值、MV 字幕默认隐藏可恢复', async (t) => {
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
    stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n人物 小满：二十岁女生，红色雨衣\n道具 雨伞 0.9：透明长柄雨伞',
    sceneDetail: 'high', modelDetail: 'low', targetSeconds: 20, checkpointSeconds: 0,
  };

  type RenderCall = { params: Record<string, unknown> };
  async function open(init: Record<string, unknown>, options: { holdAnimationMs?: number } = {}) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8000);
    const errors: Error[] = [];
    page.on('pageerror', err => errors.push(err));
    const state = { rev: 1, renderCalls: [] as RenderCall[], animationCalls: 0 };
    await page.routeWebSocket('**/ws', (socket) => {
      socket.onMessage((message) => {
        const { id, method, params } = JSON.parse(String(message)) as { id: string; method: string; params: Record<string, unknown> };
        const reply = (result: unknown) => {
          try { socket.send(JSON.stringify({ id, ok: true, result })); } catch { /* 客户端可能已取消 */ }
        };
        if (method === 'library.list.all') return reply({ revision: 1, assets: LIBRARY_ASSETS });
        if (method === 'media.ai.status') return reply({ image: 'img-model', tts: 'voice-model', reason: 'reason-model', videoEngine: 'Three.js 原生逐帧' });
        if (method === 'project.save.one') {
          const project = params.project as { revision: number } & Record<string, unknown>;
          state.rev += 1;
          return reply({ ...project, revision: state.rev });
        }
        if (method === 'media.animation.generate') {
          state.animationCalls += 1;
          const usage = params.usageContext as { shot?: number } | undefined;
          const shot = usage?.shot ?? state.animationCalls;
          const replyAnim = () => reply({ id: 'e' + String(shot).padStart(63, '0'), prompt: String(params.prompt ?? ''), frames: Number(params.frames), model: 'local' });
          if (options.holdAnimationMs && state.animationCalls === 1) return void setTimeout(replyAnim, options.holdAnimationMs);
          return replyAnim();
        }
        if (method === 'media.voice.generate') {
          return reply({ id: 'f' + String(state.animationCalls).padStart(63, '0'), text: String(params.text ?? ''), voice: String(params.voice ?? 'male-qn-qingse'), speed: Number(params.speed ?? 1), frames: 90, model: 'voice-model' });
        }
        if (method === 'media.render.mp4') {
          const call: RenderCall = { params };
          state.renderCalls.push(call);
          return reply({ url: '/exports/demo-snapshot.mp4', frames: 600 });
        }
        try { socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: 'stub ' + method } })); } catch { /* 已关闭 */ }
      });
    });
    await page.goto('http://127.0.0.1:' + port);
    await page.evaluate((v) => { (window as unknown as { __autoInit: unknown }).__autoInit = v; }, init);
    for (const chunk of chunks) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
    await page.locator('dialog.autoDialog[open]').waitFor();
    return { page, errors, state };
  }

  try {
    await t.test('自动导出用 runAutomatic 完整 result 快照：含最后一镜与对齐后 600 帧，不取编辑器旧值', async () => {
      const { page, errors, state } = await open({ startNow: true, workflow: { ...baseWorkflow, autoExport: true } });
      try {
        await page.locator('dialog.autoDialog a.autoDownload').waitFor();
        assert.equal(state.renderCalls.length, 1);
        const snapshot = state.renderCalls[0]!.params.project as {
          id: string; shots: Array<{ frames: number; placed: { animation?: unknown; caption: string }; text?: { caption?: { hidden?: boolean } } }>;
        };
        assert.equal(snapshot.id, PROJECT_ID);
        assert.equal(snapshot.shots.length, 2);
        assert.equal(snapshot.shots.reduce((sum, shot) => sum + shot.frames, 0), 600, '导出快照必须包含对齐后的 20 秒时间线');
        assert.ok(snapshot.shots.every(shot => Boolean(shot.placed.animation)), '最后一镜生成结果必须在导出快照中');
        assert.equal(state.renderCalls[0]!.params.agent, undefined);
        assert.equal(state.renderCalls[0]!.params.mute, undefined);
        assert.equal(state.renderCalls[0]!.params.queue, true, '自动本机导出显式选择排队');

        // 手工「重新导出」才使用编辑器最新值
        await page.evaluate(() => {
          const w = window as unknown as { __editor: { project: any } };
          const next = JSON.parse(JSON.stringify(w.__editor.project));
          next.shots[0].placed.caption = '手动修改后的字幕';
          w.__editor.project = next;
        });
        await page.getByRole('button', { name: '重新导出' }).click();
        for (let i = 0; i < 60 && state.renderCalls.length < 2; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.equal(state.renderCalls.length, 2, '手工重新导出应再次调用本机渲染');
        const again = state.renderCalls[1]!.params.project as { shots: Array<{ placed: { caption: string } }> };
        assert.equal(again.shots[0]!.placed.caption, '手动修改后的字幕', '手工重新导出读取编辑器最新值');
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('制作中取消不触发自动导出', async () => {
      const { page, errors, state } = await open(
        { startNow: true, workflow: { ...baseWorkflow, autoExport: true } },
        { holdAnimationMs: 500 },
      );
      try {
        await page.getByRole('button', { name: '停止' }).click();
        await page.getByText('已停止自动制作').waitFor();
        await page.waitForTimeout(700);
        assert.equal(state.renderCalls.length, 0, '取消制作后不得自动导出');
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('检查点提示：已就绪 GLB 直接复用不因拟合方式重建，手动重抽/重建额外计费且分方式说明', async () => {
      const { page, errors, state } = await open({ startNow: true, workflow: { ...baseWorkflow, checkpointSeconds: 30 } });
      try {
        await page.getByRole('button', { name: /暂停计时/ }).waitFor();
        await page.getByRole('button', { name: /暂停计时/ }).click();
        await page.getByText('已暂停自动计时').waitFor();
        const text = await page.locator('dialog.autoDialog').innerText();
        assert.ok(text.includes('检查点手动「重抽概念图 / 重抽定妆图 / 重建 3D」是显式重建'));
        assert.ok(text.includes('人物 126 格另含多视角生图 character.design.one，单张模式与道具不调用'));
        assert.ok(text.includes('「本机重新打包」不调用付费模型'));
        assert.ok(!text.includes('已就绪的 3D GLB 直接复用，不会因所选人物拟合方式自动重建'), '长段复用说明默认收起');
        await page.getByRole('button', { name: '检查点资产与重抽说明' }).click();
        const panel = page.locator('.infoHintPanel:visible');
        await panel.waitFor();
        const panelText = await panel.innerText();
        assert.ok(panelText.includes('已就绪的 3D GLB 直接复用，不会因所选人物拟合方式自动重建'));
        assert.ok(panelText.includes('下方图片为设计参考图（不是成片）'));
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'hidden' });
        assert.equal(await page.locator('dialog.autoDialog[open]').count(), 1, 'Esc 只关闭浮层');
        assert.equal(state.animationCalls, 0, '暂停在检查点不自动开始拍摄/重建');
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });

    await t.test('按歌词生歌 MV 自动导出：无可靠定时的歌词与间奏说明默认隐藏且原文可恢复，用户明确可见不覆盖', async () => {
      const workflow = {
        modeId: 'mv-3d-auto', scriptText: '',
        stageBrief: '场景 雨夜车站：霓虹灯与湿润站台\n人物 小满：二十岁女生，红色雨衣\n道具 雨伞 0.9：透明长柄雨伞',
        sceneDetail: 'high', modelDetail: 'low', targetSeconds: 20, checkpointSeconds: 0,
        autoExport: true,
        autoMusic: { provider: 'ace-step', prompt: '暖光民谣', lyrics: '雨夜霓虹照亮街角\n第二句歌词' },
      };
      const { page, errors, state } = await open({
        startNow: true, workflow,
        captions: ['第一段', '雨夜霓虹照亮街角'],
        captionHidden: [false, undefined],
        existingMusic: true,
      });
      try {
        await page.locator('dialog.autoDialog a.autoDownload').waitFor();
        assert.equal(state.renderCalls.length, 1);
        const snapshot = state.renderCalls[0]!.params.project as {
          shots: Array<{
            frames: number;
            placed: { caption: string };
            draft: { caption: string };
            text?: { caption?: { hidden?: boolean } };
          }>;
        };
        assert.equal(snapshot.shots.reduce((sum, shot) => sum + shot.frames, 0), 600);
        assert.equal(snapshot.shots[0]!.text?.caption?.hidden, false, '用户明确可见不覆盖');
        assert.equal(snapshot.shots[1]!.text?.caption?.hidden, true, '无对齐时间码的歌词默认隐藏');
        assert.equal(snapshot.shots[0]!.placed.caption, '第一段', '章节名原文保留');
        assert.equal(snapshot.shots[1]!.placed.caption, '雨夜霓虹照亮街角', '歌词原文保留可恢复');
        assert.equal(snapshot.shots[1]!.draft.caption, '雨夜霓虹照亮街角');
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
