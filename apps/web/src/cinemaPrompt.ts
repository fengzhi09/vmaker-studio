import { CinemaSchema, assetKinds, stageModel, type Camera, type Cinema, type LibraryAsset, type Shot } from '@vmaker/shared';

const perspective = {
  远景: '广角交代环境', 全景: '保留全身和脚下空间', 中景: '腰部以上', 近景: '胸部以上', 特写: '突出表情或道具细节',
};
const lighting = {
  晨雾侧光: '左侧低日，薄雾散射', 正午顺光: '高位正面光，阴影短',
  夕阳逆光: '金色轮廓，面部保留暗部细节', 冷调侧光: '偏蓝右侧光，左侧压暗', 暖调侧光: '琥珀左侧光，右侧弱补光',
};

export function cameraOf({ framing, angle, move, focus, light }: Cinema): Camera {
  return { framing, angle, move, focus, light };
}

export function sameAsset(a?: LibraryAsset, b?: LibraryAsset) {
  if (a === b) return true;
  if (!a || !b || a.id !== b.id || a.model !== b.model || a.color !== b.color
    || a.name !== b.name || a.description !== b.description || a.kind !== b.kind
    || a.series !== b.series) return false;
  if (a.kind === 'scene' && b.kind === 'scene') {
    return a.image?.id === b.image?.id && a.image?.brief === b.image?.brief && a.image?.model === b.image?.model;
  }
  if (a.kind !== 'character' || b.kind !== 'character') return true;
  const x = a.design, y = b.design;
  const px = a.portrait, py = b.portrait;
  return x?.sheet === y?.sheet && x?.src === y?.src && x?.look === y?.look && x?.style === y?.style
    && x?.layout === y?.layout && x?.outfit === y?.outfit && x?.brief === y?.brief
    && px?.id === py?.id && px?.brief === py?.brief && px?.model === py?.model
    && a.voice === b.voice && a.speed === b.speed;
}

function assetLine(asset: LibraryAsset, image: boolean) {
  const rich = image
    ? (asset.kind === 'scene' ? asset.image?.brief : asset.kind === 'character' ? (asset.portrait?.brief ?? asset.design?.brief) : undefined)
    : undefined;
  const body = (rich ? Array.from(rich).slice(0, 120).join('') : asset.description).trim();
  const hasCustomVisual = (asset.kind === 'scene' && !!asset.image) || (asset.kind === 'character' && !!(asset.portrait || asset.design));
  // 避免「雨夜霓虹街角，雨夜霓虹街角，…」或「林深，林深，…」口吃重复
  const detail = !body || body === asset.name
    ? asset.name
    : body.startsWith(asset.name) && /^[\s，,、：:·—\-]/.test(body.slice(asset.name.length))
      ? body
      : `${asset.name}，${body}`;
  if (asset.kind === 'action') return detail;
  if (image && hasCustomVisual) return detail;
  return detail + ' ' + asset.color + (image ? '' : '（' + stageModel(asset.model) + '）');
}

export function allCharacters(c?: Cinema): Extract<LibraryAsset, { kind: 'character' }>[] {
  if (!c) return [];
  const list: Extract<LibraryAsset, { kind: 'character' }>[] = [];
  const seen = new Set<string>();
  const push = (item?: Extract<LibraryAsset, { kind: 'character' }>) => {
    if (!item || seen.has(item.id)) return;
    seen.add(item.id);
    list.push(item);
  };
  push(c.characterAsset);
  for (const item of c.characterAssets ?? []) push(item);
  return list;
}

/** 收集镜头关联的全部角色参考图（含显式 reference 与多人物定妆/设计图），去重后最多 6 张。 */
export function characterReferenceIds(c?: Cinema): string[] {
  if (!c) return [];
  const ids: string[] = [];
  const push = (id?: string) => {
    if (id && !ids.includes(id) && ids.length < 6) ids.push(id);
  };
  push(c.reference);
  for (const item of allCharacters(c)) {
    push(item.portrait?.id ?? item.design?.sheet);
  }
  return ids;
}

export function previousEnding(c: Cinema, previous?: Shot) {
  const last = previous?.cinema;
  if (!last?.end || previous?.form === 'template') return;
  if (last.reference !== c.reference) return;
  if (c.characterAsset || last.characterAsset ? !sameAsset(c.characterAsset, last.characterAsset) : c.character !== last.character) return;
  if (c.sceneAsset || last.sceneAsset ? !sameAsset(c.sceneAsset, last.sceneAsset) : c.scene !== last.scene) return;
  return last.end;
}

