import {
  assetLimits, CharacterBriefSchema, CharacterDesignSchema, ModelLibrarySchema,
  type CharacterDesign, type DetailLevel, type LibraryAsset, type ModelAsset,
} from '@vmaker/shared';
import { nextModelName } from './modelClips';
import { rpc } from './rpc';

export const SHEET_WIDTH = 5120;
export const SHEET_HEIGHT = 3328;
export const LEGACY_SHEET_WIDTH = 4096;
export const LEGACY_SHEET_HEIGHT = 3072;
const MAX_IMPORT_BYTES = 4 * 1024 * 1024;
const JPEG_PREFIX = 'data:image/jpeg;base64,';

export type PanoramaLayout = 'atlas126' | 'legacy108';
export type SheetFormat = PanoramaLayout | 'basic';

export const PANORAMA_FORMATS: Record<SheetFormat, string> = {
  atlas126: '126 格 · 18×7',
  legacy108: '108 格 · 12×9',
  basic: '基础设计图 · 7×3',
};

export type OutfitChoice = { value: number; label: string };
const atlasOutfits: readonly OutfitChoice[] = [
  { value: 0, label: '主装（首行）' },
  { value: 1, label: '春季 · 第一套' },
  { value: 2, label: '春季 · 第二套' },
  { value: 3, label: '夏季 · 第一套' },
  { value: 4, label: '夏季 · 第二套' },
  { value: 5, label: '秋季 · 第一套' },
  { value: 6, label: '秋季 · 第二套' },
  { value: 7, label: '冬季 · 第一套' },
  { value: 8, label: '冬季 · 第二套' },
  { value: 9, label: '工作服 · 第一套' },
  { value: 10, label: '工作服 · 第二套' },
  { value: 11, label: '居家服 · 第一套' },
  { value: 12, label: '居家服 · 第二套' },
];
const legacyOutfits: readonly OutfitChoice[] = [
  { value: 0, label: '主装（首行）' },
  { value: 1, label: '服装 1' },
  { value: 2, label: '服装 2' },
  { value: 3, label: '服装 3' },
  { value: 4, label: '服装 4' },
];

export function outfitChoices(layout: PanoramaLayout): readonly OutfitChoice[] {
  return layout === 'legacy108' ? legacyOutfits : atlasOutfits;
}

export function maxOutfit(layout: PanoramaLayout) {
  return layout === 'legacy108' ? 4 : 12;
}

export function normalizeOutfit(layout: PanoramaLayout, value: number | undefined) {
  const number = typeof value === 'number' && Number.isInteger(value) ? value : 0;
  return Math.min(maxOutfit(layout), Math.max(0, number));
}

export function preferredLayout(width: number, height: number): PanoramaLayout {
  if (width <= 0 || height <= 0) return 'atlas126';
  return Math.abs(width / height - 4 / 3) < 0.01 ? 'legacy108' : 'atlas126';
}

export function sheetSize(layout?: PanoramaLayout) {
  return layout === 'legacy108'
    ? { width: LEGACY_SHEET_WIDTH, height: LEGACY_SHEET_HEIGHT }
    : { width: SHEET_WIDTH, height: SHEET_HEIGHT };
}

function abortIf(signal: AbortSignal) {
  if (!signal.aborted) return;
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  throw error;
}

export async function readReferenceFile(file: File) {
  if (!file.size || !/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('请选择一张 JPG、PNG 或 WebP 图片。');
  const image = await createImageBitmap(file).catch(() => { throw new Error('无法读取参考图，请换一张图片。'); });
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 2048 / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(scale * image.width));
    canvas.height = Math.max(1, Math.round(scale * image.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法处理参考图，请重新打开页面后再试。');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [.92, .8, .65]) {
      const url = canvas.toDataURL('image/jpeg', quality);
      if (url.startsWith(JPEG_PREFIX) && url.length < 4 * 1024 * 1024 * 4 / 3) {
        return { reference: url, width: image.width, height: image.height };
      }
    }
    throw new Error('参考图无法转为 4 MiB 以内的 JPEG，请换一张图片。');
  } finally {
    image.close();
  }
}

export async function readReference(file: File) {
  return (await readReferenceFile(file)).reference;
}

function base64Bytes(encoded: string) {
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  return Math.floor(encoded.length * 3 / 4) - padding;
}

// 本机归一：按版式整幅缩放为 JPEG（126 格 5120 × 3328，旧 108 格 4096 × 3072），不裁切、不拆图。
export async function encodePanoramaSheet(file: File, signal: AbortSignal, layout?: PanoramaLayout) {
  if (!file.size || !/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('请选择一张 JPG、PNG 或 WebP 图片。');
  const image = await createImageBitmap(file).catch(() => { throw new Error('无法读取参考图，请换一张图片。'); });
  try {
    abortIf(signal);
    const { width, height } = sheetSize(layout);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法处理参考图，请重新打开页面后再试。');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [.92, .86, .8, .74, .68, .62, .56, .5, .44, .38, .32, .26, .2, .15, .1]) {
      abortIf(signal);
      const url = canvas.toDataURL('image/jpeg', quality);
      if (!url.startsWith(JPEG_PREFIX)) continue;
      const encoded = url.slice(JPEG_PREFIX.length);
      if (base64Bytes(encoded) <= MAX_IMPORT_BYTES) return encoded;
    }
    throw new Error('参考图无法压缩为 4 MiB 以内的 JPEG，请换一张图片。');
  } finally {
    image.close();
  }
}

