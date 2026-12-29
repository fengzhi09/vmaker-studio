import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function makeGlb(json: unknown, bin?: Uint8Array): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const binBytes = bin ?? new Uint8Array();
  const binPad = bin ? (4 - (binBytes.length % 4)) % 4 : 0;
  const total = 12 + 8 + jsonBytes.length + jsonPad + (bin ? 8 + binBytes.length + binPad : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  let offset = 12;
  view.setUint32(offset, jsonBytes.length + jsonPad, true);
  view.setUint32(offset + 4, 0x4e4f534a, true);
  offset += 8;
  out.set(jsonBytes, offset);
  out.fill(0x20, offset + jsonBytes.length, offset + jsonBytes.length + jsonPad);
  offset += jsonBytes.length + jsonPad;
  if (bin) {
    view.setUint32(offset, binBytes.length + binPad, true);
    view.setUint32(offset + 4, 0x004e4942, true);
    offset += 8;
    out.set(binBytes, offset);
  }
  return out;
}

type PartFixture = {
  name: string;
  positions: number[][];
  indices: number[];
  audit?: unknown;
  translation?: [number, number, number];
};

function fixtureGlb(parts: PartFixture[], options: { rootAudit?: unknown; assetAudit?: unknown; rootName?: string } = {}): Uint8Array {
  const chunks: Uint8Array[] = [];
  const bufferViews: Record<string, unknown>[] = [];
  const accessors: Record<string, unknown>[] = [];
  const meshes: Record<string, unknown>[] = [];
  const nodes: Record<string, unknown>[] = [];
  let byteLength = 0;
  const pushChunk = (bytes: Uint8Array) => {
    const pad = (4 - (byteLength % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); byteLength += pad; }
    chunks.push(bytes);
    byteLength += bytes.byteLength;
  };
  const addView = (bytes: Uint8Array, target: number) => {
    const pad = (4 - (byteLength % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); byteLength += pad; }
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: bytes.byteLength, target });
    pushChunk(bytes);
    return bufferViews.length - 1;
  };
  nodes.push({
    name: options.rootName ?? 'SceneRoot',
    children: parts.map((_, index) => index + 1),
    ...(options.rootAudit !== undefined ? { extras: { masterAudit: options.rootAudit } } : {}),
  });
  parts.forEach((part, index) => {
    const pos = new Float32Array(part.positions.flat());
    const idx = new Uint16Array(part.indices);
    const posView = addView(new Uint8Array(pos.buffer), 34962);
    const idxView = addView(new Uint8Array(idx.buffer), 34963);
    const mins = [0, 1, 2].map(axis => Math.min(...part.positions.map(p => p[axis]!)));
    const maxs = [0, 1, 2].map(axis => Math.max(...part.positions.map(p => p[axis]!)));
    const posAccessor = accessors.length;
    accessors.push({ bufferView: posView, componentType: 5126, count: part.positions.length, type: 'VEC3', min: mins, max: maxs });
    const idxAccessor = accessors.length;
    accessors.push({ bufferView: idxView, componentType: 5123, count: part.indices.length, type: 'SCALAR' });
    meshes.push({
      name: part.name + '网格',
      primitives: [{ attributes: { POSITION: posAccessor }, indices: idxAccessor, mode: 4 }],
    });
    nodes.push({
      name: part.name,
      mesh: index,
      ...(part.translation ? { translation: part.translation } : {}),
      ...(part.audit !== undefined ? { extras: { masterAudit: part.audit } } : {}),
    });
  });
  const bin = new Uint8Array(byteLength);
  let cursor = 0;
  for (const chunk of chunks) { bin.set(chunk, cursor); cursor += chunk.byteLength; }
  return makeGlb({
    asset: {
      version: '2.0',
      ...(options.assetAudit !== undefined ? { extras: { masterAudit: options.assetAudit } } : {}),
    },
    buffers: [{ byteLength }],
    bufferViews,
    accessors,
    meshes,
    nodes,
    scenes: [{ nodes: [0] }],
  }, bin);
}

const tetra = [[0, 0, 0], [1, 0, 0], [0, 2, 0], [0, 0, 3]];
const unitPyramid = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]];
const tetraIndices = [0, 1, 2, 0, 2, 3];

