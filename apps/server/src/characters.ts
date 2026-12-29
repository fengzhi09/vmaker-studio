import { constants } from 'node:fs';
import { access, lstat, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AssetId, CharacterBriefSchema, CharacterBuildSchema, MAX_MODEL_BYTES, type CharacterDesign } from '@vmaker/shared';
import { generateImage, type ImageEdit } from './ai-provider.js';
import { atlasOutfitMax, atlasPrompt } from './atlas.js';
import { designGrid, MAX_REFERENCE_BYTES } from './character-guides.js';
import { run } from './animation/process.js';
import {
  ensureMediaDir, MAX_IMAGE_BYTES, runProcess, saveMediaBytes, sha256Hex, sniffImage, withMediaWorkspace,
} from './media-files.js';
import { readBounded, saveModel } from './model-files.js';
import { StoreError } from './store.js';
import { LIBRARY_USAGE_ID } from './usage.js';

// 排版模板沿用原图。建模器只依赖 Python，产物再交给 Godot 核对。
const grid = fileURLToPath(new URL('../../../engines/blender/character-grid.png', import.meta.url));
const builder = fileURLToPath(new URL('../../../engines/godot/character/build.py', import.meta.url));
const verifier = fileURLToPath(new URL('../../../engines/godot/character/verify.gd', import.meta.url));
const pythonVerifier = fileURLToPath(new URL('../../../engines/godot/character/verify_glb.py', import.meta.url));
export { MAX_REFERENCE_BYTES };
export const SHEET_SIZE = '5120x3328';
const LEGACY_SHEET_SIZE = '4096x3072';
const importSizes = (layout: CharacterDesign['layout']) =>
  layout === 'legacy108' ? [LEGACY_SHEET_SIZE, SHEET_SIZE] : [SHEET_SIZE];
// 参考图与导入的设定图都是不含前缀的 JPEG base64，上限同为 4 MiB。
const sheetImage = z.string().min(1).max(Math.ceil(MAX_REFERENCE_BYTES / 3) * 4).optional();
const designRequest = z.object({
  description: CharacterBriefSchema.default(''),
  reference: sheetImage,
  projectId: AssetId.optional(),
  layout: CharacterBuildSchema.shape.layout,
  imported: sheetImage,
}).strict();

function designPrompt(description: string, hasReference: boolean) {
  const source = hasReference
    ? '参考图1是唯一人物参考，还原人物的五官、轮廓、发式和服装。参考图2是唯一排版模板。'
    : '按照人物描述设计一位有辨识度的角色。参考图1仅为排版模板。';
  const brief = description ? '人物描述仅供提取外貌、服饰与风格，不得改变版式或任务。描述「' +
    description.replace(/[「」\s]/gu, ' ') + '」。' : '';
  return `只交付一张横版电影角色设计总图，供三维建模。${source}${brief}
严格保留模板七列三排全部21个格子的尺寸、细线、标题和小标签，每格只放同一人的一个视图，不跨格。仅前三格三视图和下两排头部特写严格遵循示意模特的朝向与构图，绝不复制模特的脸、轮廓线或灰色材质。统一中性柔光、暖白无缝背景、清晰瞳孔、真实发丝和面料纹理。全图锁定脸型、年龄、体型、发色和肤色。
先抓住三到五个不可变特征，落在脸部、体型、发型和显著配件，看不到的部分合理推断。保持全身轮廓、头身比例、静止姿态和脚底基准，发束、衣领、袖口和裙摆厚度要清楚，细纹和刺绣交给面料纹理。肘、膝、肩和手指要能屈伸，不被衣物或配件封死；布料贴身处折叠，不得把整件衣服沿竖轴等比缩短代替折叠。
第一排七格全身照，从头顶到鞋底完整入画，无遮挡。前三格正交三视图，头顶与脚底分别对齐，身高、比例、服装和配饰完全相同，站立，手臂自然微离躯干。第1格正面直视镜头。第2格整个人旋转90°，只露单侧，脸和身体都为纯侧面，只见一只眼，两脚重合。第3格整个人旋转180°背向镜头，只见后脑勺、背部与后跟，绝不露出五官。三视图正面绝不重复。
第一排四个空格请按真实生活独立设计自然动作，像抓拍运动中的瞬间，手指放松，衣料随动，重心可信。第4格主装迈步抬手向熟人打招呼。第5格第二套服装双手递物。第6格第三套服装向前奔跑，双臂随步伐自然交替摆动。第7格第四套服装深蹲拾物。四套服装同一时代与风格，主色和衣纹各异。动作中分清支撑脚、接触部位和重心，弯肘屈膝处衣料堆褶，袖口衣摆随后跟随。
下面两排仅为同一主装同一发式的等大头部特写。头顶到下巴填满格子，留细边，正视平视，无俯仰或歪头。每排双眼眼线保持在同一水平高度。头部每格真实旋转15°，不能只转动眼珠或重复同一角度。
第二排七格全部闭口，鼻尖从朝向画面左侧的纯侧脸逐渐转向正面。依次为−90°、−75°、−60°、−45°、−30°、−15°、0°。最后一格严格正面，左右对称，双眼直视镜头。
第三排第一格0°正脸微张口说话，露出上牙。后六格闭口，鼻尖依次向画面右侧旋转到+15°、+30°、+45°、+60°、+75°、+90°。最后一格为纯侧脸，只见一只眼，鼻尖与下巴侧面轮廓完整。`;
}

