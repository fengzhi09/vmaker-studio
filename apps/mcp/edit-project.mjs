import { randomUUID } from 'node:crypto';

export const FPS = 30;
const STYLES = ['mint', 'paper', 'night'];
const ARTS = ['type', 'paper0', 'paper1', 'paper2'];
const MAX_TIMELINE = 300 * 1800;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LEGACY_SOUND_MODELS = new Set(['local', 'music-2.6', 'music-3.0', 'mcode-music']);
const CUSTOM_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const CN_NUMBERS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const CREATE_KEYS = ['name', 'shots', 'style'];
const CREATE_SHOT_KEYS = ['title', 'caption', 'frames', 'style', 'art'];
const EDIT_KEYS = ['id', 'revision', 'name', 'shots', 'sounds', 'order'];
const SHOT_OP_KEYS = ['op', 'index', 'id', 'from', 'to', 'at', 'title', 'caption', 'style', 'frames', 'selected', 'art'];
const SHOT_PATCH_FIELDS = ['title', 'caption', 'style', 'frames', 'selected', 'art'];
const SOUND_OP_KEYS = [
  'op', 'index', 'soundId', 'id', 'name', 'start', 'offset', 'frames', 'gain',
  'fadeIn', 'fadeOut', 'loop', 'muted', 'kind', 'src', 'sourceFrames', 'model',
];
const SOUND_PATCH_FIELDS = ['name', 'start', 'offset', 'frames', 'gain', 'fadeIn', 'fadeOut', 'loop', 'muted', 'kind'];
const SOUND_CLIP_KEYS = [
  'id', 'kind', 'name', 'src', 'sourceFrames', 'model', 'start', 'offset',
  'frames', 'gain', 'fadeIn', 'fadeOut', 'loop', 'muted',
];

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function makeError(message, code = 'INVALID_INPUT') {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function charLen(text) {
  return Array.from(text).length;
}

export function hasLoneSurrogate(text) {
  return LONE_SURROGATE_RE.test(text);
}

export function assertAllowedKeys(value, allowed, label) {
  if (!isRecord(value)) throw makeError(`${label} 必须是对象`);
  const allow = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) throw makeError(`${label} 含有危险字段：${key}`);
    if (!allow.has(key)) throw makeError(`${label} 含有不支持的字段：${key}`);
  }
}

export function cleanText(value, label, min, max) {
  if (typeof value !== 'string') throw makeError(`${label} 必须是字符串`);
  const text = value.trim();
  if (hasLoneSurrogate(text)) throw makeError(`${label} 包含非法字符`);
  const len = charLen(text);
  if (len < min || len > max) throw makeError(`${label}需为 ${min}-${max} 字`);
  return text;
}

export function validateUuid(value, label = 'id') {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw makeError(`${label} 必须是有效 UUID`);
  return value;
}

function validateStyle(value, label = '样式') {
  if (typeof value !== 'string' || !STYLES.includes(value)) {
    throw makeError(`${label} 必须是 paper、night 或 mint`);
  }
  return value;
}

function validateArt(value) {
  if (typeof value !== 'string' || !ARTS.includes(value)) {
    throw makeError('art 必须是 type、paper0、paper1 或 paper2');
  }
  return value;
}

function validateFrames(value, label = '时长') {
  if (!Number.isInteger(value) || value < 30 || value > 1800) {
    throw makeError(`${label} 必须是 30-1800 之间的整数帧`);
  }
  return value;
}

function actTitle(index) {
  const n = index + 1;
  return `第${n <= 10 ? CN_NUMBERS[n - 1] : n}幕`;
}

function estimateFrames(text) {
  const count = charLen(text.replace(/\s+/g, ''));
  const raw = Math.round((count / 5) * FPS);
  return Math.min(1800, Math.max(90, raw));
}

function buildScene(title, caption, style) {
  return { title, caption, style, accent: '' };
}

