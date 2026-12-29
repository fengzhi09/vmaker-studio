import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  aiImageSummary, characterBuildConfirm, characterBuildPaths, checkAiImage,
  generateConfirmText, sceneBuildConfirm,
} from './characterBuild';

test('生图服务配置判断：有 image 才可用，缺失时说明原因且不暴露接口名', () => {
  assert.deepEqual(checkAiImage({ image: 'Qwen/Qwen-Image', reason: '' }), { status: 'ready', image: 'Qwen/Qwen-Image' });
  const blocked = checkAiImage({ image: '', reason: '未配置生图渠道' });
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, /未配置生图渠道/);
  const empty = checkAiImage({});
  assert.equal(empty.status, 'blocked');
  assert.match(empty.reason, /尚未配置生图服务/);
  assert.doesNotMatch(empty.reason, /media\.ai\.status/);
  assert.equal(checkAiImage(null).status, 'blocked');
  const idle = aiImageSummary({ status: 'idle' });
  assert.equal(idle.retryable, true);
  assert.match(idle.text, /生图服务配置/);
  const loading = aiImageSummary({ status: 'loading' });
  assert.equal(loading.ok, false);
  assert.equal(loading.retryable, false);
  assert.match(loading.text, /生图服务配置/);
  assert.equal(aiImageSummary({ status: 'error', error: '超时' }).retryable, true);
  assert.match(aiImageSummary({ status: 'error', error: '超时' }).text, /生图服务配置失败.*重试/);
  const ready = aiImageSummary({ status: 'ready', image: 'M' });
  assert.equal(ready.ok, true);
  assert.match(ready.text, /生图模型已配置：M/);
  const setUp = aiImageSummary({ status: 'blocked', reason: '未配置生图渠道' });
  assert.match(setUp.text, /生图服务配置.*未配置生图渠道/);
  const all = [idle.text, loading.text, ready.text, setUp.text]
    .concat(empty.reason).join(' ');
  assert.doesNotMatch(all, /media\.ai\.status|生图模型可用|生图模型不可用/);
});

test('保存后的普通人物照片：生图不可用/加载/失败时阻止生成设定图路径并保留重试', () => {
  const options = (aiImage: Parameters<typeof characterBuildPaths>[0]['aiImage']) =>
    characterBuildPaths({ tripoConfigured: false, aiImage });
  const find = (aiImage: Parameters<typeof characterBuildPaths>[0]['aiImage']) =>
    options(aiImage).find(plan => plan.id === 'character-rig')!;

  const blocked = find({ status: 'blocked', reason: '未配置生图模型' });
  assert.equal(blocked.canRun, false);
  assert.equal(blocked.retryable, true);
  assert.match(blocked.blockReason ?? '', /未配置生图模型/);
  assert.equal(blocked.confirm?.includes('生图服务 1 次') || blocked.confirm?.includes('1 次'), true);
  assert.doesNotMatch(blocked.dependency, /Godot|本机 Godot 拟合/);
  assert.match(blocked.dependency, /本机拟合骨骼/);
  assert.match(blocked.dependency, /需已配置生图服务/);
  assert.match(blocked.dependency, /126 格/);

  const loading = find({ status: 'loading' });
  assert.equal(loading.canRun, false);
  assert.equal(loading.retryable, false);
  assert.match(loading.blockReason ?? '', /正在检查/);

  const failed = find({ status: 'error', error: '网络不可用' });
  assert.equal(failed.canRun, false);
  assert.equal(failed.retryable, true);

  const ready = find({ status: 'ready', image: 'Qwen/Qwen-Image' });
  assert.equal(ready.canRun, true);
  assert.match(ready.confirm ?? '', /1 次/);
  assert.match(ready.confirm ?? '', /本机/);
  assert.match(ready.confirm ?? '', /停止/);
});

test('导入完整设定图是本机零模型调用入口，并明确普通照片不能当模板', () => {
  const plans = characterBuildPaths({ tripoConfigured: false, aiImage: { status: 'blocked', reason: '未配置' } });
  const imported = plans.find(plan => plan.id === 'import-sheet')!;
  assert.equal(imported.canRun, true);
  assert.equal(imported.confirm, undefined);
  assert.match(imported.dependency, /不调用生图模型或云端服务/);
  assert.match(imported.dependency, /126 格/);
  assert.match(imported.dependency, /108 格/);
  assert.match(imported.dependency, /5120×3328/);
  assert.match(imported.dependency, /4096×3072/);
  assert.match(imported.dependency, /普通照片/);
  assert.match(imported.dependency, /不能当作模板/);
  assert.match(imported.dependency, /2D 参考/);
});

test('各付费/云端路径展示真实依赖与确认，Tripo 未授权或检查中不可用', () => {
  const base = { tripoConfigured: false, aiImage: { status: 'ready' as const, image: 'img' } };
  const plans = characterBuildPaths(base);
  const code = plans.find(plan => plan.id === 'code')!;
  assert.equal(code.canRun, true);
  assert.match(code.confirm ?? '', /模型额度/);
  assert.match(code.confirm ?? '', /视觉审查/);
  assert.match(code.confirm ?? '', /Three\.js/);

  const tripoOff = plans.find(plan => plan.id === 'tripo')!;
  assert.equal(tripoOff.canRun, false);
  assert.match(tripoOff.blockReason ?? '', /Tripo API Key/);

  const tripoLoading = characterBuildPaths({ ...base, tripoConfigured: true, tripoChecking: true })
    .find(plan => plan.id === 'tripo')!;
  assert.equal(tripoLoading.canRun, false);
  assert.match(tripoLoading.blockReason ?? '', /正在检查/);

  const tripoOn = characterBuildPaths({ ...base, tripoConfigured: true })
    .find(plan => plan.id === 'tripo')!;
  assert.equal(tripoOn.canRun, true);
  assert.match(tripoOn.confirm ?? '', /云端授权/);
  assert.match(tripoOn.confirm ?? '', /积分/);

  assert.equal(characterBuildConfirm('tripo', { ...base, tripoConfigured: true }), tripoOn.confirm);
});

test('场景本机 Three.js 直接执行，付费路径有真实确认；界面不出现误导文案', () => {
  assert.equal(sceneBuildConfirm('threejs'), '');
  assert.match(sceneBuildConfirm('tripo'), /云端.*积分/);
  assert.match(sceneBuildConfirm('code'), /模型额度/);
  assert.match(generateConfirmText('character', 'single'), /生图服务.*生图额度/);
  assert.match(generateConfirmText('scene', 'allinone'), /All-in-One/);

  const plans = characterBuildPaths({ tripoConfigured: true, aiImage: { status: 'blocked', reason: '未配置' } });
  const text = plans.map(plan => [plan.label, plan.dependency, plan.confirm ?? '', plan.blockReason ?? ''].join(' ')).join(' ');
  assert.doesNotMatch(text, /无需生图|不需要生图服务|竖版|512×512|检查人物设定图|media\.ai\.status|Godot|生图模型可用/);
  assert.match(text, /126 格/);
  assert.match(text, /108 格/);
  assert.match(text, /本机拟合骨骼/);
  assert.match(generateConfirmText('character', 'single'), /需已配置生图服务/);
});
