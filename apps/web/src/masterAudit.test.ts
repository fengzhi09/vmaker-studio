import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MASTER_PROFILES as SHARED_MASTER_PROFILES, type LibraryAsset } from '@vmaker/shared';
import {
  AUDIT_STATUS_LABELS, MASTER_PROFILES, assetReferenceImage, auditModelUrl, canAuditAsset,
  extractAssetMasterAudits, formatLength, formatMeters, loadGlbAudit, masterAuditGaps, normalizeLevel,
  normalizeMasterAudit, parseGlbAudit, profileSummary, profileTableRows, readAuditGlbResponse, vertexBandText,
} from './masterAudit';

const DIGEST = 'a'.repeat(64);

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

function positionBuffer(positions: number[][], indices: number[]): { bin: Uint8Array; json: Record<string, unknown> } {
  const pos = new Float32Array(positions.flat());
  const idx = new Uint16Array(indices);
  const posBytes = new Uint8Array(pos.buffer);
  const idxBytes = new Uint8Array(idx.buffer);
  const bin = new Uint8Array(posBytes.length + idxBytes.length);
  bin.set(posBytes, 0);
  bin.set(idxBytes, posBytes.length);
  const mins = [0, 1, 2].map(i => Math.min(...positions.map(p => p[i]!)));
  const maxs = [0, 1, 2].map(i => Math.max(...positions.map(p => p[i]!)));
  return {
    bin,
    json: {
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: posBytes.length },
        { buffer: 0, byteOffset: posBytes.length, byteLength: idxBytes.length },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: positions.length, type: 'VEC3', min: mins, max: maxs },
        { bufferView: 1, componentType: 5123, count: indices.length, type: 'SCALAR' },
      ],
    },
  };
}

function bodyOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

const tetra = [[0, 0, 0], [1, 0, 0], [0, 2, 0], [0, 0, 3]];
const tetraIndices = [0, 1, 2, 0, 2, 3];

function fixtureGlb(options: { audit?: unknown; rotate?: boolean; meshName?: string } = {}): Uint8Array {
  const { bin, json } = positionBuffer(tetra, tetraIndices);
  return makeGlb({
    ...json,
    scenes: [{ nodes: [0] }],
    nodes: [{
      name: '外壳节点',
      mesh: 0,
      translation: [10, 0, 0],
      ...(options.rotate ? { rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] } : { scale: [2, 1, 1] }),
    }],
    meshes: [{
      name: options.meshName ?? '外壳',
      primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }],
      ...(options.audit !== undefined ? { extras: { masterAudit: options.audit } } : {}),
    }],
  }, bin);
}

const samplePartAudit = (verdict: 'pass' | 'not_met' = 'pass') => ({
  schema: 'vmaker.masterAudit.part.v1',
  targetLevel: 'high',
  target: { chordRatio: 5000, angleDeg: 30, sceneFeatureMm: 20, minVertices: 20000, chordLimitM: 0.00005 },
  shape: 'cylinder',
  design: { diagonalM: 0.25, basis: 'design-dimensions' },
  checks: {},
  actual: {
    maxDirectionalChordErrorM: verdict === 'pass' ? 0.00002 : 0.00008,
    maxSurfaceErrorM: verdict === 'pass' ? 0.00003 : 0.00008,
    maxTurnAngleDeg: 22.5,
    chordPass: verdict === 'pass',
    anglePass: true,
    pass: verdict === 'pass',
  },
  verdict,
  failures: verdict === 'pass' ? [] : ['圆周: 弦高 0.00008m > 有效上限 0.00005m'],
  unverified: [{
    item: 'design-silhouette-proportions-materials',
    reason: '缺少参考设计图/设计基准；未核验设计比例、轮廓、部件齐全与材质分区',
  }],
  evidence: ['designBasis=design-dimensions; D=0.25m; chordLimit=D/5000=0.00005m; angleLimit=30°'],
});