function buildShot(spec, index) {
  assertAllowedKeys(spec, CREATE_SHOT_KEYS, `shots[${index}]`);
  const title = spec.title === undefined
    ? actTitle(index)
    : cleanText(spec.title, `第 ${index + 1} 个分镜标题`, 1, 32);
  const caption = spec.caption === undefined
    ? title
    : cleanText(spec.caption, `第 ${index + 1} 个分镜正文`, 1, 64);
  const frames = spec.frames === undefined
    ? estimateFrames(caption)
    : validateFrames(spec.frames, `第 ${index + 1} 个分镜时长`);
  const art = spec.art === undefined ? 'type' : validateArt(spec.art);
  const explicitStyle = spec.style === undefined ? undefined : validateStyle(spec.style);
  const styles = explicitStyle === undefined
    ? [STYLES[index % STYLES.length], STYLES[(index + 1) % STYLES.length]]
    : [explicitStyle, STYLES[(STYLES.indexOf(explicitStyle) + 1) % STYLES.length]];
  const choices = styles.map((style) => buildScene(title, caption, style));
  return {
    id: randomUUID(),
    frames,
    art,
    draft: { title, caption },
    choices,
    selected: 0,
    placed: { ...choices[0] },
  };
}

export function buildProjectFromSpec(args) {
  assertAllowedKeys(args, CREATE_KEYS, '创建参数');
  const name = cleanText(args.name, '项目名', 1, 60);
  const defaultStyle = args.style === undefined ? undefined : validateStyle(args.style, '默认样式');
  if (!Array.isArray(args.shots)) throw makeError('shots 必须是数组');
  if (args.shots.length < 1 || args.shots.length > 300) throw makeError('shots 数量需为 1-300');
  const shots = args.shots.map((item, index) => {
    if (!isRecord(item)) throw makeError(`shots[${index}] 必须是对象`);
    const adjusted = { ...item };
    if (adjusted.style === undefined && defaultStyle !== undefined) adjusted.style = defaultStyle;
    return buildShot(adjusted, index);
  });
  return {
    id: randomUUID(),
    name,
    revision: 0,
    shots,
  };
}

export function buildCloneProject(demo, name) {
  if (!isRecord(demo) || !Array.isArray(demo.shots) || demo.shots.length === 0) {
    throw makeError('示例项目数据无效', 'INVALID_DATA');
  }
  const cleanName = cleanText(name, '项目名', 1, 60);
  const cloned = JSON.parse(JSON.stringify(demo));
  cloned.id = randomUUID();
  cloned.name = cleanName;
  cloned.revision = 0;
  return cloned;
}

function soundVoiceState(shot) {
  const voice = shot.voice;
  if (!isRecord(voice)) return 'none';
  const caption = isRecord(shot.placed) && typeof shot.placed.caption === 'string'
    ? shot.placed.caption
    : '';
  if (voice.text !== caption) return 'stale';
  if (typeof voice.frames === 'number' && typeof shot.frames === 'number' && voice.frames > shot.frames) return 'short';
  return 'ready';
}

export function summarizeProject(project) {
  if (!isRecord(project) || !Array.isArray(project.shots)) {
    throw makeError('项目数据无效', 'INVALID_DATA');
  }
  let cursor = 0;
  const shots = project.shots.map((shot, index) => {
    const frames = typeof shot.frames === 'number' && Number.isFinite(shot.frames) ? shot.frames : 0;
    const start = cursor;
    cursor += frames;
    const placed = isRecord(shot.placed) ? shot.placed : {};
    const draft = isRecord(shot.draft) ? shot.draft : {};
    const media = {};
    if (isRecord(placed.image) && typeof placed.image.id === 'string') media.image = placed.image.id;
    if (isRecord(placed.animation) && typeof placed.animation.id === 'string') {
      media.animation = placed.animation.id;
      if (typeof placed.animation.frames === 'number') media.animationFrames = placed.animation.frames;
    }
    const entry = {
      index,
      id: shot.id,
      start,
      frames,
      end: start + frames,
      title: typeof draft.title === 'string' ? draft.title : (typeof placed.title === 'string' ? placed.title : ''),
      caption: typeof draft.caption === 'string' ? draft.caption : (typeof placed.caption === 'string' ? placed.caption : ''),
      style: typeof placed.style === 'string' ? placed.style : '',
      art: shot.art,
      selected: shot.selected,
      choiceCount: Array.isArray(shot.choices) ? shot.choices.length : 0,
      voiceState: soundVoiceState(shot),
    };
    if (Object.keys(media).length > 0) entry.media = media;
    if (isRecord(shot.text)) entry.hasText = true;
    if (isRecord(shot.motion)) entry.hasMotion = true;
    if (Array.isArray(shot.models3d) && shot.models3d.length > 0) entry.modelCount = shot.models3d.length;
    return entry;
  });
  const sounds = (Array.isArray(project.sounds) ? project.sounds : []).map((clip, index) => ({
    index,
    id: clip.id,
    kind: clip.kind,
    name: clip.name,
    start: clip.start,
    end: clip.start + clip.frames,
    frames: clip.frames,
    offset: clip.offset,
    sourceFrames: clip.sourceFrames,
    gain: clip.gain,
    fadeIn: clip.fadeIn,
    fadeOut: clip.fadeOut,
    loop: clip.loop,
    muted: clip.muted,
  }));
  const result = {
    id: project.id,
    name: project.name,
    revision: project.revision,
    shotCount: project.shots.length,
    totalFrames: cursor,
    durationSec: Number((cursor / FPS).toFixed(2)),
    shots,
    sounds,
  };
  if (isRecord(project.series)) result.series = project.series;
  return result;
}