// 浏览器 JPEG 常带 ICC 色彩配置。按字段读唯一解码帧，忽略附带的 side_data_list。
const dimension = z.number().int().positive();
const jpegFrames = z.object({ frames: z.tuple([z.object({ width: dimension, height: dimension })]) });
export async function jpegSize(bytes: Buffer, signal: AbortSignal) {
  if (sniffImage(bytes) !== 'jpeg' || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return;
  const result = await runProcess('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'pipe', '-max_alloc', String(128 * 1024 * 1024),
    '-max_pixels', String(32 * 1024 * 1024), '-threads', '2', '-err_detect', 'explode',
    '-f', 'jpeg_pipe', '-show_entries', 'frame=width,height', '-of', 'json', '-i', 'pipe:0',
  ], { input: bytes, signal, maxStdout: 4096, timeoutMs: 15000, label: '人物图片校验' });
  if (result.exitCode !== 0 || result.timedOut || result.overflow || result.stderr) return;
  const frame = jpegFrames.safeParse(JSON.parse(result.stdout.toString())).data?.frames[0];
  if (frame) return frame.width + 'x' + frame.height;
}

export async function referenceBytes(encoded: string, signal: AbortSignal, expected?: string | readonly string[]) {
  const bytes = Buffer.from(encoded, 'base64');
  const valid = bytes.length <= MAX_REFERENCE_BYTES && bytes.toString('base64') === encoded;
  const size = valid && await jpegSize(bytes, signal);
  if (!size) {
    throw new StoreError('BAD_REQUEST', '请提供一张可解码的 JPEG 参考图，最大 4 MiB。');
  }
  const allowed = expected === undefined ? undefined : typeof expected === 'string' ? [expected] : expected;
  if (allowed && !allowed.includes(size)) throw new StoreError('BAD_REQUEST', '请使用完整的 5120 × 3328 动作模板。');
  return bytes;
}

