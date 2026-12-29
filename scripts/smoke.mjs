#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = [
  '纸盒真的够用吗？',
  '搬家时纸箱堆满了客厅。',
  '朋友说小盒子更方便收纳。',
  '我决定先试试最小的纸盒。',
  '最后发现合适才最重要。',
].join('\n');
const PROJECT_NAME = '五镜冒烟测试';
const INSTRUCTION = '把标题改为「纸盒够用吗？」';

let server;
let serverLogs = () => '';
let browser;
let home;
let cleanupPromise;

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

async function poll(check, message, timeout = 12000) {
  const deadline = Date.now() + timeout;
  let lastError;
  for (;;) {
    try {
      if (await check()) return;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(message + (lastError ? `：${lastError.message}` : ''));
    }
    await delay(120);
  }
}

async function readField(locator) {
  return locator.evaluate((el) => {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      return el.value;
    }
    return (el.textContent ?? '').trim();
  });
}

function startServer(port, dataHome) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/index.ts'], {
    cwd: ROOT,
    env: { ...process.env, VMAKER_V5_HOME: dataHome, VMAKER_V5_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let logs = '';
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    logs += chunk;
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    logs += chunk;
  });
  return { child, logs: () => logs, stdout: () => stdout };
}

async function waitServerReady(port, started) {
  const base = `http://127.0.0.1:${port}`;
  await new Promise((resolveReady, reject) => {
    let settled = false;
    let polling = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      started.child.off('exit', onExit);
      if (error) reject(error);
      else resolveReady();
    };
    const timer = setTimeout(() => finish(new Error(`服务启动超时\n${started.logs().slice(-2000)}`)), 30000);
    const onExit = (code, signal) =>
      finish(new Error(`服务提前退出 code=${code} signal=${signal}\n${started.logs().slice(-2000)}`));
    started.child.once('exit', onExit);
    started.child.stdout.on('data', (chunk) => {
      if (/listen|http:\/\/127\.0\.0\.1/i.test(String(chunk))) finish();
    });
    if (/listen|http:\/\/127\.0\.0\.1/i.test(started.stdout())) finish();
    const probe = async () => {
      if (settled || polling) return;
      polling = true;
      try {
        const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(1000) });
        await res.arrayBuffer();
        if (res.status < 500) finish();
      } catch {
        // 服务尚未监听，继续有界轮询
      }
      polling = false;
      if (!settled) setTimeout(probe, 150);
    };
    probe();
  });
  return base;
}

