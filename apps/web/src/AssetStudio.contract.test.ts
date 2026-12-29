import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isMixedBaseParts, profilePb, resolveAutoP, schemeColor, suggestRatio } from './assetStudioLogic';

const studio = readFileSync(new URL('./AssetStudio.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('./AssetStudio.css', import.meta.url), 'utf8');
const library = readFileSync(new URL('./ModelLibrary.tsx', import.meta.url), 'utf8');

test('AssetStudio 独立 dialog 挂载与入口', () => {
  assert.match(studio, /export function AssetStudio\(/);
  assert.match(studio, /<dialog ref=\{dialogRef\} className="assetStudio"/);
  assert.match(library, /import \{ AssetStudio \} from '\.\/AssetStudio'/);
  assert.match(library, />3D 资产编辑台<\/button>/);
  assert.match(library, /<AssetStudio asset=\{studio\}/);
});

test('AssetStudio 使用带深度的 ID 像素拾取、worker 与隔离导入', () => {
  assert.match(studio, /preview\.partIds/);
  assert.match(studio, /onPointerDown/);
  assert.match(studio, /onPointerUp/);
  assert.match(studio, /assetMeshWorker\.ts/);
  assert.match(studio, /projectionWorker\.ts/);
  assert.match(studio, /loadProjectionGlb\(/);
  assert.match(studio, /importGlb\(file/);
  assert.match(studio, /model\.density\.catalog/);
  assert.match(studio, /model\.density\.lookup/);
  assert.match(studio, /model\.list\.all/);
  assert.match(studio, /model\.save\.one/);
  assert.match(studio, /crypto\.randomUUID\(\)/);
  assert.match(studio, /另存为新模型/);
  assert.match(studio, /densityGuide/);
  assert.match(studio, /SceneRoot/);
  assert.doesNotMatch(studio, /fetch\(['"]https?:/);
});

test('AssetStudio 样式覆盖桌面双栏与窄屏单栏且无水平溢出', () => {
  assert.match(css, /\.assetStudio \{/);
  assert.match(css, /grid-template-columns: minmax\(0, 1\.25fr\)/);
  assert.match(css, /@media \(max-width: 860px\)/);
  assert.match(css, /max-width: 100%/);
});

test('AssetStudio 视窗正方形对齐、部件不收缩与内部术语隐藏', () => {
  assert.match(css, /\.assetStudioViewport \{[^}]*width: min\(100%, 52vh\)[^}]*aspect-ratio: 1 \/ 1/);
  assert.match(css, /\.assetStudioViewport canvas \{[^}]*width: 100%; height: 100%/);
  assert.doesNotMatch(css, /object-fit: contain/);
  assert.match(css, /\.assetStudioPart \{[^}]*flex: none; flex-shrink: 0/);
  assert.match(studio, /resolveAutoP\(/);
  assert.match(studio, /measureViaWorker\(target\.bytes/);
  assert.match(studio, /setRatio\(String\(profile\.ratios\[profile\.detail\]\)\)/);
  assert.match(studio, /按质感建议/);
  assert.doesNotMatch(studio, /Worker 内|Worker 中|SceneRoot\.extras|隔离内容寻址/);
});

test('resolveAutoP 精确名称、完整极轴实例、歧义与零像素均按规则处理', () => {
  const items = [
    { name: 'upper_shell', instances: 1, pixels: 1200 },
    { name: 'rotor', instances: 3, pixels: 240 },
    { name: 'hidden', instances: 1, pixels: 0 },
    { name: 'wheel', instances: 1, pixels: 300 },
  ];
  const guide = { version: 1, items } as unknown as Parameters<typeof resolveAutoP>[2];
  const parts = [
    { name: 'upper_shell__role_shell' },
    { name: 'rotor_1' }, { name: 'rotor_2' }, { name: 'rotor_3' },
    { name: 'hidden' },
    { name: 'wheel' },
    { name: 'upper_shell_extra' },
  ];
  assert.deepEqual(resolveAutoP(parts, [0], guide), { pixels: 1200, names: ['upper_shell'] });
  assert.equal(resolveAutoP(parts, [1, 2], guide), undefined);
  assert.deepEqual(resolveAutoP(parts, [1, 2, 3], guide), { pixels: 240, names: ['rotor'] });
  assert.deepEqual(resolveAutoP(parts, [0, 1, 2, 3, 5], guide), { pixels: 1740, names: ['upper_shell', 'rotor', 'wheel'] });
  assert.equal(resolveAutoP(parts, [4], guide), undefined);
  assert.equal(resolveAutoP(parts, [0, 6], guide), undefined);
  assert.equal(resolveAutoP(parts, [6], guide), undefined);
  const duplicate = [{ name: 'wheel' }, { name: 'wheel' }];
  assert.equal(resolveAutoP(duplicate, [0], guide), undefined);
  const duplicatedRotor = [{ name: 'rotor_1' }, { name: 'rotor_2' }, { name: 'rotor_2' }, { name: 'rotor_3' }];
  assert.equal(resolveAutoP(duplicatedRotor, [0, 1, 3], guide), undefined);
});

test('质感建议、四档基准与材质映射纯函数行为', () => {
  const profile = {
    version: 1, styleLabel: '工业', materialLabel: '塑料', formLabel: '标准',
    roughness: 0.4, metalness: 0.2, clearcoat: 0.1,
    materialFactor: 1.1, formFactor: 1.05, styleFactor: 1.02,
    ratios: { low: 1, medium: 2, high: 3, ultra: 4 }, detail: 'medium', prompt: '保持硬边',
  } as unknown as Parameters<typeof suggestRatio>[0];
  assert.deepEqual(profilePb(profile, 'matte'), { roughness: 0.7, metalness: 0.2, clearcoat: 0.1 });
  assert.deepEqual(profilePb(profile, 'glossy'), { roughness: 0.2, metalness: 0.2, clearcoat: 0.1 });
  const design = { gloss: 'glossy', color: 'intricate' } as const;
  const suggested = suggestRatio(profile, design, 'medium');
  assert.ok(suggested > 2 && suggested <= 10);
  assert.notEqual(suggested, profile.ratios.medium);
  assert.equal(profile.ratios.medium, 2);
  const extreme = suggestRatio({ ...profile, ratios: { ...profile.ratios, ultra: 9.9 }, styleFactor: 5 }, design, 'ultra');
  assert.equal(extreme, 10);
  assert.equal(schemeColor('auto'), undefined);
  assert.match(schemeColor('plain') ?? '', /^#[0-9a-f]{6}$/i);
  assert.notEqual(schemeColor('split'), schemeColor('intricate'));
  assert.equal(isMixedBaseParts({ base: { src: 'a' }, parts: [{ name: 'p' }] }), true);
  assert.equal(isMixedBaseParts({ parts: [{ name: 'p' }] }), false);
  assert.equal(isMixedBaseParts({ base: { src: 'a' }, parts: [] }), false);
});
