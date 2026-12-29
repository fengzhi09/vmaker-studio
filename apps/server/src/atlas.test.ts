import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { CharacterBuildSchema, CharacterDesignSchema } from '@vmaker/shared';
import { atlasOutfitMax, atlasPrompt } from './atlas.js';
import { V5_MODELS } from './provider-targets.js';
import { readCharacterSheet } from './characters.js';
import { saveMediaBytes, sha256Hex } from './media-files.js';
import { createRoutes } from './routes.js';
import { ProjectStore } from './store.js';

const design = 'character.design.one';
const build = 'character.build.one';
const imageModel = V5_MODELS.image;
const builder = fileURLToPath(new URL('../../../engines/godot/character/build.py', import.meta.url));
const glb = fileURLToPath(new URL('../../../engines/godot/cast/musicians.glb', import.meta.url));
const signal = new AbortController().signal;

function jpeg(size: string) {
  return execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=' + size,
    '-frames:v', '1', '-threads', '2', '-f', 'mjpeg', 'pipe:1',
  ]);
}

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-atlas-'));
  await writeFile(join(root, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: 'offline-only',
  }));
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const { port } = address;
  const routes = createRoutes({ store: new ProjectStore(root), port, exportsDir: join(root, 'exports') });
  server.on('upgrade', routes.handleUpgrade);
  t.after(async () => {
    routes.dispose();
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  async function rpc(method: string, params: object) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
    await once(ws, 'open');
    const id = randomUUID();
    ws.send(JSON.stringify({ id, method, params }));
    const [message] = await once(ws, 'message');
    ws.close();
    const response = JSON.parse(message.toString());
    assert.equal(response.id, id);
    return response;
  }
  return { root, rpc };
}

async function installTool(t: test.TestContext, root: string, tool: string, script: string) {
  const path = process.env.PATH;
  await writeFile(join(root, tool), '#!/bin/sh\nset -eu\n' + script, { mode: 0o700 });
  process.env.PATH = root + ':' + path;
  t.after(() => { process.env.PATH = path; });
}

test('人物配方新增可选版式和服装序号，126 格提示词为人物描述留出余量', () => {
  const base = { sheet: 'a'.repeat(64), look: 1, style: 'casual' };
  assert.deepEqual(CharacterBuildSchema.parse(base), base);
  const atlas = CharacterBuildSchema.parse({ ...base, layout: 'atlas126', outfit: 12 });
  assert.equal(atlas.layout, 'atlas126');
  assert.equal(atlas.outfit, 12);
  assert.equal(CharacterDesignSchema.parse({ ...base, layout: 'legacy108', outfit: 4, brief: '短发' }).outfit, 4);
  for (const patch of [{ layout: 'grid' }, { layout: null }, { outfit: 13 }, { outfit: -1 }, { outfit: 1.5 }, { outfit: '1' }, { outfit: null }]) {
    assert.equal(CharacterBuildSchema.safeParse({ ...base, ...patch }).success, false, JSON.stringify(patch));
  }
  assert.deepEqual([atlasOutfitMax('atlas126'), atlasOutfitMax('legacy108')], [12, 4]);
  const prompt = atlasPrompt('', false);
  const maxDescription = '字'.repeat(500);
  const variants = [prompt, atlasPrompt('', true), atlasPrompt(maxDescription, false), atlasPrompt(maxDescription, true)];
  for (const text of variants) {
    assert.ok(Array.from(text).length < 1500, '含最长人物描述和参考图也不超过生图提示词上限');
    for (const pattern of [
      /5120×3328.*正交等距的 18 列×7 行.*126 格/, /列宽、行高各自一致.*同一人的一个视角.*不漏格/,
      /无格线、边框、文字、标题、编号和水印/, /不用示意图、剪影或骨架线/, /RGB\(233,233,233\)/,
      /前 5 行共 90 格都穿同一套主装/, /第1行.*第 4-9 格.*60°.*300°.*第 13-18 格/s, /第2行.*三个阶段.*下蹲.*递物/s,
      /第3行.*从地上站起/s, /第4行.*九种手势.*后 9 格/s, /第5行.*九种手臂动作/s,
      /第6行每 3 格是一套服装的正视、侧视、背视，依次为春、夏、秋各两套/,
      /第7行排法相同，依次为冬装、工作服、居家服各两套/, /两行共 12 套服装/,
    ]) assert.match(text, pattern);
    assert.doesNotMatch(text, /七列|21 ?个?格|排版模板|示意模特|抓握|扭捏|戳指|五指张开|持笔|真实照片质感/);
  }
  const row4 = prompt.split('\n').find(line => line.startsWith('第4行'));
  assert.ok(row4);
  const gestures = row4.match(/顺序相同：(.+)。手势格/)?.[1]?.split('、');
  assert.deepEqual(gestures, ['手心', '手背', '握拳', '比心', '抓', '握', '扭', '捏', '戳']);
  assert.match(prompt, /画风按人物描述确定.*手绘动漫或写实风格均可.*不强制写实/);
  assert.match(atlasPrompt('蓝衣 短发', true), /参考图1是唯一人物参考.*主装服饰与画风/s);
  assert.match(atlasPrompt('蓝衣 短发', true), /画风与参考图1保持一致.*不强制写实/);
  assert.match(atlasPrompt('蓝衣 短发', true), /人物描述「蓝衣 短发」只用于外貌/s);
  assert.match(atlasPrompt('红衣「长袍」', false), /按照人物描述设计.*红衣 长袍 」只用于/s);
  assert.match(atlasPrompt('手绘动漫', false), /手绘动漫.*人物描述「手绘动漫」/s);
});

