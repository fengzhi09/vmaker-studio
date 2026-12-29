import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  analyzePortrait,
  chooseClusterSegment,
  computeRowRuns,
  intervalGap,
  isArmBoneName,
  isGarmentMesh,
  sampleForegroundColor,
  segmentForeground,
  srgbToLinear,
  linearToSrgb,
} from '../../../engines/threejs/stage-garment';
import { resolveActorPortraitIds } from './three-stage.js';

const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function fillRect(rgba: Uint8ClampedArray, w: number, x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const p = (y * w + x) * 4;
      rgba[p] = rgb[0]; rgba[p + 1] = rgb[1]; rgba[p + 2] = rgb[2]; rgba[p + 3] = 255;
    }
  }
}

function syntheticPortrait() {
  const w = 64, h = 100;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  // 头部皮肤
  fillRect(rgba, w, 25, 8, 38, 19, [214, 160, 136]);
  // 橘红上衣 20..55，含银色反光横条 30..34
  fillRect(rgba, w, 18, 20, 45, 55, [230, 70, 46]);
  fillRect(rgba, w, 20, 30, 43, 34, [210, 205, 204]);
  // 深蓝长裤两腿 56..85
  fillRect(rgba, w, 20, 56, 29, 85, [18, 30, 54]);
  fillRect(rgba, w, 34, 56, 43, 85, [18, 30, 54]);
  // 鞋子
  fillRect(rgba, w, 18, 86, 30, 90, [68, 68, 68]);
  fillRect(rgba, w, 33, 86, 45, 90, [68, 68, 68]);
  // 地面浅灰阴影与鞋子相连，应作为背景被乘法模型排除
  fillRect(rgba, w, 12, 91, 52, 97, [205, 205, 205]);
  return { w, h, rgba };
}

test('服饰/手臂分类器是通用命名规则，不依赖特定资产', () => {
  assert.equal(isGarmentMesh('Character_Jacket_3', 'Fabric'), true);
  assert.equal(isGarmentMesh('Character_Sleeves_1', 'Fabric'), true);
  assert.equal(isGarmentMesh('Character_Trousers', 'Twill'), true);
  assert.equal(isGarmentMesh('Character_Jacket_2', 'Undershirt'), true);
  assert.equal(isGarmentMesh('Character_Sleeves_4', 'Skin'), false);
  assert.equal(isGarmentMesh('Character_Face_1', 'FaceUV'), false);
  assert.equal(isGarmentMesh('Character_Shoes_1', 'Slipper'), false);
  assert.equal(isGarmentMesh('Character_Coiffure_1', 'Hair'), false);
  assert.equal(isGarmentMesh('Tops_Shirt', 'Cloth'), true);
  assert.equal(isArmBoneName('Upper-1'), true);
  assert.equal(isArmBoneName('ForeArm'), true);
  assert.equal(isArmBoneName('Hand1'), true);
  assert.equal(isArmBoneName('Thigh1'), false);
  assert.equal(isArmBoneName('Shin-1'), false);
  assert.equal(isArmBoneName('Spine'), false);
});

test('色彩空间与区间距离辅助函数可逆、稳定', () => {
  for (const v of [0, 32, 128, 200, 255]) {
    assert.ok(Math.abs(linearToSrgb(srgbToLinear(v)) - v) <= 1);
  }
  assert.equal(intervalGap(0.1, 0.3, 0.3, 0.5), 0);
  assert.ok(Math.abs(intervalGap(0.1, 0.2, 0.25, 0.4) - 0.05) < 1e-9);
});

test('背景分割用乘法背景模型排除浅灰地面阴影，只保留最大人物前景', () => {
  const { w, h, rgba } = syntheticPortrait();
  const { mask, bbox } = segmentForeground(w, h, rgba);
  assert.equal(mask[95 * w + 30], 0, '浅灰阴影不能进入前景');
  assert.equal(mask[40 * w + 30], 1, '上衣区域应在前景');
  assert.ok(bbox.y1 <= 90, '包围盒不应被阴影拉长：' + bbox.y1);
  assert.ok(bbox.y0 >= 8 && bbox.x0 === 18 && bbox.x1 === 45);

  // 纯浅灰阴影（没有人物）不产生前景
  const empty = new Uint8ClampedArray(20 * 20 * 4).fill(255);
  fillRect(empty, 20, 2, 12, 18, 18, [210, 210, 210]);
  const res = segmentForeground(20, 20, empty);
  assert.equal(res.mask.some((v) => v === 1), false);

  const runs = computeRowRuns(mask, w, h, bbox);
  assert.ok(runs[40].length >= 1);
  assert.equal(runs[70].length, 2, '双腿行应有两条前景带');
  assert.equal(runs[0].length, 0);
});

