import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DetailLevelSchema, LibraryAssetSchema } from '@vmaker/shared';
import { generateModel, normalizeModelOutput } from './model-program.js';
import { buildThreeScene } from './three-stage.js';
import { buildScene } from './scenes.js';
import { validateGlb } from './model-glb.js';
import { readModel } from './model-files.js';
import { V5_MODELS } from './provider-targets.js';

const signal = new AbortController().signal;

test('共享精细度字段：四档枚举、场景/人物 detail、人物 assetRole 与 heightM 范围', () => {
  for (const level of ['low', 'medium', 'high', 'ultra']) assert.equal(DetailLevelSchema.parse(level), level);
  assert.equal(DetailLevelSchema.safeParse('extreme').success, false);
  const base = {
    id: randomUUID(), name: '主角', color: '#123456', description: '短发，深色外套', model: 'rock',
  };
  const character = LibraryAssetSchema.parse({
    ...base, kind: 'character', detail: 'ultra', assetRole: 'prop', heightM: 0.05,
  });
  assert.equal(character.kind === 'character' && character.detail, 'ultra');
  assert.equal(character.kind === 'character' && character.assetRole, 'prop');
  assert.equal(character.kind === 'character' && character.heightM, 0.05);
  for (const heightM of [0.04, 5.01, Number.NaN]) {
    const bad = { ...base, kind: 'character', heightM };
    assert.equal(LibraryAssetSchema.safeParse(bad).success, false);
  }
  assert.equal(LibraryAssetSchema.safeParse({ ...base, kind: 'character', assetRole: 'robot' }).success, false);
  assert.equal(LibraryAssetSchema.safeParse({
    ...base, kind: 'scene', model: 'city', description: '夜色高架与灯带', detail: 'high',
  }).success, true);
  assert.equal(LibraryAssetSchema.safeParse({ ...base, kind: 'character', heightM: 5 }).success, true);
});

function mockChat(replies: Array<{ toolArgs?: object; content?: string; model?: string }>) {
  const posts: Array<Record<string, unknown>> = [];
  let index = 0;
  const original = https.request;
  https.request = ((_url: string, _opts: object, respond: (arg: object) => void) => ({
    on() {},
    end(payload: string) {
      posts.push(JSON.parse(payload) as Record<string, unknown>);
      const reply = replies[index++]!;
      const message = reply.toolArgs
        ? { tool_calls: [{ type: 'function', function: { name: 'build_model', arguments: JSON.stringify(reply.toolArgs) } }] }
        : { content: reply.content ?? '' };
      const data = {
        model: reply.model ?? V5_MODELS.code,
        usage: { total_tokens: 99 },
        choices: [{ finish_reason: reply.toolArgs ? 'tool_calls' : 'stop', message }],
      };
      respond({
        statusCode: 200,
        headers: {},
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(data)); },
      });
    },
  })) as unknown as typeof https.request;
  return { posts, restore: () => { https.request = original; } };
}

async function makeRoot(t: { after: (fn: () => Promise<void>) => void }, providerAccess: unknown[]) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-detail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: providerAccess[0] ?? 'mcode', profiles: {}, minimaxKey: 'sk-not-real-test',
  }));
  return root;
}