function resolveShotIndex(shots, ref, label) {
  const hasIndex = ref.index !== undefined;
  const hasId = ref.id !== undefined;
  if (!hasIndex && !hasId) throw makeError(`${label}需要 index 或 id`);
  let fromIndex;
  if (hasIndex) {
    if (!Number.isInteger(ref.index) || ref.index < 0 || ref.index >= shots.length) {
      throw makeError(`${label}的 index 超出范围`);
    }
    fromIndex = ref.index;
  }
  let fromId;
  if (hasId) {
    if (typeof ref.id !== 'string' || !UUID_RE.test(ref.id)) throw makeError(`${label}的 id 必须是有效 UUID`);
    fromId = shots.findIndex((shot) => shot.id === ref.id);
    if (fromId === -1) throw makeError(`${label}未找到对应分镜：${ref.id}`);
  }
  if (hasIndex && hasId && fromIndex !== fromId) throw makeError(`${label}的 index 与 id 指向不同分镜`);
  return hasIndex ? fromIndex : fromId;
}

function assertShotFramesFit(shot, frames, label) {
  if (Array.isArray(shot.models3d)) {
    const overflow = shot.models3d.some((clip) => isRecord(clip) && typeof clip.end === 'number' && clip.end > frames);
    if (overflow) throw makeError(`${label}：缩短时长会截断 3D 物体`);
  }
  const motion = shot.motion;
  if (isRecord(motion)) {
    const tracks = [motion.main, ...(Array.isArray(motion.layers) ? motion.layers : [])];
    const keyOverflow = tracks.some((track) =>
      isRecord(track) && Array.isArray(track.keys)
      && track.keys.some((key) => isRecord(key) && typeof key.frame === 'number' && key.frame >= frames));
    const layerOverflow = Array.isArray(motion.layers)
      && motion.layers.some((layer) => isRecord(layer) && typeof layer.end === 'number' && layer.end > frames);
    if (keyOverflow || layerOverflow) throw makeError(`${label}：缩短时长会截断动态画面关键帧或叠加层`);
  }
}

function validateSelected(shot, value, label) {
  const choices = Array.isArray(shot.choices) ? shot.choices : [];
  if (!Number.isInteger(value) || value < 0 || value >= choices.length) {
    throw makeError(`${label} selected 超出候选范围`);
  }
  return value;
}