test('ADR-006 四档门槛直接使用共享 MASTER_PROFILES，并转化为中文目标', () => {
  assert.equal(MASTER_PROFILES, SHARED_MASTER_PROFILES);
  assert.equal(MASTER_PROFILES.low.chordRatio, 600);
  assert.equal(MASTER_PROFILES.medium.chordRatio, 2000);
  assert.equal(MASTER_PROFILES.high.chordRatio, 5000);
  assert.equal(MASTER_PROFILES.ultra.chordRatio, 10000);
  assert.deepEqual(['low', 'medium', 'high', 'ultra'].map(level => MASTER_PROFILES[level as keyof typeof MASTER_PROFILES].angleDeg), [40, 40, 30, 20]);
  assert.deepEqual(['low', 'medium', 'high', 'ultra'].map(level => MASTER_PROFILES[level as keyof typeof MASTER_PROFILES].sceneFeatureMm), [200, 50, 20, 10]);
  assert.equal(MASTER_PROFILES.medium.minVertices, 10000);
  assert.equal(MASTER_PROFILES.high.minVertices, 20000);
  assert.equal(MASTER_PROFILES.ultra.minVertices, 40000);

  const high = profileSummary('high');
  assert.match(high.surface, /D\/5,000/);
  assert.match(high.surface, /30°/);
  assert.match(high.scene, /20 mm/);
  assert.match(high.character, /20,000 至不足 40,000/);
  assert.match(high.character, /源拓扑/);
  assert.equal(profileTableRows().length, 4);

  assert.equal(formatLength(0.00003534), '0.03534 mm');
  assert.equal(formatLength(0.25), '250 mm');
  assert.equal(vertexBandText(0, 9999), '少于 10,000');
  assert.equal(vertexBandText(20000, 39999), '20,000 至不足 40,000');
  assert.equal(vertexBandText(40000, null), '40,000 及以上');
});

test('模型摘要校验拒绝路径穿越，只有带合法 modelSrc 的角色/场景提供入口', () => {
  assert.equal(auditModelUrl(DIGEST), '/models/' + DIGEST + '.glb');
  assert.equal(auditModelUrl('../secret'), undefined);
  assert.equal(auditModelUrl('A'.repeat(64)), undefined);
  assert.equal(auditModelUrl(undefined), undefined);
  const character = {
    id: '11111111-1111-4111-8111-111111111111', kind: 'character', name: '角色', color: '#ffffff',
    description: '描述', model: 'rock', modelSrc: DIGEST,
  } as LibraryAsset;
  assert.equal(canAuditAsset(character), true);
  assert.equal(canAuditAsset({ ...character, modelSrc: undefined } as LibraryAsset), false);
  assert.equal(canAuditAsset({
    id: '22222222-2222-4222-8222-222222222222', kind: 'action', name: '动作', color: '#ffffff',
    description: '描述', model: 'pose',
  } as LibraryAsset), false);
});

test('只读 GLB 解析：每部件三角面、位置记录、轴对齐尺寸与 extras.masterAudit', () => {
  const audit = { target: 'high', verdict: 'fail', checks: [{ key: 'chord', status: 'fail' }] };
  const glb = parseGlbAudit(fixtureGlb({ audit }));
  assert.equal(glb.parts.length, 1);
  assert.equal(glb.parts[0]!.name, '外壳节点');
  assert.equal(glb.parts[0]!.triangles, 2);
  assert.equal(glb.parts[0]!.positionRecords, 4);
  assert.deepEqual(glb.parts[0]!.sizeM, [2, 2, 3]);
  assert.deepEqual(glb.sizeM, [2, 2, 3]);
  assert.equal(glb.dimensionsReliable, true);
  assert.equal(glb.triangles, 2);
  assert.equal(glb.positionRecords, 4);
  assert.equal(glb.meshCount, 1);
  assert.equal(glb.audits.length, 1);
  assert.deepEqual(glb.audits[0], audit);
  assert.deepEqual(glb.auditLabels, ['GLB 网格扩展记录 · 外壳']);
  assert.ok(glb.auditSources.some(source => /网格/.test(source)));
});

test('旋转节点走真实顶点世界包围盒，尺寸仍可靠', () => {
  const glb = parseGlbAudit(fixtureGlb({ rotate: true }));
  assert.equal(glb.dimensionsReliable, true);
  const size = glb.parts[0]!.sizeM!;
  assert.ok(Math.abs(size[0] - 3) < 1e-5, 'X ' + size[0]);
  assert.ok(Math.abs(size[1] - 2) < 1e-5, 'Y ' + size[1]);
  assert.ok(Math.abs(size[2] - 1) < 1e-5, 'Z ' + size[2]);
});