test('导入设定图只在本机校验保存，不计费；缺版式、混发参考/描述或尺寸不符都拒绝', async t => {
  const { root, rpc } = await fixture(t);
  const sheet = jpeg('5120x3328');
  const imported = sheet.toString('base64');
  const legacy = jpeg('4096x3072');
  const legacyImported = legacy.toString('base64');
  const wrong = jpeg('5120x3327').toString('base64');
  const request = t.mock.method(globalThis, 'fetch', async () => Response.error());
  for (const params of [
    { imported }, { imported, layout: 'grid' }, { imported, layout: 'atlas126', outfit: 0 },
    { imported: 'data:image/jpeg;base64,' + imported, layout: 'atlas126' },
    { imported: Buffer.from('ffd8ff00000000000000ffd9', 'hex').toString('base64'), layout: 'legacy108' },
    { imported: wrong, layout: 'atlas126' }, { imported: wrong, layout: 'legacy108' },
    { imported: legacyImported, layout: 'atlas126' },
    { layout: 'legacy108' }, { layout: 'legacy108', description: '红衣' }, { layout: 'atlas126' },
  ]) {
    const reply = await rpc(design, params);
    assert.equal(reply.error?.code, 'BAD_REQUEST', JSON.stringify(params).slice(0, 60));
  }
  assert.match((await rpc(design, { imported })).error.message, /版式/);
  for (const layout of ['atlas126', 'legacy108'] as const) {
    for (const extra of [{ description: '红衣' }, { reference: imported }, { description: '红衣', reference: imported }]) {
      const reply = await rpc(design, { imported, layout, ...extra });
      assert.equal(reply.error?.code, 'BAD_REQUEST', JSON.stringify(extra));
      assert.match(reply.error.message, /只接收版式和图片/);
    }
  }
  assert.match((await rpc(design, { layout: 'legacy108', description: '红衣' })).error.message, /不支持生成/);
  assert.match((await rpc(design, { imported: wrong, layout: 'atlas126' })).error.message, /5120 × 3328/);
  assert.match((await rpc(design, { imported: wrong, layout: 'legacy108' })).error.message, /4096 × 3072/);
  // 拒收、混发与错误尺寸都不发外部请求，也不产生任何计费记录。
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual((await rpc('usage.overview', {})).result.projects, []);
  for (const layout of ['legacy108', 'atlas126'] as const) {
    assert.deepEqual((await rpc(design, { imported, layout })).result, { sheet: sha256Hex(sheet) });
  }
  assert.deepEqual(await readdir(join(root, 'media')), [sha256Hex(sheet) + '.jpg']);
  assert.deepEqual(await readFile(join(root, 'media', sha256Hex(sheet) + '.jpg')), sheet);
  assert.deepEqual((await rpc(design, { imported: legacyImported, layout: 'legacy108' })).result, { sheet: sha256Hex(legacy) });
  assert.deepEqual((await readdir(join(root, 'media'))).sort(), [sha256Hex(sheet) + '.jpg', sha256Hex(legacy) + '.jpg'].sort());
  assert.deepEqual(await readFile(join(root, 'media', sha256Hex(legacy) + '.jpg')), legacy);
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual((await rpc('usage.overview', {})).result.projects, []);
});

test('读取设定图仅对 legacy108 兼容 4096×3072，其余版式仍只接受 5120×3328', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-sheet-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const legacy = jpeg('4096x3072');
  const { id: legacyId } = await saveMediaBytes(root, 'jpg', legacy, signal);
  assert.deepEqual(await readCharacterSheet(root, legacyId, signal, 'legacy108'), legacy);
  for (const layout of [undefined, 'atlas126'] as const) {
    await assert.rejects(readCharacterSheet(root, legacyId, signal, layout), /不存在或已损坏/);
  }
  const standard = jpeg('5120x3328');
  const { id: standardId } = await saveMediaBytes(root, 'jpg', standard, signal);
  for (const layout of [undefined, 'atlas126', 'legacy108'] as const) {
    assert.deepEqual(await readCharacterSheet(root, standardId, signal, layout), standard);
  }
});