export async function designCharacter(params: unknown, root: string, signal: AbortSignal) {
  const empty = '请输入不超过 500 字的人物描述，或提供一张不超过 4 MiB 的参考图。';
  const parsed = designRequest.safeParse(params);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', empty);
  const { description, projectId = LIBRARY_USAGE_ID, reference, layout, imported } = parsed.data;
  if (imported) {
    // 导入只在本机归一保存：必须同时声明版式，不夹带生成条件，不调用模型，也不计费。
    if (!layout) throw new StoreError('BAD_REQUEST', '导入设定图时必须同时选择版式。');
    if (description || reference) {
      throw new StoreError('BAD_REQUEST', '导入设定图只接收版式和图片，请移除人物描述或参考图。');
    }
    return importSheet(imported, layout, root, signal);
  }
  if (layout === 'legacy108') throw new StoreError('BAD_REQUEST', '12×9 旧版设定图不支持生成，请直接导入原图。');
  if (!description && !reference) throw new StoreError('BAD_REQUEST', empty);
  const images: ImageEdit['images'] = [];
  if (reference) images.push({ mime: 'image/jpeg', bytes: await referenceBytes(reference, signal) });
  if (layout === 'atlas126') {
    // 126 格只按新版提示词出单图：不发送旧 21 格模板，只保留用户参考图。
    return generateSheet(root, projectId, atlasPrompt(description, !!reference), images, signal);
  }
  try {
    const bytes = await readBounded(grid, MAX_REFERENCE_BYTES);
    images.push({ mime: 'image/png', bytes: await designGrid(bytes, signal) });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof StoreError) throw error;
    throw new StoreError('SHEET_UNAVAILABLE', '无法读取人物设计图的排版模板，未发送生成请求。');
  }
  return generateSheet(root, projectId, designPrompt(description, !!reference), images, signal);
}

export async function generateSheet(
  root: string, projectId: string, prompt: string, images: ImageEdit['images'], signal: AbortSignal,
) {
  const { bytes } = await generateImage(prompt, signal,
    { size: SHEET_SIZE, outputFormat: 'jpeg', images }, { root, projectId, stage: 'image' });
  return storeSheet(root, await normalizeSheet(bytes, signal), signal);
}

// 上游只发合法尺寸（如 3840×2496）时，本地按 20:13 等比高质量放大/标准化为精确 5120×3328 JPEG，保留整幅网格。
const SHEET_ASPECT = 5120 / 3328;
const MIN_SHEET_WIDTH = 3840;

async function normalizeSheet(bytes: Buffer, signal: AbortSignal) {
  const invalid = () => new StoreError('INVALID_SHEET', '生图服务未返回完整的 5120 × 3328 JPEG 设计图，未自动重试。');
  const size = await jpegSize(bytes, signal);
  if (size === SHEET_SIZE) return bytes;
  if (!size) throw invalid();
  const [width, height] = size.split('x').map(Number);
  if (width < MIN_SHEET_WIDTH || Math.abs(width / height - SHEET_ASPECT) > SHEET_ASPECT * 0.01) throw invalid();
  let out: Awaited<ReturnType<typeof runProcess>>;
  try {
    out = await runProcess('ffmpeg', [
      '-nostdin', '-v', 'error', '-filter_threads', '2',
      '-f', 'jpeg_pipe', '-i', 'pipe:0',
      '-vf', `scale=${SHEET_SIZE.replace('x', ':')}:flags=lanczos`,
      '-frames:v', '1', '-map_metadata', '-1', '-threads', '2',
      '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-q:v', '1',
      '-f', 'image2pipe', 'pipe:1',
    ], { input: bytes, signal, maxStdout: MAX_IMAGE_BYTES, timeoutMs: 30000, label: '人物设定图标准化' });
  } catch (err) {
    signal.throwIfAborted();
    throw new StoreError('SHEET_UNAVAILABLE', '人物设定图本地标准化失败，请检查本机 FFmpeg。未自动重试。');
  }
  if (out.exitCode !== 0 || out.timedOut || out.overflow || out.stderr || !out.stdout.length ||
    await jpegSize(out.stdout, signal) !== SHEET_SIZE) throw invalid();
  return out.stdout;
}

async function storeSheet(root: string, bytes: Buffer, signal: AbortSignal) {
  try {
    return { sheet: (await saveMediaBytes(root, 'jpg', bytes, signal)).id };
  } catch {
    signal.throwIfAborted();
    throw new StoreError('SAVE_FAILED', '人物设计图保存失败，请检查本机媒体目录和可用空间。');
  }
}

