import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { makeProject, ProjectSchema, type Project } from '@vmaker/shared';
import { createInitialState, editorReducer, placeEditProject, sameProjectContent } from './editor';
import { newOverlay, withKey } from './motionEdit';

const src = 'a'.repeat(64);
const keys = [
  { frame: 0, x: 20, y: 50, scale: 20, ease: 'in' as const },
  { frame: 80, x: 80, y: 50, scale: 40, ease: 'linear' as const },
];
function example(): Project {
  const project = makeProject('剪辑', '一。二。');
  const main = { x: 50, y: 50, scale: 115 };
  const overlay = { ...newOverlay(src, '小窗', 90), keys };
  project.shots[0].motion = { main, layers: [overlay], transition: { kind: 'wipe', frames: 10 } };
  return project;
}

test('多层画面、裁切、关键帧和转场可存档、撤销、恢复和缩短', () => {
  const project = example();
  const shot = project.shots[0];
  const layer = shot.motion!.layers![0];
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
  assert.ok(sameProjectContent(project, saved));
  const next = placeEditProject(project, shot.id, {}, 45);
  const resized = next.shots[0].motion!.layers![0];
  assert.equal(resized.end, 45);
  assert.deepEqual(resized.keys?.map(k => k.frame), [0, 40]);
  assert.equal(layer.end, 90);
  assert.equal(ProjectSchema.safeParse(next).success, true);
  const start = editorReducer(createInitialState(), { type: 'replace', project, view: 'cut' });
  const committed = editorReducer(start, { type: 'commit', project: next });
  const undone = editorReducer(committed, { type: 'undo' });
  assert.equal(undone.dirty, false);
  assert.deepEqual(undone.project, project);
  assert.deepEqual(editorReducer(undone, { type: 'redo' }).project, next);
  const edited = withKey(layer, 80, { x: 45, y: 70, scale: 50 });
  assert.deepEqual(edited.keys?.map(k => k.x), [20, 45]);
  assert.deepEqual(layer.keys?.map(k => k.x), [20, 80]);
});

test('拒绝重复图层、越界入出点、非法图片、无面积裁切和重叠关键帧', () => {
  const project = example();
  const shot = project.shots[0];
  const layer = shot.motion!.layers![0];
  for (const patch of [
    { src: '../media' }, { end: 91 }, { start: 60, end: 10 }, { scale: 0 },
    { keys: [keys[0], keys[0]] }, { keys: [...keys].reverse() }, { keys: [{ ...keys[0], frame: 90 }] },
    { crop: { top: 0, bottom: 0, left: 60, right: 40 } },
  ]) {
    shot.motion = { layers: [{ ...layer, ...patch }] };
    assert.equal(ProjectSchema.safeParse(project).success, false);
  }
  shot.motion = { layers: [layer, layer] };
  assert.equal(ProjectSchema.safeParse(project).success, false);
  shot.placed.animation = { id: src, prompt: '素材', model: 'local', frames: 90 };
  shot.motion = { trim: { src, start: 10, end: 91 } };
  assert.equal(ProjectSchema.safeParse(project).success, false);
});

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
test('真实画布按时间叠加、插值和转场，迟到的图片不覆盖当前帧', { skip: !existsSync(chrome) }, async t => {
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const [, name] of html.matchAll(/<script src="\/([\w-]+\.js)"/g)) {
    await page.addScriptTag({ path: fileURLToPath(new URL('../public/' + name, import.meta.url)) });
  }
  const result = await page.evaluate(async project => {
    const [shot, next] = project.shots;
    const layer = shot.motion!.layers![0];
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const g = canvas.getContext('2d')!;
    g.fillStyle = '#ee0011';
    g.fillRect(0, 0, 1280, 720);
    const api = window as unknown as Window & { prepareImage(id: string, src?: string): Promise<void> };
    await api.prepareImage(layer.src, canvas.toDataURL());
    const { color } = { color(x: number) { return [...g.getImageData(x, 300, 1, 1).data]; } };
    const draw = window.drawFrame!;
    layer.start = 24;
    layer.end = 88;
    await draw(canvas, shot, 80);
    const visible = color(1024);
    await draw(canvas, shot, 88);
    const hidden = color(1024);
    layer.end = 90;
    const pose = window.motionPose(layer, 40);
    await draw(canvas, shot, 89);
    const last = canvas.toDataURL();
    await draw(canvas, next, 0, undefined, undefined, false, shot);
    const wipe = canvas.toDataURL() === last;
    await draw(canvas, next, 5, undefined, undefined, false, shot);
    const middle = color(1024);
    shot.motion!.transition!.kind = 'white';
    await draw(canvas, shot, 89, undefined, undefined, false, undefined, next);
    const exit = color(400);
    await draw(canvas, next, 0, undefined, undefined, false, shot);
    const enter = color(400);
    let resolve!: () => void;
    api.prepareImage = () => new Promise<void>(done => { resolve = done; });
    layer.src = 'b'.repeat(64);
    const stale = draw(canvas, shot, 80);
    await draw(canvas, next, 50);
    const current = canvas.toDataURL();
    resolve();
    await stale;
    return { visible, hidden, pose, wipe, middle, enter, exit, fresh: canvas.toDataURL() === current };
  }, example());
  assert.deepEqual(result.visible, [238, 0, 17, 255]);
  assert.notDeepEqual(result.hidden, result.visible);
  assert.deepEqual(result.pose, { x: 35, y: 50, scale: 25 });
  assert.ok(result.wipe && result.fresh);
  assert.deepEqual(result.middle, result.visible);
  assert.deepEqual(result.exit, [255, 255, 255, 255]);
  assert.deepEqual(result.enter, result.exit);
});
