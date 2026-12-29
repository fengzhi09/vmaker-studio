import assert from 'node:assert/strict';
import test from 'node:test';
import { buildModelFromImage, type BuildModelFromImageInput } from './imageTo3d';

const digest = (ch: string) => ch.repeat(64);
const MAX_ATLAS_REFERENCE_BYTES = 4 * 1024 * 1024;

type Call = { method: string; params: Record<string, unknown> };

function mockCall() {
  const calls: Call[] = [];
  const saved: Array<Record<string, unknown>> = [];
  const call = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === 'character.design.one') return { sheet: digest('7') };
    if (method === 'character.build.one') return { src: digest('8') };
    if (method === 'model.list.all') return { revision: 0, assets: [] };
    if (method === 'model.save.one') {
      saved.push(params);
      return { revision: 1, assets: [{ ...(params.asset as Record<string, unknown>) }] };
    }
    throw new Error('意外调用：' + method);
  }) as unknown as NonNullable<BuildModelFromImageInput['call']>;
  return { call, calls, saved };
}

function baseInput(overrides: Partial<BuildModelFromImageInput> = {}): BuildModelFromImageInput {
  return {
    kind: 'character',
    name: '小满',
    imageId: digest('e'),
    brief: '二十岁女生，红色雨衣',
    engine: 'character-rig',
    projectId: digest('f'),
    signal: new AbortController().signal,
    detail: 'high',
    series: 's:test',
    ...overrides,
  };
}

async function withFetchBytes<T>(bytes: Uint8Array, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  })) as unknown as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test('有效参考图在 4 MiB 上限内仍走 126 格多视角设计与拟合，并按原顺序写模型库', async () => {
  const { call, calls, saved } = mockCall();
  const bytes = new Uint8Array([0xff, 0xd8, 0xff]);
  const result = await withFetchBytes(bytes, () => buildModelFromImage(baseInput({ call })));
  assert.deepEqual(calls.map((c) => c.method), [
    'character.design.one', 'character.build.one', 'model.list.all', 'model.save.one',
  ]);
  assert.deepEqual(calls[0]!.params, {
    description: '二十岁女生，红色雨衣',
    reference: Buffer.from(bytes).toString('base64'),
    projectId: digest('f'),
    layout: 'atlas126',
  });
  assert.deepEqual(calls[1]!.params, {
    sheet: digest('7'), style: 'casual', look: 1, layout: 'atlas126', outfit: 0, detail: 'high',
  });
  assert.equal(result.modelSrc, digest('8'));
  assert.equal(result.design?.sheet, digest('7'));
  assert.equal(result.design?.src, digest('8'));
  assert.equal(saved.length, 1);
  assert.equal((saved[0]!.asset as { spec: { base: { src: string } } }).spec.base.src, digest('8'));
});

test('缺少有效参考图（空图或读取失败）按本地错误抛出，不发起任何设计、拟合或入库请求', async () => {
  const empty = mockCall();
  await assert.rejects(
    withFetchBytes(new Uint8Array(0), () => buildModelFromImage(baseInput({ call: empty.call }))),
    /参考图数据格式无效/,
  );
  assert.deepEqual(empty.calls, []);

  const readFail = mockCall();
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) })) as unknown as typeof fetch;
  try {
    await assert.rejects(
      buildModelFromImage(baseInput({ call: readFail.call })),
      /无法读取已保存的图片文件/,
    );
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(readFail.calls, []);
});

test('已保存定妆图超过 126 格输入上限（>4 MiB）时直接降级免费单张拟合，不调用付费设计请求', async () => {
  const { call, calls, saved } = mockCall();
  const steps: string[] = [];
  const result = await withFetchBytes(
    new Uint8Array(MAX_ATLAS_REFERENCE_BYTES + 1),
    () => buildModelFromImage(baseInput({ call, onProgress: (text) => steps.push(text) })),
  );
  assert.deepEqual(calls.map((c) => c.method), ['character.build.one', 'model.list.all', 'model.save.one']);
  assert.deepEqual(calls[0]!.params, {
    sheet: digest('e'), style: 'casual', look: 1, detail: 'high', singlePortrait: true,
  });
  assert.equal(result.modelSrc, digest('8'));
  assert.equal(result.design, undefined);
  assert.equal(saved.length, 1);
  const asset = saved[0]!.asset as { name: string; series?: string; spec: { parts: unknown[]; base: { src: string } } };
  assert.equal(asset.name, '小满 · 3D人物');
  assert.equal(asset.series, 's:test');
  assert.equal(asset.spec.base.src, digest('8'));
  assert.ok(steps.some((s) => /126/.test(s) && /单张/.test(s) && /不再计费/.test(s)), JSON.stringify(steps));
  assert.ok(!steps.some((s) => /126 格人物三视图/.test(s)), '超限时不应宣告正在生成 126 格');
});