function partAudit(verdict: 'pass' | 'not_met', name: string) {
  return {
    schema: 'vmaker.masterAudit.part.v1',
    targetLevel: 'high',
    target: { chordRatio: 5000, angleDeg: 30, sceneFeatureMm: 20, minVertices: 20000, chordLimitM: 0.00005 },
    shape: 'cylinder',
    design: { diagonalM: 0.25, basis: 'design-dimensions' },
    checks: {},
    actual: {
      maxDirectionalChordErrorM: verdict === 'pass' ? 0.00002 : 0.00008,
      maxSurfaceErrorM: verdict === 'pass' ? 0.00003 : 0.00008,
      maxTurnAngleDeg: verdict === 'pass' ? 22.5 : 25,
      chordPass: verdict === 'pass', anglePass: true, pass: verdict === 'pass',
    },
    verdict,
    failures: verdict === 'pass' ? [] : ['圆周: 弦高 0.00008m > 有效上限 0.00005m'],
    unverified: [{
      item: 'design-silhouette-proportions-materials',
      reason: '缺少参考设计图/设计基准；未核验设计比例、轮廓、部件齐全与材质分区',
    }],
    evidence: ['designBasis=design-dimensions; D=' + name + '=' + (verdict === 'pass' ? '0.03' : '0.08')],
  };
}

function characterAuditFixture() {
  const head = { sourceVertices: 8000, exportedPositions: 9000, triangles: 15000, nonDegenerateTriangles: 14980, areaM2: 0.12, densityPerM2: 124833 };
  return {
    standard: 'ADR-006',
    version: 1,
    target: 'high',
    measuredTier: 'low',
    verdict: '未达标',
    designBasis: { source: 'single_portrait', singlePortrait: true, longHairEvidence: false, shape: 'adult_female' },
    actual: {
      head,
      body: { ...head, sourceVertices: 25000 },
      clothing: { ...head, sourceVertices: 31000 },
      hair: { ...head, sourceVertices: 4500 },
    },
    parts: {
      head: {
        target: 'high', targetBand: { min: 20000, max: 39999 }, actual: head, measuredBand: 'low', verdict: 'fail',
        reasons: ['源顶点 8000 不在 ADR-006 high 档要求（2 万至不足 4 万）'],
      },
      body: {
        target: 'high', targetBand: { min: 20000, max: 39999 }, actual: { ...head, sourceVertices: 25000 }, measuredBand: 'high', verdict: 'pass', reasons: [],
      },
      clothing: {
        target: 'high', targetBand: { min: 20000, max: 39999 }, actual: { ...head, sourceVertices: 31000 }, measuredBand: 'high', verdict: 'pass', reasons: [],
      },
    },
    surface: {
      method: 'Loop 细分', controlVerticesFixed: true, refinedComponents: 3, addedVertices: 1200,
      nonPlanarNewVertices: 800, maxCurvatureOffsetM: 0.002, accuracyVerdict: '缺少基准',
      accuracyReason: '母版无设计曲面/实测尺寸基准，只能核验统计、曲率偏移、接缝与拓扑，不能证明与实物轮廓误差',
    },
    structure: {
      presentHeadMaterials: ['Skin', 'Ivory'], presentHairMaterials: ['Hair'],
      separateEyeballs: false, upperTeeth: true, lowerTeeth: true, oralCavity: true, independentTongue: false,
      eyelidRimAndLacrimal: false, skinMicroNormalMap: false, separateHairMesh: true,
      verdict: 'fail',
      reasons: ['缺少可区分的独立左右眼球与舌体；皮肤微细节与写实毛发未提供'],
    },
    texture: {
      face: { width: 1024, height: 1024, bytes: 12345 }, cloth: { width: 1024, height: 1024, bytes: 23456 },
      targetReference: '8K', sourceFaceResolution: 1024, appliedScale: 1, upscaledFromSource: false,
      multiQuadrantUV: false, verdict: 'fail',
      reasons: ['面部有效纹理 1024×1024 未达到 ADR-006 high 档参考（8K）；放大不计新增细节'],
    },
    hair: {
      actual: { sourceVertices: 4500 }, removedVertices: 300, removedComponents: 4, keptComponents: 12,
      verdict: 'limited', reasons: ['发束来自中性模板程序化网格；不代表写实毛发特写达标'],
    },
    skinning: {
      joints: 52, maxJointIndex: 51, maxWeightSumDeviation: 0.00000001, badWeightRows: 0, weightsNormalized: true,
      morphTargetNames: ['jawOpen', 'smile'], animations: [{ name: 'Character', duration: 18, channels: 40 }],
      sixSegmentPreserved: true,
    },
    sourceLimits: ['人物拓扑与初始发壳来自内置中性模板；不是逐像素重建的写实扫描'],
    unverified: ['参考图轮廓/比例误差需按可见角度相机比对，当前未签发该项合格', '动作全过程的穿插、撕裂与塌陷需渲染/仿真复查'],
    reasons: ['head 分区未达标：源顶点 8000 不在 high 档'],
  };
}

