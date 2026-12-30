import test from 'node:test';
import assert from 'node:assert/strict';
import { tools } from './tools.mjs';

const HEX = 'a'.repeat(64);
const UUID1 = '5a110000-0000-4000-8000-000000000001';
const UUID2 = '5a110000-0000-4000-8000-000000000002';

const SAMPLE_OUTFIT = {
  id: UUID1, name: '布衣', style: 'casual', texture: HEX, color: '#112233', trim: '#445566',
};
const SAMPLE_PLAN = {
  id: UUID2, name: '挥手', steps: [{ key: 'talk', from: 0, to: 100, seconds: 1, ease: 'linear' }],
};
const SAMPLE_PROJECT = {
  id: UUID1, name: '测试工程', revision: 0,
  shots: [{
    id: UUID2, frames: 120, art: 'type',
    draft: { title: '标题', caption: '正文' },
    choices: [{ title: '标题', caption: '正文', style: 'ink', accent: '' }],
    selected: 0,
    placed: { title: '标题', caption: '正文', style: 'ink', accent: '' },
  }],
};
const SAMPLE_MODEL = {
  id: UUID1, name: '小推车',
  spec: { parts: [{ name: '车身', shape: 'box', color: '#abcdef', position: [0, 0, 0], size: [1, 1, 1], rotation: [0, 0, 0] }] },
};
const SAMPLE_PACK = {
  version: 1, assets: [], models: [], audios: [],
};

