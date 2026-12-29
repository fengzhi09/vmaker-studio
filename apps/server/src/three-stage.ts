import { spawn } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright-core';
import { FPS, LibrarySchema, ModelAssetSchema, type AnimationAsset, type Camera, type DetailLevel, type LibraryAsset, type ModelAsset, type ModelSpec } from '@vmaker/shared';
import { generateImage } from './ai-provider.js';
import { buildAdaPhotorealDistillPrompt } from './ada-3d.js';
import { atomicSave } from './film.js';
import {
  CLIP_ENCODING,
  MAX_CLIP_BYTES,
  MAX_IMAGE_BYTES,
  clipChecksum,
  sha256Hex,
  sniffImage,
  commitTempFile,
  makeAbortError,
  runProcess,
  withMediaWorkspace,
  writeTempBinary,
} from './media-files.js';
import { readModel, saveModel } from './model-files.js';
import { StoreError } from './store.js';
import { directThreeShot, type SceneSummary, type StageDirection } from './three-director.js';
import type { UsageContext } from './usage.js';

const WEB_NODE_MODULES = fileURLToPath(new URL('../../web/node_modules', import.meta.url));
const SCENE_BUILDER_ENTRY = fileURLToPath(new URL('../../../engines/threejs/scene-builder.ts', import.meta.url));
const STAGE_RENDERER_ENTRY = fileURLToPath(new URL('../../../engines/threejs/stage-renderer.ts', import.meta.url));
const PAGE_HTML = '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#090d16"><canvas id="stage" width="1280" height="720" style="display:block"></canvas></body></html>';

let builderBundleCache: Promise<string> | undefined;
let stageBundleCache: Promise<string> | undefined;

async function bundleEntry(entry: string): Promise<string> {
  const { build } = await import('esbuild');
  const res = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    write: false,
    nodePaths: [WEB_NODE_MODULES],
  });
  return res.outputFiles[0]!.text;
}

function getBuilderBundle(): Promise<string> {
  return (builderBundleCache ??= bundleEntry(SCENE_BUILDER_ENTRY));
}

function getStageBundle(): Promise<string> {
  return (stageBundleCache ??= bundleEntry(STAGE_RENDERER_ENTRY));
}

async function launchWebglBrowser(): Promise<Browser> {
  const executablePath = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';
  const hasHardwareGpu =
    process.env.VMAKER_FORCE_SWIFTSHADER !== '1' &&
    (existsSync('/dev/nvidia0') || existsSync('/dev/dri/renderD128'));
  const glArgs = hasHardwareGpu
    ? ['--use-gl=angle', '--use-angle=gl-egl', '--disable-gpu-watchdog']
    : ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'];
  return chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      ...glArgs,
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--disable-background-networking',
      '--disable-sync',
    ],
  });
}

function decodeJpegDataUrl(dataUrl: string, frameNo: number): Buffer {
  const prefix = 'data:image/jpeg;base64,';
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix)) {
    throw new Error(`第 ${frameNo} 帧 Three.js 画面编码无效`);
  }
  const buf = Buffer.from(dataUrl.slice(prefix.length), 'base64');
  if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error(`第 ${frameNo} 帧 Three.js JPEG 数据不完整`);
  }
  return buf;
}