export function cinemaPrompt(shot: Shot, previous: Shot | undefined, image: boolean): string {
  const c = shot.cinema;
  if (!c) return '';
  const chars = allCharacters(c);
  const character = chars.length
    ? chars.map((item) => assetLine(item, image)).join('；')
    : c.character;
  const scene = c.sceneAsset ? assetLine(c.sceneAsset, image) : c.scene;
  const action = c.actionAsset ? assetLine(c.actionAsset, image) : c.action;
  const start = c.start || previousEnding(c, previous);
  const lens = [
    c.framing && (image ? c.framing + '，' + perspective[c.framing] : c.framing),
    c.angle, c.move && (image ? c.move + '中的定格' : c.move),
    c.focus && (image ? c.focus === '浅焦' ? '浅焦，主体清晰背景虚化' : '深焦，远近清晰' : c.focus),
  ].filter(Boolean).join('，');
  const charRefs = characterReferenceIds(c);
  const sceneRef = c.sceneReference && !charRefs.includes(c.sceneReference) ? c.sceneReference : undefined;
  const refLine = !image
    ? ''
    : charRefs.length > 1 && sceneRef
      ? `图1至图${charRefs.length}依次参考各角色（保持各自五官、发型和服饰一致），图${charRefs.length + 1}参考场景环境与光影，按本镜重新构图。`
      : charRefs.length > 1
        ? `图1至图${charRefs.length}依次参考各角色（保持各自五官、发型和服饰一致），按本镜重新构图。`
        : charRefs.length === 1 && sceneRef
          ? '图1仅参考角色（保持五官、发型和服饰），图2参考场景环境与光影，按本镜重新构图。'
          : charRefs.length === 1
            ? '图1仅参考角色，保持五官、发型和服饰，按本镜重新构图。'
            : sceneRef
              ? '图1参考场景环境、建筑结构与光影氛围，按本镜重新构图。'
              : '';
  return [
    refLine,
    character && '固定角色与服饰道具：' + character,
    scene && '场景与轴线不反转：' + scene,
    start && (c.start ? '起势：' : '承上镜落点起势：') + start,
    action && '主动作：' + action,
    c.end && '落点：' + c.end,
    lens && '摄影：' + lens,
    c.light && '主光：' + c.light + '，' + lighting[c.light],
  ].filter(Boolean).join('\n');
}

/** 仅按剩余额度裁短 AI 草拟的补充建议。作者自己的说明另有完整预算。 */
export function suggestedPrompt(text: string, shot: Shot, previous?: Shot) {
  const detail = cinemaPrompt(shot, previous, true);
  if (!detail || !text) return text;
  const prefix = detail + '\n16:9 单幅定格，上下区域保留环境细节，画面铺满，无黑边无文字。\n';
  return prefix + Array.from(text).slice(0, 1500 - Array.from(prefix).length).join('');
}

export function imageParams(
  prompt: string,
  reference?: string,
  sceneReference?: string,
  characterReferences?: string[],
) {
  const charRefs: string[] = [];
  const push = (id?: string) => {
    if (id && !charRefs.includes(id) && charRefs.length < 6) charRefs.push(id);
  };
  push(reference);
  for (const id of characterReferences ?? []) push(id);
  const primary = charRefs[0];
  const scene = sceneReference && !charRefs.includes(sceneReference) ? sceneReference : undefined;
  return {
    prompt,
    ...(primary ? { reference: primary } : {}),
    ...(charRefs.length > 1 ? { characterReferences: charRefs } : {}),
    ...(scene ? { sceneReference: scene } : {}),
  };
}

export function cleanCinema(draft: Cinema): Cinema | undefined {
  const entries = Object.entries(draft)
    .map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value])
    .filter(([, value]) => value);
  if (entries.length) return CinemaSchema.parse(Object.fromEntries(entries));
}

export type Scope = 'one' | 'rest' | 'all';
export type Group = 'setting' | 'action' | 'camera' | 'all';

export function mergeCinema(current: Cinema | undefined, copy: Cinema): Cinema {
  const next = { ...current, ...copy };
  for (const kind of assetKinds) {
    const key = `${kind}Asset` as const;
    if (copy[kind] && !copy[key]) delete next[key];
    if (copy[key] && current?.[kind]) next[kind] = current[kind];
  }
  return next;
}

export function applyCinema(shots: Shot[], index: number, value: Cinema, scope: Scope, group: Group) {
  const { character, scene, reference, sceneReference, start, action, end, characterAsset, characterAssets, sceneAsset, actionAsset } = value;
  const copy = cleanCinema({
    setting: { character, scene, reference, sceneReference, characterAsset, characterAssets, sceneAsset },
    action: { start, action, end, actionAsset },
    camera: cameraOf(value), all: value,
  }[group]);
  const cinema = cleanCinema(value);
  return shots.map((shot, i) => {
    if (i === index) return { ...shot, cinema };
    if (!copy || scope === 'one' || (scope === 'rest' && i < index)) return shot;
    return { ...shot, cinema: mergeCinema(shot.cinema, copy) };
  });
}