const cases = [
  ['vmaker_workspace_list_all', 'workspace.list.all', {}, {}],
  ['vmaker_workspace_save_one', 'workspace.save.one', { revision: 2, item: { id: UUID1, name: '分组' } }, { revision: 2, item: { id: UUID1, name: '分组' } }],
  ['vmaker_workspace_delete_one', 'workspace.delete.one', { revision: 2, id: UUID1, confirm: true }, { revision: 2, id: UUID1 }],
  ['vmaker_project_list_all', 'project.list.all', {}, {}],
  ['vmaker_project_get_one', 'project.get.one', { id: UUID1 }, { id: UUID1 }],
  ['vmaker_project_import_check', 'project.import.check', { project: SAMPLE_PROJECT }, { project: SAMPLE_PROJECT }],
  ['vmaker_project_save_one', 'project.save.one', { project: SAMPLE_PROJECT }, { project: SAMPLE_PROJECT }],
  ['vmaker_project_delete_one', 'project.delete.one', { id: UUID1, confirm: true }, { id: UUID1 }],
  ['vmaker_demo_list_all', 'demo.list.all', {}, {}],
  ['vmaker_demo_get_one', 'demo.get.one', { id: UUID1 }, { id: UUID1 }],
  ['vmaker_library_list_all', 'library.list.all', {}, {}],
  ['vmaker_library_save_one', 'library.save.one', {
    revision: 3,
    asset: { id: UUID1, kind: 'character', name: '阿焰', color: '#e44035', model: 'rock', description: '测试人物' },
  }, {
    revision: 3,
    asset: { id: UUID1, kind: 'character', name: '阿焰', color: '#e44035', model: 'rock', description: '测试人物' },
  }],
  ['vmaker_library_delete_one', 'library.delete.one', { revision: 3, id: UUID1, confirm: true }, { revision: 3, id: UUID1 }],
  ['vmaker_audio_list_all', 'audio.list.all', {}, {}],
  ['vmaker_audio_save_one', 'audio.save.one', {
    revision: 1,
    asset: { id: UUID2, src: HEX, name: '配乐', kind: 'music', sourceFrames: 480, model: 'local' },
  }, {
    revision: 1,
    asset: { id: UUID2, src: HEX, name: '配乐', kind: 'music', sourceFrames: 480, model: 'local' },
  }],
  ['vmaker_audio_delete_one', 'audio.delete.one', { revision: 1, id: UUID2, confirm: true }, { revision: 1, id: UUID2 }],
  ['vmaker_parts_list_all', 'parts.list.all', {}, {}],
  ['vmaker_parts_save_one', 'parts.save.one', { revision: 1, kind: 'plan', asset: SAMPLE_PLAN }, { revision: 1, kind: 'plan', asset: SAMPLE_PLAN }],
  ['vmaker_parts_delete_one', 'parts.delete.one', { revision: 1, kind: 'plan', id: UUID2, confirm: true }, { revision: 1, kind: 'plan', id: UUID2 }],
  ['vmaker_model_list_all', 'model.list.all', {}, {}],
  ['vmaker_model_save_one', 'model.save.one', { revision: 4, asset: SAMPLE_MODEL }, { revision: 4, asset: SAMPLE_MODEL }],
  ['vmaker_model_delete_one', 'model.delete.one', { revision: 4, id: UUID1, confirm: true }, { revision: 4, id: UUID1 }],
  ['vmaker_model_repair_list', 'model.repair.list', { baseSrc: HEX, key: 'walk' }, { baseSrc: HEX, key: 'walk' }],
  ['vmaker_model_rig_one', 'model.rig.one', { src: HEX }, { src: HEX }],
  ['vmaker_model_replace_one', 'model.replace.one', { source: HEX, asset: SAMPLE_MODEL }, { source: HEX, asset: SAMPLE_MODEL }],
  ['vmaker_model_rerender_one', 'model.rerender.one', { source: HEX }, { source: HEX }],
  ['vmaker_model_inspect_one', 'model.inspect.one', { src: HEX, key: 'walk' }, { src: HEX, key: 'walk' }],
  ['vmaker_model_reconstruct_one', 'model.reconstruct.one', {
    engine: 'visual-hull', detail: 'medium', views: { sheet: HEX }, heightM: 1,
  }, {
    engine: 'visual-hull', detail: 'medium', views: { sheet: HEX }, heightM: 1,
  }],
  ['vmaker_model_reconstruct_status', 'model.reconstruct.status', {}, {}],
  ['vmaker_model_assembly_fit', 'model.assembly.fit', {
    name: '推车', views: { sheet: HEX }, heightM: 1, detail: 'medium', source: 'views',
  }, {
    name: '推车', views: { sheet: HEX }, heightM: 1, detail: 'medium', source: 'views',
  }],
  ['vmaker_model_industrial_audit', 'model.industrial.audit', { sheet: HEX, src: HEX, heightM: 1 }, { sheet: HEX, src: HEX, heightM: 1 }],
  ['vmaker_model_density_catalog', 'model.density.catalog', {}, {}],
  ['vmaker_model_density_lookup', 'model.density.lookup', {
    style: 'industrial', shell: 'plastic', form: 'rounded', detail: 'medium',
  }, {
    style: 'industrial', shell: 'plastic', form: 'rounded', detail: 'medium',
  }],
  ['vmaker_assets_series_clone', 'assets.series.clone', { sourceSeries: '系列A' }, { sourceSeries: '系列A' }],
  ['vmaker_assets_series_export', 'assets.series.export', { series: '系列A', includeFiles: false }, { series: '系列A', includeFiles: false }],
  ['vmaker_assets_series_import', 'assets.series.import', { pack: SAMPLE_PACK }, { pack: SAMPLE_PACK }],
  ['vmaker_scene_info', 'scene.info', { id: HEX, frame: 10 }, { id: HEX, frame: 10 }],
  ['vmaker_scene_preview', 'scene.preview', { id: HEX, frame: 10 }, { id: HEX, frame: 10 }],
  ['vmaker_scene_render', 'scene.render', { id: HEX, edits: [] }, { id: HEX, edits: [] }],
  ['vmaker_usage_list', 'usage.list', { projectId: UUID1 }, { projectId: UUID1 }],
  ['vmaker_usage_overview', 'usage.overview', {}, {}],
];

const byName = new Map(tools.map((tool) => [tool.name, tool]));

function fakeCtx(result = {}) {
  const calls = [];
  return {
    ctx: {
      base: 'http://127.0.0.1:5288',
      signal: new AbortController().signal,
      rpc: async (method, params = {}) => {
        calls.push({ method, params });
        return result;
      },
    },
    calls,
  };
}

const EXCLUDED_METHODS = [
  'provider.settings.get', 'provider.settings.save', 'music.settings.get', 'music.settings.save',
  'tripo.status', 'tripo.balance', 'tripo.create', 'tripo.create.image', 'tripo.rig', 'tripo.animate', 'tripo.task', 'tripo.download',
  'model.sculta.status', 'model.sculta.generate', 'model.sculta.eval', 'model.generate.one',
  'model.review.one', 'model.repair.one', 'model.lod.status', 'model.lod.build', 'model.density.experience',
  'character.design.one', 'character.study.one', 'character.build.one', 'character.plan.one', 'character.outfit.one', 'character.fit.one',
  'scene.design.one', 'scene.build.one', 'scene.suggest',
  'media.render.mp4', 'media.render.cancel', 'media.music.generate', 'media.ai.status',
  'film.create', 'publish.create', 'team.create',
];