test('建模输出容错归一化：别名、字符串数值、缺省朝向、对象向量与多余字段', () => {
  const raw = {
    note: 'ignore me',
    parts: [
      {
        name: '主墙', shape: 'cube', color: '#ABC', size: 2, material: 'steel', role: 'screen',
        bevel: '0.02', description: 'extra field',
      },
      {
        name: '  ', shape: 'revolve', color: '#334455', position: { x: 0, y: 1, z: 0 },
        rotation: '[0,0,0]', size: ['0.5', '1', '0.5'], material: 'anodized', emissive: '#0ff',
        profile: [{ r: 0, y: 0 }, { r: 1, y: 0.5 }, { r: 0, y: 1 }],
      },
      {
        name: '超长名称'.repeat(20), shape: 'mystery', color: 'red', position: [0, 0],
        size: [1, 2, 3], rotation: [0, 0, 0], polarCount: '999', metalness: 5, roughness: '-1',
      },
    ],
  };
  const normalized = normalizeModelOutput(raw, { hasBase: false }) as { parts: Array<Record<string, unknown>> };
  assert.equal(normalized.parts.length, 3);
  const [wall, body, odd] = normalized.parts;
  assert.equal(wall!.shape, 'box');
  assert.equal(wall!.color, '#aabbcc');
  assert.deepEqual(wall!.rotation, [0, 0, 0]);
  assert.deepEqual(wall!.position, [0, 0, 0]);
  assert.deepEqual(wall!.size, [2, 2, 2]);
  assert.equal(wall!.material, 'cnc_steel');
  assert.equal(wall!.role, 'video_screen');
  assert.equal(wall!.bevel, 0.02);
  assert.equal('description' in wall!, false);
  assert.equal(body!.shape, 'lathe');
  assert.deepEqual(body!.position, [0, 1, 0]);
  assert.deepEqual(body!.size, [0.5, 1, 0.5]);
  assert.equal(body!.material, 'anodized_metal');
  assert.equal(body!.emissive, '#00ffff');
  assert.deepEqual(body!.profile, [[0, 0], [1, 0.5], [0, 1]]);
  assert.ok(Array.from(odd!.name as string).length <= 32);
  assert.equal(odd!.shape, 'box');
  assert.equal(odd!.color, '#8a94a0');
  assert.deepEqual(odd!.position, [0, 0, 0]);
  assert.equal(odd!.polarCount, 48);
  assert.equal(odd!.metalness, 1);
  assert.equal(odd!.roughness, 0);
  assert.equal(normalizeModelOutput({ base: { script: 'x' } }, { hasBase: true }), undefined);
  const editBase = normalizeModelOutput(
    { base: { nodes: [{ node: 1, hidden: true }] }, parts: [{ name: 'a', shape: 'box', color: '#ffffff', size: [1, 1, 1] }] },
    { hasBase: true },
  );
  assert.deepEqual(editBase?.base, { nodes: [{ node: 1, hidden: true }] });
  assert.equal(normalizeModelOutput({ parts: [{ name: 'a', shape: 'box', color: '#ffffff', size: [1, 1, 1] }] }, { hasBase: true })?.base, undefined);
  assert.equal(normalizeModelOutput([{ name: 'b', shape: 'box', color: '#ffffff', size: [1, 1, 1] }], { hasBase: false })?.parts instanceof Array, true);
  const duplicate = normalizeModelOutput({
    parts: [
      { name: '重复件', shape: 'box', color: '#ffffff', position: [0, 0.5, 0], rotation: [0, 0, 0], size: [1, 1, 1] },
      { name: '重复件', shape: 'cube', color: '#fff', position: [0, 0.5, 0], rotation: [0, 0, 0], size: [1, 1, 1] },
    ],
  }, { hasBase: false }) as { parts: Array<Record<string, unknown>> };
  assert.equal(duplicate.parts.length, 1, '完全重复的冗余部件只保留一份');
});