test('压缩/非浮点位置不冒充尺寸可靠', () => {
  const { bin, json } = positionBuffer(tetra, tetraIndices);
  const compressed = makeGlb({
    ...json,
    extensionsUsed: ['EXT_meshopt_compression'],
    scenes: [{ nodes: [0], extras: { masterAudit: { target: 'low', verdict: 'pass' } } }],
    nodes: [{ mesh: 0 }],
    meshes: [{ name: '压缩壳', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
  }, bin);
  const glb = parseGlbAudit(compressed);
  assert.equal(glb.parts[0]!.triangles, 2);
  assert.equal(glb.parts[0]!.positionRecords, 4);
  assert.equal(glb.dimensionsReliable, false);
  assert.equal(glb.parts[0]!.sizeM, undefined);
  assert.match(glb.dimensionNote ?? '', /压缩|量化/);
  assert.ok(glb.auditSources.some(source => /场景/.test(source)));

  const nonFloat = makeGlb({
    ...json,
    accessors: [
      { ...(json.accessors as Record<string, unknown>[])[0], componentType: 5123 },
      (json.accessors as Record<string, unknown>[])[1],
    ],
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ name: '半精度', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    extras: { masterAudit: { target: 'medium' } },
  }, bin);
  const parsed = parseGlbAudit(nonFloat);
  assert.equal(parsed.dimensionsReliable, false);
  assert.equal(parsed.parts[0]!.sizeM, undefined);
  assert.ok(parsed.auditSources.some(source => /根/.test(source)));
});

test('缓冲视图范围越界时不冒充尺寸可靠', () => {
  const { bin, json } = positionBuffer(tetra, tetraIndices);
  const rawViews = json.bufferViews as Record<string, unknown>[];
  const bufferViews = rawViews.map((view, index) => index === 0 ? { ...view, byteLength: 12 } : view);
  const glb = makeGlb({
    ...json,
    bufferViews,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ name: '越界壳', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
  }, bin);
  const parsed = parseGlbAudit(glb);
  assert.equal(parsed.parts[0]!.triangles, 2);
  assert.equal(parsed.parts[0]!.positionRecords, 4);
  assert.equal(parsed.dimensionsReliable, false);
  assert.equal(parsed.parts[0]!.sizeM, undefined);
  assert.match(parsed.parts[0]!.dimensionNote ?? '', /越界/);
});

test('场景根节点（无网格）extras.masterAudit、部件节点附加与 asset.extras.masterAudit 都能读出', () => {
  const { bin, json } = positionBuffer(tetra, tetraIndices);
  const sceneAudit = {
    schema: 'vmaker.masterAudit.scene.v1',
    targetLevel: 'high',
    geometryVerdict: 'pass',
    designVerdict: 'unverified',
    summary: { parts: 1, geometryPassed: 1, geometryNotMet: 0, maxSurfaceErrorM: 0.00003, maxTurnAngleDeg: 22.5, worstChordUtilization: 0.6 },
    parts: [{ name: '外壳', diagonalM: 0.25, chordLimitM: 0.00005, verdict: 'pass', maxSurfaceErrorM: 0.00003, maxTurnAngleDeg: 22.5, failures: [] }],
    unverified: [{ item: 'design-silhouette-proportions-materials', reason: '缺少参考设计图/设计基准' }],
    evidence: ['target=high; parts=1'],
  };
  const partAudit = samplePartAudit('pass');
  const assetAudit = { standard: 'ADR-006', target: 'high', measuredTier: 'low', verdict: '缺少基准' };
  const glb = makeGlb({
    ...json,
    asset: { version: '2.0', extras: { masterAudit: assetAudit } },
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: 'SceneRoot', children: [1], extras: { masterAudit: sceneAudit } },
      { name: '外壳', mesh: 0, extras: { masterAudit: partAudit } },
    ],
    meshes: [{ name: '外壳网格', primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
  }, bin);
  const parsed = parseGlbAudit(glb);
  assert.equal(parsed.parts.length, 1);
  assert.ok(parsed.auditSources.includes('GLB 资产信息扩展记录'));
  assert.ok(parsed.auditLabels.includes('GLB 节点扩展记录 · SceneRoot'));
  assert.ok(parsed.auditLabels.includes('GLB 节点扩展记录 · 外壳'));
  assert.ok(parsed.audits.some(item => (item as Record<string, unknown>).schema === 'vmaker.masterAudit.scene.v1'));
  assert.ok(parsed.audits.some(item => (item as Record<string, unknown>).schema === 'vmaker.masterAudit.part.v1'));

  const audit = normalizeMasterAudit(parsed.audits, parsed.auditSources, parsed.auditLabels);
  assert.equal(audit.kind, 'scene');
  assert.equal(audit.targetLevel, 'high');
  assert.equal(audit.geometry?.total, 1);
  assert.equal(audit.geometry?.passed, 1);
  assert.equal(audit.status, 'unverified');
});

test('GLB 校验拒绝坏文件头、版本、截断、坏 JSON 与大小上限', () => {
  const valid = fixtureGlb();
  assert.throws(() => parseGlbAudit(new Uint8Array([1, 2, 3])), /过小/);
  const badMagic = valid.slice();
  badMagic[0] = 0;
  assert.throws(() => parseGlbAudit(badMagic), /不是 GLB/);
  const badVersion = valid.slice();
  new DataView(badVersion.buffer).setUint32(4, 1, true);
  assert.throws(() => parseGlbAudit(badVersion), /仅支持 glTF 2\.0/);
  const truncated = valid.slice(0, valid.length - 4);
  assert.throws(() => parseGlbAudit(truncated), /声明长度|截断/);
  const declared = valid.slice();
  new DataView(declared.buffer).setUint32(8, valid.length + 8, true);
  assert.throws(() => parseGlbAudit(declared), /声明长度/);
  const badChunk = valid.slice();
  new DataView(badChunk.buffer).setUint32(12, 99999, true);
  assert.throws(() => parseGlbAudit(badChunk), /越界/);

  const badJson = (() => {
    const jsonBytes = new TextEncoder().encode('{bad');
    const total = 12 + 8 + jsonBytes.length;
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, total, true);
    view.setUint32(12, jsonBytes.length, true);
    view.setUint32(16, 0x4e4f534a, true);
    out.set(jsonBytes, 20);
    return out;
  })();
  assert.throws(() => parseGlbAudit(badJson), /JSON 块无法解析/);
  assert.throws(() => parseGlbAudit(valid, { maxBytes: 20 }), /超过本机验收解析上限/);
});

test('响应读取按 Content-Length 与流式字节双重限制大小，并支持取消', async () => {
  const payload = new Uint8Array(40).fill(1);
  const declared = new Response(bodyOf(payload), { headers: { 'content-length': '40' } });
  await assert.rejects(() => readAuditGlbResponse(declared, { maxBytes: 20 }), /超过本机验收解析上限/);

  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls <= 4) controller.enqueue(new Uint8Array(8).fill(pulls));
      else controller.close();
    },
  });
  await assert.rejects(() => readAuditGlbResponse(new Response(stream), { maxBytes: 20 }), /超过本机验收解析上限/);

  const small = await readAuditGlbResponse(new Response(bodyOf(payload.subarray(0, 12))), { maxBytes: 20 });
  assert.equal(small.byteLength, 12);

  const ok = await readAuditGlbResponse(new Response(bodyOf(payload)), { maxBytes: 40 });
  assert.equal(ok.byteLength, 40);
});