test('工具集合为严格白名单，结构完整且命名符合 vmaker_ 前缀', () => {
  assert.equal(tools.length, cases.length);
  assert.deepEqual(new Set(tools.map((tool) => tool.name)), new Set(cases.map((item) => item[0])));
  assert.equal(byName.size, tools.length);
  for (const tool of tools) {
    assert.deepEqual(Object.keys(tool).sort(), ['annotations', 'description', 'inputSchema', 'name', 'run'].sort());
    assert.match(tool.name, /^vmaker_[a-z0-9_]+$/);
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 10);
    assert.ok(/返回/.test(tool.description), tool.name + ' 说明应包含返回形状');
    const schema = tool.inputSchema;
    assert.equal(schema.type, 'object', tool.name);
    assert.equal(typeof schema.properties, 'object', tool.name);
    assert.ok(Array.isArray(schema.required), tool.name);
    assert.equal(schema.additionalProperties, false, tool.name);
    for (const key of schema.required) assert.ok(Object.hasOwn(schema.properties, key), tool.name + ' required 未定义属性 ' + key);
    for (const forbidden of ['method', 'params', 'url', 'path', 'command', 'script', 'rpc']) {
      assert.equal(Object.hasOwn(schema.properties, forbidden), false, tool.name + ' 不应接受任意 ' + forbidden);
    }
    for (const key of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) {
      assert.equal(typeof tool.annotations[key], 'boolean', tool.name + ' annotations.' + key);
    }
    assert.equal(tool.annotations.openWorldHint, false);
    assert.equal(tool.annotations.readOnlyHint && tool.annotations.destructiveHint, false, tool.name);
    for (const key of Object.keys(schema.properties)) {
      if (key !== 'confirm') assert.equal(schema.properties[key].type !== undefined || schema.properties[key].oneOf !== undefined || schema.properties[key].description !== undefined, true);
    }
  }
});

test('每个工具映射到正确的本机 RPC 方法', async () => {
  for (const [name, method, args] of cases) {
    const tool = byName.get(name);
    assert.ok(tool, name);
    assert.equal(name, 'vmaker_' + method.replaceAll('.', '_'));
    const { ctx, calls } = fakeCtx({ ok: true });
    const result = await tool.run(args, ctx);
    assert.deepEqual(result, { ok: true });
    assert.equal(calls.length, 1, name);
    assert.equal(calls[0].method, method, name);
    assert.equal(Object.hasOwn(calls[0].params, 'confirm'), false, name + ' 不应转发 confirm');
  }
});

test('转发参数精确匹配各 RPC 约定且不夹带多余字段', async () => {
  for (const [name, , args, expected] of cases) {
    const { ctx, calls } = fakeCtx({});
    await byName.get(name).run(args, ctx);
    assert.deepEqual(calls[0].params, expected, name);
  }
});

test('白名单不包含任何被排除的高风险或付费方法，也无任意 RPC 转发工具', async () => {
  const invoked = new Set();
  for (const [name, , args] of cases) {
    const { ctx, calls } = fakeCtx({});
    await byName.get(name).run(args, ctx);
    invoked.add(calls[0].method);
  }
  for (const method of EXCLUDED_METHODS) assert.equal(invoked.has(method), false, '不应映射 ' + method);
  for (const method of invoked) {
    assert.equal(
      /^(provider\.settings|music\.settings|tripo|model\.sculta|model\.generate|model\.review|model\.repair\.one|model\.lod|film\.|publish\.|team\.|media\.|character\.|scene\.(design|build|suggest))/.test(method),
      false,
      '不应包含 ' + method,
    );
  }
  assert.equal(tools.some((tool) => /(^|_)rpc($|_)|forward/.test(tool.name)), false);
  assert.equal(tools.some((tool) => tool.name.includes('media_render') || tool.name === 'vmaker_render'), false);
  assert.equal(invoked.has('model.density.experience'), false);
  assert.equal(invoked.has('model.lod.status'), false);
  assert.equal(invoked.has('model.lod.build'), false);
});

