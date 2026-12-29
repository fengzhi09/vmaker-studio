import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelSpec } from '@vmaker/shared';
import {
  PROOF_CELLS,
  PROOF_HEIGHT,
  PROOF_MODEL_CELL_COUNT,
  PROOF_WIDTH,
  alphaBounds,
  buildProofBoard,
  buildSkinnedSpec,
  containRect,
  findUpperShellNode,
  proofFileName,
  proofCellRect,
  xyzToYxz,
} from './AssemblyProof';

const SRC = 'e'.repeat(64);
const SHEET = '9616e7724119b2f5';
const whole: ModelSpec = { base: { src: SRC }, parts: [] };

type Mat3 = number[][];

function rx(deg: number): Mat3 {
  const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
  return [[1, 0, 0], [0, c, -s], [0, s, c]];
}
function ry(deg: number): Mat3 {
  const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
  return [[c, 0, s], [0, 1, 0], [-s, 0, c]];
}
function rz(deg: number): Mat3 {
  const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
  return [[c, -s, 0], [s, c, 0], [0, 0, 1]];
}
function mul(a: Mat3, b: Mat3): Mat3 {
  return a.map(row => [0, 1, 2].map(j => row[0]! * b[0]![j]! + row[1]! * b[1]![j]! + row[2]! * b[2]![j]!));
}
function xyzMatrix(x: number, y: number): Mat3 { return mul(rx(x), ry(y)); }
function yxzMatrix(rot: [number, number, number]): Mat3 { return mul(mul(ry(rot[1]), rx(rot[0])), rz(rot[2])); }
function matricesClose(a: Mat3, b: Mat3): boolean {
  for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) if (Math.abs(a[i]![j]! - b[i]![j]!) > 1e-6) return false;
  return true;
}

test('XYZ 俯角/偏航转换到 YXZ 后表示同一三维旋转', () => {
  const cases: Array<[number, number]> = [[35, -45], [-35, 135], [35, -90], [-35, 90], [35, 0], [-35, 180]];
  for (const [pitch, yaw] of cases) {
    const yxz = xyzToYxz(pitch, yaw);
    assert.ok(matricesClose(xyzMatrix(pitch, yaw), yxzMatrix(yxz)), `(${pitch}, ${yaw}) → ${yxz.join(',')} 旋转等价`);
  }
  assert.deepEqual(xyzToYxz(0, 90), [0, 90, 0]);
  assert.deepEqual(xyzToYxz(35, 0), [35, 0, 0]);
  const skew = xyzToYxz(35, -45);
  assert.ok(skew[0] > 0 && skew[1] < 0 && skew[2] < 0, '右前上转换后仍朝右上方向');
});