test('model.generate.one：四档精细指标透传、非规范字段容错与 review:false 不追加审查', async (t) => {
  const root = await makeRoot(t, ['mcode']);
  const mock = mockChat([
    {
      toolArgs: {
        parts: [{
          name: '主舞台', shape: 'roundedbox', color: '#2A3444', size: '4',
          metalness: '0.8', material: 'wood', role: 'lamp', extra: true,
        }],
      },
    },
  ]);
  t.after(() => mock.restore());
  const projectId = randomUUID();
  const result = await generateModel({
    projectId, prompt: '搭建一个通用木质小舞台', detail: 'ultra', subject: 'scene', review: false,
  }, root, signal);
  assert.equal(mock.posts.length, 1);
  const part = result.parts[0]!;
  assert.equal(part.name, '主舞台');
  assert.equal(part.shape, 'rounded_box');
  assert.deepEqual(part.size, [4, 4, 4]);
  assert.equal(part.color, '#2a3444');
  assert.equal(part.material, 'wood');
  assert.deepEqual(part.rotation, [0, 0, 0]);
  const payload = mock.posts[0]!;
  assert.equal(payload.tools !== undefined, true);
  const system = (payload.messages as Array<{ role: string; content: string }>)[0]!.content;
  assert.match(system, /精细度 ultra/);
  assert.match(system, /可编辑层级/);
  assert.match(system, /本次题材：scene/);
  assert.match(system, /水平地面/);
  assert.match(system, /演员动线/);
  assert.match(system, /严禁用单块平面薄板/);
});

test('model.generate.one：referenceImageId 安全校验后作为 JPEG 图像发给 M4，无工具调用也能解析 JSON', async (t) => {
  const root = await makeRoot(t, ['mcode']);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const id = createHash('sha256').update(jpeg).digest('hex');
  await mkdir(join(root, 'media'), { recursive: true });
  await writeFile(join(root, 'media', `${id}.jpg`), jpeg);
  const content = '```json\n' + JSON.stringify({
    parts: [{
      name: '咖啡杯', shape: 'lathe', color: '#d8cfc2', position: [0, 0.5, 0], size: [0.4, 1, 0.4],
      rotation: [0, 0, 0], material: 'piano_lacquer',
    }],
  }) + '\n```';
  const mock = mockChat([{ content }]);
  t.after(() => mock.restore());
  const projectId = randomUUID();
  const result = await generateModel({
    projectId, prompt: '按参考图做一个通用产品', referenceImageId: id, detail: 'high', subject: 'prop', review: false,
  }, root, signal);
  assert.equal(result.parts[0]!.shape, 'lathe');
  assert.equal(result.parts[0]!.name, '咖啡杯');
  assert.equal(mock.posts.length, 1);
  const payload = mock.posts[0]!;
  assert.equal(payload.tools, undefined);
  const messages = payload.messages as Array<{ role: string; content: unknown }>;
  const system = String(messages[0]!.content);
  assert.match(system, /参考图/);
  assert.match(system, /纯 JSON/);
  assert.match(system, /精细度 high/);
  assert.match(system, /首发参考图绑定设计任务/);
  assert.match(system, /避免未见即编造结构/);
  const user = messages[1]!.content as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(user));
  const image = user.find((item) => item.type === 'image_url') as { image_url?: { url?: string } } | undefined;
  assert.equal(image?.image_url?.url, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
  const textItem = user.find((item) => item.type === 'text') as { text?: string } | undefined;
  const designTask = JSON.parse(String(textItem?.text ?? '{}')) as Record<string, unknown>;
  assert.equal(designTask.designBasis, 'reference_image_bound_to_initial_design_task');
  assert.equal(designTask.referenceAttached, true);
  assert.match(String(designTask.referenceRule), /参考图未见且任务未要求的结构不得编造/);
  assert.doesNotMatch(JSON.stringify(payload), /sk-not-real-test/);

  const before = mock.posts.length;
  await assert.rejects(generateModel({
    projectId, prompt: '按参考图做产品', referenceImageId: 'a'.repeat(64), subject: 'prop',
  }, root, signal), { code: 'BAD_REQUEST' });
  const wrong = createHash('sha256').update('other').digest('hex');
  await writeFile(join(root, 'media', `${wrong}.jpg`), jpeg);
  await assert.rejects(generateModel({
    projectId, prompt: '按参考图做产品', referenceImageId: wrong, subject: 'prop',
  }, root, signal), { code: 'BAD_REQUEST' });
  await assert.rejects(generateModel({
    projectId, prompt: 'x', referenceImageId: 'not-a-sha256', subject: 'prop',
  }, root, signal), { code: 'BAD_REQUEST' });
  await assert.rejects(generateModel({
    projectId, prompt: 'x', detail: 'extreme', subject: 'prop',
  }, root, signal), { code: 'BAD_REQUEST' });
  assert.equal(mock.posts.length, before);
});