test('所有删除工具必须显式 confirm:true，且 confirm 不转发给服务端', async () => {
  const deletes = cases.filter(([name]) => name.endsWith('_delete_one'));
  assert.equal(deletes.length, 6);
  for (const [name, , args] of deletes) {
    const tool = byName.get(name);
    assert.ok(tool.inputSchema.required.includes('confirm'), name);
    assert.equal(tool.inputSchema.properties.confirm.const, true, name);
    assert.equal(tool.annotations.destructiveHint, true, name);
    assert.equal(tool.annotations.readOnlyHint, false, name);
    const withoutConfirm = { ...args };
    delete withoutConfirm.confirm;
    const { ctx, calls } = fakeCtx({});
    await assert.rejects(() => tool.run(withoutConfirm, ctx), /confirm: true/, name);
    assert.equal(calls.length, 0, name + ' 缺少确认时不应发起 RPC');
    const falseConfirm = { ...withoutConfirm, confirm: false };
    const ctx2 = fakeCtx({}).ctx;
    await assert.rejects(() => tool.run(falseConfirm, ctx2), /confirm: true/, name);
    const ok = fakeCtx({});
    await tool.run(args, ok.ctx);
    assert.equal(ok.calls.length, 1);
    assert.equal(Object.hasOwn(ok.calls[0].params, 'confirm'), false, name);
    if (Object.hasOwn(withoutConfirm, 'revision')) {
      assert.equal(ok.calls[0].params.revision, withoutConfirm.revision, name + ' 保留 revision');
    }
  }
});

test('保存/覆盖工具保留 revision 并标记覆盖风险', () => {
  for (const [name] of cases) {
    if (!name.endsWith('_save_one')) continue;
    const tool = byName.get(name);
    assert.equal(tool.annotations.readOnlyHint, false, name);
    assert.equal(tool.annotations.destructiveHint, true, name);
    if (name === 'vmaker_project_save_one') {
      assert.ok(tool.inputSchema.required.includes('project'), name);
      assert.equal(tool.inputSchema.properties.project.properties.revision.type, 'integer', name);
      assert.equal(tool.inputSchema.properties.project.required.includes('revision'), true, name);
      continue;
    }
    assert.ok(tool.inputSchema.required.includes('revision'), name);
    assert.equal(tool.inputSchema.properties.revision.type, 'integer', name);
  }
});

test('列表与只读查询工具标记 readOnlyHint 且无参数工具拒绝未知输入由服务端/契约约束', async () => {
  for (const name of [
    'vmaker_workspace_list_all', 'vmaker_project_list_all', 'vmaker_project_get_one', 'vmaker_project_import_check',
    'vmaker_library_list_all', 'vmaker_audio_list_all', 'vmaker_parts_list_all', 'vmaker_model_list_all',
    'vmaker_model_repair_list', 'vmaker_model_inspect_one', 'vmaker_model_reconstruct_status',
    'vmaker_model_industrial_audit', 'vmaker_model_density_catalog', 'vmaker_model_density_lookup',
    'vmaker_assets_series_export', 'vmaker_scene_info', 'vmaker_scene_preview',
    'vmaker_usage_list', 'vmaker_usage_overview',
  ]) {
    assert.equal(byName.get(name).annotations.readOnlyHint, true, name);
    assert.equal(byName.get(name).annotations.destructiveHint, false, name);
  }
  for (const name of ['vmaker_workspace_list_all', 'vmaker_demo_list_all', 'vmaker_library_list_all', 'vmaker_audio_list_all', 'vmaker_parts_list_all', 'vmaker_model_list_all', 'vmaker_model_reconstruct_status', 'vmaker_model_density_catalog', 'vmaker_usage_overview']) {
    const schema = byName.get(name).inputSchema;
    assert.deepEqual(schema.properties, {}, name);
    assert.deepEqual(schema.required, [], name);
  }
});

test('project.list.all 仅在 detailed 为 true 时传 detailed', async () => {
  const tool = byName.get('vmaker_project_list_all');
  const a = fakeCtx({});
  await tool.run({ detailed: false }, a.ctx);
  assert.deepEqual(a.calls[0].params, {});
  const b = fakeCtx({});
  await tool.run({ detailed: true }, b.ctx);
  assert.deepEqual(b.calls[0].params, { detailed: true });
});