test('定妆图颜色聚类与纵向区段匹配能把上衣和裤子分别对齐到各自衣物区域', () => {
  const { w, h, rgba } = syntheticPortrait();
  const analysis = analyzePortrait(w, h, rgba, { clusterCount: 6 });
  assert.ok(analysis.clusters.length >= 3);
  assert.ok(analysis.segments.length >= 2);
  // 上衣橘红 20..55 → 归一化 f 约 0.14..0.55；反光条不改变整体区段
  const top = chooseClusterSegment(analysis, [241, 78, 51], 0.15, 0.5);
  assert.ok(top, '应匹配到上衣区段');
  assert.ok(top!.y0 <= 24 && top!.y1 >= 50, '上衣区段应覆盖 20..55 行：' + JSON.stringify(top));
  // 长裤深蓝 56..85 → f 约 0.55..0.87；不能匹配到头部或阴影
  const pants = chooseClusterSegment(analysis, [12, 27, 48], 0.55, 0.88);
  assert.ok(pants, '应匹配到长裤区段');
  assert.ok(pants!.y0 >= 50 && pants!.y1 >= 80, '长裤区段应位于下半身：' + JSON.stringify(pants));
  // 银色反光条像素必须在前景内可采样
  const stripe = sampleForegroundColor(rgba, analysis.mask, w, h, 30, 32);
  assert.ok(stripe && stripe[0] > 180 && stripe[1] > 180 && stripe[2] > 180, '应采样到银色反光条：' + JSON.stringify(stripe));
  // 前景外自动回退到最近前景色而不是取白色背景
  const fallback = sampleForegroundColor(rgba, analysis.mask, w, h, 48, 32);
  assert.ok(fallback && fallback[0] > 150 && fallback[2] < 100, '边缘回退不能取到白色背景：' + JSON.stringify(fallback));
  assert.equal(sampleForegroundColor(rgba, analysis.mask, w, h, 0, 0, 0), null);
});

function fakeJpeg(seed: string) {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from(seed)]);
}

const HEX_SRC_A = 'a'.repeat(64);
const HEX_SRC_B = 'b'.repeat(64);

function characterAsset(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: '角色A',
    color: '#ffb84a',
    kind: 'character',
    model: 'young',
    description: '单张定妆图人物',
    modelSrc: HEX_SRC_A,
    ...overrides,
  };
}

async function portraitFixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vmaker-garment-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'media'), { recursive: true });
  const bytes = fakeJpeg('portrait');
  const id = digest(bytes);
  await writeFile(join(root, 'media', `${id}.jpg`), bytes);
  const saveLibrary = async (assets: unknown[]) => {
    await writeFile(join(root, 'library.json'), JSON.stringify({ revision: 1, assets }));
  };
  return { root, id, bytes, saveLibrary };
}

test('resolveActorPortraitIds 仅在唯一绑定、单张定妆图、人物且媒体校验通过时返回 portrait.id', async (t) => {
  const { root, id, saveLibrary } = await portraitFixture(t);
  await saveLibrary([characterAsset({ portrait: { id, model: 'H-' } })]);
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A], ['person']), [id]);
  // 非人物（道具角色）保持原样
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A], ['prop']), [undefined]);
  // 未指定角色时按人物默认处理
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A]), [id]);

  // 多视角设定图（有 design 且未声明 singlePortrait）不迁移
  await saveLibrary([
    characterAsset({ portrait: { id }, design: { sheet: id, look: 1, style: 'casual', src: HEX_SRC_A } }),
  ]);
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A], ['person']), [undefined]);
  // 显式单张定妆图
  await saveLibrary([
    characterAsset({ portrait: { id }, design: { sheet: id, look: 1, style: 'casual', src: HEX_SRC_A, singlePortrait: true } }),
  ]);
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A], ['person']), [id]);

  // 素材库声明的道具（assetRole: prop）不迁移
  await saveLibrary([characterAsset({ portrait: { id }, assetRole: 'prop' })]);
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A], ['person']), [undefined]);

  // 多个同 modelSrc 绑定视为歧义
  await saveLibrary([
    characterAsset({ portrait: { id } }),
    characterAsset({ id: '22222222-2222-4222-8222-222222222222', name: '角色B', portrait: { id } }),
  ]);
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A], ['person']), [undefined]);

  // 其他 modelSrc 不受影响，输出与演员一一对齐
  await saveLibrary([characterAsset({ portrait: { id } })]);
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_B, HEX_SRC_A], ['person', 'person']), [undefined, id]);
});

test('resolveActorPortraitIds 对缺失/损坏/哈希不符/符号链接媒体与坏素材库一律安全跳过', async (t) => {
  const { root, id, bytes, saveLibrary } = await portraitFixture(t);
  await saveLibrary([characterAsset({ portrait: { id } })]);
  // 部分光线：只有一个演员匹配
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A, HEX_SRC_B], ['person', 'person']), [id, undefined]);

  // 媒体文件内容被篡改（哈希不符）
  await writeFile(join(root, 'media', `${id}.jpg`), fakeJpeg('tampered'));
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A], ['person']), [undefined]);

  // 媒体文件是符号链接
  await writeFile(join(root, 'media', 'other.jpg'), bytes);
  await rm(join(root, 'media', `${id}.jpg`));
  await symlink(join(root, 'media', 'other.jpg'), join(root, 'media', `${id}.jpg`));
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A], ['person']), [undefined]);

  // 素材库损坏
  await rm(join(root, 'media', `${id}.jpg`));
  await writeFile(join(root, 'media', `${id}.jpg`), bytes);
  await writeFile(join(root, 'library.json'), '{not-json');
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A], ['person']), [undefined]);
  await rm(join(root, 'library.json'));
  assert.deepEqual(await resolveActorPortraitIds(root, [HEX_SRC_A], ['person']), [undefined]);
});