function applyShotUpdate(shots, raw, label) {
  if (raw.from !== undefined || raw.to !== undefined || raw.at !== undefined) {
    throw makeError(`${label} update 不支持 from/to/at`);
  }
  const index = resolveShotIndex(shots, raw, label);
  const hasPatch = SHOT_PATCH_FIELDS.some((key) => raw[key] !== undefined);
  if (!hasPatch) throw makeError(`${label} update 至少需要修改一个字段`);
  const shot = shots[index];
  if (!isRecord(shot.placed)) shot.placed = {};
  if (!isRecord(shot.draft)) shot.draft = { title: '', caption: '' };
  const oldTitle = typeof shot.draft.title === 'string' ? shot.draft.title : (typeof shot.placed.title === 'string' ? shot.placed.title : '');
  const oldCaption = typeof shot.draft.caption === 'string' ? shot.draft.caption : (typeof shot.placed.caption === 'string' ? shot.placed.caption : '');
  const oldSelected = shot.selected;
  const targetSelected = raw.selected === undefined
    ? oldSelected
    : validateSelected(shot, raw.selected, label);
  const choices = Array.isArray(shot.choices) ? shot.choices : [];

  if (raw.title !== undefined) {
    const title = cleanText(raw.title, `${label}标题`, 1, 32);
    shot.draft = { ...shot.draft, title };
    shot.placed = { ...shot.placed, title };
    shot.choices = choices.map((choice, ci) => {
      if (!isRecord(choice)) return choice;
      if (choice.title === oldTitle || ci === oldSelected || ci === targetSelected) {
        return { ...choice, title };
      }
      return choice;
    });
  }
  if (raw.caption !== undefined) {
    const caption = cleanText(raw.caption, `${label}字幕`, 1, 64);
    shot.draft = { ...shot.draft, caption };
    shot.placed = { ...shot.placed, caption };
    shot.choices = (Array.isArray(shot.choices) ? shot.choices : choices).map((choice, ci) => {
      if (!isRecord(choice)) return choice;
      if (choice.caption === oldCaption || ci === oldSelected || ci === targetSelected) {
        return { ...choice, caption };
      }
      return choice;
    });
  }
  if (raw.style !== undefined) {
    const style = validateStyle(raw.style, `${label}样式`);
    shot.placed = { ...shot.placed, style };
    if (Array.isArray(shot.choices)) {
      shot.choices = shot.choices.map((choice, ci) => (
        isRecord(choice) && (ci === targetSelected || ci === oldSelected)
          ? { ...choice, style }
          : choice
      ));
    }
  }
  if (raw.frames !== undefined) {
    const frames = validateFrames(raw.frames, `${label}时长`);
    assertShotFramesFit(shot, frames, label);
    shot.frames = frames;
  }
  if (raw.art !== undefined) {
    shot.art = validateArt(raw.art);
  }
  if (raw.selected !== undefined) {
    shot.selected = targetSelected;
    const chosen = Array.isArray(shot.choices) ? shot.choices[targetSelected] : undefined;
    if (isRecord(chosen)) shot.placed = JSON.parse(JSON.stringify(chosen));
  }
}

function applyShotInsert(shots, raw, label) {
  if (raw.id !== undefined || raw.from !== undefined || raw.to !== undefined) {
    throw makeError(`${label} insert 不支持 id/from/to`);
  }
  if (raw.at !== undefined && raw.index !== undefined && raw.at !== raw.index) {
    throw makeError(`${label} insert 的 at 与 index 不一致`);
  }
  const position = raw.at ?? raw.index ?? shots.length;
  if (!Number.isInteger(position) || position < 0 || position > shots.length) {
    throw makeError(`${label} insert 的插入位置超出范围`);
  }
  if (shots.length >= 300) throw makeError('分镜数量最多 300 个');
  const spec = {};
  for (const key of CREATE_SHOT_KEYS) {
    if (raw[key] !== undefined) spec[key] = raw[key];
  }
  const shot = buildShot(spec, position);
  if (raw.selected !== undefined) {
    const selected = validateSelected(shot, raw.selected, label);
    shot.selected = selected;
    shot.placed = JSON.parse(JSON.stringify(shot.choices[selected]));
  }
  shots.splice(position, 0, shot);
}

function applyShotDelete(shots, raw, label) {
  if (raw.from !== undefined || raw.to !== undefined || raw.at !== undefined) {
    throw makeError(`${label} delete 不支持 from/to/at`);
  }
  if (SHOT_PATCH_FIELDS.some((key) => raw[key] !== undefined)) {
    throw makeError(`${label} delete 不支持同时修改字段`);
  }
  const index = resolveShotIndex(shots, raw, label);
  if (shots.length <= 1) throw makeError('至少保留 1 个分镜，不能删除最后一个');
  shots.splice(index, 1);
}