test('工具自有语义校验拒绝无效组合且不发起 RPC', async () => {
  const clone = byName.get('vmaker_assets_series_clone');
  const c1 = fakeCtx({});
  await assert.rejects(() => clone.run({}, c1.ctx), /sourceSeries/);
  assert.equal(c1.calls.length, 0);
  const c2 = fakeCtx({});
  await clone.run({ targetSeries: null, assetIds: [UUID1] }, c2.ctx);
  assert.deepEqual(c2.calls[0].params, { targetSeries: null, assetIds: [UUID1] });

  const reconstruct = byName.get('vmaker_model_reconstruct_one');
  const r1 = fakeCtx({});
  await assert.rejects(() => reconstruct.run({ engine: 'visual-hull', detail: 'medium', views: { front: HEX, left: HEX, back: HEX } }, r1.ctx), /views/);
  assert.equal(r1.calls.length, 0);

  const assembly = byName.get('vmaker_model_assembly_fit');
  const base = { name: '推车', views: { sheet: HEX }, heightM: 1, detail: 'medium' };
  for (const [bad, pattern] of [
    [{ ...base }, /spec/],
    [{ ...base, spec: SAMPLE_MODEL.spec, source: 'views' }, /不能同时/],
    [{ ...base, source: 'views', densityDesign: { style: 'a', shell: 'b', form: 'c', gloss: 'auto', color: 'auto' } }, /^$/],
  ]) {
    const f = fakeCtx({});
    if (pattern.source === '^$') {
      await assembly.run(bad, f.ctx);
      assert.deepEqual(Object.keys(f.calls[0].params).sort(), ['densityDesign', 'detail', 'heightM', 'name', 'source', 'views'].sort());
    } else {
      await assert.rejects(() => assembly.run(bad, f.ctx), pattern);
      assert.equal(f.calls.length, 0);
    }
  }
  const specCtx = fakeCtx({});
  await assembly.run({ ...base, spec: SAMPLE_MODEL.spec }, specCtx.ctx);
  assert.equal(Object.hasOwn(specCtx.calls[0].params, 'densityDesign'), false);
  assert.equal(Object.hasOwn(specCtx.calls[0].params, 'source'), false);
  const specWithDensity = fakeCtx({});
  await assert.rejects(() => assembly.run({
    ...base, spec: SAMPLE_MODEL.spec, densityDesign: { style: 'a', shell: 'b', form: 'c', gloss: 'auto', color: 'auto' },
  }, specWithDensity.ctx), /spec 分支/);

  const render = byName.get('vmaker_scene_render');
  const s1 = fakeCtx({});
  await assert.rejects(() => render.run({ id: HEX }, s1.ctx), /edits/);
  assert.equal(s1.calls.length, 0);

  const imp = byName.get('vmaker_assets_series_import');
  const i1 = fakeCtx({});
  await assert.rejects(() => imp.run({ pack: [] }, i1.ctx), /pack/);
  assert.equal(i1.calls.length, 0);

  const replace = byName.get('vmaker_model_replace_one');
  const p1 = fakeCtx({});
  await replace.run({ source: HEX, asset: SAMPLE_MODEL, omit: [2, 3] }, p1.ctx);
  assert.deepEqual(p1.calls[0].params, { source: HEX, asset: SAMPLE_MODEL, omit: [2, 3] });
});

test('拒绝危险键与非对象参数', async () => {
  const tool = byName.get('vmaker_workspace_save_one');
  const bad = JSON.parse('{"revision":1,"item":{"id":"' + UUID1 + '","name":"x","__proto__":{"polluted":true}}}');
  const { ctx, calls } = fakeCtx({});
  await assert.rejects(() => tool.run(bad, ctx), /不允许的键/);
  assert.equal(calls.length, 0);
  await assert.rejects(() => tool.run(JSON.parse('{"revision":1,"item":{"id":"x","constructor":{}}}'), fakeCtx({}).ctx), /不允许的键/);
  await assert.rejects(() => tool.run(JSON.parse('{"revision":1,"prototype":{}}'), fakeCtx({}).ctx), /不允许的键/);
  await assert.rejects(() => tool.run([], fakeCtx({}).ctx), /JSON 对象/);
  await assert.rejects(() => tool.run(null, fakeCtx({}).ctx), /JSON 对象/);
  const cyclic = { item: {} };
  cyclic.item.self = cyclic;
  await assert.rejects(() => tool.run({ revision: 1, item: cyclic }, fakeCtx({}).ctx), /循环引用/);
  await assert.rejects(() => byName.get('vmaker_project_get_one').run({ id: UUID1 }, {}), /RPC/);
});