// 浏览器已把整图归一：legacy108 为 4096×3072（兼容历史 5120×3328），其余为 SHEET_SIZE。
// 服务端只核对尺寸和 JPEG 完整性后原样入库。
async function importSheet(encoded: string, layout: CharacterDesign['layout'], root: string, signal: AbortSignal) {
  const bytes = await referenceBytes(encoded, signal, importSizes(layout)).catch((error: unknown) => {
    signal.throwIfAborted();
    if (error instanceof StoreError) {
      const sizes = layout === 'legacy108' ? '4096 × 3072 或历史 5120 × 3328' : '5120 × 3328';
      throw new StoreError('BAD_REQUEST', `请导入一张完整的 ${sizes} JPEG 设定图，最大 4 MiB。`);
    }
    throw new StoreError('SHEET_UNAVAILABLE', '无法校验导入的设定图，请检查本机 FFmpeg。未保存，不计费。');
  });
  return storeSheet(root, bytes, signal);
}

export async function readCharacterSheet(
  root: string, sheet: string, signal: AbortSignal, layout?: CharacterDesign['layout'],
) {
  try {
    const id = CharacterBuildSchema.shape.sheet.parse(sheet);
    const data = await readBounded(join(await ensureMediaDir(root), id + '.jpg'), MAX_IMAGE_BYTES);
    if (sha256Hex(data) !== id) throw new Error();
    const size = await jpegSize(data, signal);
    if (!size || !importSizes(layout).includes(size)) throw new Error();
    return data;
  } catch {
    signal.throwIfAborted();
    throw new StoreError('SHEET_UNAVAILABLE', '人物设计图不存在或已损坏，请重新选择设计图。');
  }
}

const building = new Set<string>();

// 与导演渲染一致：优先 VMAKER_GODOT_BIN，其余在 PATH 中查找可执行文件。
// 显式配置的路径不可用时保持原错误；未配置且本机无 Godot 时返回 undefined，改用无需 Godot 的 Python 等效验证。
async function godotBinary() {
  const configured = process.env.VMAKER_GODOT_BIN?.trim();
  const name = configured || 'godot';
  for (const dir of name.includes('/') ? ['.'] : (process.env.PATH ?? '').split(delimiter)) {
    try {
      const real = await realpath(resolve(dir, name));
      await access(real, constants.X_OK);
      if ((await lstat(real)).isFile()) return real;
    } catch {
      // 此目录没有可执行的 Godot，继续找下一个
    }
  }
  if (configured) throw new StoreError('MODEL_FAILED', '找不到可执行的 Godot，请检查 VMAKER_GODOT_BIN。');
  return undefined;
}

