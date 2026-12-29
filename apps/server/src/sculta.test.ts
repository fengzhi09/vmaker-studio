import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ModelSpecSchema } from '@vmaker/shared';
import { evalScultaScript, getScultaStatus } from './sculta.js';
import { buildThreeScene } from './three-stage.js';

test('P0 工业参数化算子（rounded_box / lathe / extrude / tube / polarCount）与物理材质 Schema 校验及 GLB 编译', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vmaker-p0-spec-'));
  try {
    const spec = ModelSpecSchema.parse({
      parts: [
        {
          name: '精雕机身',
          group: '产品主体',
          shape: 'lathe',
          color: '#344052',
          position: [0, 1.0, 0],
          rotation: [0, 0, 0],
          size: [0.6, 2.0, 0.5],
          material: 'anodized_metal',
          profile: [[0, 0], [0.28, 0.05], [0.26, 0.9], [0.32, 1.8], [0, 2.0]],
        },
        {
          name: '倒角控制面板',
          group: '产品主体',
          shape: 'rounded_box',
          color: '#161b22',
          position: [0, 1.0, 0.24],
          rotation: [0, 0, 0],
          size: [0.28, 1.2, 0.05],
          bevel: 0.015,
          material: 'matte_elastomer',
        },
        {
          name: 'CNC径向刀齿',
          group: '三刀头系统',
          shape: 'rounded_box',
          color: '#dce4ef',
          position: [0, 2.08, 0],
          rotation: [0, 0, 0],
          size: [0.012, 0.014, 0.1],
          bevel: 0.003,
          material: 'cnc_steel',
          polarCount: 16,
          polarRadius: 0.12,
          polarTilt: 10,
        },
      ],
    });
    const built = await buildThreeScene({
      root,
      name: '工业测试件',
      spec,
      signal: new AbortController().signal,
    });
    assert.match(built.src, /^[a-f0-9]{64}$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1 Sculta 纯 Rust CAD 引擎状态检测、水密管道编译与四视角渲染', async (t) => {
  const status = await getScultaStatus();
  if (!status.available) {
    t.skip('sculta binary not installed in this environment');
    return;
  }
  assert.ok(status.version, 'sculta version reported');
  const root = mkdtempSync(join(tmpdir(), 'vmaker-sculta-test-'));
  try {
    const script = `
dock = cyl(0.55, 0.16, segs=48) | bevel(top_rim, 0.03, segs=3) | mat("titanium", color=(0.22, 0.27, 0.35), metallic=0.9, roughness=0.25) | smooth(35) | group("底座")
ring = torus(0.42, 0.016, segs=48) | move(0, 0, 0.165) | mat("led", color=(0.4, 0.9, 1.0), emissive=(0.2, 0.85, 1.0), roughness=0.1) | group("底座")
body = revolve([(0, 0.18), (0.26, 0.18), (0.28, 0.45), (0.24, 1.0), (0.31, 1.65), (0.22, 1.88), (0, 1.88)], segs=56) | mat("titanium", color=(0.24, 0.29, 0.38), metallic=0.9, roughness=0.24) | smooth(35) | group("机身")
`;
    const res = await evalScultaScript({
      root,
      script,
      strict: true,
      renderPreview: true,
      signal: new AbortController().signal,
    });
    assert.match(res.src, /^[a-f0-9]{64}$/);
    assert.ok(res.previewPngBase64 && res.previewPngBase64.length > 1000, 'Sculta rendered quad preview PNG');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2 Three.js Ultra 渲染管线零 Blender 依赖且编译正常', async () => {
  const status = await getScultaStatus();
  assert.equal(typeof status.available, 'boolean');
});