test('30 格版式：6×5，行 1 正交六面、行 2 六斜视、行 3/4 原稿裁切、行 5 三色换肤', () => {
  assert.equal(PROOF_WIDTH, 3600);
  assert.equal(PROOF_HEIGHT, 2250);
  assert.equal(PROOF_CELLS.length, 30);
  assert.equal(PROOF_MODEL_CELL_COUNT, 18);
  const modelCells = PROOF_CELLS.filter(cell => cell.kind === 'model');
  const sourceCells = PROOF_CELLS.filter(cell => cell.kind === 'source');
  assert.equal(modelCells.length, 18);
  assert.equal(sourceCells.length, 12);

  const row0 = PROOF_CELLS.filter(cell => cell.row === 0);
  assert.deepEqual(row0.map(cell => cell.kind === 'model' ? cell.rotation : null), [
    [0, 0, 0], [0, 90, 0], [0, 180, 0], [0, -90, 0], [90, 0, 0], [-90, 0, 0],
  ]);
  for (const token of ['正面', '左侧', '背面', '右侧', '顶视', '底视']) {
    assert.ok(row0.some(cell => cell.label.includes(token)), '行 1 含 ' + token);
  }

  const row1 = PROOF_CELLS.filter(cell => cell.row === 1);
  assert.deepEqual(row1.map(cell => cell.label.split(' · ')[0]), ['右前上', '左后下', '右中上', '左中下', '中前上', '中后下']);
  assert.deepEqual(row1.map(cell => cell.kind === 'model' ? cell.rotation : null), [
    xyzToYxz(35, -45), xyzToYxz(-35, 135), xyzToYxz(35, -90),
    xyzToYxz(-35, 90), xyzToYxz(35, 0), xyzToYxz(-35, 180),
  ]);
  // 每个斜视格转换后的 YXZ 旋转矩阵都与 XYZ(±35, 偏航, 0) 等价
  for (const cell of row1) {
    if (cell.kind !== 'model') continue;
    const [name, pitch, yaw] = cell.label.startsWith('右前上') ? ['右前上', 35, -45]
      : cell.label.startsWith('左后下') ? ['左后下', -35, 135]
      : cell.label.startsWith('右中上') ? ['右中上', 35, -90]
      : cell.label.startsWith('左中下') ? ['左中下', -35, 90]
      : cell.label.startsWith('中前上') ? ['中前上', 35, 0]
      : ['中后下', -35, 180];
    assert.ok(matricesClose(yxzMatrix(cell.rotation), xyzMatrix(pitch, yaw)), name + ' 俯仰与偏航一致');
  }

  for (const [rowIndex, labels] of [
    [2, ['原位拆盖俯视', '整机爆炸', '大部件装配', '承载底架', '外壳内侧', '接口紧固特写']],
    [3, ['纵剖·左看车头朝右', '横剖·从前看', '驱动与接地', '工作机构正面', '传动轴特写', '关键运动件特写']],
  ] as const) {
    const row = PROOF_CELLS.filter(cell => cell.row === rowIndex);
    assert.deepEqual(row.map(cell => cell.kind === 'source' ? cell.sourceRow : -1), [rowIndex, rowIndex, rowIndex, rowIndex, rowIndex, rowIndex]);
    assert.deepEqual(row.map(cell => cell.kind === 'source' ? cell.sourceCol : -1), [0, 1, 2, 3, 4, 5]);
    labels.forEach((label, col) => {
      const cell = row[col]!;
      assert.ok(cell.label.includes(label) && cell.label.includes('H3原稿'), `行 ${rowIndex + 1} 第 ${col + 1} 格标注`);
    });
  }

  const row4 = PROOF_CELLS.filter(cell => cell.row === 4);
  assert.deepEqual(row4.map(cell => cell.kind === 'model' && cell.skin ? cell.skin.label + (cell.col % 2 === 0 ? '右上' : '左下') : ''), [
    '红右上', '红左下', '绿右上', '绿左下', '蓝右上', '蓝左下',
  ]);
  for (const cell of row4) {
    assert.ok(cell.kind === 'model' && cell.skin, '换肤格带 skin');
    assert.ok(cell.label.includes(cell.skin.label) && cell.label.includes('外壳换肤'));
  }
  assert.deepEqual(row4.map(cell => cell.kind === 'model' ? cell.rotation : null), [
    xyzToYxz(35, -45), xyzToYxz(-35, 135),
    xyzToYxz(35, -45), xyzToYxz(-35, 135),
    xyzToYxz(35, -45), xyzToYxz(-35, 135),
  ]);
  for (const cell of PROOF_CELLS) {
    assert.ok(cell.col >= 0 && cell.col < 6 && cell.row >= 0 && cell.row < 5);
    const rect = proofCellRect(cell.row, cell.col);
    assert.equal(rect.w, 600);
    assert.equal(rect.h, 450);
  }
});

test('换肤：优先注入 upper_shell 节点 tint，不改原 spec；无节点回退上壳部件改色；无上壳返回 none', () => {
  const nodes = [
    { node: 1, name: 'Group__shell', mesh: false },
    { node: 2, name: 'upper_shell', mesh: true, parent: 1 },
    { node: 3, name: 'chassis', mesh: true, parent: 1 },
  ];
  assert.equal(findUpperShellNode(nodes), 2);
  assert.equal(findUpperShellNode(undefined), undefined);
  assert.equal(findUpperShellNode([{ node: 4, name: 'other', mesh: true }]), undefined);
  assert.equal(findUpperShellNode([{ node: 99999, name: 'upper_shell', mesh: true }]), undefined);

  const original: ModelSpec = {
    parts: [
      { name: 'upper_shell', shape: 'box', color: '#aaaaaa', position: [0, 0.2, 0], size: [1, 0.4, 0.6], rotation: [0, 0, 0] },
      { name: '轮子', shape: 'cylinder', color: '#222222', position: [0, 0.05, 0], size: [0.1, 0.1, 0.1], rotation: [0, 0, 0] },
    ],
  };
  const snapshot = JSON.stringify(original);

  const viaNode = buildSkinnedSpec(original, SRC, nodes, '#e03131');
  assert.equal(viaNode.target, 'node');
  assert.deepEqual(viaNode.spec, { base: { src: SRC, nodes: [{ node: 2, tint: '#e03131' }] }, parts: [] });
  assert.equal('tint' in (viaNode.spec.base ?? {}), false, '不改整车 base.tint');

  const viaPart = buildSkinnedSpec(original, SRC, undefined, '#2f9e44');
  assert.equal(viaPart.target, 'part');
  assert.equal(viaPart.spec.base, undefined, '回退部件换肤不叠加 GLB base，也不整车着色');
  assert.equal(viaPart.spec.parts[0]?.color, '#2f9e44');
  assert.equal(viaPart.spec.parts[1]?.color, '#222222');
  assert.notEqual(viaPart.spec.parts[0], original.parts[0], '复制而非改原对象');
  assert.notEqual(viaPart.spec, original);

  const none = buildSkinnedSpec({ parts: [original.parts[1]!] }, SRC, [{ node: 5, name: 'wheel', mesh: true }], '#1c7ed6');
  assert.equal(none.target, 'none');
  assert.deepEqual(none.spec, { base: { src: SRC }, parts: [] });
  assert.equal(JSON.stringify(original), snapshot, '原 spec 未被修改');
});