function applyShotMove(shots, raw, label) {
  if (raw.at !== undefined || SHOT_PATCH_FIELDS.some((key) => raw[key] !== undefined)) {
    throw makeError(`${label} move 不支持同时修改字段`);
  }
  if (raw.from !== undefined && raw.index !== undefined && raw.from !== raw.index) {
    throw makeError(`${label} move 的 from 与 index 不一致`);
  }
  const ref = { index: raw.from ?? raw.index, id: raw.id };
  const from = resolveShotIndex(shots, ref, label);
  if (raw.to === undefined) throw makeError(`${label} move 需要 to`);
  if (!Number.isInteger(raw.to) || raw.to < 0 || raw.to >= shots.length) {
    throw makeError(`${label} move 的 to 超出范围`);
  }
  if (from === raw.to) return;
  const [moved] = shots.splice(from, 1);
  shots.splice(raw.to, 0, moved);
}

function resolveSoundIndex(sounds, raw, label) {
  const hasIndex = raw.index !== undefined;
  const hasSoundId = raw.soundId !== undefined;
  const hasId = raw.id !== undefined;
  if (hasSoundId && hasId && raw.soundId !== raw.id) throw makeError(`${label} soundId 与 id 不一致`);
  const refId = hasSoundId ? raw.soundId : raw.id;
  if (!hasIndex && refId === undefined) throw makeError(`${label}需要 index 或 soundId`);
  let fromIndex;
  if (hasIndex) {
    if (!Number.isInteger(raw.index) || raw.index < 0 || raw.index >= sounds.length) {
      throw makeError(`${label}的 index 超出范围`);
    }
    fromIndex = raw.index;
  }
  let fromId;
  if (refId !== undefined) {
    if (typeof refId !== 'string' || !UUID_RE.test(refId)) throw makeError(`${label}的 soundId 必须是有效 UUID`);
    fromId = sounds.findIndex((clip) => clip.id === refId);
    if (fromId === -1) throw makeError(`${label}未找到对应音轨：${refId}`);
  }
  if (hasIndex && refId !== undefined && fromIndex !== fromId) throw makeError(`${label}的 index 与 soundId 指向不同音轨`);
  return hasIndex ? fromIndex : fromId;
}

function validSoundModel(value) {
  if (typeof value !== 'string') return false;
  if (LEGACY_SOUND_MODELS.has(value)) return true;
  let model;
  if (value.startsWith('ace-step:')) model = value.slice('ace-step:'.length);
  else if (value.startsWith('minimax-compatible:')) model = value.slice('minimax-compatible:'.length);
  else return false;
  return CUSTOM_MODEL_RE.test(model) && !/^(sk|ak|pk)-/i.test(model);
}

function cleanSoundName(value, label) {
  if (typeof value !== 'string') throw makeError(`${label} 必须是字符串`);
  const text = value.trim();
  if (charLen(text) < 1 || charLen(text) > 100) throw makeError(`${label}需为 1-100 字`);
  if (/[\p{Cc}\p{Cs}]/u.test(text)) throw makeError(`${label}包含非法字符`);
  return text;
}

