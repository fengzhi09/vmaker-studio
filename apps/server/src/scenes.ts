import { constants } from 'node:fs';
import { access, copyFile, mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  AssetId,
  CharacterBriefSchema,
  DetailLevelSchema,
  FPS,
  MAX_MODEL_BYTES,
  ModelSpecSchema,
  type AnimationAsset,
  type Camera,
} from '@vmaker/shared';
import { generateImage } from './ai-provider.js';
import { buildThreeScene, renderThreeStageClip } from './three-stage.js';
import {
  CLIP_ENCODING,
  MAX_CLIP_BYTES,
  MAX_IMAGE_BYTES,
  clipChecksum,
  commitTempFile,
  ensureMediaDir,
  makeAbortError,
  runProcess,
  saveMediaBytes,
  sha256Hex,
  sniffImage,
  transcodeJpegCover,
  withMediaWorkspace,
} from './media-files.js';
import { invalidateModelCheckpoints } from './model-checkpoint.js';
import { readBounded, readModel, saveModel } from './model-files.js';
import { StoreError } from './store.js';
import { LIBRARY_USAGE_ID } from './usage.js';

const GODOT_SCENE_BUILDER = fileURLToPath(new URL('../../../engines/godot/scene-builder/', import.meta.url));
const CUSTOM_STAGE_PROJECT = fileURLToPath(new URL('../../../engines/godot/custom-stage/', import.meta.url));
const HEX64_RE = /^[0-9a-f]{64}$/;

const sceneDesignRequest = z.object({
  description: CharacterBriefSchema.default(''),
  draftImageId: z.string().regex(HEX64_RE, '草稿图编号无效').optional(),
  importedImageId: z.string().regex(HEX64_RE, '导入图编号无效').optional(),
  projectId: AssetId.optional(),
}).strict();