test('loadGlbAudit 只请求同源 /models/<sha>.glb，不触发额外 RPC 或 AI', async () => {
  const calls: Array<{ url: string; options: RequestInit | undefined }> = [];
  const glbBytes = fixtureGlb();
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), options: init });
    return new Response(bodyOf(glbBytes), { status: 200 });
  }) as typeof fetch;
  const result = await loadGlbAudit(DIGEST, undefined, { fetchImpl });
  assert.equal(result.parts.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, '/models/' + DIGEST + '.glb');
  assert.equal(calls[0]!.options?.method, 'GET');
  assert.equal(calls[0]!.options?.credentials, 'same-origin');

  const missing = (async () => new Response('no', { status: 404 })) as unknown as typeof fetch;
  await assert.rejects(() => loadGlbAudit(DIGEST, undefined, { fetchImpl: missing }), /HTTP 404/);
  await assert.rejects(() => loadGlbAudit('../bad', undefined, { fetchImpl }), /摘要格式无效/);
  assert.equal(calls.length, 1);
});

test('scene.v1 解析：部件总数/通过/未达标、曲面误差与阈值、设计未核验不冒充通过', () => {
  const scene = {
    schema: 'vmaker.masterAudit.scene.v1',
    targetLevel: 'high',
    target: { chordRatio: 5000, angleDeg: 30, sceneFeatureMm: 20, minVertices: 20000 },
    geometryVerdict: 'not_met',
    designVerdict: 'unverified',
    summary: {
      parts: 2, instances: 2, geometryPassed: 1, geometryNotMet: 1,
      triangles: 100, vertices: 80, uniqueVertices: 80,
      worstChordUtilization: 1.6, maxSurfaceErrorM: 0.00008, maxTurnAngleDeg: 25,
    },
    parts: [
      { name: '外壳', shape: 'cylinder', diagonalM: 0.25, chordLimitM: 0.00005, verdict: 'pass', maxSurfaceErrorM: 0.00003, maxTurnAngleDeg: 22.5, failures: [], instances: 1, triangles: 60, vertices: 50 },
      { name: '轮毂', shape: 'cylinder', diagonalM: 0.25, chordLimitM: 0.00005, verdict: 'not_met', maxSurfaceErrorM: 0.00008, maxTurnAngleDeg: 25, failures: ['圆周: 弦高 0.00008m > 有效上限 0.00005m'], instances: 1, triangles: 40, vertices: 30 },
    ],
    failures: ['轮毂: 圆周: 弦高 0.00008m > 有效上限 0.00005m'],
    unverified: [
      { item: 'design-silhouette-proportions-materials', reason: '缺少参考设计图/设计基准；未核验设计比例、轮廓、部件齐全与材质分区' },
      { item: 'cim-scene-relief-features-ge-20mm', reason: '未提供场景/建筑凹凸特征清单' },
    ],
    evidence: ['target=high; parts=2; geometryPassed=1; geometryNotMet=1'],
  };
  const audit = normalizeMasterAudit([scene], ['GLB 节点扩展记录 · SceneRoot'], ['GLB 节点扩展记录 · SceneRoot']);
  assert.equal(audit.kind, 'scene');
  assert.equal(audit.targetLevel, 'high');
  assert.equal(audit.geometry?.total, 2);
  assert.equal(audit.geometry?.passed, 1);
  assert.equal(audit.geometry?.notMet, 1);
  assert.equal(audit.geometry?.worstChordUtilization, 1.6);
  assert.equal(audit.geometry?.parts[1]!.status, 'fail');
  assert.equal(audit.geometry?.parts[1]!.chordLimitM, 0.00005);
  assert.equal(audit.geometry?.parts[1]!.angleLimitDeg, 30);
  assert.equal(audit.status, 'fail');
  assert.equal(audit.designVerdict, 'unverified');
  assert.equal(audit.checks[0]!.label, '设计基准与参考图比对');
  assert.equal(audit.checks[0]!.status, 'unverified');
  assert.ok(audit.missing.some(line => /缺少参考设计图/.test(line)));
  assert.ok(audit.missing.some(line => /凹凸特征清单/.test(line)));

  const passGeometry = normalizeMasterAudit([{
    ...scene,
    geometryVerdict: 'pass',
    parts: [{ ...scene.parts[0], verdict: 'pass' }],
    summary: { ...scene.summary, parts: 1, geometryPassed: 1, geometryNotMet: 0 },
    failures: [],
  }]);
  assert.equal(passGeometry.geometry?.passed, 1);
  assert.equal(passGeometry.status, 'unverified');
  assert.match(passGeometry.statusDetail ?? '', /设计基准与参考图比对未核验/);
  assert.equal(AUDIT_STATUS_LABELS[passGeometry.status], '缺证未核验');

  const fullyVerified = normalizeMasterAudit([{
    ...scene,
    geometryVerdict: 'pass',
    designVerdict: 'pass',
    parts: [{ ...scene.parts[0], verdict: 'pass' }],
    summary: { ...scene.summary, parts: 1, geometryPassed: 1, geometryNotMet: 0 },
    failures: [],
    unverified: [],
  }]);
  assert.equal(fullyVerified.status, 'pass');
});