async function openBrowser() {
  const args = ['--no-sandbox', '--disable-dev-shm-usage'];
  const candidates = [process.env.VMAKER_SMOKE_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
  const failures = [];
  for (const exe of candidates) {
    try {
      await access(exe);
    } catch {
      continue;
    }
    try {
      return await chromium.launch({ headless: true, executablePath: exe, args });
    } catch (error) {
      failures.push(`${exe}: ${error.message}`);
    }
  }
  try {
    return await chromium.launch({ headless: true, args });
  } catch (error) {
    failures.push(`default: ${error.message}`);
    throw new Error(`无法启动 Chromium\n${failures.join('\n')}`);
  }
}

function wsCall(port, method, params) {
  return new Promise((resolveCall, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const id = `smoke-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`WebSocket 超时: ${method}`));
    }, 4000);
    const fail = (error) => {
      clearTimeout(timer);
      ws.close();
      reject(error);
    };
    ws.addEventListener('open', () => ws.send(JSON.stringify({ id, method, params })));
    ws.addEventListener('error', () => fail(new Error(`WebSocket 连接失败: ${method}`)));
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.id !== id) return;
      clearTimeout(timer);
      ws.close();
      if (msg.ok) resolveCall(msg.result);
      else reject(new Error(msg.error?.message ?? `${method} 失败`));
    });
  });
}

async function waitServerSaved(port, name) {
  const deadline = Date.now() + 10000;
  let lastError;
  for (;;) {
    try {
      const list = await wsCall(port, 'project.list.all', {});
      if (Array.isArray(list) && list.some((p) => p.name === name)) return;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(`保存未在服务端生效${lastError ? `：${lastError.message}` : ''}`);
    }
    await delay(150);
  }
}

async function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once('exit', done));
  const signal = (sig) => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // 进程已不存在
      }
    }
  };
  signal('SIGTERM');
  if ((await Promise.race([exited.then(() => 'exit'), delay(4000).then(() => 'timeout')])) !== 'exit') {
    signal('SIGKILL');
    await Promise.race([exited, delay(2000)]);
  }
}

function cleanup() {
  cleanupPromise ??= (async () => {
    if (browser) await browser.close().catch(() => {});
    if (server) await stopServer(server);
    if (home) await rm(home, { recursive: true, force: true });
  })();
  return cleanupPromise;
}

async function main() {
  const port = await freePort();
  home = await mkdtemp(join(tmpdir(), 'vmaker-v5-smoke-'));
  const started = startServer(port, home);
  server = started.child;
  serverLogs = started.logs;
  const baseUrl = await waitServerReady(port, started);

  browser = await openBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(12000);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error));
  await page.goto(baseUrl + '/', { waitUntil: 'domcontentloaded' });

  // 初始预览有画面
  const preview = page.locator('#preview');
  await preview.waitFor({ state: 'visible' });
  await poll(
    () =>
      preview.evaluate((el) => {
        if (!(el instanceof HTMLCanvasElement)) return false;
        const { width, height } = el;
        if (width < 2 || height < 2) return false;
        const ctx = el.getContext('2d');
        if (!ctx) return false;
        const data = ctx.getImageData(0, 0, width, height).data;
        const colors = new Set();
        const stepX = Math.max(1, Math.floor(width / 16));
        const stepY = Math.max(1, Math.floor(height / 16));
        for (let y = 0; y < height; y += stepY) {
          for (let x = 0; x < width; x += stepX) {
            const i = (y * width + x) * 4;
            if (data[i + 3] > 0) colors.add(`${data[i]},${data[i + 1]},${data[i + 2]},${data[i + 3]}`);
          }
        }
        return colors.size > 1;
      }),
    '初始 #preview 未绘制出画面',
  );

  // 框选区域
  await page.locator('#regionMode').click();
  const stage = page.locator('#stageWrap');
  await stage.waitFor({ state: 'visible' });
  const stageBox = await stage.boundingBox();
  assert.ok(stageBox && stageBox.width > 120 && stageBox.height > 80, '#stageWrap 尺寸异常，无法框选');
  await page.mouse.move(stageBox.x + stageBox.width * 0.25, stageBox.y + stageBox.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(stageBox.x + stageBox.width * 0.65, stageBox.y + stageBox.height * 0.68, { steps: 8 });
  await page.mouse.up();

  // 本地助手修改标题、应用建议、撤销
  const shotName = page.locator('#shotName');
  await shotName.waitFor({ state: 'visible' });
  const originalTitle = await readField(shotName);
  assert.ok(originalTitle.length > 0, '#shotName 初始标题为空');
  await page.locator('#instruction').fill(INSTRUCTION);
  await page.locator('#ask').click();
  const applySuggestion = page.locator('.applySuggestion').first();
  await applySuggestion.waitFor({ state: 'visible' });
  await applySuggestion.click();
  await poll(async () => (await readField(shotName)).includes('纸盒够用吗'), '#shotName 未应用新标题');
  await page.locator('#undo').click();
  await poll(async () => (await readField(shotName)) === originalTitle, '#undo 未恢复原标题');

  // 文稿粘贴生成五镜并全部上片
  await page.locator('[data-view=script]').click();
  await page.locator('#pasteScript').click();
  await page.locator('#newName').fill(PROJECT_NAME);
  await page.locator('#pasteInput').fill(SCRIPT);
  await page.locator('#newStory').click();
  const board = page.locator('#boardView');
  await board.waitFor({ state: 'visible' });
  await poll(async () => (await board.locator('.node').count()) === 5, '#boardView 应有 5 个 .node');

  await page.locator('#sendAll').click();
  let cutListVisible = false;
  try {
    await poll(() => page.locator('#shotList').isVisible(), '#shotList 未出现', 2500);
    cutListVisible = true;
  } catch {
    cutListVisible = false;
  }
  if (!cutListVisible) {
    const cutTab = page.locator('[data-view=cut]');
    if ((await cutTab.count()) > 0) await cutTab.click();
  }
  const shots = page.locator('#shotList .shot');
  await poll(async () => (await shots.count()) === 5, '#shotList 应有 5 个 .shot');

  // 保存后重载
  await page.locator('#save').click();
  await waitServerSaved(port, PROJECT_NAME);
  await page.reload({ waitUntil: 'domcontentloaded' });

  const projectName = page.locator('#projectName');
  await projectName.waitFor({ state: 'visible' });
  await poll(async () => (await readField(projectName)).includes(PROJECT_NAME), `#projectName 未恢复为 ${PROJECT_NAME}`);
  if (!(await page.locator('#shotList .shot').first().isVisible())) {
    const cutTab = page.locator('[data-view=cut]');
    if ((await cutTab.count()) > 0) await cutTab.click();
  }
  await poll(async () => (await page.locator('#shotList .shot').count()) === 5, '重载后应有 5 个镜头');

  assert.deepEqual(
    pageErrors.map((error) => error.message),
    [],
    '页面存在未捕获异常',
  );
  console.log(`冒烟通过：${baseUrl}，项目「${PROJECT_NAME}」5 镜已保存并可重载`);
}

const onSignal = () => {
  cleanup().finally(() => process.exit(130));
};
process.once('SIGINT', onSignal);
process.once('SIGTERM', onSignal);

try {
  await main();
} catch (error) {
  console.error('冒烟失败：', error?.stack ?? error);
  const logs = serverLogs().trim();
  if (logs) console.error('服务日志：\n' + logs.slice(-3000));
  process.exitCode = 1;
} finally {
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  await cleanup();
}