const sceneBuildRequest = z.object({
  name: z.string().trim().min(1).max(40),
  sheetId: z.string().regex(HEX64_RE, '场景总设计图编号无效').optional(),
  referenceImageIds: z.array(z.string().regex(HEX64_RE, '参考图编号无效')).max(4).optional(),
  spec: ModelSpecSchema.optional(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  detail: DetailLevelSchema.optional(),
}).strict();

function sceneSheetPrompt(description: string, hasDraft: boolean): string {
  const refNote = hasDraft
    ? '图1为三维体块草稿参考，严格保持图1的建筑空间格局、墙体位置、门窗朝向与前后景比例。'
    : '按以下场景设定构思统一的建筑与环境空间，严禁前后景透视冲突。';
  const desc = description.trim() || '影视写实场景空间';
  return `生成一张 16:9 影视美术「场景 All-in-One 总设计图」（2 行 × 3 列共 6 个等大清晰分格，无水印无大段文字），用于在 Godot 中直接重建三维场景。
${refNote}
场景核心设定：${desc}。
严格按 2×3 网格排布（细线分隔）：
【上排 3 格 · 三视图】
第 1 格（正视主立面）：平视正对主建筑/室内主墙面，建筑结构、门窗、招牌与道具对称清晰，方便贴图采样；
第 2 格（侧视纵深图）：45°-90° 侧面纵深视角，清晰交代前后景层次、侧墙、柱列与地面材质；
第 3 格（俯视平面布局）：高位鸟瞰俯视图，清晰展示场地边界、道路/地板铺装、主体建筑与道具平面位置；
【下排 3 格 · 不同状态与细节】
第 4 格（剧情主光状态）：核心情绪氛围（如雨夜霓虹/暖黄灯光），展示完整灯光层次与地面反光；
第 5 格（备用时段状态）：同一空间在不同时间/天气（如清晨/阴天/熄灯）的对比状态，保持建筑几何完全一致；
第 6 格（关键细节特写）：门窗边框、招牌字体、墙面肌理、灯具与核心道具的高清材质细节特写。
纯场景空镜，画面中不要出现人物，统一写实影视光影。`;
}

async function readVerifiedJpeg(root: string, id: string, signal: AbortSignal): Promise<Buffer> {
  const dir = await ensureMediaDir(root);
  let handle;
  try {
    handle = await open(join(dir, `${id}.jpg`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size < 4 || info.size > MAX_IMAGE_BYTES) {
      throw new StoreError('BAD_REQUEST', '场景图片文件无效或超出大小限制。');
    }
    const bytes = await handle.readFile({ signal });
    if (bytes.length !== info.size || sha256Hex(bytes) !== id || sniffImage(bytes) !== 'jpeg') {
      throw new StoreError('BAD_REQUEST', '场景图片校验失败。');
    }
    return bytes;
  } catch (err) {
    if (err instanceof StoreError) throw err;
    throw new StoreError('BAD_REQUEST', '找不到对应的场景图片文件。');
  } finally {
    await handle?.close();
  }
}

async function findExecutable(envVar: string, fallbacks: string[]): Promise<string> {
  const explicit = process.env[envVar]?.trim();
  if (explicit) {
    await access(explicit, constants.X_OK).catch(() => {
      throw new StoreError('ENGINE_UNAVAILABLE', `无法执行 ${envVar} 指定的程序：${explicit}`);
    });
    return explicit;
  }
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const name of fallbacks) {
    if (name.startsWith('/')) {
      if (await access(name, constants.X_OK).then(() => true, () => false)) return name;
      continue;
    }
    for (const dir of pathDirs) {
      const full = join(dir, name);
      if (await access(full, constants.X_OK).then(() => true, () => false)) return full;
    }
  }
  throw new StoreError('ENGINE_UNAVAILABLE', `未找到可用引擎：${fallbacks[0]}，请检查本机或 Docker 环境安装。`);
}

/** 生成或导入 2×3 场景 All-in-One 总设计图（三视图 + 不同状态 + 材质细节）。 */
export async function designScene(params: unknown, root: string, signal: AbortSignal) {
  const parsed = sceneDesignRequest.safeParse(params);
  if (!parsed.success) {
    throw new StoreError('BAD_REQUEST', '请输入不超过 500 字的场景设定描述，或提供有效草稿图。');
  }
  const { description, draftImageId, importedImageId, projectId = LIBRARY_USAGE_ID } = parsed.data;
  if (importedImageId) {
    await readVerifiedJpeg(root, importedImageId, signal);
    return { sheet: importedImageId, model: 'local' };
  }
  if (!description.trim() && !draftImageId) {
    throw new StoreError('BAD_REQUEST', '请填写场景描述，或先导出三维草稿图再生成总设计图。');
  }
  const refBytes = draftImageId ? await readVerifiedJpeg(root, draftImageId, signal) : undefined;
  const prompt = sceneSheetPrompt(description, Boolean(refBytes));
  const { bytes, model } = await generateImage(
    Array.from(prompt).slice(0, 1500).join(''),
    signal,
    refBytes,
    { root, projectId, stage: 'image' },
    root,
  );
  const jpeg = await transcodeJpegCover(bytes, signal);
  const saved = await saveMediaBytes(root, 'jpg', jpeg, signal);
  return { sheet: saved.id, model };
}

/** 用 Three.js 统一管线按场景草稿或 AI 建模规格重建带 PBR 材质的自包含 GLB 2.0 模型（无需 Godot 或 Blender）。 */
export async function buildScene(params: unknown, root: string, signal: AbortSignal): Promise<{ src: string }> {
  const parsed = sceneBuildRequest.safeParse(params);
  if (!parsed.success) {
    throw new StoreError('BAD_REQUEST', '场景建模参数无效，请检查场景名称、草稿结构或设计图编号。');
  }
  const { name, sheetId, referenceImageIds = [], spec, color, detail } = parsed.data;
  if (sheetId) await readVerifiedJpeg(root, sheetId, signal);
  for (const rid of referenceImageIds) await readVerifiedJpeg(root, rid, signal);
  const refs = [...referenceImageIds, ...(sheetId ? [sheetId] : [])];
  const built = await buildThreeScene({ root, name, color, spec, referenceImageIds: refs, detail, signal });
  if (spec) {
    try {
      await invalidateModelCheckpoints(root, spec);
    } catch {
      // 断点清理失败不影响已成功打包的 GLB
    }
  }
  return built;
}

/** 用高上限 Three.js 统一舞台（Studio Lightformer + SSAO + SMAA + Physical PBR + AI 导演，零 Blender 依赖）渲染 3D 动画 MP4。 */
export async function renderCustomStageClip(opts: {
  root: string;
  frames: number;
  title?: string;
  caption?: string;
  prompt: string;
  sceneName?: string;
  camera?: Camera;
  sceneModelSrc?: string;
  actorModelSrcs: string[];
  actorNames?: string[];
  actorRoles?: Array<'person' | 'prop' | undefined>;
  actorHeights?: Array<number | undefined>;
  actorDetails?: Array<'low' | 'medium' | 'high' | 'ultra' | undefined>;
  screenVideoId?: string;
  screenVideoPath?: string;
  direction?: import('./three-director.js').StageDirection;
  omitPartIds?: number[];
  quality?: 'studio' | 'ultra' | 'photoreal';
  useAiDirector?: boolean;
  onFrame?: (done: number, total: number) => void;
  context?: import('./usage.js').UsageContext;
  signal: AbortSignal;
}): Promise<AnimationAsset> {
  return renderThreeStageClip(opts);
}
