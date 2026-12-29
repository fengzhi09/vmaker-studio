import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  makeDemo,
  voiceState,
  type ImageAsset,
  type Project,
  type Scene,
  type Shot,
  type VoiceAsset,
} from '@vmaker/shared';
import {
  buildTemplateChoices,
  createInitialState,
  editorReducer,
  nextTemplateStyle,
  placeEditProject,
  sameProjectContent,
  type EditorState,
} from './editor';

const IMG_A: ImageAsset = { id: 'a'.repeat(64), prompt: '纸张与纸箱的插画', model: 'image-model' };
const IMG_B: ImageAsset = { id: 'b'.repeat(64), prompt: '课桌与打印纸的插画', model: 'image-model' };
const IMG_C: ImageAsset = { id: 'c'.repeat(64), prompt: '五天的日历插画', model: 'image-model' };
const BASE_VOICE: VoiceAsset = {
  id: 'd'.repeat(64),
  text: '每天印 45 张，五天需要 225 张。',
  voice: 'male-qn-qingse',
  speed: 1,
  frames: 110,
  model: 'tts-model',
};

function withShot(project: Project, index: number, update: (shot: Shot) => Shot): Project {
  return {
    ...project,
    shots: project.shots.map((shot, i) => (i === index ? update(shot) : shot)),
  };
}

function attachMedia(project: Project): Project {
  return withShot(project, 0, (shot) => {
    const first: Scene = { ...shot.choices[0], image: IMG_A };
    const second: Scene = { ...shot.choices[1], image: IMG_B };
    return { ...shot, choices: [first, second], placed: { ...first }, voice: { ...BASE_VOICE } };
  });
}

function demoWithMedia(): Project {
  return attachMedia(makeDemo());
}

describe('媒体字段的合并与占用判断', () => {
  it('placeEdit 改正文时保留图片与语音，草稿和候选同步且语音判定过期', () => {
    const project = withShot(demoWithMedia(), 0, (shot) => ({
      ...shot,
      draft: { title: '手改草稿', caption: shot.draft.caption },
    }));
    const id = project.shots[0].id;
    assert.strictEqual(voiceState(project.shots[0]), 'ready');
    const next = placeEditProject(project, id, { caption: '新的上片正文' }, 120);
    const shot = next.shots[0];
    assert.strictEqual(shot.frames, 120);
    assert.strictEqual(shot.placed.caption, '新的上片正文');
    assert.deepStrictEqual(shot.placed.image, IMG_A);
    assert.deepStrictEqual(shot.voice, BASE_VOICE);
    assert.strictEqual(shot.draft.title, '手改草稿');
    assert.strictEqual(shot.draft.caption, '新的上片正文');
    assert.deepStrictEqual(shot.choices[0].image, IMG_A);
    assert.deepStrictEqual(shot.choices[1].image, IMG_B);
    assert.strictEqual(shot.choices[0].caption, '新的上片正文');
    assert.strictEqual(shot.choices[1].caption, '新的上片正文');
    assert.strictEqual(voiceState(shot), 'stale');
  });

  it('显式清除图片只影响上片画面，不丢其他候选图片', () => {
    const project = demoWithMedia();
    const id = project.shots[0].id;
    const next = placeEditProject(project, id, { image: undefined } as unknown as Partial<Scene>);
    const shot = next.shots[0];
    assert.strictEqual('image' in shot.placed, false);
    assert.deepStrictEqual(shot.choices[0].image, IMG_A);
    assert.deepStrictEqual(shot.choices[1].image, IMG_B);
    assert.strictEqual(sameProjectContent(project, next), false);
  });

  it('脏判断比对图片提示词与语音各字段', () => {
    const base = makeDemo();
    const withImage = withShot(base, 0, (shot) => ({
      ...shot,
      placed: { ...shot.placed, image: { ...IMG_A } },
    }));
    const sameImageAgain = withShot(base, 0, (shot) => ({
      ...shot,
      placed: { ...shot.placed, image: { ...IMG_A } },
    }));
    const otherPrompt = withShot(base, 0, (shot) => ({
      ...shot,
      placed: { ...shot.placed, image: { ...IMG_A, prompt: '另一个提示词' } },
    }));
    const withVoice = withShot(base, 0, (shot) => ({ ...shot, voice: { ...BASE_VOICE } }));
    const slowerVoice = withShot(base, 0, (shot) => ({
      ...shot,
      voice: { ...BASE_VOICE, speed: 1.2 },
    }));
    assert.strictEqual(sameProjectContent(withImage, sameImageAgain), true);
    assert.strictEqual(sameProjectContent(base, withImage), false);
    assert.strictEqual(sameProjectContent(withImage, otherPrompt), false);
    assert.strictEqual(sameProjectContent(base, withVoice), false);
    assert.strictEqual(sameProjectContent(withVoice, slowerVoice), false);
    assert.strictEqual(sameProjectContent(withVoice, withShot(base, 0, (shot) => ({ ...shot, voice: { ...BASE_VOICE } }))), true);
  });
});

