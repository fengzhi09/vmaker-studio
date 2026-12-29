import assert from 'node:assert/strict';
import test from 'node:test';
import { nonHumanReason } from './human-shape.js';

const HEIGHT = 1.76;

/** 每层只放左右两个极值点，使 20 个等高层的横向宽度精确等于给定的厘米数据。 */
function fromWidths(cm: readonly number[]) {
  const position = new Float32Array(cm.length * 6);
  for (let l = 0; l < cm.length; l++) {
    const y = HEIGHT * (l + 0.5) / cm.length;
    const half = cm[l] / 200;
    position.set([-half, y, 0, half, y, 0], l * 6);
  }
  return position;
}

/** tmp/autorig/fit-shapes.txt 实测的正例宽度：A 姿、T 姿、垂手、长裙与旧人偶。 */
const HUMANS: [string, number[]][] = [
  ['短袖 A 姿男孩', [38, 36, 33, 34, 37, 44, 55, 55, 55, 60, 59, 55, 36, 52, 51, 34, 42, 42, 42, 38]],
  ['大头卡通', [42, 42, 36, 36, 38, 35, 42, 42, 41, 40, 35, 32, 15, 70, 167, 164, 30, 32, 31, 28]],
  ['宽头民俗装', [30, 21, 78, 74, 67, 57, 52, 46, 15, 50, 48, 42, 43, 43, 38, 43, 46, 41, 43, 39]],
  ['女孩', [38, 37, 37, 38, 38, 45, 55, 60, 60, 57, 60, 56, 50, 53, 52, 26, 36, 36, 35, 31]],
  ['成年男性', [39, 37, 37, 38, 39, 38, 56, 61, 62, 58, 61, 60, 51, 54, 53, 27, 33, 35, 34, 33]],
  ['旧人偶', [28, 18, 15, 17, 17, 17, 11, 20, 24, 28, 28, 26, 28, 28, 24, 32, 38, 36, 72, 40]],
  ['垂手站姿', [38, 37, 33, 33, 35, 32, 38, 66, 68, 63, 61, 59, 56, 57, 52, 53, 47, 29, 28, 25]],
  ['街舞姿态', [38, 36, 36, 36, 37, 54, 56, 58, 58, 57, 56, 53, 56, 50, 27, 36, 42, 42, 40, 24]],
  ['奔跑 A 姿', [38, 37, 33, 33, 35, 32, 38, 38, 38, 131, 129, 114, 94, 83, 71, 53, 47, 29, 28, 25]],
  ['T 姿宽袖', [38, 37, 33, 33, 35, 32, 38, 38, 38, 37, 32, 0, 30, 35, 171, 173, 75, 29, 28, 25]],
  ['少年', [39, 37, 37, 38, 39, 38, 57, 57, 57, 62, 61, 60, 51, 54, 53, 28, 33, 35, 34, 33]],
  ['休闲 T 姿一', [26, 26, 27, 27, 29, 29, 29, 32, 33, 34, 37, 37, 34, 35, 36, 181, 172, 17, 18, 18]],
  ['休闲 T 姿二', [26, 26, 27, 27, 29, 29, 29, 32, 33, 34, 37, 37, 34, 35, 36, 181, 172, 17, 18, 18]],
  ['长袍一', [56, 56, 54, 52, 50, 47, 45, 41, 39, 35, 31, 29, 28, 31, 171, 170, 27, 27, 28, 17]],
  ['长袍二', [56, 55, 54, 52, 50, 47, 45, 42, 40, 36, 33, 29, 28, 31, 170, 171, 16, 17, 18, 22]],
];

test('实测人形正例全部通过不要求腿缝的轮廓核对', () => {
  for (const [name, cm] of HUMANS) assert.equal(nonHumanReason(fromWidths(cm)), null, name);
});

test('实测非人形反例全部拒绝，并提示换成人形图', () => {
  const bad: [string, number[]][] = [
    ['瓶子', [65, 0, 70, 0, 0, 0, 0, 66, 0, 0, 0, 55, 0, 0, 57, 0, 45, 16, 0, 18]],
    ['方盒', [88, 88, 0, 0, 0, 88, 0, 0, 0, 0, 88, 0, 0, 0, 0, 88, 0, 0, 0, 88]],
    ['椭球', [43, 0, 62, 78, 0, 90, 0, 97, 0, 100, 0, 0, 97, 0, 90, 0, 78, 62, 0, 43]],
    ['剃须刀', [44, 44, 0, 2, 3, 2, 3, 0, 0, 0, 44, 44, 14, 14, 0, 0, 44, 66, 75, 72]],
  ];
  for (const [name, cm] of bad) {
    const reason = nonHumanReason(fromWidths(cm));
    assert.ok(reason, name);
    assert.match(reason, /人形/);
    assert.match(reason, /换/);
  }
});

test('密集球体、椭球、圆柱、盒子和锥体同样拒绝', () => {
  const ellipsoid = Array.from({ length: 20 }, (_, l) => {
    const u = 2 * (l + 0.5) / 20 - 1;
    return 100 * Math.sqrt(1 - u * u);
  });
  const cone = Array.from({ length: 20 }, (_, l) => 120 * (1 - l / 19) + 6);
  const cases: [string, number[]][] = [
    ['密集球体/椭球', ellipsoid],
    ['圆柱', new Array(20).fill(60)],
    ['方盒', new Array(20).fill(88)],
    ['锥体', cone],
  ];
  for (const [name, cm] of cases) {
    const reason = nonHumanReason(fromWidths(cm));
    assert.ok(reason, name);
    assert.match(reason, /换/);
  }
});

test('裙摆与大头卡通造型不被平滑或宽度规则误杀', () => {
  const gown = [56, 55, 53, 50, 47, 44, 41, 38, 35, 32, 30, 29, 31, 33, 34, 35, 34, 33, 32, 26];
  const cartoon = [24, 24, 24, 25, 26, 26, 27, 28, 26, 28, 30, 32, 30, 28, 27, 26, 50, 52, 40, 24];
  assert.equal(nonHumanReason(fromWidths(gown)), null);
  assert.equal(nonHumanReason(fromWidths(cartoon)), null);
});

test('退化输入留给 fitBiped 报错，不在此处误判', () => {
  assert.equal(nonHumanReason(new Float32Array()), null);
  assert.equal(nonHumanReason(new Float32Array([NaN, 0, 0, 0, 0, 0, 0, 0, 0])), null);
  assert.equal(nonHumanReason(fromWidths(new Array(20).fill(0))), '模型没有可辨识的横向轮廓，请换一张完整直立人形图或模型后重试。');
});