function validateSoundClip(clip, label) {
  if (!isRecord(clip)) throw makeError(`${label} 必须是对象`);
  for (const key of Object.keys(clip)) {
    if (!SOUND_CLIP_KEYS.includes(key)) throw makeError(`${label} 含有不支持的字段：${key}`);
  }
  if (typeof clip.id !== 'string' || !UUID_RE.test(clip.id)) throw makeError(`${label} id 必须是有效 UUID`);
  if (clip.kind !== 'music' && clip.kind !== 'effect') throw makeError(`${label} kind 必须是 music 或 effect`);
  if (typeof clip.name !== 'string') throw makeError(`${label} name 必须是字符串`);
  const name = clip.name.trim();
  if (charLen(name) < 1 || charLen(name) > 100 || /[\p{Cc}\p{Cs}]/u.test(name)) {
    throw makeError(`${label} name 不合法`);
  }
  if (typeof clip.src !== 'string' || !HEX64_RE.test(clip.src)) throw makeError(`${label} src 必须是 64 位小写十六进制`);
  if (!Number.isInteger(clip.sourceFrames) || clip.sourceFrames < 1 || clip.sourceFrames > 18000) {
    throw makeError(`${label} sourceFrames 超出范围`);
  }
  if (!validSoundModel(clip.model)) throw makeError(`${label} model 无效`);
  if (!Number.isInteger(clip.start) || clip.start < 0 || clip.start >= MAX_TIMELINE) throw makeError(`${label} start 超出范围`);
  if (!Number.isInteger(clip.offset) || clip.offset < 0 || clip.offset > MAX_TIMELINE) throw makeError(`${label} offset 超出范围`);
  if (!Number.isInteger(clip.frames) || clip.frames < 1 || clip.frames > MAX_TIMELINE) throw makeError(`${label} frames 超出范围`);
  if (typeof clip.gain !== 'number' || !Number.isFinite(clip.gain) || clip.gain < 0 || clip.gain > 1) {
    throw makeError(`${label} gain 需在 0-1 之间`);
  }
  if (!Number.isInteger(clip.fadeIn) || clip.fadeIn < 0 || clip.fadeIn > MAX_TIMELINE) throw makeError(`${label} fadeIn 超出范围`);
  if (!Number.isInteger(clip.fadeOut) || clip.fadeOut < 0 || clip.fadeOut > MAX_TIMELINE) throw makeError(`${label} fadeOut 超出范围`);
  if (typeof clip.loop !== 'boolean' || typeof clip.muted !== 'boolean') throw makeError(`${label} loop/muted 必须是布尔值`);
  if (!(clip.offset < clip.sourceFrames) || !(clip.loop || clip.offset + clip.frames <= clip.sourceFrames)) {
    throw makeError(`${label} 入点或时长超出源文件范围`);
  }
  if (clip.fadeIn + clip.fadeOut > clip.frames) throw makeError(`${label} 淡入淡出总时长不能超过片段`);
}

function validateSoundList(sounds) {
  if (!Array.isArray(sounds)) throw makeError('sounds 必须是数组');
  if (sounds.length > 64) throw makeError('音轨数量最多 64 条');
  const seen = new Set();
  sounds.forEach((clip, index) => {
    validateSoundClip(clip, `sounds[${index}]`);
    const key = clip.id.toLowerCase();
    if (seen.has(key)) throw makeError(`音轨编号重复：${clip.id}`);
    seen.add(key);
  });
}

function applySoundOp(sounds, raw, label) {
  assertAllowedKeys(raw, SOUND_OP_KEYS, label);
  let op = raw.op;
  if (op === undefined) {
    if (raw.src !== undefined || raw.sourceFrames !== undefined || raw.model !== undefined) op = 'add';
    else if (raw.index !== undefined || raw.soundId !== undefined || raw.id !== undefined) op = 'update';
    else throw makeError(`${label} 需要 op 或指定目标音轨`);
  }
  if (op !== 'update' && op !== 'add' && op !== 'remove') {
    throw makeError(`${label} op 必须是 update、add 或 remove`);
  }
  if (op === 'update') {
    if (raw.src !== undefined || raw.sourceFrames !== undefined || raw.model !== undefined) {
      throw makeError(`${label} update 不支持修改 src/sourceFrames/model`);
    }
    if (!SOUND_PATCH_FIELDS.some((key) => raw[key] !== undefined)) {
      throw makeError(`${label} update 至少需要修改一个字段`);
    }
    const index = resolveSoundIndex(sounds, raw, label);
    const current = sounds[index];
    const next = { ...current };
    for (const key of SOUND_PATCH_FIELDS) {
      if (raw[key] === undefined) continue;
      next[key] = key === 'name' ? cleanSoundName(raw[key], `${label} name`) : raw[key];
    }
    sounds[index] = next;
    validateSoundClip(next, label);
    return;
  }
  if (op === 'remove') {
    if (raw.index === undefined && raw.soundId === undefined && raw.id === undefined) {
      throw makeError(`${label} remove 需要 index 或 soundId`);
    }
    if (SOUND_PATCH_FIELDS.some((key) => raw[key] !== undefined) || raw.src !== undefined
      || raw.sourceFrames !== undefined || raw.model !== undefined) {
      throw makeError(`${label} remove 不支持同时修改字段`);
    }
    const index = resolveSoundIndex(sounds, raw, label);
    sounds.splice(index, 1);
    return;
  }
  if (raw.index !== undefined || raw.soundId !== undefined || raw.id !== undefined) {
    throw makeError(`${label} add 不支持 index/soundId/id`);
  }
  for (const required of ['kind', 'name', 'src', 'sourceFrames', 'model', 'start', 'frames']) {
    if (raw[required] === undefined) throw makeError(`${label} add 缺少字段：${required}`);
  }
  if (sounds.length >= 64) throw makeError('音轨数量最多 64 条');
  const clip = {
    id: randomUUID(),
    kind: raw.kind,
    name: cleanSoundName(raw.name, `${label} name`),
    src: raw.src,
    sourceFrames: raw.sourceFrames,
    model: raw.model,
    start: raw.start,
    offset: raw.offset ?? 0,
    frames: raw.frames,
    gain: raw.gain ?? 1,
    fadeIn: raw.fadeIn ?? 0,
    fadeOut: raw.fadeOut ?? 0,
    loop: raw.loop ?? false,
    muted: raw.muted ?? false,
  };
  validateSoundClip(clip, label);
  sounds.push(clip);
}