test('输出与错误脱敏：不泄露系统绝对路径和密钥，保留 base64 与大字符串', async () => {
  const tool = byName.get('vmaker_project_get_one');
  const longBase64 = 'A'.repeat(5000) + '/home/inside/base64';
  const fakeKey = 'sk-' + 'x'.repeat(16);
  const fakeJwt = 'eyJ' + 'abcdefghijk' + '.abcdefghijkl.abcdefghij';
  const fakeBearer = 'Bearer ' + 'abc.def-123';
  const fakeConfig = 'api_key=' + 'supersecret';
  const { ctx } = fakeCtx({
    message: '读取 /home/fixture/.vmaker/v5/projects/x.json 失败',
    win: 'C:\\Users\\fixture\\secret\\a.txt',
    url: 'file:///tmp/secret.json',
    bearer: fakeBearer,
    key: fakeKey,
    jwt: fakeJwt,
    config: fakeConfig,
    relative: '/exports/abc.mp4',
    base64: '/home/fixture/keep-me',
    long: longBase64,
    nested: { list: ['/var/lib/vmaker/data'] },
  });
  const result = await tool.run({ id: UUID1 }, ctx);
  const { base64: rawBase64, long: rawLong, ...sanitized } = result;
  const text = JSON.stringify(sanitized);
  assert.equal(text.includes('/home/fixture'), false);
  assert.equal(text.includes('Users'), false);
  assert.equal(text.includes('file:///tmp'), false);
  assert.equal(text.includes(fakeBearer), false);
  assert.equal(text.includes(fakeKey), false);
  assert.equal(text.includes(fakeJwt), false);
  assert.equal(text.includes(fakeConfig), false);
  assert.equal(text.includes('supersecret'), false);
  assert.equal(text.includes('/var/lib'), false);
  assert.equal(result.win, '[本机路径已省略]');
  assert.equal(result.relative, '/exports/abc.mp4');
  assert.equal(rawBase64, '/home/fixture/keep-me');
  assert.equal(rawLong, longBase64);
  assert.equal(result.message, '读取 [本机路径已省略] 失败');

  const leakKey = 'sk-' + 'secret12345';
  const leakBearer = 'Bearer ' + 'tok123';
  const leakConfig = 'api_key=' + 'abc123';
  const failing = {
    base: 'http://127.0.0.1:5288',
    signal: new AbortController().signal,
    rpc: async () => {
      const err = new Error('本机错误 /home/fixture/secret.txt ' + leakConfig + ' ' + leakBearer + ' ' + leakKey);
      err.code = 'BAD_REQUEST';
      throw err;
    },
  };
  await assert.rejects(
    () => tool.run({ id: UUID1 }, failing),
    (err) => {
      assert.equal(err.code, 'BAD_REQUEST');
      assert.equal(err.message.includes('/home/fixture'), false);
      assert.equal(err.message.includes(leakKey), false);
      assert.equal(err.message.includes(leakBearer), false);
      assert.equal(err.message.includes('abc123'), false);
      return true;
    },
  );
});

test('长字段与 base64 仅脱敏 sk-vmk 令牌，保持合法 base64 与普通大字符串不变', async () => {
  const tool = byName.get('vmaker_project_get_one');
  const previous = process.env.VMAKER_MCP_TOKEN;
  const current = 'sk-vmk-' + '0'.repeat(16);
  process.env.VMAKER_MCP_TOKEN = current;
  try {
    const fakeToken = 'sk-vmk-' + 'f'.repeat(16);
    const prefix = '前'.repeat(2100);
    const plainLong = '普通大字符串'.repeat(800);
    const legitBase64 = 'QUJD'.repeat(1200);
    const { ctx } = fakeCtx({
      longText: prefix + '紧邻' + fakeToken + '后缀' + current + '结尾',
      base64: 'A'.repeat(4500) + 'x' + fakeToken + 'y',
      legitBase64,
      plainLong,
    });
    const result = await tool.run({ id: UUID1 }, ctx);
    assert.equal(result.longText, prefix + '紧邻***后缀***结尾');
    assert.equal(result.base64, 'A'.repeat(4500) + 'x***y');
    assert.equal(result.legitBase64, legitBase64);
    assert.equal(result.plainLong, plainLong);
    const raw = JSON.stringify(result);
    assert.equal(raw.includes('sk-vmk-'), false);
    assert.equal(raw.includes(fakeToken), false);
    assert.equal(raw.includes(current), false);
  } finally {
    if (previous === undefined) delete process.env.VMAKER_MCP_TOKEN;
    else process.env.VMAKER_MCP_TOKEN = previous;
  }
});