test('part.v1 节点附加解析：not_met 判未达标，几何通过但设计未核验不得判通过', () => {
  const failed = normalizeMasterAudit([samplePartAudit('not_met')], ['GLB 节点扩展记录 · 外壳'], ['GLB 节点扩展记录 · 外壳']);
  assert.equal(failed.kind, 'part');
  assert.equal(failed.targetLevel, 'high');
  assert.equal(failed.geometry?.total, 1);
  assert.equal(failed.geometry?.passed, 0);
  assert.equal(failed.geometry?.notMet, 1);
  assert.equal(failed.geometry?.parts[0]!.name, '外壳');
  assert.equal(failed.geometry?.parts[0]!.chordLimitM, 0.00005);
  assert.equal(failed.geometry?.parts[0]!.maxSurfaceErrorM, 0.00008);
  assert.equal(failed.status, 'fail');
  assert.ok(failed.missing.some(line => /缺少参考设计图/.test(line)));
  assert.match(failed.statusDetail ?? '', /弦高/);

  const passed = normalizeMasterAudit([samplePartAudit('pass')], ['GLB 节点扩展记录 · 轮毂'], ['GLB 节点扩展记录 · 轮毂']);
  assert.equal(passed.geometry?.passed, 1);
  assert.equal(passed.geometry?.notMet, 0);
  assert.equal(passed.status, 'unverified');
  assert.equal(passed.designVerdict, 'unverified');
  assert.notEqual(passed.status, 'pass');
});

