import { useEffect, useState } from 'react';
import { z } from 'zod';
import { ModelAssetSchema, type LiveAnimation, type Shot } from '@vmaker/shared';
import { sourceFrame } from './objectEdits';
import { DEFAULT_MAIN, EMPTY_CROP, poseAt } from './motionEdit';
import type { ModelHit } from './modelClips';
import { hitKey, type ModelBranch } from './modelTree';

const Meta = z.object({
  width: z.number().int().positive().max(1280), height: z.number().int().positive().max(720),
  columns: z.number().int().positive(), frames: z.number().int().positive(),
  parts: z.array(z.object({ id: z.number().int().min(1).max(255), label: z.string(), parent: z.number().int().min(0).max(255).optional() })),
  asset: ModelAssetSchema.optional(),
  source: z.object({
    engine: z.string().optional(), special: z.record(z.number().int().min(1).max(255)).optional(),
  }).optional(),
});

type Metadata = z.infer<typeof Meta>;
export type Atlas = Metadata & { image: HTMLImageElement; src: string; frame?: number; partStart?: number };
type SourceModel = { src: string; meta?: Metadata; atlas?: Atlas; error?: string };

declare global {
  interface Window {
    maskMotionLayers(canvas: HTMLCanvasElement, target: CanvasRenderingContext2D): void;
    readLiveFrame(source: string, live: LiveAnimation, frame: number, pass: 'mask' | 'color' | 'preview', signal: AbortSignal): Promise<HTMLImageElement>;
  }
}

export function useSourceModel(src?: string, loadPixels = false) {
  const [data, setData] = useState<SourceModel>();
  useEffect(() => {
    if (!src) return;
    if (data?.src === src && data.meta && (!loadPixels || data.atlas)) return;
    const request = new AbortController();
    const path = '/models/picks/' + src;
    async function load() {
      const result = await fetch(path + '.json', { signal: request.signal });
      if (!result.ok) throw new Error('无法读取模型索引');
      const meta = Meta.nullable().parse(await result.json());
      if (request.signal.aborted) return;
      if (!meta) { setData({ src: src! }); return; }
      setData({ src: src!, meta });
      if (!loadPixels) return;
      const image = new Image();
      image.src = path + '.png';
      await image.decode();
      if (request.signal.aborted) return;
      if (image.naturalWidth !== meta.width * meta.columns ||
          image.naturalHeight < meta.height * Math.ceil(meta.frames / meta.columns)) throw new Error('模型索引尺寸不符');
      setData({ src: src!, meta, atlas: { src: src!, ...meta, image } });
    }
    load().catch(() => { if (!request.signal.aborted) setData({ src, error: '模型部件索引不可用' }); });
    return () => request.abort();
  }, [src, loadPixels]);
  return data?.src === src ? data : undefined;
}

export function liveParts(meta: Metadata, live: LiveAnimation) {
  if (meta.source?.engine !== 'beach' || !meta.source.special) throw new Error('缺少原生场景部件');
  const partStart = 1 + Math.max(0, ...Object.values(meta.source.special));
  const parts = meta.parts.filter(p => p.id < partStart && !live.omit?.includes(p.id));
  live.asset.spec.parts.forEach((part, i) => parts.push({ id: partStart + i, label: part.name, parent: 0 }));
  return { partStart, parts };
}

/** 打开对象面板后只取当前帧的拾取图。换帧或修改模型时旧图立即失效。 */
export function useModelPixels(shot: Shot, local: number, browsing: boolean, playing: boolean): SourceModel | undefined {
  const clip = shot.placed.animation;
  const live = clip?.live;
  const src = !playing && (!live || browsing) ? clip?.id : undefined;
  const data = useSourceModel(src, !live);
  const meta = data?.meta;
  const frame = live && src ? sourceFrame(shot, local) : undefined;
  const [mask, setMask] = useState<SourceModel & { frame: number; live: LiveAnimation }>();
  const current = mask && mask.src === src && mask.live === live && mask.frame === frame ? mask : undefined;
  useEffect(() => {
    if (!src || !live || frame === undefined || !meta || current?.atlas) return;
    const controller = new AbortController();
    const key = { src, live, frame };
    window.readLiveFrame(src, live, frame, 'mask', controller.signal).then(image => {
      if (controller.signal.aborted) return;
      if (image.naturalWidth !== meta.width || image.naturalHeight !== meta.height) throw new Error('拾取图尺寸不符');
      const atlas = { ...meta, ...liveParts(meta, live), src, frame, image, asset: live.asset };
      setMask({ ...key, meta, atlas });
    }).catch(() => {
      if (!controller.signal.aborted) setMask({ ...key, error: '无法读取当前帧的 Godot 对象，请重开对象面板。' });
    });
    return () => controller.abort();
  }, [src, meta, live, frame]);
  if (!live) return data;
  if (current) return current;
  if (data && !meta) return { src: data.src, error: '无法读取 Godot 场景，请检查原生模型或切回原片。' };
  return undefined;
}

export function modelHits(hits: ModelHit[], shot: Shot, local: number, parts: Atlas['parts'] = []) {
  return hits.filter(({ id, count }) => count > 0 && (typeof id === 'number'
    ? parts.some(part => part.id === id)
    : shot.models3d?.some(item => item.id === id && !item.hidden && item.start <= local && local < item.end)));
}