test('model.generate.one：参考图输出被截断时抢救 parts 中已闭合部件，避免手动重试', async (t) => {
  const root = await makeRoot(t, ['mcode']);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const id = createHash('sha256').update(jpeg).digest('hex');
  await mkdir(join(root, 'media'), { recursive: true });
  await writeFile(join(root, 'media', `${id}.jpg`), jpeg);
  const shell = JSON.stringify({
    name: '外壳', shape: 'lathe', color: '#f2f0e6', position: [0, 0.24, 0], size: [1, 1, 1], rotation: [0, 0, 0],
    profile: [[0, 0], [0.2, 0], [0.2, 0.3], [0, 0.3]],
  });
  const wheel = JSON.stringify({
    name: '轮组', shape: 'cylinder', color: '#1b1d1f', position: [0.3, 0.12, 0], size: [0.24, 0.08, 0.24], rotation: [0, 0, 90], role: 'rotor',
  });
  const content = `{"parts":[${shell},${wheel},{"name":"半截部件","shape":"box","color":"#111111","posi`;
  const mock = mockChat([{ content }]);
  t.after(() => mock.restore());
  const projectId = randomUUID();
  const result = await generateModel({
    projectId, prompt: '按参考图做产品', referenceImageId: id, detail: 'medium', subject: 'prop', review: false,
  }, root, signal);
  assert.equal(mock.posts.length, 1, '截断抢救不追加任何付费调用');
  assert.deepEqual(result.parts.map((part) => part.name), ['外壳', '轮组']);
  assert.equal(result.parts[0]!.shape, 'lathe');
  assert.equal(result.parts[1]!.role, 'rotor');
});

function countTriangles(bytes: Buffer): { triangles: number; meshes: number } {
  const jsonLen = bytes.readUInt32LE(12);
  const doc = JSON.parse(bytes.toString('utf8', 20, 20 + jsonLen)) as {
    accessors?: Array<{ count?: number }>;
    meshes?: Array<{ primitives?: Array<{ indices?: number; attributes?: Record<string, number> }> }>;
    nodes?: Array<{ mesh?: number }>;
  };
  const accessors = doc.accessors ?? [];
  const meshes = doc.meshes ?? [];
  let triangles = 0;
  let meshNodes = 0;
  for (const node of doc.nodes ?? []) {
    if (node.mesh === undefined) continue;
    meshNodes += 1;
    for (const prim of meshes[node.mesh]?.primitives ?? []) {
      const accessorIndex = prim.indices ?? prim.attributes?.POSITION;
      const count = accessorIndex !== undefined ? accessors[accessorIndex]?.count ?? 0 : 0;
      triangles += Math.floor(count / 3);
    }
  }
  return { triangles, meshes: meshNodes };
}