function characterAudit(overrides: Record<string, unknown> = {}) {
  const head = { sourceVertices: 8000, exportedPositions: 9000, triangles: 15000, nonDegenerateTriangles: 14980, areaM2: 0.12, densityPerM2: 124833 };
  return {
    standard: 'ADR-006',
    version: 1,
    target: 'high',
    measuredTier: 'low',
    verdict: '未达标',
    designBasis: { source: 'single_portrait', singlePortrait: true, longHairEvidence: false, shape: 'adult_female' },
    bandRules: { low: { min: 0, max: 9999 }, medium: { min: 10000, max: 19999 }, high: { min: 20000, max: 39999 }, ultra: { min: 40000, max: null } },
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
    reasons: ['head 分区未达标：源顶点 8000 不在 high 档', '缺少可区分的独立左右眼球与舌体；皮肤微细节与写实毛发未提供'],
    ...overrides,
  };
}

test('asset.extras.masterAudit 人物记录：分区顶点、结构缺证、曲面缺少基准、纹理/毛发/绑定中文展示', () => {
  const audit = normalizeMasterAudit([characterAudit()], ['GLB 资产信息扩展记录'], ['GLB 资产信息扩展记录']);
  assert.equal(audit.kind, 'character');
  assert.equal(audit.targetLevel, 'high');
  assert.match(audit.actualText ?? '', /低档/);
  assert.equal(audit.status, 'fail');
  assert.equal(audit.hasSourceTopology, true);
  assert.equal(audit.regions.length, 3);
  const head = audit.regions[0]!;
  assert.equal(head.label, '头部');
  assert.equal(head.vertices, 8000);
  assert.equal(head.min, 20000);
  assert.equal(head.max, 39999);
  assert.equal(head.status, 'fail');
  assert.match(head.reasons[0] ?? '', /源顶点 8000/);
  assert.equal(audit.regions[1]!.label, '身体');
  assert.equal(audit.regions[1]!.vertices, 25000);
  assert.equal(audit.regions[1]!.status, 'pass');
  assert.equal(audit.regions[2]!.label, '服装');
  assert.equal(audit.regions[2]!.vertices, 31000);

  const byLabel = new Map(audit.checks.map(check => [check.label, check]));
  const surface = byLabel.get('曲面精度（相对设计曲面）')!;
  assert.equal(surface.status, 'missing-basis');
  assert.match(surface.note ?? '', /无设计曲面/);
  assert.match(surface.actual ?? '', /最大曲率偏移 2 mm/);
  const structure = byLabel.get('写实人物结构与表现')!;
  assert.equal(structure.status, 'fail');
  assert.match(structure.actual ?? '', /缺少：独立眼球、独立舌头、睑缘\/泪腺、皮肤微细节法线/);
  assert.match(structure.note ?? '', /缺少可区分的独立左右眼球/);
  const texture = byLabel.get('有效纹理')!;
  assert.equal(texture.status, 'fail');
  assert.equal(texture.target, '参考 8K');
  assert.match(texture.actual ?? '', /面部 1024×1024/);
  const hair = byLabel.get('毛发')!;
  assert.equal(hair.status, 'limited');
  const skinning = byLabel.get('蒙皮与动作')!;
  assert.equal(skinning.status, 'pass');
  assert.match(skinning.actual ?? '', /关节 52/);
  assert.match(skinning.actual ?? '', /18 秒六段动作保留/);
  const design = byLabel.get('设计依据与参考图比对')!;
  assert.equal(design.status, 'unverified');
  assert.match(design.actual ?? '', /单张正面定妆图/);

  assert.ok(audit.missing.some(line => /^来源限制：/.test(line)));
  assert.ok(audit.missing.some(line => /参考图轮廓\/比例误差/.test(line)));
  assert.equal(audit.designVerdict, 'unverified');
});