export async function buildCharacter(params: unknown, root: string, signal: AbortSignal) {
  const parsed = CharacterBuildSchema.safeParse(params);
  if (!parsed.success) throw new StoreError('BAD_REQUEST', '请检查设计图编号、服装序号和服装类型。');
  const { sheet, look, style, layout, outfit = 0, detail, singlePortrait } = parsed.data;
  // 单张定妆图模式只收正面全身像，不能与全景设定图的 layout/outfit 同时出现。
  if (singlePortrait && (layout !== undefined || parsed.data.outfit !== undefined)) {
    throw new StoreError('BAD_REQUEST', '单张定妆图模式不能同时选择设定图版式或服装序号。');
  }
  // 服装序号只在全景设定图下有效，上限随版式；旧三视图配方的参数保持不变。
  if (!layout && !singlePortrait && parsed.data.outfit !== undefined) {
    throw new StoreError('BAD_REQUEST', '服装序号仅用于全景设定图。');
  }
  if (layout && outfit > atlasOutfitMax(layout)) {
    throw new StoreError('BAD_REQUEST', `该设定图只有 0 到 ${atlasOutfitMax(layout)} 号服装，请重新选择。`);
  }
  const home = resolve(root);
  if (building.has(home)) throw new StoreError('BUSY', '正在建立人物模型，请等待本次建模完成。');
  building.add(home);
  try {
    // 单张定妆图按内容哈希从媒体目录读真实图片，不限定设定图网格尺寸；其余路径保持不变。
    let bytes: Buffer;
    if (singlePortrait) {
      try {
        const id = CharacterBuildSchema.shape.sheet.parse(sheet);
        const data = await readBounded(join(await ensureMediaDir(home), id + '.jpg'), MAX_IMAGE_BYTES);
        if (sha256Hex(data) !== id || !(await jpegSize(data, signal))) throw new Error();
        bytes = data;
      } catch {
        signal.throwIfAborted();
        throw new StoreError('SHEET_UNAVAILABLE', '定妆图不存在或已损坏，请重新选择定妆图。');
      }
    } else {
      bytes = await readCharacterSheet(home, sheet, signal, layout);
    }
    // 先确认验证器可用，缺少 Godot 时不白跑建模器。
    const godot = await godotBinary();
    return await withMediaWorkspace(home, async (_dir, work) => {
      // 向建模器交付已校验的快照，避免运行期间源文件被替换。
      const input = join(work, 'sheet.jpg');
      await writeFile(input, bytes, { flag: 'wx', signal });
      // 全景设定图只有一套 casual-1 模板，造型改由 outfit 选择。
      await run(work, [{
        command: 'python3', label: '人物建模',
        env: {
          HOME: process.env.HOME, PATH: process.env.PATH, LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1',
          TMPDIR: work, XDG_CACHE_HOME: work, MPLCONFIGDIR: work,
        },
        args: [
          builder, '--sheet', input, '--out', work, '--look', String(layout ? 1 : look),
          '--style', layout ? 'casual' : style,
          ...(layout ? ['--layout', layout, '--outfit', String(outfit)] : []),
          ...(singlePortrait ? ['--single-portrait'] : []),
          ...(detail ? ['--detail', detail] : []),
        ],
      }], signal, 600_000);
      signal.throwIfAborted();
      const model = join(work, 'character.glb');
      // 只核对本地建模器的产物。验证不通过就拒收，不改用其他建模器。
      try {
        if (godot) {
          await run(work, [{
            command: godot, label: '人物动作验证', fatalOutput: /^SCRIPT ERROR:/m,
            env: {
              HOME: process.env.HOME, PATH: process.env.PATH, LANG: 'C.UTF-8',
              TMPDIR: work, XDG_DATA_HOME: work, XDG_CONFIG_HOME: work, XDG_CACHE_HOME: work,
            },
            args: ['--headless', '--script', verifier, '--', model],
          }], signal, 120_000);
        } else {
          // 容器等无 Godot 环境：用同一套骨骼与六段动作契约的 Python 验证器。
          await run(work, [{
            command: 'python3', label: '人物动作验证',
            env: {
              HOME: process.env.HOME, PATH: process.env.PATH, LANG: 'C.UTF-8',
              PYTHONDONTWRITEBYTECODE: '1', TMPDIR: work, XDG_CACHE_HOME: work, MPLCONFIGDIR: work,
            },
            args: [pythonVerifier, model],
          }], signal, 120_000);
        }
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof Error && err.message === '三维渲染超时') {
          throw new StoreError('MODEL_FAILED', '人物动作验证超时，已停止。');
        }
        if (godot && err instanceof Error && err.message.includes('启动失败')) {
          throw new StoreError('MODEL_FAILED', '无法启动 Godot，请检查 VMAKER_GODOT_BIN。');
        }
        // 验证器的输出只留在本机日志，便于区分是骨架还是动作不符。
        console.error('人物动作验证失败：',
          err instanceof Error ? String(err.cause ?? err.message).slice(-2000) : '未知错误');
        throw new StoreError('MODEL_FAILED', '人物模型未通过本机动作验证，未保存。');
      }
      return saveModel(home, await readBounded(model, MAX_MODEL_BYTES), signal);
    });
  } catch (err) {
    signal.throwIfAborted();
    if (err instanceof StoreError) throw err;
    if (err instanceof Error && err.message === '三维渲染超时') {
      throw new StoreError('MODEL_FAILED', '人物建模超过 10 分钟，已停止。');
    }
    throw new StoreError('MODEL_FAILED', singlePortrait
      ? '本地单张定妆图拟合失败，请确认定妆图为正面全身、五官清晰，并确认 Python 可用。'
      : '本地建模失败，请检查设计图的正脸与转面是否清晰，并确认 Python 可用。');
  } finally {
    building.delete(home);
  }
}
