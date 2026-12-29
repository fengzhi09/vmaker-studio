import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AssetId, CharacterBriefSchema, CharacterBuildSchema, OutfitRowsSchema, OutfitSchema } from '@vmaker/shared';
import { run } from './animation/process.js';
import { generateSheet, jpegSize, MAX_REFERENCE_BYTES, readCharacterSheet, referenceBytes, SHEET_SIZE } from './characters.js';
import { saveMediaBytes, withMediaWorkspace } from './media-files.js';
import { readBounded } from './model-files.js';
import { StoreError } from './store.js';
import { LIBRARY_USAGE_ID } from './usage.js';

const fitScript = fileURLToPath(new URL('../../../engines/blender/character/fit_outfit.py', import.meta.url));
const template = z.object({
  style: CharacterBuildSchema.shape.style, rows: OutfitRowsSchema,
  reference: z.string().min(1).max(Math.ceil(MAX_REFERENCE_BYTES / 3) * 4),
}).strict();
const design = template.extend({ projectId: AssetId.optional(), description: CharacterBriefSchema.refine(Boolean) });
const fit = template.extend({ sheet: CharacterBuildSchema.shape.sheet });

function prompt({ description, style, rows }: z.infer<typeof design>) {
  const garment = style === 'robe' ? '长袍、袖口和长裙' : '日常装上衣、衣袖和裤装';
  const brief = description.replace(/[「」\s]/gu, ' ');
  return `以参考图为精确定位模板，交付一张 5120×3328 横版服装动作设计总图。逐格给同一个角色换上同一套${garment}。服装要求「${brief}」。要求只用于衣料、配色和纹样，严禁改变人物、动作、机位、光照或版式。
整张图保持模板原有分区和格线。上部 5120×2560 是 ${rows} 行，每行严格 24 列，每格一个全身视角，全图上方合计 ${rows * 24} 个小格，不增减、合并、重排或裁掉。每行是动作过程中的一个瞬间，按时间从上到下。每行从左至右严格照着原图每次转 15°，从正面 0° 到 345°，第 7 格是 90° 侧面，第 13 格背面，第 19 格另一侧面。脸、发型、身体比例、肢体方向、关节位置、头脚边界和近白灰背景与每个原格对齐。领口与腰线贴合身体，弯曲处布料聚拢堆褶，裙摆自然铺开，纹样随褶皱弯曲。绝不压缩人体或布料。
下部 5120×768 左边首块 1536×768 由同款主面料的高清可平铺刺绣布样铺满，正视平铺、无阴影、无折痕、无人物、无文字、无边框，精细丝线纹样能无缝延续。其余四块每块 896×768，依次完全照着模板重绘换衣后的正面、侧面、背面及关键动作放大细节。全图不加标题、水印或说明文字。`;
}

export async function designOutfit(params: unknown, root: string, signal: AbortSignal) {
  const parsed = design.safeParse(params);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '请提供服装描述、版型和完整的多视角动作模板。');
  const { reference, projectId = LIBRARY_USAGE_ID } = parsed.data;
  const bytes = await referenceBytes(reference, signal, SHEET_SIZE);
  return generateSheet(root, projectId, prompt(parsed.data), [{ mime: 'image/jpeg', bytes }], signal);
}

export async function fitOutfit(params: unknown, root: string, signal: AbortSignal) {
  const parsed = fit.safeParse(params);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '请检查动作模板、行数、版型和服装总图。');
  const { sheet, reference, rows, style } = parsed.data;
  const image = await readCharacterSheet(root, sheet, signal);
  const templateBytes = await referenceBytes(reference, signal, SHEET_SIZE);
  try {
    return await withMediaWorkspace(root, async (_dir, work) => {
      await writeFile(join(work, 'sheet.jpg'), image, { flag: 'wx', signal });
      await writeFile(join(work, 'reference.jpg'), templateBytes, { flag: 'wx', signal });
      await run(work, [{
        command: 'python3', args: [fitScript, String(rows), style], label: '服装拟合',
        env: {
          HOME: process.env.HOME, PATH: process.env.PATH, LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1',
          TMPDIR: work, XDG_CACHE_HOME: work, OPENBLAS_NUM_THREADS: '1',
        },
      }], signal, 60_000);
      const jpg = await readBounded(join(work, 'texture.jpg'), MAX_REFERENCE_BYTES);
      const measured = JSON.parse((await readBounded(join(work, 'fit.json'), 2048)).toString());
      if (!await jpegSize(jpg, signal)) throw new Error();
      const texture = await saveMediaBytes(root, 'jpg', jpg, signal);
      const ref = await saveMediaBytes(root, 'jpg', templateBytes, signal);
      return OutfitSchema.parse({
        ...measured, name: '新装', id: randomUUID(), sheet, rows, style, texture: texture.id, reference: ref.id,
      });
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof StoreError) throw error;
    throw new StoreError('FIT_FAILED', '本地服装拟合失败。请检查总图、Python 和 OpenCV。可以复用原图重试。');
  }
}
