import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { makeProject, type ModelClip, type ModelPart } from '@vmaker/shared';
import { chromium } from 'playwright-core';
import { build } from 'esbuild';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const web = fileURLToPath(new URL('../../web/', import.meta.url));

function clip(id: string, shape: ModelPart['shape'], scale: number): ModelClip {
  const part: ModelPart = {
    shape, name: id, size: [1, 1, 0.25], color: '#ff421a', rotation: [0, 0, 0], position: [0, 0, 0],
  };
  return {
    id, asset: { id, name: id, spec: { parts: [part] } }, start: 0, end: 20, x: 50, y: 50,
    scale, rotation: [0, 0, 0], spin: 0,
  };
}

test('按框内可见像素排名，框到边角即可命中，圆孔穿透，遮挡不计，出点清空', {
  skip: !existsSync(chrome),
}, async () => {
  const browser = await chromium.launch({ executablePath: chrome, args: [
    '--no-sandbox', '--disable-dev-shm-usage',
  ] });
  try {
    const page = await browser.newPage({ offline: true });
    await page.setContent('<canvas width="640" height="360"></canvas>');
    for (const file of ['text-paint', 'paper', 'type-art', 'media-art', 'motion', 'frame']) {
      await page.addScriptTag({ path: web + 'public/' + file + '.js' });
    }
    const bundle = await build({ entryPoints: [web + 'models3d.js'], bundle: true, write: false, format: 'iife' });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const [shot] = makeProject('三维模型', '测试。').shots;
    shot.models3d = [clip('遮挡层', 'box', 50), clip('底板', 'box', 100), clip('圆环', 'torus', 80)];
    const result = await page.evaluate(async shot => {
      const canvas = document.querySelector('canvas')!;
      const overlay = canvas.cloneNode() as HTMLCanvasElement;
      const all = { x: 0, y: 0, w: 100, h: 100 };
      const point = { x: 50, y: 50, w: 0, h: 0 };
      await window.drawFrame!(canvas, shot, 0);
      const frame = canvas.toDataURL();
      const center = window.pickModels(canvas, point);
      const edge = window.pickModels(canvas, { ...point, x: 58 });
      const both = window.pickModels(canvas, all);
      const corner = window.pickModels(canvas, { x: 36, y: 23, w: 2, h: 6 });
      const ringFirst = window.pickModels(canvas, { x: 56, y: 47, w: 5, h: 6 });
      window.outlineModels(canvas, overlay, ['圆环']);
      const row = overlay.getContext('2d')!.getImageData(0, 180, 640, 1).data;
      const highlight = [row[320 * 4 + 3], row[371 * 4 + 3]];
      const retained = frame === canvas.toDataURL();
      const map = new ImageData(320, 180);
      for (let i = 0; i < map.width * map.height; i++) {
        map.data[i * 4] = i % map.width < 8 ? 2 : 7;
        map.data[i * 4 + 3] = 255;
      }
      const underneath = window.rankModels(canvas, all, map);
      const [, plate, ring] = shot.models3d!;
      await window.drawFrame!(canvas, { ...shot, models3d: [ring] }, 0);
      const opening = window.rankModels(canvas, point, map);
      const blocked = window.rankModels(canvas, { ...point, x: 58 }, map);
      const partial = window.rankModels(canvas, { x: 55, y: 45, w: 7, h: 10 }, map);
      overlay.width = map.width;
      overlay.height = map.height;
      const ctx = overlay.getContext('2d')!;
      ctx.putImageData(map, 0, 0);
      window.maskSourceHighlights(canvas, overlay);
      const sourceMask = [ctx.getImageData(160, 90, 1, 1).data[3], ctx.getImageData(186, 90, 1, 1).data[3]];
      const twins = [{ ...plate, x: 25 }, { ...plate, id: '顶板', x: 75 }];
      await window.drawFrame!(canvas, { ...shot, models3d: twins }, 0);
      const tie = window.pickModels(canvas, all);
      await window.drawFrame!(canvas, shot, 20);
      const gone = window.pickModels(canvas, all);
      await window.drawFrame!(canvas, shot, 0);
      await window.drawFrame!(canvas, { ...shot, models3d: undefined }, 0);
      const mapOnly = window.rankModels(canvas, { x: 2.5, y: 5, w: 0, h: 0 }, map);
      return {
        center, edge, both, corner, ringFirst, highlight, retained, gone, cleared: window.pickModels(canvas, all),
        underneath, opening, blocked, partial, sourceMask, tie, mapOnly,
      };
    }, shot);
    assert.deepEqual(result.center, ['底板']);
    assert.deepEqual(result.edge, ['圆环']);
    assert.deepEqual(result.both, ['底板', '圆环']);
    assert.deepEqual(result.corner, ['底板']);
    assert.deepEqual(result.ringFirst, ['圆环', '底板']);
    assert.deepEqual(result.tie, ['顶板', '底板']);
    assert.deepEqual(result.underneath.map(item => item.id), [7, '底板', '圆环', 2]);
    assert.equal(result.underneath.at(-1)!.count, 16 * 360);
    assert.equal(result.underneath.reduce((n, item) => n + item.count, 0), 640 * 360);
    assert.deepEqual(result.opening, [{ id: 7, count: 1 }]);
    assert.deepEqual(result.blocked, [{ id: '圆环', count: 1 }]);
    assert.deepEqual(result.partial.map(item => item.id), ['圆环', 7]);
    assert.deepEqual(result.sourceMask, [255, 0]);
    assert.deepEqual(result.mapOnly, [{ id: 7, count: 1 }]);
    assert.equal(result.highlight[0], 0);
    assert.ok(result.highlight[1] > 0);
    assert.equal(result.retained, true);
    assert.deepEqual(result.gone, []);
    assert.deepEqual(result.cleared, []);
  } finally { await browser.close(); }
});