test('126 格生成只发新版单图提示词，不带旧 21 格模板，用户参考图照常附带', async t => {
  const { rpc } = await fixture(t);
  const sheet = jpeg('5120x3328');
  const reference = jpeg('96x120').toString('base64');
  const projectId = randomUUID();
  const calls: { url: string; body: { model: string; size: string; output_format: string; n: number; images?: unknown; prompt: string } }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({ data: [{ b64_json: sheet.toString('base64') }], usage: { total_tokens: 42 } });
  });
  for (const params of [{ layout: 'atlas126', description: '短发' }, { layout: 'atlas126', reference, projectId }]) {
    const before = calls.length;
    assert.deepEqual((await rpc(design, params)).result, { sheet: sha256Hex(sheet) });
    assert.equal(calls.length, before + 1, '每次生成只发送一个单图请求');
    const { url, body } = calls.at(-1)!;
    assert.equal(url, 'reference' in params
      ? 'https://api.minimaxi.com/v1/images/edits'
      : 'https://api.minimaxi.com/v1/images/generations');
    assert.deepEqual([body.model, body.size, body.output_format, body.n], [imageModel, '5120x3328', 'jpeg', 1]);
    if ('reference' in params) assert.deepEqual(body.images, [{ image_url: 'data:image/jpeg;base64,' + reference }]);
    else assert.equal('images' in body, false, '纯描述创建不得携带 images 属性');
    assert.match(body.prompt, /只交付一张 5120×3328.*18 列×7 行.*126 格/);
    assert.match(body.prompt, /第4行前 9 格是九种手势的正视，后 9 格是同九种手势的侧视，顺序相同：手心、手背、握拳、比心、抓、握、扭、捏、戳。/);
    assert.match(body.prompt, /第6行.*春、夏、秋各两套.*第7行.*冬装、工作服、居家服各两套.*共 12 套/s);
    assert.match(body.prompt, 'reference' in params ? /画风与参考图1保持一致.*不强制写实/ : /画风按人物描述确定.*不强制写实/);
    assert.match(body.prompt, 'reference' in params ? /参考图1是唯一人物参考/ : /按照人物描述设计/);
    assert.doesNotMatch(body.prompt, /七列|21 ?个?格|排版模板|示意模特|抓握|扭捏|戳指|五指张开|持笔|真实照片质感/);
    assert.ok(Array.from(body.prompt).length < 1500);
  }
  assert.equal(calls.length, 2);
  const { projects } = (await rpc('usage.overview', {})).result;
  assert.equal(projects.find((p: { id: string }) => p.id === projectId).images[0].total, 42);
  assert.equal(projects.find((p: { name: string }) => p.name === '素材库').images[0].total, 42);
});

test('建模带版式时追加版式和服装序号并固定 casual-1，无版式时参数与之前完全相同', async t => {
  const { root, rpc } = await fixture(t);
  const request = t.mock.method(globalThis, 'fetch', async () => Response.error());
  const { id: sheet, filePath } = await saveMediaBytes(root, 'jpg', jpeg('5120x3328'), signal);
  const model = await readFile(glb);
  // 模拟的建模器只记录 --out 之后的参数，并交出可用的 GLB。
  await installTool(t, root, 'python3', `
    test "$1" = "${builder}" || exit 2
    test "$2" = --sheet && cmp "$3" "${filePath}" || exit 2
    test "$4" = --out && test "$5" = "$PWD" || exit 2
    shift 5
    printf '%s\\n' "$@" >"${root}/python.args"
    cp "${glb}" character.glb
  `);
  await installTool(t, root, 'godot', 'exit 0');
  const base = { sheet, look: 4, style: 'robe' };
  for (const params of [
    { ...base, outfit: 0 }, { ...base, layout: 'atlas126', outfit: 13 }, { ...base, layout: 'legacy108', outfit: 5 },
    { ...base, layout: 'grid', outfit: 0 }, { ...base, layout: 'atlas126', outfit: 1.5 },
  ]) {
    const reply = await rpc(build, params);
    assert.equal(reply.error?.code, 'BAD_REQUEST', JSON.stringify(params));
  }
  await assert.rejects(readFile(join(root, 'python.args')), '非法请求不运行建模器');
  const casual = { sheet, look: 2, style: 'casual' };
  const cases = [
    [{ ...base, layout: 'atlas126', outfit: 7 }, ['--look', '1', '--style', 'casual', '--layout', 'atlas126', '--outfit', '7']],
    [{ ...base, layout: 'legacy108', outfit: 4 }, ['--look', '1', '--style', 'casual', '--layout', 'legacy108', '--outfit', '4']],
    [{ ...casual, layout: 'atlas126' }, ['--look', '1', '--style', 'casual', '--layout', 'atlas126', '--outfit', '0']],
    [base, ['--look', '4', '--style', 'robe']],
    [{ ...casual, look: 1 }, ['--look', '1', '--style', 'casual']],
  ];
  for (const [params, expected] of cases) {
    assert.deepEqual((await rpc(build, params)).result, { src: sha256Hex(model) });
    assert.deepEqual((await readFile(join(root, 'python.args'), 'utf8')).trimEnd().split('\n'), expected);
  }
  assert.equal(request.mock.callCount(), 0);
});