export function applyProjectEdit(project, args) {
  if (!isRecord(project) || !Array.isArray(project.shots)) throw makeError('项目数据无效', 'INVALID_DATA');
  assertAllowedKeys(args, EDIT_KEYS, '编辑参数');
  if (typeof args.id !== 'string' || !UUID_RE.test(args.id)) throw makeError('项目 id 必须是有效 UUID');
  if (!Number.isInteger(args.revision) || args.revision < 0) throw makeError('revision 必须是非负整数');
  if (args.id.toLowerCase() !== String(project.id).toLowerCase()) throw makeError('项目 id 与读取到的工程不一致');
  if (args.revision !== project.revision) {
    throw makeError(`项目版本冲突：当前版本 ${project.revision}，提交版本 ${args.revision}`, 'CONFLICT');
  }
  const next = JSON.parse(JSON.stringify(project));
  if (args.name !== undefined) {
    next.name = cleanText(args.name, '项目名', 1, 60);
  }
  if (args.shots !== undefined) {
    if (!Array.isArray(args.shots)) throw makeError('shots 必须是数组');
    args.shots.forEach((raw, i) => {
      const label = `shots[${i}]`;
      assertAllowedKeys(raw, SHOT_OP_KEYS, label);
      let op = raw.op;
      if (op === undefined) {
        const hasPatch = SHOT_PATCH_FIELDS.some((key) => raw[key] !== undefined);
        if (raw.to !== undefined && !hasPatch && (raw.from !== undefined || raw.index !== undefined || raw.id !== undefined)) op = 'move';
        else if (raw.index !== undefined || raw.id !== undefined) op = 'update';
        else op = 'insert';
      }
      if (op === 'update') applyShotUpdate(next.shots, raw, label);
      else if (op === 'insert') applyShotInsert(next.shots, raw, label);
      else if (op === 'delete') applyShotDelete(next.shots, raw, label);
      else if (op === 'move') applyShotMove(next.shots, raw, label);
      else throw makeError(`${label} op 必须是 update、insert、delete 或 move`);
    });
  }
  if (args.order !== undefined) {
    if (!Array.isArray(args.order)) throw makeError('order 必须是数组');
    if (args.order.length !== next.shots.length) throw makeError('order 长度必须等于分镜数量');
    const seen = new Set();
    for (const value of args.order) {
      if (!Number.isInteger(value) || value < 0 || value >= next.shots.length) {
        throw makeError('order 含有超出范围的分镜序号');
      }
      if (seen.has(value)) throw makeError('order 含有重复的分镜序号');
      seen.add(value);
    }
    next.shots = args.order.map((index) => next.shots[index]);
  }
  if (args.sounds !== undefined) {
    if (!Array.isArray(args.sounds)) throw makeError('sounds 必须是数组');
    const hadSounds = Array.isArray(next.sounds);
    const sounds = hadSounds ? next.sounds : [];
    args.sounds.forEach((raw, i) => {
      const label = `sounds[${i}]`;
      applySoundOp(sounds, raw, label);
    });
    if (hadSounds || sounds.length > 0) next.sounds = sounds;
    if (next.sounds !== undefined) validateSoundList(next.sounds);
  }
  return next;
}
