import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import { CreateDialog } from './ProjectDialogs';
  const w = window as any;
  w.__created = [];
  w.__scriptCalls = 0;
  const init = w.__createInit || {};
  function Host() {
    const [seq, setSeq] = React.useState(0);
    React.useEffect(() => { w.__bumpSettingsSeq = () => setSeq((n) => n + 1); }, []);
    return (
      <CreateDialog
        {...init}
        settingsCloseSeq={seq}
        onCreate={async (project, automatic, view, startedAt, workflow) => {
          w.__created.push({ project, automatic, view, startedAt, workflow });
          return { done: true };
        }}
        onOpenSettings={() => { w.__settingsOpened = true; }}
        onClose={() => { w.__closed = true; }}
      />
    );
  }
  createRoot(document.querySelector('#root')).render(<Host />);
`;

async function buildFixture() {
  const entry = fileURLToPath(new URL('./__create_dialog_fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'CreateDialogFixture', formats: ['iife'] } },
    plugins: [{
      name: 'create-dialog-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? fixture : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  return bundle.output;
}

type PageState = {
  aiStatus: { image: string; tts: string; reason: string; video?: string };
  scriptCalls: number;
  scriptShots: number;
  scriptParams: unknown[];
  statusFail: boolean;
  aiStatusDelay: number;
  tripoConfigured: boolean;
  tripoFail: boolean;
  musicUnconfigured: boolean;
  musicFail: boolean;
  musicCalls: number;
  musicRevision: number;
  planCalls: number;
  planFail: boolean;
  planDelay: number;
  planRaw: unknown;
  planParams: unknown[];
};

async function openDialog(
  browser: import('playwright-core').Browser,
  port: number,
  chunks: Awaited<ReturnType<typeof buildFixture>>,
  init: Record<string, unknown>,
  viewport: { width: number; height: number },
  stateInit: Partial<PageState> = {},
) {
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(8000);
  const state: PageState = {
    aiStatus: { image: 'test-image-model', tts: 'test-voice-model', reason: '', video: 'test-video-model' },
    scriptCalls: 0,
    scriptShots: 2,
    scriptParams: [],
    statusFail: false,
    aiStatusDelay: 0,
    tripoConfigured: true,
    tripoFail: false,
    musicUnconfigured: false,
    musicFail: false,
    musicCalls: 0,
    musicRevision: 1,
    planCalls: 0,
    planFail: false,
    planDelay: 0,
    planRaw: null,
    planParams: [],
    ...stateInit,
  };
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));
  await page.routeWebSocket('**/ws', (socket) => {
    socket.onMessage((message) => {
      const { id, method } = JSON.parse(String(message));
      const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
      const fail = (msg: string) => socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: msg } }));
      if (method === 'workspace.list.all') return reply({ revision: 0, items: [] });
      if (method === 'audio.list.all') return reply({ revision: 0, assets: [] });
      if (method === 'music.settings.get') {
        state.musicCalls += 1;
        if (state.musicFail) return fail('音乐设置读取失败');
        return reply({
          revision: state.musicRevision, provider: 'ace-step',
          profiles: state.musicUnconfigured ? {} : { 'ace-step': { url: 'http://127.0.0.1:9', model: '', hasKey: false } },
        });
      }
      if (method === 'tripo.status') {
        if (state.tripoFail) return fail('Tripo 状态读取失败');
        return reply({
          configured: state.tripoConfigured,
          region: 'ov',
          source: state.tripoConfigured ? 'environment' : 'none',
        });
      }
      if (method === 'media.ai.status') {
        const failNow = state.statusFail;
        const payload = state.aiStatus;
        const delay = state.aiStatusDelay;
        if (delay > 0) {
          setTimeout(() => { if (failNow) fail('模型状态读取失败'); else reply(payload); }, delay);
          return;
        }
        if (failNow) return fail('模型状态读取失败');
        return reply(payload);
      }
      if (method === 'media.storyboard.plan') {
        const params = JSON.parse(String(message)).params;
        state.planCalls += 1;
        state.planParams.push(params);
        const sendPlan = () => {
          try {
            if (state.planFail) return fail('分镜模型调用失败');
            const kind = (params as { kind?: string })?.kind;
            const rawPlan = state.planRaw ?? (kind === 'mv'
              ? { shots: [{ chapter: '第一段', seconds: 3, direction: '主唱站在暖光舞台中央', speaker: '主唱', lyricIds: [1] }] }
              : { shots: [{ chapter: '第一段', seconds: 3, direction: '镜头缓缓推近', caption: '原文第一句。' }] });
            reply(rawPlan);
          } catch {
            /* 客户端已取消，socket 关闭 */
          }
        };
        if (state.planDelay > 0) {
          setTimeout(sendPlan, state.planDelay);
          return;
        }
        return sendPlan();
      }
      if (method === 'media.script.generate') {
        state.scriptCalls += 1;
        state.scriptParams.push(JSON.parse(String(message)).params);
        const count = Math.max(1, state.scriptShots);
        return reply({
          title: '雨夜重逢草稿',
          shots: Array.from({ length: count }, (_, i) => ({
            narration: i === 0 ? '草稿第一镜旁白。' : i === 1 ? '草稿第二镜旁白。' : `草稿第${i + 1}镜旁白。`,
            direction: i === 0 ? '镜头缓推' : i === 1 ? '灯下停格' : `镜头${i + 1}`,
          })),
        });
      }
      fail('stub ' + method);
    });
  });
  await page.route('**/media/import', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ sound: { src: 'a'.repeat(64), sourceFrames: 120, model: 'local' } }),
  }));
  await page.goto('http://127.0.0.1:' + port);
  await page.evaluate((payload) => {
    (window as unknown as { __createInit?: unknown }).__createInit = payload;
  }, init);
  for (const chunk of chunks) {
    if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
    else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
  }
  await page.locator('#pasteDialog[open]').waitFor();
  return { page, state, errors };
}

async function dialogFits(page: Page, viewport: { width: number; height: number }) {
  const box = await page.locator('#pasteDialog footer').boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= viewport.height + 1, '窗口底部按钮保持可见');
  const overflow = await page.evaluate(() => {
    const dialog = document.querySelector('#pasteDialog') as HTMLElement | null;
    const body = document.querySelector('#pasteDialog .cm-scrollBody') as HTMLElement | null;
    return {
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      dialog: dialog ? dialog.scrollWidth - dialog.clientWidth : 0,
      body: body ? body.scrollWidth - body.clientWidth : 0,
    };
  });
  assert.ok(overflow.doc <= 1 && overflow.dialog <= 1 && overflow.body <= 1, '无水平溢出: ' + JSON.stringify(overflow));
}

async function authorizeReady(page: Page) {
  await page.waitForFunction(() => {
    const input = document.querySelector('#authorizeAuto') as HTMLInputElement | null;
    return Boolean(input && !input.disabled);
  });
}

async function createdOf(page: Page) {
  return page.evaluate(() => (window as unknown as { __created: Array<{
    project: {
      id: string;
      name: string;
      series?: { kind?: string };
      shots: Array<{
        draft: { caption: string };
        placed: { caption: string };
        choices: Array<{ caption: string }>;
        direction?: string;
        speaker?: string;
        frames: number;
      }>;
      sounds?: unknown[];
    };
    automatic: boolean;
    view: string;
    workflow?: {
      checkpointSeconds?: number;
      sceneEngine?: string;
      modeId?: string;
      scriptText?: string;
      autoMusic?: { provider?: string; lyrics?: string; revision?: number };
    };
  }> }).__created);
}

test('CreateDialog 交互走查 B1/B3/B4/B5/B6/B7', async (t) => {
  const chunks = await buildFixture();
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<div id="root"></div>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;

  try {
    await t.test('B1 空项目短片：标题序号按需展开，六行文稿离线拆分，手动创建分镜', async () => {
      const viewport = { width: 1280, height: 720 };
      const { page, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'drama', season: 1, episode: 1 },
      }, viewport);
      try {
        assert.equal(await page.locator('#pasteHeading').textContent(), '新建短片');
        assert.equal((await page.locator('#pasteDialog footer #newStory').innerText()).trim(), '创建分镜');
        assert.ok((await page.locator('.cm-naming summary').innerText()).includes('沿海系列 · S01E01'));
        assert.equal(await page.locator('#newName').isVisible(), false);
        assert.equal(await page.locator('#autoCreateMode').getAttribute('aria-pressed'), 'false');
        assert.ok(!(await page.locator('#pasteDialog').innerText()).includes('全自动'));
        await page.locator('#pasteInput').fill('石桥。\n码头。\n街灯。\n海鸥。\n归船。\n夜色。');
        await page.locator('.cm-dramaInfo').waitFor();
        assert.match(await page.locator('.cm-dramaInfo').innerText(), /已拆出 6 镜/);
        await dialogFits(page, viewport);
        await page.locator('#pasteDialog footer #newStory').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.automatic, false);
        assert.equal(created[0]!.project.shots.length, 6);
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('B3 已有曲目：本地文件入口首屏可见，选文件自动设已有曲目并创建带声音分镜', async () => {
      const viewport = { width: 390, height: 844 };
      const { page, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 1 },
      }, viewport);
      try {
        assert.equal(await page.locator('#pasteHeading').textContent(), '从音轨建分镜');
        assert.ok((await page.locator('.cm-uploadAudioBtn').innerText()).includes('选择本地音频'));
        assert.equal(await page.locator('.cm-uploadAudioBtn').isVisible(), true);
        assert.equal(await page.locator('#autoCreateMode').getAttribute('aria-pressed'), 'false');
        assert.equal(await page.getByRole('button', { name: /按歌词生歌/ }).count(), 0);
        assert.equal(await page.locator('select[aria-label="选择音乐模型"]').count(), 0);
        assert.equal(await page.locator('#mvManualAudioHint').isVisible(), false, '配乐方式说明默认收在 ⓘ 内');
        await page.getByRole('button', { name: '配乐方式说明' }).click();
        await page.locator('#mvManualAudioHint').waitFor();
        assert.match(await page.locator('#mvManualAudioHint').innerText(), /不会自动生歌/);
        await page.keyboard.press('Escape');
        await page.locator('#mvAudioFile').setInputFiles({
          name: '环境测试.wav', mimeType: 'audio/wav', buffer: Buffer.from('RIFF'),
        });
        await page.locator('#mvTrackPicked').waitFor();
        assert.equal((await page.locator('#mvTrackPicked').innerText()).trim(), '环境测试.wav · 已选');
        assert.equal(await page.getByRole('button', { name: '已有曲目', exact: true }).getAttribute('aria-pressed'), 'true');
        await page.locator('#pasteInput').fill('晨风吹过码头。\n夜色落在肩上。');
        await dialogFits(page, viewport);
        await page.locator('#localMvPlan').click();
        await page.locator('#storyboardPreview').waitFor();
        await page.locator('#pasteDialog footer #newStory').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.automatic, false);
        assert.equal(created[0]!.project.sounds?.length, 1);
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('B4 MV 一键成片：先确认 4 镜 9 次调用与暂停点，勾选授权后才提交', async () => {
      const viewport = { width: 390, height: 844 };
      const { page, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 2 },
      }, viewport);
      try {
        assert.ok(!(await page.locator('#pasteDialog').innerText()).includes('全自动'));
        await page.getByRole('button', { name: '填入示例歌词' }).click();
        await page.locator('#localMvPlan').click();
        await page.locator('#storyboardPreview').waitFor();
        await page.locator('#autoCreateMode').click();
        assert.equal(await page.locator('select[aria-label="选择音乐模型"]').isVisible(), true);
        assert.equal(await page.getByRole('button', { name: /按歌词生歌/ }).getAttribute('aria-pressed'), 'true');
        assert.equal((await page.locator('#pasteDialog footer #newStory').innerText()).trim(), '核对自动成片计划');
        assert.equal((await createdOf(page)).length, 0);
        const previewHead = await page.locator('#storyboardPreview').innerText();
        const shotMatch = previewHead.match(/已生成分镜 · (\d+) 镜/);
        assert.ok(shotMatch, '预览显示镜数');
        const shots = Number(shotMatch[1]);
        assert.ok(shots >= 1);
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#authorizeAutoStart').waitFor();
        await authorizeReady(page);
        assert.equal(await page.locator('#pasteHeading').textContent(), '自动成片前核对');
        const confirmText = await page.locator('.cm-confirmBody').innerText();
        assert.match(confirmText, new RegExp(shots + ' 镜 · \\d+ 次调用'));
        assert.match(confirmText, new RegExp('生歌 1 · 图 \\d+ · 建模 \\d+ · 动画 ' + shots));
        assert.match(confirmText, /test-image-model/);
        assert.match(confirmText, /资产确认暂停/);
        assert.equal(await page.locator('#authorizeAutoStart').isDisabled(), true);
        await dialogFits(page, viewport);
        await page.locator('#checkpointSeconds').selectOption('30');
        await page.locator('#authorizeAuto').check();
        assert.equal(await page.locator('#authorizeAutoStart').isEnabled(), true);
        await page.locator('#authorizeAutoStart').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.automatic, true);
        assert.equal(created[0]!.project.shots.length, shots);
        assert.equal(created[0]!.workflow?.checkpointSeconds, 30);
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('B5/B6 产品广告：卖点优先、引擎后置、手动主按钮只建分镜；缺配置禁止授权', async () => {
      const viewport = { width: 390, height: 844 };
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'product', season: 1, episode: 1 },
      }, viewport);
      try {
        assert.equal(await page.locator('#pasteHeading').textContent(), '创建广告分镜');
        assert.equal((await page.locator('#pasteDialog footer #newStory').innerText()).trim(), '创建分镜');
        assert.equal(await page.locator('#productSceneEngine').isVisible(), false);
        assert.equal(await page.locator('#autoCreateMode').getAttribute('aria-pressed'), 'false');
        assert.ok((await page.locator('.cm-naming summary').innerText()).includes('沿海系列 · 广告 01'));
        assert.ok(!(await page.locator('#pasteDialog').innerText()).includes('扣除') && !(await page.locator('#pasteDialog').innerText()).includes('次调用'));
        await page.locator('#pasteInput').fill('台灯照亮桌面。\n柔和暖光护眼。');
        await page.locator('.cm-dramaInfo').waitFor();
        assert.match(await page.locator('.cm-dramaInfo').innerText(), /2 行 · 预计 2 镜/);
        await dialogFits(page, viewport);
        await page.locator('#pasteDialog footer #newStory').click();
        let created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.automatic, false);
        assert.equal(created[0]!.project.shots.length, 2);
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }

      const { page: page2, state: state2, errors: errors2 } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'product', season: 1, episode: 1 },
      }, { width: 1440, height: 850 });
      try {
        await page2.locator('#pasteInput').fill('台灯照亮桌面。\n柔和暖光护眼。');
        await page2.locator('#autoCreateMode').click();
        await page2.locator('#pasteDialog footer #newStory').click();
        await page2.locator('#authorizeAutoStart').waitFor();
        assert.match(await page2.locator('.cm-confirmBody').innerText(), /2 镜 · 6 次调用/);
        assert.match(await page2.locator('.cm-confirmBody').innerText(), /图 1 · 建模 1 · 动画 2 · 配音 2/);
        assert.equal(await page2.locator('#authorizeAutoStart').isDisabled(), true);
        await page2.getByRole('button', { name: '返回修改' }).click();
        assert.equal(await page2.locator('#pasteInput').inputValue(), '台灯照亮桌面。\n柔和暖光护眼。');
        state2.aiStatus = { image: '', tts: '', reason: '' };
        await page2.locator('#pasteDialog footer #newStory').click();
        await page2.locator('.cm-confirmBody .cm-warn[role="alert"]').waitFor();
        const warnText = await page2.locator('.cm-confirmBody .cm-warn[role="alert"]').innerText();
        assert.match(warnText, /缺少的配置/);
        assert.match(warnText, /未绑定图片模型/);
        await page2.locator('#authorizeAuto').check();
        assert.equal(await page2.locator('#authorizeAutoStart').isDisabled(), true);
        assert.equal((await createdOf(page2)).length, 0);
        assert.equal(errors2.length, 0);
      } finally {
        await page2.close();
      }
    });

    await t.test('B7 创意起稿：先确认 1 次调用，生成后编辑草稿，采用后才创建分镜', async () => {
      const viewport = { width: 1280, height: 850 };
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'drama', season: 1, episode: 2 },
      }, viewport);
      try {
        await page.getByRole('button', { name: '用创意起稿' }).click();
        assert.equal((await page.locator('#pasteDialog footer #generateScript').innerText()).trim(), '核对并生成草稿');
        assert.match(await page.locator('#pasteDialog').innerText(), /编导模型 · 1 次调用/);
        await page.locator('#scriptBrief').fill('雨夜重逢，旧旅店与归来的故人。');
        await page.locator('#pasteDialog footer #generateScript').click();
        await page.locator('#authorizeScriptStart').waitFor();
        assert.equal(await page.locator('#pasteHeading').textContent(), '生成创意草稿前核对');
        assert.match(await page.locator('.cm-confirmBody').innerText(), /编导模型 · 1 次调用/);
        assert.equal(await page.locator('#authorizeScriptStart').isDisabled(), true);
        assert.equal(state.scriptCalls, 0);
        await page.locator('#authorizeScript').check();
        await page.locator('#authorizeScriptStart').click();
        await page.locator('#creativeDraftCaption0').waitFor();
        assert.equal(state.scriptCalls, 1);
        assert.equal((await createdOf(page)).length, 0);
        assert.equal((await page.locator('#pasteDialog footer #adoptScript').innerText()).trim(), '采用草稿');
        await page.locator('#creativeDraftCaption0').fill('修改后的第一镜。');
        await page.locator('#creativeDraftDirection0').fill('推近雨夜门廊');
        await dialogFits(page, viewport);
        await page.locator('#adoptScript').click();
        assert.equal((await page.locator('#pasteDialog footer #newStory').innerText()).trim(), '创建分镜');
        await page.locator('#pasteDialog footer #newStory').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.automatic, false);
        assert.equal(created[0]!.project.shots.length, 2);
        assert.equal(created[0]!.project.shots[0]!.draft.caption, '修改后的第一镜。');
        assert.equal(created[0]!.project.shots[0]!.placed.caption, '修改后的第一镜。');
        assert.ok(created[0]!.project.shots[0]!.choices.every((choice) => choice.caption === '修改后的第一镜。'));
        assert.equal(created[0]!.project.shots[0]!.direction, '推近雨夜门廊');
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('自动授权防误触：无文稿不绕过授权，绑定检查加载/失败时不可授权且可重试', async () => {
      const viewport = { width: 1280, height: 720 };
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 3 },
      }, viewport);
      try {
        await page.locator('#autoCreateMode').click();
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#pasteError').waitFor();
        assert.match(await page.locator('#pasteError').innerText(), /请先输入或填入示例歌词/);
        assert.equal(await page.locator('#pasteHeading').textContent(), '从音轨建分镜');
        assert.equal(await page.locator('#authorizeAutoStart').count(), 0);
        assert.equal((await createdOf(page)).length, 0);

        await page.getByRole('button', { name: '填入示例歌词' }).click();
        await page.locator('#localMvPlan').click();
        await page.locator('#storyboardPreview').waitFor();
        state.statusFail = true;
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#retryConfirmChecks').waitFor();
        assert.match(await page.locator('.cm-confirmBody').innerText(), /模型绑定检查失败/);
        assert.equal(await page.locator('#authorizeAuto').isDisabled(), true);
        assert.equal(await page.locator('#authorizeAutoStart').isDisabled(), true);

        state.statusFail = false;
        await page.locator('#retryConfirmChecks').click();
        await page.locator('#retryConfirmChecks').waitFor({ state: 'detached' });
        assert.match(await page.locator('.cm-modelList').innerText(), /test-image-model/);
        assert.equal(await page.locator('#authorizeAuto').isDisabled(), false);

        await page.getByRole('button', { name: '返回修改' }).click();
        state.aiStatusDelay = 500;
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#authorizeAutoStart').waitFor();
        assert.match(await page.locator('.cm-confirmBody').innerText(), /正在检查模型绑定/);
        assert.equal(await page.locator('#authorizeAuto').isDisabled(), true);
        assert.equal(await page.locator('#authorizeAutoStart').isDisabled(), true);
        await page.locator('.cm-modelList').getByText(/test-image-model/).waitFor();
        await page.locator('#authorizeAuto').check();
        assert.equal(await page.locator('#authorizeAutoStart').isEnabled(), true);
        assert.equal((await createdOf(page)).length, 0);
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('产品 + Tripo：读取真实 tripo.status，未配置才判缺配置，失败可重试', async () => {
      const viewport = { width: 1280, height: 850 };
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'product', season: 1, episode: 2 },
      }, viewport);
      try {
        await page.locator('#pasteInput').fill('台灯照亮桌面。\n柔和暖光护眼。');
        await page.locator('#pasteDialog details.cm-more:not(.cm-naming) > summary').click();
        await page.locator('#productSceneEngine').selectOption('tripo');
        await page.locator('#autoCreateMode').click();
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#authorizeAutoStart').waitFor();
        await authorizeReady(page);
        const configuredText = await page.locator('.cm-confirmBody').innerText();
        assert.match(configuredText, /画面引擎：Tripo 图生 3D/);
        assert.doesNotMatch(configuredText, /缺少的配置/);
        assert.equal(await page.locator('#authorizeAuto').isDisabled(), false);
        await page.locator('#authorizeAuto').check();
        assert.equal(await page.locator('#authorizeAutoStart').isEnabled(), true);

        await page.getByRole('button', { name: '返回修改' }).click();
        state.tripoConfigured = false;
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('.cm-confirmBody .cm-warn[role="alert"]').waitFor();
        await authorizeReady(page);
        assert.match(await page.locator('.cm-confirmBody .cm-warn[role="alert"]').innerText(), /Tripo Key/);
        assert.equal(await page.locator('#authorizeAuto').isDisabled(), false);
        await page.locator('#authorizeAuto').check();
        assert.equal(await page.locator('#authorizeAutoStart').isDisabled(), true);

        await page.getByRole('button', { name: '返回修改' }).click();
        state.tripoConfigured = true;
        state.tripoFail = true;
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#retryConfirmChecks').waitFor();
        assert.equal(await page.locator('#authorizeAuto').isDisabled(), true);
        assert.equal(await page.locator('#authorizeAutoStart').isDisabled(), true);
        state.tripoFail = false;
        await page.locator('#retryConfirmChecks').click();
        await page.locator('#retryConfirmChecks').waitFor({ state: 'detached' });
        await authorizeReady(page);
        await page.locator('#authorizeAuto').check();
        assert.equal(await page.locator('#authorizeAutoStart').isEnabled(), true);
        await page.locator('#authorizeAutoStart').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.automatic, true);
        assert.equal(created[0]!.workflow?.sceneEngine, 'tripo');
        assert.equal(created[0]!.workflow?.modeId, 'product-3d-cad');
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('MV 未配置音乐仍可预览清单和返回修改；音乐设置读取失败可重试', async () => {
      const viewport = { width: 390, height: 844 };
      const { page, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 4 },
      }, viewport);
      try {
        await page.getByRole('button', { name: '填入示例歌词' }).click();
        await page.locator('#mvAudioFile').waitFor();
        await page.locator('#localMvPlan').click();
        await page.locator('#storyboardPreview').waitFor();
        await page.locator('#autoCreateMode').click();
        await page.waitForFunction(() => {
          const option = document.querySelector('select[aria-label="选择音乐模型"] option[value="ace-step"]');
          return Boolean(option?.textContent?.includes('已配置'));
        });
        assert.match(await page.locator('select[aria-label="选择音乐模型"] option[value="ace-step"]').innerText(), /已配置/);
        const musicPreview = await page.locator('#storyboardPreview').innerText();
        const musicShotMatch = musicPreview.match(/已生成分镜 · (\d+) 镜/);
        assert.ok(musicShotMatch);
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#authorizeAutoStart').waitFor();
        await authorizeReady(page);
        assert.match(await page.locator('.cm-confirmBody').innerText(), new RegExp(musicShotMatch[1] + ' 镜 · \\d+ 次调用'));
        await page.locator('#authorizeAuto').check();
        assert.equal(await page.locator('#authorizeAutoStart').isEnabled(), true);
        await dialogFits(page, viewport);
        await page.getByRole('button', { name: '返回修改' }).click();
        assert.match(await page.locator('#pasteInput').inputValue(), /晚风吹过旧街巷/);
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }

      const { page: page2, state: state2, errors: errors2 } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 5 },
      }, viewport, { musicUnconfigured: true });
      try {
        await page2.getByRole('button', { name: '填入示例歌词' }).click();
        await page2.locator('#localMvPlan').click();
        await page2.locator('#storyboardPreview').waitFor();
        await page2.locator('#autoCreateMode').click();
        await page2.locator('#pasteDialog footer #newStory').click();
        await page2.locator('#authorizeAutoStart').waitFor();
        await authorizeReady(page2);
        assert.match(await page2.locator('.cm-confirmBody').innerText(), /本机音乐服务尚未保存地址/);
        await page2.locator('#authorizeAuto').check();
        assert.equal(await page2.locator('#authorizeAutoStart').isDisabled(), true);
        await page2.getByRole('button', { name: '返回修改' }).click();
        assert.match(await page2.locator('#pasteInput').inputValue(), /晚风吹过旧街巷/);
        assert.equal(errors2.length, 0);
      } finally {
        await page2.close();
      }

      const { page: page3, state: state3, errors: errors3 } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 6 },
      }, viewport, { musicFail: true });
      try {
        await page3.getByRole('button', { name: '填入示例歌词' }).click();
        await page3.locator('#localMvPlan').click();
        await page3.locator('#storyboardPreview').waitFor();
        await page3.locator('#autoCreateMode').click();
        await page3.locator('#pasteDialog footer #newStory').click();
        await page3.locator('#retryConfirmChecks').waitFor();
        assert.match(await page3.locator('.cm-confirmBody').innerText(), /未能读取音乐服务设置/);
        assert.equal(await page3.locator('#authorizeAuto').isDisabled(), true);
        assert.equal(await page3.locator('#authorizeAutoStart').isDisabled(), true);
        state3.musicFail = false;
        await page3.locator('#retryConfirmChecks').click();
        await page3.locator('#retryConfirmChecks').waitFor({ state: 'detached' });
        await authorizeReady(page3);
        assert.doesNotMatch(await page3.locator('.cm-confirmBody').innerText(), /缺少的配置/);
        await page3.locator('#authorizeAuto').check();
        assert.equal(await page3.locator('#authorizeAutoStart').isEnabled(), true);
        assert.equal(errors3.length, 0);
      } finally {
        await page3.close();
      }
    });

    await t.test('AI 草稿长列表按需分页，字幕编辑同步 choices/placed/draft 且不丢内容', async () => {
      const viewport = { width: 390, height: 844 };
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'drama', season: 1, episode: 3 },
      }, viewport);
      try {
        state.scriptShots = 9;
        await page.getByRole('button', { name: '用创意起稿' }).click();
        await page.locator('#scriptBrief').fill('雨夜重逢，旧旅店与归来的故人。');
        await page.locator('#pasteDialog footer #generateScript').click();
        await page.locator('#authorizeScript').check();
        await page.locator('#authorizeScriptStart').click();
        await page.locator('#creativeDraftCaption0').waitFor();
        assert.equal(await page.locator('#creativeDraftCaption4').count(), 1);
        assert.equal(await page.locator('#creativeDraftCaption5').count(), 0);
        assert.match(await page.locator('#showMoreDraftShots').innerText(), /还有 4 镜/);
        await dialogFits(page, viewport);
        await page.locator('#creativeDraftCaption0').fill('长稿修改第一镜。');
        await page.locator('#creativeDraftDirection0').fill('推近雨夜门廊');
        await page.locator('#showMoreDraftShots').click();
        await page.locator('#creativeDraftCaption8').waitFor();
        assert.equal(await page.locator('#creativeDraftCaption0').inputValue(), '长稿修改第一镜。');
        assert.equal(await page.locator('#creativeDraftDirection0').inputValue(), '推近雨夜门廊');
        await page.locator('#adoptScript').click();
        assert.equal(await page.locator('.cm-preview li').count(), 5);
        assert.equal(await page.locator('#showMoreAdoptedShots').count(), 1);
        await page.locator('#showMoreAdoptedShots').click();
        assert.equal(await page.locator('.cm-preview li').count(), 9);
        await page.locator('#pasteDialog footer #newStory').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.project.shots.length, 9);
        const first = created[0]!.project.shots[0]!;
        assert.equal(first.draft.caption, '长稿修改第一镜。');
        assert.equal(first.placed.caption, '长稿修改第一镜。');
        assert.ok(first.choices.length > 0);
        assert.ok(first.choices.every((choice) => choice.caption === '长稿修改第一镜。'));
        assert.equal(first.direction, '推近雨夜门廊');
        assert.equal(created[0]!.project.shots[8]!.draft.caption, '草稿第9镜旁白。');
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });
    await t.test('AI 分镜：仅显式点击请求 1 次，结果不二次拆句，原文修改作废，失败可重试，可取消', async () => {
      const viewport = { width: 1280, height: 720 };
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'drama', season: 1, episode: 1 },
      }, viewport);
      try {
        const raw = '第一句。第二句。第三句。';
        await page.locator('#pasteInput').fill(raw);
        await page.waitForTimeout(120);
        assert.equal(state.planCalls, 0, '粘贴不得自动发起 AI 分镜');
        assert.equal((await page.locator('#planStoryboardCost').innerText()).trim(), 'AI 分镜将调用 1 次编导模型，可能产生费用。');
        await page.locator('#planStoryboard').click();
        await page.locator('#storyboardPreview').waitFor();
        assert.equal(state.planCalls, 1);
        const params = state.planParams[0] as {
          kind?: string; raw?: string; usageContext?: { projectId?: string };
        };
        assert.equal(params.kind, 'drama');
        assert.equal(params.raw, raw);
        assert.ok(typeof params.usageContext?.projectId === 'string' && params.usageContext.projectId.length > 0);
        assert.match(await page.locator('#storyboardPreview').innerText(), /原文第一句。/);
        await dialogFits(page, viewport);
        await page.locator('#pasteDialog footer #newStory').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.project.shots.length, 1, '结果 shots 原样使用，不按标点二次拆句');
        assert.equal(created[0]!.project.shots[0]!.draft.caption, '原文第一句。');
        assert.equal(created[0]!.project.shots[0]!.direction, '镜头缓缓推近');
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }

      const { page: page2, state: state2, errors: errors2 } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'drama', season: 1, episode: 1 },
      }, viewport);
      try {
        await page2.locator('#pasteInput').fill('原稿第一版。');
        await page2.locator('#planStoryboard').click();
        await page2.locator('#storyboardPreview').waitFor();
        await page2.locator('#pasteInput').fill('改过的第二版。');
        await page2.locator('#storyboardPreview').waitFor({ state: 'detached' });
        assert.equal((await createdOf(page2)).length, 0);

        state2.planFail = true;
        await page2.locator('#planStoryboard').click();
        await page2.locator('#planStoryboardError').waitFor();
        assert.match(await page2.locator('#planStoryboardError').innerText(), /分镜失败/);
        const settingsBtn = page2.locator('#openModelSettingsFromPlan');
        assert.equal(await settingsBtn.count(), 1, 'AI 失败提供打开模型设置入口');
        assert.equal(await settingsBtn.getAttribute('type'), 'button');
        assert.equal((await settingsBtn.innerText()).trim(), '打开模型设置');
        await settingsBtn.click();
        assert.equal(await page2.evaluate(() => Boolean((window as unknown as { __settingsOpened?: boolean }).__settingsOpened)), true);
        assert.equal(await page2.locator('#pasteInput').inputValue(), '改过的第二版。', '打开设置保留草稿');
        assert.equal(state2.planCalls, 2, '打开设置不得自动重发');
        assert.equal(await page2.locator('#pasteDialog[open]').count(), 1, '新建弹窗保持打开');
        state2.planFail = false;
        await page2.locator('#retryPlanStoryboard').click();
        await page2.locator('#storyboardPreview').waitFor();
        assert.equal(state2.planCalls, 3);
        assert.equal((await createdOf(page2)).length, 0);
        assert.equal(errors2.length, 0);
      } finally {
        await page2.close();
      }

      const { page: page3, state: state3, errors: errors3 } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'drama', season: 1, episode: 1 },
      }, viewport);
      try {
        state3.planDelay = 300;
        await page3.locator('#pasteInput').fill('可取消的文稿。');
        await page3.locator('#planStoryboard').click();
        await page3.locator('#cancelPlanStoryboard').waitFor();
        await page3.locator('#cancelPlanStoryboard').click();
        await page3.waitForTimeout(450);
        assert.equal(await page3.locator('#storyboardPreview').count(), 0, '取消后迟到响应不得落地');
        assert.equal(state3.planCalls, 1);
        assert.equal((await createdOf(page3)).length, 0);
        assert.equal(errors3.length, 0);
      } finally {
        await page3.close();
      }
    });

    await t.test('MV 分段制作稿：不自动拆镜不造假角色，本地按段与 AI 分镜都保留原词原画', async () => {
      const viewport = { width: 390, height: 844 };
      const mvRaw = '## 第一段\n景：雨夜霓虹街角\n人：主唱 抬头望向招牌\n词：\n第一句歌词\n第二句歌词\n曲：慢板民谣';
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 1 },
      }, viewport);
      try {
        await page.locator('#pasteInput').fill(mvRaw);
        await page.locator('#mvSourceStats').waitFor();
        const sourceStats = await page.locator('#mvSourceStats').innerText();
        assert.match(sourceStats, /已识别 1 章 · 2 行歌词/);
        assert.ok(!sourceStats.includes('分段制作稿') && !sourceStats.includes('分镜结果'), '统计只保留单行真实章节与歌词行数');
        assert.equal(state.planCalls, 0);
        const bodyText = await page.locator('#pasteDialog').innerText();
        assert.ok(!bodyText.includes('已拆出') && !bodyText.includes('角色：'), '粘贴 MV 不得试拆镜或列出假角色');
        await page.locator('#localMvPlan').click();
        await page.locator('#storyboardPreview').waitFor();
        await dialogFits(page, viewport);
        const previewText = await page.locator('#storyboardPreview').innerText();
        assert.match(previewText, /第一句歌词/);
        assert.ok(!previewText.includes('景：') && !previewText.includes('曲：'));
        await page.locator('#pasteDialog footer #newStory').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.ok(created[0]!.project.shots.length >= 1);
        for (const shot of created[0]!.project.shots) {
          assert.ok(!shot.draft.caption.includes('景：') && !shot.draft.caption.includes('曲：') && !shot.draft.caption.includes('人：'));
        }
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }

      const { page: page2, state: state2, errors: errors2 } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 2 },
      }, viewport, {
        planRaw: {
          shots: [
            { chapter: '第一段', seconds: 2.5, direction: '雨夜霓虹街角，主唱抬头', speaker: '主唱', lyricIds: [1] },
            { chapter: '第二段', seconds: 4, direction: '镜头缓推招牌霓虹', speaker: '主唱', lyricIds: [2] },
          ],
        },
      });
      try {
        await page2.locator('#pasteInput').fill(mvRaw);
        await page2.locator('#planStoryboard').click();
        await page2.locator('#storyboardPreview').waitFor();
        assert.equal(state2.planCalls, 1);
        const params = state2.planParams[0] as { kind?: string; style?: string; trackFrames?: number };
        assert.equal(params.kind, 'mv');
        assert.equal(params.style, '暖光民谣舞台');
        assert.equal(params.trackFrames, undefined);
        assert.match(await page2.locator('#storyboardPreview').innerText(), /2 镜 · 2 章/);
        await dialogFits(page2, viewport);
        await page2.locator('#autoCreateMode').click();
        await page2.locator('#pasteDialog footer #newStory').click();
        await page2.locator('#authorizeAutoStart').waitFor();
        await authorizeReady(page2);
        await page2.locator('#authorizeAuto').check();
        await page2.locator('#authorizeAutoStart').click();
        const created = await createdOf(page2);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.project.shots.length, 2);
        assert.equal(created[0]!.project.shots[0]!.draft.caption, '第一句歌词');
        assert.equal(created[0]!.project.shots[1]!.draft.caption, '第二句歌词');
        assert.equal(created[0]!.project.shots[0]!.direction, '雨夜霓虹街角，主唱抬头');
        assert.equal(created[0]!.project.shots[0]!.frames, 75);
        assert.equal(created[0]!.project.shots[1]!.frames, 120);
        const lyrics = created[0]!.workflow?.autoMusic?.lyrics ?? '';
        assert.match(lyrics, /第一句歌词/);
        assert.ok(!lyrics.includes('景：') && !lyrics.includes('曲：') && !lyrics.includes('人：'));
        assert.ok(!(created[0]!.workflow?.scriptText ?? '').includes('景：'));
        assert.equal(errors2.length, 0);
      } finally {
        await page2.close();
      }
    });

    await t.test('非 MV 误贴分段制作稿：不试拆不造假角色，保留原类型与 AI 请求，本地按段可创建', async () => {
      const viewport = { width: 390, height: 844 };
      const mvRaw = '## 第一段\n景：雨夜霓虹街角\n人：主唱 抬头望向招牌\n词：\n第一句歌词\n第二句歌词\n曲：慢板民谣';
      for (const kind of ['drama', 'product'] as const) {
        const { page, state, errors } = await openDialog(browser, port, chunks, {
          initialSeries: { name: '沿海系列', kind, season: 1, episode: 1 },
        }, viewport);
        try {
          await page.locator('#pasteInput').fill(mvRaw);
          await page.waitForTimeout(80);
          assert.equal(state.planCalls, 0, kind + ' 粘贴制作稿不得自动发起 AI 分镜');
          const bodyText = await page.locator('#pasteDialog').innerText();
          assert.ok(!bodyText.includes('已拆出') && !bodyText.includes('预计') && !bodyText.includes('角色：'), kind + ' 不得试拆或展示假角色');
          assert.equal(await page.locator('select[aria-label="选择音乐模型"]').count(), 0, kind + ' 无歌曲配置');
          assert.equal(await page.locator('#mvAudioFile').count(), 0, kind + ' 无音轨入口');
          assert.equal(await page.locator('#localMvPlan').innerText(), '本地按段分镜');
          assert.equal(await page.locator('#pasteDialog footer #newStory').isDisabled(), true, kind + ' 未出分镜不得提交');

          state.planFail = true;
          await page.locator('#planStoryboard').click();
          await page.locator('#planStoryboardError').waitFor();
          assert.equal(state.planCalls, 1);
          assert.equal((state.planParams[0] as { kind?: string }).kind, kind, kind + ' AI 请求保留原类型');
          state.planFail = false;
          await page.locator('#retryPlanStoryboard').click();
          await page.locator('#storyboardPreview').waitFor();
          assert.equal(state.planCalls, 2);
          const retried = state.planParams[1] as { kind?: string; raw?: string };
          assert.equal(retried.kind, kind, kind + ' AI 重试仍用原请求类型');
          assert.equal(retried.raw, mvRaw);
          await page.locator('#backToSource').click();
          await page.locator('#planStoryboard').waitFor();

          const longRaw = '## 第一段\n景：' + '雨'.repeat(1001) + '\n词：\n第一句歌词\n曲：慢板民谣';
          await page.locator('#pasteInput').fill(longRaw);
          await page.locator('#localMvPlan').click();
          await page.locator('#planStoryboardError').waitFor();
          assert.equal(state.planCalls, 2, kind + ' 本地按段不调用模型');
          await page.locator('#retryPlanStoryboard').click();
          await page.waitForTimeout(80);
          assert.equal(state.planCalls, 2, kind + ' 本地重试只走本地');
          assert.equal(await page.locator('#planStoryboardError').isVisible(), true);

          await page.locator('#pasteInput').fill(mvRaw);
          await page.locator('#localMvPlan').click();
          await page.locator('#storyboardPreview').waitFor();
          assert.equal(state.planCalls, 2);
          const previewText = await page.locator('#storyboardPreview').innerText();
          assert.match(previewText, /第一句歌词/);
          assert.ok(!previewText.includes('景：') && !previewText.includes('曲：'));
          await dialogFits(page, viewport);
          await page.locator('#pasteDialog footer #newStory').click();
          const created = await createdOf(page);
          assert.equal(created.length, 1);
          assert.equal(created[0]!.automatic, false);
          assert.equal(created[0]!.project.series?.kind, kind, kind + ' 保留原视频类型');
          assert.ok(created[0]!.project.shots.length >= 1 && created[0]!.project.shots.length < 10);
          for (const shot of created[0]!.project.shots) {
            assert.ok(!shot.draft.caption.includes('景：') && !shot.draft.caption.includes('曲：') && !shot.draft.caption.includes('人：'));
            assert.ok(!/主唱/.test(shot.speaker ?? ''), kind + ' 不得造出主唱角色');
          }
          assert.equal(errors.length, 0);
        } finally {
          await page.close();
        }
      }
    });

    await t.test('创意起稿超 2000 字原稿不截断，采用区间外镜数草稿', async () => {
      const viewport = { width: 1280, height: 720 };
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'drama', season: 1, episode: 4 },
      }, viewport);
      try {
        const longBrief = '雨夜重逢的旧旅店。'.repeat(300);
        assert.ok(longBrief.length > 2000);
        await page.getByRole('button', { name: '用创意起稿' }).click();
        assert.equal(await page.locator('#scriptBrief').getAttribute('maxlength'), null);
        await page.locator('#scriptBrief').fill(longBrief);
        assert.equal((await page.locator('#scriptBrief').inputValue()).length, longBrief.length);
        await page.getByRole('button', { name: '创意起稿说明' }).click();
        await page.locator('#scriptBriefHint').waitFor();
        assert.match(await page.locator('#scriptBriefHint').innerText(), /2,000 字以内/);
        await page.keyboard.press('Escape');
        await page.locator('#pasteDialog footer #generateScript').click();
        await page.locator('#authorizeScript').check();
        await page.locator('#authorizeScriptStart').click();
        await page.locator('#creativeDraftCaption0').waitFor();
        assert.equal(state.scriptParams.length, 1);
        assert.equal((state.scriptParams[0] as { brief?: string }).brief, longBrief, '长稿不截断发送');
        assert.equal(await page.locator('#creativeDraftCaption1').count(), 1, '2 镜草稿可编辑');
        await page.locator('#adoptScript').click();
        await page.locator('#pasteDialog footer #newStory').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.project.shots.length, 2, '少于 4 镜也可采用');
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('MV 超 2000 字原稿不截断，少于 4 镜结果可创建，切自动成片保留结果', async () => {
      const viewport = { width: 390, height: 844 };
      const longRaw = '## 第一段\n景：' + '雨夜霓虹街角'.repeat(400) + '\n词：\n唯一歌词\n曲：慢板民谣';
      assert.ok(longRaw.length > 2000);
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 7 },
      }, viewport, {
        planRaw: {
          shots: [
            { chapter: '第一段', seconds: 3, direction: '镜头缓缓推近', lyricIds: [1] },
            { chapter: '间奏', seconds: 2, direction: '灯光渐暗', lyricIds: [], caption: '间奏' },
          ],
        },
      });
      try {
        assert.equal(await page.locator('#pasteInput').getAttribute('maxlength'), null);
        await page.locator('#pasteInput').fill(longRaw);
        assert.equal((await page.locator('#pasteInput').inputValue()).length, longRaw.length);
        await page.getByRole('button', { name: '歌词与制作稿说明' }).click();
        await page.locator('#mvInputHint').waitFor();
        assert.match(await page.locator('#mvInputHint').innerText(), /2,000 字为建议，不是上限/);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#pasteDialog footer #newStory').isDisabled(), true, 'MV 未出结果防误提交');
        await page.locator('#planStoryboard').click();
        await page.locator('#storyboardPreview').waitFor();
        assert.equal(state.planCalls, 1);
        const params = state.planParams[0] as { raw?: string; usageContext?: { projectId?: string } };
        assert.equal(params.raw, longRaw, 'MV 原稿不截断发送');
        const previewText = await page.locator('#storyboardPreview').innerText();
        assert.match(previewText, /已生成分镜 · 2 镜/);
        assert.match(previewText, /预计 [\d.]+ 秒/);
        assert.ok(!previewText.includes('帧') && !previewText.includes('计划'), '只展示最终秒数');
        await dialogFits(page, viewport);
        await page.locator('#autoCreateMode').click();
        assert.equal(await page.locator('#storyboardPreview').isVisible(), true, '切换自动成片保留有效结果');
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#authorizeAutoStart').waitFor();
        await authorizeReady(page);
        await page.locator('#authorizeAuto').check();
        await page.locator('#authorizeAutoStart').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.project.shots.length, 2, '少于 4 镜的 AI 结果可采用');
        assert.equal(created[0]!.project.shots[0]!.draft.caption, '唯一歌词');
        const usageId = params.usageContext?.projectId;
        assert.ok(typeof usageId === 'string' && usageId.length > 0);
        assert.equal(created[0]!.project.id, usageId, '分镜结果沿用用量归属项目编号');
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('MV 精简界面：曲风音轨在分镜前，长歌词超限先提示阻断，切换模型或已有曲目解除', async () => {
      const viewport = { width: 390, height: 844 };
      const longLyrics = Array.from({ length: 10 }, () => '长'.repeat(351)).join('\n');
      assert.equal(Array.from(longLyrics).length, 3519);
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 8 },
      }, viewport);
      try {
        assert.equal((await page.locator('label[for="pasteInput"]').innerText()).trim(), '歌词或分段制作稿');
        await page.getByRole('button', { name: '歌词与制作稿说明' }).click();
        await page.locator('#mvInputHint').waitFor();
        assert.match(await page.locator('#mvInputHint').innerText(), /2,000 字为建议，不是上限/);
        await page.keyboard.press('Escape');
        assert.equal((await page.locator('#planStoryboard').innerText()).trim(), 'AI 分镜');
        assert.equal((await page.locator('#localMvPlan').innerText()).trim(), '本地按段分镜');
        assert.equal((await page.locator('#planStoryboardCost').innerText()).trim(), 'AI 分镜将调用 1 次编导模型，可能产生费用。');
        const orderOk = await page.evaluate(() => {
          const mood = document.querySelector('.cm-moodBar');
          const audio = document.querySelector('.cm-mvAudioRow');
          const plan = document.querySelector('#planStoryboard');
          if (!mood || !audio || !plan) return false;
          const following = Node.DOCUMENT_POSITION_FOLLOWING;
          return Boolean(mood.compareDocumentPosition(audio) & following)
            && Boolean(audio.compareDocumentPosition(plan) & following);
        });
        assert.equal(orderOk, true, '曲风与音轨在 AI 分镜操作之前');
        assert.ok(!(await page.locator('#mvDurationHint').innerText()).includes('生歌只使用清洁歌词'));

        await page.locator('#pasteInput').fill(longLyrics);
        const statsText = await page.locator('#mvSourceStats').innerText();
        assert.match(statsText, /行歌词/);
        assert.ok(!statsText.includes('分段制作稿') && !statsText.includes('分镜结果'));
        await page.locator('#autoCreateMode').click();
        await page.locator('#mvSongLyricLimitHint').waitFor();
        const warnText = await page.locator('#mvSongLyricLimitHint').innerText();
        assert.match(warnText, /3500 字/);
        assert.match(warnText, /当前 \d+ 字/);
        assert.match(warnText, /切换音乐模型/);
        assert.match(warnText, /已有曲目/);
        assert.match(warnText, /先建分镜/);
        assert.equal(state.planCalls, 0, '超限提示不得自动触发生成');

        await page.locator('#localMvPlan').click();
        await page.locator('#storyboardPreview').waitFor();
        assert.equal(await page.locator('#planStoryboard').count(), 0, '预览出现后不再显示操作按钮');
        assert.equal(await page.locator('#planStoryboardCost').count(), 0, '预览出现后不再显示费用说明');
        const previewBox = await page.locator('#storyboardPreview').boundingBox();
        assert.ok(previewBox && previewBox.y >= 0 && previewBox.y < viewport.height, '移动端预览就近可见');
        await dialogFits(page, viewport);

        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#pasteError').waitFor();
        assert.match(await page.locator('#pasteError').innerText(), /3500 字/);
        assert.equal(await page.locator('#authorizeAutoStart').count(), 0, '不得进入核对页误发半首歌');
        assert.equal((await createdOf(page)).length, 0);

        await page.locator('#backToSource').click();
        await page.locator('#planStoryboard').waitFor();
        await page.locator('#planStoryboardCost').waitFor();
        await page.locator('select[aria-label="选择音乐模型"]').selectOption('mcode');
        await page.locator('#mvSongLyricLimitHint').waitFor();
        assert.match(await page.locator('#mvSongLyricLimitHint').innerText(), /10 至 600 字/);
        await page.getByRole('button', { name: '已有曲目', exact: true }).click();
        await page.locator('#mvSongLyricLimitHint').waitFor({ state: 'detached' });
        await page.locator('#mvAudioFile').setInputFiles({
          name: '长曲复用.wav', mimeType: 'audio/wav', buffer: Buffer.from('RIFF'),
        });
        await page.locator('#mvTrackPicked').waitFor();
        assert.equal(await page.locator('#mvSongLyricLimitHint').count(), 0, '已有曲目不受生歌歌词上限限制');
        assert.match(await page.locator('#mvDurationHint').innerText(), /镜头时长按《长曲复用.wav》/);
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('设置关闭后刷新音乐配置与模型状态，保留稿内选择且使用最新 revision', async () => {
      const viewport = { width: 390, height: 844 };
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 3 },
      }, viewport);
      try {
        await page.getByRole('button', { name: '填入示例歌词' }).click();
        await page.locator('#localMvPlan').click();
        await page.locator('#storyboardPreview').waitFor();
        await page.locator('#autoCreateMode').click();
        const select = page.locator('select[aria-label="选择音乐模型"]');
        await select.waitFor();
        assert.equal(await select.inputValue(), 'ace-step');
        await select.selectOption('official');
        state.musicRevision = 2;
        const before = state.musicCalls;
        await page.evaluate(() => (window as unknown as { __bumpSettingsSeq: () => void }).__bumpSettingsSeq());
        await page.waitForFunction(() => true);
        const deadline = Date.now() + 2000;
        while (state.musicCalls <= before && Date.now() < deadline) await page.waitForTimeout(25);
        assert.ok(state.musicCalls > before, '设置关闭后刷新音乐配置');
        assert.equal(await select.inputValue(), 'official', '刷新不得覆盖用户选择');
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#authorizeAutoStart').waitFor();
        await authorizeReady(page);
        await page.locator('#authorizeAuto').check();
        await page.locator('#authorizeAutoStart').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        const workflow = created[0]!.workflow as { autoMusic?: { provider?: string; revision?: number } } | undefined;
        assert.equal(workflow?.autoMusic?.provider, 'official');
        assert.equal(workflow?.autoMusic?.revision, 2, '使用刷新后的音乐配置 revision');
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('统一 3D 布景：校验、四档精细度、目标秒数对齐、费用预告、ACE纯配乐与项目草稿带入', async () => {
      const viewport = { width: 390, height: 844 };
      const { page, errors } = await openDialog(browser, port, chunks, {}, viewport);
      try {
        await page.locator('#pasteInput').fill('台灯照亮桌面。\n柔和暖光护眼。\n磁吸底座一放即合。');
        await page.locator('#autoCreateMode').click();
        await page.locator('.cm-naming summary').click();
        await page.locator('#newSeries').fill('布景测试项目A');
        const section = page.locator('#stageUnifiedSection');
        assert.equal(await section.isVisible(), true, '一键成片入口可见统一 3D 布景展开区');
        await section.locator('summary').click();
        assert.equal(await page.locator('#stageUnifiedEnabled').isVisible(), true);
        assert.equal(await page.locator('#stageUnifiedEnabled').isChecked(), false);
        assert.equal(await page.locator('#autoBgmEnabled').isChecked(), false, '非 MV 纯配乐默认关');

        await page.locator('#stageUnifiedEnabled').check();
        for (const id of ['low', 'medium', 'high', 'ultra']) {
          assert.equal(await page.locator(`#stageSceneDetail-${id}`).isVisible(), true, `场景精细度 ${id} 可见`);
          assert.equal(await page.locator(`#stageModelDetail-${id}`).isVisible(), true, `模型精细度 ${id} 可见`);
        }
        assert.equal(await page.locator('#stageSceneDetail-high').isChecked(), true, '场景默认高');
        assert.equal(await page.locator('#stageModelDetail-high').isChecked(), true, '模型默认高');
        assert.equal(await page.locator('#stagePersonModeSingle').isChecked(), true, '新建统一布景默认单张定妆图本机拟合');
        assert.equal(await page.locator('#stagePersonModeAtlas').isChecked(), false);
        assert.equal(await page.locator('#autoBgmEnabled').isChecked(), false);

        // 未填/非法布景不能进入核对页，显示可恢复错误
        await page.locator('#pasteDialog footer #newStory').click();
        assert.match(await page.locator('#stageBriefError').innerText(), /至少需要 1 行「场景/);
        await page.locator('#stageBriefInput').fill('人物 甲：缺少场景');
        await page.locator('#pasteDialog footer #newStory').click();
        assert.match(await page.locator('#stageBriefError').innerText(), /必须有且仅有 1 个场景/);
        assert.equal(await page.locator('#authorizeAutoStart').count(), 0);

        await page.locator('#stageBriefInput').fill('场景 棚拍台：深色极简背景\n人物 模特：短发青年\n道具 台灯 0.3：金属台灯');
        await page.locator('#stageTargetFixed').check();
        await page.locator('#stageTargetSeconds').fill('8');
        await page.locator('#stageSceneDetail-ultra').check();
        await page.locator('#stageModelDetail-low').check();
        await page.locator('#autoBgmEnabled').check();
        assert.match(await page.locator('#stageBriefSummary').innerText(), /1 个场景 · 1 个人物 · 1 个道具/);
        // 同项目本地草稿：切到另一项目再切回，布景设定自动带回且可覆盖
        await page.locator('#newSeries').fill('布景测试项目B');
        await page.locator('#newSeries').fill('布景测试项目A');
        assert.equal(await page.locator('#stageBriefInput').inputValue(), '场景 棚拍台：深色极简背景\n人物 模特：短发青年\n道具 台灯 0.3：金属台灯');
        assert.equal(await page.locator('#stageSceneDetail-ultra').isChecked(), true);
        assert.equal(await page.locator('#stageModelDetail-low').isChecked(), true);
        assert.equal(await page.locator('#stageTargetSeconds').inputValue(), '8');
        await dialogFits(page, viewport);

        // 默认单张定妆图本机拟合：费用上限不含多视角贴图生图
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#authorizeAutoStart').waitFor();
        await authorizeReady(page);
        const singleText = await page.locator('.cm-confirmBody').innerText();
        assert.match(singleText, /3 镜 · 13 次调用/);
        assert.match(singleText, /生歌 1 · 图 3 · 建模 3 · 动画 3 · 配音 3/);
        assert.match(singleText, /单张定妆图本机拟合/);
        assert.match(singleText, /多视角生图 0 次/);
        await page.getByRole('button', { name: '返回修改' }).click();
        await page.locator('#stageUnifiedSection summary').click();
        // 显式改选 126 格：不得偷偷切回单图，草稿保留选择，费用上限补回多视角 1 次生图
        await page.locator('#stagePersonModeAtlas').check();
        await page.locator('.cm-naming summary').click();
        await page.locator('#newSeries').fill('布景测试项目B');
        await page.locator('#newSeries').fill('布景测试项目A');
        assert.equal(await page.locator('#stagePersonModeAtlas').isChecked(), true);
        assert.equal(await page.locator('#stagePersonModeSingle').isChecked(), false);
        await page.locator('#pasteDialog footer #newStory').click();
        await page.locator('#authorizeAutoStart').waitFor();
        await authorizeReady(page);
        const confirmText = await page.locator('.cm-confirmBody').innerText();
        assert.match(confirmText, /3 镜 · 14 次调用/);
        assert.match(confirmText, /生歌 1 · 图 4 · 建模 3 · 动画 3 · 配音 3/);
        assert.match(confirmText, /126 格多视角贴图/);
        assert.match(confirmText, /计入上方调用上限/);
        assert.match(confirmText, /统一 3D 布景/);
        assert.match(confirmText, /布景资产 3 个/);
        assert.match(confirmText, /H3 视频精修 0 次/);
        assert.match(confirmText, /场景 超高/);
        assert.match(confirmText, /人物与道具模型 低/);
        assert.match(confirmText, /8 秒（已按镜头权重对齐为 240 帧）/);
        await dialogFits(page, viewport);
        await page.locator('#authorizeAuto').check();
        await page.locator('#authorizeAutoStart').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        const workflow = created[0]!.workflow as unknown as Record<string, unknown>;
        assert.equal(workflow.stageBrief, '场景 棚拍台：深色极简背景\n人物 模特：短发青年\n道具 台灯 0.3：金属台灯');
        assert.equal(workflow.sceneDetail, 'ultra');
        assert.equal(workflow.modelDetail, 'low');
        assert.equal(workflow.singlePortrait, false, '显式选 126 格时 workflow 保留 false');
        assert.equal(workflow.targetSeconds, 8);
        assert.equal(workflow.sceneEngine, 'code');
        assert.equal(workflow.characterEngine, 'character-rig');
        assert.equal(workflow.skipVoiceover, undefined, '非 MV 不跳过台词配音');
        assert.equal((workflow.autoMusic as { provider?: string; lyrics?: string } | undefined)?.provider, 'ace-step');
        assert.equal((workflow.autoMusic as { lyrics?: string } | undefined)?.lyrics, '');
        const shots = created[0]!.project.shots as unknown as Array<{ form: string; frames: number; cinema?: { renderQuality?: string } }>;
        assert.equal(shots.length, 3);
        assert.ok(shots.every((s) => s.form === 'animation'), '全部镜头强制原生 3D 动画');
        assert.ok(shots.every((s) => s.cinema?.renderQuality === 'studio'), '全部镜头 studio 逐帧');
        assert.equal(shots.reduce((sum, s) => sum + s.frames, 0), 240, '目标 8 秒精确对齐 240 帧');

      } finally {
        await page.close();
      }
      assert.equal(errors.length, 0);

      // 剧集/短片：一键成片 + 统一布景 强制把原默认图片镜头改为原生 3D 逐帧
      const { page: page2, errors: errors2 } = await openDialog(browser, port, chunks, {}, { width: 1280, height: 720 });
      try {
        await page2.getByRole('tab', { name: /剧集/ }).click();
        await page2.locator('#pasteInput').fill('场景1：雨夜街角\n林深：这间旅店还开着吗？\n周姐：灯一直亮着。');
        await page2.locator('#autoCreateMode').click();
        await page2.locator('#stageUnifiedSection summary').click();
        await page2.locator('#stageUnifiedEnabled').check();
        await page2.locator('#stageBriefInput').fill('场景 旅店门口：雨夜暖黄木门\n人物 林深：黑色风衣青年\n人物 周姐：围裙老板娘');
        await page2.locator('#pasteDialog footer #newStory').click();
        await page2.locator('#authorizeAutoStart').waitFor();
        await authorizeReady(page2);
        await page2.locator('#authorizeAuto').check();
        await page2.locator('#authorizeAutoStart').click();
        const created2 = await createdOf(page2);
        assert.equal(created2.length, 1);
        const shots2 = created2[0]!.project.shots as unknown as Array<{ form: string; cinema?: { renderQuality?: string } }>;
        assert.ok(shots2.length >= 2);
        assert.ok(shots2.every((s) => s.form === 'animation' && s.cinema?.renderQuality === 'studio'));
        const wf2 = created2[0]!.workflow as unknown as Record<string, unknown>;
        assert.equal(wf2.stageBrief, '场景 旅店门口：雨夜暖黄木门\n人物 林深：黑色风衣青年\n人物 周姐：围裙老板娘');
        assert.equal(wf2.sceneDetail, 'high');
        assert.equal(wf2.modelDetail, 'high');
        assert.equal(wf2.autoMusic, undefined, '未开启纯配乐时不附带 autoMusic');
        assert.equal(wf2.targetSeconds, undefined, '自动时长不传 targetSeconds');
      } finally {
        await page2.close();
      }
      assert.equal(errors2.length, 0);
    });

    await t.test('统一 3D 布景收口：高级摘要不误导、四档同排、AI 分镜后就地授权两次主行动', async () => {
      const viewport = { width: 1280, height: 720 };
      const { page, state, errors } = await openDialog(browser, port, chunks, {}, viewport, {
        planRaw: { shots: [{ chapter: '第一段', seconds: 26.7, direction: '镜头缓缓推近', caption: '台灯照亮桌面。' }] },
      });
      try {
        await page.locator('#pasteInput').fill('台灯照亮桌面。\n柔和暖光护眼。');
        await page.locator('#autoCreateMode').click();
        await page.locator('#stageUnifiedSection summary').click();
        await page.locator('#stageUnifiedEnabled').check();
        await page.locator('#stageBriefInput').fill('场景 棚拍台：深色极简背景\n人物 模特：短发青年\n道具 台灯 0.3：金属台灯');
        await page.locator('#stageTargetFixed').check();
        await page.locator('#stageTargetSeconds').fill('60');
        for (const id of ['low', 'medium', 'high', 'ultra']) {
          assert.equal(await page.locator(`#stageSceneDetail-${id}`).isVisible(), true);
          assert.equal(await page.locator(`#stageModelDetail-${id}`).isVisible(), true);
        }
        const sceneLabelTops = await page
          .locator('#stageSceneDetail-low, #stageSceneDetail-medium, #stageSceneDetail-high, #stageSceneDetail-ultra')
          .evaluateAll((els) => els.map((el) => Math.round(el.closest('label')!.getBoundingClientRect().top)));
        assert.equal(new Set(sceneLabelTops).size, 1, '场景四档同一行');
        const modelLabelTops = await page
          .locator('#stageModelDetail-low, #stageModelDetail-medium, #stageModelDetail-high, #stageModelDetail-ultra')
          .evaluateAll((els) => els.map((el) => Math.round(el.closest('label')!.getBoundingClientRect().top)));
        assert.equal(new Set(modelLabelTops).size, 1, '模型四档同一行');

        const adv = page.locator('#advancedSettings');
        assert.match(await adv.locator('> summary').innerText(), /3D 动画 · 统一 3D 逐帧/);
        assert.ok(!(await adv.locator('> summary').innerText()).includes('实拍'), '统一布景摘要不得误写实拍');
        await adv.locator('> summary').click();
        assert.equal(await adv.locator('select option[value="photoreal"]').count(), 0, '统一布景不提供实拍精修选项');
        assert.ok(!(await adv.innerText()).includes('实拍质感精修'));
        assert.equal(await page.locator('#productSceneEngine').count(), 0, '统一布景不显示会被覆盖的建模方式');

        assert.equal(state.planCalls, 0, '不得自动发起分镜');
        await page.locator('#planStoryboard').click();
        await page.locator('#storyboardPreview').waitFor();
        assert.equal(state.planCalls, 1, '仅显式点击 AI 分镜发起 1 次');
        // 指定合法总时长 60 秒：预览与最终镜头使用同一 fitShotFrames 对齐，不显示原始 26.7 秒误导
        assert.match(await page.locator('.splannerTiming').innerText(), /按目标总时长对齐 60\.0 秒/);
        assert.match(await page.locator('.splannerShotMeta').first().innerText(), /60\.0 秒/);
        assert.ok(!(await page.locator('#storyboardPreview').innerText()).includes('26.7'));
        // 修改目标秒数只重算预览对齐，不作废也不重发 AI 分镜
        await page.locator('#stageTargetSeconds').fill('40');
        await page.waitForFunction(() => document.querySelector('.splannerTiming')?.textContent?.includes('40.0'));
        assert.equal(state.planCalls, 1, '改秒数不得触发二次 AI 分镜扣费');
        assert.match(await page.locator('.splannerShotMeta').first().innerText(), /40\.0 秒/);
        await page.locator('#stageTargetSeconds').fill('60');
        await page.waitForFunction(() => document.querySelector('.splannerTiming')?.textContent?.includes('60.0'));
        await page.locator('#stageInlineConfirm').waitFor();
        assert.equal(await page.locator('#pasteDialog footer #newStory').count(), 0, '无需再点核对自动成片计划');
        await authorizeReady(page);
        assert.equal(await page.locator('#authorizeAuto').isChecked(), false, '必须手动授权');
        assert.equal(await page.locator('#authorizeAutoStart').isDisabled(), true, '未授权不可开拍');
        const inlineText = await page.locator('#stageInlineConfirm').innerText();
        assert.match(inlineText, /上限/);
        assert.match(inlineText, /调用上限 8 次/);
        assert.match(inlineText, /图 3/);
        assert.match(inlineText, /单张定妆图本机拟合/);
        assert.match(inlineText, /多视角生图 0 次/);
        assert.match(inlineText, /复用/);
        assert.equal(await page.locator('#stageInlineConfirm details.cm-inlineScope').isVisible(), true, '费用与调用范围可收合');
        await page.locator('#authorizeAuto').check();
        // 切到 126 格多视角：重新计入每人物 1 次多视角生图，并撤销之前授权
        await page.locator('#stagePersonModeAtlas').check();
        await page.waitForFunction(() => {
          const input = document.querySelector('#authorizeAuto') as HTMLInputElement | null;
          return Boolean(input && !input.checked);
        });
        assert.match(await page.locator('#stageInlineConfirm').innerText(), /调用上限 9 次/);
        assert.match(await page.locator('#stageInlineConfirm').innerText(), /图 4/);
        assert.match(await page.locator('#stageInlineConfirm').innerText(), /另调用 1 张 126 格多视角贴图/);
        assert.match(await page.locator('#stageConfirmSummary').textContent() ?? '', /126 格多视角贴图：1 张/);
        assert.equal(await page.locator('#authorizeAutoStart').isDisabled(), true, '切换人物拟合方式后须重新授权');
        await page.locator('#stagePersonModeSingle').check();
        await page.waitForFunction(() => {
          const input = document.querySelector('#authorizeAuto') as HTMLInputElement | null;
          return Boolean(input && !input.checked);
        });
        assert.match(await page.locator('#stageInlineConfirm').innerText(), /调用上限 8 次/);
        assert.match(await page.locator('#stageInlineConfirm').innerText(), /图 3/);
        await page.locator('#stageInlineConfirm details.cm-inlineScope > summary').click();
        assert.match(await page.locator('#stageInlineConfirm details.cm-inlineScope').innerText(), /全部 1 镜：原生 3D 动画逐帧拍摄/);
        await dialogFits(page, viewport);
        await page.setViewportSize({ width: 390, height: 844 });
        await dialogFits(page, { width: 390, height: 844 });
        await page.setViewportSize({ width: 1440, height: 850 });
        await dialogFits(page, { width: 1440, height: 850 });
        assert.equal((await createdOf(page)).length, 0, '授权前不得创建或调用');

        await page.locator('#authorizeAuto').check();
        assert.equal(await page.locator('#authorizeAutoStart').isEnabled(), true);
        // 修改配乐引起费用变化后必须重置授权
        await page.locator('#autoBgmEnabled').check();
        await page.waitForFunction(() => {
          const input = document.querySelector('#authorizeAuto') as HTMLInputElement | null;
          return Boolean(input && !input.checked);
        });
        assert.equal(await page.locator('#authorizeAuto').isChecked(), false, '修改配乐后重置授权');
        assert.equal(await page.locator('#authorizeAutoStart').isDisabled(), true, '重置授权后不可直接开拍');
        await page.locator('#autoBgmEnabled').uncheck();
        await authorizeReady(page);
        assert.equal(await page.locator('#authorizeAuto').isChecked(), false);
        await page.locator('#authorizeAuto').check();
        assert.equal(await page.locator('#authorizeAutoStart').isEnabled(), true);
        await page.locator('#authorizeAutoStart').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.automatic, true);
        const workflow = created[0]!.workflow as unknown as Record<string, unknown>;
        assert.equal(workflow.stageBrief, '场景 棚拍台：深色极简背景\n人物 模特：短发青年\n道具 台灯 0.3：金属台灯');
        assert.equal(workflow.sceneDetail, 'high');
        assert.equal(workflow.modelDetail, 'high');
        assert.equal(workflow.singlePortrait, true, '新建视频默认单张定妆图本机拟合显式传入');
        assert.equal(workflow.targetSeconds, 60);
        const shots = created[0]!.project.shots as unknown as Array<{ form: string; frames: number; cinema?: { renderQuality?: string } }>;
        assert.ok(shots.length >= 1);
        assert.ok(shots.every((s) => s.form === 'animation' && s.cinema?.renderQuality === 'studio'));
        assert.equal(shots.reduce((sum, s) => sum + s.frames, 0), 1800, '最终镜头总帧数与预览 60.0 秒一致');
        if (shots.length === 1) assert.equal(shots[0]!.frames, 1800, '单镜预览 60.0 秒与最终帧数一致');
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('快捷 3D：一份制作稿两主行动，标记带入标题/时长/超高/布景，授权前零调用，默认自动导出', async () => {
      const viewport = { width: 390, height: 844 };
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'product', season: 1, episode: 1 },
      }, viewport);
      try {
        await page.locator('#quick3dAuto').click();
        assert.equal(await page.locator('#quick3dAuto').getAttribute('aria-pressed'), 'true');
        assert.equal(await page.locator('#quick3dPanel').isVisible(), true);
        assert.equal(await page.locator('#autoBgmEnabled').isChecked(), true, '快捷 3D 非 MV 默认纯音乐配乐');
        assert.equal(await page.locator('#quick3dExit').isVisible(), true, '快捷模式可显式退出');
        assert.equal(await page.locator('#autoCreateMode').count(), 0, '快捷模式不重复显示创建方式');
        assert.equal(await page.locator('.cm-modeStrip').count(), 0, '快捷模式不重复显示流程长条');
        assert.equal(await page.locator('.cm-dramaInfo').count(), 0, '未分镜不显示虚假预估与假角色');
        await page.locator('#quick3dExit').click();
        assert.equal(await page.locator('#quick3dAuto').getAttribute('aria-pressed'), 'false');
        assert.equal(await page.locator('#quick3dPanel').count(), 0);
        assert.equal(await page.locator('#autoCreateMode').isVisible(), true, '退出快捷后回到常规模式选择');
        await page.locator('#quick3dAuto').click();
        assert.equal(await page.locator('#quick3dPanel').isVisible(), true);
        assert.equal(await page.locator('#quick3dExample').isVisible(), false, '制作稿范例默认折叠');
        await page.locator('#quick3dExampleFold > summary').click();
        assert.match(await page.locator('#quick3dExample').innerText(), /【布景】[\s\S]*【正文】/, '折叠后可查看输入格式示例');
        assert.equal(await page.locator('#quick3dExample').isVisible(), true);
        await page.locator('#quick3dExampleFold > summary').click();
        assert.equal(await page.locator('#quickDetailThresholds').isVisible(), false, '精细度依据默认收在 ⓘ 内');
        await page.getByRole('button', { name: '精细度四档依据' }).click();
        await page.locator('#quickDetailThresholds').waitFor();
        assert.match(await page.locator('#quickDetailThresholds').innerText(), /不保证达标/);
        assert.match(await page.locator('#quickDetailThresholds').innerText(), /ADR-006/);
        assert.equal(await page.locator('#quickDetailThresholds').isVisible(), true, '点击 ⓘ 后可见当前档关键门槛');
        assert.match(await page.locator('.cm-detailThresholdsAll').first().innerText(), /D\/600\/2000\/5000\/10000/, '四档门槛来自 MASTER_PROFILES');
        assert.equal(await page.locator('.cm-detailThresholdsAll').first().isVisible(), true, '四档门槛一并展开查看');
        await page.keyboard.press('Escape');

        const doc = [
          '【标题】台灯六十秒',
          '【时长】60秒',
          '【精细度】超高',
          '【布景】',
          '场景 棚拍台：深色极简背景与冷色轮廓光',
          '人物 模特：短发青年',
          '道具 台灯 0.3：金属台灯',
          '【正文】',
          '台灯照亮桌面。',
          '柔和暖光护眼。',
        ].join('\n');
        await page.locator('#pasteInput').fill(doc);
        await page.waitForFunction(() => {
          const stage = document.querySelector('#stageBriefInput') as HTMLTextAreaElement | null;
          const detail = document.querySelector('#quickDetail-ultra') as HTMLInputElement | null;
          return Boolean(stage && stage.value.includes('场景 棚拍台') && detail?.checked);
        });
        assert.equal((await page.locator('#stageBriefInput').inputValue()), '场景 棚拍台：深色极简背景与冷色轮廓光\n人物 模特：短发青年\n道具 台灯 0.3：金属台灯');
        assert.equal(await page.locator('#stageTargetFixed').isChecked(), true);
        assert.equal(await page.locator('#stageTargetSeconds').inputValue(), '60');
        assert.match(await page.locator('#quick3dParsed').innerText(), /标题「台灯六十秒」/);
        assert.match(await page.locator('#quick3dParsed').innerText(), /时长 60 秒/);
        assert.match(await page.locator('#quick3dParsed').innerText(), /精细度 超高/);
        await page.getByRole('button', { name: '精细度四档依据' }).click();
        await page.locator('#quickDetailThresholds').waitFor();
        assert.match(await page.locator('#quickDetailThresholds').innerText(), /D\/10000/, '点击 ⓘ 显示 ADR-006 实际门槛');
        assert.match(await page.locator('#quickDetailThresholds').innerText(), /转角 ≤ 20°/);
        assert.match(await page.locator('#quickDetailThresholds').innerText(), /≥ 10 mm/);
        await page.keyboard.press('Escape');
        assert.match(await page.locator('#stageBriefSummary').innerText(), /1 个场景 · 1 个人物 · 1 个道具/);
        const quickBody = await page.locator('#pasteDialog').innerText();
        assert.ok(!quickBody.includes('已拆出') && !quickBody.includes('角色：') && !quickBody.includes('预计'), '快捷模式未分镜不显示预估与假角色');
        assert.ok(!/Sculta|Godot/.test(quickBody), '快捷页面不出现错误的 Sculta/Godot 文案');
        assert.equal(await page.locator('#pasteDialog footer #planStoryboard').count(), 1, 'AI 分镜主按钮固定在底栏');
        assert.equal(await page.locator('#pasteDialog footer #planStoryboardCost').isVisible(), true, '费用提示在底栏同屏可见');
        assert.equal(await page.locator('#planStoryboard').count(), 1, '#planStoryboard 单一节点');
        assert.equal(await page.locator('#quick3dNeedPlan').count(), 0, '不再显示灰色禁用占位按钮');
        const quickScreens = await page.evaluate(() => {
          const body = document.querySelector('#pasteDialog .cm-scrollBody') as HTMLElement | null;
          return body ? body.scrollHeight / window.innerHeight : 0;
        });
        assert.ok(quickScreens <= 3, '快捷设置滚动内容不超过 3 屏: ' + quickScreens.toFixed(2));
        await page.waitForTimeout(80);
        assert.equal(state.planCalls, 0, '粘贴制作稿不得自动发起 AI 分镜');
        assert.equal(await page.locator('#localMvPlan').count(), 0, '产品不显示本地按段分镜');
        await dialogFits(page, viewport);

        await page.locator('#planStoryboard').click();
        await page.locator('#storyboardPreview').waitFor();
        assert.equal(state.planCalls, 1);
        const params = state.planParams[0] as { kind?: string; raw?: string };
        assert.equal(params.kind, 'product');
        assert.equal(params.raw, '台灯照亮桌面。\n柔和暖光护眼。', 'AI 分镜只读取【正文】');
        await page.locator('#stageInlineConfirm').waitFor();
        await authorizeReady(page);
        assert.equal(await page.locator('#pasteDialog footer #newStory').count(), 0, '就地授权，不再需要核对按钮');
        assert.equal(await page.locator('#quick3dNeedPlan').count(), 0);
        assert.equal(await page.locator('#pasteDialog footer #stageInlineConfirm').count(), 1, '授权确认固定在底栏');
        assert.equal(await page.locator('#pasteDialog footer #authorizeAuto').count(), 1, '授权勾选在底栏');
        assert.equal(await page.locator('#pasteDialog footer #authorizeAutoStart').count(), 1, '授权开始按钮在底栏');
        assert.equal(await page.locator('#authorizeAuto').count(), 1, '#authorizeAuto 单一节点');
        assert.equal(await page.locator('#authorizeAutoStart').count(), 1, '#authorizeAutoStart 单一节点');
        const inlineHeadText = await page.locator('#stageInlineConfirm').innerText();
        assert.match(inlineHeadText, /调用上限/);
        assert.match(inlineHeadText, /费用与调用范围（上限/);
        assert.equal(await page.locator('#autoExportMp4').isChecked(), true, '快捷 3D 默认勾选完成后导出有声 MP4');
        await page.locator('#stageInlineConfirm details.cm-inlineScope > summary').click();
        const confirmText = await page.locator('#stageInlineConfirm').innerText();
        assert.match(confirmText, /目标总时长：60 秒/);
        assert.match(confirmText, /场景 超高/);
        assert.match(confirmText, /人物与道具模型 超高/);
        assert.match(confirmText, /场景 1 个（「棚拍台」）/);
        await dialogFits(page, viewport);
        await page.setViewportSize({ width: 1280, height: 720 });
        await dialogFits(page, { width: 1280, height: 720 });
        await page.setViewportSize(viewport);
        await dialogFits(page, viewport);

        assert.equal(await page.locator('#authorizeAuto').isChecked(), false, '必须明确勾选授权');
        await page.locator('#authorizeAuto').check();
        assert.equal(await page.locator('#authorizeAutoStart').isEnabled(), true);
        await page.locator('#autoExportMp4').uncheck();
        await page.waitForFunction(() => {
          const input = document.querySelector('#authorizeAuto') as HTMLInputElement | null;
          return Boolean(input && !input.checked);
        });
        assert.equal(await page.locator('#authorizeAutoStart').isDisabled(), true, '更改导出选项后须重新授权');
        await page.locator('#autoExportMp4').check();
        await page.locator('#authorizeAuto').check();
        assert.equal((await createdOf(page)).length, 0, '授权前不创建/不调用');
        await page.locator('#authorizeAutoStart').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.automatic, true);
        assert.equal(created[0]!.project.name, '台灯六十秒', '【标题】带入视频标题');
        const workflow = created[0]!.workflow as unknown as Record<string, unknown>;
        assert.equal(workflow.stageBrief, '场景 棚拍台：深色极简背景与冷色轮廓光\n人物 模特：短发青年\n道具 台灯 0.3：金属台灯');
        assert.equal(workflow.sceneDetail, 'ultra');
        assert.equal(workflow.modelDetail, 'ultra');
        assert.equal(workflow.targetSeconds, 60);
        assert.equal(workflow.autoExport, true);
        assert.equal(workflow.sceneEngine, 'code');
        assert.equal(workflow.characterEngine, 'character-rig');
        assert.equal((workflow.autoMusic as { provider?: string; lyrics?: string } | undefined)?.provider, 'ace-step');
        assert.equal((workflow.autoMusic as { lyrics?: string } | undefined)?.lyrics, '');
        const shots = created[0]!.project.shots as unknown as Array<{ form: string; frames: number; cinema?: { renderQuality?: string } }>;
        assert.equal(shots.length, 1);
        assert.ok(shots.every((s) => s.form === 'animation' && s.cinema?.renderQuality === 'studio'));
        assert.equal(shots.reduce((sum, s) => sum + s.frames, 0), 1800, '60 秒精确对齐 1800 帧');
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });

    await t.test('快捷 3D MV：只填正文再单填布景，按歌词生歌沿用音乐设置，自动时长不传 targetSeconds', async () => {
      const viewport = { width: 390, height: 844 };
      const { page, state, errors } = await openDialog(browser, port, chunks, {
        initialSeries: { name: '沿海系列', kind: 'mv', season: 1, episode: 1 },
      }, viewport, {
        planRaw: {
          shots: [
            { chapter: '第一段', seconds: 3, direction: '雨夜街角，主唱开口', speaker: '主唱', lyricIds: [1] },
            { chapter: '第二段', seconds: 4, direction: '暖黄招牌下继续演唱', speaker: '主唱', lyricIds: [2] },
          ],
        },
      });
      try {
        await page.locator('#quick3dAuto').click();
        assert.equal(await page.locator('select[aria-label="选择音乐模型"]').isVisible(), true);
        assert.equal(await page.locator('select[aria-label="选择音乐模型"]').inputValue(), 'ace-step', '沿用已有音乐设置默认 provider');
        assert.equal(await page.locator('#autoBgmEnabled').count(), 0, 'MV 快捷不显示额外纯配乐开关');
        await page.locator('#pasteInput').fill('【精细度】神话\n第一句歌词\n第二句歌词');
        await page.locator('#quick3dParseError').waitFor();
        assert.match(await page.locator('#quick3dParseError').innerText(), /【精细度】/);
        await page.locator('#pasteInput').fill('第一句歌词\n第二句歌词');
        await page.locator('#stageBriefInput').fill('场景 雨夜街角：暖黄招牌与湿润地面\n人物 主唱：白色衬衫，肩背木吉他\n道具 吉他 1.1：原木民谣吉他');
        await page.locator('#stageBriefSummary').waitFor();
        assert.equal(await page.locator('#stageTargetAuto').isChecked(), true);
        assert.equal(await page.locator('#quickDetailThresholds').isVisible(), false, '精细度依据默认收在 ⓘ 内');
        await page.getByRole('button', { name: '精细度四档依据' }).click();
        await page.locator('#quickDetailThresholds').waitFor();
        assert.equal(await page.locator('#quickDetailThresholds').isVisible(), true);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#quick3dMvCaptionNote').isVisible(), false, '字幕模式说明默认收在 ⓘ 内');
        await page.getByRole('button', { name: '歌词字幕模式说明' }).click();
        await page.locator('#quick3dMvCaptionNote').waitFor();
        assert.match(await page.locator('#quick3dMvCaptionNote').innerText(), /默认隐藏/);
        assert.match(await page.locator('#quick3dMvCaptionNote').innerText(), /编辑台.*复原/);
        await page.keyboard.press('Escape');
        assert.ok(!/Sculta|Godot/.test(await page.locator('#pasteDialog').innerText()), 'MV 快捷页面不出现错误引擎文案');
        assert.equal(await page.locator('#pasteDialog footer #planStoryboard').count(), 1, 'MV 快捷 AI 分镜在底栏');
        assert.equal(await page.locator('#quick3dNeedPlan').count(), 0);
        await page.waitForTimeout(80);
        assert.equal(state.planCalls, 0, '粘贴正文不得自动发起 AI 分镜');
        await dialogFits(page, viewport);
        await page.locator('#planStoryboard').click();
        await page.locator('#storyboardPreview').waitFor();
        assert.equal(state.planCalls, 1);
        const params = state.planParams[0] as { kind?: string; raw?: string };
        assert.equal(params.kind, 'mv');
        assert.equal(params.raw, '第一句歌词\n第二句歌词');
        await page.locator('#stageInlineConfirm').waitFor();
        await authorizeReady(page);
        await page.getByRole('button', { name: '自动导出字幕模式说明' }).click();
        const captionPanel = page.locator('.infoHintPanel:is(:popover-open)');
        await captionPanel.waitFor();
        assert.match(await captionPanel.innerText(), /默认隐藏/);
        assert.match(await captionPanel.innerText(), /编辑台复原/);
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#pasteDialog footer #authorizeAutoStart').count(), 1);
        assert.equal(await page.locator('#autoExportMp4').isChecked(), true);
        await page.locator('#authorizeAuto').check();
        await page.locator('#authorizeAutoStart').click();
        const created = await createdOf(page);
        assert.equal(created.length, 1);
        assert.equal(created[0]!.automatic, true);
        const workflow = created[0]!.workflow as unknown as Record<string, unknown>;
        assert.equal(workflow.modeId, 'mv-3d-auto');
        assert.equal(workflow.stageBrief, '场景 雨夜街角：暖黄招牌与湿润地面\n人物 主唱：白色衬衫，肩背木吉他\n道具 吉他 1.1：原木民谣吉他');
        assert.equal(workflow.sceneDetail, 'high');
        assert.equal(workflow.modelDetail, 'high');
        assert.equal(workflow.targetSeconds, undefined, '未指定时长保持自动');
        assert.equal(workflow.autoExport, true);
        assert.equal(workflow.skipVoiceover, true);
        assert.equal((workflow.autoMusic as { provider?: string; revision?: number } | undefined)?.provider, 'ace-step');
        assert.equal((workflow.autoMusic as { provider?: string; revision?: number } | undefined)?.revision, 1, '沿用已有音乐设置 revision');
        const lyrics = (workflow.autoMusic as { lyrics?: string } | undefined)?.lyrics ?? '';
        assert.match(lyrics, /第一句歌词/);
        assert.ok(!lyrics.includes('场景 雨夜街角'), '布景不进入歌词');
        assert.equal(errors.length, 0);
      } finally {
        await page.close();
      }
    });
  } finally {
    server.close();
    await browser.close();
  }
});