test('alphaBounds 求非透明包围盒；containRect 等比缩放不截断；文件名安全', () => {
  const width = 6;
  const height = 5;
  const data = new Uint8ClampedArray(width * height * 4);
  const set = (x: number, y: number, a: number) => { data[(y * width + x) * 4 + 3] = a; };
  set(1, 2, 255);
  set(3, 4, 200);
  set(4, 1, 8); // 等于阈值，不计入
  assert.deepEqual(alphaBounds(data, width, height), { x: 1, y: 2, w: 3, h: 3 });
  assert.equal(alphaBounds(new Uint8ClampedArray(width * height * 4), width, height), null);

  const fit = containRect(300, 280, 400, 380);
  assert.ok(fit.width <= 400 && fit.height <= 380);
  assert.ok(Math.abs(fit.width / fit.height - 300 / 280) < 1e-9);
  assert.ok(Math.abs(fit.offsetX * 2 + fit.width - 400) < 1e-9);
  assert.ok(Math.abs(fit.offsetY * 2 + fit.height - 380) < 1e-9);
  assert.deepEqual(containRect(0, 10, 100, 100), { scale: 0, width: 0, height: 0, offsetX: 0, offsetY: 0 });

  assert.equal(proofFileName(SHEET + '/../x'), 'assembly-proof-30-' + SHEET.slice(0, 12) + '.png');
  assert.equal(proofFileName(''), 'assembly-proof-30-sheet.png');
});

type DrawCall = { args: unknown[] };

function fakeContext(state: { draws: DrawCall[]; texts: string[]; pixels: { x: number; y: number; w: number; h: number } | null }) {
  const noop = () => undefined;
  return {
    fillStyle: '', strokeStyle: '', lineWidth: 1, imageSmoothingEnabled: false, imageSmoothingQuality: 'low',
    font: '', textAlign: 'left', textBaseline: 'alphabetic',
    save: noop, restore: noop, beginPath: noop, moveTo: noop, lineTo: noop, stroke: noop,
    fillRect: noop, strokeRect: noop,
    measureText: (text: string) => ({ width: text.length * 22 }),
    fillText: (text: string) => { state.texts.push(text); },
    drawImage: (...args: unknown[]) => { state.draws.push({ args }); },
    getImageData: (_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      const box = state.pixels;
      if (box) {
        for (let y = box.y; y < box.y + box.h; y += 1) {
          for (let x = box.x; x < box.x + box.w; x += 1) data[(y * w + x) * 4 + 3] = 255;
        }
      }
      return { data, width: w, height: h };
    },
  };
}

function fakeCanvas(kind: 'board' | 'scratch', pixelsRef: { current: null | { x: number; y: number; w: number; h: number } }) {
  const state = { draws: [] as DrawCall[], texts: [] as string[], pixels: null as null | { x: number; y: number; w: number; h: number }, width: 0, height: 0 };
  const baseContext = fakeContext(state);
  const ctx = kind === 'scratch'
    ? { ...baseContext, getImageData: (_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      const box = pixelsRef.current;
      if (box) {
        for (let y = box.y; y < box.y + box.h; y += 1) {
          for (let x = box.x; x < box.x + box.w; x += 1) data[(y * w + x) * 4 + 3] = 255;
        }
      }
      return { data, width: w, height: h };
    } }
    : baseContext;
  const canvas = {
    get width() { return state.width; },
    set width(value: number) { state.width = value; state.height = value; pixelsRef.current = { x: 100, y: 120, w: 300, h: 280 }; },
    get height() { return state.height; },
    set height(value: number) { state.height = value; },
    getContext: () => ctx,
    _state: state,
  };
  return canvas;
}