// 按「整体容器」聚合像素面积并去重：
// 若命中的子部件属于语义分组（group:*）或无自身像素的 3D 多部件容器组，自动提升为整体对象（如「绿植主冠」→「绿植盆栽」）；
// 若父子均为独立有像素的可选实体（如乐手 + 头盔），则保留原有精确层级供自由点选。
export function rankWholeObjects(hits: ModelHit[], tree: Map<string, ModelBranch>, sortByArea = true) {
  const hitIdSet = new Set(hits.map(h => h.id));
  const areaByObject = new Map<string, number>();
  const order: string[] = [];
  const promote = (leafKey: string): string => {
    const rootKey = hitKey(0);
    let cursor = tree.get(leafKey);
    while (cursor?.parent && cursor.parent !== rootKey) {
      const parent = tree.get(cursor.parent);
      if (!parent) break;
      const parentNumericId = parent.key.startsWith('source:') ? Number(parent.key.slice(7)) : undefined;
      const isContainerGroup = parent.key.startsWith('group:')
        || (parent.children.length >= 2 && (parentNumericId === undefined || !hitIdSet.has(parentNumericId)));
      if (isContainerGroup) cursor = parent;
      else break;
    }
    return cursor?.key ?? leafKey;
  };
  for (const { id, count } of hits) {
    const leafKey = hitKey(id);
    const objKey = promote(leafKey);
    if (!tree.has(objKey)) continue;
    if (!areaByObject.has(objKey)) order.push(objKey);
    areaByObject.set(objKey, (areaByObject.get(objKey) ?? 0) + count);
  }
  if (!sortByArea) return order;
  // 若父级有下属同在命中中，总面积计入其下属像素（保持原有父子面积排序不变量）
  const totalArea = (key: string) => {
    const ids = tree.get(key)?.sourceIds;
    if (!ids?.length) return areaByObject.get(key) ?? 0;
    let sum = 0;
    for (const h of hits) if (typeof h.id === 'number' && ids.includes(h.id)) sum += h.count;
    return sum || (areaByObject.get(key) ?? 0);
  };
  return order.sort((a, b) => totalArea(b) - totalArea(a));
}

// 逐帧 ID 图集取样时必须关闭插值，否则相邻部件之间会出现不存在的编号。
export function partMap(atlas: Atlas, shot: Shot, local: number, canvas?: HTMLCanvasElement) {
  const { width, height, columns } = atlas;
  const frame = sourceFrame(shot, local);
  if (frame >= atlas.frames || shot.placed.animation?.id !== atlas.src) return;
  if (atlas.frame !== undefined && atlas.frame !== frame) return;
  const tile = atlas.frame === undefined ? frame : 0;
  const { x, y, scale } = shot.motion?.main ? poseAt(shot.motion.main, local) : DEFAULT_MAIN;
  const crop = shot.motion?.main?.crop ?? EMPTY_CROP;
  const w = (100 - crop.left - crop.right) / 100;
  const h = (100 - crop.top - crop.bottom) / 100;
  const factor = scale / 100 / Math.min(w, h);
  const target = document.createElement('canvas');
  target.width = width; target.height = height;
  const g = target.getContext('2d')!;
  g.imageSmoothingEnabled = false;
  g.drawImage(atlas.image, width * (tile % columns + crop.left / 100), height * (Math.floor(tile / columns) + crop.top / 100),
    w * width, h * height, width * (x / 100 - w * factor / 2), height * (y / 100 - h * factor / 2),
    w * width * factor, h * height * factor);
  if (canvas && atlas.frame !== undefined) window.maskMotionLayers(canvas, g);
  return g.getImageData(0, 0, width, height);
}

export function highlightParts(overlay: HTMLCanvasElement, map: ImageData, ids: number[]) {
  const { width, height, data } = map;
  // 只平滑选中区域的覆盖度，部件编号始终按原图取样。相邻的下属部件共用外轮廓。
  const mask = new ImageData(width, height);
  const selected = new Set(ids);
  for (let i = 0; i < data.length; i += 4) {
    if (selected.has(data[i])) mask.data[i + 3] = 255;
  }
  overlay.width = width * 2;
  overlay.height = height * 2;
  const g = overlay.getContext('2d')!;
  g.putImageData(mask, 0, 0);
  g.globalCompositeOperation = 'copy';
  g.drawImage(overlay, 0, 0, width, height, 0, 0, overlay.width, overlay.height);
  g.globalCompositeOperation = 'source-over';
  const output = g.getImageData(0, 0, overlay.width, overlay.height);
  const pixels = output.data;
  for (let i = 0; i < pixels.length; i += 4) {
    const coverage = pixels[i + 3] / 255;
    if (!coverage) continue;
    const edge = 4 * coverage * (1 - coverage);
    pixels[i] = 5 + 122 * edge;
    pixels[i + 1] = 255;
    pixels[i + 2] = 198;
    pixels[i + 3] = 90 * coverage + 210 * edge;
  }
  g.putImageData(output, 0, 0);
}
