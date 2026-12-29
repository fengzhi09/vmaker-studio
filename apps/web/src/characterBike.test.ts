import assert from 'node:assert/strict';
import { test } from 'node:test';

test('车轮按二倍传动比转动，左右踏板保持水平，回拖后脚底仍在踏板表面', async () => {
  const { makeBike } = await import(new URL('../character-bike.js', import.meta.url).href);
  const { mesh, turn } = makeBike();
  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-7, `${a} != ${b}`);
  for (const angle of [0, Math.PI * .5, 2.6, Math.PI, 19, -.32, 0]) {
    turn(angle);
    mesh.updateMatrixWorld();
    for (const side of [-1, 1]) {
      const pedal = mesh.getObjectByName('Pedal ' + side);
      const m = pedal.matrixWorld.elements;
      close(m[5], 1);
      close(m[13], .31 - side * .16 * Math.sin(angle));
      close(m[12], side * .145);
      close(m[14], .038 + side * .16 * Math.cos(angle));
      const platform = pedal.children[0].geometry;
      platform.computeBoundingBox();
      close(m[13] + platform.boundingBox.max.y, .322 - side * .16 * Math.sin(angle));
    }
    for (const name of ['Rear wheel', 'Front wheel']) {
      const m = mesh.getObjectByName(name).matrixWorld.elements;
      close(m[5], Math.cos(2 * angle));
      close(m[6], Math.sin(2 * angle));
      close(m[13], .32);
    }
  }
});