async function readImageDataUrl(root: string, imageId?: string): Promise<string | undefined> {
  if (!imageId || !/^[0-9a-f]{64}$/.test(imageId)) return undefined;
  try {
    const buf = await readFile(join(root, 'media', `${imageId}.jpg`));
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch {
    return undefined;
  }
}

const PORTRAIT_DIGEST = /^[0-9a-f]{64}$/;

async function readBoundLibraryAssets(root: string): Promise<LibraryAsset[] | undefined> {
  let handle;
  try {
    handle = await open(join(root, 'library.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size < 2 || info.size > 8 * 1024 * 1024) return undefined;
    const parsed = LibrarySchema.safeParse(JSON.parse(await handle.readFile('utf8')));
    return parsed.success ? parsed.data.assets : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function isVerifiedPortraitMedia(root: string, id: string): Promise<boolean> {
  if (!PORTRAIT_DIGEST.test(id)) return false;
  let handle;
  try {
    handle = await open(join(root, 'media', `${id}.jpg`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size < 4 || info.size > MAX_IMAGE_BYTES) return false;
    const bytes = await handle.readFile();
    return bytes.length === info.size && sha256Hex(bytes) === id && sniffImage(bytes) === 'jpeg';
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function singlePortraitId(asset: LibraryAsset, modelSrc: string): string | undefined {
  if (asset.kind !== 'character' || asset.modelSrc !== modelSrc) return undefined;
  if ((asset.assetRole ?? 'person') !== 'person') return undefined;
  const id = asset.portrait?.id;
  if (!id || !PORTRAIT_DIGEST.test(id)) return undefined;
  // 多视角设定图（有 design 且未声明 singlePortrait）不参与单张定妆图花纹迁移。
  if (asset.design && asset.design.singlePortrait !== true) return undefined;
  return id;
}

/** 只从本机素材库按人物 modelSrc 唯一匹配单张定妆图 portrait.id，并校验媒体文件完整；不写任何文件。 */
export async function resolveActorPortraitIds(
  root: string,
  actorModelSrcs: string[],
  actorRoles: Array<'person' | 'prop' | undefined> = [],
): Promise<Array<string | undefined>> {
  const assets = await readBoundLibraryAssets(root);
  const out: Array<string | undefined> = actorModelSrcs.map(() => undefined);
  if (!assets) return out;
  for (let i = 0; i < actorModelSrcs.length; i += 1) {
    if (actorRoles[i] === 'prop') continue;
    const src = actorModelSrcs[i];
    if (!src || !PORTRAIT_DIGEST.test(src)) continue;
    const candidates = assets.filter(
      (asset) => asset.kind === 'character' && asset.modelSrc === src && (asset.assetRole ?? 'person') === 'person',
    );
    if (candidates.length !== 1) continue;
    const id = singlePortraitId(candidates[0]!, src);
    if (!id) continue;
    if (!(await isVerifiedPortraitMedia(root, id))) continue;
    out[i] = id;
  }
  return out;
}

/** 通用 Three.js + GLTFExporter：将任意 ModelSpec（含 AI 建模输出）重建为带 PBR 程序纹理与语义槽位的自包含 GLB 2.0。 */
export async function buildThreeScene(opts: {
  root: string;
  name: string;
  color?: string;
  spec?: ModelSpec;
  referenceImageIds?: string[];
  detail?: DetailLevel;
  signal: AbortSignal;
}): Promise<{ src: string }> {
  const { root, name, color, spec, referenceImageIds = [], detail, signal } = opts;
  signal.throwIfAborted();
  const [code, panelUrls] = await Promise.all([
    getBuilderBundle(),
    Promise.all(referenceImageIds.map((id) => readImageDataUrl(root, id))),
  ]);
  const panelImageDataUrls = panelUrls.filter((u): u is string => Boolean(u));
  signal.throwIfAborted();

  let browser: Browser | undefined;
  try {
    browser = await launchWebglBrowser();
    const context = await browser.newContext({ offline: true, viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.setContent(PAGE_HTML, { waitUntil: 'load' });
    await page.addScriptTag({ content: code });
    signal.throwIfAborted();

    const glbBase64 = await page.evaluate(async (payload) => {
      const fn = (window as unknown as { buildThreeSceneGlb: (input: unknown) => Promise<string> }).buildThreeSceneGlb;
      return fn(payload);
    }, { name, color, spec, panelImageDataUrls, detail });

    signal.throwIfAborted();
    const glb = Buffer.from(glbBase64, 'base64');
    if (glb.length < 100) throw new StoreError('BUILD_FAILED', 'Three.js 场景 GLB 导出结果为空');
    return await saveModel(root, glb, signal);
  } catch (err) {
    if (signal.aborted) throw makeAbortError('操作已取消');
    if (err instanceof StoreError) throw err;
    throw new StoreError('BUILD_FAILED', `Three.js 场景重建失败：${err instanceof Error ? err.message : '未知错误'}`);
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }
}

/** 渲染 2x2 多视角三维模型审查图（正视 / 45度斜视 / 俯视 / 顶部细节特写），用于 MiniMax-M4 视觉自审与迭代优化。 */
export async function renderModelReviewSheet(opts: {
  spec: ModelSpec;
  name?: string;
  color?: string;
  signal: AbortSignal;
}): Promise<{ jpegBase64: string; width: number; height: number }> {
  const { spec, name, color, signal } = opts;
  signal.throwIfAborted();
  const code = await getBuilderBundle();
  signal.throwIfAborted();

  let browser: Browser | undefined;
  try {
    browser = await launchWebglBrowser();
    const context = await browser.newContext({ offline: true, viewport: { width: 1024, height: 576 } });
    const page = await context.newPage();
    await page.setContent(PAGE_HTML, { waitUntil: 'load' });
    await page.addScriptTag({ content: code });
    signal.throwIfAborted();

    return await page.evaluate(async (payload) => {
      const fn = (window as unknown as {
        renderThreeModelReview: (input: unknown) => Promise<{ jpegBase64: string; width: number; height: number }>;
      }).renderThreeModelReview;
      return fn(payload);
    }, { name, color, spec });
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }
}

export type StageActorMeta = {
  role?: 'person' | 'prop';
  heightM?: number;
  detail?: 'low' | 'medium' | 'high' | 'ultra';
};

/**
 * 把演员的 GLB 语义（人物/道具、真实身高、细节档）写进导演方案：actor 指令带 role/heightM，
 * 顶层 actorMeta 与 index 对齐。即使旧复拍链路只透传 direction，也不会丢失尺寸与动作。
 */
export function attachActorMetaToDirection(
  direction: StageDirection | undefined,
  roles: Array<'person' | 'prop' | undefined> = [],
  heights: Array<number | undefined> = [],
): StageDirection | undefined {
  if (!direction) return undefined;
  const hasMeta = roles.some((r) => r !== undefined) || heights.some((h) => typeof h === 'number' && Number.isFinite(h));
  if (!hasMeta) return direction;
  const next = structuredClone(direction) as StageDirection & {
    actors?: Array<Record<string, unknown>>;
    actorMeta?: Array<{ role?: 'person' | 'prop'; heightM?: number }>;
  };
  for (const actor of next.actors ?? []) {
    const idx = Number(actor.index);
    if (!Number.isInteger(idx) || idx < 0) continue;
    const role = roles[idx];
    const heightM = heights[idx];
    if (role !== undefined) actor.role = role;
    if (typeof heightM === 'number' && Number.isFinite(heightM)) {
      actor.heightM = Math.min(5, Math.max(0.05, heightM));
    }
  }
  const meta = roles.map((role, i) => {
    const heightM = heights[i];
    const item: { role?: 'person' | 'prop'; heightM?: number } = {};
    if (role !== undefined) item.role = role;
    if (typeof heightM === 'number' && Number.isFinite(heightM)) item.heightM = Math.min(5, Math.max(0.05, heightM));
    return item;
  });
  if (meta.some((m) => m.role !== undefined || m.heightM !== undefined)) next.actorMeta = meta;
  return next;
}

export type ThreeStageRecipe = {
  engine: 'threejs';
  frames: number;
  title?: string;
  caption?: string;
  prompt: string;
  sceneName?: string;
  camera?: Camera;
  sceneModelSrc?: string;
  actorModelSrcs: string[];
  actorNames: string[];
  actorRoles?: Array<'person' | 'prop' | undefined>;
  actorHeights?: Array<number | undefined>;
  actorDetails?: Array<'low' | 'medium' | 'high' | 'ultra' | undefined>;
  actorPortraits?: Array<string | undefined>;
  screenVideoId?: string;
  direction?: StageDirection;
  quality?: 'studio' | 'ultra' | 'photoreal';
  omitPartIds?: number[];
};

function buildPhotorealZoompanFilter(frames: number, move?: string): string {
  const total = Math.max(1, frames);
  const denom = Math.max(1, total - 1);
  // Supersample 2x (2560x1440) before sub-pixel zoompan for jitter-free 30fps studio camera glide
  if (move === '后拉') {
    return `scale=2560:1440:flags=lanczos,zoompan=z='1.10-0.10*on/${denom}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${total}:s=1280x720:fps=${FPS}`;
  }
  if (move === '弧移') {
    return `scale=2560:1440:flags=lanczos,zoompan=z='1.08':x='(iw-iw/zoom)*(0.25+0.50*on/${denom})':y='ih/2-(ih/zoom/2)':d=${total}:s=1280x720:fps=${FPS}`;
  }
  // Default 缓推: smooth cinema dolly push-in
  return `scale=2560:1440:flags=lanczos,zoompan=z='1.00+0.10*on/${denom}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${total}:s=1280x720:fps=${FPS}`;
}

/** 通用 Three.js 舞台渲染管线：支持纯 3D 快渲（studio）、本机硬件 GPU 光追（ultra）以及 3D 控结构→哈苏实拍质感精修（photoreal，不调用视频模型，本机平滑运镜封装），同步产出逐帧对象拾取图集与配方，保证 100% 3D 可编辑。 */
export async function renderThreeStageClip(opts: {
  root: string;
  providerRoot?: string;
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
  direction?: StageDirection;
  omitPartIds?: number[];
  quality?: 'studio' | 'ultra' | 'photoreal';
  useAiDirector?: boolean;
  onFrame?: (done: number, total: number) => void;
  context?: UsageContext;
  signal: AbortSignal;
}): Promise<AnimationAsset> {
  const {
    root, providerRoot, frames, title, caption, prompt, sceneName, camera, sceneModelSrc, actorModelSrcs,
    actorNames = [], actorRoles = [], actorHeights = [], actorDetails = [], screenVideoId, screenVideoPath,
    omitPartIds = [], quality = 'studio', useAiDirector = true, onFrame, context, signal,
  } = opts;
  signal.throwIfAborted();
  const code = await getStageBundle();
  signal.throwIfAborted();

  const sceneGlbBase64 = sceneModelSrc ? (await readModel(root, sceneModelSrc)).toString('base64') : undefined;
  const dedupedActors: Array<{
    src: string;
    name: string;
    role?: 'person' | 'prop';
    heightM?: number;
    detail?: 'low' | 'medium' | 'high' | 'ultra';
  }> = [];
  for (let i = 0; i < actorModelSrcs.length && dedupedActors.length < 6; i += 1) {
    const src = actorModelSrcs[i]!;
    if (dedupedActors.some((item) => item.src === src)) continue;
    const rawRole = actorRoles[i];
    const rawHeight = actorHeights[i];
    const rawDetail = actorDetails[i];
    dedupedActors.push({
      src,
      name: (actorNames[i] ?? '').trim() || `角色${dedupedActors.length + 1}`,
      role: rawRole === 'prop' || rawRole === 'person' ? rawRole : undefined,
      heightM: typeof rawHeight === 'number' && Number.isFinite(rawHeight) ? Math.min(5, Math.max(0.05, rawHeight)) : undefined,
      detail: rawDetail === 'low' || rawDetail === 'medium' || rawDetail === 'high' || rawDetail === 'ultra' ? rawDetail : undefined,
    });
  }
  const actorGlbsBase64: string[] = [];
  for (const item of dedupedActors) {
    actorGlbsBase64.push((await readModel(root, item.src)).toString('base64'));
  }
  const resolvedActorNames = dedupedActors.map((item) => item.name);
  const resolvedActorSrcs = dedupedActors.map((item) => item.src);
  const resolvedActorRoles = dedupedActors.map((item) => item.role);
  const resolvedActorHeights = dedupedActors.map((item) => item.heightM);
  const resolvedActorDetails = dedupedActors.map((item) => item.detail);
  const resolvedActorPortraitIds = await resolveActorPortraitIds(root, resolvedActorSrcs, resolvedActorRoles);
  const resolvedActorPortraitUrls = await Promise.all(resolvedActorPortraitIds.map((id) => readImageDataUrl(root, id)));

  const resolvedScreenVideoPath =
    screenVideoPath ??
    (screenVideoId && /^[0-9a-f]{64}$/.test(screenVideoId) ? join(root, 'media', `${screenVideoId}.mp4`) : undefined);

  return withMediaWorkspace(root, async (mediaDir, work) => {
    let screenFramePaths: string[] = [];
    if (resolvedScreenVideoPath) {
      const framesDir = join(work, 'screen-frames');
      await mkdir(framesDir, { recursive: true });
      const ext = await runProcess('ffmpeg', [
        '-y', '-nostdin', '-v', 'error',
        '-i', resolvedScreenVideoPath,
        '-vf', 'fps=15,scale=640:360:force_original_aspect_ratio=increase,crop=640:360',
        '-q:v', '4',
        join(framesDir, 's_%05d.jpg'),
      ], { signal, timeoutMs: 60_000, label: '提取内嵌屏幕视频帧' });
      if (ext.exitCode === 0) {
        const list = (await readdir(framesDir)).filter((f) => f.endsWith('.jpg')).sort();
        screenFramePaths = list.map((f) => join(framesDir, f));
      }
    }

    const outMp4 = join(work, 'result.mp4');
    let browser: Browser | undefined;
    let ff: ReturnType<typeof spawn> | undefined;
    let ffErr = '';
    let ffDone: Promise<number | null> | undefined;
    const onAbort = () => {
      if (ff && ff.exitCode === null) ff.kill('SIGKILL');
      void browser?.close().catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      browser = await launchWebglBrowser();
      const contextPage = await browser.newContext({ offline: true, viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
      const page = await contextPage.newPage();
      await page.setContent(PAGE_HTML, { waitUntil: 'load' });
      await page.addScriptTag({ content: code });
      signal.throwIfAborted();

      // Inspect exact scene GLB node coordinates so vmaker's AI Director can frame shots accurately!
      let direction = opts.direction;
      if (!direction && useAiDirector) {
        let sceneSummary: SceneSummary | undefined;
        if (sceneGlbBase64) {
          sceneSummary = await page.evaluate(async (b64) => {
            const api = window as unknown as { inspectThreeScene: (s: string) => Promise<SceneSummary> };
            return api.inspectThreeScene(b64);
          }, sceneGlbBase64);
        }
        direction = await directThreeShot({
          root,
          title,
          caption,
          prompt,
          camera,
          scene: sceneSummary,
          actorNames: resolvedActorNames,
          actorRoles: resolvedActorRoles,
          actorHeights: resolvedActorHeights,
          actorDetails: resolvedActorDetails,
          hasScreenVideo: screenFramePaths.length > 0,
          context,
          signal,
        });
      }
      const stageDirection = attachActorMetaToDirection(direction, resolvedActorRoles, resolvedActorHeights);

      const isPhotoreal = quality === 'photoreal';
      const stageQuality = isPhotoreal ? 'ultra' : quality;
      const stageFrames = isPhotoreal ? 1 : frames;

      const initInfo = await page.evaluate(async (payload) => {
        const api = window as unknown as { initThreeStage: (input: unknown) => Promise<{ engines?: string[] }> };
        return await api.initThreeStage(payload);
      }, {
        frames: stageFrames,
        fps: FPS,
        camera: camera ?? {},
        sceneGlbBase64,
        actorGlbsBase64,
        actorNames: resolvedActorNames,
        actorRoles: resolvedActorRoles,
        actorHeights: resolvedActorHeights,
        actorDetails: resolvedActorDetails,
        ...(resolvedActorPortraitUrls.some((url) => typeof url === 'string') ? { actorPortraitUrls: resolvedActorPortraitUrls } : {}),
        omitPartIds,
        enablePickPass: true,
        prompt,
        direction: stageDirection,
        quality: stageQuality,
        hasScreenVideo: screenFramePaths.length > 0,
      });

      const usedPathTracer = Array.isArray(initInfo?.engines) && initInfo.engines.includes('three-gpu-pathtracer');
      let pickAtlas: {
        width: number;
        height: number;
        columns: number;
        frames: number;
        parts: Array<{ id: number; label: string; parent?: number }>;
        pngBase64: string;
      } | null = null;

      if (isPhotoreal) {
        // Pass 1: Render 1 high-precision 3D structure keyframe + full hierarchical 3D pick atlas
        if (onFrame) onFrame(1, frames);
        const rawUrl = await page.evaluate(async () => {
          const api = window as unknown as { renderThreeFrame: (n: number) => Promise<string> | string };
          return await api.renderThreeFrame(0);
        });
        const rawJpeg = decodeJpegDataUrl(rawUrl, 1);
        pickAtlas = await page.evaluate(() => {
          const api = window as unknown as {
            getThreePickAtlas: () => {
              width: number;
              height: number;
              columns: number;
              frames: number;
              parts: Array<{ id: number; label: string; parent?: number }>;
              pngBase64: string;
            } | null;
          };
          return api.getThreePickAtlas();
        });
        // Close browser early to free GPU VRAM during remote distillation & video generation
        await browser.close().catch(() => undefined);
        browser = undefined;

        let structureJpeg = rawJpeg;
        if (usedPathTracer) {
          const rawPath = join(work, 'structure_raw.jpg');
          const cleanPath = join(work, 'structure_clean.jpg');
          await writeFile(rawPath, rawJpeg);
          const cleanRes = await runProcess('ffmpeg', [
            '-y', '-nostdin', '-v', 'error', '-i', rawPath,
            '-filter_complex',
            "nlmeans=s=7.0:p=7:r=15,vignette=PI/6,format=gbrp,split=2[clean][hi];[hi]lutrgb=r='if(gt(val,200),(val-200)*3.8,0)':g='if(gt(val,200),(val-200)*3.8,0)':b='if(gt(val,200),(val-200)*3.8,0)',gblur=sigma=14[glow];[clean][glow]blend=all_mode=screen:all_opacity=0.35,unsharp=3:3:0.32:3:3:0.0,format=yuv420p",
            '-q:v', '2', cleanPath,
          ], { signal, timeoutMs: 30_000, label: '精修 3D 结构关键帧' });
          if (cleanRes.exitCode === 0) {
            structureJpeg = await readFile(cleanPath);
          }
        }
        if (onFrame) onFrame(Math.max(2, Math.floor(frames * 0.25)), frames);

        // Pass 2: 3D-guided real-camera material distillation via H3-Image (/v1/images/edits)
        const distillPrompt = buildAdaPhotorealDistillPrompt({ sceneName, title, caption, prompt, camera, direction: stageDirection });
        const imgRes = await generateImage(
          distillPrompt,
          signal,
          { size: '1280x720', images: [{ mime: 'image/jpeg', bytes: structureJpeg }] },
          context ? { ...context, root, stage: 'image' } : undefined,
          providerRoot ?? root,
        );
        if (onFrame) onFrame(Math.max(3, Math.floor(frames * 0.55)), frames);

        // Pass 3: Deterministic local 30fps studio camera glide directly from distilled frame (ZERO video-model calls, ZERO morphing!)
        const distilledPath = join(work, 'photoreal_distilled.jpg');
        await writeFile(distilledPath, imgRes.bytes);
        const moveMode = camera?.move || (stageDirection?.heroSpin?.enabled ? '弧移' : '缓推');
        const zoompanVf = buildPhotorealZoompanFilter(frames, moveMode);
        const scaleRes = await runProcess('ffmpeg', [
          '-y', '-nostdin', '-v', 'error',
          '-i', distilledPath,
          '-vf', `${zoompanVf},trim=end_frame=${frames},setpts=PTS-STARTPTS`,
          '-an', ...CLIP_ENCODING, '-fs', String(MAX_CLIP_BYTES),
          outMp4,
        ], { signal, timeoutMs: 90_000, label: '本机运镜封装实拍质感成片' });
        if (scaleRes.exitCode !== 0) {
          throw new Error(`实拍质感成片封装失败：${scaleRes.stderr.trim() || scaleRes.exitCode}`);
        }
        if (onFrame) onFrame(frames, frames);
      } else {
        const ptFilterArgs = usedPathTracer
          ? [
              '-filter_complex',
              frames <= 4
                ? "[0:v]nlmeans=s=7.5:p=7:r=15,vignette=PI/6,format=gbrp,split=2[clean][hi];[hi]lutrgb=r='if(gt(val,200),(val-200)*3.8,0)':g='if(gt(val,200),(val-200)*3.8,0)':b='if(gt(val,200),(val-200)*3.8,0)',gblur=sigma=15[glow];[clean][glow]blend=all_mode=screen:all_opacity=0.35,unsharp=3:3:0.32:3:3:0.0,format=yuv420p[out]"
                : "[0:v]hqdn3d=3.0:3.0:6.0:6.0,nlmeans=s=6.5:p=5:r=11,vignette=PI/6,format=gbrp,split=2[clean][hi];[hi]lutrgb=r='if(gt(val,200),(val-200)*3.8,0)':g='if(gt(val,200),(val-200)*3.8,0)':b='if(gt(val,200),(val-200)*3.8,0)',gblur=sigma=15[glow];[clean][glow]blend=all_mode=screen:all_opacity=0.35,unsharp=3:3:0.32:3:3:0.0,format=yuv420p[out]",
              '-map', '[out]',
            ]
          : [];

        ff = spawn('ffmpeg', [
          '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
          '-f', 'image2pipe', '-vcodec', 'mjpeg', '-framerate', String(FPS), '-i', 'pipe:0',
          ...ptFilterArgs,
          '-an', ...CLIP_ENCODING, '-fs', String(MAX_CLIP_BYTES),
          outMp4,
        ], { shell: false, stdio: ['pipe', 'ignore', 'pipe'] });
        ff.stderr?.setEncoding('utf8');
        ff.stderr?.on('data', (c: string) => { if (ffErr.length < 4096) ffErr += c; });
        ffDone = new Promise<number | null>((resolve, reject) => {
          ff!.once('error', reject);
          ff!.once('close', resolve);
        });

        let lastScreenIdx = -1;
        for (let i = 0; i < frames; i += 1) {
          signal.throwIfAborted();
          if (screenFramePaths.length > 0) {
            const sIdx = Math.floor(i / 2) % screenFramePaths.length;
            if (sIdx !== lastScreenIdx) {
              const buf = await readFile(screenFramePaths[sIdx]!);
              const dataUrl = `data:image/jpeg;base64,${buf.toString('base64')}`;
              await page.evaluate(async (url) => {
                const api = window as unknown as { setThreeScreenFrame: (u: string) => Promise<void> };
                await api.setThreeScreenFrame(url);
              }, dataUrl);
              lastScreenIdx = sIdx;
            }
          }
          const dataUrl = await page.evaluate(async (idx) => {
            const api = window as unknown as { renderThreeFrame: (n: number) => Promise<string> | string };
            return await api.renderThreeFrame(idx);
          }, i);
          const jpeg = decodeJpegDataUrl(dataUrl, i + 1);
          if (!ff.stdin!.write(jpeg)) {
            await new Promise<void>((resolve, reject) => {
              const onDrain = () => { ff!.stdin!.off('error', onErr); resolve(); };
              const onErr = (err: Error) => { ff!.stdin!.off('drain', onDrain); reject(err); };
              ff!.stdin!.once('drain', onDrain);
              ff!.stdin!.once('error', onErr);
            });
          }
          if (onFrame && ((i + 1) % 5 === 0 || i + 1 === frames)) {
            onFrame(i + 1, frames);
          }
        }
        pickAtlas = await page.evaluate(() => {
          const api = window as unknown as {
            getThreePickAtlas: () => {
              width: number;
              height: number;
              columns: number;
              frames: number;
              parts: Array<{ id: number; label: string; parent?: number }>;
              pngBase64: string;
            } | null;
          };
          return api.getThreePickAtlas();
        });
        ff.stdin!.end();
        const exitCode = await ffDone;
        if (signal.aborted) throw makeAbortError('操作已取消');
        if (exitCode !== 0) throw new Error(`Three.js 3D 镜头编码失败：${ffErr.trim() || exitCode}`);
      }

      const id = await clipChecksum(outMp4);
      if (!id) throw new Error('Three.js 3D 镜头校验失败');
      await commitTempFile(outMp4, mediaDir, `${id}.mp4`, signal);

      if (pickAtlas && pickAtlas.parts.length > 0 && pickAtlas.pngBase64) {
        const picksDir = join(root, 'model-picks');
        const sourcesDir = join(root, 'model-sources');
        await mkdir(picksDir, { recursive: true });
        await mkdir(sourcesDir, { recursive: true });
        const pngBuf = Buffer.from(pickAtlas.pngBase64, 'base64');
        const tmpPng = await writeTempBinary(work, 'png', pngBuf);
        await commitTempFile(tmpPng, picksDir, `${id}.png`, signal);
        const assetName = Array.from((sceneName || title || '三维舞台').trim() || '三维舞台').slice(0, 32).join('');
        const pickAsset: ModelAsset = ModelAssetSchema.parse({
          id: `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`,
          name: assetName,
          spec: (() => {
            const baseSrc = sceneModelSrc ?? resolvedActorSrcs[0];
            return baseSrc ? { base: { src: baseSrc }, parts: [] } : { parts: [] };
          })(),
        });
        await atomicSave(picksDir, `${id}.json`, JSON.stringify({
          width: pickAtlas.width,
          height: pickAtlas.height,
          columns: pickAtlas.columns,
          frames: pickAtlas.frames,
          parts: pickAtlas.parts,
          asset: pickAsset,
          source: { engine: 'threejs' },
        }));
        const recipe: ThreeStageRecipe = {
          engine: 'threejs',
          frames,
          ...(title ? { title } : {}),
          ...(caption ? { caption } : {}),
          prompt,
          ...(sceneName ? { sceneName } : {}),
          ...(camera ? { camera } : {}),
          ...(sceneModelSrc ? { sceneModelSrc } : {}),
          actorModelSrcs: resolvedActorSrcs,
          actorNames: resolvedActorNames,
          ...(resolvedActorRoles.some((role) => role !== undefined) ? { actorRoles: resolvedActorRoles } : {}),
          ...(resolvedActorHeights.some((height) => typeof height === 'number') ? { actorHeights: resolvedActorHeights } : {}),
          ...(resolvedActorDetails.some((detail) => detail !== undefined) ? { actorDetails: resolvedActorDetails } : {}),
          ...(resolvedActorPortraitIds.some((id) => typeof id === 'string') ? { actorPortraits: resolvedActorPortraitIds } : {}),
          ...(screenVideoId ? { screenVideoId } : {}),
          ...(stageDirection ? { direction: stageDirection } : {}),
          ...(quality ? { quality } : {}),
          ...(omitPartIds.length ? { omitPartIds } : {}),
        };
        await atomicSave(sourcesDir, `${id}.three.json`, JSON.stringify(recipe));
      }
      return { id, frames, model: 'local', prompt };
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (ff && ff.exitCode === null) ff.kill('SIGKILL');
      if (browser) await browser.close().catch(() => undefined);
    }
  });
}