export function shortDescription(design: CharacterDesign) {
  const text = design.brief?.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return text ? Array.from(text).slice(0, assetLimits.character).join('') : '参考图人物';
}

export function briefProblem(brief: string, reference?: string) {
  const checked = CharacterBriefSchema.safeParse(brief);
  if (!checked.success) return checked.error.issues[0].message;
  if (!checked.data && !reference) return '请填写人物描述或选择一张参考图。';
  return '';
}

export async function importDesign(layout: PanoramaLayout, imported: string, signal: AbortSignal, brief?: string) {
  const reply = await rpc<{ sheet: string }>('character.design.one', { layout, imported }, { signal });
  const sheet = CharacterDesignSchema.shape.sheet.safeParse(reply?.sheet);
  if (!sheet.success) throw new Error('未收到有效的设计图，请检查本机服务。');
  return CharacterDesignSchema.parse({
    sheet: sheet.data, style: 'casual', look: 1, layout, outfit: 0,
    brief: brief?.trim() || undefined,
  });
}

const DATA_IMAGE_PREFIX = /^data:image\/[a-z0-9.+-]+;base64,/i;
const BASE64_BODY = /^[A-Za-z0-9+/]+={0,2}$/;

// fetchMediaBase64 返回裸 base64，上传文件返回 data URL；两种都要识别，格式错误不得静默丢图。
export function referenceBase64(reference: string | undefined) {
  if (reference === undefined) return undefined;
  const trimmed = reference.trim();
  const prefix = DATA_IMAGE_PREFIX.exec(trimmed);
  if (/^data:/i.test(trimmed) && !prefix) throw new Error('参考图数据格式无效，请重新选择图片。');
  const encoded = (prefix ? trimmed.slice(prefix[0].length) : trimmed).replace(/\s+/g, '');
  if (!encoded || encoded.length % 4 !== 0 || !BASE64_BODY.test(encoded)) {
    throw new Error('参考图数据格式无效，请重新选择图片。');
  }
  return encoded;
}

export async function generateDesign(
  brief: string, reference: string | undefined, projectId: string | undefined, signal: AbortSignal,
  layout?: 'atlas126',
) {
  const description = brief.trim();
  const params: { description: string; reference?: string; projectId?: string; layout?: 'atlas126' } = {
    description, reference: referenceBase64(reference), projectId,
  };
  if (layout === 'atlas126') params.layout = 'atlas126';
  const reply = await rpc<{ sheet: string }>('character.design.one', params, { signal });
  const sheet = CharacterDesignSchema.shape.sheet.safeParse(reply?.sheet);
  if (!sheet.success) throw new Error('未收到有效的设计图，请检查图片服务。');
  return layout === 'atlas126'
    ? CharacterDesignSchema.parse({
      sheet: sheet.data, style: 'casual', look: 1, layout: 'atlas126', outfit: 0,
      brief: description || undefined,
    })
    : CharacterDesignSchema.parse({ sheet: sheet.data, look: 1, style: 'robe', brief: description || undefined });
}

export async function buildCharacter(design: CharacterDesign, signal: AbortSignal, detail?: DetailLevel) {
  const { sheet } = design;
  const layout = design.layout;
  const resolvedDetail = detail ?? design.detail;
  const detailParam = resolvedDetail ? { detail: resolvedDetail } : {};
  if (layout) {
    const style = 'casual' as const;
    const look = 1 as const;
    const outfit = normalizeOutfit(layout, design.outfit);
    const reply = await rpc<{ src: unknown }>('character.build.one', { sheet, style, look, layout, outfit, ...detailParam }, { signal });
    const src = CharacterDesignSchema.shape.src.unwrap().safeParse(reply?.src);
    if (!src.success) throw new Error('未收到有效的模型，请重试建模。');
    return { ...design, style, look, layout, outfit, ...detailParam, src: src.data };
  }
  const reply = await rpc<{ src: unknown }>('character.build.one', { sheet, look: design.look, style: design.style, ...detailParam }, { signal });
  const src = CharacterDesignSchema.shape.src.unwrap().safeParse(reply?.src);
  if (!src.success) throw new Error('未收到有效的模型，请重试建模。');
  return { ...design, ...detailParam, src: src.data };
}

export function modeledCharacters(assets: LibraryAsset[]): ModelAsset[] {
  return assets.flatMap(asset => {
    if (asset.kind !== 'character') return [];
    const src = asset.design?.src ?? asset.modelSrc;
    return src ? [{ id: asset.id, name: asset.name, spec: { base: { src }, parts: [] } }] : [];
  });
}

export async function saveCharacterModel(name: string, src: string, signal: AbortSignal) {
  const { revision, assets } = ModelLibrarySchema.parse(await rpc('model.list.all', {}, { signal }));
  const saved = assets.find(a => a.spec.base?.src === src && Object.keys(a.spec.base).length === 1 && !a.spec.parts.length);
  if (saved) return saved.name;
  const asset = { id: crypto.randomUUID(), name, spec: { base: { src }, parts: [] } };
  if (assets.some(a => a.name === name)) asset.name = nextModelName(asset, assets);
  ModelLibrarySchema.parse(await rpc('model.save.one', { asset, revision }, { signal }));
  return asset.name;
}
