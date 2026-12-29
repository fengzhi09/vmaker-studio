import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { makeProject, ProjectSchema, type LiveAnimation, type ModelAsset } from '@vmaker/shared';
import { createInitialState, editorReducer, sameProjectContent } from './editor';
import { hasPendingChoice, sameScene } from './generation';
import { liveParts } from './modelPicking';
import { replaceSource, toggleLive } from './modelSource';

const source = 'a'.repeat(64);
const asset: ModelAsset = {
  id: crypto.randomUUID(), name: '舞台',
  spec: { base: { src: 'b'.repeat(64) }, parts: [] },
};

function beach() {
  const project = makeProject('沙滩', '日落。海边见。');
  const shot = project.shots[0];
  shot.frames = 31;
  shot.placed.animation = { id: source, frames: 90, model: 'local', prompt: '海滩' };
  shot.choices = [shot.placed];
  shot.selected = 0;
  shot.motion = { trim: { src: source, start: 17, end: 78 } };
  shot.text = { title: { hidden: true }, caption: { hidden: true } };
  return project;
}

test('实时编辑保留源片和剪辑区间，切换、存档、撤销和重做都保留正确版本', async () => {
  const project = beach();
  const active = toggleLive(project, project.shots[0], asset);
  const shot = active.shots[0];
  assert.equal(shot.choices.length, 2);
  assert.equal(sameScene(shot.choices[0], shot.placed), false);
  assert.equal(hasPendingChoice(shot), false);
  const signal = new AbortController().signal;
  const edited = await replaceSource(active, shot, asset, signal, { omit: [2, 3], partStart: 4 });
  assert.equal(sameProjectContent(active, edited), false);
  const variant: ModelAsset = { ...asset, name: '展台', spec: { ...asset.spec, parts: [
    { name: '球', shape: 'sphere', color: '#00ff00', size: [1, 1, 1], position: [0, 1, 0], rotation: [0, 0, 0] },
  ] } };
  const updated = await replaceSource(edited, edited.shots[0], variant, signal);
  const back = toggleLive(updated, updated.shots[0]);
  assert.deepEqual(back.shots[0].placed, project.shots[0].placed);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(back)));
  const restored = toggleLive(reopened, reopened.shots[0], asset);
  const first = restored.shots[0];
  assert.deepEqual(first.placed.animation?.live, { asset: variant, omit: [2, 3] });
  assert.deepEqual(first.motion, shot.motion);
  assert.deepEqual(first.choices[0], project.shots[0].placed);
  assert.equal(first.placed.animation?.id, source);
  assert.equal(hasPendingChoice(first), false);
  assert.equal(first.models3d, undefined);
  assert.deepEqual(restored.shots[1], project.shots[1]);
  const meta = {
    width: 320, height: 180, columns: 10, frames: 90,
    source: { engine: 'beach', special: { 舞台: 1, 歌手: 2, 吉他: 3 } },
    parts: [{ id: 1, label: '舞台' }, { id: 2, label: '歌手' }, { id: 3, label: '吉他', parent: 2 }],
  };
  const { parts, partStart } = liveParts(meta, first.placed.animation!.live!);
  assert.deepEqual(parts, [{ id: 1, label: '舞台' }, { id: 4, label: '球', parent: 0 }]);
  const deleted = await replaceSource(restored, first, variant, signal, { omit: [4], partStart });
  assert.deepEqual(deleted.shots[0].placed.animation?.live?.omit, [2, 3]);
  assert.deepEqual(deleted.shots[0].placed.animation?.live?.asset.spec.parts, []);
  const state = editorReducer(createInitialState(), { type: 'replace', project: restored, view: 'cut' });
  const changed = editorReducer(state, { type: 'commit', project: deleted });
  const undone = editorReducer(changed, { type: 'undo' });
  assert.equal(undone.dirty, false);
  assert.deepEqual(undone.project, restored);
  assert.deepEqual(editorReducer(undone, { type: 'redo' }).project, deleted);
  await assert.rejects(replaceSource(active, shot, { ...asset, spec: { parts: [] } }, signal), /同源/);
});

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
test('播放合并积压帧，暂停丢弃迟到画面，导出按源入出点与同帧叠加层合成', { skip: !existsSync(chrome) }, async t => {
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const [, name] of html.matchAll(/<script src="\/([\w-]+\.js)"/g)) {
    await page.addScriptTag({ path: fileURLToPath(new URL('../public/' + name, import.meta.url)) });
  }
  const project = beach();
  const shot = toggleLive(project, project.shots[0], asset).shots[0];
  shot.motion!.layers = [{ id: crypto.randomUUID(), src: 'c'.repeat(64), start: 15, end: 16, x: 50, y: 50, scale: 20, name: '小窗' }];
  const output = await page.evaluate(async shot => {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const g = canvas.getContext('2d')!;
    const api = window as unknown as Window & {
      prepareImage(id: string, src: string): Promise<void>;
      readExportLive?: (src: string, live: LiveAnimation, frame: number) => Promise<string>;
    };
    const { solid, draw, pixel } = {
      solid(color: string) {
        g.fillStyle = color;
        g.fillRect(0, 0, 1280, 720);
        return canvas.toDataURL();
      },
      draw(local: number, playing = false) { return api.drawFrame!(canvas, shot, local, undefined, undefined, playing); },
      pixel() { return [...g.getImageData(640, 360, 1, 1).data]; },
    };
    const blue = solid('#0000ff'), red = solid('#ff0000');
    await api.prepareImage(shot.motion!.layers![0].src, solid('#00ff00'));
    const frames: number[] = [];
    const calls: Array<[string, number]> = [];
    api.readExportLive = async (_src, _live, frame) => { frames.push(frame); return blue; };
    await draw(0);
    const first = pixel();
    await draw(15);
    const middle = pixel();
    const mask = document.createElement('canvas');
    mask.width = 320;
    mask.height = 180;
    const ids = mask.getContext('2d')!;
    ids.fillRect(0, 0, 320, 180);
    window.maskMotionLayers(canvas, ids);
    const covered = ids.getImageData(160, 90, 1, 1).data[3];
    const exposed = ids.getImageData(80, 90, 1, 1).data[3];
    await draw(30);
    const last = pixel();
    delete api.readExportLive;
    let finish!: () => void;
    api.readLiveFrame = async (_src, _live, frame, pass) => {
      calls.push([pass, frame]);
      if (frame === 23) await new Promise<void>(done => { finish = done; });
      const image = new Image();
      image.src = pass === 'preview' ? red : blue;
      await image.decode();
      return image;
    };
    await Promise.all([draw(0, true), draw(1, true), draw(2, true)]);
    const playing = pixel();
    const late = draw(3, true);
    await draw(4);
    finish();
    await late;
    return { frames, first, middle, covered, exposed, last, calls, playing, paused: pixel() };
  }, shot);
  assert.deepEqual(output.frames, [17, 47, 77]);
  assert.deepEqual(output.first, [0, 0, 255, 255]);
  assert.deepEqual(output.middle, [0, 255, 0, 255]);
  assert.equal(output.covered, 0);
  assert.equal(output.exposed, 255);
  assert.deepEqual(output.last, output.first);
  assert.deepEqual(output.calls, [['preview', 17], ['preview', 21], ['preview', 23], ['color', 25]]);
  assert.deepEqual(output.playing, [255, 0, 0, 255]);
  assert.deepEqual(output.paused, output.first);
});