describe('候选选择、上片确认与撤销', () => {
  it('选择候选只改 selected，确认应用后才改 placed，撤销可恢复', () => {
    let state: EditorState = createInitialState();
    const before = state.project;
    const original = before.shots[0];
    const candidate: Scene = {
      ...original.choices[1],
      caption: 'AI 配图候选文案',
      image: { ...IMG_A },
    };
    const voice: VoiceAsset = { ...BASE_VOICE, text: original.placed.caption };
    const prepared = withShot(before, 0, (shot) => ({
      ...shot,
      choices: [shot.choices[0], candidate],
      voice,
    }));
    state = editorReducer(state, { type: 'commit', project: prepared });

    const selectedOnly = withShot(state.project, 0, (shot) => ({ ...shot, selected: 1 }));
    state = editorReducer(state, { type: 'commit', project: selectedOnly });
    let shot = state.project.shots[0];
    assert.strictEqual(shot.selected, 1);
    assert.deepStrictEqual(shot.placed, original.placed);
    assert.deepStrictEqual(shot.voice, voice);

    const applied = withShot(state.project, 0, (s) => ({ ...s, placed: { ...s.choices[1] } }));
    state = editorReducer(state, { type: 'commit', project: applied });
    shot = state.project.shots[0];
    assert.strictEqual(shot.placed.caption, 'AI 配图候选文案');
    assert.deepStrictEqual(shot.placed.image, IMG_A);
    assert.deepStrictEqual(shot.voice, voice);
    assert.strictEqual(voiceState(shot), 'stale');

    state = editorReducer(state, { type: 'undo' });
    shot = state.project.shots[0];
    assert.deepStrictEqual(shot.placed, original.placed);
    assert.deepStrictEqual(shot.voice, voice);
    state = editorReducer(state, { type: 'redo' });
    assert.deepStrictEqual(state.project.shots[0].placed.image, IMG_A);

    state = editorReducer(state, { type: 'undo' });
    state = editorReducer(state, { type: 'undo' });
    state = editorReducer(state, { type: 'undo' });
    assert.deepStrictEqual(state.project.shots[0], original);
  });

  it('上片改正文保留语音判定过期，撤销后恢复原画面与语音状态', () => {
    let state = createInitialState();
    const withMedia = attachMedia(state.project);
    state = editorReducer(state, { type: 'commit', project: withMedia });
    const id = state.project.shots[0].id;
    state = editorReducer(state, { type: 'placeEdit', id, patch: { caption: '改动后的正文' } });
    let shot = state.project.shots[0];
    assert.strictEqual(shot.placed.caption, '改动后的正文');
    assert.deepStrictEqual(shot.voice, BASE_VOICE);
    assert.strictEqual(voiceState(shot), 'stale');
    assert.deepStrictEqual(shot.placed.image, IMG_A);

    state = editorReducer(state, { type: 'undo' });
    shot = state.project.shots[0];
    assert.strictEqual(shot.placed.caption, BASE_VOICE.text);
    assert.deepStrictEqual(shot.placed.image, IMG_A);
    assert.deepStrictEqual(shot.voice, BASE_VOICE);
    assert.strictEqual(voiceState(shot), 'ready');
  });

  it('保存结果与当前图片不一致时保持脏标记', () => {
    let state: EditorState = createInitialState();
    const original = state.project;
    const changed = withShot(original, 0, (shot) => ({
      ...shot,
      placed: { ...shot.placed, image: { ...IMG_A } },
    }));
    state = editorReducer(state, { type: 'commit', project: changed });
    state = editorReducer(state, { type: 'markSaved', saved: { ...original } });
    assert.strictEqual(state.dirty, true);
    assert.strictEqual(state.project.revision, 0);
  });
});

describe('画布本地模板候选', () => {
  it('生成模板时保留已付费的图片候选与提示词，总数不超过 3 且有无图版', () => {
    const base = makeDemo();
    const project = withShot(base, 0, (shot) => {
      const img: Scene = { ...shot.choices[0], image: { ...IMG_A }, caption: '旧文案' };
      const tpl: Scene = { ...shot.choices[1], style: 'mint', accent: '' };
      return { ...shot, choices: [img, tpl], placed: { ...tpl } };
    });
    const shot = project.shots[0];
    const build = (style: Scene['style']): Scene => ({
      title: '新标题',
      caption: '新正文',
      style,
      accent: '',
    });
    const choices = buildTemplateChoices(shot, { title: '新标题', caption: '新正文' }, build);
    assert.ok(choices.length <= 3);
    const images = choices.filter((choice) => choice.image);
    assert.strictEqual(images.length, 1);
    assert.deepStrictEqual(images[0].image, IMG_A);
    assert.strictEqual(images[0].title, '新标题');
    assert.strictEqual(images[0].caption, '新正文');
    assert.ok(choices.some((choice) => !choice.image));
  });

  it('已有 3 个图片候选时全部保留不丢图且不超 3 个', () => {
    const base = makeDemo();
    const project = withShot(base, 0, (shot) => {
      const images = [IMG_A, IMG_B, IMG_C].map((image, i) => ({
        ...shot.choices[i % shot.choices.length],
        image: { ...image },
      }));
      return { ...shot, choices: images, placed: { ...images[0] } };
    });
    const shot = project.shots[0];
    const choices = buildTemplateChoices(shot, { title: '新标题', caption: '新正文' }, (style) => ({
      title: '新标题',
      caption: '新正文',
      style,
      accent: '',
    }));
    assert.strictEqual(choices.length, 3);
    assert.deepStrictEqual(
      choices.map((choice) => choice.image?.id),
      [IMG_A.id, IMG_B.id, IMG_C.id],
    );
  });

  it('AI 配图与模板同风格时不阻塞添加无图版式', () => {
    const base = makeDemo();
    const project = withShot(base, 0, (shot) => {
      const img: Scene = { ...shot.choices[0], style: 'mint', image: { ...IMG_A } };
      const tpl: Scene = { ...shot.choices[1], style: 'paper', accent: '' };
      return { ...shot, choices: [img, tpl], placed: { ...img } };
    });
    const shot = project.shots[0];
    assert.strictEqual(nextTemplateStyle(shot), 'mint');
    const onlyImage = withShot(project, 0, (s) => ({ ...s, choices: [s.choices[0]] }));
    assert.strictEqual(nextTemplateStyle(onlyImage.shots[0]), 'mint');
  });
});
