import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { makeProject, OutfitSchema, ProjectSchema } from '@vmaker/shared';
import { builtinAction, choiceId, copyPart, editablePlan, plannedAction, planSeconds } from './characterParts';
import { newModelClip, patchModel } from './modelClips';

test('人物独立换装和编排，动作、速度和原骨模互不改写，换源时同时清空', () => {
  const project = makeProject('换装与动作', '过桥。');
  const [shot] = project.shots;
  const asset = { id: crypto.randomUUID(), name: '月白', spec: { base: { src: 'a'.repeat(64) }, parts: [] } };
  const model = { ...newModelClip(shot, asset), action: builtinAction('ride', 1.5) };
  shot.models3d = [model];
  const outfit = OutfitSchema.parse({
    id: crypto.randomUUID(), name: '墨绿', style: 'robe', color: '#defabc', trim: '#efffea', texture: 'b'.repeat(64),
  });
  const dressed = patchModel(project, shot, model.id, { outfit });
  assert.deepEqual(dressed.shots[0].models3d![0].action, { key: 'ride', speed: 1.5, loop: true });
  const plan = editablePlan(builtinAction('crouch'));
  assert.equal(plan.steps.length, 3);
  assert.equal(planSeconds(plan.steps), 3);
  const planned = patchModel(dressed, dressed.shots[0], model.id, { action: plannedAction(plan, model.action) });
  const saved = ProjectSchema.parse(planned);
  const clip = saved.shots[0].models3d![0];
  assert.deepEqual(clip.outfit, outfit);
  assert.deepEqual(clip.asset, asset);
  assert.deepEqual(clip.action, { key: 'plan', plan, speed: 1.5, loop: true });
  assert.equal(choiceId(plan, [plan]), plan.id);
  assert.equal(choiceId(plan, [{ ...plan, name: '同编号新版本' }]), 'snapshot');
  assert.equal(choiceId(outfit, []), 'snapshot');
  const copy = copyPart(plan, [plan]);
  assert.notEqual(copy.name, plan.name);
  assert.notEqual(copy.id, plan.id);
  const other = { ...asset, spec: { ...asset.spec, base: { src: 'c'.repeat(64) } } };
  const replaced = patchModel(saved, saved.shots[0], clip.id, { asset: other }).shots[0].models3d![0];
  assert.ok(!replaced.outfit && !replaced.action);
});

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
test('隐藏标题和字幕时保留换装、骑行和动作过程的脚底亮度，旧镜头保持原有底色', {
  skip: !existsSync(chrome),
}, async () => {
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage();
    for (const file of ['text-paint', 'motion', 'media-art']) {
      await page.addScriptTag({ content: await readFile(new URL('../public/' + file + '.js', import.meta.url), 'utf8') });
    }
    const values = await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      const image = document.createElement('canvas');
      canvas.width = image.width = 320;
      canvas.height = image.height = 180;
      const ctx = image.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, image.width, image.height);
      const w = window as unknown as {
        prepareModels(): Promise<unknown[]>; paintModels(): void;
        drawMediaImage(canvas: HTMLCanvasElement, time: number, scene: object, background: HTMLCanvasElement, progress: number, styles: object, frame: number, total: number): void;
        composeMotion(canvas: HTMLCanvasElement, shot: object, frame: number, scene: object, previous: null, next: null, frozen: null, videos: null, draw: () => void): Promise<void>;
      };
      w.prepareModels = async () => [];
      w.paintModels = () => {};
      const ride = { action: { key: 'ride' } };
      const cases: [object?, number?, boolean?, boolean?, boolean?][] = [
        [ride], [{ outfit: {} }], [{ action: { plan: {} } }], [undefined, 1, true, true, true],
        [], [{ action: { key: 'walk' } }], [{ ...ride, hidden: true }], [ride, 0], [ride, 2],
        [ride, 1, false], [ride, 1, true, false],
      ];
      const levels = [];
      for (const [model, frame = 1, title = true, caption = true, live = false] of cases) {
        const scene = { title: '青', caption: '湖面', animation: { live } };
        const shot = { frames: 3, models3d: model ? [{ start: 1, end: 2, ...model }] : [] };
        const style = { title: { hidden: title }, caption: { hidden: caption } };
        await w.composeMotion(canvas, shot, frame, scene, null, null, null, null,
          () => w.drawMediaImage(canvas, 0, scene, image, 0, style, frame, 3));
        levels.push(canvas.getContext('2d')!.getImageData(158, 176, 1, 1).data[0]);
      }
      return { clear: levels.slice(0, 4), shaded: levels.slice(4) };
    });
    assert.deepEqual(values.clear, [255, 255, 255, 255]);
    assert.ok(values.shaded.every(n => n < 100), JSON.stringify(values.shaded));
  } finally {
    await browser.close();
  }
});
