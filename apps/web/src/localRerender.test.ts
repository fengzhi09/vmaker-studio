import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProjectSchema, makeDemo, type Project } from '@vmaker/shared';
import { applyLocalRerender, localRerenderTargets } from './localRerender';

const hashA = 'a'.repeat(64);
const hashB = 'b'.repeat(64);
const hashC = 'c'.repeat(64);
const hashD = 'd'.repeat(64);
const hashNew = 'e'.repeat(64);

function fixture(): Project {
  const base = makeDemo();
  const s0 = base.shots[0]!;
  const template = structuredClone(s0.placed);
  const sceneA = {
    ...structuredClone(s0.placed),
    animation: { id: hashA, frames: 60, model: 'local' as const, prompt: '舞台渲染' },
  };
  const sceneB = {
    ...structuredClone(s0.placed),
    animation: { id: hashB, frames: 60, model: 'local' as const, prompt: '旧候选' },
  };
  const shot0 = {
    ...s0,
    frames: 60,
    placed: sceneA,
    choices: [sceneA, sceneB, template],
    selected: 0,
    direction: '保持原分镜方向',
    speaker: '小满',
    text: {
      title: { size: 30, color: '#ffffff' },
      layers: [{ id: crypto.randomUUID(), text: '字幕内容', x: 50, y: 80 }],
    },
    voice: { id: 'f'.repeat(64), text: '第一句', voice: 'female-shaonv', speed: 1, frames: 30, model: 'tts' },
    motion: { trim: { src: hashA, start: 0, end: 60 } },
  };
  const s1 = base.shots[1]!;
  const sceneVideo = {
    ...structuredClone(s1.placed),
    animation: { id: hashC, frames: 30, model: 'MiniMax-H3-Video' as const, prompt: '付费视频' },
  };
  const shot1 = { ...s1, placed: sceneVideo, choices: [sceneVideo], selected: 0 };
  return ProjectSchema.parse({ ...base, shots: [shot0, shot1, base.shots[2]!] });
}

test('只列出已上片的本机 3D 镜头，排除付费视频与实时场景', () => {
  const project = fixture();
  assert.deepEqual(localRerenderTargets(project), [{
    shotId: project.shots[0]!.id, shotNo: 1, sourceId: hashA, frames: 60,
  }]);
  const liveScene = {
    ...structuredClone(project.shots[0]!.placed),
    animation: {
      id: hashA, frames: 60, model: 'local' as const, prompt: '实时',
      live: {
        asset: {
          id: crypto.randomUUID(), name: '主角',
          spec: {
            parts: [{ name: '外壳', shape: 'box' as const, color: '#112233', position: [0, 0, 0] as [number, number, number], size: [1, 1, 1] as [number, number, number], rotation: [0, 0, 0] as [number, number, number] }],
          },
        },
      },
    },
  };
  const live = ProjectSchema.parse({
    ...project,
    shots: project.shots.map((shot, index) => index === 0 ? { ...shot, placed: liveScene, choices: [liveScene] } : shot),
  });
  assert.deepEqual(localRerenderTargets(live), []);
});

test('新重渲结果只改目标镜头，原片保留候选并保留音频、时长、文字与剪辑字段', () => {
  const project = fixture();
  const before = structuredClone(project);
  const shot = project.shots[0]!;
  const result = applyLocalRerender(project, shot.id, hashA, { id: hashNew, frames: 60 });
  assert.equal(result.changed, true);
  assert.equal(result.animationId, hashNew);
  assert.deepEqual(project, before, '输入工程不得被改动');
  const next = result.project.shots[0]!;
  assert.equal(next.placed.animation?.id, hashNew);
  for (const key of ['frames', 'voice', 'text', 'direction', 'speaker', 'draft', 'art', 'form'] as const) {
    assert.deepEqual(next[key], shot[key], '镜头字段 ' + key + ' 应保持不变');
  }
  assert.deepEqual(result.project.shots.slice(1), project.shots.slice(1));
  assert.deepEqual(next.motion?.trim, { src: hashNew, start: 0, end: 60 }, '源视频裁切关系应跟随新镜头');
  assert.equal(next.choices.length, 3);
  assert.ok(next.choices.some((choice) => choice.animation?.id === hashA), '原片必须保留为候选');
  assert.ok(next.choices.some((choice) => choice.animation?.id === hashB), '其它视频候选应保留');
  assert.equal(next.selected, next.choices.findIndex((choice) => choice.animation?.id === hashNew));
  assert.ok(next.choices.every((choice) => choice.animation || choice.image), '原片与其它视频候选优先于模板');
});

test('新 ID 已存在于其他候选时直接复用，不改写同 ID 候选及其他候选内容', () => {
  const project = fixture();
  const shot = project.shots[0]!;
  const beforeChoices = structuredClone(shot.choices);
  const result = applyLocalRerender(project, shot.id, hashA, { id: hashB, frames: 60 });
  assert.equal(result.changed, true);
  const next = result.project.shots[0]!;
  assert.equal(next.placed.animation?.id, hashB);
  assert.equal(next.placed.caption, shot.placed.caption);
  assert.equal(next.placed.title, shot.placed.title);
  assert.deepEqual(next.choices, beforeChoices, '已有候选内容与顺序应保持不变');
  assert.ok(next.choices.some((choice) => choice.animation?.id === hashA));
  assert.equal(next.motion?.trim?.src, hashB);
  assert.equal(next.selected, 1);
  assert.deepEqual(result.project.shots.slice(1), project.shots.slice(1));
});

test('同 ID 结果不报错不改候选，帧数或来源不符时拒绝应用', () => {
  const project = fixture();
  const shot = project.shots[0]!;
  const same = applyLocalRerender(project, shot.id, hashA, { id: hashA, frames: 60 });
  assert.equal(same.changed, false);
  assert.equal(same.project, project);
  assert.equal(same.animationId, hashA);
  assert.throws(() => applyLocalRerender(project, shot.id, hashA, { id: hashD, frames: 61 }), /时长/);
  assert.throws(() => applyLocalRerender(project, shot.id, hashB, { id: hashD, frames: 60 }), /画面已改变/);
  assert.throws(() => applyLocalRerender(project, crypto.randomUUID(), hashA, { id: hashD, frames: 60 }), /镜头已不存在/);
  assert.throws(() => applyLocalRerender(project, shot.id, hashA, { id: 'bad', frames: 60 }));
  assert.equal(project.shots[0]!.placed.animation?.id, hashA);
});