test('参考图恰好 4 MiB 仍在 126 格输入上限内，不误降级', async () => {
  const { call, calls } = mockCall();
  await withFetchBytes(
    new Uint8Array(MAX_ATLAS_REFERENCE_BYTES),
    () => buildModelFromImage(baseInput({ call })),
  );
  assert.equal(calls.filter((c) => c.method === 'character.design.one').length, 1);
  assert.equal(calls.filter((c) => c.method === 'character.build.one').length, 1);
  assert.equal(calls[1]!.params.layout, 'atlas126');
});

test('超限定妆图降解路径保持 signal 取消：已中止时不调用拟合或写模型库', async () => {
  const { call, calls, saved } = mockCall();
  const controller = new AbortController();
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    controller.abort();
    return { ok: true, arrayBuffer: async () => new Uint8Array(MAX_ATLAS_REFERENCE_BYTES + 1).buffer };
  }) as unknown as typeof fetch;
  try {
    await assert.rejects(
      buildModelFromImage(baseInput({ call, signal: controller.signal })),
      (err: unknown) => typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError',
    );
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(calls, []);
  assert.equal(saved.length, 0);
});

test('道具参数化建模提示词：一张30格结构设计稿只建同一件、视角格位分色与机械约束', async () => {
  const calls: Call[] = [];
  const call = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === 'model.generate.one') return { parts: [], base: { src: digest('8') } };
    if (method === 'scene.build.one') return { src: digest('8') };
    if (method === 'model.list.all') return { revision: 0, assets: [] };
    if (method === 'model.save.one') return { revision: 1, assets: [params.asset] };
    throw new Error('意外调用：' + method);
  }) as unknown as NonNullable<BuildModelFromImageInput['call']>;
  const result = await buildModelFromImage(baseInput({
    call, engine: 'code', kind: 'character', subject: 'prop',
    name: '长柄滚刷', brief: '长柄与可转动滚刷头', imageId: digest('1'),
  }));
  assert.equal(result.modelSrc, digest('8'));
  const gen = calls.find((c) => c.method === 'model.generate.one')!;
  assert.equal(gen.params.subject, 'prop');
  assert.equal(gen.params.referenceImageId, digest('1'));
  const prompt = String(gen.params.prompt);
  assert.match(prompt, /仅依据参考图这张 H3 Image 单张 5120×3328 横版白底 6 列×5 行 30 格结构设计稿/);
  assert.match(prompt, /禁止用旧三视图（含XY重复版）、旧 3\/9\/24 格稿或旧模型投影新建（历史文件不删）/);
  assert.match(prompt, /同一设备固定直立，只移动相机，不是旋转图片/);
  assert.match(prompt, /镜头方向以正面朝 \+Z、\+Y 向上、左视从 -X 看为准/);
  assert.match(prompt, /只建同一件物体一份/);
  assert.match(prompt, /不得复制成多件或并排摆放/);
  assert.match(prompt, /不得把格子或多个视角变成多个物体/);
  assert.match(prompt, /同一轮轴与旋转中心、坐标轴向、接地面与离地间隙/);
  assert.match(prompt, /第1行正交6面：正面、左侧（车头朝右）、背面、右侧（车头朝左）、顶视、底视（俯底头均朝右）/);
  assert.match(prompt, /第2行6斜视依次右前上、左后下、右中上、左中下、中前上、中后下（相机仰俯约35°，中=该轴0）/);
  assert.match(prompt, /第3行装配6图：原位拆盖俯视（车头向右，各件原位）、整机爆炸、大部件装配、承载底架、外壳内侧、接口紧固特写/);
  assert.match(prompt, /第4行机械6图：纵剖从左看车头向右、横剖从前看、驱动与接地、工作机构正面、传动轴特写、关键运动件特写/);
  assert.match(prompt, /第5行仅换肤：红右上、红左下、绿右上、绿左下、蓝右上、蓝左下，RGB仅改外壳颜色，同形同部件，不计几何/);
  assert.match(prompt, /分色几何：按分色区分外壳、底架、轮轴与传动件/);
  assert.match(prompt, /第1行6正交面主测量，第2行斜视与第3、4行装配\/剖面交叉核对/);
  assert.match(prompt, /机械轴向与接地：轮轴接地、传动符合剖面轴向与装配位置/);
  assert.match(prompt, /未确认结构按左右对称推定并标明不确定/);
  assert.match(prompt, /不得把灯当轮/);
  assert.doesNotMatch(prompt, /4 列×6 行|24 格结构设计稿|三格正交三视图|从左到右的正面、左侧、背面/);
  assert.ok(Array.from(prompt).length <= 1200, '提示词长度不超过 1200 字上限');
  assert.equal(calls.some((c) => c.method === 'character.build.one'), false);
});