const genericSpec = {
  parts: [
    {
      name: '场景地面', shape: 'box' as const, color: '#2c3440', position: [0, -0.1, 0] as [number, number, number],
      size: [10, 0.2, 10] as [number, number, number], rotation: [0, 0, 0] as [number, number, number], material: 'cobble' as const,
    },
    {
      name: '主体圆角', shape: 'rounded_box' as const, group: '主体', color: '#6a7888',
      position: [0, 1.2, 0] as [number, number, number], size: [2, 2, 1.4] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number], bevel: 0.1, material: 'wood' as const,
    },
    {
      name: '球顶', shape: 'sphere' as const, group: '主体', color: '#c9a97c',
      position: [0, 2.6, 0] as [number, number, number], size: [1, 1, 1] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number], material: 'champagne_gold' as const,
    },
    {
      name: '立柱', shape: 'cylinder' as const, group: '支撑', color: '#d4dde9',
      position: [1.6, 1, 0] as [number, number, number], size: [0.4, 2, 0.4] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number], material: 'cnc_steel' as const,
    },
    {
      name: '锥形罩', shape: 'cone' as const, group: '支撑', color: '#8a94a0',
      position: [-1.6, 2.2, 0] as [number, number, number], size: [0.8, 0.8, 0.8] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number], material: 'fabric' as const,
    },
    {
      name: '水平环', shape: 'torus' as const, group: '装饰', color: '#38e8ff',
      position: [0, 0.2, 0] as [number, number, number], size: [2.4, 2.4, 0.2] as [number, number, number],
      rotation: [90, 0, 0] as [number, number, number], material: 'metal' as const,
    },
    {
      name: '车削瓶身', shape: 'lathe' as const, group: '器物', color: '#8f6b4a',
      position: [-0.6, 0.5, 1.2] as [number, number, number], size: [0.6, 1, 0.6] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number], material: 'piano_lacquer' as const,
      profile: [[0, 0], [0.3, 0.05], [0.34, 0.4], [0.2, 0.85], [0, 1]] as Array<[number, number]>,
    },
    {
      name: '拉伸面板', shape: 'extrude' as const, group: '器物', color: '#9a6b4d',
      position: [0.7, 0.6, 1.2] as [number, number, number], size: [0.8, 0.8, 0.16] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number], material: 'wood' as const,
      profile: [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]] as Array<[number, number]>, bevel: 0.06,
    },
    {
      name: '弯管', shape: 'tube' as const, group: '器物', color: '#b8c2cf',
      position: [0, 1.2, 1.4] as [number, number, number], size: [0.6, 0.8, 0.6] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number], material: 'metal' as const,
      path: [[0, -0.5, 0], [0.2, 0, 0.1], [0, 0.5, 0]] as Array<[number, number, number]>, tubeRadius: 0.05,
    },
  ],
};

test('四档独立精细度实测三角数递增且 GLB 体积受控，未传 detail 与 medium 一致', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-detail-glb-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(buildScene({ name: '非法档位', detail: 'extreme' }, root, signal), { code: 'BAD_REQUEST' });

  const measure = async (detail?: 'low' | 'medium' | 'high' | 'ultra') => {
    const built = await buildThreeScene({
      root, name: '通用测试场景', spec: genericSpec, detail, signal,
    });
    const bytes = await readModel(root, built.src);
    assert.ok(validateGlb(bytes).length > 0);
    return { ...countTriangles(bytes), size: bytes.length };
  };
  const low = await measure('low');
  const medium = await measure('medium');
  const plain = await measure(undefined);
  const high = await measure('high');
  const ultra = await measure('ultra');
  assert.ok(low.triangles > 0);
  assert.ok(low.triangles < medium.triangles, `low ${low.triangles} < medium ${medium.triangles}`);
  assert.ok(medium.triangles < high.triangles, `medium ${medium.triangles} < high ${high.triangles}`);
  assert.ok(high.triangles < ultra.triangles, `high ${high.triangles} < ultra ${ultra.triangles}`);
  assert.ok(medium.triangles / low.triangles > 2, 'medium 几何密度显著高于 low');
  assert.ok(ultra.triangles / high.triangles > 1.5, 'ultra 几何密度显著高于 high');
  assert.equal(plain.triangles, medium.triangles, '未传 detail 维持原 medium 行为');
  assert.equal(plain.meshes, medium.meshes);
  assert.ok(ultra.size < 30 * 1024 * 1024, `ultra GLB 体积受控：${ultra.size}`);
  assert.ok(ultra.size > medium.size, 'ultra 纹理分辨率更高');
  console.log(`detail triangles: low=${low.triangles} medium=${medium.triangles} high=${high.triangles} ultra=${ultra.triangles}; bytes: low=${low.size} medium=${medium.size} high=${high.size} ultra=${ultra.size}`);
});