test('人物记录总评“通过”但设计/曲面未核验时不得冒充通过', () => {
  const base = characterAudit();
  const upgraded = characterAudit({
    target: 'low',
    measuredTier: 'low',
    verdict: '通过',
    parts: {
      head: { target: 'low', targetBand: { min: 0, max: 9999 }, actual: { sourceVertices: 5000 }, measuredBand: 'low', verdict: 'pass', reasons: [] },
      body: { target: 'low', targetBand: { min: 0, max: 9999 }, actual: { sourceVertices: 6000 }, measuredBand: 'low', verdict: 'pass', reasons: [] },
      clothing: { target: 'low', targetBand: { min: 0, max: 9999 }, actual: { sourceVertices: 7000 }, measuredBand: 'low', verdict: 'pass', reasons: [] },
    },
    structure: { ...base.structure, verdict: 'pass', reasons: [] },
    texture: { ...base.texture, targetReference: '≤2K', verdict: 'pass', reasons: [] },
    hair: { ...base.hair, verdict: 'pass', reasons: [] },
    unverified: [],
    sourceLimits: [],
    reasons: [],
  });
  const missingBasis = normalizeMasterAudit([upgraded]);
  assert.equal(missingBasis.status, 'missing-basis');
  assert.notEqual(missingBasis.status, 'pass');

  const surfacePass = normalizeMasterAudit([{ ...upgraded, surface: { ...upgraded.surface, accuracyVerdict: 'pass', accuracyReason: '' } }]);
  assert.equal(surfacePass.status, 'unverified');
  assert.notEqual(surfacePass.status, 'pass');
});

test('未知旧格式兜底：不再凭单个 verdict:pass 判通过，仍显示检查项与记录部件', () => {
  assert.equal(normalizeLevel('超高'), 'ultra');
  assert.equal(normalizeLevel('extra high'), 'ultra');
  assert.equal(normalizeLevel('High'), 'high');
  assert.equal(normalizeLevel('中'), 'medium');
  assert.equal(normalizeLevel('低'), 'low');
  assert.equal(normalizeLevel('未知'), undefined);

  const empty = normalizeMasterAudit([]);
  assert.equal(empty.present, false);
  assert.equal(empty.status, 'unrated');
  assert.equal(AUDIT_STATUS_LABELS[empty.status], '未评定');

  const failing = normalizeMasterAudit([{
    target: 'high',
    actual: 'medium',
    verdict: 'fail',
    summary: '曲面弦高超过高档上限',
    checks: [
      { key: 'chord', target: '0.037 mm', actual: '0.052 mm', status: 'fail', note: '圆周上沿实测' },
      { key: 'angle', target: '30°', actual: '22.5°', pass: true },
    ],
    parts: [{ name: '外壳', triangles: 2, sourceVertices: 4, chordError: '0.052 mm' }],
    evidence: ['正面参考图比对：轮廓一致'],
    missing: ['未提供背面设计基准'],
  }], ['资产扩展记录']);
  assert.equal(failing.present, true);
  assert.equal(failing.targetLevel, 'high');
  assert.equal(failing.actualText, '中档');
  assert.equal(failing.status, 'fail');
  assert.equal(failing.checks[0]!.label, '曲面弦高');
  assert.equal(failing.checks[0]!.actual, '0.052 mm');
  assert.equal(failing.checks[1]!.status, 'pass');
  assert.equal(failing.statusDetail, '曲面弦高超过高档上限');
  assert.ok(failing.partRecords[0]!.lines.some(line => /源顶点：4/.test(line)));
  assert.ok(failing.evidence.includes('正面参考图比对：轮廓一致'));
  assert.equal(failing.designVerdict, 'unverified');

  const passWithoutDesign = normalizeMasterAudit([{
    target: 'high', verdict: 'pass',
    checks: [{ key: 'chord', actual: '0.02 mm', status: 'pass' }],
    evidence: ['参考图比对记录'],
  }]);
  assert.equal(passWithoutDesign.status, 'unverified');
  assert.notEqual(passWithoutDesign.status, 'pass');

  const complete = normalizeMasterAudit([{
    target: 'high',
    verdict: 'pass',
    designVerdict: 'pass',
    checks: [{ key: 'chord', actual: '0.02 mm', status: 'pass', note: '参考图比对记录' }],
    evidence: ['正面参考图轮廓一致'],
  }]);
  assert.equal(complete.status, 'pass');
  assert.ok(complete.checks[0]!.label === '曲面弦高');

  const missingField = normalizeMasterAudit([{
    target: 'medium',
    verdict: 'pass',
    designVerdict: 'pass',
    checks: [{ key: 'chord', actual: '0.02 mm', status: 'pass' }],
    missing: ['未核验材质分界'],
  }]);
  assert.equal(missingField.status, 'unverified');
});

