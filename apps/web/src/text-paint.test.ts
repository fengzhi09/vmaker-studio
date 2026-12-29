import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { makeShot, type Shot, type ShotText, type TextLayer } from '@vmaker/shared';

const executablePath = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const skip = !existsSync(executablePath) && '本机没有用于画面渲染的 Chrome';
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

test('剪辑台文字在真实画布中按镜头绘制', { skip }, async (t) => {
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  await page.setContent('<html lang="zh-CN"><style>:root{font-synthesis:none}</style><body><canvas width="1280" height="720"></canvas></body></html>');
  for (const [, name] of html.matchAll(/<script src="\/([\w-]+\.js)"/g)) {
    await page.addScriptTag({ path: fileURLToPath(new URL('../public/' + name, import.meta.url)) });
  }
  const shot = makeShot('测试字幕', 0);
  const layer: TextLayer = { id: crypto.randomUUID(), text: '文字', x: 72, y: 40 };

  await t.test('单独切换标题、字幕或叠加文字的字体会改变字形', async () => {
    const changed = await page.evaluate(({ shot, layer }) => {
      const canvas = document.querySelector('canvas')!;
      const placed = { ...shot.placed, title: '标题 Aa', caption: '字幕 Bb' };
      const before = { font: 'sans', size: 48 } as const;
      const after = { font: 'serif', size: 48 } as const;
      const results = [];
      let original = '';
      for (const field of ['default', 'title', 'caption', 'layer']) {
        const text = {
          title: field === 'title' ? after : before,
          caption: field === 'caption' ? after : before,
          layers: [{ ...layer, text: '文字 Cc', style: field === 'layer' ? after : before }],
        };
        window.drawFrame!(canvas, { ...shot, placed, text }, 0);
        if (field === 'default') original = canvas.toDataURL();
        else if (original !== canvas.toDataURL()) results.push(field);
      }
      return results;
    }, { shot, layer });
    assert.deepEqual(changed, ['title', 'caption', 'layer']);
  });

  for (const art of ['type', 'paper0', 'image'] as const) {
    await t.test(art + ' 的标题、字幕与叠加文字分别应用颜色和字号', async () => {
      const target: Shot = { ...shot, art: art === 'image' ? 'type' : art };
      if (art === 'image') {
        target.placed = { ...shot.placed, image: { id: 'e'.repeat(64), model: 'local', prompt: '纯色' } };
      }
      const sizes = await page.evaluate(async ({ target, layer }) => {
        const canvas = document.querySelector('canvas')!;
        const ctx = canvas.getContext('2d')!;
        let loading: Promise<void> | undefined;
        if (target.placed.image) {
          ctx.fillStyle = '#222';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          const api = window as unknown as { prepareImage(id: string, src: string): Promise<void> };
          loading = api.prepareImage(target.placed.image.id, canvas.toDataURL());
          window.drawFrame!(canvas, target, 0);
        }
        const results = [];
        for (const size of [24, 72]) {
          const text: ShotText = {
            title: { font: 'kai', size, color: '#ff00ff' },
            caption: { font: 'serif', size, color: '#00ff00' },
            layers: [{ ...layer, style: { font: 'hei', size, color: '#0000ff' } }],
          };
          const styled = { ...target, text };
          window.drawFrame!(canvas, styled, 0);
          await loading;
          const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          const counts = { title: 0, caption: 0, layer: 0 };
          for (let i = 0; i < pixels.length; i += 4) {
            const rgb = pixels[i] * 65536 + pixels[i + 1] * 256 + pixels[i + 2];
            if (rgb === 0xff00ff) counts.title++;
            if (rgb === 0x00ff00) counts.caption++;
            if (rgb === 0x0000ff) counts.layer++;
          }
          const png = document.createElement('canvas');
          png.width = canvas.width;
          png.height = canvas.height;
          window.drawFrame!(png, styled, 0);
          results.push({ ...counts, matchesPreview: canvas.toDataURL() === png.toDataURL() });
        }
        return results;
      }, { target, layer });
      assert.ok(sizes.every(row => row.matchesPreview), '离屏导出和预览的颜色、字重和布局应逐像素一致');
      for (const field of ['title', 'caption', 'layer'] as const) {
        assert.ok(sizes[0][field] > 0, field + ' 应包含指定颜色的像素');
        assert.ok(sizes[1][field] > sizes[0][field] * 2, field + ' 更大字号应占用更多像素');
      }
    });
  }

  await t.test('长文、换行与贴边定位后，命中框仍覆盖可见字形', async () => {
    const boxes = await page.evaluate(({ shot, layer }) => {
      const canvas = document.querySelector('canvas')!;
      const ctx = canvas.getContext('2d')!;
      const results = [];
      for (const [x, y, text] of [[50, 50, '文字'], [50, 50, '文字\n另起一行'], [0, 100, '字'.repeat(100)], [100, 0, 'A\n'.repeat(49) + '终']] as const) {
        const item = { ...layer, x, y, text, style: { size: 144, color: '#ff00ff' } };
        const box = window.textLayerBounds(item);
        window.drawFrame!(canvas, { ...shot, text: { layers: [item] } }, 0);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let inside = 0, outside = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] !== 255 || pixels[i + 1] !== 0 || pixels[i + 2] !== 255) continue;
          const px = (i / 4 % canvas.width) * 100 / canvas.width;
          const py = Math.floor(i / 4 / canvas.width) * 100 / canvas.height;
          if (px < box.left || px > box.left + box.width || py < box.top || py > box.top + box.height) outside++;
          else inside++;
        }
        results.push({ ...box, inside, outside });
      }
      return results;
    }, { shot, layer });
    assert.ok(Math.abs(boxes[0].left + boxes[0].width / 2 - 50) < 0.001);
    assert.ok(Math.abs(boxes[0].top + boxes[0].height / 2 - 50) < 0.001);
    assert.ok(boxes[1].height > boxes[0].height);
    for (const box of boxes) {
      assert.ok(box.left >= 0 && box.top >= 0 && box.left + box.width <= 100 && box.top + box.height <= 100);
      assert.ok(box.inside > 0);
      assert.equal(box.outside, 0);
    }
  });
});