test('资产池角色/道具/场景卡片的母版验收点击后才本机读取 GLB，按真实 schema 展示且不冒充达标，可关闭恢复', {
  skip: !existsSync(chrome),
}, async () => {
  const entry = fileURLToPath(new URL('./prop-fixture.tsx', import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false, envFile: false, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'AuditFixture', formats: ['iife'] } },
    plugins: [{
      name: 'audit-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? [
        "import React from 'react';",
        "import { createRoot } from 'react-dom/client';",
        "import './studio.css';",
        "import './v5.css';",
        "import { AssetLibrary } from './AssetLibrary';",
        "createRoot(document.querySelector('#root')).render(<main style={{ padding: 20 }}><AssetLibrary /></main>);",
      ].join('\n') : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);

  const propId = '11111111-1111-4111-8111-111111111111';
  const personId = '22222222-2222-4222-8222-222222222222';
  const noModelId = '33333333-3333-4333-8333-333333333333';
  const sceneId = '44444444-4444-4444-8444-444444444444';
  const portraitA = 'a'.repeat(64);
  const portraitB = 'b'.repeat(64);
  const sceneImage = 'c'.repeat(64);
  const shaA = '1'.repeat(64);
  const shaB = '2'.repeat(64);
  const shaC = '3'.repeat(64);

  const sceneAuditA = {
    schema: 'vmaker.masterAudit.scene.v1',
    targetLevel: 'high',
    target: { chordRatio: 5000, angleDeg: 30, sceneFeatureMm: 20, minVertices: 20000 },
    geometryVerdict: 'not_met',
    designVerdict: 'unverified',
    summary: {
      parts: 2, instances: 2, geometryPassed: 1, geometryNotMet: 1,
      triangles: 4, vertices: 8, uniqueVertices: 8,
      worstChordUtilization: 1.6, maxSurfaceErrorM: 0.00008, maxTurnAngleDeg: 25,
    },
    parts: [
      { name: '外壳', shape: 'cylinder', diagonalM: 0.25, chordLimitM: 0.00005, verdict: 'pass', maxSurfaceErrorM: 0.00003, maxTurnAngleDeg: 22.5, failures: [], instances: 1, triangles: 2, vertices: 4 },
      { name: '轮毂', shape: 'cylinder', diagonalM: 0.25, chordLimitM: 0.00005, verdict: 'not_met', maxSurfaceErrorM: 0.00008, maxTurnAngleDeg: 25, failures: ['圆周: 弦高 0.00008m > 有效上限 0.00005m'], instances: 1, triangles: 2, vertices: 4 },
    ],
    failures: ['轮毂: 圆周: 弦高 0.00008m > 有效上限 0.00005m'],
    unverified: [
      { item: 'design-silhouette-proportions-materials', reason: '缺少参考设计图/设计基准；未核验设计比例、轮廓、部件齐全与材质分区' },
      { item: 'cim-scene-relief-features-ge-20mm', reason: '未提供场景/建筑凹凸特征清单' },
    ],
    evidence: ['target=high; parts=2; geometryPassed=1; geometryNotMet=1'],
  };
  const sceneAuditC = {
    schema: 'vmaker.masterAudit.scene.v1',
    targetLevel: 'medium',
    target: { chordRatio: 2000, angleDeg: 40, sceneFeatureMm: 50, minVertices: 10000 },
    geometryVerdict: 'pass',
    designVerdict: 'unverified',
    summary: {
      parts: 1, instances: 1, geometryPassed: 1, geometryNotMet: 0,
      triangles: 2, vertices: 4, uniqueVertices: 4,
      worstChordUtilization: 0.1, maxSurfaceErrorM: 0.00001, maxTurnAngleDeg: 15,
    },
    parts: [
      { name: '场景主体', shape: 'box', diagonalM: 0.2, chordLimitM: 0.0001, verdict: 'pass', maxSurfaceErrorM: 0.00001, maxTurnAngleDeg: 15, failures: [], instances: 1, triangles: 2, vertices: 4 },
    ],
    failures: [],
    unverified: [
      { item: 'design-silhouette-proportions-materials', reason: '缺少参考设计图/设计基准；未核验设计比例、轮廓、部件齐全与材质分区' },
    ],
    evidence: ['target=medium; parts=1; geometryPassed=1; geometryNotMet=0'],
  };
  const glbA = fixtureGlb([
    { name: '外壳', positions: tetra, indices: tetraIndices, audit: partAudit('pass', '外壳') },
    { name: '轮毂', positions: unitPyramid, indices: tetraIndices, audit: partAudit('not_met', '轮毂') },
  ], { rootAudit: sceneAuditA });
  const glbB = fixtureGlb(
    [{ name: '陈姐全身', positions: tetra, indices: tetraIndices }],
    { assetAudit: characterAuditFixture() },
  );
  const glbC = fixtureGlb(
    [{ name: '场景主体', positions: unitPyramid, indices: tetraIndices }],
    { rootAudit: sceneAuditC },
  );

  const assets = [
    {
      id: propId, kind: 'character', name: '复古麦克风', description: '黄铜舞台麦克风', model: 'rock', color: '#b06a2c',
      series: '巡演', portrait: { id: portraitA, model: 'local', brief: '黄铜复古麦克风' }, modelSrc: shaA,
      detail: 'high', assetRole: 'prop', heightM: 0.9,
    },
    {
      id: personId, kind: 'character', name: '陈姐', description: '短发干练的社区负责人', model: 'folk', color: '#34887c',
      portrait: { id: portraitB, model: 'local', brief: '短发干练女性' }, modelSrc: shaB, detail: 'ultra',
    },
    {
      id: noModelId, kind: 'character', name: '无模型角色', description: '尚未生成三维模型', model: 'man', color: '#ede2ce',
    },
    {
      id: sceneId, kind: 'scene', name: '银杏小区', description: '秋日银杏树下的小区广场', model: 'city', color: '#86ad85',
      image: { id: sceneImage, model: 'local', brief: '秋日小区' }, modelSrc: shaC, detail: 'medium',
    },
  ];

  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(8000);
    const pageErrors: Error[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error));
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    const rpcMethods: string[] = [];
    const modelRequests: string[] = [];
    let shaBRequests = 0;

    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === 'http://localhost' && url.pathname === '/') {
        return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
      }
      if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204, body: '' });
      if (url.pathname.startsWith('/media/')) {
        return route.fulfill({ contentType: 'image/png', body: PNG_1X1 });
      }
      if (url.pathname.startsWith('/models/')) {
        modelRequests.push(url.pathname);
        if (url.pathname === '/models/' + shaA + '.glb') {
          return route.fulfill({ contentType: 'model/gltf-binary', body: Buffer.from(glbA) });
        }
        if (url.pathname === '/models/' + shaB + '.glb') {
          shaBRequests += 1;
          if (shaBRequests === 1) return route.fulfill({ contentType: 'model/gltf-binary', body: Buffer.from([1, 2, 3]) });
          return route.fulfill({ contentType: 'model/gltf-binary', body: Buffer.from(glbB) });
        }
        if (url.pathname === '/models/' + shaC + '.glb') {
          return route.fulfill({ contentType: 'model/gltf-binary', body: Buffer.from(glbC) });
        }
      }
      return route.abort();
    });
    await page.routeWebSocket('**/*', socket => socket.onMessage(message => {
      const { id, method, params } = JSON.parse(String(message)) as { id: number; method: string; params: Record<string, unknown> };
      rpcMethods.push(method);
      const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
      if (method === 'library.list.all') return reply({ revision: 1, assets });
      if (method === 'model.list.all' || method === 'audio.list.all') return reply({ revision: 1, assets: [] });
      if (method === 'workspace.list.all') return reply({ revision: 0, items: [] });
      assert.fail('资产池母版验收不应调用 RPC：' + method + ' ' + JSON.stringify(params));
    }));

    await page.goto('http://localhost/');
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }

    const cardOf = (name: string) => page.locator('.assetGrid article').filter({ hasText: name });
    const propCard = cardOf('复古麦克风');
    const personCard = cardOf('陈姐');
    const noModelCard = cardOf('无模型角色');

    await propCard.waitFor();
    assert.equal(await propCard.getByRole('button', { name: /^母版验收/ }).count(), 1);
    assert.equal(await personCard.getByRole('button', { name: /^母版验收/ }).count(), 1);
    assert.equal(await noModelCard.getByRole('button', { name: /^母版验收/ }).count(), 0, '没有 modelSrc 的卡片不显示入口');
    assert.equal(modelRequests.length, 0, '未点击前不读取任何模型');

    // 道具：场景根节点 scene.v1 + 节点 part.v1，几何未达标，设计未核验。
    await propCard.getByRole('button', { name: /^母版验收/ }).click();
    const propPanel = propCard.locator('.masterAuditPanel');
    await propPanel.getByRole('heading', { name: '母版验收 · 复古麦克风' }).waitFor();
    await propPanel.locator('.masterAuditVerdict strong').waitFor();
    assert.equal(await propPanel.locator('.masterAuditVerdict strong').innerText(), '未达标');
    assert.equal(modelRequests.filter(path => path.includes(shaA)).length, 1);

    const propText = await propPanel.innerText();
    assert.match(propText, /高（验收记录目标）/);
    assert.match(propText, /D\/5,000/);
    assert.match(propText, /30°/);
    assert.match(propText, /20 mm/);
    assert.match(propText, /20,000 至不足 40,000/);
    assert.match(propText, /验收部件\s*2/);
    assert.match(propText, /几何通过\s*1/);
    assert.match(propText, /未达标\s*1/);
    assert.match(propText, /最大表面误差\s*0\.08 mm/);
    assert.match(propText, /最坏弦高占用\s*160%/);
    assert.match(propText, /设计基准与参考图比对/);
    assert.match(propText, /缺少参考设计图/);
    assert.match(propText, /未提供场景\/建筑凹凸特征清单/);
    assert.match(propText, /target=high; parts=2; geometryPassed=1; geometryNotMet=1/);
    assert.match(propText, /位置记录为 POSITION 访问器计数，不能当作源顶点数/);
    assert.ok(!propText.includes('{"'), '不直接展示原始 JSON');
    assert.ok(!propText.includes('"verdict"'), '不直接展示原始字段');
    assert.ok(!propText.includes('extras.masterAudit'), '不暴露原始 JSON 字段名');

    const geometryItems = propPanel.locator('.masterAuditGeometryParts li');
    assert.equal(await geometryItems.count(), 2);
    assert.match(await geometryItems.nth(0).innerText(), /外壳[\s\S]*通过[\s\S]*表面误差 0\.03 mm \/ 弦高上限 0\.05 mm（占用 60%）[\s\S]*最大转角 22\.5° \/ 上限 30°/);
    assert.match(await geometryItems.nth(1).innerText(), /轮毂[\s\S]*未达标[\s\S]*表面误差 0\.08 mm \/ 弦高上限 0\.05 mm（占用 160%）[\s\S]*最大转角 25° \/ 上限 30°[\s\S]*圆周: 弦高 0\.00008m > 有效上限 0\.00005m/);

    const checks = propPanel.locator('.masterAuditChecks').filter({ hasText: '设计基准与参考图比对' });
    assert.match(await checks.locator('.masterAuditCheck').first().innerText(), /设计基准与参考图比对[\s\S]*缺证未核验/);

    const partItems = propPanel.locator('.masterAuditParts li');
    assert.equal(await partItems.count(), 2);
    assert.match(await partItems.nth(0).innerText(), /外壳[\s\S]*三角面 2[\s\S]*位置记录 4[\s\S]*尺寸 1 × 2 × 3 m/);
    assert.match(await partItems.nth(1).innerText(), /轮毂[\s\S]*三角面 2[\s\S]*位置记录 4[\s\S]*尺寸 1 × 1 × 1 m/);
    const stats = await propPanel.locator('.masterAuditGlb .masterAuditStats').innerText();
    assert.match(stats, /三角面\s*4/);
    assert.match(stats, /位置记录\s*8/);

    const refImg = propPanel.getByAltText('复古麦克风 道具参考图');
    await refImg.waitFor();
    assert.match(await refImg.getAttribute('src') ?? '', new RegExp('/media/' + portraitA + '\\.jpg$'));
    assert.equal(await refImg.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), true);

    if (process.env.MASTER_AUDIT_SCREENSHOT) {
      await propCard.scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.MASTER_AUDIT_SCREENSHOT });
      await propPanel.locator('.masterAuditGeometry').scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.MASTER_AUDIT_SCREENSHOT.replace(/\.png$/, '-mid.png') });
      await propPanel.locator('.masterAuditGlb').scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.MASTER_AUDIT_SCREENSHOT.replace(/\.png$/, '-bottom.png') });
    }

    // 关闭后入口恢复，焦点回到按钮；再次展开复用缓存，不重复请求。
    await propPanel.getByRole('button', { name: '关闭母版验收', exact: true }).click();
    assert.equal(await propCard.locator('.masterAuditPanel').count(), 0);
    const toggle = propCard.getByRole('button', { name: /^母版验收/ });
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ''), /母版验收/);
    await toggle.click();
    await propCard.locator('.masterAuditPanel').waitFor();
    assert.equal(modelRequests.filter(path => path.includes(shaA)).length, 1, '同一 GLB 重新展开不重复读取');
    await toggle.focus();
    await page.keyboard.press('Tab');
    assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ''), /关闭/);
    await page.keyboard.press('Escape');
    assert.equal(await propCard.locator('.masterAuditPanel').count(), 0, 'Escape 关闭面板');
    assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ''), /母版验收/);

    // 人物：首次读取损坏 GLB 给出可恢复错误与重试；重试后展示 asset.extras.masterAudit 人物记录。
    await personCard.getByRole('button', { name: /^母版验收/ }).click();
    const personPanel = personCard.locator('.masterAuditPanel');
    const alert = personPanel.getByRole('alert');
    await alert.waitFor();
    assert.match(await alert.innerText(), /读取模型失败：文件过小，不是有效 GLB/);
    await personPanel.getByRole('button', { name: '重试', exact: true }).click();
    await personPanel.locator('.masterAuditVerdict strong').waitFor();
    assert.equal(shaBRequests, 2);
    assert.equal(await personPanel.locator('.masterAuditVerdict strong').innerText(), '未达标');
    const personText = await personPanel.innerText();
    assert.match(personText, /高（验收记录目标）/);
    assert.match(personText, /低档（分区最低实测）/);
    assert.match(personText, /D\/5,000/);
    assert.match(personText, /人物分区源顶点/);
    const regionItems = personPanel.locator('.masterAuditRegions .masterAuditCheck');
    assert.equal(await regionItems.count(), 3);
    assert.match(await regionItems.nth(0).innerText(), /头部[\s\S]*未达标[\s\S]*源顶点 8,000 个 · 目标 20,000 至不足 40,000 · 实测分区 低档/);
    assert.match(await regionItems.nth(1).innerText(), /身体[\s\S]*通过[\s\S]*源顶点 25,000 个/);
    assert.match(await regionItems.nth(2).innerText(), /服装[\s\S]*通过[\s\S]*源顶点 31,000 个/);
    assert.match(personText, /曲面精度（相对设计曲面）[\s\S]*缺少基准/);
    assert.match(personText, /母版无设计曲面\/实测尺寸基准/);
    assert.match(personText, /写实人物结构与表现[\s\S]*未达标/);
    assert.match(personText, /缺少：独立眼球、独立舌头、睑缘\/泪腺、皮肤微细节法线/);
    assert.match(personText, /有效纹理[\s\S]*参考 8K[\s\S]*面部 1024×1024/);
    assert.match(personText, /毛发[\s\S]*受限/);
    assert.match(personText, /蒙皮与动作[\s\S]*通过[\s\S]*关节 52[\s\S]*18 秒六段动作保留/);
    assert.match(personText, /来源限制：人物拓扑与初始发壳来自内置中性模板/);
    assert.match(await personPanel.locator('.masterAuditParts li').innerText(), /陈姐全身[\s\S]*三角面 2[\s\S]*位置记录 4/);
    if (process.env.MASTER_AUDIT_SCREENSHOT_PERSON) {
      await personCard.scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.MASTER_AUDIT_SCREENSHOT_PERSON });
      await personPanel.locator('.masterAuditRegions').scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.MASTER_AUDIT_SCREENSHOT_PERSON.replace(/\.png$/, '-regions.png') });
      await personPanel.locator('.masterAuditChecks').first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.MASTER_AUDIT_SCREENSHOT_PERSON.replace(/\.png$/, '-checks.png') });
    }
    await personPanel.getByRole('button', { name: '关闭母版验收', exact: true }).click();

    // 移动端窄屏：展开后无水平溢出，截图供人工核验。
    await page.setViewportSize({ width: 390, height: 844 });
    await propCard.getByRole('button', { name: /^母版验收/ }).click();
    await propCard.locator('.masterAuditPanel').waitFor();
    const overflow = await page.evaluate(() => ({
      inner: window.innerWidth,
      doc: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
    }));
    assert.ok(overflow.doc <= overflow.inner && overflow.body <= overflow.inner, '窄屏不应水平溢出 ' + JSON.stringify(overflow));
    const panelBox = await propCard.locator('.masterAuditPanel').boundingBox();
    assert.ok(panelBox && panelBox.x >= -0.5 && panelBox.x + panelBox.width <= 390.5, '面板不应超出窄屏');
    if (process.env.MASTER_AUDIT_SCREENSHOT_MOBILE) {
      await propCard.scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.MASTER_AUDIT_SCREENSHOT_MOBILE });
      await propCard.locator('.masterAuditGlb').scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.MASTER_AUDIT_SCREENSHOT_MOBILE.replace(/\.png$/, '-bottom.png') });
    }
    await propCard.locator('.masterAuditPanel').getByRole('button', { name: '关闭母版验收', exact: true }).click();

    // 场景：几何通过但设计未核验，整体必须为缺证未核验，不得显示通过。
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole('button', { name: '场景', exact: true }).click();
    const sceneCard = cardOf('银杏小区');
    await sceneCard.waitFor();
    await sceneCard.getByRole('button', { name: /^母版验收/ }).click();
    const scenePanel = sceneCard.locator('.masterAuditPanel');
    await scenePanel.locator('.masterAuditVerdict strong').waitFor();
    assert.equal(await scenePanel.locator('.masterAuditVerdict strong').innerText(), '缺证未核验');
    const sceneText = await scenePanel.innerText();
    assert.match(sceneText, /中（验收记录目标）/);
    assert.match(sceneText, /D\/2,000/);
    assert.match(sceneText, /50 mm/);
    assert.match(sceneText, /10,000 至不足 20,000/);
    assert.match(sceneText, /验收部件\s*1/);
    assert.match(sceneText, /几何通过\s*1/);
    assert.match(sceneText, /表面误差 0\.01 mm \/ 弦高上限 0\.1 mm（占用 10%）/);
    assert.match(sceneText, /几何验收通过，但设计基准与参考图比对未核验，不签发整体通过/);
    assert.ok(!/验收结论\s*通过/.test(sceneText), '几何通过不能冒充整体通过');
    await scenePanel.getByAltText('银杏小区 场景参考图').waitFor();
    assert.equal(modelRequests.filter(path => path.includes(shaC)).length, 1);
    if (process.env.MASTER_AUDIT_SCREENSHOT_SCENE) {
      await sceneCard.scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.MASTER_AUDIT_SCREENSHOT_SCENE });
    }
    await scenePanel.getByRole('button', { name: '关闭母版验收', exact: true }).click();

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
    assert.ok(rpcMethods.every(method => ['library.list.all', 'model.list.all', 'audio.list.all', 'workspace.list.all'].includes(method)),
      '母版验收入口不引入任何 RPC：' + rpcMethods.join(','));
    assert.equal(modelRequests.length, 4, '仅点击后读取：道具 1 次 + 人物 2 次 + 场景 1 次');
  } finally {
    await browser.close();
  }
});
