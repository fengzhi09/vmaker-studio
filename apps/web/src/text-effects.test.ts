import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { makeShot, ShotTextSchema, type TextStyle } from '@vmaker/shared';
import { createInitialState, editorReducer, withShotText } from './editor';

const style: TextStyle = {
  stroke: '#1b1332', strokeWidth: 7, shadow: '#db3857', background: '#142035',
  start: 6, end: 72, enter: 'typewriter', exit: 'rise', enterFrames: 24, exitFrames: 10,
};

test('文字样式、时间与显隐可保存和撤销，导入拒绝非法花字参数', () => {
  const text = { title: { hidden: true }, caption: style };
  const before = createInitialState();
  const project = withShotText(before.project, before.project.shots[0].id, text);
  const state = editorReducer(before, { type: 'commit', project });
  assert.deepEqual(ShotTextSchema.parse(JSON.parse(JSON.stringify(state.project.shots[0].text))), text);
  const undone = editorReducer(state, { type: 'undo' });
  assert.deepEqual(undone.project, before.project);
  assert.deepEqual(editorReducer(undone, { type: 'redo' }).project, project);
  for (const patch of [
    { start: 72 }, { start: -1 }, { end: 1801 }, { hidden: 'false' }, { enter: 'shake' }, { exit: 1 },
    { enterFrames: 0 }, { exitFrames: 1.1 }, { stroke: '#000' }, { strokeWidth: 17 }, { background: 'red' },
    { shadow: 'url()' }, { fontStyle: 'italic' },
  ]) assert.equal(ShotTextSchema.safeParse({ title: { ...style, ...patch } }).success, false, JSON.stringify(patch));
});

const executablePath = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
test('预览和导出使用相同的文字入出点、花字与逐字布局', { skip: !existsSync(executablePath) }, async t => {
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  await page.setContent('<canvas width="1280" height="720"></canvas>');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const [, name] of html.matchAll(/<script src="\/([\w-]+\.js)"/g)) {
    await page.addScriptTag({ path: fileURLToPath(new URL('../public/' + name, import.meta.url)) });
  }
  const shot = makeShot('逐字测试', 0);
  const item = { id: crypto.randomUUID(), x: 65, y: 38, text: '文文文文' };
  const distinct = await page.evaluate(({ shot, item }) => {
    const canvas = document.querySelector('canvas')!;
    const first = new Set<string>(), last = new Set<string>();
    const kinds = ['none', 'fade', 'rise', 'slide', 'pop', 'zoom', 'wipe', 'typewriter'] as const;
    for (const kind of kinds) {
      shot.text = { layers: [{ ...item, style: { enter: kind, exit: kind } }] };
      for (const frame of [4, shot.frames - 5]) {
        window.drawFrame!(canvas, shot, frame);
        const region = canvas.getContext('2d')!.getImageData(620, 175, 430, 210);
        let hash = 0;
        for (const pixel of new Uint32Array(region.data.buffer)) hash = Math.imul(hash ^ pixel, 16777619);
        (frame === 4 ? first : last).add(String(hash));
      }
    }
    return [first.size, last.size];
  }, { shot, item });
  assert.deepEqual(distinct, [8, 8], '七种入场和退场效果与无动画画面应各不相同');
  for (const art of ['type', 'paper0', 'image'] as const) {
    const result = await page.evaluate(async ({ shot, item, style, art }) => {
      const canvas = document.querySelector('canvas')!;
      const ctx = canvas.getContext('2d')!;
      shot.frames = 90;
      shot.placed.title = '标题';
      if (art === 'image') {
        const id = 'f'.repeat(64);
        shot.placed.image = { id, model: 'local', prompt: '纯色' };
        const api = window as unknown as { prepareImage(id: string, src: string): Promise<void> };
        ctx.fillStyle = '#202020';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await api.prepareImage(id, canvas.toDataURL());
      } else shot.art = art;
      const [first, full, before, end, hidden, last] = [6, 45, 5, 72, 45, 71].map((frame, i) => {
        const fx = { ...style, hidden: i === 4, size: 36 };
        shot.text = {
          title: { ...fx, color: '#ff00ff' }, caption: { ...fx, color: '#00ff00' },
          layers: [{ ...item, style: { ...fx, color: '#0000ff' } }],
        };
        window.drawFrame!(canvas, shot, frame);
        const raw = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let title = 0, caption = 0, layer = 0, left = canvas.width, stroke = 0, background = 0;
        for (let i = 0; i < raw.length; i += 4) {
          const pixel = raw[i] * 65536 + raw[i + 1] * 256 + raw[i + 2];
          if (pixel === 0xff00ff) title++;
          if (pixel === 0x00ff00) caption++;
          if (pixel === 0x0000ff) { layer++; left = Math.min(left, (i / 4) % canvas.width); }
          if (pixel === 0x1b1332) stroke++;
          if (pixel === 0x142035) background++;
        }
        return { title, caption, layer, left, stroke, background };
      });
      const offscreen = document.createElement('canvas');
      offscreen.width = 1280;
      offscreen.height = 720;
      window.drawFrame!(offscreen, shot, 71);
      return { first, full, last, outside: [before, end, hidden], same: offscreen.toDataURL() === canvas.toDataURL() };
    }, { shot, item, style, art });
    assert.ok(result.same, art);
    for (const row of result.outside) assert.equal(row.title + row.caption + row.layer, 0, art);
    assert.ok(result.full.stroke && result.full.background, art);
    assert.ok(Math.abs(result.first.left - result.full.left) < 2, art);
    for (const key of ['title', 'caption', 'layer'] as const) {
      assert.ok(result.first[key] > 0 && result.full[key] > result.first[key], art + key);
      assert.ok(result.last[key] < result.full[key], art + key);
    }
  }
});