test('buildProofBoard：18 次真实模型渲染 + 12 格原稿裁切、换肤注入上壳、进度、可中止', async () => {
  const boardState = { draws: [] as DrawCall[], texts: [] as string[], pixels: null };
  const boardCanvas = {
    width: 0, height: 0,
    getContext: () => fakeContext(boardState),
  };
  const pixelsRef: { current: null | { x: number; y: number; w: number; h: number } } = { current: null };
  const scratch = fakeCanvas('scratch', pixelsRef);
  const source = { naturalWidth: 5120, naturalHeight: 3328 } as HTMLImageElement;

  const renders: Array<{ spec: ModelSpec; rotation: [number, number, number] }> = [];
  const progress: Array<[number, number, string]> = [];
  const controller = new AbortController();
  const board = await buildProofBoard(
    { sheet: SHEET, src: SRC, spec: whole, signal: controller.signal },
    {
      createCanvas: (w, h) => {
        if (w === PROOF_WIDTH && h === PROOF_HEIGHT) {
          (boardCanvas as { width: number }).width = w;
          (boardCanvas as { height: number }).height = h;
          return boardCanvas as unknown as HTMLCanvasElement;
        }
        return scratch as unknown as HTMLCanvasElement;
      },
      loadSource: async () => source,
      readNodes: () => [{ node: 7, name: 'upper_shell', mesh: true }],
      renderModel: async (_canvas, spec, rotation) => {
        renders.push({ spec, rotation });
        pixelsRef.current = { x: 100, y: 120, w: 300, h: 280 };
      },
      onProgress: (done, total, label) => { progress.push([done, total, label]); },
    },
  );
  assert.equal(board.width, 3600);
  assert.equal(board.height, 2250);
  assert.equal(renders.length, 18);
  assert.equal(progress.length, 18);
  assert.deepEqual(progress.at(-1), [18, 18, '蓝·左下']);
  assert.equal(boardState.texts.length, 30);

  // 前 12 次整机渲染使用真实候选 GLB 且不带部件、不整车着色
  for (const r of renders.slice(0, 12)) {
    assert.deepEqual(r.spec, { base: { src: SRC }, parts: [] });
  }
  // 后 6 次换肤只注入 upper_shell 节点 tint，红/绿/蓝各两次，同形同部件
  const skinSpecs = renders.slice(12);
  assert.deepEqual(skinSpecs.map(r => r.spec.base?.nodes?.[0]?.tint), [
    '#e03131', '#e03131', '#2f9e44', '#2f9e44', '#1c7ed6', '#1c7ed6',
  ]);
  for (const r of skinSpecs) {
    assert.equal(r.spec.base?.src, SRC);
    assert.deepEqual(r.spec.base?.nodes, [{ node: 7, tint: r.spec.base?.nodes?.[0]?.tint }]);
    assert.deepEqual(r.spec.parts, []);
  }
  assert.notEqual(skinSpecs[0]?.spec, whole, '换肤 spec 独立于整机 spec');

  // 原稿裁切只用第 3/4 行（sourceRow 2/3），6 列等分
  const sourceDraws = boardState.draws.filter(draw => draw.args[0] === source);
  assert.equal(sourceDraws.length, 12);
  const cellW = 5120 / 6;
  const cellH = 3328 / 5;
  sourceDraws.forEach((draw, index) => {
    assert.equal(draw.args[1], (index % 6) * cellW);
    assert.equal(draw.args[2], (2 + Math.floor(index / 6)) * cellH);
    assert.equal(draw.args[3], cellW);
    assert.equal(draw.args[4], cellH);
  });

  // 模型渲染 18 格均按 alpha bbox 缩放，且完全落在各自格子内容区内
  const modelDraws = boardState.draws.filter(draw => draw.args[0] === scratch);
  assert.equal(modelDraws.length, 18);
  modelDraws.forEach((draw, index) => {
    const cell = PROOF_CELLS.filter(c => c.kind === 'model')[index]!;
    const rect = proofCellRect(cell.row, cell.col);
    assert.equal(draw.args[1], 100);
    assert.equal(draw.args[2], 120);
    assert.equal(draw.args[3], 300);
    assert.equal(draw.args[4], 280);
    const dx = draw.args[5] as number, dy = draw.args[6] as number;
    const dw = draw.args[7] as number, dh = draw.args[8] as number;
    assert.ok(dx >= rect.x && dy >= rect.y && dx + dw <= rect.x + rect.w && dy + dh <= rect.y + rect.h);
    assert.ok(dw > 0 && dh > 0);
  });

  // 中止发生在渲染过程中：抛出 AbortError 且停止后续渲染
  const abortController = new AbortController();
  let abortedRenders = 0;
  await assert.rejects(
    buildProofBoard(
      { sheet: SHEET, src: SRC, spec: whole, signal: abortController.signal },
      {
        createCanvas: (w, h) => {
          if (w === PROOF_WIDTH && h === PROOF_HEIGHT) {
            (boardCanvas as { width: number }).width = w;
            (boardCanvas as { height: number }).height = h;
            return boardCanvas as unknown as HTMLCanvasElement;
          }
          return scratch as unknown as HTMLCanvasElement;
        },
        loadSource: async () => source,
        readNodes: () => undefined,
        renderModel: async () => {
          abortedRenders += 1;
          abortController.abort();
        },
      },
    ),
    (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
  );
  assert.equal(abortedRenders, 1);
});