test('缺项规则按资产类型区分：产品/场景不套用人物源拓扑，设计未核验必列缺项', () => {
  const glb = parseGlbAudit(fixtureGlb());
  const prop = {
    id: '33333333-3333-4333-8333-333333333333', kind: 'character', name: '道具', color: '#ffffff',
    description: '道具', model: 'rock', modelSrc: DIGEST, assetRole: 'prop', detail: 'high',
  } as LibraryAsset;
  const scenePass = normalizeMasterAudit([{
    schema: 'vmaker.masterAudit.scene.v1',
    targetLevel: 'high',
    geometryVerdict: 'pass',
    designVerdict: 'unverified',
    summary: { parts: 1, geometryPassed: 1, geometryNotMet: 0 },
    parts: [{ name: '外壳', verdict: 'pass', maxSurfaceErrorM: 0.00003, chordLimitM: 0.00005, maxTurnAngleDeg: 20, failures: [] }],
    unverified: [{ item: 'design-silhouette-proportions-materials', reason: '缺少参考设计图/设计基准' }],
  }]);
  const propGaps = masterAuditGaps({ asset: prop, audit: scenePass, glb, hasReference: true });
  assert.ok(scenePass.missing.some(line => /缺少参考设计图|设计/.test(line)), '设计未核验缺项已由记录列出');
  assert.ok(!propGaps.some(line => /^设计未核验：/.test(line)), '记录已列设计缺项时不再重复追加');
  assert.ok(!propGaps.some(line => /源拓扑未知|分区源顶点/.test(line)), '产品不套用人物源拓扑缺项');

  const person = {
    id: '34444444-4444-4444-8444-444444444444', kind: 'character', name: '人物', color: '#ffffff',
    description: '人物', model: 'folk', modelSrc: DIGEST, detail: 'ultra',
  } as LibraryAsset;
  const noAudit = normalizeMasterAudit([]);
  const personGaps = masterAuditGaps({ asset: person, audit: noAudit, glb, hasReference: false });
  assert.ok(personGaps.some(line => /未找到母版验收记录/.test(line)));
  assert.ok(personGaps.some(line => /源拓扑未知/.test(line)));
  assert.ok(personGaps.some(line => /缺少参考图/.test(line)));

  const personAudit = normalizeMasterAudit([characterAudit()], ['GLB 资产信息扩展记录']);
  const coveredGaps = masterAuditGaps({ asset: person, audit: personAudit, glb, hasReference: true });
  assert.ok(!coveredGaps.some(line => /源拓扑未知|分区源顶点未记录/.test(line)));
  assert.ok(personAudit.missing.some(line => /设计未核验/.test(line)));
});

test('资产 extras.masterAudit 与参考图路径安全提取', () => {
  const asset = {
    id: '44444444-4444-4444-8444-444444444444', kind: 'character', name: '角色', color: '#ffffff',
    description: '描述', model: 'rock', modelSrc: DIGEST,
    extras: { masterAudit: { target: 'high', verdict: 'unverified' } },
    portrait: { id: DIGEST, model: 'local' },
  } as unknown as LibraryAsset;
  const extracted = extractAssetMasterAudits(asset);
  assert.equal(extracted.values.length, 1);
  assert.deepEqual(extracted.sources, ['资产扩展记录']);
  assert.deepEqual(extracted.labels, ['资产扩展记录']);
  const normalized = normalizeMasterAudit(extracted.values, extracted.sources, extracted.labels);
  assert.equal(normalized.present, true);
  assert.equal(normalized.targetLevel, 'high');
  assert.equal(normalized.status, 'unverified');

  assert.deepEqual(assetReferenceImage(asset), { src: '/media/' + DIGEST + '.jpg', label: '角色定妆图' });
  const scene = {
    id: '55555555-5555-4555-8555-555555555555', kind: 'scene', name: '场景', color: '#ffffff',
    description: '描述', model: 'city', image: { id: 'b'.repeat(64) },
  } as LibraryAsset;
  assert.deepEqual(assetReferenceImage(scene), { src: '/media/' + 'b'.repeat(64) + '.jpg', label: '场景参考图' });
  assert.equal(assetReferenceImage({ ...scene, image: { id: '../x' } } as unknown as LibraryAsset), undefined);
  assert.equal(formatMeters([0.2, 1.5, 0.000123456]), '0.2 × 1.5 × 0.000123456 m');
});
